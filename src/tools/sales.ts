import { z } from 'zod';
import { compileRx } from '../db.js';
import { listDimensions } from '../tags.js';
import { addDays, diffDays, pct, round, toMajor, today } from '../util.js';
import { type Ctx, type Range, ToolError, periodInput, resolvePeriod, tool, weekStart } from './core.js';

// ---------------------------------------------------------------------------- query builder

const WEEKDAY_NAMES = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const HEADER_DIMS: Record<string, string> = {
  day: 't.close_date',
  week: "date(t.close_date, '-' || (t.close_weekday - 1) || ' days')",
  month: 'substr(t.close_date, 1, 7)',
  hour: 't.close_hour',
  weekday: 't.close_weekday',
  waiter: "COALESCE(NULLIF(t.waiter_name, ''), '(unknown)')",
  spot: "COALESCE(s.name, 'spot ' || t.spot_id)",
  pay_type: "CASE t.pay_type WHEN 0 THEN 'no payment' WHEN 1 THEN 'cash' WHEN 2 THEN 'card' WHEN 3 THEN 'mixed' ELSE 'other' END",
  service_mode: "CASE t.service_mode WHEN 1 THEN 'dine-in' WHEN 2 THEN 'takeout' WHEN 3 THEN 'delivery' ELSE 'other' END",
  client: "CASE WHEN COALESCE(t.client_id, 0) = 0 THEN '(no client)' ELSE COALESCE(NULLIF(TRIM(COALESCE(cl.firstname, '') || ' ' || COALESCE(cl.lastname, '')), ''), 'client') || ' #' || t.client_id END",
};
const LINE_DIMS: Record<string, string> = {
  product: "COALESCE(l.product_name, 'product ' || l.product_id)",
  category: "COALESCE(c.name, '(no category)')",
  modifier: "COALESCE(NULLIF(l.modificator_name, ''), '(none)')",
};
const TIME_DIMS = new Set(['day', 'week', 'month', 'hour', 'weekday']);

export const salesFilters = {
  spot_id: z.number().int().optional().describe('Only this location.'),
  weekdays: z.array(z.number().int().min(1).max(7)).optional().describe('Only these weekdays: 1=Mon … 7=Sun.'),
  hour_from: z.number().int().min(0).max(23).optional().describe('Closing hour from (inclusive), account time.'),
  hour_to: z.number().int().min(0).max(23).optional().describe('Closing hour to (inclusive). E.g. 8–11 for mornings.'),
  product: z.string().optional().describe('Case-insensitive regex on product name.'),
  category: z.string().optional().describe('Case-insensitive regex on category name.'),
  modifier: z.string().optional().describe('Case-insensitive regex on modifier name.'),
  tags: z.record(z.string(), z.string()).optional()
    .describe('Filter by tag dimension values, e.g. {"format": "графин"}. Dimensions are defined with tag_rule_save.'),
  weight_only: z.boolean().optional()
    .describe('Only goods sold by weight: items with a weight modifier ("10г", "25г", "0.5 кг") or flagged as weighed in Poster.'),
  client_id: z.number().int().optional(),
};
export type SalesFilters = z.infer<z.ZodObject<typeof salesFilters>>;

export interface SalesResult {
  level: 'checks' | 'lines';
  rows: Array<Record<string, unknown>>;
  totals: Record<string, unknown>;
  truncated: boolean;
}

function checkRx(name: string, pattern?: string): void {
  if (pattern !== undefined && !compileRx(pattern)) throw new ToolError(`${name}: invalid regular expression "${pattern}"`);
}

/**
 * Aggregate closed checks in a date range. Uses check headers when possible (exact revenue incl.
 * check-level adjustments) and check lines when a product-level dimension or filter is involved.
 */
