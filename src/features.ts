import { moneyOut, outgoing } from './events';
import { dhakaDay, dhakaHour, parseTs } from './time';
import type { CompiledRuleset, Cond, FactCtx, Hist } from './types';
import { hasEventField } from './validate';

type Scalar = string | number | boolean;
type Fact = Scalar | undefined;
type Resolver = (ctx: FactCtx) => Fact;
type Filter = (event: any, ctx: FactCtx) => boolean;

type Feature = {
  name: string;
  types: readonly string[];
  keyField: string;
  window: number | null;
  includeCurrent: boolean;
  filter?: Filter;
  empty: 0 | 'missing';
} & (
  | { agg: 'count'; valuePath?: never }
  | { agg: 'minsSince'; valuePath?: never }
  | { agg: 'sum' | 'max' | 'distinct' | 'latest'; valuePath: string }
);

const MINUTE = 60_000;
const DAY = 86_400_000;
const ACCOUNT = 'account_id';
const AMOUNT = 'amount';
const CUSTOMER = 'customer.id';
const DEVICE = 'device_id';
const CARD = 'card_id';
const PAYEE = 'counterparty.account_id';
const FAILED: Filter = event => event.success === false;
const SUCCEEDED: Filter = event => event.success === true;
const TRANSFERS = ['TRANSFER'];
const CASH = ['MFS_CASHOUT'];
const CARDS = ['CARD_TXN'];
const LOGINS = ['LOGIN'];
const RESETS = ['PASSWORD_RESET'];
const CHANGES = ['DEVICE_CHANGE'];

const eventPaths = new Set([
  'type', AMOUNT, ACCOUNT, CUSTOMER, 'customer.segment', 'customer.age_band',
  'customer.account_age_days', 'customer.last_active_days', 'customer.avg_monthly_out',
  'customer.home_geo', 'geo', DEVICE, 'rail', 'memo', PAYEE, 'counterparty.bank',
  'counterparty.name', 'counterparty.first_seen', 'agent_id', CARD, 'merchant.id',
  'merchant.category', 'merchant.country', 'entry_mode', 'biller_category', 'source',
  'source_country', 'success', 'old_device_id', 'new_device_id', 'method',
  'beneficiary.account_id', 'beneficiary.bank', 'beneficiary.name', 'ref_seq', 'verdict',
]);

