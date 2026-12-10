import { fork, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { checkAssertion, compareResponse } from './compare';
import { object, type Json, type RequestSpec, type Response, type Result, type Step, type StepResult, type TestCase } from './types';

export interface Config {
  baseUrl?: string;
  healthPath: string;
  decidePath: string;
  requestTimeoutMs: number;
  healthTimeoutMs: number;
  concurrency: number;
}

class IsolationError extends Error {}
class BackendError extends Error {}

async function stop(worker: ChildProcess): Promise<void> {
  if (worker.exitCode !== null || worker.signalCode !== null || !worker.pid) return;
  await new Promise<void>(resolve => {
    function done() {
      clearTimeout(timer);
      resolve();
    }
    const timer = setTimeout(() => {
      worker.kill();
    }, 1000);
    worker.once('exit', done);
    if (worker.connected) worker.disconnect();
    else worker.kill();
  });
}

async function localBackend<T>(timeoutMs: number, run: (url: string) => Promise<T>): Promise<T> {
  const worker = fork(join(__dirname, 'backend-worker.js'), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  worker.stderr?.setEncoding('utf8').on('data', (part: string) => { stderr = (stderr + part).slice(-4000); });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => fail('Backend did not start within ' + timeoutMs + ' ms'), timeoutMs);
      function fail(message: string) {
        clearTimeout(timer);
        reject(new BackendError(message + (stderr.trim() ? '\n' + stderr.trim() : '')));
      }
      worker.once('error', error => fail(error.message));
      worker.once('exit', (code, signal) => fail('Backend exited during startup: ' + (signal ?? code)));
      worker.once('message', message => {
        if (object(message) && typeof message.url === 'string') {
          clearTimeout(timer);
          resolve(message.url);
        } else fail('Backend reported an invalid listening URL');
      });
    });
    return await run(url);
  } finally {
    await stop(worker);
  }
}

async function exchange(url: string, config: Config, request: RequestSpec): Promise<Response> {
  const health = request.endpoint === 'health';
  const response = await fetch(new URL(health ? config.healthPath : config.decidePath, url), {
    method: health ? 'GET' : 'POST',
    headers: health ? undefined : { 'content-type': 'application/json' },
    body: request.endpoint === 'health' ? undefined : 'raw' in request ? request.raw : JSON.stringify(request.json),
    redirect: 'manual',
    signal: AbortSignal.timeout(health ? config.healthTimeoutMs : config.requestTimeoutMs),
  });
  const raw = await response.text();
  try {
    return { status: response.status, raw, json: { present: true, value: JSON.parse(raw) as Json } };
  } catch {
    return { status: response.status, raw, json: { present: false } };
  }
}

function requestsFor(test: TestCase, namespace?: string): Map<string, RequestSpec> {
  const results = new Map<string, RequestSpec>();
  const sessions = new Map<string, string>();
  for (const step of test.lanes.flatMap(lane => lane.flatMap(group => group.steps))) {
    let request = step.request;
    if (namespace && request.endpoint === 'decide') {
      if ('raw' in request) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(request.raw);
        } catch {
          // Invalid JSON has no session and can safely be sent byte-for-byte.
        }
        if (object(parsed) && typeof parsed.session_id === 'string') {
          throw new IsolationError(step.id + ' uses raw JSON with a session ID; use the isolated local backend for this case');
        }
      } else if (object(request.json) && typeof request.json.session_id === 'string') {
        const id = request.json.session_id;
        const isolated = sessions.get(id) ?? namespace + '-' + (sessions.size + 1);
        sessions.set(id, isolated);
        request = { endpoint: 'decide', json: { ...request.json, session_id: isolated } };
      }
    }
    results.set(step.id, request);
  }
  return results;
}

async function dispatch(url: string, config: Config, step: Step, request: RequestSpec, caseStarted: number): Promise<StepResult> {
  const started = performance.now();
  const entry: StepResult = {
    id: step.id, label: step.label, sequence: step.sequence, request, expected: step.expected,
    startedMs: started - caseStarted, durationMs: 0, mismatches: [],
  };
  try {
    entry.actual = await exchange(url, config, request);
  } catch (error) {
    entry.error = {
      kind: 'backend-connection',
      message: error instanceof Error && error.cause instanceof Error ? error.message + ': ' + error.cause.message : String(error),
    };
  }
  entry.durationMs = performance.now() - started;
  if (entry.actual && step.expected) {
    try {
      entry.mismatches = compareResponse(step.expected, entry.actual);
    } catch (error) {
      entry.error = { kind: 'framework', message: String(error) };
    }
  }
  return entry;
}

export async function executeCase(test: TestCase, config: Config, namespace: string): Promise<Result> {
  const started = performance.now();
  const result: Result = {
    id: test.id, scope: 'case', file: test.file, category: test.category, required: test.required, status: 'ORACLE_PENDING',
    durationMs: 0, steps: [], stateAssertions: test.stateAssertions, stateMismatches: [], oracleIssues: [...test.oracleIssues],
  };
  if (test.skip) return { ...result, status: 'SKIPPED', reason: test.skip };
  try {
    const requests = requestsFor(test, config.baseUrl ? namespace : undefined);
    async function run(baseUrl: string) {
      const request: RequestSpec = { endpoint: 'health' };
      const health = await dispatch(baseUrl, config, {
        id: 'preflight', label: 'Backend readiness', delayMs: 0, request,
        expected: { status: 200, body: { status: 'ok' }, mode: 'partial', assertions: [] },
      }, request, started);
      if (health.error || health.mismatches.length) {
        result.steps.push(health);
        result.error = { kind: 'backend-connection', message: 'Backend readiness check failed' };
        return;
      }
      const lanes = await Promise.all(test.lanes.map(async lane => {
        const steps: StepResult[] = [];
        for (const group of lane) {
          const completed = await Promise.all(group.steps.map(async (step, index) => {
            const wait = step.delayMs + index * group.staggerMs;
            if (wait) await delay(wait);
            return dispatch(baseUrl, config, step, requests.get(step.id)!, started);
          }));
          steps.push(...completed);
        }
        return steps;
      }));
      result.steps = lanes.flat();
      const actual = new Map(result.steps.map(step => [step.id, step.actual]));
      for (const probe of test.stateAssertions) {
        if ('unavailable' in probe) continue;
        const response = actual.get(probe.step);
        if (response) {
          for (const difference of checkAssertion(probe, response.json)) {
            result.stateMismatches.push({ ...difference, step: probe.step });
          }
        }
      }
    }
    if (config.baseUrl) await run(config.baseUrl);
    else await localBackend(config.healthTimeoutMs, run);
  } catch (error) {
    const kind = error instanceof IsolationError ? 'isolation' : error instanceof BackendError ? 'backend-connection' : 'framework';
    result.error = { kind, message: String(error) };
  }
  result.durationMs = performance.now() - started;
  if (result.error || result.steps.some(step => step.error)) result.status = 'ERROR';
  else if (result.stateMismatches.length || result.steps.some(step => step.mismatches.length)) result.status = 'FAIL';
  else if (!result.oracleIssues.length) result.status = 'PASS';
  return result;
}
