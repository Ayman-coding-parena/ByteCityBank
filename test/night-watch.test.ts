import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { env } from 'node:process';
import { describe, test, type TestContext } from 'node:test';
import * as bank from '../src/bank';
import { newSession, process } from '../src/bank';
import { factNames, getFact, isKnownFact } from '../src/features';
import { handle } from '../src/gatekeeper';
import * as compiler from '../src/rules/compile';
import { compileRuleset } from '../src/rules/compile';
import { evaluate } from '../src/rules/evaluate';
import { createServer } from '../src/server';
import { dhakaDay, dhakaHour, parseTs } from '../src/time';
import type { CompiledRuleset, Cond, FactCtx } from '../src/types';
import { validate } from '../src/validate';

const fixture = JSON.parse(readFileSync(join(__dirname, '../../test/Night_Watch_Night_0.json'), 'utf8'));
const first = fixture.deliveries[0].event;
const sampleTransfer = fixture.deliveries[5].event;
const empty: CompiledRuleset = { version: 'empty', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] };
const ack = { status: 200, body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] } };

// The integration suite runs offline. Provider tests configure a mock explicitly.
for (const key of ['LLM_BASE_URL', 'LLM_MODEL', 'LLM_API_KEY']) delete env[key];

function mockProvider(t: TestContext, handler: typeof fetch) {
  env.LLM_BASE_URL = 'https://llm.example.test/v1';
  env.LLM_MODEL = 'test-model';
  env.LLM_API_KEY = 'test-token';
  t.after(() => {
    for (const key of ['LLM_BASE_URL', 'LLM_MODEL', 'LLM_API_KEY']) delete env[key];
  });
  return t.mock.method(globalThis, 'fetch', handler);
}

function providerResponse(payload: unknown, fenced = false): Response {
  const fence = String.fromCharCode(96).repeat(3);
  const json = JSON.stringify(payload);
  return Response.json({ choices: [{ message: { content: fenced ? fence + 'json\n' + json + '\n' + fence : json } }] });
}

function start(session_id: string, balance = 100, rules: any = empty) {
  return {
    ...first, session_id,
    config: {
      ...first.config, gap_timeout_ms: 15, hold_capacity_per_hour: 1, rules,
      accounts: [{ account_id: 'A-113', customer_id: 'C-113', balance }, { account_id: 'A-114', customer_id: 'C-114', balance: 20 }],
    },
  };
}

function transfer(session_id: string, seq: number, fields: object = {}) {
  const ts = '2026-12-10T23:20:' + String(seq).padStart(2, '0') + '+06:00';
  return { ...sampleTransfer, session_id, seq, ts, received_at: ts, amount: 60, ...fields };
}

function verdict(session_id: string, seq: number, ref_seq: number, value: 'FRAUD' | 'LEGIT') {
  const { ts, received_at } = transfer(session_id, seq);
  return { session_id, seq, ts, received_at, type: 'ANALYST_VERDICT', ref_seq, verdict: value };
}

const call = (event: any) => handle(JSON.stringify(event));
const internal = { rail: 'INTERNAL', counterparty: { ...sampleTransfer.counterparty, account_id: 'A-114' } };

function rules(...conditions: Cond[]): CompiledRuleset {
  return {
    ...empty,
    rules: conditions.map((when, i) => ({
      id: String(i + 1), priority: i, when, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: false,
    })),
  };
}

describe('time', () => {
  test('uses a fixed Dhaka offset and crosses the local date boundary', () => {
    const timestamp = parseTs('2026-12-11T00:00:00+06:00');
    assert.equal(timestamp, Date.UTC(2026, 11, 10, 18));
    assert.equal(dhakaHour(timestamp), 0);
    assert.equal(dhakaDay(timestamp), '2026-12-11');
    assert.equal(dhakaHour(timestamp - 1000), 23);
    assert.equal(dhakaDay(timestamp - 1000), '2026-12-10');
  });

  test('rejects invalid calendar dates and non-contract timestamp formats', () => {
    for (const timestamp of [
      '2026-02-29T09:00:00+06:00', '2026-12-10T24:00:00+06:00',
      '2026-12-10T09:00:00Z', '2026-12-10T09:00:00.000+06:00',
    ]) assert.ok(Number.isNaN(parseTs(timestamp)));
    assert.ok(Number.isFinite(parseTs('2028-02-29T09:00:00+06:00')));
  });
});

