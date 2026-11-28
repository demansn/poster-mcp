import { z } from 'zod';
import { compileRx } from '../db.js';
import { addDays, diffDays, localParts, localToMs, pct, round, toMajor, today } from '../util.js';
import { type Ctx, ToolError, periodInput, resolvePeriod, tool } from './core.js';
import { querySales, salesFilters } from './sales.js';

const rxArg = (name: string, v?: string) => {
  if (v !== undefined && !compileRx(v)) throw new ToolError(`${name}: invalid regular expression "${v}"`);
  return v;
};

// --------------------------------------------------------------------------- product_margin

export const productMargin = tool({
  name: 'product_margin',
  title: 'Product margin',
  kind: 'read',
  description:
    'Menu price against food cost from tech cards / stock for every menu item: margin, margin %, food-cost %, markup %. '
    + 'Also shows what actually happened in the period: quantity sold, average realised price (after discounts), '
    + 'realised cost and profit. Items with cost 0 have no tech card or no supplies yet (cost_missing=true). '
    + 'For items sold by weight price and cost are per unit of weight.',
  input: {
    ...periodInput,
    product: z.string().optional().describe('Case-insensitive regex on product name.'),
    category: z.string().optional().describe('Case-insensitive regex on category name.'),
    only_sold: z.boolean().optional().describe('Only items sold in the period.'),
    include_hidden: z.boolean().optional().describe('Include items hidden/removed from the menu (default false).'),
    sort_by: z.enum(['margin_pct', 'food_cost_pct', 'margin', 'profit', 'revenue', 'qty', 'name']).optional()
      .describe('Default: profit (realised in the period), descending.'),
    ascending: z.boolean().optional(),
    limit: z.number().int().min(1).max(1000).optional().describe('Default 100.'),
  },
  handler: (args, ctx) => {
    const range = resolvePeriod(args, ctx.sync.timezone);
    const where: string[] = []; const params: unknown[] = [range.from, range.to];
    if (!args.include_hidden) where.push('p.removed = 0 AND COALESCE(p.hidden, 0) = 0');
    if (rxArg('product', args.product)) { where.push('rx(?, p.name)'); params.push(args.product); }
    if (rxArg('category', args.category)) { where.push('rx(?, COALESCE(c.name, p.category_name))'); params.push(args.category); }
    if (args.only_sold) where.push('a.qty > 0');
    const rows = ctx.ro.prepare(`
      SELECT p.product_id, p.name, COALESCE(c.name, p.category_name) AS category, p.type, p.weight_flag,
             p.price_cents, p.cost_cents,
             (SELECT COUNT(*) FROM product_modifications m WHERE m.product_id = p.product_id) AS variants,
             a.qty, a.revenue_c, a.cost_c, a.profit_c, a.checks
      FROM products p
      LEFT JOIN categories c ON c.category_id = p.category_id
      LEFT JOIN (
        SELECT l.product_id, SUM(l.qty) AS qty, SUM(l.payed_sum_cents) AS revenue_c, SUM(l.cost_cents) AS cost_c,
               SUM(l.profit_cents) AS profit_c, COUNT(DISTINCT l.transaction_id) AS checks
        FROM transaction_products l JOIN transactions t ON t.transaction_id = l.transaction_id
        WHERE t.status = 2 AND t.close_date BETWEEN ? AND ? GROUP BY l.product_id
      ) a ON a.product_id = p.product_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`).all(...params) as any[];

    const TYPE: Record<number, string> = { 1: 'semi-finished', 2: 'dish', 3: 'product' };
    const items = rows.map((r) => {
      const price = r.price_cents ?? 0; const cost = r.cost_cents ?? 0;
      const sold = r.qty ?? 0;
      return {
        product_id: r.product_id, product: r.name, category: r.category, type: TYPE[r.type] ?? String(r.type),
        sold_by_weight: r.weight_flag === 1 || undefined,
        variants: r.variants || undefined,
        price: toMajor(price), cost: toMajor(cost),
        margin: toMajor(price - cost),
        margin_pct: pct(price - cost, price),
        food_cost_pct: pct(cost, price),
        markup_pct: pct(price - cost, cost),
        cost_missing: cost === 0 || undefined,
        period: sold ? {
          qty: round(sold, 3), checks: r.checks, revenue: toMajor(r.revenue_c),
          avg_price: round(toMajor(r.revenue_c) / sold), avg_cost: round(toMajor(r.cost_c) / sold),
          profit: toMajor(r.profit_c), margin_pct: pct(r.profit_c, r.revenue_c),
        } : null,
      };
    });
    const key = args.sort_by ?? 'profit';
    const val = (i: (typeof items)[number]): number | string => {
      switch (key) {
        case 'name': return i.product ?? '';
        case 'profit': return i.period?.profit ?? -Infinity;
        case 'revenue': return i.period?.revenue ?? -Infinity;
        case 'qty': return i.period?.qty ?? -Infinity;
        default: return (i as any)[key] ?? -Infinity;
      }
    };
    const dir = args.ascending ?? key === 'name' ? 1 : -1;
    items.sort((x, y) => {
      const a = val(x); const b = val(y);
      return (typeof a === 'string' ? a.localeCompare(String(b)) : (a as number) - (b as number)) * dir;
    });
    const limit = args.limit ?? 100;
    const sold = items.filter((i) => i.period);
    const rev = sold.reduce((s, i) => s + i.period!.revenue, 0); const prof = sold.reduce((s, i) => s + i.period!.profit, 0);
    return {
      period: range,
      summary: {
        items: items.length, items_sold: sold.length, items_without_cost: items.filter((i) => i.cost_missing).length,
        revenue: round(rev), profit: round(prof), margin_pct: pct(prof, rev),
      },
      items: items.slice(0, limit), truncated: items.length > limit,
    };
  },
});