const featureEntries: Feature[] = [
  { name: 'f.agents_90m', types: CASH, keyField: ACCOUNT, window: 90, includeCurrent: true,
    agg: 'distinct', valuePath: 'agent_id', empty: 0 },
  { name: 'f.bills_20m', types: ['BILL_PAY'], keyField: ACCOUNT, window: 20, includeCurrent: false,
    agg: 'count', empty: 0 },
  { name: 'f.card_30m', types: CARDS, keyField: CARD, window: 30, includeCurrent: false,
    agg: 'count', empty: 0 },
  { name: 'f.card_cnt_5m', types: CARDS, keyField: CARD, window: 5, includeCurrent: false,
    agg: 'count', empty: 0 },
  { name: 'f.card_count_10m', types: CARDS, keyField: CARD, window: 10, includeCurrent: false,
    agg: 'count', empty: 0 },
  { name: 'f.card_max_120m', types: CARDS, keyField: CARD, window: 120, includeCurrent: true,
    agg: 'max', valuePath: AMOUNT, empty: 'missing' },
  { name: 'f.card_max_30m', types: CARDS, keyField: CARD, window: 30, includeCurrent: false,
    agg: 'max', valuePath: AMOUNT, empty: 'missing' },
  { name: 'f.card_txn_15m', types: CARDS, keyField: CARD, window: 15, includeCurrent: false,
    agg: 'count', empty: 0 },
  { name: 'f.cash_count_60m', types: CASH, keyField: CUSTOMER, window: 60, includeCurrent: false,
    agg: 'count', empty: 0 },
  { name: 'f.cash_max_45m', types: CASH, keyField: ACCOUNT, window: 45, includeCurrent: false,
    agg: 'max', valuePath: AMOUNT, empty: 'missing' },
  { name: 'f.cashouts_10m', types: CASH, keyField: ACCOUNT, window: 10, includeCurrent: false,
    agg: 'count', empty: 0 },
  { name: 'f.cp_senders_30m', types: TRANSFERS, keyField: PAYEE, window: 30, includeCurrent: true,
    agg: 'distinct', valuePath: ACCOUNT, empty: 0 },
  { name: 'f.cust_amt_60m', types: ['TRANSFER', 'LOGIN'], keyField: CUSTOMER, window: 60, includeCurrent: false,
    agg: 'sum', valuePath: AMOUNT, empty: 0 },
  { name: 'f.dev_big_60m', types: ['TRANSFER', 'MFS_CASHOUT'], keyField: DEVICE, window: 60, includeCurrent: false,
    agg: 'count', filter: ev => typeof ev.amount === 'number' && ev.amount >= 10000, empty: 0 },
  { name: 'f.dev_fail_30m', types: LOGINS, keyField: DEVICE, window: 30, includeCurrent: false,
    agg: 'count', filter: FAILED, empty: 0 },
  { name: 'f.dev_people_60m', types: ['LOGIN', 'TRANSFER'], keyField: DEVICE, window: 60, includeCurrent: false,
    agg: 'distinct', valuePath: CUSTOMER, empty: 0 },
  { name: 'f.devices_60m', types: LOGINS, keyField: CUSTOMER, window: 60, includeCurrent: false,
    agg: 'distinct', valuePath: DEVICE, empty: 0 },
  { name: 'f.failed_25m', types: LOGINS, keyField: CUSTOMER, window: 25, includeCurrent: false,
    agg: 'count', filter: FAILED, empty: 0 },
  { name: 'f.last_memo', types: TRANSFERS, keyField: ACCOUNT, window: null, includeCurrent: false,
    agg: 'latest', valuePath: 'memo', empty: 'missing' },
  { name: 'f.last_out_memo', types: ['TRANSFER', 'MFS_CASHOUT'], keyField: ACCOUNT, window: null, includeCurrent: false,
    agg: 'latest', valuePath: 'memo', empty: 'missing' },
  { name: 'f.last_reset_method', types: RESETS, keyField: CUSTOMER, window: null, includeCurrent: false,
    agg: 'latest', valuePath: 'method', empty: 'missing' },
  { name: 'f.mins_since_device_change', types: CHANGES, keyField: CUSTOMER, window: null, includeCurrent: false,
    agg: 'minsSince', empty: 'missing' },
  { name: 'f.mins_since_fail', types: LOGINS, keyField: CUSTOMER, window: null, includeCurrent: false,
    agg: 'minsSince', filter: FAILED, empty: 'missing' },
  { name: 'f.mins_since_login', types: LOGINS, keyField: CUSTOMER, window: null, includeCurrent: false,
    agg: 'minsSince', filter: SUCCEEDED, empty: 'missing' },
  { name: 'f.mins_since_out', types: outgoing, keyField: ACCOUNT, window: null, includeCurrent: false,
    agg: 'minsSince', empty: 'missing' },
  { name: 'f.mins_since_reset', types: RESETS, keyField: CUSTOMER, window: null, includeCurrent: false,
    agg: 'minsSince', empty: 'missing' },
  { name: 'f.mins_since_sim_swap', types: ['SIM_SWAP'], keyField: CUSTOMER, window: null, includeCurrent: false,
    agg: 'minsSince', empty: 'missing' },
  { name: 'f.new_device', types: CHANGES, keyField: CUSTOMER, window: null, includeCurrent: false,
    agg: 'latest', valuePath: 'new_device_id', empty: 'missing' },
  { name: 'f.out_cnt_60m', types: outgoing, keyField: ACCOUNT, window: 60, includeCurrent: false,
    agg: 'count', empty: 0 },
  { name: 'f.out_new_sum_90m', types: TRANSFERS, keyField: ACCOUNT, window: 90, includeCurrent: false,
    agg: 'sum', valuePath: AMOUNT, filter: ev => ev.counterparty?.first_seen == null, empty: 0 },
  { name: 'f.out_sum_30m_inc', types: outgoing, keyField: ACCOUNT, window: 30, includeCurrent: true,
    agg: 'sum', valuePath: AMOUNT, empty: 0 },
  { name: 'f.payers_60m', types: TRANSFERS, keyField: PAYEE, window: 60, includeCurrent: false,
    agg: 'distinct', valuePath: ACCOUNT, empty: 0 },
  { name: 'f.senders_15m', types: TRANSFERS, keyField: PAYEE, window: 15, includeCurrent: true,
    agg: 'distinct', valuePath: ACCOUNT, empty: 0 },
  { name: 'f.senders_to_cp_60m', types: TRANSFERS, keyField: PAYEE, window: 60, includeCurrent: true,
    agg: 'distinct', valuePath: ACCOUNT, empty: 0 },
  { name: 'f.small_card_10m', types: CARDS, keyField: CARD, window: 10, includeCurrent: false,
    agg: 'count', filter: ev => typeof ev.amount === 'number' && ev.amount <= 100, empty: 0 },
  { name: 'f.tr_max_60m', types: TRANSFERS, keyField: ACCOUNT, window: 60, includeCurrent: false,
    agg: 'max', valuePath: AMOUNT, empty: 'missing' },
  ...[20, 30, 45, 60].map((window): Feature => ({
    name: 'f.failed_logins_' + window + 'm', types: LOGINS, keyField: CUSTOMER, window,
    includeCurrent: false, agg: 'count', filter: FAILED, empty: 0,
  })),
  ...[10, 15, 20, 25, 30].map((window): Feature => ({
    name: 'f.out_count_' + window + 'm', types: outgoing, keyField: ACCOUNT, window,
    includeCurrent: false, agg: 'count', empty: 0,
  })),
  ...[15, 30, 60, 90].map((window): Feature => ({
    name: 'f.out_sum_' + window + 'm', types: outgoing, keyField: ACCOUNT, window,
    includeCurrent: false, agg: 'sum', valuePath: AMOUNT, empty: 0,
  })),
];

