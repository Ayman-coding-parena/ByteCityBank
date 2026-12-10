import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test, type TestContext } from 'node:test';
import { compare, compareResponse } from './compare';
import { discover, FORMAT } from './datasets';
import { executeCase, type Config } from './execute';
import { htmlReport, regenerateLatest, saveReport, summarize } from './report';
import type { Json, Result, Step, TestCase, Value } from './types';

const val = (value: Json): Value => ({ present: true, value });
const missing: Value = { present: false };
const statusOk = { status: 200, mode: 'exact' as const, assertions: [] };
const config: Config = {
  healthPath: '/health', decidePath: '/decide', requestTimeoutMs: 2000, healthTimeoutMs: 2000, concurrency: 1,
};

function testCase(id: string, lanes: TestCase['lanes']): TestCase {
  return {
    id, file: 'controlled.fixture', category: 'framework', required: true,
    tags: [], oracleIssues: [], stateAssertions: [], lanes,
  };
}

async function fakeServer(t: TestContext, handle: (body: string, response: ServerResponse) => void): Promise<string> {
  const server = createServer((request: IncomingMessage, response) => {
    if (request.method === 'GET' && request.url === '/health') return send(response, { status: 'ok' });
    if (request.method !== 'POST' || request.url !== '/decide') {
      response.statusCode = 404;
      return response.end();
    }
    request.setEncoding('utf8');
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => { handle(body, response); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

function send(response: ServerResponse, body: Json) {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(body));
}

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'night-watch-eval-'));
  const files: string[] = [];
  const dirs: string[] = [root];
  t.after(async () => {
    await Promise.all(files.map(file => unlink(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })));
    for (const dir of dirs.reverse()) await rmdir(dir);
  });
  return { root, files, dirs };
}

test('comparator preserves numeric types, missing/null, nested paths, and array ordering', () => {
  assert.deepEqual(compare(val({ b: 1, a: null }), val({ a: null, b: 1 })), []);
  assert.deepEqual(compare(val({ a: null, b: true }), val({ b: 1 })).map(d => d.path), ['$.a', '$.b']);
  assert.deepEqual(compare(val({ facts: { 'f.count': 1 } }), val({ facts: { 'f.count': 2 } })).map(d => d.path), ['$.facts["f.count"]']);
  assert.deepEqual(compare(val({ rules: ['a', 'b'] }), val({ rules: ['b', 'a'] })).map(d => d.path), ['$.rules[0]', '$.rules[1]']);
  assert.deepEqual(compare(val({ amount: 9_007_199_254_740_990 }), val({ amount: 9_007_199_254_740_991 })).map(d => d.path), ['$.amount']);
  assert.deepEqual(compare(val({ nested: { a: 1 } }), val({ nested: { a: 1, b: 2 } })).map(d => d.path), ['$.nested.b']);
  assert.deepEqual(compare(val({ nested: { a: 1 } }), val({ nested: { a: 1, b: 2 } }), true), []);
  assert.equal(compareResponse({ ...statusOk, body: null }, { status: 200, raw: 'invalid', json: missing }).length, 1);
});

test('discovers recursive JSON and NDJSON, including malformed files and missing oracles', async t => {
  const { root, files, dirs } = await scratch(t);
  const nested = join(root, 'nested');
  await mkdir(nested);
  dirs.push(nested);
  const declared = {
    id: 'valid', category: 'validation', lanes: [[{ steps: [{
      id: 'raw', request: { raw: '{bad json' },
      expected: { status: 400, body: { error: 'MALFORMED_JSON' } },
    }] }]],
  };
  const pending = { ...declared, id: 'pending', lanes: [[{ steps: [{ id: 'raw', request: { json: [] } }] }]] };
  const manifest = join(root, 'one.json');
  const ndjson = join(nested, 'two.ndjson');
  const corrupt = join(nested, 'broken.json');
  const unsupported = join(root, 'unknown.csv');
  files.push(manifest, ndjson, corrupt, unsupported);
  await Promise.all([
    writeFile(manifest, JSON.stringify({ format: FORMAT, cases: [declared] })),
    writeFile(ndjson, JSON.stringify(pending) + '\n{broken\n'),
    writeFile(corrupt, '{"cases":'),
    writeFile(unsupported, 'unknown'),
  ]);
  const found = await discover([root, manifest]);
  assert.equal(found.files.length, 4);
  assert.deepEqual(found.cases.map(c => c.id).sort(), ['pending', 'valid']);
  assert.equal(found.errors.length, 3);
  assert.equal(found.cases.find(c => c.id === 'pending')?.oracleIssues.length, 2);
});