// ------------------------------------------------------------------------------------ stock

export const stock = tool({
  name: 'stock',
  title: 'Stock and burn rate',
  kind: 'read',
  description:
    'Current stock per item (summed over storages unless storage_id is given): quantity, unit, value, low-stock threshold, '
    + 'plus burn rate from actual write-offs over the last `usage_days` days (avg per day, days of stock left, estimated '
    + 'run-out date) and the last supply date. status: out | low (at/below the Poster threshold) | runs_out_soon '
    + '(fewer than reorder_days left) | ok | idle (no usage). Use `search` (regex) to focus, e.g. on loose-leaf teas, '
    + 'and unit="kg" for items kept by weight.',
  input: {
    storage_id: z.number().int().optional(),
    search: z.string().optional().describe('Case-insensitive regex on item name.'),
    unit: z.enum(['kg', 'l', 'p']).optional().describe('kg, l or p (pieces).'),
    usage_days: z.number().int().min(1).max(365).optional().describe('Window for the burn rate (default 30).'),
    reorder_days: z.number().int().min(1).max(365).optional().describe('Flag items with fewer days of stock left (default 7).'),
    only_attention: z.boolean().optional().describe('Only items that are out, low or running out soon.'),
    include_idle: z.boolean().optional().describe('Include zero-stock items with no usage (default false).'),
    sort_by: z.enum(['days_left', 'value', 'usage', 'name']).optional().describe('Default: days_left ascending.'),
    limit: z.number().int().min(1).max(2000).optional().describe('Default 200.'),
  },
  handler: (args, ctx) => {
    const tz = ctx.sync.timezone;
    const now = today(tz);
    const usageDays = args.usage_days ?? 30;
    const reorder = args.reorder_days ?? 7;
    const from = addDays(now, -usageDays);
    const where: string[] = ['COALESCE(st.hidden, 0) = 0']; const params: unknown[] = [];
    if (args.storage_id !== undefined) { where.push('st.storage_id = ?'); params.push(args.storage_id); }
    if (rxArg('search', args.search)) { where.push('rx(?, st.name)'); params.push(args.search); }
    if (args.unit) { where.push('st.unit = ?'); params.push(args.unit); }
    const storageFilter = args.storage_id !== undefined ? 'AND w.storage_id = ?' : '';
    const usageParams: unknown[] = [from, addDays(now, -1)];
    if (args.storage_id !== undefined) usageParams.push(args.storage_id);

    const rows = ctx.ro.prepare(`
      WITH s AS (
        SELECT st.ingredient_id, MAX(st.name) AS name, MAX(st.unit) AS unit, MAX(st.item_type) AS item_type,
               SUM(st.qty) AS qty, SUM(st.sum_cents) AS sum_c, MAX(st.prime_cost_cents) AS cost_c, MAX(st.limit_value) AS limit_value
        FROM stock st WHERE ${where.join(' AND ')} GROUP BY st.ingredient_id
      ), u AS (
        SELECT w.ingredient_id, SUM(w.qty) AS used, COUNT(DISTINCT w.date) AS active_days, MAX(w.date) AS last_used
        FROM writeoffs w WHERE w.date BETWEEN ? AND ? AND w.type IN (1, 2) ${storageFilter} GROUP BY w.ingredient_id
      ), sup AS (
        SELECT si.ingredient_id, MAX(su.date) AS last_supply FROM supply_items si
        JOIN supplies su ON su.supply_id = si.supply_id AND su.deleted = 0 GROUP BY si.ingredient_id
      )
      SELECT s.*, u.used, u.active_days, u.last_used, sup.last_supply
      FROM s LEFT JOIN u ON u.ingredient_id = s.ingredient_id LEFT JOIN sup ON sup.ingredient_id = s.ingredient_id`)
      .all(...params, ...usageParams) as any[];

    const hasUsageData = (ctx.ro.prepare('SELECT COUNT(*) AS n FROM writeoffs').get() as { n: number }).n > 0;
    let items = rows.map((r) => {
      const used = r.used ?? 0;
      const perDay = used / usageDays;
      const daysLeft = perDay > 0 ? r.qty / perDay : null;
      const status = r.qty <= 0 ? (used > 0 ? 'out' : 'idle')
        : r.limit_value > 0 && r.qty <= r.limit_value ? 'low'
          : daysLeft !== null && daysLeft < reorder ? 'runs_out_soon'
            : used > 0 ? 'ok' : 'idle';
      return {
        ingredient_id: r.ingredient_id, name: r.name, unit: r.unit, kind: r.item_type === 1 ? 'ingredient' : 'product',
        qty: round(r.qty, 3), value: toMajor(r.sum_c), unit_cost: toMajor(r.cost_c),
        low_threshold: r.limit_value || undefined,
        used_in_window: round(used, 3), avg_per_day: round(perDay, 4), days_with_usage: r.active_days ?? 0,
        days_left: daysLeft === null ? null : round(Math.max(daysLeft, 0), 1),
        runs_out_on: daysLeft === null || r.qty <= 0 ? null : addDays(now, Math.floor(daysLeft)),
        last_used: r.last_used ?? null, last_supply: r.last_supply?.slice(0, 10) ?? null,
        status,
      };
    });
    if (!args.include_idle) items = items.filter((i) => !(i.status === 'idle' && i.qty <= 0));
    if (args.only_attention) items = items.filter((i) => ['out', 'low', 'runs_out_soon'].includes(i.status));
    const sort = args.sort_by ?? 'days_left';
    items.sort((a, b) => sort === 'name' ? String(a.name).localeCompare(String(b.name))
      : sort === 'value' ? b.value - a.value
        : sort === 'usage' ? b.used_in_window - a.used_in_window
          : (a.days_left ?? Infinity) - (b.days_left ?? Infinity));
    const limit = args.limit ?? 200;
    const count = (s: string) => items.filter((i) => i.status === s).length;
    return {
      as_of: ctx.sync.syncedAt(), usage_window: { from, to: addDays(now, -1), days: usageDays },
      note: hasUsageData ? undefined : 'No write-off data synced (SYNC_WRITEOFFS=false or first sync pending): burn rate unavailable.',
      summary: {
        items: items.length, stock_value: round(items.reduce((s, i) => s + i.value, 0)),
        out: count('out'), low: count('low'), runs_out_soon: count('runs_out_soon'),
      },
      items: items.slice(0, limit), truncated: items.length > limit,
    };
  },
});

