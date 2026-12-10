import { createHash } from 'node:crypto';
import { failure, newSession, process, unknownAccount, type Session } from './bank';
import { compileRuleset } from './rules/compile';
import type { CompiledRuleset, Result } from './types';
import { validate } from './validate';

type Compilation = { rules: CompiledRuleset | null } | { error: unknown };

interface Entry {
  hash: string;
  promise: Promise<Result>;
  resolve: (result: Result) => void;
  reject: (error: unknown) => void;
  ev: any;
  waitingForRules: boolean;
  compilation?: Compilation;
}

interface Queue {
  session: Session;
  nextSeq: number;
  highestSeq: number;
  entries: Map<number, Entry>;
  gaveUp: Set<number>;
  gapTimeoutMs: number;
  gapTimer?: ReturnType<typeof setTimeout>;
  draining: boolean;
}

const sessions = new Map<string, Queue>();

function payloadHash(value: unknown): string {
  const pending: (string | { value: unknown })[] = [{ value }];
  const parts: string[] = [];
  // A valid JSON request can be deeper than the JavaScript call stack.
  while (pending.length) {
    const part = pending.pop()!;
    if (typeof part === 'string') {
      parts.push(part);
      continue;
    }
    const node = part.value;
    if (Array.isArray(node)) {
      parts.push('[');
      pending.push(']');
      for (let i = node.length - 1; i >= 0; i--) {
        pending.push({ value: node[i] });
        if (i > 0) pending.push(',');
      }
    } else if (node !== null && typeof node === 'object') {
      const object = node as Record<string, unknown>;
      const keys = Object.keys(object).sort();
      parts.push('{');
      pending.push('}');
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i];
        pending.push({ value: object[key] }, JSON.stringify(key) + ':');
        if (i > 0) pending.push(',');
      }
    } else {
      parts.push(JSON.stringify(node));
    }
  }
  return createHash('sha256').update(parts.join('')).digest('hex');
}

function compileFor(ev: any): Promise<Compilation> | undefined {
  if (ev.type !== 'SESSION_START' && ev.type !== 'RULES_UPDATE') return;
  const raw = ev.type === 'SESSION_START' ? ev.config.rules : ev.rules;
  // Observe failures as soon as compilation starts, even while the entry is buffered.
  return compileRuleset(raw).then(rules => ({ rules }), error => ({ error }));
}

function drain(queue: Queue): void {
  queue.draining = true;
  let entry = queue.entries.get(queue.nextSeq);
  while (entry && !entry.waitingForRules) {
    try {
      const { compilation } = entry;
      if (compilation && 'error' in compilation) throw compilation.error;
      entry.resolve(process(queue.session, entry.ev, compilation?.rules));
    } catch (error) {
      // ASSUMPTION: An unexpected failure settles this turn so later events can continue.
      entry.reject(error);
    }
    queue.nextSeq++;
    entry = queue.entries.get(queue.nextSeq);
  }
  queue.draining = false;
  schedule(queue);
}

function schedule(queue: Queue): void {
  if (queue.draining) return;
  const entry = queue.entries.get(queue.nextSeq);
  if (entry) {
    clearTimeout(queue.gapTimer);
    queue.gapTimer = undefined;
    if (!entry.waitingForRules) drain(queue);
  } else if (queue.highestSeq > queue.nextSeq && queue.gapTimer === undefined) {
    queue.gapTimer = setTimeout(() => {
      queue.gapTimer = undefined;
      queue.gaveUp.add(queue.nextSeq);
      queue.nextSeq++;
      schedule(queue);
    }, queue.gapTimeoutMs);
  }
}

export function handle(raw: string): Promise<Result> {
  const validated = validate(raw);
  if (!validated.ok) return Promise.resolve(failure(validated.status, validated.error));
  const { ev } = validated;
  let queue = sessions.get(ev.session_id);
  if (!queue && ev.type !== 'SESSION_START') return Promise.resolve(failure(400, 'UNKNOWN_SESSION'));
  if (queue && unknownAccount(queue.session, ev)) return Promise.resolve(failure(400, 'UNKNOWN_ACCOUNT'));

  const hash = payloadHash(ev);
  const previous = queue?.entries.get(ev.seq);
  if (previous) return previous.hash === hash ? previous.promise : Promise.resolve(failure(409, 'PAYLOAD_MISMATCH'));
  if (queue && (ev.seq < queue.nextSeq || queue.gaveUp.has(ev.seq))) return Promise.resolve(failure(409, 'STALE_SEQ'));

  const compilation = compileFor(ev);
  if (!queue) {
    queue = {
      session: newSession(ev, null), nextSeq: 1, highestSeq: 0,
      entries: new Map(), gaveUp: new Set(), gapTimeoutMs: ev.config.gap_timeout_ms ?? 1500, draining: false,
    };
    sessions.set(ev.session_id, queue);
  }
  let resolve!: Entry['resolve'];
  let reject!: Entry['reject'];
  const promise = new Promise<Result>((settle, fail) => { resolve = settle; reject = fail; });
  const entry: Entry = { hash, promise, resolve, reject, ev, waitingForRules: compilation !== undefined };
  const sessionQueue = queue;
  sessionQueue.entries.set(ev.seq, entry);
  sessionQueue.highestSeq = Math.max(sessionQueue.highestSeq, ev.seq);
  if (compilation) {
    void compilation.then(result => {
      entry.compilation = result;
      entry.waitingForRules = false;
      schedule(sessionQueue);
    });
  }
  schedule(queue);
  return promise;
}
