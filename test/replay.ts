import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect, isDeepStrictEqual } from 'node:util';
import { decide, withServer, type WireResponse } from './http-harness';

interface Delivery {
  event: { seq: number; type: string };
  wave: string;
  block?: number;
  status: number;
  body: Record<string, unknown>;
}

interface Fixture {
  night: string;
  waves: { kind: string; order: number[] }[];
  deliveries: Delivery[];
}

const fields = ['decision', 'reason_codes', 'matched_rules', 'actions', 'balance_after', 'error'];
const fixturePath = join(__dirname, '../../test/Night_Watch_Night_0.json');

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function differences(delivery: Delivery, actual: WireResponse): string[] {
  const lines: string[] = [];
  function compare(field: string, expected: unknown, received: unknown) {
    if (isDeepStrictEqual(expected, received)) return;
    lines.push('  ' + field + '\n    expected: ' + inspect(expected) + '\n    received: ' + inspect(received));
  }

  compare('status', delivery.status, actual.status);
  for (const field of fields) compare(field, delivery.body[field], actual.body[field]);

  const expectedFacts = delivery.body.facts;
  const actualFacts = actual.body.facts;
  if (record(expectedFacts) && record(actualFacts)) {
    const keys = new Set([...Object.keys(expectedFacts), ...Object.keys(actualFacts)]);
    for (const key of keys) {
      compare('facts.' + key, Object.hasOwn(expectedFacts, key) ? expectedFacts[key] : undefined,
        Object.hasOwn(actualFacts, key) ? actualFacts[key] : undefined);
    }
  } else {
    compare('facts', expectedFacts, actualFacts);
  }
  return lines;
}

async function replay(baseUrl: string): Promise<void> {
  const fixture: Fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
  const failures: string[] = [];
  const completedWaves = new Set<number>();
  let sent = 0;

  async function send(delivery: Delivery): Promise<void> {
    const { seq, type } = delivery.event;
    sent++;
    const actual = await decide(baseUrl, delivery.event);
    const mismatch = differences(delivery, actual);
    if (mismatch.length) failures.push('seq ' + seq + ' (' + type + ')\n' + mismatch.join('\n'));
  }

  for (const delivery of fixture.deliveries) {
    if (delivery.wave === 'seq') {
      await send(delivery);
      continue;
    }
    const { block } = delivery;
    if (block === undefined || fixture.waves[block]?.kind !== 'ooo') {
      throw new Error('Unrecognized fixture wave for seq ' + delivery.event.seq);
    }
    if (completedWaves.has(block)) continue;
    const members = fixture.deliveries.filter(candidate => candidate.block === block);
    const wave = fixture.waves[block];
    if (new Set(wave.order).size !== members.length || wave.order.length !== members.length) {
      throw new Error('Fixture wave ' + block + ' does not list each delivery exactly once');
    }
    const deliveries = wave.order.map(seq => {
      const member = members.find(candidate => candidate.event.seq === seq);
      if (!member) throw new Error('Fixture wave ' + block + ' is missing seq ' + seq);
      return member;
    });
    completedWaves.add(block);
    console.log('Night 0 wave ' + block + ' dispatch: ' + wave.order.join(' → '));
    await Promise.all(deliveries.map(async (member, index) => {
      if (index > 0) await delay(index * 50);
      await send(member);
    }));
  }

  if (failures.length) {
    throw new Error(fixture.night + ': ' + failures.length + ' of ' + sent + ' deliveries differed\n' + failures.join('\n'));
  }
  console.log(fixture.night + ': all ' + sent + ' deliveries match');
}

async function main(): Promise<void> {
  const baseUrl = process.argv[2];
  if (baseUrl) await replay(baseUrl);
  else await withServer(replay);
}

if (require.main === module) {
  void main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