// ------------------------------------------------------------------------------ event_report

interface EventRow {
  event_id: number; name: string; host: string | null; starts_at: string; ends_at: string; spot_id: number | null;
  guests: number | null; ticket_revenue_cents: number | null; host_fee_cents: number | null; notes: string | null;
}

export const eventReport = tool({
  name: 'event_report',
  title: 'Event report',
  kind: 'read',
  description:
    'Effect of an event (tasting, ceremony, workshop) on sales, to decide what share to pay the host. For each event from '
    + 'the local `events` table (or an ad-hoc window): revenue/checks/top items during the event, a baseline (same weekday '
    + 'and hours in the previous weeks without events) and the uplift over it; then follow-up sales in the days after — by '
    + 'default goods sold by weight (weight modifier such as "25г", or flagged as weighed), or anything matching the '
    + 'followup_* filters — compared with the same '
    + 'number of days before the event and with what event attendees (checks with a client during the event) bought '
    + 'afterwards. Ends with host-fee scenarios for several percentages. Manage events with event_save / event_list.',
  input: {
    event_id: z.number().int().optional().describe('Report on one stored event. Omit to report on stored events in the period.'),
    ...periodInput,
    starts_at: z.string().optional().describe('Ad-hoc window start "YYYY-MM-DD HH:MM" (account time) instead of a stored event.'),
    ends_at: z.string().optional().describe('Ad-hoc window end "YYYY-MM-DD HH:MM".'),
    grace_minutes: z.number().int().min(0).max(600).optional()
      .describe('Checks closed up to this many minutes after the end still count as event sales (default 60).'),
    followup_days: z.number().int().min(1).max(60).optional().describe('Days after the event to track follow-up sales (default 7).'),
    baseline_weeks: z.number().int().min(1).max(12).optional().describe('Previous weeks used for the baseline (default 4).'),
    followup_product: salesFilters.product, followup_category: salesFilters.category, followup_modifier: salesFilters.modifier,
    followup_tags: salesFilters.tags,
    fee_percents: z.array(z.number().min(0).max(100)).max(10).optional().describe('Host share scenarios, default [10, 15, 20, 30].'),
  },
  handler: (args, ctx) => {
    const tz = ctx.sync.timezone;
    let events: EventRow[];
    if (args.starts_at || args.ends_at) {
      if (!args.starts_at || !args.ends_at) throw new ToolError('Give both starts_at and ends_at');
      events = [{ event_id: 0, name: '(ad-hoc window)', host: null, starts_at: args.starts_at, ends_at: args.ends_at,
        spot_id: null, guests: null, ticket_revenue_cents: 0, host_fee_cents: null, notes: null }];
    } else if (args.event_id !== undefined) {
      events = ctx.ro.prepare('SELECT * FROM events WHERE event_id = ?').all(args.event_id) as EventRow[];
      if (!events.length) throw new ToolError(`Event ${args.event_id} not found. See event_list.`);
    } else {
      const range = resolvePeriod(args, tz, 'last_90_days');
      events = ctx.ro.prepare('SELECT * FROM events WHERE substr(starts_at, 1, 10) BETWEEN ? AND ? ORDER BY starts_at DESC LIMIT 50')
        .all(range.from, range.to) as EventRow[];
      if (!events.length) {
        return { events: [], note: `No events stored between ${range.from} and ${range.to}. Add them with event_save, or pass starts_at/ends_at.` };
      }
    }

    const grace = (args.grace_minutes ?? 60) * 60_000;
    const followDays = args.followup_days ?? 7;
    const weeks = args.baseline_weeks ?? 4;
    const fees = args.fee_percents ?? [10, 15, 20, 30];
    const customFollow = !!(args.followup_product || args.followup_category || args.followup_modifier || args.followup_tags);
    const followFilters = customFollow
      ? { product: args.followup_product, category: args.followup_category, modifier: args.followup_modifier, tags: args.followup_tags }
      : { weight_only: true };
    const allEvents = ctx.ro.prepare('SELECT event_id, starts_at, ends_at FROM events').all() as Array<{ event_id: number; starts_at: string; ends_at: string }>;

    const windowStats = (fromMs: number, toMs: number, spot: number | null) => ctx.ro.prepare(`
      SELECT COUNT(*) AS checks, COALESCE(SUM(payed_sum_cents), 0) AS revenue_c, COALESCE(SUM(profit_cents), 0) AS profit_c,
             COALESCE(SUM(guests_count), 0) AS guests
      FROM transactions WHERE status = 2 AND date_close_ms BETWEEN ? AND ? AND (? IS NULL OR spot_id = ?)`)
      .get(fromMs, toMs, spot, spot) as { checks: number; revenue_c: number; profit_c: number; guests: number };

    const firstDate = (ctx.ro.prepare('SELECT MIN(close_date) AS d FROM transactions WHERE status = 2').get() as { d: string | null }).d;

    const reports = events.map((ev) => {
      const startMs = localToMs(ev.starts_at, tz);
      const endMs = localToMs(ev.ends_at, tz);
      if (endMs <= startMs) throw new ToolError(`Event "${ev.name}": ends_at must be after starts_at`);
      const during = windowStats(startMs, endMs + grace, ev.spot_id);

      // Baseline: the same wall-clock window 1..N weeks earlier, skipping weeks where another event overlapped.
      const baseline: Array<{ date: string; revenue: number; checks: number }> = [];
      const startDate = ev.starts_at.slice(0, 10); const endDate = ev.ends_at.slice(0, 10);
      for (let w = 1; w <= weeks + 4 && baseline.length < weeks; w++) {
        // Weeks before the mirrored history starts would read as zero revenue and inflate the uplift.
        if (!firstDate || addDays(startDate, -7 * w) < firstDate) break;
        const s = localToMs(`${addDays(startDate, -7 * w)} ${ev.starts_at.slice(11)}`, tz);
        const e = localToMs(`${addDays(endDate, -7 * w)} ${ev.ends_at.slice(11)}`, tz);
        const clash = allEvents.some((o) => o.event_id !== ev.event_id
          && localToMs(o.starts_at, tz) < e + grace && localToMs(o.ends_at, tz) + grace > s);
        if (clash) continue;
        const st = windowStats(s, e + grace, ev.spot_id);
        baseline.push({ date: addDays(startDate, -7 * w), revenue: toMajor(st.revenue_c), checks: st.checks });
      }
      const baseRevenue = baseline.length ? baseline.reduce((s, b) => s + b.revenue, 0) / baseline.length : 0;
      const baseChecks = baseline.length ? baseline.reduce((s, b) => s + b.checks, 0) / baseline.length : 0;
      const revenue = toMajor(during.revenue_c);
      const uplift = round(revenue - baseRevenue);

      const top = ctx.ro.prepare(`
        SELECT l.product_name AS product, SUM(l.qty) AS qty, SUM(l.payed_sum_cents) AS revenue_c
        FROM transaction_products l JOIN transactions t ON t.transaction_id = l.transaction_id
        WHERE t.status = 2 AND t.date_close_ms BETWEEN ? AND ? AND (? IS NULL OR t.spot_id = ?)
        GROUP BY l.product_id, l.product_name ORDER BY revenue_c DESC LIMIT 10`)
        .all(startMs, endMs + grace, ev.spot_id, ev.spot_id) as any[];

      // Follow-up: N full days after the event day vs N days before it.
      const afterRange = { from: addDays(endDate, 1), to: addDays(endDate, followDays) };
      const beforeRange = { from: addDays(startDate, -followDays), to: addDays(startDate, -1) };
      const spotF = ev.spot_id !== null ? { spot_id: ev.spot_id } : {};
      const after = querySales(ctx, afterRange, [], { ...followFilters, ...spotF }).totals as any;
      const before = querySales(ctx, beforeRange, [], { ...followFilters, ...spotF }).totals as any;
      const sameDay = querySales(ctx, { from: startDate, to: endDate }, [], { ...followFilters, ...spotF }).totals as any;
      const elapsed = Math.min(followDays, Math.max(0, diffDays(endDate, today(tz))));

      const attendees = ctx.ro.prepare(`SELECT DISTINCT client_id FROM transactions WHERE status = 2 AND client_id > 0
        AND date_close_ms BETWEEN ? AND ? AND (? IS NULL OR spot_id = ?)`).all(startMs, endMs + grace, ev.spot_id, ev.spot_id) as Array<{ client_id: number }>;
      let attendeeFollow = { clients_identified: attendees.length, returned: 0, revenue: 0, followup_item_revenue: 0 };
      if (attendees.length) {
        const ids = attendees.map((a) => a.client_id);
        const ph = ids.map(() => '?').join(',');
        const r = ctx.ro.prepare(`SELECT COUNT(DISTINCT client_id) AS returned, COALESCE(SUM(payed_sum_cents), 0) AS revenue_c
          FROM transactions WHERE status = 2 AND close_date BETWEEN ? AND ? AND client_id IN (${ph})`)
          .get(afterRange.from, afterRange.to, ...ids) as { returned: number; revenue_c: number };
        let itemRev = 0;
        for (const id of ids) itemRev += (querySales(ctx, afterRange, [], { ...followFilters, client_id: id }).totals as any).revenue;
        attendeeFollow = { clients_identified: ids.length, returned: r.returned, revenue: toMajor(r.revenue_c), followup_item_revenue: round(itemRev) };
      }

      const tickets = toMajor(ev.ticket_revenue_cents);
      const followDelta = round(after.revenue - before.revenue);
      const bases = {
        event_revenue_incl_tickets: round(revenue + tickets),
        uplift_over_baseline_incl_tickets: round(Math.max(uplift, 0) + tickets),
        uplift_plus_followup_growth: round(Math.max(uplift, 0) + tickets + Math.max(followDelta, 0)),
      };
      return {
        event: {
          event_id: ev.event_id || undefined, name: ev.name, host: ev.host, starts_at: ev.starts_at, ends_at: ev.ends_at,
          weekday: ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][localParts(startMs, tz).weekday],
          guests_declared: ev.guests ?? undefined, ticket_revenue: tickets || undefined,
          host_fee_paid: ev.host_fee_cents != null ? toMajor(ev.host_fee_cents) : undefined, notes: ev.notes ?? undefined,
        },
        during_event: {
          window: `${ev.starts_at} – ${ev.ends_at} (+${grace / 60_000} min grace)`,
          revenue, checks: during.checks, avg_check: during.checks ? round(revenue / during.checks) : 0,
          guests_in_checks: during.guests, profit: toMajor(during.profit_c),
          top_items: top.map((t) => ({ product: t.product, qty: round(t.qty, 3), revenue: toMajor(t.revenue_c) })),
        },
        baseline: {
          method: `same weekday and hours, previous ${baseline.length} week(s) without events`,
          avg_revenue: round(baseRevenue), avg_checks: round(baseChecks, 1), weeks: baseline,
          warning: baseline.length ? undefined : 'No comparable earlier weeks in the synced history: uplift equals event revenue.',
        },
        uplift: { revenue: uplift, revenue_pct: baseRevenue ? round((uplift / baseRevenue) * 100, 1) : null, checks: round(during.checks - baseChecks, 1) },
        followup_sales: {
          what: customFollow ? 'items matching followup_* filters' : 'goods sold by weight (weight modifier or weighed item)',
          on_event_day: { revenue: sameDay.revenue, qty: sameDay.qty, weight_kg: sameDay.weight_kg, checks: sameDay.checks },
          after: { ...afterRange, days_elapsed: elapsed, revenue: after.revenue, qty: after.qty, weight_kg: after.weight_kg, checks: after.checks },
          before: { ...beforeRange, revenue: before.revenue, qty: before.qty, weight_kg: before.weight_kg, checks: before.checks },
          change: { revenue: followDelta, revenue_pct: before.revenue ? round((followDelta / before.revenue) * 100, 1) : null },
          incomplete: elapsed < followDays ? `Only ${elapsed} of ${followDays} follow-up days have passed.` : undefined,
          by_event_attendees: attendeeFollow,
        },
        host_fee_scenarios: {
          bases,
          table: fees.map((p) => ({
            percent: p,
            of_event_revenue: round(bases.event_revenue_incl_tickets * p / 100),
            of_uplift: round(bases.uplift_over_baseline_incl_tickets * p / 100),
            of_uplift_plus_followup: round(bases.uplift_plus_followup_growth * p / 100),
          })),
          note: 'event revenue is gross (before food cost); `profit` above shows what is left after it.',
        },
      };
    });
    return { events: reports };
  },
});

