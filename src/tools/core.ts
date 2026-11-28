import { z } from 'zod';
import type { Config } from '../config.js';
import type { DB } from '../db.js';
import type { PosterClient } from '../poster/client.js';
import type { SyncService } from '../sync.js';
import type { WriteService } from '../writes/service.js';
import { addDays, isDate, localParts, today } from '../util.js';

export interface Ctx {
  db: DB;
  /** Read-only connection (cannot write even if asked to). */
  ro: DB;
  client: PosterClient;
  sync: SyncService;
  cfg: Config;
  /** Present only when POSTER_WRITE_ENABLED=true. */
  writes?: WriteService;
}

/**
 * read         – answers from the local mirror (auto-refreshes stale data first)
 * live         – reads straight from Poster
 * sync         – triggers synchronisation
 * local        – changes only this server's own tables (events, tag rules)
 * poster_write – proposes changes in Poster (executed only after Telegram approval); only when POSTER_WRITE_ENABLED=true
 */
export type ToolKind = 'read' | 'live' | 'sync' | 'local' | 'poster_write';

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  kind: ToolKind;
  input: S;
  handler: (args: z.infer<z.ZodObject<S>>, ctx: Ctx) => Promise<unknown> | unknown;
}

export function tool<S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef<S> { return def; }

export class ToolError extends Error {}

/** Validate args, run the tool and wrap the result with freshness metadata. */
export async function callTool(def: ToolDef<any>, rawArgs: unknown, ctx: Ctx): Promise<Record<string, unknown>> {
  const parsed = z.object(def.input).strict().safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new ToolError(`Invalid arguments for ${def.name}: ${issues}`);
  }
  if (def.kind === 'read') await ctx.sync.ensureFresh(ctx.cfg.staleMinutes);
  const result = await def.handler(parsed.data, ctx);
  const body = result && typeof result === 'object' && !Array.isArray(result) ? result : { result };
  return {
    synced_at: ctx.sync.syncedAt(),
    timezone: ctx.sync.timezone,
    currency: ctx.sync.currency || undefined,
    ...(ctx.sync.syncedAt() ? {} : { warning: 'No data synced yet. Call sync_now first (check POSTER_TOKEN if it fails).' }),
    ...body,
  };
}

// ------------------------------------------------------------------------------------ periods

export const PERIODS = ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month',
  'last_7_days', 'last_30_days', 'last_90_days', 'this_year', 'last_year', 'all'] as const;

export const periodInput = {
  period: z.enum(PERIODS).optional()
    .describe('Named period in the account timezone. Ignored when date_from/date_to are given. Default: last_30_days.'),
  date_from: z.string().optional().describe('Start date YYYY-MM-DD, inclusive.'),
  date_to: z.string().optional().describe('End date YYYY-MM-DD, inclusive.'),
};

export interface Range { from: string; to: string }

/** Monday of the week containing `date`. */
export function weekStart(date: string): string {
  const wd = localParts(Date.parse(`${date}T12:00:00Z`), 'UTC').weekday;
  return addDays(date, -(wd - 1));
}

export function resolvePeriod(
  args: { period?: (typeof PERIODS)[number]; date_from?: string; date_to?: string }, tz: string,
  fallback: (typeof PERIODS)[number] = 'last_30_days',
): Range {
  const now = today(tz);
  if (args.date_from || args.date_to) {
    const from = args.date_from ?? '2000-01-01';
    const to = args.date_to ?? now;
    if (!isDate(from) || !isDate(to)) throw new ToolError('date_from/date_to must be YYYY-MM-DD');
    if (from > to) throw new ToolError('date_from is after date_to');
    return { from, to };
  }
  const monthStart = `${now.slice(0, 7)}-01`;
  switch (args.period ?? fallback) {
    case 'today': return { from: now, to: now };
    case 'yesterday': return { from: addDays(now, -1), to: addDays(now, -1) };
    case 'this_week': return { from: weekStart(now), to: now };
    case 'last_week': { const s = addDays(weekStart(now), -7); return { from: s, to: addDays(s, 6) }; }
    case 'this_month': return { from: monthStart, to: now };
    case 'last_month': {
      const end = addDays(monthStart, -1);
      return { from: `${end.slice(0, 7)}-01`, to: end };
    }
    case 'last_7_days': return { from: addDays(now, -6), to: now };
    case 'last_30_days': return { from: addDays(now, -29), to: now };
    case 'last_90_days': return { from: addDays(now, -89), to: now };
    case 'this_year': return { from: `${now.slice(0, 4)}-01-01`, to: now };
    case 'last_year': { const y = Number(now.slice(0, 4)) - 1; return { from: `${y}-01-01`, to: `${y}-12-31` }; }
    case 'all': return { from: '2000-01-01', to: now };
  }
}
