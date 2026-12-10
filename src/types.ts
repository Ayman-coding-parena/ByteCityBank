export type Decision = 'APPROVE' | 'HOLD' | 'DECLINE';

export type Cond =
  | { fact: string; op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'not_in' | 'contains_any' | 'is_missing'; value?: unknown }
  | { all: Cond[] } | { any: Cond[] } | { not: Cond };

export interface CompiledRule {
  id: string;
  priority: number;
  when: Cond;
  then: { decision: Decision; reason: string; freeze: boolean };
  stop: boolean;
}

export interface CompiledRuleset {
  version: string;
  default: { decision: Decision; reason: string };
  rules: CompiledRule[];
}

export interface Hist { seq: number; type: string; tsMs: number; ev: any }
export interface FactCtx { ev: any; tsMs: number; history: Hist[]; balanceBefore?: number; fraudPayees: Set<string> }
export type Result = { status: number; body: any };
