import type { CompiledRule, CompiledRuleset } from '../types';
import { compileText, reasonCodes } from './local-compile';
import { hashText, isDecision, isObject, providerConfig, translate, type Translation } from './provider';

interface SourceRule { id: string; priority: number; text: string }
const RULESET_BUDGET_MS = 5500;

function compareIds(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const difference = left[i].codePointAt(0)! - right[i].codePointAt(0)!;
    if (difference) return difference;
  }
  return left.length - right.length;
}

function translateLocally(text: string): Translation | undefined {
  // ASSUMPTION: Without a configured provider, use the deterministic compiler for local runs.
  try {
    return compileText(text);
  } catch {
    return undefined;
  }
}

async function translateWithProvider(enabled: SourceRule[], provider: NonNullable<ReturnType<typeof providerConfig>>): Promise<(CompiledRule | undefined)[]> {
  const budget = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      budget.abort();
      resolve();
    }, RULESET_BUDGET_MS);
  });
  const pending = new Map<string, Promise<Translation | undefined>>();
  const rules = Array<CompiledRule | undefined>(enabled.length).fill(undefined);
  try {
    const work = enabled.map(async ({ id, priority, text }, index) => {
      const key = hashText(text);
      let translation = pending.get(key);
      if (!translation) {
        translation = translate(provider, text, key, budget.signal);
        pending.set(key, translation);
      }
      const result = await translation.catch(() => undefined);
      if (result && !budget.signal.aborted) rules[index] = { id, priority, ...result };
    });
    await Promise.race([Promise.all(work), deadline]);
  } finally {
    clearTimeout(timer);
  }
  return rules;
}

export async function compileRuleset(raw: any): Promise<CompiledRuleset | null> {
  try {
    if (!isObject(raw) || typeof raw.version !== 'string' || !isObject(raw.default) ||
        !isDecision(raw.default.decision) || typeof raw.default.reason !== 'string' ||
        !reasonCodes.has(raw.default.reason) || !Array.isArray(raw.rules)) return null;
    const enabled: SourceRule[] = [];
    for (const rule of raw.rules) {
      if (!isObject(rule)) return null;
      if (rule.enabled === false) continue;
      if (rule.enabled !== true || typeof rule.id !== 'string' || typeof rule.priority !== 'number' ||
          !Number.isInteger(rule.priority) || typeof rule.text !== 'string') return null;
      enabled.push({ id: rule.id, priority: rule.priority, text: rule.text });
    }

    const provider = providerConfig();
    const rules = provider && enabled.length ? await translateWithProvider(enabled, provider) :
      enabled.map(({ id, priority, text }) => {
        const rule = translateLocally(text);
        return rule && { id, priority, ...rule };
      });
    if (!rules.every((rule): rule is CompiledRule => rule !== undefined)) return null;
    return {
      version: raw.version,
      default: { decision: raw.default.decision, reason: raw.default.reason },
      rules: rules.sort((a, b) => a.priority - b.priority || compareIds(a.id, b.id)),
    };
  } catch {
    return null;
  }
}