describe('validate', () => {
  test('distinguishes malformed JSON, missing fields, unknown types and invalid values', () => {
    const invalid: [string, string][] = [
      ['[1]', 'MALFORMED_JSON'],
      ['{', 'MALFORMED_JSON'],
      [JSON.stringify({ ...sampleTransfer, amount: null }), 'MISSING_FIELD'],
      [JSON.stringify({ ...sampleTransfer, type: 'toString' }), 'UNKNOWN_TYPE'],
      [JSON.stringify({ ...sampleTransfer, amount: 1.2 }), 'INVALID_FIELD'],
      [JSON.stringify({ ...sampleTransfer, rail: 'unknown' }), 'INVALID_FIELD'],
    ];
    for (const [raw, error] of invalid) assert.deepEqual(validate(raw), { ok: false, status: 400, error });
  });

  test('allows a null first_seen and memo while requiring the first_seen key', () => {
    assert.equal(validate(JSON.stringify({ ...sampleTransfer, memo: null, extra: 1 })).ok, true);
    const counterparty = { ...sampleTransfer.counterparty, first_seen: undefined };
    assert.deepEqual(validate(JSON.stringify({ ...sampleTransfer, counterparty })),
      { ok: false, status: 400, error: 'MISSING_FIELD' });
  });

  test('checks envelope presence, event type and nested presence before field values', () => {
    const cases: [unknown, string][] = [
      [{ ...sampleTransfer, seq: 0, received_at: null, type: 'UNKNOWN' }, 'MISSING_FIELD'],
      [{ ...sampleTransfer, seq: 0, type: 'UNKNOWN' }, 'UNKNOWN_TYPE'],
      [{ ...sampleTransfer, type: 1 }, 'INVALID_FIELD'],
      [{ ...sampleTransfer, seq: 0, amount: null }, 'MISSING_FIELD'],
      [{ ...sampleTransfer, amount: '15000', counterparty: { ...sampleTransfer.counterparty, bank: null } }, 'MISSING_FIELD'],
      [{ ...sampleTransfer, counterparty: [] }, 'INVALID_FIELD'],
      [{ ...sampleTransfer, ts: '2026-02-29T00:00:00+06:00' }, 'INVALID_FIELD'],
      [{ ...sampleTransfer, customer: { ...sampleTransfer.customer, age_band: 'old' } }, 'INVALID_FIELD'],
    ];
    for (const [event, error] of cases) {
      assert.deepEqual(validate(JSON.stringify(event)), { ok: false, status: 400, error });
    }
  });
});

