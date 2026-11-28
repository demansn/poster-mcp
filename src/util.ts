/** Money, date and timezone helpers. All money is stored as integer minor units ("cents"/kopecks). */

/** Value already expressed in minor units (dash.*, menu.*, storage sums). */
export function cents(v: unknown): number {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/** Value expressed in major units (e.g. "252.00" hryvnias) -> minor units. */
export function majorToCents(v: unknown): number {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/**
 * Poster mixes conventions inside one payload: "45000" (minor units) and "252.00" (major units).
 * A decimal point marks a major-unit amount.
 */
export function moneyAuto(v: unknown): number {
  if (typeof v === 'string' && v.includes('.')) return majorToCents(v);
  return cents(v);
}

export function toMajor(c: number | null | undefined): number {
  return Math.round(c ?? 0) / 100;
}

export function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
export function intOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}
export function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return String(v);
}

export function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round((n + Number.EPSILON) * f) / f;
}
export function pct(part: number, total: number): number | null {
  return total ? round((part / total) * 100, 1) : null;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short',
    });
    fmtCache.set(tz, f);
  }
  return f;
}
const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export interface LocalParts { date: string; time: string; datetime: string; hour: number; weekday: number }

/** Epoch milliseconds -> wall-clock parts in the given IANA timezone. weekday: 1=Mon … 7=Sun. */
export function localParts(ms: number, tz: string): LocalParts {
  const p: Record<string, string> = {};
  for (const part of fmt(tz).formatToParts(new Date(ms))) p[part.type] = part.value;
  const date = `${p.year}-${p.month}-${p.day}`;
  const time = `${p.hour}:${p.minute}:${p.second}`;
  return { date, time, datetime: `${date} ${time}`, hour: Number(p.hour), weekday: WEEKDAYS[p.weekday] ?? 0 };
}

/** Wall-clock 'YYYY-MM-DD HH:MM[:SS]' in tz -> epoch ms. */
export function localToMs(local: string, tz: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(local.trim());
  if (!m) throw new Error(`Bad datetime "${local}", expected YYYY-MM-DD HH:MM`);
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  // Find the offset such that the guess rendered in tz equals the requested wall clock.
  let ms = guess;
  for (let i = 0; i < 3; i++) {
    const p = localParts(ms, tz);
    const rendered = Date.UTC(+p.date.slice(0, 4), +p.date.slice(5, 7) - 1, +p.date.slice(8, 10),
      +p.time.slice(0, 2), +p.time.slice(3, 5), +p.time.slice(6, 8));
    const diff = guess - rendered;
    if (diff === 0) break;
    ms += diff;
  }
  return ms;
}

export function isDate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
}
export function ymd(date: string): string { return date.replaceAll('-', ''); }
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export function diffDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}
export function today(tz: string): string { return localParts(Date.now(), tz).date; }
export function minDate(a: string, b: string): string { return a < b ? a : b; }
export function maxDate(a: string, b: string): string { return a > b ? a : b; }

/** Split [from, to] (inclusive) into windows of at most `size` days, newest first. */
export function windowsDesc(from: string, to: string, size: number): Array<{ from: string; to: string }> {
  const out: Array<{ from: string; to: string }> = [];
  let end = to;
  while (end >= from) {
    const start = maxDate(from, addDays(end, -(size - 1)));
    out.push({ from: start, to: end });
    end = addDays(start, -1);
  }
  return out;
}

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
