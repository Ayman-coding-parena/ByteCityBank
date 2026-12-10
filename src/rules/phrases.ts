import { featureIncludesCurrent } from '../features';

const eventNames: [RegExp, string][] = [
  [/\b(?:mfs )?cash[ -]?outs?\b/, 'MFS_CASHOUT'],
  [/\bcard (?:payments?|transactions?)\b/, 'CARD_TXN'],
  [/\bbill (?:payments?|paid)\b/, 'BILL_PAY'],
  [/\btransfers?\b/, 'TRANSFER'],
  [/\b(?:logins?|log[ -]?ins?|logged in)\b/, 'LOGIN'],
  [/\bdevice changes?\b/, 'DEVICE_CHANGE'],
  [/\bsim (?:swaps?|(?:card )?(?:was )?swapped)\b/, 'SIM_SWAP'],
  [/\bpassword resets?\b/, 'PASSWORD_RESET'],
  [/\b(?:beneficiary add|added (?:a |the )?(?:beneficiary|payee))\b/, 'BENEFICIARY_ADD'],
  [/\bsalary credits?\b/, 'SALARY_CREDIT'],
  [/\b(?:incoming )?remittances?\b/, 'REMITTANCE_IN'],
  [/\banalyst(?:'s|s')? verdict\b/, 'ANALYST_VERDICT'],
];

export function eventType(text: string): string | undefined {
  return eventNames.find(([pattern]) => pattern.test(text))?.[1];
}