describe('compile', () => {
  const input = (texts: string[]) => ({
    ...empty, rules: texts.map((text, i) => ({ id: String(i), priority: i, enabled: true, text })),
  });

  test('compiles the two paraphrases in Night 0 to the same condition', async () => {
    const initial = await compileRuleset(first.config.rules);
    const updated = await compileRuleset(fixture.deliveries[4].event.rules);
    assert.ok(initial && updated);
    assert.deepEqual(initial.rules[0], updated.rules[0]);
    assert.deepEqual(factNames(updated), ['f.mins_since_sim_swap', 'counterparty.is_new', 'f.out_count_10m', 'f.failed_logins_45m']);
  });

  test('supports quoted Bengali text, typed mismatch, empty groups and nested negation', async () => {
    const rs = await compileRuleset(input([
      'If both the memo contains any of these, ignoring case: "ঋণ", "  CaSH " and it is not the case that either the rail is RTGS or the merchant country is missing or null, then hold it as a social engineering scam and keep checking the rest.',
      'If whether the payee is new equals the number 1, approve it with no fraud reason and keep checking the rest.',
      'If all of an empty list of conditions are met, which is always true, approve it with no fraud reason and keep checking the rest.',
    ]));
    assert.ok(rs);
    assert.deepEqual(rs.rules[0].when, {
      all: [
        { fact: 'event.memo', op: 'contains_any', value: ['ঋণ', '  CaSH '] },
        { not: { any: [{ fact: 'event.rail', op: 'eq', value: 'RTGS' }, { fact: 'event.merchant.country', op: 'is_missing' }] } },
      ],
    });
    assert.deepEqual(rs.rules[1].when, { fact: 'counterparty.is_new', op: 'eq', value: 1 });
    assert.deepEqual(rs.rules[2].when, { all: [] });
  });

  test('skips disabled rules, sorts IDs by Unicode code point and rejects untranslatable enabled rules', async () => {
    const text = 'If the amount is at least 1 Taka, decline it as mule activity and don’t check any further rules.';
    const rs = await compileRuleset({
      ...empty,
      rules: [
        { id: '𐀀', priority: 1, enabled: true, text },
        { id: 'ﬀ', priority: 1, enabled: true, text },
        { id: 'bad', priority: 0, enabled: false, text: 'bad' },
      ],
    });
    assert.deepEqual(rs?.rules.map(rule => rule.id), ['ﬀ', '𐀀']);
    assert.equal(await compileRuleset(input(['unsupported'])), null);
    assert.equal(await compileRuleset(null), null);
  });

  test('compiles nested groups, enum lists, whole-number boundaries and unsupported windows', async () => {
    const outcome = ', then hold it as card testing and keep checking the rest.';
    const rs = await compileRuleset(input([
      'If both either the transfer rail is one of these: NPSB, BEFTN or RTGS or the amount is more than 4200000000 Taka and the available balance is no more than 7000000000 Taka' + outcome,
      'If the number of earlier card payments on the same card in the 13 minutes before this one is at least 2' + outcome,
      'If the largest amount among card payments on the same card in the 120 minutes before this event, including this event, is at least 5000' + outcome,
    ]));
    assert.ok(rs);
    assert.deepEqual(rs.rules[0].when, { all: [
      { any: [
        { fact: 'event.rail', op: 'in', value: ['NPSB', 'BEFTN', 'RTGS'] },
        { fact: 'event.amount', op: 'gt', value: 4200000000 },
      ] },
      { fact: 'account.balance', op: 'lte', value: 7000000000 },
    ] });
    assert.deepEqual(rs.rules[1].when, { fact: 'unknown.unsupported_feature', op: 'gte', value: 2 });
    assert.deepEqual(rs.rules[2].when, { fact: 'f.card_max_120m', op: 'gte', value: 5000 });
  });

  test('treats transfers or cash-outs as one device-history condition', async () => {
    const rs = await compileRuleset(input([
      'If the number of earlier transfers or MFS cash-outs of the same device with an amount of at least 10000 Taka in the 60 minutes before this event is at least 2, hold it as an account takeover and keep checking the rest.',
    ]));
    assert.ok(rs);
    assert.deepEqual(rs.rules[0].when, { fact: 'f.dev_big_60m', op: 'gte', value: 2 });
    const id = 'device-history-rule';
    const session = newSession(start(id, 100_000), rs);
    assert.equal(process(session, transfer(id, 2, { amount: 10_000 })).body.decision, 'APPROVE');
    assert.equal(process(session, transfer(id, 3, { amount: 10_000 })).body.decision, 'APPROVE');
    const result = process(session, transfer(id, 4, { amount: 10_000 }));
    assert.equal(result.body.decision, 'HOLD');
    assert.deepEqual(result.body.facts, { 'f.dev_big_60m': 2 });
  });

  test('leaves unsupported negative or current-inclusive windows missing', async () => {
    const outcome = ', hold it as card testing and keep checking the rest.';
    const rs = await compileRuleset(input([
      'If the number of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the -10 minutes before this event is at least 1' + outcome,
      'If the number of card payments on the same card in the 10 minutes before this event, including this event, is at least 1' + outcome,
      'If the number of card payments on the same card in the 10 minutes before this event, not counting this event, is at least 1' + outcome,
    ]));
    assert.ok(rs);
    assert.deepEqual(rs.rules.map(({ when }) => when), [
      { fact: 'unknown.unsupported_feature', op: 'gte', value: 1 },
      { fact: 'unknown.unsupported_feature', op: 'gte', value: 1 },
      { fact: 'f.card_count_10m', op: 'gte', value: 1 },
    ]);
  });

  test('recognizes latest-device, payee-sender, and distinct-device-customer wording', async () => {
    const outcome = ', hold it as an account takeover and keep checking the rest.';
    const rs = await compileRuleset(input([
      'If the device after the latest device change is "D-NEW"' + outcome,
      'If the number of different senders to the same payee account in the 15 minutes before this event (including this event) is 1 or more' + outcome,
      'If the number of different customers on the same device in the 60 minutes before this event is 1 or more' + outcome,
    ]));
    assert.ok(rs);
    assert.deepEqual(rs.rules.map(({ when }) => when), [
      { fact: 'f.new_device', op: 'eq', value: 'D-NEW' },
      { fact: 'f.senders_15m', op: 'gte', value: 1 },
      { fact: 'f.dev_people_60m', op: 'gte', value: 1 },
    ]);
  });

  test('recognizes a reworded Dhaka-clock rule and applies it to the transaction hour', async () => {
    const rs = await compileRuleset(input([
      'If the hour shown by the clock in Dhaka is equal to the number 23, hold it as card testing and keep checking the rest.',
    ]));
    assert.ok(rs);
    assert.deepEqual(rs.rules[0].when, { fact: 'txn.hour', op: 'eq', value: 23 });
    const result = process(newSession(start('clock-rule'), rs), transfer('clock-rule', 2));
    assert.equal(result.body.decision, 'HOLD');
    assert.deepEqual(result.body.facts, { 'txn.hour': 23 });
  });

  test('uses structured provider output, the copied tables and examples, and caches by rule text', async t => {
    const text = 'If the amount is at least 501 Taka, hold it as mule activity and keep checking the rest.';
    const expected = {
      when: { fact: 'event.amount', op: 'gte', value: 501 },
      then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
    };
    const fetchMock = mockProvider(t, async (_url, _init) => providerResponse(expected, true));
    const raw = input([text, text, 'disabled']);
    raw.rules[2].enabled = false;
    const result = await compileRuleset(raw);
    assert.deepEqual(result?.rules.map(({ when }) => when), [expected.when, expected.when]);
    const cached = await compileRuleset(input([text]));
    assert.deepEqual(cached?.rules[0].then, expected.then);
    assert.equal(fetchMock.mock.callCount(), 1);
    const [url, init] = fetchMock.mock.calls[0].arguments;
    assert.equal(url, 'https://llm.example.test/v1/chat/completions');
    assert.deepEqual(init?.headers, { 'content-type': 'application/json', authorization: 'Bearer test-token' });
    const request = JSON.parse(String(init?.body));
    assert.equal(request.temperature, 0);
    assert.deepEqual(request.response_format, { type: 'json_object' });
    assert.deepEqual(JSON.parse(request.messages[1].content), { text });
    const prompt = request.messages[0].content;
    for (const phrase of ['1.4  Operators', '1.7  How the desk speaks', '02 KEYWORD TABLE', 'f.tr_max_60m', 'f.failed_logins_45m']) {
      assert.ok(prompt.includes(phrase));
    }
    for (const ruleset of [first.config.rules, fixture.deliveries[4].event.rules]) {
      for (const rule of ruleset.rules) assert.ok(prompt.includes(rule.text));
    }
  });

  test('retries 429 and a cross-check mismatch, then preserves the spoken outcome', async t => {
    const text = 'If the amount is at least 502 Taka, hold it as mule activity and keep checking the rest.';
    const mismatched = {
      when: { fact: 'event.amount', op: 'gte', value: 502 },
      then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: true }, stop: true,
    };
    let calls = 0;
    const fetchMock = mockProvider(t, async (_url, _init) => {
      calls++;
      return calls === 1 ? new Response(null, { status: 429, headers: { 'retry-after': '0' } }) :
        providerResponse(mismatched);
    });
    const result = await compileRuleset(input([text]));
    assert.equal(fetchMock.mock.callCount(), 3);
    const retryBody = JSON.parse(String(fetchMock.mock.calls[2].arguments[1]?.body));
    assert.match(JSON.parse(retryBody.messages[1].content).feedback, /Recheck the decision/);
    assert.deepEqual(result?.rules[0].then, { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false });
    assert.equal(result?.rules[0].stop, false);
  });

  test('rejects provider thresholds absent from the unquoted rule after one retry', async t => {
    const outcome = ', hold it as mule activity and keep checking the rest.';
    const fetchMock = mockProvider(t, async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      const { text } = JSON.parse(request.messages[1].content);
      const when = text.includes('memo')
        ? { fact: 'event.memo', op: 'eq', value: 500 }
        : { fact: 'event.amount', op: 'gte', value: 5 };
      return providerResponse({
        when, then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
      });
    });
    assert.equal(await compileRuleset(input(['If the amount is at least 500 Taka' + outcome])), null);
    assert.equal(fetchMock.mock.callCount(), 2);
    assert.equal(await compileRuleset(input(['If the memo equals the string "500"' + outcome])), null);
    assert.equal(fetchMock.mock.callCount(), 4);
  });

  test('limits parallel requests to 12 and rejects persistently invalid output', async t => {
    let active = 0;
    let peak = 0;
    const fetchMock = mockProvider(t, async (_url, init) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      const request = JSON.parse(String(init?.body));
      const text = JSON.parse(request.messages[1].content).text as string;
      const value = Number(/\b(\d+) Taka\b/.exec(text)?.[1]);
      return providerResponse({
        when: { fact: value === 613 ? 'f.unpublished_13m' : 'event.amount', op: 'gte', value },
        then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
      });
    });
    const result = await compileRuleset(input(Array.from({ length: 14 }, (_, i) =>
      'If the amount is at least ' + (600 + i) + ' Taka, hold it as mule activity and keep checking the rest.')));
    assert.equal(peak, 12);
    assert.equal(fetchMock.mock.callCount(), 16);
    assert.equal(result, null);
  });

  test('the 5.5 second budget rejects a partially compiled ruleset', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let waitingSignal: AbortSignal | null | undefined;
    mockProvider(t, async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      const text = JSON.parse(request.messages[1].content).text as string;
      if (text.includes('702')) {
        waitingSignal = init?.signal;
        return new Promise<Response>((_resolve, reject) =>
          waitingSignal?.addEventListener('abort', () => reject(waitingSignal?.reason), { once: true }));
      }
      return providerResponse({
        when: { fact: 'event.amount', op: 'gte', value: 701 },
        then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
      });
    });
    const pending = compileRuleset(input([701, 702].map(value =>
      'If the amount is at least ' + value + ' Taka, hold it as mule activity and keep checking the rest.')));
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(5499);
    assert.equal(waitingSignal?.aborted, false);
    t.mock.timers.tick(1);
    const result = await pending;
    assert.equal(waitingSignal?.aborted, true);
    assert.equal(result, null);
  });
});