// ------------------------------------------------------------------------------ abc_analysis

export const abcAnalysis = tool({
  name: 'abc_analysis',
  title: 'ABC analysis',
  kind: 'read',
  description:
    'ABC classification of products or categories by revenue or profit in a period: A = top 80% cumulative, B = next 15%, '
    + 'C = last 5%. Shows what carries the business and what is dead weight on the menu.',
  input: {
    ...periodInput,
    level: z.enum(['product', 'category']).optional().describe('Default product.'),
    metric: z.enum(['revenue', 'profit']).optional().describe('Default revenue.'),
    ...salesFilters,
    limit: z.number().int().min(1).max(2000).optional().describe('Default 300.'),
  },
  handler: (args, ctx) => {
    const { period, date_from, date_to, level, metric, limit, ...filters } = args;
    const range = resolvePeriod({ period, date_from, date_to }, ctx.sync.timezone);
    const m = metric ?? 'revenue';
    const res = querySales(ctx, range, [level ?? 'product'], filters, { limit: 2000, orderBy: m });
    const total = res.rows.reduce((s, r: any) => s + Math.max(r[m] ?? 0, 0), 0);
    let cum = 0;
    const rows = res.rows.map((r: any) => {
      cum += Math.max(r[m] ?? 0, 0);
      const share = total ? (cum / total) * 100 : 100;
      const before = total ? ((cum - Math.max(r[m] ?? 0, 0)) / total) * 100 : 100;
      return { ...r, cumulative_pct: round(share, 1), class: before < 80 ? 'A' : before < 95 ? 'B' : 'C' };
    });
    const cls = (c: string) => rows.filter((r) => r.class === c);
    const sum = (c: string) => round(cls(c).reduce((s, r: any) => s + (r[m] ?? 0), 0));
    return {
      period: range, metric: m,
      summary: { A: { items: cls('A').length, [m]: sum('A') }, B: { items: cls('B').length, [m]: sum('B') }, C: { items: cls('C').length, [m]: sum('C') } },
      rows: rows.slice(0, limit ?? 300), truncated: rows.length > (limit ?? 300),
    };
  },
});

