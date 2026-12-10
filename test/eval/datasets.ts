import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { extname, relative, resolve } from 'node:path';
import { object, type Assertion, type Expected, type Group, type Json, type RequestSpec, type Result, type StateAssertion, type Step, type TestCase } from './types';

export const FORMAT = 'night-watch-eval/v1';

function requireData(condition: unknown, description: string): asserts condition {
  if (!condition) throw new Error(description);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function milliseconds(value: unknown, context: string): number {
  requireData(integer(value) && value >= 0 && value <= 2_147_483_647, context + ' must be a nonnegative timer value');
  return value;
}

function json(value: unknown, context: string): Json {
  if (typeof value === 'number') {
    requireData(Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)),
      context + ' has a nonfinite or unsafe integer value');
  } else if (Array.isArray(value)) {
    value.forEach((child, i) => json(child, context + '[' + i + ']'));
  } else if (object(value)) {
    for (const [key, child] of Object.entries(value)) json(child, context + '.' + key);
  } else {
    requireData(value === null || typeof value === 'string' || typeof value === 'boolean', context + ' must be JSON');
  }
  return value as Json;
}

function assertion(input: unknown, context: string): Assertion {
  requireData(object(input) && Array.isArray(input.path) &&
    input.path.every(part => typeof part === 'string' || (integer(part) && part >= 0)), context + '.path must be an array of keys or indices');
  const hasEquals = Object.hasOwn(input, 'equals');
  const hasAbsent = Object.hasOwn(input, 'absent');
  requireData(hasEquals !== hasAbsent && (!hasAbsent || input.absent === true), context + ' needs exactly one of equals or absent: true');
  return hasEquals ? { path: input.path, equals: json(input.equals, context + '.equals') } : { path: input.path, absent: true };
}

function expected(input: unknown, context: string): Expected {
  requireData(object(input), context + ' must be an object');
  const mode = input.mode ?? 'exact';
  requireData(mode === 'exact' || mode === 'partial' || mode === 'verdict', context + '.mode is unsupported');
  const status = input.status;
  requireData(status === undefined || (integer(status) && status >= 100 && status <= 599), context + '.status must be an HTTP status');
  const assertions = input.assertions ?? [];
  requireData(Array.isArray(assertions), context + '.assertions must be an array');
  return {
    mode, status, assertions: assertions.map((item, i) => assertion(item, context + '.assertions[' + i + ']')),
    ...(Object.hasOwn(input, 'body') ? { body: json(input.body, context + '.body') } : {}),
  };
}

function request(input: unknown, context: string): RequestSpec {
  requireData(object(input), context + ' must be an object');
  const endpoint = input.endpoint ?? 'decide';
  const hasJson = Object.hasOwn(input, 'json');
  const hasRaw = Object.hasOwn(input, 'raw');
  if (endpoint === 'health') {
    requireData(!hasJson && !hasRaw, context + ' health requests must not have a body');
    return { endpoint };
  }
  requireData(endpoint === 'decide' && hasJson !== hasRaw, context + ' must select /decide and supply exactly one of json or raw');
  if (hasRaw) {
    requireData(typeof input.raw === 'string', context + '.raw must be a string');
    return { endpoint, raw: input.raw };
  }
  return { endpoint, json: json(input.json, context + '.json') };
}

function step(input: unknown, context: string): Step {
  requireData(object(input) && text(input.id), context + '.id is required');
  requireData(input.label === undefined || text(input.label), context + '.label must be a nonempty string');
  const req = request(input.request, context + '.request');
  const seq = req.endpoint === 'decide' && 'json' in req && object(req.json) ? req.json.seq : undefined;
  requireData(input.sequence === undefined || input.sequence === null || integer(input.sequence), context + '.sequence must be an integer or null');
  return {
    id: input.id, label: input.label ?? input.id,
    sequence: input.sequence ?? (integer(seq) ? seq : undefined),
    delayMs: input.delayMs === undefined ? 0 : milliseconds(input.delayMs, context + '.delayMs'),
    request: req,
    expected: input.expected === undefined ? undefined : expected(input.expected, context + '.expected'),
  };
}