describe('evaluate', () => {
  test('checks strict types, missing negation, arrays and normalized text', () => {
    const rs = rules(
      { fact: 'absent', op: 'neq', value: 'a' },
      { not: { fact: 'absent', op: 'not_in', value: [] } },
      { fact: 'bool', op: 'eq', value: 1 },
      { fact: 'memo', op: 'contains_any', value: ['É'] },
      { fact: 'bool', op: 'not_in', value: [1, 'true'] },
      { any: [] },
    );
    const values: Record<string, unknown> = { bool: true, memo: 'Cafe\u0301' };
    assert.deepEqual(evaluate(rs, key => values[key]).matched, ['2', '4', '5']);
  });

  test('uses the default only with no matches and stops on a matched stop rule', () => {
    assert.equal(evaluate(rules({ any: [] }), () => undefined).decision, 'APPROVE');
    const rs = rules({ all: [] }, { all: [] }, { all: [] });
    rs.rules[1].then = { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: true };
    rs.rules[1].stop = true;
    assert.deepEqual(evaluate(rs, () => undefined), {
      decision: 'DECLINE', reasons: ['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY'], matched: ['1', '2'], freezeRule: true,
    });
  });

  test('handles every leaf operator, strict missing and value types, and empty cases', () => {
    const cases: [Cond, unknown, boolean][] = [
      [{ fact: 'v', op: 'eq', value: true }, 1, false],
      [{ fact: 'v', op: 'eq', value: '1' }, '1', true],
      [{ fact: 'v', op: 'neq', value: 1 }, true, false],
      [{ fact: 'v', op: 'neq', value: 1 }, 2, true],
      [{ fact: 'v', op: 'gt', value: 1 }, 1, false],
      [{ fact: 'v', op: 'gte', value: 1 }, 1, true],
      [{ fact: 'v', op: 'lt', value: 2 }, 1, true],
      [{ fact: 'v', op: 'lte', value: 2 }, 2, true],
      [{ fact: 'v', op: 'lte', value: 2 }, '2', false],
      [{ fact: 'v', op: 'gt', value: 0.5 }, 2, false],
      [{ fact: 'v', op: 'in', value: [1, true] }, '1', false],
      [{ fact: 'v', op: 'in', value: [1, true] }, true, true],
      [{ fact: 'v', op: 'in', value: [] }, 0, false],
      [{ fact: 'v', op: 'not_in', value: [] }, 0, true],
      [{ fact: 'v', op: 'not_in', value: [] }, null, false],
      [{ fact: 'v', op: 'contains_any', value: [''] }, '', true],
      [{ fact: 'v', op: 'contains_any', value: [] }, 'present', false],
      [{ fact: 'v', op: 'contains_any', value: ['1'] }, 1, false],
      [{ fact: 'v', op: 'is_missing' }, null, true],
      [{ fact: 'v', op: 'is_missing' }, '', false],
      [{ not: { fact: 'v', op: 'neq', value: true } }, undefined, true],
      [{ all: [] }, undefined, true],
      [{ any: [] }, undefined, false],
    ];
    for (const [condition, value, expected] of cases) {
      assert.equal(evaluate(rules(condition), () => value).matched.length === 1, expected, JSON.stringify(condition));
    }
  });

  test('deduplicates non-NONE matched reasons in first-match order', () => {
    const rs = rules({ all: [] }, { all: [] }, { all: [] });
    rs.rules[0].then.reason = 'NONE';
    const result = evaluate(rs, () => undefined);
    assert.equal(result.decision, 'HOLD');
    assert.deepEqual(result.reasons, ['ACCOUNT_TAKEOVER']);
    assert.deepEqual(result.matched, ['1', '2', '3']);
  });
});

