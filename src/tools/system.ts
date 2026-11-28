import { z } from 'zod';
import { SCHEMA_SQL, compileRx } from '../db.js';
import { listDimensions } from '../tags.js';
import { toMajor } from '../util.js';
import { ToolError, tool } from './core.js';

export const syncNow = tool({
  name: 'sync_now',
  title: 'Sync now',
  kind: 'sync',
  description:
    'Pull fresh data from Poster into the local mirror before analysing. scope "quick" (default, seconds): menu, stock, '
    + 'checks of the last days, write-offs, recent supplies and finance. scope "full": also clients and all supply '
    + 'details. Older history is back-filled in the background automatically; see sync_status. Every tool response '
    + 'carries synced_at — the time of the last successful sync.',
  input: {
    scope: z.enum(['quick', 'full']).optional(),
  },
  handler: async (args, ctx) => {
    if (!ctx.client.configured) throw new ToolError('POSTER_TOKEN is not configured on the server.');
    const report = await ctx.sync.run(args.scope ?? 'quick');
    void ctx.sync.backfill();
    return { report };
  },
});

export const syncStatus = tool({
  name: 'sync_status',
  title: 'Sync status',
  kind: 'live',
  description:
    'State of the local mirror: last sync time per entity, errors, the date range of sales data available, and whether '
    + 'the historical back-fill has finished. Check this when numbers look incomplete.',
  input: {},
  handler: (_args, ctx) => ({ ...ctx.sync.status(), write_tools_enabled: ctx.cfg.writeEnabled, tag_dimensions: listDimensions(ctx.db) }),
});

export const schema = tool({
  name: 'schema',
  title: 'Database schema',
  kind: 'live',
  description:
    'Tables, columns, units and conventions of the local SQLite mirror, plus row counts. Read this before writing SQL '
    + 'for the `query` tool.',
  input: {},
  handler: (_args, ctx) => {
    const tables = ctx.ro.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as Array<{ name: string; type: string }>;
    const counts: Record<string, number> = {};
    for (const t of tables) {
      if (t.type === 'table') counts[t.name] = (ctx.ro.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get() as { n: number }).n;
    }
    return {
      dialect: 'SQLite. Extra function: rx(pattern, text) → 1/0, case-insensitive unicode regex (LIKE is case-insensitive for ASCII only).',
      row_counts: counts,
      tag_dimensions: listDimensions(ctx.db),
      ddl: SCHEMA_SQL.trim(),
    };
  },
});

// The connection itself is read-only (readonly + query_only); this only blocks statements that reach outside the DB.
const FORBIDDEN = /\b(attach|detach|pragma|vacuum)\b/i;

export const query = tool({
  name: 'query',
  title: 'Read-only SQL',
  kind: 'read',
  description:
    'Run one read-only SQL SELECT against the local mirror for questions the other tools do not cover. Call `schema` '
    + 'first. Money columns ending in _cents are integer minor units — divide by 100.0 (the v_sales and v_sales_lines '
    + 'views are already in currency units and contain closed checks only). Runs on a read-only connection: writes are '
    + 'impossible. Results are capped at `limit` rows.',
  input: {
    sql: z.string().min(1).describe('A single SELECT / WITH … SELECT statement.'),
    params: z.array(z.union([z.string(), z.number(), z.null()])).optional().describe('Values for ? placeholders.'),
    limit: z.number().int().min(1).max(5000).optional().describe('Max rows returned (default 200).'),
  },
  handler: (args, ctx) => {
    const sql = args.sql.trim().replace(/;\s*$/, '');
    const bare = sql.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
    if (!/^\s*(select|with|explain)\b/i.test(bare)) throw new ToolError('Only SELECT / WITH / EXPLAIN statements are allowed.');
    if (bare.includes(';')) throw new ToolError('Only a single statement is allowed.');
    const bad = FORBIDDEN.exec(bare);
    if (bad) throw new ToolError(`Keyword "${bad[1]}" is not allowed in read-only queries.`);

    let stmt;
    try { stmt = ctx.ro.prepare(sql); } catch (e) { throw new ToolError(`SQL error: ${(e as Error).message}`); }
    if (!stmt.reader) throw new ToolError('Statement does not return rows.');
    if (!stmt.readonly) throw new ToolError('Only read-only statements are allowed.');
    const limit = args.limit ?? 200;
    const rows: unknown[] = [];
    let truncated = false;
    const deadline = Date.now() + 20_000;
    try {
      for (const row of stmt.iterate(...(args.params ?? []))) {
        if (rows.length >= limit) { truncated = true; break; }
        rows.push(row);
        if (Date.now() > deadline) throw new ToolError('Query took longer than 20 s; narrow it down.');
      }
    } catch (e) {
      if (e instanceof ToolError) throw e;
      throw new ToolError(`SQL error: ${(e as Error).message}`);
    }
    return { columns: stmt.columns().map((c) => c.name), row_count: rows.length, truncated, rows };
  },
});