// --------------------------------------------------------------------------------- customers

export const customers = tool({
  name: 'customers',
  title: 'Customer analytics',
  kind: 'read',
  description:
    'Loyalty and repeat-visit analytics from checks linked to a client: share of identified checks, new vs returning '
    + 'clients in the period, visit-frequency distribution, top clients by spend, and clients who used to come but have '
    + 'not visited for `lapsed_days`. Only checks with a client attached in Poster are attributable.',
  input: {
    ...periodInput,
    top: z.number().int().min(1).max(200).optional().describe('How many top clients to list (default 20).'),
    lapsed_days: z.number().int().min(7).max(730).optional().describe('No visit for this many days = lapsed (default 60).'),
    min_visits_for_lapsed: z.number().int().min(1).optional().describe('Only clients with at least this many visits ever (default 3).'),
  },
  handler: (args, ctx) => {
    const tz = ctx.sync.timezone;
    const range = resolvePeriod(args, tz);
    const q = <T>(sql: string, ...p: unknown[]) => ctx.ro.prepare(sql).get(...p) as T;
    const all = q<{ checks: number; revenue_c: number; ident: number; ident_rev: number }>(`
      SELECT COUNT(*) AS checks, COALESCE(SUM(payed_sum_cents), 0) AS revenue_c,
             SUM(CASE WHEN client_id > 0 THEN 1 ELSE 0 END) AS ident,
             COALESCE(SUM(CASE WHEN client_id > 0 THEN payed_sum_cents ELSE 0 END), 0) AS ident_rev
      FROM transactions WHERE status = 2 AND close_date BETWEEN ? AND ?`, range.from, range.to);
    const per = ctx.ro.prepare(`
      SELECT t.client_id, COUNT(*) AS visits, SUM(t.payed_sum_cents) AS revenue_c, MAX(t.close_date) AS last_visit,
             (SELECT MIN(close_date) FROM transactions f WHERE f.client_id = t.client_id AND f.status = 2) AS first_visit
      FROM transactions t WHERE t.status = 2 AND t.client_id > 0 AND t.close_date BETWEEN ? AND ?
      GROUP BY t.client_id`).all(range.from, range.to) as any[];
    const name = ctx.ro.prepare("SELECT TRIM(COALESCE(firstname, '') || ' ' || COALESCE(lastname, '')) AS n, group_name FROM clients WHERE client_id = ?");
    const fresh = per.filter((c) => c.first_visit >= range.from);
    const buckets: Record<string, number> = { '1': 0, '2': 0, '3-5': 0, '6-10': 0, '11+': 0 };
    for (const c of per) buckets[c.visits === 1 ? '1' : c.visits === 2 ? '2' : c.visits <= 5 ? '3-5' : c.visits <= 10 ? '6-10' : '11+']++;
    const label = (id: number) => {
      const r = name.get(id) as { n: string; group_name: string | null } | undefined;
      return { client_id: id, name: r?.n || null, group: r?.group_name ?? null };
    };
    const lapsedDays = args.lapsed_days ?? 60;
    const cutoff = addDays(today(tz), -lapsedDays);
    const lapsed = ctx.ro.prepare(`
      SELECT client_id, COUNT(*) AS visits, SUM(payed_sum_cents) AS revenue_c, MAX(close_date) AS last_visit
      FROM transactions WHERE status = 2 AND client_id > 0 GROUP BY client_id
      HAVING visits >= ? AND last_visit < ? ORDER BY revenue_c DESC LIMIT 30`).all(args.min_visits_for_lapsed ?? 3, cutoff) as any[];
    return {
      period: range,
      identification: {
        checks: all.checks, checks_with_client: all.ident ?? 0, share_pct: pct(all.ident ?? 0, all.checks),
        revenue_with_client: toMajor(all.ident_rev), revenue_share_pct: pct(all.ident_rev, all.revenue_c),
      },
      clients: {
        active: per.length, new: fresh.length, returning: per.length - fresh.length,
        new_revenue: toMajor(fresh.reduce((s, c) => s + c.revenue_c, 0)),
        returning_revenue: toMajor(per.filter((c) => c.first_visit < range.from).reduce((s, c) => s + c.revenue_c, 0)),
        avg_visits: per.length ? round(per.reduce((s, c) => s + c.visits, 0) / per.length, 2) : 0,
      },
      visits_distribution: buckets,
      top_clients: per.sort((a, b) => b.revenue_c - a.revenue_c).slice(0, args.top ?? 20).map((c) => ({
        ...label(c.client_id), visits: c.visits, revenue: toMajor(c.revenue_c), avg_check: round(toMajor(c.revenue_c) / c.visits),
        first_visit: c.first_visit, last_visit: c.last_visit,
      })),
      lapsed_clients: lapsed.map((c) => ({ ...label(c.client_id), visits_total: c.visits, revenue_total: toMajor(c.revenue_c),
        last_visit: c.last_visit, days_since: diffDays(c.last_visit, today(tz)) })),
    };
  },
});