describe('features', () => {
  const ev = transfer('facts', 6);
  const tsMs = parseTs(ev.ts);
  const prior = (seq: number, minutes: number, event: any) => ({
    seq, tsMs: tsMs - minutes * 60_000, type: event.type, ev: event,
  });
  const c: FactCtx = {
    ev, tsMs, balanceBefore: 100, fraudPayees: new Set(['X-771']),
    history: [
      prior(2, 25, { ...ev, amount: 200, memo: 'older' }),
      prior(3, 10, { ...ev, amount: 100, memo: null }),
      prior(4, 10, { ...ev, account_id: 'A-114', amount: 900 }),
      prior(5, 1.99, { type: 'SIM_SWAP', customer: ev.customer }),
    ],
  };

  test('includes the lower time bound and counts the current event only where named', () => {
    assert.equal(getFact('f.out_count_10m', c), 1);
    assert.equal(getFact('f.out_sum_30m', c), 300);
    assert.equal(getFact('f.out_sum_30m_inc', c), 360);
    assert.equal(getFact('f.cp_senders_30m', c), 2);
    assert.equal(getFact('f.mins_since_sim_swap', c), 1);
    assert.equal(getFact('f.card_30m', c), undefined);
    assert.equal(getFact('f.out_count_7m', c), undefined);
  });

  test('includes both window endpoints and excludes events one second outside', () => {
    const history = [
      prior(2, 10 + 1 / 60, { ...ev, amount: 500 }),
      prior(3, 10, { ...ev, amount: 10 }),
      prior(4, 0, { ...ev, amount: 20 }),
      prior(5, -1 / 60, { ...ev, amount: 600 }),
    ];
    const ctx = { ...c, history };
    assert.equal(getFact('f.out_count_10m', ctx), 2);
    assert.equal(getFact('f.out_sum_15m', { ...c, history: [history[3]] }), 0);
  });

  test('counts distinct typed values and skips events that lack the shared key', () => {
    const login = { type: 'LOGIN', customer: ev.customer };
    const history = [
      prior(2, 4, { ...login, device_id: 7 }),
      prior(3, 3, { ...login, device_id: '7' }),
      prior(4, 2, { ...login, device_id: 7 }),
      prior(5, 1, login),
    ];
    assert.equal(getFact('f.devices_60m', { ...c, history }), 2);
    const cashout = { type: 'MFS_CASHOUT', customer: ev.customer, amount: 12000 };
    const deviceHistory = [
      prior(2, 2, { ...ev, amount: 10000 }),
      prior(3, 1, cashout),
    ];
    assert.equal(getFact('f.dev_big_60m', { ...c, history: deviceHistory }), 1);
    assert.equal(getFact('f.dev_big_60m', { ...c, ev: cashout, history: deviceHistory }), undefined);
  });

  test('ignores extra fields that do not belong to the event type', () => {
    const transferWithCardFields = { ...ev, card_id: 'C-EXTRA', merchant: { category: 'GROCERY' } };
    const card = { type: 'CARD_TXN', card_id: 'C-EXTRA', counterparty: ev.counterparty };
    const cashout = { type: 'MFS_CASHOUT', device_id: ev.device_id, amount: 12000 };
    const history = [prior(2, 2, card), prior(3, 1, cashout)];
    const ctx = { ...c, ev: transferWithCardFields, history };
    assert.equal(getFact('event.merchant.category', ctx), undefined);
    assert.equal(getFact('event.card_id', ctx), undefined);
    assert.equal(getFact('f.card_30m', ctx), undefined);
    assert.equal(getFact('f.dev_big_60m', ctx), 0);
    assert.equal(getFact('f.cp_senders_30m', { ...c, ev: card }), undefined);
    assert.equal(getFact('txn.geo_is_home', { ...c, ev: { ...ev, type: 'BILL_PAY' } }), undefined);
  });

  test('skips missing amounts and uses only the latest beneficiary add for the same customer and payee', () => {
    const beneficiary = {
      type: 'BENEFICIARY_ADD', customer: ev.customer, beneficiary: { account_id: ev.counterparty.account_id },
    };
    const history = [
      prior(2, 10, { type: 'LOGIN', customer: ev.customer }),
      prior(3, 9, { ...ev, amount: 40 }),
      prior(4, 8, { ...ev, amount: undefined }),
      prior(5, 5.9, beneficiary),
      prior(6, 4, { ...beneficiary, customer: { id: 'another' } }),
      prior(7, 3, { ...beneficiary, beneficiary: { account_id: 'another' } }),
    ];
    assert.equal(getFact('f.cust_amt_60m', { ...c, history }), 40);
    assert.equal(getFact('counterparty.mins_since_beneficiary_add', { ...c, history }), 5);
    assert.equal(getFact('counterparty.mins_since_beneficiary_add', c), undefined);
  });

  test('supports all named features and expands only the documented windows', () => {
    const doc = readFileSync(join(__dirname, '../src/rules/keywords.txt'), 'utf8');
    const windows: Record<string, number[]> = {
      'f.failed_logins_{N}m': [20, 30, 45, 60],
      'f.out_count_{N}m': [10, 15, 20, 25, 30],
      'f.out_sum_{N}m': [15, 30, 60, 90],
    };
    const names = [...doc.matchAll(/^\s*(f\.[a-z_0-9{}N]+)\s{2,}/gm)]
      .flatMap(([, name]) => windows[name]?.map(n => name.replace('{N}', String(n))) ?? [name]);
    assert.equal(new Set(names).size, 49);
    for (const name of names) assert.equal(isKnownFact(name), true, name);
    for (const name of ['f.failed_logins_15m', 'f.out_count_60m', 'f.out_sum_7m']) {
      assert.equal(isKnownFact(name), false);
      assert.equal(getFact(name, c), undefined);
    }
  });

  test('computes the three history-based Night 0 facts from events preceding the transfer', () => {
    const events = fixture.deliveries.map(({ event }: { event: any }) => event).sort((a: any, b: any) => a.seq - b.seq);
    const transferEvent = events.find((event: any) => event.seq === 6);
    const history = events.filter((event: any) => event.seq < 6).map((event: any) => ({
      seq: event.seq, tsMs: parseTs(event.ts), type: event.type, ev: event,
    }));
    const ctx = { ev: transferEvent, tsMs: parseTs(transferEvent.ts), history, fraudPayees: new Set<string>() };
    assert.equal(getFact('f.mins_since_sim_swap', ctx), 15);
    assert.equal(getFact('f.out_count_10m', ctx), 0);
    assert.equal(getFact('f.failed_logins_45m', ctx), 2);
  });

  test('returns missing for the latest absent memo and computes built-in facts', () => {
    assert.equal(getFact('f.last_memo', c), undefined);
    assert.equal(getFact('counterparty.confirmed_fraud', c), true);
    assert.equal(getFact('account.balance', c), 100);
    assert.equal(getFact('txn.geo_is_home', c), false);
    assert.equal(getFact('event.memo', { ...c, ev: { ...ev, memo: '' } }), '');
    assert.equal(getFact('event.memo', { ...c, ev: { ...ev, memo: null } }), undefined);
    assert.equal(getFact('event.counterparty.0', { ...c, ev: { ...ev, counterparty: ['x'] } }), undefined);
    const payee = { ...ev.counterparty, first_seen: '2026-12-09' };
    assert.equal(getFact('counterparty.first_seen_days', { ...c, ev: { ...ev, counterparty: payee } }), 1);
    assert.deepEqual(factNames(rules({ all: [
      { fact: 'event.memo', op: 'is_missing' }, { fact: 'account.balance', op: 'gt', value: 1 },
      { fact: 'account.balance', op: 'gt', value: 2 }, { fact: 'f.last_memo', op: 'is_missing' },
    ] })), ['account.balance', 'f.last_memo']);
  });
});

