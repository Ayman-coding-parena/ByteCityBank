import { money, moneyIn } from './events';
import { factNames, getFact } from './features';
import { evaluate } from './rules/evaluate';
import { dhakaDay, dhakaHour, parseTs } from './time';
import type { CompiledRuleset, Decision, FactCtx, Hist, Result } from './types';

interface Hold { acct: string; amount: number; internalTo?: string; open: boolean }
interface SessionConfig {
  night_start: string;
  night_end: string;
  gap_timeout_ms: number;
  hold_capacity_per_hour: number;
  accounts: { account_id: string; customer_id: string; balance: number }[];
  rules: { version: string; default: CompiledRuleset['default']; rules: unknown[] };
}

type HoldHour = `${string}-${number}`;

interface MoneyBody {
  decision: Decision;
  reason_codes: string[];
  matched_rules: string[];
  actions: { type: 'FREEZE'; account_id: string }[];
  balance_after: number;
  facts?: Record<string, string | number | boolean | null>;
  explanation: string;
}

export interface Session {
  config: SessionConfig;
  accounts: Map<string, { avail: number }>;
  frozen: Set<string>;
  holds: Map<number, Hold>;
  holdUse: Map<HoldHour, number>;
  fraudPayees: Set<string>;
  history: Hist[];
  responses: Map<number, Result>;
  rs: CompiledRuleset | null;
}

export const ack = (): Result => ({
  status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] },
});
export const failure = (status: number, error: string): Result => ({ status, body: { error } });
export const compileFailure = (): Result => failure(422, 'COMPILATION_FAILED');

export function newSession(startEv: any, rs: CompiledRuleset | null): Session {
  const config: SessionConfig = startEv.config;
  return {
    config,
    accounts: new Map(config.accounts.map(({ account_id, balance }) => [account_id, { avail: balance }])),
    frozen: new Set(), holds: new Map(), holdUse: new Map(),
    fraudPayees: new Set(), history: [], responses: new Map(), rs,
  };
}

export function unknownAccount(s: Session, ev: any): boolean {
  return money.has(ev.type) && (!s.accounts.has(ev.account_id) ||
    (ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' && !s.accounts.has(ev.counterparty.account_id)));
}

function post(s: Session, account: string, change: number): void {
  s.accounts.get(account)!.avail += change;
}

function analystVerdict(s: Session, ev: any): void {
  if (ev.verdict === 'FRAUD') {
    const original = s.history.find(event => event.seq === ev.ref_seq);
    if (original?.type === 'TRANSFER') s.fraudPayees.add(original.ev.counterparty.account_id);
  }
  const hold = s.holds.get(ev.ref_seq);
  if (!hold?.open || s.responses.get(ev.ref_seq)?.body.decision !== 'HOLD') return;
  if (ev.verdict === 'FRAUD') post(s, hold.acct, hold.amount);
  else if (hold.internalTo !== undefined) post(s, hold.internalTo, hold.amount);
  hold.open = false;
}

function explanation(body: Omit<MoneyBody, 'explanation'>): string {
  const rules = body.matched_rules.length ? ' by ' + body.matched_rules.join(', ') : '';
  const facts = Object.entries(body.facts ?? {}).map(([name, value]) => `${name}=${value}`);
  const detail = facts.length ? '; facts: ' + facts.join(', ') : '';
  return `${body.decision}${rules} (${body.reason_codes.join(', ')})${detail}.`;
}

function moneyResult(s: Session, account: string, decision: Decision, reasons: string[],
  matched: string[] = [], actions: MoneyBody['actions'] = [], facts?: MoneyBody['facts']): Result {
  const body = {
    decision, reason_codes: reasons.length ? reasons : ['NONE'], matched_rules: matched, actions,
    balance_after: s.accounts.get(account)!.avail, ...(facts === undefined ? {} : { facts }),
  };
  return { status: 200, body: { ...body, explanation: explanation(body) } };
}

function processMoney(s: Session, ev: any, tsMs: number): Result {
  const { account_id: account, amount } = ev;
  const available = s.accounts.get(account)!.avail;
  if (moneyIn.has(ev.type)) {
    post(s, account, amount);
    return moneyResult(s, account, 'APPROVE', ['NONE']);
  }
  if (s.frozen.has(account)) return moneyResult(s, account, 'DECLINE', ['ACCOUNT_FROZEN']);
  if (available < amount) return moneyResult(s, account, 'DECLINE', ['INSUFFICIENT_FUNDS']);

  const rs = s.rs ?? { version: s.config.rules.version, default: s.config.rules.default, rules: [] };
  const context: FactCtx = { ev, tsMs, history: s.history, balanceBefore: available, fraudPayees: s.fraudPayees };
  const values = new Map<string, ReturnType<typeof getFact>>();
  const get = (name: string) => {
    if (!values.has(name)) values.set(name, getFact(name, context));
    return values.get(name);
  };
  let { decision, reasons, matched, freezeRule } = evaluate(rs, get);
  const facts = Object.fromEntries(factNames(rs).map(name => [name, get(name) ?? null]));
  if (decision === 'HOLD') {
    const hour: HoldHour = `${dhakaDay(tsMs)}-${dhakaHour(tsMs)}`;
    const used = s.holdUse.get(hour) ?? 0;
    if (used >= s.config.hold_capacity_per_hour) {
      decision = 'APPROVE';
      reasons = ['HOLD_CAPACITY_EXCEEDED'];
    } else {
      s.holdUse.set(hour, used + 1);
    }
  }
  const actions: MoneyBody['actions'] = [];
  if (decision === 'DECLINE' && freezeRule) {
    s.frozen.add(account);
    actions.push({ type: 'FREEZE', account_id: account });
  }
  const internalTo = ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' ? ev.counterparty.account_id : undefined;
  if (decision !== 'DECLINE') {
    post(s, account, -amount);
    if (decision === 'HOLD') s.holds.set(ev.seq, { acct: account, amount, internalTo, open: true });
    else if (internalTo !== undefined) post(s, internalTo, amount);
  }
  return moneyResult(s, account, decision, reasons, matched, actions, facts);
}

export function process(s: Session, ev: any, rs?: CompiledRuleset | null): Result {
  if (unknownAccount(s, ev)) return failure(400, 'UNKNOWN_ACCOUNT');
  const tsMs = parseTs(ev.ts);
  let result = ack();
  if (money.has(ev.type)) {
    result = processMoney(s, ev, tsMs);
  } else if (ev.type === 'ANALYST_VERDICT') {
    analystVerdict(s, ev);
  } else if (ev.type === 'SESSION_START') {
    if (rs !== undefined) s.rs = rs;
    if (s.rs === null) result = compileFailure();
  } else if (ev.type === 'RULES_UPDATE') {
    if (rs) s.rs = rs;
    else result = compileFailure();
  }
  s.history.push({ seq: ev.seq, type: ev.type, tsMs, ev });
  s.responses.set(ev.seq, result);
  return result;
}