export function querySales(
  ctx: Ctx, range: Range, groupBy: string[], f: SalesFilters = {},
  opts: { limit?: number; orderBy?: string } = {},
): SalesResult {
  const tagDims = listDimensions(ctx.db);
  const dims = groupBy.map((g) => {
    const tag = g.startsWith('tag:') ? g.slice(4) : tagDims.includes(g) && !HEADER_DIMS[g] && !LINE_DIMS[g] ? g : null;
    if (tag !== null) {
      if (!tagDims.includes(tag)) {
        throw new ToolError(`Unknown tag dimension "${tag}". Defined: ${tagDims.join(', ') || '(none — add rules with tag_rule_save)'}`);
      }
      return { name: tag, kind: 'tag' as const, tag };
    }
    if (HEADER_DIMS[g]) return { name: g, kind: 'header' as const };
    if (LINE_DIMS[g]) return { name: g, kind: 'line' as const };
    throw new ToolError(`Unknown group_by "${g}". Use: ${[...Object.keys(HEADER_DIMS), ...Object.keys(LINE_DIMS)].join(', ')}, or tag:<dimension>`);
  });
  checkRx('product', f.product); checkRx('category', f.category); checkRx('modifier', f.modifier);

  const filterTags = Object.entries(f.tags ?? {});
  for (const [d] of filterTags) if (!tagDims.includes(d)) throw new ToolError(`Unknown tag dimension "${d}" in tags filter`);
  const lineLevel = dims.some((d) => d.kind !== 'header') || !!f.product || !!f.category || !!f.modifier
    || filterTags.length > 0 || !!f.weight_only;

  const where: string[] = ['t.status = 2', 't.close_date BETWEEN ? AND ?'];
  const params: unknown[] = [range.from, range.to];
  const joins: string[] = ['LEFT JOIN spots s ON s.spot_id = t.spot_id'];
  if (dims.some((d) => d.name === 'client')) joins.push('LEFT JOIN clients cl ON cl.client_id = t.client_id');

  if (f.spot_id !== undefined) { where.push('t.spot_id = ?'); params.push(f.spot_id); }
  if (f.client_id !== undefined) { where.push('t.client_id = ?'); params.push(f.client_id); }
  if (f.weekdays?.length) { where.push(`t.close_weekday IN (${f.weekdays.map(() => '?').join(',')})`); params.push(...f.weekdays); }
  if (f.hour_from !== undefined) { where.push('t.close_hour >= ?'); params.push(f.hour_from); }
  if (f.hour_to !== undefined) { where.push('t.close_hour <= ?'); params.push(f.hour_to); }

  const tagAlias = new Map<string, string>();
  const joinParams: unknown[] = [];
  const needTag = (dim: string): string => {
    let a = tagAlias.get(dim);
    if (!a) {
      a = `lt${tagAlias.size}`;
      tagAlias.set(dim, a);
      joins.push(`LEFT JOIN line_tags ${a} ON ${a}.line_id = l.line_id AND ${a}.dimension = ?`);
      joinParams.push(dim);
    }
    return a;
  };

  if (lineLevel) {
    joins.push('LEFT JOIN products p ON p.product_id = l.product_id',
      'LEFT JOIN categories c ON c.category_id = COALESCE(l.category_id, p.category_id)');
    if (f.product) { where.push('rx(?, l.product_name)'); params.push(f.product); }
    if (f.category) { where.push('rx(?, c.name)'); params.push(f.category); }
    if (f.modifier) { where.push('rx(?, l.modificator_name)'); params.push(f.modifier); }
    if (f.weight_only) where.push('(l.weight_flag = 1 OR grams(l.modificator_name) IS NOT NULL)');
    for (const [d, v] of filterTags) { where.push(`${needTag(d)}.value = ?`); params.push(v); }
  }

  const exprs = dims.map((d) => d.kind === 'tag' ? `COALESCE(${needTag(d.tag!)}.value, '(untagged)')`
    : d.kind === 'line' ? LINE_DIMS[d.name] : HEADER_DIMS[d.name]);

  const metrics = lineLevel
    ? `COUNT(DISTINCT l.transaction_id) AS checks, SUM(l.payed_sum_cents) AS revenue_c, SUM(l.qty) AS qty,
       SUM(l.cost_cents) AS cost_c, SUM(l.profit_cents) AS profit_c, COUNT(DISTINCT t.close_date) AS days,
       SUM(l.qty * grams(l.modificator_name)) AS grams`
    : `COUNT(*) AS checks, SUM(t.payed_sum_cents) AS revenue_c, SUM(t.guests_count) AS guests,
       SUM(t.profit_cents) AS profit_c, SUM(t.sum_cents - t.payed_sum_cents) AS discount_c,
       COUNT(DISTINCT t.close_date) AS days`;
  const from = lineLevel
    ? 'FROM transaction_products l JOIN transactions t ON t.transaction_id = l.transaction_id'
    : 'FROM transactions t';
  const body = `${from} ${joins.join(' ')} WHERE ${where.join(' AND ')}`;
  const allParams = [...joinParams, ...params];

  const shape = (r: any): Record<string, unknown> => {
    const revenue = toMajor(r.revenue_c);
    const out: Record<string, unknown> = { revenue, checks: r.checks ?? 0 };
    if (lineLevel) {
      out.qty = round(r.qty ?? 0, 3);
      if (r.grams) out.weight_kg = round(r.grams / 1000, 3);
      out.cost = toMajor(r.cost_c);
      out.profit = toMajor(r.profit_c);
      out.margin_pct = pct(r.profit_c ?? 0, r.revenue_c ?? 0);
    } else {
      out.avg_check = r.checks ? round(revenue / r.checks) : 0;
      out.guests = r.guests ?? 0;
      out.profit = toMajor(r.profit_c);
      out.discounts = toMajor(r.discount_c);
    }
    out.days_with_sales = r.days ?? 0;
    return out;
  };

  const totalRow = ctx.ro.prepare(`SELECT ${metrics} ${body}`).get(...allParams) as any;
  const totals = shape(totalRow);

  if (!dims.length) return { level: lineLevel ? 'lines' : 'checks', rows: [], totals, truncated: false };

  const limit = Math.min(opts.limit ?? 200, 2000);
  const select = exprs.map((e, i) => `${e} AS k${i}`).join(', ');
  const groupCols = exprs.map((_, i) => `k${i}`).join(', ');
  const allTime = dims.every((d) => TIME_DIMS.has(d.name));
  const orderMap: Record<string, string> = {
    revenue: 'revenue_c DESC', checks: 'checks DESC', profit: 'profit_c DESC', qty: 'qty DESC', key: groupCols,
  };
  let order = orderMap[opts.orderBy ?? ''] ?? (allTime ? groupCols : 'revenue_c DESC');
  if (!lineLevel && order.startsWith('qty')) order = 'revenue_c DESC';
  const raw = ctx.ro.prepare(`SELECT ${select}, ${metrics} ${body} GROUP BY ${groupCols} ORDER BY ${order} LIMIT ?`)
    .all(...allParams, limit + 1) as any[];

  const perDay = dims.some((d) => d.name === 'hour' || d.name === 'weekday') && !dims.some((d) => d.name === 'day');
  const rows = raw.slice(0, limit).map((r) => {
    const out: Record<string, unknown> = {};
    dims.forEach((d, i) => {
      out[d.name] = r[`k${i}`];
      if (d.name === 'weekday') out.weekday_name = WEEKDAY_NAMES[r[`k${i}`]] ?? '';
    });
    const m = shape(r);
    Object.assign(out, m);
    out.revenue_share_pct = pct(r.revenue_c ?? 0, totalRow.revenue_c ?? 0);
    if (perDay && r.days) {
      out.revenue_per_day = round(toMajor(r.revenue_c) / r.days);
      out.checks_per_day = round(r.checks / r.days, 1);
    }
    return out;
  });
  return { level: lineLevel ? 'lines' : 'checks', rows, totals, truncated: raw.length > limit };
}