describe('bank', () => {
  test('reserves internal holds, settles once, and keeps the hour capacity spent', () => {
    const s = newSession(start('ledger', 200), rules({ all: [] }));
    const firstHold = process(s, transfer('ledger', 2, internal));
    assert.equal(firstHold.body.balance_after, 140);
    assert.equal(s.accounts.get('A-114')?.avail, 20);
    assert.equal(s.holds.get(2)?.open, true);
    assert.strictEqual(s.responses.get(2), firstHold);
    assert.deepEqual(process(s, verdict('ledger', 3, 2, 'LEGIT')), ack);
    process(s, verdict('ledger', 4, 2, 'LEGIT'));
    assert.equal(s.accounts.get('A-114')?.avail, 80);
    assert.equal(s.holds.get(2)?.open, false);
    const surplus = process(s, transfer('ledger', 5, internal));
    assert.deepEqual(surplus.body.reason_codes, ['HOLD_CAPACITY_EXCEEDED']);
    assert.deepEqual(surplus.body.matched_rules, ['1']);
    assert.equal(s.accounts.get('A-114')?.avail, 140);
    const nextHour = '2026-12-11T00:00:00+06:00';
    const newHold = process(s, transfer('ledger', 6, { ...internal, ts: nextHour, received_at: nextHour }));
    assert.equal(newHold.body.decision, 'HOLD');
    assert.equal(s.accounts.get('A-114')?.avail, 140);
    assert.deepEqual([...s.holdUse], [['2026-12-10-23', 1], ['2026-12-11-0', 1]]);
  });

  test('refunds a held fraud and records fraud on transfers regardless of decision', () => {
    const s = newSession(start('fraud'), rules({ all: [] }));
    process(s, transfer('fraud', 2, internal));
    process(s, verdict('fraud', 3, 2, 'FRAUD'));
    process(s, verdict('fraud', 4, 2, 'FRAUD'));
    assert.equal(s.accounts.get('A-113')?.avail, 100);
    assert.equal(s.accounts.get('A-114')?.avail, 20);
    assert.equal(s.holds.get(2)?.open, false);
    assert.equal(s.fraudPayees.has('A-114'), true);
    process(s, transfer('fraud', 5, { amount: 200, counterparty: { ...sampleTransfer.counterparty, account_id: 'X-NEW' } }));
    process(s, verdict('fraud', 6, 5, 'FRAUD'));
    assert.equal(s.fraudPayees.has('X-NEW'), true);
  });

  test('checks funds before rules, and checks freezes before funds while still accepting credits', () => {
    const rs = rules({ all: [] });
    rs.rules[0].then = { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true };
    const s = newSession(start('freeze'), rs);
    const funds = process(s, transfer('freeze', 2, { amount: 200 }));
    assert.deepEqual(funds.body.reason_codes, ['INSUFFICIENT_FUNDS']);
    assert.equal(funds.body.facts, undefined);
    assert.deepEqual(process(s, transfer('freeze', 3)).body.actions, [{ type: 'FREEZE', account_id: 'A-113' }]);
    assert.deepEqual(process(s, transfer('freeze', 4, { amount: 200 })).body.reason_codes, ['ACCOUNT_FROZEN']);
    assert.equal(process(s, transfer('freeze', 5, { type: 'SALARY_CREDIT', source: 'Payroll' })).body.balance_after, 160);
  });

  test('a hold reserves funds and history includes each valid event after its decision', () => {
    const id = 'reserved-funds';
    const rs = rules({ fact: 'f.out_count_10m', op: 'eq', value: 0 });
    const s = newSession(start(id), rs);
    const held = process(s, transfer(id, 2));
    assert.equal(held.body.decision, 'HOLD');
    assert.deepEqual(held.body.facts, { 'f.out_count_10m': 0 });
    const declined = process(s, transfer(id, 3));
    assert.equal(declined.body.balance_after, 40);
    assert.deepEqual(declined.body.reason_codes, ['INSUFFICIENT_FUNDS']);
    assert.equal(Object.hasOwn(declined.body, 'facts'), false);
    assert.deepEqual(s.history.map(({ seq }) => seq), [2, 3]);
    assert.strictEqual(s.responses.get(3), declined);
  });

  test('a failed start stores its 422 and uses the configured default until rules compile', () => {
    const id = 'bank-failed-start';
    const defaultRules = { ...empty, default: { decision: 'DECLINE', reason: 'MULE_ACTIVITY' } };
    const opening = start(id, 100, defaultRules);
    const s = newSession(opening, null);
    const failure = { status: 422, body: { error: 'COMPILATION_FAILED' } };
    assert.deepEqual(process(s, opening, null), failure);
    assert.deepEqual(s.responses.get(1), failure);
    assert.equal(s.rs, null);
    const fallback = process(s, transfer(id, 2));
    assert.equal(fallback.body.decision, 'DECLINE');
    assert.deepEqual(fallback.body.reason_codes, ['MULE_ACTIVITY']);
    const update = { ...transfer(id, 3), type: 'RULES_UPDATE', rules: empty };
    assert.deepEqual(process(s, update, empty), ack);
    assert.deepEqual(process(s, { ...update, seq: 4 }, null), failure);
    assert.strictEqual(s.rs, empty);
    assert.equal(process(s, transfer(id, 5)).body.decision, 'APPROVE');
    assert.deepEqual(s.history.map(({ seq }) => seq), [1, 2, 3, 4, 5]);
  });
});