const features = new Map(featureEntries.map(entry => [entry.name, entry]));
const beneficiaryAdd: Feature = {
  name: 'counterparty.mins_since_beneficiary_add',
  types: ['BENEFICIARY_ADD'], keyField: CUSTOMER, window: null, includeCurrent: false,
  filter: (event, ctx) => at(event, 'beneficiary.account_id') === at(ctx.ev, PAYEE),
  agg: 'minsSince', empty: 'missing',
};

function at(event: unknown, path: string): Fact {
  let value = event;
  for (const key of path.split('.')) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, key)) return;
    value = (value as Record<string, unknown>)[key];
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
}

function eventFact(event: { type: string }, path: string): Fact {
  return hasEventField(event.type, path.split('.', 1)[0]) ? at(event, path) : undefined;
}

function evaluateFeature(feature: Feature, ctx: FactCtx): Fact {
  const { ev, tsMs, history } = ctx;
  const { types, keyField, window, includeCurrent, filter, agg, valuePath } = feature;
  const key = eventFact(ev, keyField);
  if (key === undefined) return;

  const start = window === null ? undefined : tsMs - window * MINUTE;
  const qualifies = (item: Pick<Hist, 'ev' | 'tsMs' | 'type'>) =>
    types.includes(item.type) &&
    (start === undefined || (item.tsMs >= start && item.tsMs <= tsMs)) &&
    eventFact(item.ev, keyField) === key && (!filter || filter(item.ev, ctx));
  const current = { ev, tsMs, type: ev.type };
  const currentMatch = includeCurrent && qualifies(current) ? current : undefined;
  const empty = feature.empty === 'missing' ? undefined : feature.empty;

  if (agg === 'latest' || agg === 'minsSince') {
    const hit = currentMatch ?? history.findLast(qualifies);
    if (!hit) return empty;
    return agg === 'latest' ? at(hit.ev, valuePath) : Math.floor((tsMs - hit.tsMs) / MINUTE);
  }

  const events: Pick<Hist, 'ev' | 'tsMs' | 'type'>[] = history.filter(qualifies);
  if (currentMatch) events.push(currentMatch);
  if (events.length === 0) return empty;
  if (agg === 'count') return events.length;

  const values = events.map(item => at(item.ev, valuePath));
  if (agg === 'distinct') return new Set(values.filter(value => value !== undefined)).size;

  const amounts = values.filter((value): value is number => typeof value === 'number');
  if (agg === 'sum') return amounts.reduce((total, amount) => total + amount, 0);
  return amounts.reduce<number | undefined>(
    (largest, amount) => largest === undefined || amount > largest ? amount : largest, empty,
  );
}

