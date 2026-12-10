import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';
import type { Result, Status, Value } from './types';

const statuses: Status[] = ['PASS', 'FAIL', 'ERROR', 'SKIPPED', 'ORACLE_PENDING'];
type Counts = Record<Status, number>;

function countsFor(results: Result[]): Counts {
  const counts = { PASS: 0, FAIL: 0, ERROR: 0, SKIPPED: 0, ORACLE_PENDING: 0 };
  for (const result of results) counts[result.status]++;
  return counts;
}

export function summarize(runId: string, files: string[], results: Result[], elapsedMs: number, target: string) {
  const groups = new Map<string, Result[]>();
  for (const result of results) {
    if (!groups.has(result.category)) groups.set(result.category, []);
    groups.get(result.category)!.push(result);
  }
  const categories = [...groups].map(([category, members]) => ({
    category, total: members.length, ...countsFor(members),
  })).sort((a, b) => a.category.localeCompare(b.category));
  const counts = countsFor(results);
  const requiredPending = results.filter(result => result.required &&
    (result.status === 'ORACLE_PENDING' || result.status === 'SKIPPED')).length;
  const overall = counts.PASS > 0 && counts.FAIL === 0 && counts.ERROR === 0 && requiredPending === 0 ? 'PASS' : 'FAIL';
  return {
    runId, target, elapsedMs, datasetsDiscovered: files.length, files,
    testCases: results.filter(result => result.scope === 'case').length,
    totalResults: results.length, counts,
    passRate: results.length ? counts.PASS / results.length * 100 : 0,
    overall, requiredPending, categories,
    failureCategories: categories.filter(row => row.FAIL + row.ERROR > 0)
      .sort((a, b) => b.FAIL + b.ERROR - a.FAIL - a.ERROR || a.category.localeCompare(b.category))
      .map(({ category, FAIL, ERROR }) => ({ category, failures: FAIL, errors: ERROR })),
    criteria: 'PASS requires at least one passing case, zero FAIL or ERROR results, and zero required SKIPPED or ORACLE_PENDING cases.',
  };
}

type Summary = ReturnType<typeof summarize>;

function renderValue(value: Value): string {
  return value.present ? inspect(value.value, { depth: 4, maxArrayLength: 20, maxStringLength: 220 }) : '<missing>';
}

export function printReport(summary: Summary, results: Result[]): void {
  console.log('\nNIGHT WATCH TEST REPORT');
  for (const result of results) {
    console.log('[' + result.status + '] ' + result.id + ' (' + result.category + ') ' + result.durationMs.toFixed(1) + ' ms');
    if (result.reason) console.log('  ' + result.reason);
    if (result.error) console.log('  ' + result.file + ' ' + result.error.kind + ' ' + result.error.message);
    for (const issue of result.oracleIssues) console.log('  Oracle: ' + issue);
    for (const step of result.steps) {
      if (!step.error && !step.mismatches.length) continue;
      const seq = step.sequence === undefined ? '' : ', seq ' + step.sequence;
      console.log('  ' + result.file + ' ' + step.label + seq + ', HTTP ' + (step.actual?.status ?? 'unavailable') +
        ', ' + step.durationMs.toFixed(1) + ' ms');
      if (step.error) {
        console.log('  ' + step.error.kind + ' ' + step.error.message);
        console.log('    expected ' + inspect(step.expected, { depth: 4, maxArrayLength: 20 }));
        console.log('    actual ' + (step.actual?.raw ?? '<no response>'));
      } else if (step.actual && !step.actual.json.present) {
        console.log('    raw response ' + inspect(step.actual.raw, { maxStringLength: 220 }));
      }
      for (const mismatch of step.mismatches) {
        console.log('    ' + mismatch.path + ' expected ' + renderValue(mismatch.expected) + ' | actual ' +
          renderValue(mismatch.actual) + (mismatch.detail ? ' (' + mismatch.detail + ')' : ''));
      }
    }
    for (const mismatch of result.stateMismatches) {
      console.log('  State ' + mismatch.step + ' ' + mismatch.path + ' expected ' + renderValue(mismatch.expected) +
        ' | actual ' + renderValue(mismatch.actual));
    }
  }
  console.log('\nDatasets ' + summary.datasetsDiscovered + ' | Cases ' + summary.testCases + ' | Results ' + summary.totalResults);
  for (const status of statuses) console.log(status.padEnd(16) + summary.counts[status]);
  console.log('Pass rate ' + summary.passRate.toFixed(2) + '%\n\nCATEGORY BREAKDOWN');
  for (const row of summary.categories) console.log(row.category.padEnd(22) + row.PASS + '/' + row.total + ' PASS');
  if (summary.failureCategories.length) {
    console.log('\nFailure categories');
    for (const entry of summary.failureCategories) {
      console.log(entry.category + ' ' + entry.failures + ' FAIL, ' + entry.errors + ' ERROR');
    }
  }
  console.log('\nOVERALL RESULT ' + summary.overall + '\n' + summary.criteria);
}

