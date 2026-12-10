import type { CompiledRule, Cond, Decision } from '../types';
import { enumValue, identifyFact } from './phrases';

type Leaf = Extract<Cond, { fact: string }>;
type Literal = string | number | boolean | null;
const reasons: Record<string, string> = {
  'account takeover': 'ACCOUNT_TAKEOVER',
  'mule activity': 'MULE_ACTIVITY',
  'social engineering scam': 'SOCIAL_ENGINEERING_SCAM',
  'card testing': 'CARD_TESTING',
  'dormant reactivation': 'DORMANT_REACTIVATION',
  'no fraud reason': 'NONE',
};
export const reasonCodes = new Set(Object.values(reasons));
const unknownFact = 'unknown.unrecognized_fact';

const outcomeWords = /\b(approve|hold|decline) it(?: for the analysts)? (?:(?:as (?:an? )?)(account takeover|mule activity|social engineering scam|card testing|dormant reactivation)|with (no fraud reason))\b/;
const stopWords = /\b(?:don't check any further rules|do not check any further rules|keep checking the rest)\b/;
const freezeWords = /\bfreeze the account\b/;
const numberStart = /\b(no more than|at most|at least|more than|less than|exactly)\s+(-?\d+)(?![\w.-])/g;
const numberEnd = /(?<![\w.-])(-?\d+)(?:\s*%)?(?:\s+(?:taka|percent|days?|minutes?|times?)){0,2}(?:\s+ago)?\s+or\s+(more|less)\b/g;
const numericOps: Record<string, Leaf['op']> = {
  'no more than': 'lte', 'at most': 'lte', 'at least': 'gte',
  'more than': 'gt', 'less than': 'lt', 'exactly': 'eq', more: 'gte', less: 'lte',
};

function clean(text: string): string {
  return text.trim().replace(/^[,;:.]+\s*|\s*[,;:.]+$/g, '').trim();
}

function literal(text: string, quotes: string[], fact: string): Literal | undefined {
  const value = clean(text).replace(/^(?:the\s+)?(?:number|string|boolean)\s+/, '').replace(/\s*%$/, '')
    .replace(/\s+(?:taka|minutes?|days?|times?|percent)(?:\s+ago)?$/, '');
  const quoted = /^__q(\d+)__$/.exec(value);
  if (quoted) return quotes[Number(quoted[1])];
  if (value === 'true' || value === 'false') return value === 'true';
  if (value === 'null') return null;
  if (fact === 'event.customer.age_band' && /^(?:18-25|26-35|36-45|46-59|60\+|60 or (?:more|older))$/.test(value)) {
    return enumValue(value);
  }
  if (/^-?\d+$/.test(value)) return Number(value);
  return enumValue(value);
}

function list(text: string, quotes: string[], fact: string): Literal[] | undefined {
  let content = clean(text.replace(/^(?:these|the following)(?: values)?\s*:?\s*/, ''));
  if (/^(?:an? )?empty list\b/.test(content)) return [];
  content = content.replace(/^\[|\]$/g, '');
  const parts = content.split(/\s*[,;]\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+(?!(?:more|older)\b)/);
  const values = parts.map(part => literal(part, quotes, fact));
  return values.length && values.every(value => value !== undefined) ? values as Literal[] : undefined;
}

function leaf(text: string, quotes: string[]): Cond | undefined {
  if (/\bis missing or null$/.test(text)) {
    return { fact: identifyFact(text, text) ?? unknownFact, op: 'is_missing' };
  }
  const listed = /\b(contains any of these,? ignoring case|(?:is )?one of|(?:is )?none of)\s*:?\s+(.+)$/.exec(text);
  if (listed) {
    const fact = identifyFact(text.slice(0, listed.index), text) ?? unknownFact;
    const op = listed[1].startsWith('contains') ? 'contains_any' : listed[1].includes('none of') ? 'not_in' : 'in';
    const value = list(listed[2], quotes, fact);
    if (value === undefined || (op === 'contains_any' && value.some(item => typeof item !== 'string'))) return;
    return { fact, op, value };
  }

  const direct = /\b(is not equal to|is something other than|is equal to|equals|is exactly|has the value)\s+(.+)$/.exec(text) ??
    /\b(is)\s+((?:(?!\bis\b).)+)$/.exec(text);
  if (direct) {
    const fact = identifyFact(text.slice(0, direct.index), text) ?? identifyFact(text, text);
    const value = literal(direct[2], quotes, fact ?? unknownFact);
    if (value !== undefined && !/\b(?:than|least|most|exactly) -?\d|\b-?\d+ (?:taka |minutes |days )?or (?:more|less)\b/.test(direct[2]) &&
        (fact || /^(?:the )?(?:(?:device|customer|transaction|account|payee) )?.+ score\b/.test(text))) {
      return { fact: fact ?? unknownFact, op: direct[1] === 'is not equal to' || direct[1] === 'is something other than' ? 'neq' : 'eq', value };
    }
  }

  const operators = [
    ...Array.from(text.matchAll(numberStart), m => ({ start: m.index, span: m[0], word: m[1], value: Number(m[2]) })),
    ...Array.from(text.matchAll(numberEnd), m => ({ start: m.index, span: m[0], word: m[2], value: Number(m[1]) })),
  ].sort((a, b) => a.start - b.start);
  if (operators.length) {
    const constraints = operators.filter(item => !(
      operators.length > 1 &&
      ((item.value === 100 && /\bcard (?:payments|transactions)\b/.test(text) && /\b10 minutes\b/.test(text)) ||
       (item.value === 10000 && /\bdevice\b/.test(text) && /\bcash[ -]?outs?\b/.test(text) && /\b60 minutes\b/.test(text)))
    ));
    if (constraints.length !== 1) return;
    const { start, span, word, value } = constraints[0];
    const windows = text.slice(0, start) + text.slice(start + span.length);
    const fact = identifyFact(text, windows) ?? unknownFact;
    if (fact === 'event.customer.age_band' && value === 60 && word === 'more') {
      return { fact, op: 'eq', value: '60+' };
    }
    return { fact, op: numericOps[word], value };
  }

  const fact = identifyFact(text, text);
  if (fact?.startsWith('event.')) {
    const quoted = /(__q\d+__)$/.exec(text);
    if (quoted) return { fact, op: 'eq', value: literal(quoted[1], quotes, fact) };
    if (fact === 'event.success') return { fact, op: 'eq', value: !/\b(?:fail(?:ed)?|unsuccessful)\b/.test(text) };
    const value = fact === 'event.customer.age_band'
      ? enumValue(/\b(?:18-25|26-35|36-45|46-59|60\+|60 or (?:more|older))\b/.exec(text)?.[0] ?? '')
      : enumValue(/\b(?:npsb|beftn|rtgs|internal|online|point of sale|pos|elderly|salaried|student|business|expat family|general)\b/.exec(text)?.[0] ?? '') ??
        (fact === 'event.type' ? enumValue(text) : undefined);
    if (value !== undefined) return { fact, op: 'eq', value };
  }
  if (fact && ['counterparty.is_new', 'counterparty.confirmed_fraud', 'txn.geo_is_home'].includes(fact)) {
    return { fact, op: 'eq', value: !/\b(?:false|different|away from|not new|not confirmed)\b/.test(text) };
  }
}

function separators(text: string): { start: number; end: number; word: string }[] {
  const found: { start: number; end: number; word: string }[] = [];
  let depth = 0;
  for (const token of text.matchAll(/[()]|[,;]|\b(?:and|or)\b/g)) {
    const [word] = token;
    if (word === '(') depth++;
    else if (word === ')') depth--;
    else if (depth === 0) {
      const end = token.index + word.length;
      if (word === 'or' && /^\s+(?:more|less|older|null|false|true)\b/.test(text.slice(end))) continue;
      found.push({ start: token.index, end, word });
    }
  }
  return found;
}

const connective = /^(?:and|or)\s+(?!less\b|more\b)/;
const transition = /^(?:on top of (?:both|all) of (?:those|these)|in addition to (?:the above|those|these)|also)\s+/;
const allPrefix = /^(?:both|all of (?:these|the following)(?: conditions)?|(?:two|three|four|five|[2-5]) (?:things|conditions)(?: come together| are met)?)\s*:?\s+/;
const anyPrefix = /^(?:either|any one of (?:these|the following)(?: conditions)?)\s*:?\s+/;

function parseCondition(input: string, quotes: string[], depth = 0): Cond | undefined {
  if (depth > 12) return;
  let text = clean(input).replace(connective, '').replace(transition, '');
  if (text.startsWith('(') && text.endsWith(')') && separators(text.slice(1, -1)).length) {
    text = clean(text.slice(1, -1));
  }
  const negative = /^it is not the case that\s+(.+)$/.exec(text);
  if (negative) {
    const child = parseCondition(negative[1], quotes, depth + 1);
    return child && { not: child };
  }
  const empty = /^(all|any(?: one)?) of an empty list of conditions(?: are met| is met)?(?:,? which is (?:always|never) true)?$/.exec(text);
  if (empty) return empty[1] === 'all' ? { all: [] } : { any: [] };
  const all = allPrefix.test(text);
  const any = anyPrefix.test(text);
  const binary = /^(?:both|either)\b/.test(text);
  if (all || any) text = text.replace(all ? allPrefix : anyPrefix, '');
  if (!all && !any && /\b(?:contains any of these|(?:one|none) of)\b/.test(text)) {
    const condition = leaf(text, quotes);
    if (condition) return condition;
  }

  const marks = separators(text);
  const implicitAny = !all && !any && marks.some(m => m.word === 'or') && marks.every(m => m.word === 'or');
  const joins = all || any ? marks.filter(m => m.word === (all ? 'and' : 'or') || (!binary && (m.word === ',' || m.word === ';'))) :
    marks.filter(m => implicitAny || m.word !== 'or');
  const children: Cond[] = [];
  let start = 0;
  for (let i = 0; i < joins.length; i++) {
    const mark = joins[i];
    const part = clean(text.slice(start, mark.start));
    const rest = clean(text.slice(mark.end)).replace(connective, '').replace(transition, '');
    if (/^__q\d+__/.test(rest)) continue;
    const condition = parseCondition(part, quotes, depth + 1);
    if (!condition) continue;
    if (!rest) continue;
    if ('fact' in condition && ['in', 'not_in', 'contains_any'].includes(condition.op)) {
      const extended = leaf(clean(text.slice(start, joins[i + 1]?.start)), quotes);
      if (extended && 'fact' in extended && extended.op === condition.op) continue;
    }
    children.push(condition);
    start = mark.end;
  }

  if (children.length) {
    const tail = parseCondition(text.slice(start), quotes, depth + 1);
    if (!tail) return;
    children.push(tail);
    return any || implicitAny ? { any: children } : { all: children };
  }
  if (all || any) return;
  return leaf(text, quotes);
}

export function compileText(text: string): Pick<CompiledRule, 'when' | 'then' | 'stop'> | undefined {
  const quotes: string[] = [];
  const protectedText = text.replace(/"((?:\\.|[^"\\])*)"/g, (_match, value: string) => {
    const token = '__q' + quotes.length + '__';
    quotes.push(value.replace(/\\(["\\])/g, '$1'));
    return token;
  }).replace(/[‘’]/g, "'").replace(/[–—]/g, '-').toLowerCase().replace(/\s+/g, ' ').trim();
  const outcome = outcomeWords.exec(protectedText);
  const stopping = stopWords.exec(protectedText);
  if (!outcome || !stopping) return;
  const freeze = freezeWords.test(protectedText);
  const decision = outcome[1].toUpperCase() as Decision;
  if (freeze && decision !== 'DECLINE') return;
  const before = clean(protectedText.slice(0, outcome.index)).replace(/(?:,?\s+then)$/, '');
  const after = clean(protectedText.slice(outcome.index + outcome[0].length))
    .replace(/\b(?:and )?freeze the account\b/, '').trim();
  const condition = before || after;
  const words = clean(condition.split(/\b(?:once (?:that|it) matches|if (?:that|it) matches)\b/)[0]
    .replace(stopWords, '').replace(/\.?\s*(?:and|then)\s*[,;:.]?\s*$/, ''))
    .replace(/^(?:(?:if|when|whenever|provided that|where)\b)\s*/, '');
  const when = parseCondition(words, quotes);
  if (!when) return;
  return { when, then: { decision, reason: reasons[outcome[2] ?? outcome[3]], freeze }, stop: stopping[0] !== 'keep checking the rest' };
}

export function declaredOutcome(text: string): Pick<CompiledRule, 'then' | 'stop'> | undefined {
  const masked = text.replace(/"((?:\\.|[^"\\])*)"/g, ' ').replace(/[‘’]/g, "'").toLowerCase().replace(/\s+/g, ' ');
  const decision = /\b(approve|hold|decline) it\b/.exec(masked);
  const outcome = outcomeWords.exec(masked);
  const stopping = stopWords.exec(masked);
  if (!decision || !outcome || !stopping) return;
  return {
    then: { decision: decision[1].toUpperCase() as Decision, reason: reasons[outcome[2] ?? outcome[3]], freeze: freezeWords.test(masked) },
    stop: stopping[0] !== 'keep checking the rest',
  };
}