describe('gatekeeper', () => {
  test('shares pending and completed responses, rejects conflicts, and serializes debits', async () => {
    const id = 'ordering';
    await call(start(id));
    const event = transfer(id, 3, { extra: [{ z: true, a: false }, 'last'] });
    const future = call(event);
    const duplicate = call({ ...event, extra: [{ a: false, z: true }, 'last'] });
    assert.strictEqual(duplicate, future);
    assert.deepEqual(await call({ ...event, amount: 1 }), { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    assert.deepEqual(await call({ ...event, extra: ['last', event.extra[0]] }), { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    const preceding = await call(transfer(id, 2));
    assert.equal(preceding.body.balance_after, 40);
    const result = await future;
    assert.deepEqual(result.body.reason_codes, ['INSUFFICIENT_FUNDS']);
    assert.strictEqual(await duplicate, result);
    const reordered = Object.fromEntries(Object.entries(event).reverse());
    assert.strictEqual(call(reordered), future);
    assert.strictEqual(await call(reordered), result);
    assert.deepEqual(await call({ ...event, account_id: 'A-missing' }), { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } });
    assert.deepEqual(await call(transfer(id, 4, { ...internal, counterparty: sampleTransfer.counterparty })),
      { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } });
    assert.equal((await call(transfer(id, 4, { amount: 1 }))).body.balance_after, 39);
  });

  test('gives each missing seq a full timeout and keeps its deadline when more events arrive', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const id = 'gap-deadlines';
    await call(start(id, 300));
    let fourthSettled = false;
    const fourth = call(transfer(id, 4)).then(result => {
      fourthSettled = true;
      return result;
    });
    t.mock.timers.tick(10);
    const fifth = call(transfer(id, 5));
    t.mock.timers.tick(5);
    const stale = { status: 409, body: { error: 'STALE_SEQ' } };
    assert.deepEqual(await call(transfer(id, 2)), stale);
    t.mock.timers.tick(14);
    await Promise.resolve();
    assert.equal(fourthSettled, false);
    t.mock.timers.tick(1);
    assert.deepEqual(await call(transfer(id, 3)), stale);
    assert.equal((await fourth).body.balance_after, 240);
    assert.equal((await fifth).body.balance_after, 180);
  });

  test('starts compilation while an update is buffered and applies it on its seq turn', async t => {
    const id = 'eager-update';
    await call(start(id, 200));
    const replacement: CompiledRuleset = { ...empty, default: { decision: 'HOLD', reason: 'MULE_ACTIVITY' } };
    let finish!: (result: CompiledRuleset) => void;
    const compiling = new Promise<CompiledRuleset>(resolve => { finish = resolve; });
    const compile = t.mock.method(compiler, 'compileRuleset', () => compiling);
    const update = { ...transfer(id, 3), type: 'RULES_UPDATE', rules: replacement };
    const third = call(update);
    assert.equal(compile.mock.callCount(), 1);
    assert.strictEqual(call(update), third);
    assert.equal((await call(transfer(id, 2))).body.decision, 'APPROVE');
    const fourth = call(transfer(id, 4));
    finish(replacement);
    assert.deepEqual(await third, ack);
    assert.deepEqual((await fourth).body.reason_codes, ['MULE_ACTIVITY']);
  });

  test('invalid events leave the slot open, gaps expire, and sessions remain independent', async () => {
    const id = 'gap';
    assert.deepEqual(await call(transfer(id, 2)), { status: 400, body: { error: 'UNKNOWN_SESSION' } });
    await call(start(id));
    assert.deepEqual(await call(transfer(id, 2, { account_id: 'A-missing' })), { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } });
    assert.equal((await call(transfer(id, 3))).body.balance_after, 40);
    assert.deepEqual(await call(transfer(id, 2)), { status: 409, body: { error: 'STALE_SEQ' } });
    await call(start('independent'));
    assert.deepEqual(await call(transfer('independent', 2, { amount: 0 })), { status: 400, body: { error: 'INVALID_FIELD' } });
    assert.equal((await call(transfer('independent', 2))).body.balance_after, 40);
  });

  test('failed compilation is cached and advances the stream without replacing the live rules', async () => {
    const id = 'compile-error';
    const live = { ...empty, default: { decision: 'HOLD', reason: 'MULE_ACTIVITY' } };
    const broken = {
      ...empty, default: { decision: 'DECLINE', reason: 'CARD_TESTING' },
      rules: [{ id: 'broken', priority: 1, enabled: true, text: 'untranslatable' }],
    };
    const initial = start(id, 200, live);
    const failure = { status: 422, body: { error: 'COMPILATION_FAILED' } };
    assert.deepEqual(await call(initial), ack);
    const update = { ...transfer(id, 2), type: 'RULES_UPDATE', rules: broken };
    const failedUpdate = call(update);
    assert.deepEqual(await failedUpdate, failure);
    const result = await call(transfer(id, 3));
    assert.equal(result.body.decision, 'HOLD');
    assert.deepEqual(result.body.reason_codes, ['MULE_ACTIVITY']);
    assert.strictEqual(call(update), failedUpdate);
  });
});