function checkOracle(test: TestCase): void {
  const steps = test.lanes.flatMap(lane => lane.flatMap(group => group.steps));
  const probes = new Set(test.stateAssertions.flatMap(a => 'step' in a ? [a.step] : []));
  for (const s of steps) {
    const e = s.expected;
    if (e?.status === undefined) test.oracleIssues.push(s.id + ': expected HTTP status is missing');
    if (e?.body === undefined && !e?.assertions.length && !probes.has(s.id)) {
      test.oracleIssues.push(s.id + ': expected response or observable assertion is missing');
    }
    if (e?.mode === 'verdict' && e.body !== undefined) {
      if (!object(e.body)) {
        test.oracleIssues.push(s.id + ': the Verdict profile requires an expected JSON object');
      } else {
        const keys = e.status === 200 ? ['decision', 'reason_codes', 'matched_rules', 'actions'] : ['error'];
        for (const key of keys) {
          if (!Object.hasOwn(e.body, key)) test.oracleIssues.push(s.id + ': Verdict expected body lacks ' + key);
        }
      }
    }
  }
  for (const a of test.stateAssertions) {
    if ('unavailable' in a) test.oracleIssues.push(a.unavailable);
  }
}

function parseCase(file: string, input: unknown, context: string): TestCase {
  requireData(object(input) && text(input.id) && text(input.category), context + ' needs an id and category');
  requireData(input.description === undefined || text(input.description), context + '.description must be a nonempty string');
  requireData(input.skip === undefined || text(input.skip), context + '.skip must give a reason');
  requireData(input.required === undefined || typeof input.required === 'boolean', context + '.required must be a boolean');
  const tags = input.tags ?? [];
  const oracleIssues = input.oracleIssues ?? [];
  requireData(Array.isArray(tags) && tags.every(text), context + '.tags must contain strings');
  requireData(Array.isArray(oracleIssues) && oracleIssues.every(text), context + '.oracleIssues must contain strings');
  const rawLanes = input.lanes;
  requireData(Array.isArray(rawLanes) && rawLanes.length > 0, context + '.lanes must be a nonempty array');
  const ids = new Set<string>();
  const lanes: Group[][] = rawLanes.map((lane, i) => {
    requireData(Array.isArray(lane) && lane.length > 0, context + '.lanes[' + i + '] must contain groups');
    return lane.map((group, j) => {
      const here = context + '.lanes[' + i + '][' + j + ']';
      requireData(object(group) && Array.isArray(group.steps) && group.steps.length > 0, here + '.steps must contain requests');
      const staggerMs = group.staggerMs === undefined ? 0 : milliseconds(group.staggerMs, here + '.staggerMs');
      const steps = group.steps.map((item, k) => {
        const s = step(item, here + '.steps[' + k + ']');
        requireData(!ids.has(s.id), here + ': duplicate step ID ' + s.id);
        ids.add(s.id);
        milliseconds(s.delayMs + k * staggerMs, here + ' combined delay');
        return s;
      });
      return { staggerMs, steps };
    });
  });
  const rawAssertions = input.stateAssertions ?? [];
  requireData(Array.isArray(rawAssertions), context + '.stateAssertions must be an array');
  const stateAssertions: StateAssertion[] = rawAssertions.map((item, i) => {
    const here = context + '.stateAssertions[' + i + ']';
    requireData(object(item), here + ' must be an object');
    if (text(item.unavailable)) return { unavailable: item.unavailable };
    requireData(text(item.step) && ids.has(item.step), here + ' must reference an existing probe step');
    return { step: item.step, ...assertion(item, here) };
  });
  const test: TestCase = {
    id: input.id, category: input.category, file, description: input.description, tags,
    skip: input.skip, required: input.required ?? true, lanes, stateAssertions, oracleIssues: [...oracleIssues],
  };
  checkOracle(test);
  return test;
}