test('sends wave requests in order with a live concurrent barrier and reports incorrect decisions, balances, and duplicates', async t => {
  const requests: { seq: number; session_id: string; receivedMs: number; amount?: number }[] = [];
  let queued: ServerResponse | undefined;
  let balance = 100;
  const baseUrl = await fakeServer(t, (raw, response) => {
    const input = JSON.parse(raw);
    requests.push({ ...input, receivedMs: performance.now() });
    if (input.seq === 3) {
      queued = response;
    } else if (input.seq === 2) {
      balance -= input.amount;
      send(response, { decision: 'APPROVE', balance_after: balance });
      if (queued) {
        send(queued, { decision: 'APPROVE', balance_after: balance });
        queued = undefined;
      }
    }
  });

  function debit(id: string, seq: number, decision: string): Step {
    return {
      id, label: id, sequence: seq, delayMs: 0,
      request: { endpoint: 'decide', json: { session_id: 'same', seq, amount: 20, customer: { id: 'C-1' } } },
      expected: { ...statusOk, body: { decision, balance_after: 80 } },
    };
  }
  const scenario = testCase('ordering', [[
    { staggerMs: 30, steps: [debit('later', 3, 'HOLD'), debit('earlier', 2, 'APPROVE')] },
    { staggerMs: 0, steps: [debit('duplicate', 2, 'APPROVE')] },
  ]]);
  scenario.stateAssertions = [{ step: 'duplicate', path: ['balance_after'], equals: 80 }];
  const result = await executeCase(scenario, { ...config, baseUrl }, 'isolated-key');
  assert.equal(result.status, 'FAIL');
  assert.deepEqual(requests.map(r => r.seq), [3, 2, 2]);
  assert.ok(requests[1].receivedMs - requests[0].receivedMs >= 12);
  assert.ok(requests.every(r => r.session_id === 'isolated-key-1' && r.amount === 20));
  assert.deepEqual((requests[0] as typeof requests[number] & { customer: Json }).customer, { id: 'C-1' });
  assert.deepEqual(result.steps.flatMap(s => s.mismatches.map(m => m.path)), ['$.decision', '$.balance_after']);
  assert.deepEqual(result.stateMismatches.map(m => m.path), ['$.balance_after']);
  assert.equal(result.steps[0].actual?.status, 200);
});

test('separates transport errors, malformed replies, and pending oracles', async t => {
  const baseUrl = await fakeServer(t, (raw, response) => {
    if (raw === 'disconnect') response.destroy();
    else if (raw === 'bad reply') {
      response.writeHead(200);
      response.end('not JSON');
    } else send(response, { decision: 'ACK' });
  });
  const endpoint = { ...config, baseUrl };
  function rawCase(id: string, raw: string, withOracle: boolean): TestCase {
    const item: Step = {
      id, label: id, delayMs: 0, request: { endpoint: 'decide', raw },
      expected: withOracle ? { ...statusOk, body: { decision: 'ACK' } } : undefined,
    };
    const result = testCase(id, [[{ staggerMs: 0, steps: [item] }]]);
    if (!withOracle) result.oracleIssues.push('Missing expected response');
    return result;
  }
  const disconnected = await executeCase(rawCase('transport', 'disconnect', true), endpoint, 'one');
  const badReply = await executeCase(rawCase('reply', 'bad reply', true), endpoint, 'two');
  const pending = await executeCase(rawCase('oracle', 'ok', false), endpoint, 'three');
  const unsafe = await executeCase(rawCase('external-raw', '{"session_id":"original"}', true), endpoint, 'four');
  assert.equal(disconnected.status, 'ERROR');
  assert.equal(disconnected.steps[0].error?.kind, 'backend-connection');
  assert.equal(badReply.status, 'FAIL');
  assert.equal(badReply.steps[0].actual?.raw, 'not JSON');
  assert.equal(pending.status, 'ORACLE_PENDING');
  assert.equal(pending.steps[0].actual?.status, 200);
  assert.equal(unsafe.status, 'ERROR');
  assert.equal(unsafe.error?.kind, 'isolation');
});

test('isolates repeat runs and keeps deterministic responses for the same case', async t => {
  const observed: string[] = [];
  const baseUrl = await fakeServer(t, (raw, response) => {
    const input = JSON.parse(raw);
    observed.push(input.session_id);
    send(response, { decision: 'ACK' });
  });
  const single = testCase('repeat', [[{ staggerMs: 0, steps: [{
    id: 'start', label: 'start', delayMs: 0,
    request: { endpoint: 'decide', json: { session_id: 'same', seq: 1 } },
    expected: { ...statusOk, body: { decision: 'ACK' } },
  }] }]]);
  const first = await executeCase(single, { ...config, baseUrl }, 'run-one');
  const second = await executeCase(single, { ...config, baseUrl }, 'run-two');
  assert.equal(first.status, 'PASS');
  assert.equal(second.status, 'PASS');
  assert.deepEqual(first.steps.map(step => step.actual), second.steps.map(step => step.actual));
  assert.deepEqual(observed, ['run-one-1', 'run-two-1']);
});

test('writes consistent report totals and regenerates the latest escaped report', async t => {
  const { root, dirs, files } = await scratch(t);
  const statuses = ['PASS', 'FAIL', 'ERROR', 'SKIPPED', 'ORACLE_PENDING'] as const;
  const results: Result[] = statuses.map(status => ({
    id: '<script>' + status, status, category: status === 'PASS' ? 'basic' : 'mixed',
    file: 'case.json', scope: 'case', required: true, steps: [], stateMismatches: [], oracleIssues: [], durationMs: 0,
  }));
  const summary = summarize('run-2026-12-10-example', ['case.json'], results, 12, 'controlled backend');
  assert.equal(summary.totalResults, results.length);
  assert.equal(summary.counts.PASS, 1);
  assert.equal(summary.passRate, 20);
  assert.equal(summary.requiredPending, 2);
  assert.equal(summary.overall, 'FAIL');
  assert.equal(summary.categories.reduce((sum, category) => sum + category.total, 0), results.length);
  assert.ok(htmlReport(summary, results).includes('&lt;script&gt;'));
  const run = await saveReport(root, summary, results);
  dirs.push(run);
  const names = ['summary.json', 'results.json', 'failures.json', 'category-summary.json', 'report.html'];
  files.push(...names.map(name => join(run, name)));
  const failed = JSON.parse(await readFile(join(run, 'failures.json'), 'utf8'));
  assert.deepEqual(failed.map((result: Result) => result.status), ['FAIL', 'ERROR']);
  assert.equal(await regenerateLatest(root), join(run, 'report.html'));
  assert.ok((await readFile(join(run, 'report.html'), 'utf8')).includes('&lt;script&gt;'));
});