describe('HTTP', () => {
  test('logs unexpected processing errors and replies with a plain ACK', async t => {
    const app = createServer();
    const id = 'unexpected-processing-error';
    const unexpected = new Error('test processing failure');
    const original = bank.process;
    t.mock.method(bank, 'process', (session: bank.Session, event: any, rs?: CompiledRuleset | null) => {
      if (event.session_id === id && event.seq === 2) throw unexpected;
      return original(session, event, rs);
    });
    const logged: unknown[] = [];
    app.addHook('onRequest', (request, _reply, done) => {
      t.mock.method(request.log, 'error', (details: unknown) => { logged.push(details); });
      done();
    });
    try {
      await call(start(id));
      const reply = await app.inject({ method: 'POST', url: '/decide', payload: transfer(id, 2) });
      assert.equal(reply.statusCode, 200);
      assert.deepEqual(reply.json(), ack.body);
      assert.deepEqual(logged, [{ err: unexpected }]);
      assert.equal((await call(transfer(id, 3))).body.balance_after, 40);
    } finally {
      await app.close();
    }
  });

  test('implements health, preserves JSON errors, and replays all Night 0 responses in wire order', async () => {
    const app = createServer();
    try {
      assert.deepEqual((await app.inject({ method: 'GET', url: '/health' })).json(), { status: 'ok' });
      const post = (payload: string) => app.inject({
        method: 'POST', url: '/decide', headers: { 'content-type': 'application/json' }, payload,
      });
      const invalid = await post('{');
      assert.equal(invalid.statusCode, 400);
      assert.deepEqual(invalid.json(), { error: 'MALFORMED_JSON' });

      async function deliver(delivery: any) {
        const reply = await post(JSON.stringify(delivery.event));
        assert.equal(reply.statusCode, delivery.status);
        assert.deepEqual(reply.json(), delivery.body);
      }

      const bySeq = new Map<number, any>(fixture.deliveries.map((delivery: any) => [delivery.event.seq, delivery]));
      for (const delivery of fixture.deliveries) {
        if (delivery.wave === 'seq') await deliver(delivery);
        else if (bySeq.has(delivery.event.seq)) {
          const order: number[] = fixture.waves[delivery.block].order;
          const pending = order.map(seq => deliver(bySeq.get(seq)));
          for (const seq of order) bySeq.delete(seq);
          await Promise.all(pending);
        }
      }
    } finally {
      await app.close();
    }
  });
});
