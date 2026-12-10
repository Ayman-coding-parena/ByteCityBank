import type { CompiledRuleset, Cond, Decision } from '../types';

const severity: Record<Decision, number> = { APPROVE: 0, HOLD: 1, DECLINE: 2 };
const folded = (value: string) => value.normalize('NFC').toLowerCase();

function matches(condition: Cond, get: (name: string) => unknown): boolean {
  if ('all' in condition) return condition.all.every(child => matches(child, get));
  if ('any' in condition) return condition.any.some(child => matches(child, get));
  if ('not' in condition) return !matches(condition.not, get);

  const fact = get(condition.fact);
  const { op, value } = condition;
  if (op === 'is_missing') return fact == null;
  if (typeof fact !== 'string' && typeof fact !== 'number' && typeof fact !== 'boolean') return false;
  switch (op) {
    case 'eq': return fact === value;
    case 'neq': return typeof fact === typeof value && fact !== value;
    case 'in': return Array.isArray(value) && value.includes(fact);
    case 'not_in': return Array.isArray(value) && !value.includes(fact);
    case 'contains_any':
      return typeof fact === 'string' && Array.isArray(value) && value.every(item => typeof item === 'string') &&
        value.some(item => folded(fact).includes(folded(item)));
    case 'gt': return typeof fact === 'number' && typeof value === 'number' && Number.isInteger(value) && fact > value;
    case 'gte': return typeof fact === 'number' && typeof value === 'number' && Number.isInteger(value) && fact >= value;
    case 'lt': return typeof fact === 'number' && typeof value === 'number' && Number.isInteger(value) && fact < value;
    case 'lte': return typeof fact === 'number' && typeof value === 'number' && Number.isInteger(value) && fact <= value;
  }
}

function combineMatches(outcomes: CompiledRuleset['rules'][number]['then'][]): { decision: Decision; reasons: string[] } {
  // ASSUMPTION: The PDFs omit how to combine matching outcomes. Use the most restrictive
  // decision and report distinct non-NONE matched reasons in evaluation order.
  let decision: Decision = 'APPROVE';
  const reasons = new Set<string>();
  for (const outcome of outcomes) {
    if (severity[outcome.decision] > severity[decision]) decision = outcome.decision;
    if (outcome.reason !== 'NONE') reasons.add(outcome.reason);
  }
  return { decision, reasons: [...reasons] };
}

export function evaluate(rs: CompiledRuleset, get: (name: string) => unknown): {
  decision: Decision; reasons: string[]; matched: string[]; freezeRule: boolean;
} {
  const matched: string[] = [];
  const outcomes: CompiledRuleset['rules'][number]['then'][] = [];
  for (const rule of rs.rules) {
    if (!matches(rule.when, get)) continue;
    matched.push(rule.id);
    outcomes.push(rule.then);
    if (rule.stop) break;
  }
  const outcome = outcomes.length ? combineMatches(outcomes) : { decision: rs.default.decision, reasons: [rs.default.reason] };
  return { ...outcome, matched, freezeRule: outcomes.some(rule => rule.decision === 'DECLINE' && rule.freeze) };
}
