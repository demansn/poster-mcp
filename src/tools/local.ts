import { z } from 'zod';
import { compileRx } from '../db.js';
import { TAG_FIELDS, applyTags, listDimensions } from '../tags.js';
import { localToMs, toMajor } from '../util.js';
import { ToolError, periodInput, resolvePeriod, tool } from './core.js';

// ------------------------------------------------------------------------------------ events

const DT = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/;
const normDt = (s: string) => s.replace('T', ' ');

const eventOut = (e: any) => ({
  event_id: e.event_id, name: e.name, host: e.host, starts_at: e.starts_at, ends_at: e.ends_at, spot_id: e.spot_id,
  guests: e.guests, ticket_revenue: toMajor(e.ticket_revenue_cents),
  host_fee: e.host_fee_cents != null ? toMajor(e.host_fee_cents) : null, tags: e.tags, notes: e.notes,
});

export const eventList = tool({
  name: 'event_list',
  title: 'List events',
  kind: 'read',
  description: 'Events stored on this server (tastings, ceremonies, workshops) in a period. Feed event_id to event_report.',
  input: { ...periodInput, host: z.string().optional().describe('Case-insensitive regex on host/master name.') },
  handler: (args, ctx) => {
    const range = resolvePeriod(args, ctx.sync.timezone, 'all');
    if (args.host && !compileRx(args.host)) throw new ToolError('host: invalid regular expression');
    const rows = ctx.ro.prepare(`SELECT * FROM events WHERE substr(starts_at, 1, 10) BETWEEN ? AND ?
      AND (? IS NULL OR rx(?, host)) ORDER BY starts_at DESC LIMIT 500`).all(range.from, range.to, args.host ?? null, args.host ?? null) as any[];
    return { events: rows.map(eventOut) };
  },
});

export const eventSave = tool({
  name: 'event_save',
  title: 'Create or update event',
  kind: 'local',
  description:
    'Create an event (omit event_id) or update one. Events live only in this server\'s database — nothing is written to '
    + 'Poster. Times are wall-clock in the account timezone, "YYYY-MM-DD HH:MM". Amounts are in currency units.',
  input: {
    event_id: z.number().int().optional().describe('Update this event; omit to create.'),
    name: z.string().min(1).optional(),
    host: z.string().optional().describe('Master / presenter.'),
    starts_at: z.string().regex(DT, 'expected YYYY-MM-DD HH:MM').optional(),
    ends_at: z.string().regex(DT, 'expected YYYY-MM-DD HH:MM').optional(),
    spot_id: z.number().int().nullable().optional(),
    guests: z.number().int().min(0).nullable().optional(),
    ticket_revenue: z.number().min(0).optional().describe('Ticket money collected outside Poster checks.'),
    host_fee: z.number().min(0).nullable().optional().describe('What the host was actually paid.'),
    tags: z.string().optional(), notes: z.string().optional(),
  },
  handler: (args, ctx) => {
    const cur = args.event_id !== undefined
      ? ctx.db.prepare('SELECT * FROM events WHERE event_id = ?').get(args.event_id) as any : undefined;
    if (args.event_id !== undefined && !cur) throw new ToolError(`Event ${args.event_id} not found`);
    const v = {
      name: args.name ?? cur?.name,
      host: args.host ?? cur?.host ?? null,
      starts_at: args.starts_at ? normDt(args.starts_at) : cur?.starts_at,
      ends_at: args.ends_at ? normDt(args.ends_at) : cur?.ends_at,
      spot_id: args.spot_id !== undefined ? args.spot_id : cur?.spot_id ?? null,
      guests: args.guests !== undefined ? args.guests : cur?.guests ?? null,
      ticket_revenue_cents: args.ticket_revenue !== undefined ? Math.round(args.ticket_revenue * 100) : cur?.ticket_revenue_cents ?? 0,
      host_fee_cents: args.host_fee !== undefined ? (args.host_fee === null ? null : Math.round(args.host_fee * 100)) : cur?.host_fee_cents ?? null,
      tags: args.tags ?? cur?.tags ?? null,
      notes: args.notes ?? cur?.notes ?? null,
    };
    if (!v.name || !v.starts_at || !v.ends_at) throw new ToolError('name, starts_at and ends_at are required for a new event');
    if (localToMs(v.ends_at, ctx.sync.timezone) <= localToMs(v.starts_at, ctx.sync.timezone)) throw new ToolError('ends_at must be after starts_at');
    let id = args.event_id;
    if (cur) {
      ctx.db.prepare(`UPDATE events SET name = @name, host = @host, starts_at = @starts_at, ends_at = @ends_at, spot_id = @spot_id,
        guests = @guests, ticket_revenue_cents = @ticket_revenue_cents, host_fee_cents = @host_fee_cents, tags = @tags, notes = @notes
        WHERE event_id = @id`).run({ ...v, id });
    } else {
      id = Number(ctx.db.prepare(`INSERT INTO events (name, host, starts_at, ends_at, spot_id, guests, ticket_revenue_cents, host_fee_cents, tags, notes)
        VALUES (@name, @host, @starts_at, @ends_at, @spot_id, @guests, @ticket_revenue_cents, @host_fee_cents, @tags, @notes)`).run(v).lastInsertRowid);
    }
    return { saved: eventOut(ctx.db.prepare('SELECT * FROM events WHERE event_id = ?').get(id)), created: !cur };
  },
});

