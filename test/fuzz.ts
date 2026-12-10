import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { money } from '../src/events';
import { compileRuleset } from '../src/rules/compile';
import { decide, decideRaw, withServer, type WireResponse } from './http-harness';

interface Event {
  session_id: string;
  seq: number;
  type: string;
  ts: string;
  received_at: string;
  [key: string]: unknown;
}

const SHUFFLES = 20;
const PARALLEL_NIGHTS = 4;
const DEBITS = 30;
const APPROVED_DEBITS = 15;
const DEBIT_AMOUNT = 100;
const ORDER_ACCOUNT = 'A-ORDER';
const FREEZE_ACCOUNT = 'A-FREEZE';
const BURST_ACCOUNT = 'A-BURST';
const customer = {
  id: 'C-FUZZ', segment: 'SALARIED', age_band: '26-35',
  account_age_days: 500, last_active_days: 2, avg_monthly_out: 2000, home_geo: 'Dhaka',
};
const customers = {
  [ORDER_ACCOUNT]: customer,
  [FREEZE_ACCOUNT]: { ...customer, id: 'C-FUZZ-FREEZE' },
  [BURST_ACCOUNT]: { ...customer, id: 'C-FUZZ-BURST' },
};
const counterparty = { account_id: 'X-PAYEE', bank: 'Test Bank', name: 'Test Payee', first_seen: null };
const beneficiary = { account_id: counterparty.account_id, bank: counterparty.bank, name: counterparty.name };
const defaultRule = { decision: 'APPROVE', reason: 'NONE' };
const initialRules = { version: 'fuzz-initial', default: defaultRule, rules: [] };
const freezeRules = {
  version: 'fuzz-freeze',
  default: defaultRule,
  rules: [{
    id: 'F-1', priority: 1, enabled: true,
    text: "If the amount is at least 700 Taka, decline it as mule activity, freeze the account, and don't check any further rules.",
  }],
};

function event(session_id: string, seq: number, type: string, fields: Record<string, unknown> = {}): Event {
  const ts = '2026-12-10T23:00:' + String(seq).padStart(2, '0') + '+06:00';
  return { session_id, seq, type, ts, received_at: ts, ...fields };
}

function opening(session: string): Event {
  return event(session, 1, 'SESSION_START', {
    config: {
      night_start: '2026-12-10T22:30:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      gap_timeout_ms: 1500,
      hold_capacity_per_hour: 5,
      accounts: [
        { account_id: ORDER_ACCOUNT, customer_id: customers[ORDER_ACCOUNT].id, balance: 2000 },
        { account_id: FREEZE_ACCOUNT, customer_id: customers[FREEZE_ACCOUNT].id, balance: 1000 },
        { account_id: BURST_ACCOUNT, customer_id: customers[BURST_ACCOUNT].id, balance: APPROVED_DEBITS * DEBIT_AMOUNT },
      ],
      rules: initialRules,
    },
  });
}

function transfer(session: string, seq: number, account_id: keyof typeof customers, amount: number): Event {
  return event(session, seq, 'TRANSFER', { customer: customers[account_id], account_id, amount, counterparty, rail: 'NPSB', device_id: 'D-NEW', geo: 'Dhaka' });
}

function bill(session: string, seq: number, account_id: keyof typeof customers, amount: number): Event {
  return event(session, seq, 'BILL_PAY', { customer: customers[account_id], account_id, amount, biller_category: 'ELECTRICITY' });
}

function update(session: string, seq: number): Event {
  return event(session, seq, 'RULES_UPDATE', { rules: freezeRules });
}