function escaped(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function json(value: unknown): string {
  return JSON.stringify(value, (_key, item) => typeof item === 'number' && !Number.isFinite(item) ? String(item) : item, 2) + '\n';
}

export function htmlReport(summary: Summary, results: Result[]): string {
  const rows = summary.categories.map(row =>
    '<tr><th scope="row">' + escaped(row.category) + '</th><td>' + row.total + '</td>' +
    statuses.map(status => '<td>' + row[status] + '</td>').join('') + '</tr>').join('\n');
  const cases = results.map(result => {
    const label = result.status + ' — ' + result.id + ' · ' + result.category + ' · ' + result.durationMs.toFixed(1) + ' ms';
    return '<details' + (result.status === 'FAIL' || result.status === 'ERROR' ? ' open' : '') + '><summary class="' + result.status +
      '">' + escaped(label) + '</summary><pre>' + escaped(json(result)) + '</pre></details>';
  }).join('\n');
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Night Watch test report</title><style>' +
    'body{font:16px system-ui;color:#1b2534;margin:2rem auto;padding:0 1rem;max-width:78rem}' +
    'table{width:100%;border-collapse:collapse}th,td{border-bottom:1px solid #cbd5e1;padding:.5rem;text-align:left}' +
    'details{margin:.6rem 0;border:1px solid #cbd5e1;border-radius:.35rem;padding:.6rem}' +
    'summary{cursor:pointer;font-weight:600}pre{white-space:pre-wrap;overflow-wrap:anywhere}' +
    '.PASS{color:#176039}.FAIL,.ERROR{color:#a22525}.ORACLE_PENDING,.SKIPPED{color:#704b12}' +
    '</style><main><h1>Night Watch test report</h1><p>' + escaped(summary.runId) +
    '</p><p>Target ' + escaped(summary.target) + ' · ' + summary.datasetsDiscovered + ' datasets · ' +
    summary.testCases + ' cases · ' + summary.passRate.toFixed(2) + '% pass rate</p><h2 class="' + summary.overall +
    '">' + summary.overall + '</h2><p>' + escaped(summary.criteria) + '</p><h2>Categories</h2><table><thead><tr>' +
    '<th scope="col">Category</th><th scope="col">Total</th>' +
    statuses.map(status => '<th scope="col">' + status + '</th>').join('') +
    '</tr></thead><tbody>' + rows + '</tbody></table><h2>Case details</h2>' + cases + '</main></html>\n';
}

export async function saveReport(directory: string, summary: Summary, results: Result[]): Promise<string> {
  await mkdir(directory, { recursive: true });
  const run = join(directory, summary.runId);
  await mkdir(run);
  await Promise.all([
    writeFile(join(run, 'summary.json'), json(summary)),
    writeFile(join(run, 'results.json'), json(results)),
    writeFile(join(run, 'failures.json'), json(results.filter(result => result.status === 'FAIL' || result.status === 'ERROR'))),
    writeFile(join(run, 'category-summary.json'), json(summary.categories)),
    writeFile(join(run, 'report.html'), htmlReport(summary, results)),
  ]);
  return run;
}

export async function regenerateLatest(directory: string): Promise<string> {
  const runs = (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name.startsWith('run-')).map(entry => entry.name).sort().reverse();
  for (const name of runs) {
    const run = join(directory, name);
    let inputs: string[];
    try {
      inputs = await Promise.all(['summary.json', 'results.json'].map(file => readFile(join(run, file), 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const path = join(run, 'report.html');
    await writeFile(path, htmlReport(JSON.parse(inputs[0]), JSON.parse(inputs[1])));
    return path;
  }
  throw new Error('No completed evaluation run found in ' + directory);
}