function official(file: string, raw: Record<string, unknown>): TestCase {
  requireData(text(raw.night) && Array.isArray(raw.deliveries) && Array.isArray(raw.waves), 'official fixture needs night, deliveries and waves');
  const deliveries = raw.deliveries.map((item, i) => {
    requireData(object(item) && object(item.event) && integer(item.event.seq), 'invalid official delivery ' + (i + 1));
    requireData(item.wave === 'seq' || item.wave === 'ooo', 'unsupported delivery wave at seq ' + item.event.seq);
    return {
      block: item.block, wave: item.wave, sequence: item.event.seq,
      step: {
        id: 'delivery-' + (i + 1), sequence: item.event.seq,
        label: 'seq ' + item.event.seq + ' ' + String(item.event.type),
        request: { json: item.event },
        expected: { status: item.status, ...(Object.hasOwn(item, 'body') ? { body: item.body } : {}) },
      },
    };
  });
  const seen = new Set<number>();
  const groups = [];
  for (const d of deliveries) {
    if (d.wave === 'seq') {
      groups.push({ steps: [d.step] });
      continue;
    }
    requireData(integer(d.block) && d.block >= 0, 'invalid wave block at seq ' + d.sequence);
    if (seen.has(d.block)) continue;
    const wave = raw.waves[d.block];
    const members = deliveries.filter(other => other.wave === 'ooo' && other.block === d.block);
    requireData(object(wave) && wave.kind === 'ooo' && Array.isArray(wave.order) &&
      wave.order.length === members.length && new Set(wave.order).size === members.length &&
      new Set(members.map(m => m.sequence)).size === members.length, 'invalid official wave ' + d.block);
    const steps = wave.order.map(seq => {
      const member = members.find(m => m.sequence === seq);
      requireData(member, 'wave lists a nonexistent seq ' + seq);
      return member.step;
    });
    // ASSUMPTION: Use the repository's established 50 ms replay delay for this untimed fixture wave.
    groups.push({ staggerMs: 50, steps });
    seen.add(d.block);
  }
  requireData(seen.size === raw.waves.length, 'unused official wave declarations');
  return parseCase(file, {
    id: 'night-0', category: 'night0', description: 'Official Night 0 (' + raw.night + ')',
    tags: ['ordering'], lanes: [groups],
  }, 'official fixture');
}

export interface Discovery { files: string[]; cases: TestCase[]; errors: Result[] }

export function datasetError(file: string, message: string, id?: string, category = 'discovery'): Result {
  return {
    id: id ?? file, file, scope: id ? 'case' : 'dataset', category, required: true, durationMs: 0, status: 'ERROR',
    steps: [], stateMismatches: [], oracleIssues: [], error: { kind: 'dataset', message },
  };
}

export async function discover(roots: string[]): Promise<Discovery> {
  const files = new Set<string>();
  const directories = new Set<string>();
  const cases: TestCase[] = [];
  const errors: Result[] = [];
  const pathLabel = (path: string) => relative(process.cwd(), path) || path;

  async function collect(path: string): Promise<void> {
    try {
      const resolved = await realpath(path);
      const info = await stat(resolved);
      if (info.isDirectory()) {
        if (directories.has(resolved)) return;
        directories.add(resolved);
        for (const entry of (await readdir(resolved)).sort()) await collect(resolve(resolved, entry));
      } else if (info.isFile()) {
        files.add(resolved);
      } else {
        errors.push(datasetError(pathLabel(path), 'Unsupported dataset entry'));
      }
    } catch (error) {
      errors.push(datasetError(pathLabel(path), String(error)));
    }
  }
  for (const root of roots) await collect(resolve(root));

  const ids = new Set<string>();
  function add(test: TestCase) {
    if (ids.has(test.id)) errors.push(datasetError(test.file, 'Duplicate test case ID: ' + test.id, test.id, test.category));
    else {
      ids.add(test.id);
      cases.push(test);
    }
  }
  for (const path of [...files].sort()) {
    const file = pathLabel(path);
    try {
      const extension = extname(path).toLowerCase();
      requireData(extension === '.json' || extension === '.jsonl' || extension === '.ndjson',
        'Unsupported dataset format ' + (extension || '(no extension)'));
      const raw = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '');
      if (extension === '.json') {
        const root: unknown = JSON.parse(raw);
        requireData(object(root), 'Dataset root must be a JSON object');
        if (Object.hasOwn(root, 'night') || Object.hasOwn(root, 'deliveries')) {
          add(official(file, root));
          continue;
        }
        requireData(root.format === FORMAT && Array.isArray(root.cases) && root.cases.length > 0,
          'Expected an official Night 0 fixture or ' + FORMAT + ' with nonempty cases');
        root.cases.forEach((item, i) => {
          const label = file + '#' + (i + 1);
          try {
            add(parseCase(file, item, label));
          } catch (error) {
            errors.push(datasetError(file, String(error), object(item) && text(item.id) ? item.id : label,
              object(item) && text(item.category) ? item.category : 'discovery'));
          }
        });
      } else {
        let count = 0;
        raw.split(/\r?\n/).forEach((line, i) => {
          if (!line.trim()) return;
          count++;
          const label = file + ':' + (i + 1);
          try {
            add(parseCase(file, JSON.parse(line), label));
          } catch (error) {
            errors.push(datasetError(file, label + ' ' + String(error), label));
          }
        });
        requireData(count > 0, 'No cases in line-delimited dataset');
      }
    } catch (error) {
      errors.push(datasetError(file, String(error)));
    }
  }
  return { files: [...files].sort().map(pathLabel), cases, errors };
}