const eventFields: [RegExp, string][] = [
  [/\b(?:age band|aged|age group)\b/, 'customer.age_band'],
  [/\b(?:average monthly (?:outgoing|spend)|monthly outgoing average)\b/, 'customer.avg_monthly_out'],
  [/\b(?:account age|days since (?:the )?account was opened|account (?:was )?opened)\b/, 'customer.account_age_days'],
  [/\b(?:last active|days since (?:the )?customer(?: was)? last active|inactiv(?:e|ity)|days dormant)\b/, 'customer.last_active_days'],
  [/\b(?:home (?:city|geo(?:graphy)?|district|location)|usual city or district)\b/, 'customer.home_geo'],
  [/\b(?:customer segment|segment|elderly|salaried|student|expat family|business customer|general customer)\b/, 'customer.segment'],
  [/\b(?:customer id|customer identifier)\b/, 'customer.id'],
  [/\b(?:payee|counterparty)(?:'s)? (?:account|identifier)\b/, 'counterparty.account_id'],
  [/\b(?:payee|counterparty)(?:'s)? bank\b/, 'counterparty.bank'],
  [/\b(?:payee|counterparty)(?:'s)? name\b/, 'counterparty.name'],
  [/\b(?:first paid|first seen|date (?:of|they first))\b/, 'counterparty.first_seen'],
  [/\bbeneficiary(?:'s)? (?:account|identifier)\b/, 'beneficiary.account_id'],
  [/\bbeneficiary(?:'s)? bank\b/, 'beneficiary.bank'],
  [/\bbeneficiary(?:'s)? name\b/, 'beneficiary.name'],
  [/\bmerchant(?:'s)? (?:category|type)\b/, 'merchant.category'],
  [/\bmerchant(?:'s)? country\b/, 'merchant.country'],
  [/\bmerchant(?:'s)? (?:id|identifier)\b/, 'merchant.id'],
  [/\b(?:entry mode|online|point of sale|pos)\b/, 'entry_mode'],
  [/\b(?:biller category|bill category|category of (?:the )?bill)\b/, 'biller_category'],
  [/\b(?:remittance source country|source country|remittance(?: came)? from)\b/, 'source_country'],
  [/\b(?:salary source|paid the salary|salary payer)\b/, 'source'],
  [/\b(?:old|previous) device\b/, 'old_device_id'],
  [/\bnew device (?:id|identifier)\b/, 'new_device_id'],
  [/\b(?:reset method|method (?:of|used to) reset|password reset method)\b/, 'method'],
  [/\b(?:verdict|analyst's decision)\b/, 'verdict'],
  [/\b(?:referenced seq(?:uence)?|reference sequence)\b/, 'ref_seq'],
  [/\b(?:login (?:success|succeeded|failed)|logged in successfully|failed to log in)\b/, 'success'],
  [/\b(?:device used|device id|device identifier)\b/, 'device_id'],
  [/\b(?:card (?:id|identifier)|card used)\b/, 'card_id'],
  [/\b(?:agent (?:id|identifier)|cash-out agent)\b/, 'agent_id'],
  [/\b(?:account id|account identifier|own account)\b/, 'account_id'],
  [/\b(?:memo|payment note|transfer note)\b/, 'memo'],
  [/\b(?:geo|city|district|location|made from)\b/, 'geo'],
  [/\b(?:rail|sent by|npsb|beftn|rtgs|internal)\b/, 'rail'],
  [/\b(?:amount|taka)\b/, 'amount'],
];

export function identifyFact(text: string, numbers: string): string | undefined {
  const includesCurrent = !/\b(?:not|without) (?:including|counting)\b/.test(text) &&
    /\b(?:includes?|including|counts?|counting) (?:this|the current|current)|\b(?:this|the current) (?:one|event|transfer|payment|cash-out|card payment) (?:also )?(?:counts?|is included)\b/.test(text);
  const fact = matchFact(text, numbers, includesCurrent);
  return includesCurrent && fact?.startsWith('f.') && !featureIncludesCurrent(fact) ? 'unknown.unsupported_feature' : fact;
}

function matchFact(text: string, numbers: string, includesCurrent: boolean): string | undefined {
  const window = /(?<![\w.-])(-?\d+) minutes?\b/.exec(numbers)?.[1];
  const earlier = /\b(?:earlier|previous|last|latest|past|before|already|prior|recent)\b/.test(text);
  const total = /\b(?:sum|total|combined|altogether)\b/.test(text);
  const maximum = /\b(?:largest|maximum|biggest|highest)\b/.test(text);
  const distinct = /\b(?:distinct|different|unique)\b/.test(text);
  const fail = /\b(?:fail(?:ed|ures?)?|unsuccessful)\b/.test(text);
  const login = /\b(?:logins?|log[ -]?ins?|logged in)\b/.test(text);
  const cash = /\bcash[ -]?outs?\b/.test(text);
  const transfer = /\btransfers?\b/.test(text);
  const card = /\bcard\b/.test(text);
  const bill = /\bbills?\b/.test(text);
  const outgoing = /\boutgoing payments?\b/.test(text) || (cash && transfer && card && bill);
  const device = /\b(?:same|this|that|the) device\b/.test(text);
  const customer = /\b(?:same|this|the|that) customer\b/.test(text);
  const payee = /\b(?:same|this|the|that) (?:payee|counterparty|recipient)\b/.test(text);
  const senders = /\b(?:senders?|payers?)\b/.test(text);
  const deviceCustomers = /\b(?:customers|people)\b/.test(text) && !login && !transfer && !cash && !card && !bill;

  if (/\b(?:risk|fraud|trust|reputation|device|customer|credit) score\b/.test(text)) return 'unknown.unsupported_feature';
  if (/\b(?:confirmed|known|marked|identified|found)\b.*\b(?:fraud|fraudster|fraudulent)\b|\b(?:fraud|fraudster|fraudulent)\b.*\b(?:confirmed|known|by (?:the )?analysts)\b/.test(text)) return 'counterparty.confirmed_fraud';
  if (/\b(?:beneficiary|added (?:the |this )?payee)\b/.test(text) && /\b(?:minutes?|since|ago)\b/.test(text)) return 'counterparty.mins_since_beneficiary_add';
  if (/\b(?:new payee|payee is new|never paid|never (?:sent|transferred) (?:money )?to|first time (?:payee|paying|paid))\b/.test(text) &&
      !(window && total && earlier)) return 'counterparty.is_new';
  if (/\b(?:first paid|first payment|first seen)\b/.test(text) && /\b(?:days?|ago|calendar)\b/.test(text)) return 'counterparty.first_seen_days';
  if (/\b(?:monthly (?:average|avg)|average monthly)\b/.test(text) && /(?:\bpercent(?:age)?\b|%)/.test(text)) return 'txn.amount_pct_of_monthly_avg';
  if (/\b(?:dhaka (?:clock|hour|time)|hour (?:in|by|on) (?:the )?dhaka|hour of (?:this|the) (?:event|transaction)|local hour)\b/.test(text) ||
      /\bhour (?:shown|displayed) (?:by|on) (?:the )?clock in dhaka\b/.test(text)) return 'txn.hour';
  if (/\b(?:spendable|available|account) balance\b|\bbalance\b.*\bbefore\b/.test(text)) return 'account.balance';
  if (/\b(?:matches|same as|equals?|exactly|different from|away from|is (?:the |their )?)\b.*\b(?:home (?:city|district|location)|usual (?:city|district|location))\b/.test(text) &&
      !/\b(?:is missing|__q\d+__)\b/.test(text)) return 'txn.geo_is_home';

  if (/\b(?:minutes? since|minutes? (?:had |have )?passed|minutes? ago|how long since|elapsed)\b/.test(text)) {
    if (/\bsim\b/.test(text)) return 'f.mins_since_sim_swap';
    if (/\b(?:password reset|password (?:was )?reset)\b/.test(text)) return 'f.mins_since_reset';
    if (/\bdevice chang/.test(text)) return 'f.mins_since_device_change';
    if (login) return fail ? 'f.mins_since_fail' : 'f.mins_since_login';
    if (outgoing) return 'f.mins_since_out';
  }

  if (earlier && !window) {
    if (/\bmemo\b/.test(text) && transfer) return cash ? 'f.last_out_memo' : 'f.last_memo';
    if (/\b(?:password )?reset\b/.test(text) && /\bmethod\b/.test(text)) return 'f.last_reset_method';
    if ((/\bnew device\b/.test(text) && /\bchang/.test(text)) ||
        /\bdevice (?:after|following) (?:the )?(?:latest|last|most recent|previous) device change\b/.test(text)) return 'f.new_device';
  }

  if (window && (earlier || includesCurrent || /\bin (?:the|a) -?\d+ minutes?\b/.test(numbers))) {
    if (outgoing) {
      if (total && window === '30' && includesCurrent) return 'f.out_sum_30m_inc';
      if (total && ['15', '30', '60', '90'].includes(window) && !includesCurrent) return 'f.out_sum_' + window + 'm';
      if (!total && window === '60' && !includesCurrent) return 'f.out_cnt_60m';
      if (!total && ['10', '15', '20', '25', '30'].includes(window) && !includesCurrent) return 'f.out_count_' + window + 'm';
      return 'unknown.unsupported_feature';
    }
    if (cash && distinct && /\bagents?\b/.test(text)) return window === '90' && includesCurrent ? 'f.agents_90m' : 'unknown.unsupported_feature';
    if (payee && (senders || (transfer && distinct))) {
      if (window === '60') return includesCurrent ? 'f.senders_to_cp_60m' : 'f.payers_60m';
      if (window === '15' && includesCurrent) return 'f.senders_15m';
      if (window === '30' && includesCurrent) return 'f.cp_senders_30m';
      return 'unknown.unsupported_feature';
    }
    if ((/\bcard (?:payment|transaction)|\b(?:same|this) card\b/.test(text)) && !bill && !cash && !transfer) {
      if (maximum) {
        if (window === '120' && includesCurrent) return 'f.card_max_120m';
        if (window === '30' && !includesCurrent) return 'f.card_max_30m';
        return 'unknown.unsupported_feature';
      }
      if (window === '10' && /\b(?:small|at most 100|100 (?:taka )?or less|no more than 100)\b/.test(text)) return 'f.small_card_10m';
      return ({ '5': 'f.card_cnt_5m', '10': 'f.card_count_10m', '15': 'f.card_txn_15m', '30': 'f.card_30m' } as Record<string, string>)[window] ?? 'unknown.unsupported_feature';
    }
    if (cash && transfer && device && /\b(?:at least 10000|10000 (?:taka )?or more)\b/.test(text)) return window === '60' ? 'f.dev_big_60m' : 'unknown.unsupported_feature';
    if (cash && !transfer) {
      if (maximum) return window === '45' ? 'f.cash_max_45m' : 'unknown.unsupported_feature';
      if (window === '10' && !customer) return 'f.cashouts_10m';
      return window === '60' && customer ? 'f.cash_count_60m' : 'unknown.unsupported_feature';
    }
    if (bill && !transfer) return window === '20' ? 'f.bills_20m' : 'unknown.unsupported_feature';
    if (login && transfer && total && customer) return window === '60' ? 'f.cust_amt_60m' : 'unknown.unsupported_feature';
    if (distinct && device && ((login && transfer) || deviceCustomers)) {
      return window === '60' ? 'f.dev_people_60m' : 'unknown.unsupported_feature';
    }
    if (login && distinct && /\bdevices\b/.test(text)) return window === '60' ? 'f.devices_60m' : 'unknown.unsupported_feature';
    if (login && fail) {
      if (device) return window === '30' ? 'f.dev_fail_30m' : 'unknown.unsupported_feature';
      if (window === '25') return 'f.failed_25m';
      return ['20', '30', '45', '60'].includes(window) ? 'f.failed_logins_' + window + 'm' : 'unknown.unsupported_feature';
    }
    if (transfer && total && /\b(?:new payees?|never paid|first seen (?:is )?(?:null|missing))\b/.test(text)) return window === '90' ? 'f.out_new_sum_90m' : 'unknown.unsupported_feature';
    if (transfer && maximum) return window === '60' ? 'f.tr_max_60m' : 'unknown.unsupported_feature';
    return 'unknown.unsupported_feature';
  }

  if (/\b(?:event type|type of (?:the |this )?event)\b/.test(text) ||
      (/\b(?:it|this|the event) is\b|\bit's\b/.test(text) && eventType(text))) return 'event.type';
  const field = eventFields.find(([pattern]) => pattern.test(text))?.[1];
  if (field) return 'event.' + field;
  if (!earlier && !/\b(?:number|count|sum|total|largest|distinct)\b/.test(text) && eventType(text)) return 'event.type';
}

export function enumValue(text: string): string | undefined {
  const value = text.trim().replace(/^(?:an?|the)\s+/, '').replace(/\s+customers?$/, '');
  const entries: [RegExp, string][] = [
    [/^(?:npsb|beftn|rtgs|internal|online|pos|fraud|legit)$/i, value.toUpperCase()],
    [/^(?:point of sale|point-of-sale|in person)$/, 'POS'],
    [/^(?:legitimate|genuine)$/, 'LEGIT'],
    [/^fraudulent$/, 'FRAUD'],
    [/^(?:elderly|salaried|student|business|general)$/, value.toUpperCase()],
    [/^(?:expat[ _-]family|expatriate family)$/, 'EXPAT_FAMILY'],
    [/^60(?:\+| or (?:more|older))$/, '60+'],
    [/^(?:18-25|26-35|36-45|46-59)$/, value],
  ];
  return entries.find(([pattern]) => pattern.test(value))?.[1] ?? eventType(value);
}
