import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadEnvFile } from 'node:process';
import { discover, datasetError } from './datasets';
import { executeCase, type Config } from './execute';
import { printReport, regenerateLatest, saveReport, summarize } from './report';
import type { Result } from './types';

interface Options {
  command: 'run' | 'validate' | 'report';
  category?: string;
  id?: string;
  baseUrl?: string;
  roots: string[];
  help: boolean;
}

function options(args: string[]): Options {
  const command = args[0]?.startsWith('--') || !args.length ? 'run' : args.shift();
  if (command !== 'run' && command !== 'validate' && command !== 'report') throw new Error('Unknown command ' + command);
  const result: Options = { command, roots: [], help: false };
  while (args.length) {
    const flag = args.shift();
    if (flag === '--help') {
      result.help = true;
      continue;
    }
    const value = args.shift();
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + flag);
    switch (flag) {
      case '--category': result.category = value; break;
      case '--id': result.id = value; break;
      case '--base-url': result.baseUrl = value; break;
      case '--data': result.roots.push(value); break;
      default: throw new Error('Unknown option ' + flag);
    }
  }
  return result;
}

function positiveEnv(name: string, fallback: number): number {
  const value = process.env[name] === undefined ? fallback : Number(process.env[name]);
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error(name + ' must be a positive integer');
  return value;
}

function endpoint(value: string): string {
  if (!/^\/(?![/\\])/.test(value)) throw new Error('API paths must start with a single slash');
  return value;
}

async function main(): Promise<void> {
  if (existsSync('.env.test')) loadEnvFile('.env.test');
  const opts = options(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node dist/test/eval/cli.js [run|validate|report] [--category NAME] [--id ID] [--data PATH] [--base-url URL]');
    return;
  }
  const directory = resolve(process.env.TEST_RESULTS_DIR ?? 'test-results');
  if (opts.command === 'report') {
    console.log(await regenerateLatest(directory));
    return;
  }

  const defaultRoots = [join(__dirname, '../../../test/Night_Watch_Night_0.json')];
  for (const dir of ['testdata', 'datasets']) {
    if (existsSync(dir)) defaultRoots.push(dir);
  }
  const configuredRoots = process.env.DATASET_PATHS?.split(delimiter).filter(Boolean) ?? [];
  const roots = opts.roots.length ? opts.roots : configuredRoots.length ? configuredRoots : defaultRoots;
  const found = await discover(roots);
  if (opts.command === 'validate') {
    for (const error of found.errors) console.error('[ERROR] ' + error.file + ' ' + error.error?.message);
    for (const test of found.cases) {
      for (const issue of test.oracleIssues) console.error('[ORACLE_PENDING] ' + test.id + ' ' + issue);
    }
    console.log('Discovered ' + found.files.length + ' datasets and ' + found.cases.length +
      ' structurally valid cases. ' + found.errors.length + ' errors.');
    if (found.errors.length || !found.cases.length || found.cases.some(test => test.required && test.oracleIssues.length && !test.skip)) {
      process.exitCode = 1;
    }
    return;
  }

  const baseUrl = opts.baseUrl ?? process.env.BASE_URL;
  if (baseUrl) {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('BASE_URL needs HTTP(S) without credentials, query parameters, or a fragment');
    }
  }
  const config: Config = {
    baseUrl, healthPath: endpoint(process.env.HEALTH_PATH ?? '/health'),
    decidePath: endpoint(process.env.DECIDE_PATH ?? '/decide'),
    requestTimeoutMs: positiveEnv('REQUEST_TIMEOUT_MS', 8000),
    healthTimeoutMs: positiveEnv('HEALTH_TIMEOUT_MS', 90000),
    concurrency: positiveEnv('TEST_CONCURRENCY', 4),
  };
  const selected = found.cases.filter(test => (!opts.id || test.id === opts.id) &&
    (!opts.category || [test.category, ...test.tags].includes(opts.category)));
  const uuid = randomUUID().slice(0, 8);
  const runId = 'run-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + uuid;
  const started = performance.now();
  const outcomes = new Array<Result>(selected.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(config.concurrency, selected.length) }, async () => {
    while (next < selected.length) {
      const index = next++;
      outcomes[index] = await executeCase(selected[index], config, 'eval-' + uuid + '-' + index);
    }
  }));
  const results = [...found.errors, ...outcomes];
  if (!selected.length && !found.errors.length) {
    results.push({
      ...datasetError(roots.join(', '), 'No dataset cases matched the requested selection'),
      scope: 'run', category: 'selection',
    });
  }

  const summary = summarize(runId, found.files, results, performance.now() - started, baseUrl ?? 'isolated local backend');
  printReport(summary, results);
  const run = await saveReport(directory, summary, results);
  console.log('Reports ' + run);
  if (summary.overall === 'FAIL') process.exitCode = 1;
}

if (require.main === module) {
  void main().catch(error => {
    console.error('[ERROR] ' + String(error));
    process.exitCode = 1;
  });
}