const GROUP_BY_HELP = 'Dimensions: day, week (Monday start), month, hour, weekday, waiter, spot, pay_type, service_mode, client, '
  + 'product, category, modifier, or tag:<dimension> (custom classification from tag rules, e.g. tag:format). Up to 3.';

// ------------------------------------------------------------------------------------ sales

export const sales = tool({
  name: 'sales',
  title: 'Sales report',
  kind: 'read',
  description:
    'Revenue, number of checks and average check for a period, optionally broken down by one to three dimensions. '
    + 'Revenue = money actually paid (cash + card) on closed checks, after discounts; date/hour = check closing time in the '
    + 'account timezone. Product-level dimensions/filters (product, category, modifier, tag:*) switch to check lines: '
    + 'then `checks` counts checks containing the item and qty/cost/profit/margin are returned, plus weight_kg for goods '
    + 'sold with a weight modifier ("25г"). '
    + 'For "are mornings filling up" use group_by ["weekday","hour"] or filters hour_from/hour_to with group_by ["week"]. '
    + GROUP_BY_HELP,
  input: {
    ...periodInput,
    group_by: z.array(z.string()).max(3).optional().describe(GROUP_BY_HELP),
    ...salesFilters,
    order_by: z.enum(['revenue', 'checks', 'profit', 'qty', 'key']).optional()
      .describe('Default: chronological for time dimensions, otherwise revenue descending.'),
    limit: z.number().int().min(1).max(2000).optional().describe('Max rows (default 200).'),
  },
  handler: (args, ctx) => {
    const { period, date_from, date_to, group_by, order_by, limit, ...filters } = args;
    const range = resolvePeriod({ period, date_from, date_to }, ctx.sync.timezone);
    const res = querySales(ctx, range, group_by ?? [], filters, { limit, orderBy: order_by });
    return { period: range, group_by: group_by ?? [], based_on: res.level, totals: res.totals, rows: res.rows, truncated: res.truncated };
  },
});

