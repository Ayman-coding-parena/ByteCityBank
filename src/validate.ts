import { parseTs } from './time';

type Fields = Record<string, (value: any) => boolean>;
type Validation = { ok: true; ev: any } | { ok: false; status: 400; error: string };
interface Block { value: Record<string, unknown>; fields: Fields; nullable?: string }

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const string = (value: unknown) => typeof value === 'string';
const boolean = (value: unknown) => typeof value === 'boolean';
const nonnegative = (value: number) => Number.isInteger(value) && value >= 0;
const positive = (value: number) => Number.isInteger(value) && value > 0;
const timestamp = (value: string) => Number.isFinite(parseTs(value));
const oneOf = (...values: string[]) => (value: string) => values.includes(value);
const dateOrNull = (value: unknown) => value === null ||
  (typeof value === 'string' && timestamp(value + 'T00:00:00+06:00'));

const envelope = { session_id: string, seq: positive, type: string, ts: timestamp, received_at: timestamp };
const customer = {
  id: string, segment: oneOf('STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL'),
  age_band: oneOf('18-25', '26-35', '36-45', '46-59', '60+'),
  account_age_days: nonnegative, last_active_days: nonnegative, avg_monthly_out: nonnegative, home_geo: string,
};
const amount = { customer: object, account_id: string, amount: positive };
const config = {
  night_start: timestamp, night_end: timestamp, hold_capacity_per_hour: nonnegative,
  gap_timeout_ms: nonnegative, accounts: (value: unknown) => Array.isArray(value) && value.every(object), rules: object,
};
const account = { account_id: string, customer_id: string, balance: nonnegative };
const payee = { account_id: string, bank: string, name: string };
const merchant = { id: string, category: string, country: string };

const events: Record<string, Fields> = {
  ANALYST_VERDICT: { ref_seq: positive, verdict: oneOf('FRAUD', 'LEGIT') },
  BENEFICIARY_ADD: { customer: object, beneficiary: object },
  BILL_PAY: { ...amount, biller_category: string },
  CARD_TXN: { ...amount, card_id: string, merchant: object, entry_mode: oneOf('ONLINE', 'POS') },
  DEVICE_CHANGE: { customer: object, old_device_id: string, new_device_id: string },
  LOGIN: { customer: object, device_id: string, geo: string, success: boolean },
  MFS_CASHOUT: { ...amount, agent_id: string, geo: string },
  PASSWORD_RESET: { customer: object, device_id: string, method: string },
  REMITTANCE_IN: { ...amount, source_country: string },
  RULES_UPDATE: { rules: object },
  SALARY_CREDIT: { ...amount, source: string },
  SESSION_END: {},
  SESSION_START: { config: object },
  SIM_SWAP: { customer: object },
  TRANSFER: { ...amount, rail: oneOf('NPSB', 'BEFTN', 'RTGS', 'INTERNAL'), device_id: string, geo: string, counterparty: object },
};

export function hasEventField(type: string, field: string): boolean {
  return field === 'type' ||
    (Object.hasOwn(events, type) && Object.hasOwn(events[type], field)) ||
    (field === 'memo' && (type === 'TRANSFER' || type === 'MFS_CASHOUT'));
}

function missing({ value, fields, nullable }: Block): boolean {
  return Object.keys(fields).some(key => !Object.hasOwn(value, key) || (value[key] === null && key !== nullable));
}

function invalid({ value, fields }: Block): boolean {
  return Object.entries(fields).some(([key, valid]) => !valid(value[key]));
}

function requiredBlocks(ev: Record<string, unknown>, fields: Fields): Block[] {
  const blocks: Block[] = [{ value: ev, fields }];
  function add(key: string, fieldsOfBlock: Fields, nullable?: string) {
    const value = ev[key];
    if (Object.hasOwn(fields, key) && object(value)) {
      blocks.push({ value, fields: fieldsOfBlock, nullable });
      return value;
    }
  }

  add('customer', customer);
  add('beneficiary', payee);
  add('merchant', merchant);
  add('counterparty', { ...payee, first_seen: dateOrNull }, 'first_seen');
  const accounts = add('config', config)?.accounts;
  if (Array.isArray(accounts)) {
    for (const value of accounts) {
      if (object(value)) blocks.push({ value, fields: account });
    }
  }
  return blocks;
}

function invalidValues(ev: any): boolean {
  return (ev.type === 'SESSION_START') !== (ev.seq === 1) ||
    parseTs(ev.received_at) < parseTs(ev.ts) ||
    (ev.type === 'SESSION_START' && parseTs(ev.config.night_end) < parseTs(ev.config.night_start)) ||
    ((ev.type === 'TRANSFER' || ev.type === 'MFS_CASHOUT') && ev.memo != null && !string(ev.memo));
}

export function validate(raw: string): Validation {
  const fail = (error: string): Validation => ({ ok: false, status: 400, error });
  let ev: any;
  try {
    ev = JSON.parse(raw);
  } catch {
    return fail('MALFORMED_JSON');
  }
  if (!object(ev)) return fail('MALFORMED_JSON');
  const header = { value: ev, fields: envelope };
  if (missing(header)) return fail('MISSING_FIELD');
  const { type } = ev;
  if (typeof type !== 'string') return fail('INVALID_FIELD');
  if (!Object.hasOwn(events, type)) return fail('UNKNOWN_TYPE');
  const blocks = requiredBlocks(ev, events[type]);
  if (blocks.some(missing)) return fail('MISSING_FIELD');
  if (invalid(header) || blocks.some(invalid) || invalidValues(ev)) return fail('INVALID_FIELD');
  return { ok: true, ev };
}