export const eventDelete = tool({
  name: 'event_delete',
  title: 'Delete event',
  kind: 'local',
  description: 'Delete an event from this server\'s database (Poster is not affected).',
  input: { event_id: z.number().int() },
  handler: (args, ctx) => {
    const res = ctx.db.prepare('DELETE FROM events WHERE event_id = ?').run(args.event_id);
    if (!res.changes) throw new ToolError(`Event ${args.event_id} not found`);
    return { deleted: args.event_id };
  },
});

// ---------------------------------------------------------------------------------- tag rules

export const tagRules = tool({
  name: 'tag_rules',
  title: 'List tag rules',
  kind: 'read',
  description:
    'Custom classification of check lines. A dimension (e.g. "format": пін-ча / графин / порційний, or "level") is '
    + 'assigned by regex rules over product, modifier or category names; the first matching rule by priority wins. '
    + 'Returns the rules, how many lines each value covers, and the most common untagged product/modifier combinations '
    + '(to write missing rules). Dimensions can be used in sales/compare_periods as group_by "tag:<dimension>" and in '
    + 'the tags filter.',
  input: {
    dimension: z.string().optional(),
    untagged_examples: z.number().int().min(0).max(100).optional().describe('How many untagged combinations to show (default 20).'),
  },
  handler: (args, ctx) => {
    const dims = listDimensions(ctx.db).filter((d) => !args.dimension || d === args.dimension);
    const rules = ctx.ro.prepare('SELECT rule_id, dimension, value, field, pattern, priority FROM tag_rules WHERE (? IS NULL OR dimension = ?) ORDER BY dimension, priority, rule_id')
      .all(args.dimension ?? null, args.dimension ?? null);
    const coverage: Record<string, unknown> = {};
    const n = args.untagged_examples ?? 20;
    for (const d of dims) {
      const values = ctx.ro.prepare('SELECT value, COUNT(*) AS lines FROM line_tags WHERE dimension = ? GROUP BY value ORDER BY lines DESC').all(d);
      const untagged = n ? ctx.ro.prepare(`
        SELECT l.product_name AS product, l.modificator_name AS modifier, c.name AS category, COUNT(*) AS lines
        FROM transaction_products l LEFT JOIN products p ON p.product_id = l.product_id
        LEFT JOIN categories c ON c.category_id = COALESCE(l.category_id, p.category_id)
        WHERE NOT EXISTS (SELECT 1 FROM line_tags t WHERE t.line_id = l.line_id AND t.dimension = ?)
        GROUP BY 1, 2, 3 ORDER BY lines DESC LIMIT ?`).all(d, n) : [];
      coverage[d] = { values, untagged_examples: untagged };
    }
    return { dimensions: listDimensions(ctx.db), rules, coverage };
  },
});