// ----------------------------------------------------------------------------- finance_report

export const financeReport = tool({
  name: 'finance_report',
  title: 'Finance report',
  kind: 'read',
  description:
    'Money movements from the Poster Finance section: income and expenses by category (and by month), net result, and '
    + 'current account balances. Transfers between accounts are excluded from income/expense totals. Use it for rent, '
    + 'salaries, purchases and other costs that are not visible in sales data.',
  input: {
    ...periodInput,
    by_month: z.boolean().optional().describe('Break categories down by month.'),
    category: z.string().optional().describe('Case-insensitive regex on finance category name.'),
  },
  handler: (args, ctx) => {
    const range = resolvePeriod(args, ctx.sync.timezone);
    const where = ['deleted = 0', 'type IN (0, 1)', 'substr(date, 1, 10) BETWEEN ? AND ?'];
    const params: unknown[] = [range.from, range.to];
    if (rxArg('category', args.category)) { where.push('rx(?, category_name)'); params.push(args.category); }
    const month = args.by_month ? 'substr(date, 1, 7)' : "''";
    const rows = ctx.ro.prepare(`
      SELECT ${month} AS month, COALESCE(category_name, '(no category)') AS category, type,
             SUM(amount_cents) AS amount_c, COUNT(*) AS n
      FROM finance_transactions WHERE ${where.join(' AND ')} GROUP BY 1, 2, 3 ORDER BY 1, ABS(SUM(amount_cents)) DESC`).all(...params) as any[];
    const income = rows.filter((r) => r.type === 1); const expense = rows.filter((r) => r.type === 0);
    const sum = (a: any[]) => toMajor(a.reduce((s, r) => s + Math.abs(r.amount_c), 0));
    const shape = (r: any) => ({ ...(args.by_month ? { month: r.month } : {}), category: r.category, amount: toMajor(Math.abs(r.amount_c)), operations: r.n });
    const accounts = ctx.ro.prepare('SELECT account_id, name, type, balance_cents, currency FROM finance_accounts').all() as any[];
    return {
      period: range,
      totals: { income: sum(income), expenses: sum(expense), net: round(sum(income) - sum(expense)) },
      income: income.map(shape), expenses: expense.map(shape),
      accounts: accounts.map((a) => ({ account_id: a.account_id, name: a.name,
        type: ({ 1: 'bank', 2: 'card', 3: 'cash' } as Record<number, string>)[a.type] ?? a.type, balance: toMajor(a.balance_cents), currency: a.currency })),
    };
  },
});