// --------------------------------------------------------------------------- compare_periods

function presetRanges(preset: string, complete: boolean, tz: string): { a: Range; b: Range } {
  const now = today(tz);
  const yesterday = addDays(now, -1);
  const shiftYear = (d: string, by: number) => `${Number(d.slice(0, 4)) + by}${d.slice(4)}`;
  switch (preset) {
    case 'day_over_day':
      return complete
        ? { a: { from: yesterday, to: yesterday }, b: { from: addDays(yesterday, -7), to: addDays(yesterday, -7) } }
        : { a: { from: now, to: now }, b: { from: addDays(now, -7), to: addDays(now, -7) } };
    case 'week_over_week': {
      const thisMon = weekStart(now);
      if (complete) {
        const a = addDays(thisMon, -7);
        return { a: { from: a, to: addDays(a, 6) }, b: { from: addDays(a, -7), to: addDays(a, -1) } };
      }
      const span = diffDays(thisMon, now);
      return { a: { from: thisMon, to: now }, b: { from: addDays(thisMon, -7), to: addDays(thisMon, -7 + span) } };
    }
    case 'month_over_month': {
      const thisStart = `${now.slice(0, 7)}-01`;
      const prevEnd = addDays(thisStart, -1);
      const prevStart = `${prevEnd.slice(0, 7)}-01`;
      if (complete) {
        const prev2End = addDays(prevStart, -1);
        return { a: { from: prevStart, to: prevEnd }, b: { from: `${prev2End.slice(0, 7)}-01`, to: prev2End } };
      }
      const span = diffDays(thisStart, now);
      const bTo = addDays(prevStart, span);
      return { a: { from: thisStart, to: now }, b: { from: prevStart, to: bTo > prevEnd ? prevEnd : bTo } };
    }
    case 'year_over_year': {
      // Same 28 days one year earlier, aligned to weekdays (364 days = 52 weeks).
      const a = { from: addDays(yesterday, -27), to: yesterday };
      return { a, b: { from: addDays(a.from, -364), to: addDays(a.to, -364) } };
    }
    case 'year_to_date':
      return { a: { from: `${now.slice(0, 4)}-01-01`, to: now }, b: { from: shiftYear(`${now.slice(0, 4)}-01-01`, -1), to: shiftYear(now, -1) } };
    default:
      throw new ToolError(`Unknown preset ${preset}`);
  }
}

function delta(a: number, b: number) {
  return { a, b, change: round(a - b), change_pct: b ? round(((a - b) / Math.abs(b)) * 100, 1) : null };
}