export const tagRuleSave = tool({
  name: 'tag_rule_save',
  title: 'Create or update tag rule',
  kind: 'local',
  description:
    'Add (omit rule_id) or change a classification rule and re-tag all check lines of that dimension. Local only — '
    + 'nothing is written to Poster. Example: dimension "format", value "графин", field "modificator_name", pattern '
    + '"графин". Use preview=true to see what a pattern would match without saving.',
  input: {
    rule_id: z.number().int().optional(),
    dimension: z.string().regex(/^[\p{L}\p{N}_-]{1,40}$/u, 'letters, digits, _ and - only').describe('Dimension name, e.g. "format".'),
    value: z.string().min(1).max(80).describe('Value assigned to matching lines.'),
    field: z.enum(TAG_FIELDS).describe('Which name to match; "any" = product | modifier | category joined.'),
    pattern: z.string().min(1).describe('Case-insensitive regex.'),
    priority: z.number().int().optional().describe('Lower wins when several rules match (default 100).'),
    preview: z.boolean().optional().describe('Do not save; show matching product/modifier combinations.'),
  },
  handler: (args, ctx) => {
    if (!compileRx(args.pattern)) throw new ToolError(`Invalid regular expression "${args.pattern}"`);
    if (['day', 'week', 'month', 'hour', 'weekday', 'waiter', 'spot', 'pay_type', 'service_mode', 'client', 'product', 'category', 'modifier'].includes(args.dimension)) {
      throw new ToolError(`"${args.dimension}" is a built-in dimension name; choose another.`);
    }
    if (args.preview) {
      const expr = { product_name: 'l.product_name', modificator_name: 'l.modificator_name', category_name: 'c.name',
        any: "COALESCE(l.product_name, '') || ' | ' || COALESCE(l.modificator_name, '') || ' | ' || COALESCE(c.name, '')" }[args.field];
      const matches = ctx.ro.prepare(`
        SELECT l.product_name AS product, l.modificator_name AS modifier, c.name AS category, COUNT(*) AS lines
        FROM transaction_products l LEFT JOIN products p ON p.product_id = l.product_id
        LEFT JOIN categories c ON c.category_id = COALESCE(l.category_id, p.category_id)
        WHERE rx(?, ${expr}) GROUP BY 1, 2, 3 ORDER BY lines DESC LIMIT 50`).all(args.pattern);
      return { preview: true, matches };
    }
    let id = args.rule_id;
    if (id !== undefined) {
      const old = ctx.db.prepare('SELECT dimension FROM tag_rules WHERE rule_id = ?').get(id) as { dimension: string } | undefined;
      if (!old) throw new ToolError(`Rule ${id} not found`);
      ctx.db.prepare('UPDATE tag_rules SET dimension = ?, value = ?, field = ?, pattern = ?, priority = ? WHERE rule_id = ?')
        .run(args.dimension, args.value, args.field, args.pattern, args.priority ?? 100, id);
      if (old.dimension !== args.dimension) applyTags(ctx.db, { dimension: old.dimension });
    } else {
      id = Number(ctx.db.prepare('INSERT INTO tag_rules (dimension, value, field, pattern, priority) VALUES (?, ?, ?, ?, ?)')
        .run(args.dimension, args.value, args.field, args.pattern, args.priority ?? 100).lastInsertRowid);
    }
    const tagged = applyTags(ctx.db, { dimension: args.dimension });
    const values = ctx.db.prepare('SELECT value, COUNT(*) AS lines FROM line_tags WHERE dimension = ? GROUP BY value ORDER BY lines DESC').all(args.dimension);
    return { rule_id: id, dimension: args.dimension, lines_tagged: tagged, values };
  },
});

export const tagRuleDelete = tool({
  name: 'tag_rule_delete',
  title: 'Delete tag rule',
  kind: 'local',
  description: 'Delete a classification rule and re-tag its dimension. Local only.',
  input: { rule_id: z.number().int() },
  handler: (args, ctx) => {
    const old = ctx.db.prepare('SELECT dimension FROM tag_rules WHERE rule_id = ?').get(args.rule_id) as { dimension: string } | undefined;
    if (!old) throw new ToolError(`Rule ${args.rule_id} not found`);
    ctx.db.prepare('DELETE FROM tag_rules WHERE rule_id = ?').run(args.rule_id);
    applyTags(ctx.db, { dimension: old.dimension });
    return { deleted: args.rule_id, dimension: old.dimension };
  },
});