export const find = tool({
  name: 'find',
  title: 'Find entities',
  kind: 'read',
  description:
    'Look up ids and names of menu products, categories, ingredients, clients, suppliers, storages, locations and '
    + 'employees by a case-insensitive regex. Use it to resolve a name to the id needed by filters or by Poster write methods.',
  input: {
    search: z.string().describe('Case-insensitive regex (plain text works too), matched against names; for clients also phone.'),
    in: z.array(z.enum(['products', 'categories', 'ingredients', 'clients', 'suppliers', 'storages', 'spots', 'employees'])).optional()
      .describe('Where to look. Default: products, categories, ingredients.'),
    limit: z.number().int().min(1).max(200).optional().describe('Per entity type (default 25).'),
  },
  handler: (args, ctx) => {
    if (!compileRx(args.search)) throw new ToolError(`Invalid regular expression "${args.search}"`);
    const limit = args.limit ?? 25;
    const where = args.in ?? ['products', 'categories', 'ingredients'];
    const out: Record<string, unknown> = {};
    const all = (sql: string) => ctx.ro.prepare(sql).all(args.search, limit) as any[];
    if (where.includes('products')) {
      out.products = all(`SELECT product_id, name, category_name AS category, type, weight_flag, price_cents, cost_cents, hidden, removed
        FROM products WHERE rx(?, name) ORDER BY removed, name LIMIT ?`).map((p) => ({
        product_id: p.product_id, name: p.name, category: p.category, type: p.type === 2 ? 'dish' : p.type === 3 ? 'product' : 'semi-finished',
        sold_by_weight: p.weight_flag === 1 || undefined, price: toMajor(p.price_cents), cost: toMajor(p.cost_cents),
        hidden: p.hidden === 1 || undefined, removed: p.removed === 1 || undefined,
      }));
    }
    if (where.includes('categories')) out.categories = all('SELECT category_id, name, parent_id, hidden FROM categories WHERE rx(?, name) ORDER BY name LIMIT ?');
    if (where.includes('ingredients')) out.ingredients = all('SELECT ingredient_id, name, unit, total_left FROM ingredients WHERE rx(?, name) AND deleted = 0 ORDER BY name LIMIT ?');
    if (where.includes('clients')) {
      out.clients = all(`SELECT client_id, TRIM(COALESCE(firstname, '') || ' ' || COALESCE(lastname, '')) AS name, phone, group_name,
        bonus_cents / 100.0 AS bonus, total_payed_cents / 100.0 AS total_paid FROM clients
        WHERE rx(?, COALESCE(firstname, '') || ' ' || COALESCE(lastname, '') || ' ' || COALESCE(phone, '')) AND deleted = 0 LIMIT ?`);
    }
    if (where.includes('suppliers')) out.suppliers = all('SELECT DISTINCT supplier_id, supplier_name AS name FROM supplies WHERE rx(?, supplier_name) LIMIT ?');
    if (where.includes('storages')) out.storages = all('SELECT storage_id, name FROM storages WHERE rx(?, name) AND deleted = 0 LIMIT ?');
    if (where.includes('spots')) out.spots = all('SELECT spot_id, name, address FROM spots WHERE rx(?, name) LIMIT ?');
    if (where.includes('employees')) out.employees = all('SELECT user_id, name, role_name FROM employees WHERE rx(?, name) LIMIT ?');
    return out;
  },
});
