const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

function dhakaClock(ms: number): Date {
  return new Date(ms + DHAKA_OFFSET_MS);
}

export function parseTs(s: string): number {
  if (typeof s !== 'string' || s.length !== 25 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$/.test(s)) return NaN;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return NaN;
  return dhakaClock(ms).toISOString().slice(0, 19) === s.slice(0, 19) ? ms : NaN;
}

export function dhakaHour(ms: number): number {
  return dhakaClock(ms).getUTCHours();
}

export function dhakaDay(ms: number): string {
  return dhakaClock(ms).toISOString().slice(0, 10);
}
