export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonPath = (string | number)[];
export type Status = 'PASS' | 'FAIL' | 'ERROR' | 'SKIPPED' | 'ORACLE_PENDING';

export type Assertion = { path: JsonPath } & ({ equals: Json } | { absent: true });
export type StateAssertion = (Assertion & { step: string }) | { unavailable: string };
export type RequestSpec = { endpoint: 'health' } | { endpoint: 'decide'; json: Json } | { endpoint: 'decide'; raw: string };

export interface Expected {
  status?: number;
  body?: Json;
  mode: 'exact' | 'partial' | 'verdict';
  assertions: Assertion[];
}

export interface Step {
  id: string;
  label: string;
  sequence?: number;
  delayMs: number;
  request: RequestSpec;
  expected?: Expected;
}

export interface Group { staggerMs: number; steps: Step[] }

export interface TestCase {
  id: string;
  file: string;
  category: string;
  tags: string[];
  description?: string;
  required: boolean;
  skip?: string;
  lanes: Group[][];
  stateAssertions: StateAssertion[];
  oracleIssues: string[];
}

export type Value = { present: true; value: Json } | { present: false };
export interface Difference {
  path: string;
  expected: Value;
  actual: Value;
  detail?: string;
}
export interface Response {
  status: number;
  json: Value;
  raw: string;
}
export interface Diagnostic {
  kind: 'dataset' | 'backend-connection' | 'isolation' | 'framework';
  message: string;
}
export interface StepResult {
  id: string;
  label: string;
  sequence?: number;
  request: RequestSpec;
  expected?: Expected;
  actual?: Response;
  startedMs?: number;
  durationMs: number;
  mismatches: Difference[];
  error?: Diagnostic;
}
export interface Result {
  id: string;
  scope: 'case' | 'dataset' | 'run';
  file: string;
  category: string;
  required: boolean;
  status: Status;
  durationMs: number;
  steps: StepResult[];
  stateAssertions?: StateAssertion[];
  stateMismatches: (Difference & { step: string })[];
  oracleIssues: string[];
  error?: Diagnostic;
  reason?: string;
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
