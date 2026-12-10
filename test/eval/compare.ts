import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { object, type Assertion, type Difference, type Expected, type Json, type JsonPath, type Response, type Value } from './types';

const missing: Value = { present: false };
const present = (value: Json): Value => ({ present: true, value });

export function pathString(path: JsonPath): string {
  return '$' + path.map(key => typeof key === 'number' ? '[' + key + ']' :
    /^[A-Za-z_$][\w$]*$/.test(key) ? '.' + key : '[' + JSON.stringify(key) + ']').join('');
}

export function at(value: Value, path: JsonPath): Value {
  let node = value;
  for (const key of path) {
    if (!node.present) return missing;
    const container = node.value;
    if (Array.isArray(container) && typeof key === 'number' && Object.hasOwn(container, key)) node = present(container[key]);
    else if (object(container) && typeof key === 'string' && Object.hasOwn(container, key)) node = present(container[key] as Json);
    else return missing;
  }
  return node;
}

export function compare(expected: Value, actual: Value, partial = false, root: JsonPath = []): Difference[] {
  const mismatches: Difference[] = [];
  function visit(left: Value, right: Value, path: JsonPath): void {
    if (!left.present || !right.present) {
      if (left.present !== right.present) mismatches.push({ path: pathString(path), expected: left, actual: right });
      return;
    }
    const a = left.value;
    const b = right.value;
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        visit(at(left, [i]), at(right, [i]), [...path, i]);
      }
    } else if (object(a) && object(b)) {
      const keys = partial ? Object.keys(a) : new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const key of keys) visit(at(left, [key]), at(right, [key]), [...path, key]);
    } else if (a !== b) {
      mismatches.push({ path: pathString(path), expected: left, actual: right });
    }
  }
  visit(expected, actual, root);
  return mismatches;
}

let knownFacts: Set<string> | undefined;
function isGradedFact(name: string): boolean {
  if (name.startsWith('event.')) return true;
  if (!knownFacts) {
    const table = readFileSync(join(__dirname, '../../src/rules/keywords.txt'), 'utf8');
    const windows: Record<string, number[]> = {
      'f.failed_logins_{N}m': [20, 30, 45, 60], 'f.out_count_{N}m': [10, 15, 20, 25, 30], 'f.out_sum_{N}m': [15, 30, 60, 90],
    };
    const names = [...table.matchAll(/^[ \t]*((?:f|account|txn|counterparty)\.[a-z_0-9{}N]+)[ \t]{2,}/gm)];
    knownFacts = new Set(names.flatMap(([, name]) => windows[name]?.map(n => name.replace('{N}', String(n))) ?? [name]));
  }
  return knownFacts.has(name);
}

function verdict(expected: Json, actual: Value, status: number | undefined): Difference[] {
  if (!object(expected) || !actual.present || !object(actual.value)) return compare(present(expected), actual);
  const result: Difference[] = [];
  for (const key of Object.keys(expected)) {
    if (key !== 'facts' && key !== 'explanation') {
      result.push(...compare(at(present(expected), [key]), at(actual, [key]), false, [key]));
    }
  }
  if (status !== 200) return result;

  const balance = at(actual, ['balance_after']);
  if (Object.hasOwn(expected, 'balance_after')) {
    const explanation = at(actual, ['explanation']);
    if (!explanation.present || typeof explanation.value !== 'string' || !explanation.value.trim()) {
      result.push({ path: '$.explanation', expected: present('nonempty string'), actual: explanation });
    }
  } else if (balance.present && balance.value !== null) {
    result.push({ path: '$.balance_after', expected: missing, actual: balance, detail: 'A non-money response may omit the balance or use null' });
  }

  const expectedFacts = at(present(expected), ['facts']);
  const actualFacts = at(actual, ['facts']);
  if (actualFacts.present && !object(actualFacts.value)) {
    result.push(...compare(expectedFacts.present ? expectedFacts : present({}), actualFacts, false, ['facts']));
  } else {
    const selected = actualFacts.present ? actualFacts : present({});
    if (expectedFacts.present) result.push(...compare(expectedFacts, selected, true, ['facts']));
    const actualKeys = actualFacts.present && object(actualFacts.value) ? Object.keys(actualFacts.value) : [];
    for (const key of actualKeys.filter(isGradedFact)) {
      if (!at(expectedFacts, [key]).present) {
        result.push({ path: pathString(['facts', key]), expected: missing, actual: at(actualFacts, [key]) });
      }
    }
  }
  return result;
}

export function checkAssertion(assertion: Assertion, body: Value): Difference[] {
  const expected = 'equals' in assertion ? present(assertion.equals) : missing;
  return compare(expected, at(body, assertion.path), false, assertion.path);
}

export function compareResponse(expectation: Expected, actual: Response): Difference[] {
  const result = expectation.status === undefined ? [] :
    compare(present(expectation.status), present(actual.status), false, ['status']);
  if (Object.hasOwn(expectation, 'body') && expectation.body !== undefined) {
    result.push(...(expectation.mode === 'verdict'
      ? verdict(expectation.body, actual.json, expectation.status)
      : compare(present(expectation.body), actual.json, expectation.mode === 'partial')));
  }
  for (const assertion of expectation.assertions) result.push(...checkAssertion(assertion, actual.json));
  return result;
}