// ------------------------------------------------------------------------------------ checks

export const checks = tool({
  name: 'checks',
  title: 'Find checks',
  kind: 'read',
  description:
    'List individual checks with their lines: drill down from an aggregate to the actual receipts. Filter by period, '
    + 'time of day, amount, client, waiter, product, or fetch one check by id. status defaults to closed.',
  input: {
    transaction_id: z.number().int().optional(),
    ...periodInput,
    hour_from: salesFilters.hour_from, hour_to: salesFilters.hour_to, spot_id: salesFilters.spot_id,
    client_id: salesFilters.client_id, product: salesFilters.product,
    waiter: z.string().optional().describe('Case-insensitive regex on waiter name.'),
    min_sum: z.number().optional(), max_sum: z.number().optional(),
    status: z.enum(['closed', 'open', 'removed', 'all']).optional(),
    with_lines: z.boolean().optional().describe('Include check lines (default true).'),
    order_by: z.enum(['newest', 'oldest', 'largest']).optional(),
    limit: z.number().int().min(1).max(200).optional().describe('Default 20.'),
  },
  handler: (args, ctx) => {
    const where: string[] = []; const params: unknown[] = [];
    let range;
    if (args.transaction_id !== undefined) { where.push('t.transaction_id = ?'); params.push(args.transaction_id); } else {
      range = resolvePeriod(args, ctx.sync.timezone, 'last_7_days');
      const st = args.status ?? 'closed';
      if (st !== 'all') { where.push('t.status = ?'); params.push({ open: 1, closed: 2, removed: 3 }[st]); }
      where.push('COALESCE(t.close_date, t.open_date) BETWEEN ? AND ?'); params.push(range.from, range.to);
      if (args.hour_from !== undefined) { where.push('t.close_hour >= ?'); params.push(args.hour_from); }
      if (args.hour_to !== undefined) { where.push('t.close_hour <= ?'); params.push(args.hour_to); }
      if (args.spot_id !== undefined) { where.push('t.spot_id = ?'); params.push(args.spot_id); }
      if (args.client_id !== undefined) { where.push('t.client_id = ?'); params.push(args.client_id); }
      if (rxArg('waiter', args.waiter)) { where.push('rx(?, t.waiter_name)'); params.push(args.waiter); }
      if (args.min_sum !== undefined) { where.push('t.payed_sum_cents >= ?'); params.push(Math.round(args.min_sum * 100)); }
      if (args.max_sum !== undefined) { where.push('t.payed_sum_cents <= ?'); params.push(Math.round(args.max_sum * 100)); }
      if (rxArg('product', args.product)) {
        where.push('EXISTS (SELECT 1 FROM transaction_products l WHERE l.transaction_id = t.transaction_id AND rx(?, l.product_name))');
        params.push(args.product);
      }
    }
    const order = { newest: 't.date_close_ms DESC', oldest: 't.date_close_ms ASC', largest: 't.payed_sum_cents DESC' }[args.order_by ?? 'newest'];
    const limit = args.limit ?? 20;
    const rows = ctx.ro.prepare(`SELECT t.* FROM transactions t WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`).all(...params, limit + 1) as any[];
    const lines = ctx.ro.prepare(`SELECT product_name, modificator_name, qty, payed_sum_cents, product_sum_cents, cost_cents
      FROM transaction_products WHERE transaction_id = ? ORDER BY line_id`);
    const STATUS: Record<number, string> = { 1: 'open', 2: 'closed', 3: 'removed' };
    return {
      period: range,
      checks: rows.slice(0, limit).map((t) => ({
        transaction_id: t.transaction_id, status: STATUS[t.status] ?? t.status,
        opened: t.open_date ? `${t.open_date} ${String(t.open_hour).padStart(2, '0')}h` : null,
        closed: t.close_date ? `${t.close_date} ${t.close_time}` : null,
        table: t.table_name, waiter: t.waiter_name, client_id: t.client_id || undefined, guests: t.guests_count,
        bill: toMajor(t.sum_cents), paid: toMajor(t.payed_sum_cents), cash: toMajor(t.payed_cash_cents), card: toMajor(t.payed_card_cents),
        bonus_paid: toMajor(t.payed_bonus_cents) || undefined, discount_pct: t.discount || undefined, profit: toMajor(t.profit_cents),
        comment: t.comment || undefined,
        lines: args.with_lines === false ? undefined : (lines.all(t.transaction_id) as any[]).map((l) => ({
          product: l.product_name, modifier: l.modificator_name || undefined, qty: round(l.qty, 3),
          sum: toMajor(l.product_sum_cents), paid: toMajor(l.payed_sum_cents), cost: toMajor(l.cost_cents),
        })),
      })),
      truncated: rows.length > limit,
    };
  },
});