function shuffle<T>(items: T[], seed: number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((seed / 2 ** 32) * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function night(session: string): Event[] {
  return [
    opening(session),
    event(session, 2, 'LOGIN', { customer, device_id: 'D-OLD', geo: 'Dhaka', success: false }),
    event(session, 3, 'SIM_SWAP', { customer }),
    event(session, 4, 'DEVICE_CHANGE', { customer, old_device_id: 'D-OLD', new_device_id: 'D-NEW' }),
    event(session, 5, 'PASSWORD_RESET', { customer, device_id: 'D-NEW', method: 'SMS_OTP' }),
    event(session, 6, 'BENEFICIARY_ADD', { customer, beneficiary }),
    event(session, 7, 'CARD_TXN', {
      customer, account_id: ORDER_ACCOUNT, amount: 19, card_id: 'CARD-FUZZ', entry_mode: 'ONLINE',
      merchant: { id: 'M-FUZZ', category: 'GROCERY', country: 'BD' },
    }),
    bill(session, 8, ORDER_ACCOUNT, 20),
    event(session, 9, 'MFS_CASHOUT', { customer, account_id: ORDER_ACCOUNT, amount: 10, agent_id: 'AGENT-FUZZ', geo: 'Dhaka' }),
    transfer(session, 10, ORDER_ACCOUNT, 700),
    update(session, 11),
    transfer(session, 12, FREEZE_ACCOUNT, 700),
    bill(session, 13, FREEZE_ACCOUNT, 10),
    event(session, 14, 'REMITTANCE_IN', {
      customer: customers[FREEZE_ACCOUNT], account_id: FREEZE_ACCOUNT, amount: 100, source_country: 'MY',
    }),
    event(session, 15, 'SALARY_CREDIT', {
      customer: customers[FREEZE_ACCOUNT], account_id: FREEZE_ACCOUNT, amount: 50, source: 'Synthetic Payroll',
    }),
    event(session, 16, 'ANALYST_VERDICT', { ref_seq: 12, verdict: 'FRAUD' }),
    ...Array.from({ length: DEBITS }, (_, i) => bill(session, 17 + i, BURST_ACCOUNT, DEBIT_AMOUNT)),
    event(session, 17 + DEBITS, 'SESSION_END'),
  ];
}

function assertDuplicate(actual: WireResponse, original: WireResponse, message: string): void {
  assert.equal(actual.status, original.status, message + ' status');
  assert.equal(actual.text, original.text, message + ' body bytes');
}

async function play(baseUrl: string, events: Event[], seed: number | undefined, permutations: Set<string>): Promise<WireResponse[]> {
  const responses = new Map<number, WireResponse>();
  async function send(item: Event) {
    const response = await decide(baseUrl, item);
    assert.equal(response.status, 200, item.session_id + ' seq ' + item.seq + ': ' + response.text);
    if (money.has(item.type)) {
      const available = response.body.balance_after;
      assert.ok(typeof available === 'number' && available >= 0, item.session_id + ' seq ' + item.seq + ' balance');
    }
    responses.set(item.seq, response);
  }

  const firstWave = events.slice(1, 16);
  const debitWave = events.slice(16, 16 + DEBITS);
  const firstOrder = seed === undefined ? firstWave : shuffle(firstWave, seed);
  const debitOrder = seed === undefined ? debitWave : shuffle(debitWave, seed + 71);
  if (seed !== undefined) permutations.add([...firstOrder, ...debitOrder].map(item => item.seq).join(','));

  await send(events[0]);
  await Promise.all(firstOrder.map(send));
  await Promise.all(debitOrder.map(send));
  const repeated = events[16];
  assertDuplicate(await decide(baseUrl, repeated), responses.get(repeated.seq)!, 'completed debit duplicate');
  await send(events[events.length - 1]);
  return events.map(item => responses.get(item.seq)!);
}

function checkLedger(responses: WireResponse[]): void {
  const atSeq = (seq: number) => responses[seq - 1].body;
  assert.equal(atSeq(10).decision, 'APPROVE', 'earlier transfer uses the old rules');
  assert.equal(atSeq(12).decision, 'DECLINE');
  assert.deepEqual(atSeq(12).actions, [{ type: 'FREEZE', account_id: FREEZE_ACCOUNT }]);
  assert.equal(atSeq(13).decision, 'DECLINE');
  assert.deepEqual(atSeq(13).reason_codes, ['ACCOUNT_FROZEN']);
  assert.equal(atSeq(13).balance_after, 1000);
  assert.equal(atSeq(14).decision, 'APPROVE');
  assert.equal(atSeq(14).balance_after, 1100);
  assert.equal(atSeq(15).decision, 'APPROVE');
  assert.equal(atSeq(15).balance_after, 1150);
  for (let i = 0; i < DEBITS; i++) {
    const response = atSeq(17 + i);
    const approved = i < APPROVED_DEBITS;
    assert.equal(response.decision, approved ? 'APPROVE' : 'DECLINE', 'concurrent debit ' + (i + 1));
    assert.deepEqual(response.reason_codes, approved ? ['NONE'] : ['INSUFFICIENT_FUNDS']);
    assert.equal(response.balance_after, Math.max(0, (APPROVED_DEBITS - i - 1) * DEBIT_AMOUNT));
  }
}

async function checkDrop(baseUrl: string): Promise<void> {
  const session = 'FUZZ-DROP';
  assert.equal((await decide(baseUrl, opening(session))).status, 200);
  const later = await decide(baseUrl, bill(session, 3, ORDER_ACCOUNT, 10));
  assert.equal(later.status, 200);
  assert.equal(later.body.balance_after, 1990);
  const late = await decide(baseUrl, bill(session, 2, ORDER_ACCOUNT, 100));
  assert.equal(late.status, 409);
  assert.deepEqual(late.body, { error: 'STALE_SEQ' });
  const next = await decide(baseUrl, bill(session, 4, ORDER_ACCOUNT, 10));
  assert.equal(next.body.balance_after, 1980, 'late copy must leave the balance intact');
}

async function checkInflight(baseUrl: string): Promise<void> {
  const session = 'FUZZ-INFLIGHT';
  assert.equal((await decide(baseUrl, opening(session))).status, 200);
  const postUpdate = transfer(session, 4, FREEZE_ACCOUNT, 700);
  const updateReply = decide(baseUrl, update(session, 3));
  let settled = false;
  const original = decide(baseUrl, postUpdate).finally(() => { settled = true; });
  await delay(50);
  const duplicate = decide(baseUrl, postUpdate);
  const conflict = await decide(baseUrl, { ...postUpdate, amount: 701 });
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.body, { error: 'PAYLOAD_MISMATCH' });
  assert.equal(settled, false, 'seq 4 should remain buffered while seq 2 is missing');

  const earlier = await decide(baseUrl, transfer(session, 2, ORDER_ACCOUNT, 700));
  assert.equal(earlier.status, 200);
  assert.equal(earlier.body.decision, 'APPROVE', 'out-of-order update must not apply to seq 2');
  const [applied, after, repeated] = await Promise.all([updateReply, original, duplicate]);
  assert.equal(applied.status, 200);
  assert.equal(applied.body.decision, 'ACK');
  assert.equal(after.status, 200);
  assert.deepEqual(after.body.matched_rules, ['F-1']);
  assert.deepEqual(after.body.actions, [{ type: 'FREEZE', account_id: FREEZE_ACCOUNT }]);
  assertDuplicate(repeated, after, 'in-flight identical duplicate');
  assertDuplicate(await decide(baseUrl, postUpdate), after, 'completed identical duplicate');
}

async function checkDeepPayload(baseUrl: string): Promise<void> {
  const session = 'FUZZ-DEEP';
  assert.equal((await decide(baseUrl, opening(session))).status, 200);
  const depth = 6500;
  const debit = JSON.stringify(bill(session, 2, ORDER_ACCOUNT, 10)).slice(0, -1) + ',"extra":';
  const forward = '{"noise":0,"next":'.repeat(depth) + 'true' + '}'.repeat(depth);
  const reverse = '{"next":'.repeat(depth) + 'true' + ',"noise":0}'.repeat(depth);
  const original = await decideRaw(baseUrl, 2, debit + forward + '}');
  assert.equal(original.status, 200);
  assert.equal(original.body.decision, 'APPROVE');
  assert.equal(original.body.balance_after, 1990);
  const duplicates = await Promise.all(Array.from({ length: DEBITS }, () => decideRaw(baseUrl, 2, debit + reverse + '}')));
  for (const duplicate of duplicates) assertDuplicate(duplicate, original, 'deep duplicate with reordered keys');
  const changed = await decideRaw(baseUrl, 2, debit + reverse.replace('true', 'false') + '}');
  assert.equal(changed.status, 409);
  assert.deepEqual(changed.body, { error: 'PAYLOAD_MISMATCH' });
  const next = await decide(baseUrl, bill(session, 3, ORDER_ACCOUNT, 10));
  assert.equal(next.body.balance_after, 1980, 'deep duplicates must not repeat the debit');
}

async function checkColdCompile(): Promise<void> {
  const count = 15;
  const started = performance.now();
  const compiled = await compileRuleset({
    version: 'fuzz-cold', default: defaultRule,
    rules: Array.from({ length: count }, (_, i) => ({
      id: 'BENCH-' + i, priority: i, enabled: true,
      text: 'If the amount is at least ' + (900 + i) + ' Taka, hold it as mule activity and keep checking the rest.',
    })),
  });
  const elapsed = performance.now() - started;
  console.log('Cold compile, ' + count + ' rules: ' + elapsed.toFixed(1) + ' ms');
  assert.ok(elapsed < 8000, 'cold compile took at least 8 seconds');
  assert.equal(compiled?.rules.length, count);
  for (let i = 0; i < count; i++) {
    assert.deepEqual(compiled?.rules[i].when, { fact: 'event.amount', op: 'gte', value: 900 + i }, 'cold rule ' + i);
  }
}

async function main(): Promise<void> {
  await checkColdCompile();
  await withServer(async baseUrl => {
    const permutations = new Set<string>();
    const baseline = night('FUZZ-BASE');
    assert.equal(new Set(baseline.map(item => item.type)).size, 15, 'synthetic fixture covers all event types');
    const expected = await play(baseUrl, baseline, undefined, permutations);
    checkLedger(expected);
    for (let batch = 1; batch <= SHUFFLES; batch += PARALLEL_NIGHTS) {
      const seeds = Array.from({ length: Math.min(PARALLEL_NIGHTS, SHUFFLES + 1 - batch) }, (_, i) => batch + i);
      await Promise.all(seeds.map(async seed => {
        const actual = await play(baseUrl, night('FUZZ-SHUFFLE-' + seed), seed, permutations);
        for (let i = 0; i < baseline.length; i++) {
          assertDuplicate(actual[i], expected[i], 'shuffle ' + seed + ', seq ' + baseline[i].seq);
        }
      }));
    }

    assert.equal(permutations.size, SHUFFLES, 'each shuffle must use a distinct wire order');
    await checkDrop(baseUrl);
    await checkInflight(baseUrl);
    await checkDeepPayload(baseUrl);
    console.log('Passed ' + SHUFFLES + ' shuffles across ' + PARALLEL_NIGHTS + ' overlapping sessions, all 15 event types, ' +
      DEBITS + ' concurrent debits per night, ' + DEBITS + ' deep duplicates, and gap, freeze, and update checks');
  });
}

if (require.main === module) {
  void main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