const builtins: Record<string, Resolver> = {
  'account.balance': ctx => moneyOut.has(ctx.ev.type) ? ctx.balanceBefore : undefined,
  'txn.hour': ctx => moneyOut.has(ctx.ev.type) ? dhakaHour(ctx.tsMs) : undefined,
  'txn.geo_is_home': ({ ev }) => {
    const geo = eventFact(ev, 'geo');
    return moneyOut.has(ev.type) && typeof geo === 'string' ? geo === ev.customer.home_geo : undefined;
  },
  'txn.amount_pct_of_monthly_avg': ({ ev }) => moneyOut.has(ev.type) ?
    Math.floor(ev.amount * 100 / Math.max(1, ev.customer.avg_monthly_out)) : undefined,
  'counterparty.is_new': ({ ev }) => ev.type === 'TRANSFER' ? ev.counterparty.first_seen === null : undefined,
  'counterparty.first_seen_days': ({ ev, tsMs }) => ev.type === 'TRANSFER' && ev.counterparty.first_seen != null ?
    (parseTs(dhakaDay(tsMs) + 'T00:00:00+06:00') - parseTs(ev.counterparty.first_seen + 'T00:00:00+06:00')) / DAY : undefined,
  'counterparty.confirmed_fraud': ({ ev, fraudPayees }) =>
    ev.type === 'TRANSFER' ? fraudPayees.has(ev.counterparty.account_id) : undefined,
  'counterparty.mins_since_beneficiary_add': ctx => ctx.ev.type === 'TRANSFER' && at(ctx.ev, PAYEE) !== undefined ?
    evaluateFeature(beneficiaryAdd, ctx) : undefined,
};

export function factNames(rs: CompiledRuleset): string[] {
  const names = new Set<string>();
  function visit(cond: Cond): void {
    if ('fact' in cond) {
      if (!cond.fact.startsWith('event.')) names.add(cond.fact);
    } else if ('not' in cond) {
      visit(cond.not);
    } else {
      ('all' in cond ? cond.all : cond.any).forEach(visit);
    }
  }
  rs.rules.forEach(rule => visit(rule.when));
  return [...names];
}

export function getFact(name: string, c: FactCtx): string | number | boolean | undefined {
  if (name.startsWith('event.')) {
    const path = name.slice(6);
    return eventPaths.has(path) ? eventFact(c.ev, path) : undefined;
  }
  if (Object.hasOwn(builtins, name)) return builtins[name](c);
  const feature = features.get(name);
  if (feature) return evaluateFeature(feature, c);
}

export function featureIncludesCurrent(name: string): boolean {
  return features.get(name)?.includeCurrent === true;
}

export function isKnownFact(name: string): boolean {
  if (name.startsWith('event.')) return eventPaths.has(name.slice(6));
  return features.has(name) || Object.hasOwn(builtins, name);
}