export const comparePeriods = tool({
  name: 'compare_periods',
  title: 'Compare two periods',
  kind: 'read',
  description:
    'Compare period A with period B: week over week, month over month, same weekday last week, year over year, or any two '
    + 'custom ranges. Returns totals with absolute and % change and, with group_by, a per-key comparison (e.g. which '
    + 'products or hours grew/fell). Accepts the same filters as `sales`. By default presets compare the last COMPLETE '
    + 'period with the one before it; set complete=false to compare the running period to date with the same span earlier.',
  input: {
    preset: z.enum(['week_over_week', 'month_over_month', 'day_over_day', 'year_over_year', 'year_to_date']).optional()
      .describe('Ignored if a_from/a_to/b_from/b_to are given. Default: week_over_week.'),
    complete: z.boolean().optional().describe('true (default): last complete periods. false: current period to date.'),
    a_from: z.string().optional(), a_to: z.string().optional(),
    b_from: z.string().optional(), b_to: z.string().optional(),
    group_by: z.string().optional().describe('One dimension to break the comparison down by (same values as in `sales`).'),
    ...salesFilters,
    limit: z.number().int().min(1).max(500).optional().describe('Max keys in breakdown (default 50, by biggest absolute change).'),
  },
  handler: (args, ctx) => {
    const { preset, complete, a_from, a_to, b_from, b_to, group_by, limit, ...filters } = args;
    let a: Range; let b: Range;
    if (a_from || b_from) {
      if (!a_from || !a_to || !b_from || !b_to) throw new ToolError('Custom comparison needs all of a_from, a_to, b_from, b_to');
      a = resolvePeriod({ date_from: a_from, date_to: a_to }, ctx.sync.timezone);
      b = resolvePeriod({ date_from: b_from, date_to: b_to }, ctx.sync.timezone);
    } else {
      ({ a, b } = presetRanges(preset ?? 'week_over_week', complete ?? true, ctx.sync.timezone));
    }
    const ta = querySales(ctx, a, [], filters).totals as any;
    const tb = querySales(ctx, b, [], filters).totals as any;
    const totals: Record<string, unknown> = {
      revenue: delta(ta.revenue, tb.revenue),
      checks: delta(ta.checks, tb.checks),
      profit: delta(ta.profit, tb.profit),
    };
    if ('avg_check' in ta) totals.avg_check = delta(ta.avg_check, tb.avg_check);
    if ('qty' in ta) totals.qty = delta(ta.qty, tb.qty);
    const daysA = diffDays(a.from, a.to) + 1; const daysB = diffDays(b.from, b.to) + 1;

    let breakdown: unknown[] | undefined;
    if (group_by) {
      const ra = querySales(ctx, a, [group_by], filters, { limit: 2000 }).rows;
      const rb = querySales(ctx, b, [group_by], filters, { limit: 2000 }).rows;
      const key = (r: any) => String(Object.values(r)[0]);
      const map = new Map<string, { a?: any; b?: any }>();
      for (const r of ra) map.set(key(r), { a: r });
      for (const r of rb) map.set(key(r), { ...(map.get(key(r)) ?? {}), b: r });
      const timeDim = TIME_DIMS.has(group_by);
      const rows = [...map.entries()].map(([k, v]) => ({
        [group_by]: k,
        revenue: delta(v.a?.revenue ?? 0, v.b?.revenue ?? 0),
        checks: delta(v.a?.checks ?? 0, v.b?.checks ?? 0),
        ...(v.a?.qty !== undefined || v.b?.qty !== undefined ? { qty: delta(v.a?.qty ?? 0, v.b?.qty ?? 0) } : {}),
      }));
      rows.sort((x: any, y: any) => timeDim
        ? String(x[group_by]).localeCompare(String(y[group_by]), undefined, { numeric: true })
        : Math.abs(y.revenue.change) - Math.abs(x.revenue.change));
      breakdown = rows.slice(0, limit ?? 50);
    }
    return {
      a: { ...a, days: daysA }, b: { ...b, days: daysB },
      note: daysA !== daysB ? 'Periods have different lengths; compare per-day averages rather than totals.' : undefined,
      totals,
      per_day: { revenue: delta(round(ta.revenue / daysA), round(tb.revenue / daysB)), checks: delta(round(ta.checks / daysA, 1), round(tb.checks / daysB, 1)) },
      breakdown,
    };
  },
});