// ------------------------------------------------------------------------------ basket_pairs

export const basketPairs = tool({
  name: 'basket_pairs',
  title: 'Bought together',
  kind: 'read',
  description:
    'Products most often bought in the same check (market-basket pairs) with support and lift, for upsell and combo ideas. '
    + 'lift > 1 means the pair occurs more often than chance. Optionally anchor on one product (regex).',
  input: {
    ...periodInput,
    product: z.string().optional().describe('Only pairs that include a product matching this regex.'),
    min_checks: z.number().int().min(1).optional().describe('Minimum checks containing the pair (default 3).'),
    limit: z.number().int().min(1).max(200).optional().describe('Default 30.'),
  },
  handler: (args, ctx) => {
    const range = resolvePeriod(args, ctx.sync.timezone, 'last_90_days');
    rxArg('product', args.product);
    const anchor = args.product ? 'AND (rx(?, a.name) OR rx(?, b.name))' : '';
    const params: unknown[] = [range.from, range.to, args.min_checks ?? 3];
    if (args.product) params.splice(2, 0, args.product, args.product);
    const rows = ctx.ro.prepare(`
      WITH items AS (
        SELECT DISTINCT l.transaction_id AS tx, l.product_id AS pid, l.product_name AS name
        FROM transaction_products l JOIN transactions t ON t.transaction_id = l.transaction_id
        WHERE t.status = 2 AND t.close_date BETWEEN ? AND ?
      ), freq AS (SELECT pid, COUNT(*) AS n FROM items GROUP BY pid),
      total AS (SELECT COUNT(DISTINCT tx) AS n FROM items)
      SELECT a.name AS product_a, b.name AS product_b, COUNT(*) AS together, fa.n AS a_checks, fb.n AS b_checks, total.n AS total
      FROM items a JOIN items b ON a.tx = b.tx AND a.pid < b.pid
      JOIN freq fa ON fa.pid = a.pid JOIN freq fb ON fb.pid = b.pid, total
      WHERE 1 = 1 ${anchor}
      GROUP BY a.pid, b.pid HAVING together >= ? ORDER BY together DESC LIMIT 2000`).all(...params) as any[];
    const out = rows.map((r) => ({
      product_a: r.product_a, product_b: r.product_b, checks_together: r.together,
      support_pct: pct(r.together, r.total),
      a_then_b_pct: pct(r.together, r.a_checks), b_then_a_pct: pct(r.together, r.b_checks),
      lift: round((r.together * r.total) / (r.a_checks * r.b_checks), 2),
    }));
    return { period: range, pairs: out.slice(0, args.limit ?? 30) };
  },
});

// --------------------------------------------------------------------------- unsold_products

export const unsoldProducts = tool({
  name: 'unsold_products',
  title: 'Slow and unsold items',
  kind: 'read',
  description:
    'Visible menu items with no sales in the last N days (with their last sale date and remaining stock value where '
    + 'known): candidates to remove from the menu, promote, or stop restocking.',
  input: {
    days: z.number().int().min(1).max(730).optional().describe('Default 30.'),
    category: z.string().optional().describe('Case-insensitive regex on category name.'),
    limit: z.number().int().min(1).max(1000).optional().describe('Default 200.'),
  },
  handler: (args, ctx) => {
    const days = args.days ?? 30;
    const since = addDays(today(ctx.sync.timezone), -days);
    const params: unknown[] = [since];
    let cat = '';
    if (rxArg('category', args.category)) { cat = 'AND rx(?, COALESCE(c.name, p.category_name))'; params.push(args.category); }
    const rows = ctx.ro.prepare(`
      SELECT p.product_id, p.name, COALESCE(c.name, p.category_name) AS category, p.price_cents,
             (SELECT MAX(t.close_date) FROM transaction_products l JOIN transactions t ON t.transaction_id = l.transaction_id
               WHERE l.product_id = p.product_id AND t.status = 2) AS last_sold,
             (SELECT SUM(st.sum_cents) FROM stock st WHERE st.ingredient_id = p.ingredient_id AND p.ingredient_id > 0) AS stock_c,
             (SELECT SUM(st.qty) FROM stock st WHERE st.ingredient_id = p.ingredient_id AND p.ingredient_id > 0) AS stock_qty
      FROM products p LEFT JOIN categories c ON c.category_id = p.category_id
      WHERE p.removed = 0 AND COALESCE(p.hidden, 0) = 0 AND COALESCE(c.hidden, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM transaction_products l JOIN transactions t ON t.transaction_id = l.transaction_id
                        WHERE l.product_id = p.product_id AND t.status = 2 AND t.close_date >= ?) ${cat}
      ORDER BY last_sold IS NULL DESC, last_sold ASC LIMIT ?`).all(...params, args.limit ?? 200) as any[];
    return {
      no_sales_since: since,
      count: rows.length,
      frozen_stock_value: toMajor(rows.reduce((s, r) => s + (r.stock_c ?? 0), 0)),
      items: rows.map((r) => ({ product_id: r.product_id, product: r.name, category: r.category, price: toMajor(r.price_cents),
        last_sold: r.last_sold ?? 'never (in synced history)', stock_qty: r.stock_qty != null ? round(r.stock_qty, 3) : undefined,
        stock_value: r.stock_c != null ? toMajor(r.stock_c) : undefined })),
    };
  },
});
