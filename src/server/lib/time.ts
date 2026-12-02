const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function nowIso(): string {
  return new Date().toISOString();
}

export function toIso(date: Date): string {
  return date.toISOString();
}

export function parseIso(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function addMs(iso: string, ms: number): string {
  return new Date(new Date(iso).getTime() + ms).toISOString();
}

export function addMinutes(iso: string, minutes: number): string {
  return addMs(iso, minutes * MINUTE);
}

export function addHours(iso: string, hours: number): string {
  return addMs(iso, hours * HOUR);
}

export function addDays(iso: string, days: number): string {
  return addMs(iso, days * DAY);
}

export function minutesAgo(minutes: number, from = new Date()): string {
  return new Date(from.getTime() - minutes * MINUTE).toISOString();
}

export function daysAgo(days: number, from = new Date()): string {
  return new Date(from.getTime() - days * DAY).toISOString();
}

export function msBetween(fromIso: string | null, toIsoValue: string | null): number | null {
  const from = parseIso(fromIso);
  const to = parseIso(toIsoValue);
  if (!from || !to) return null;
  return Math.max(0, to.getTime() - from.getTime());
}

export function dayKey(iso: string): string {
  return iso.slice(0, 10);
}

export function isOlderThan(iso: string | null, minutes: number, now = new Date()): boolean {
  const d = parseIso(iso);
  if (!d) return true;
  return now.getTime() - d.getTime() > minutes * MINUTE;
}

/** Capped exponential backoff with jitter, deterministic when rng is supplied. */
export function backoffDelayMs(
  attempt: number,
  baseMs = 2_000,
  maxMs = 5 * 60_000,
  rng: () => number = Math.random,
): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const jitter = exp * 0.2 * rng();
  return Math.round(exp + jitter);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export { MINUTE, HOUR, DAY };
