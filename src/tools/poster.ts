import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { PosterError } from '../poster/client.js';
import { docUrl, listMethods, methodDoc } from '../poster/docs.js';
import { type Ctx, ToolError, tool } from './core.js';

const METHOD = z.string().regex(/^[A-Za-z]+\.[A-Za-z0-9]+$/, 'expected "section.methodName", e.g. menu.getProducts');

export const posterMethods = tool({
  name: 'poster_methods',
  title: 'List Poster API methods',
  kind: 'live',
  description:
    'Catalogue of Poster Web API methods from the official documentation, grouped by section (menu, storage, clients, '
    + 'finance, dash, …). Use with poster_docs to learn exact parameters before poster_read / poster_write.',
  input: { section: z.string().optional().describe('Only this section, e.g. "storage".') },
  handler: async (args) => {
    const all = await listMethods();
    if (args.section) {
      if (!all[args.section]) throw new ToolError(`Unknown section. Available: ${Object.keys(all).join(', ')}`);
      return { section: args.section, methods: all[args.section] };
    }
    return { sections: all };
  },
});

export const posterDocs = tool({
  name: 'poster_docs',
  title: 'Poster API method reference',
  kind: 'live',
  description:
    'Official reference for one Poster API method: parameters, units and response fields. ALWAYS read it before '
    + 'poster_write — units differ between methods (prices in minor units, supply sums in currency units, etc.).',
  input: { method: METHOD },
  handler: async (args) => {
    try {
      return { method: args.method, source: docUrl(args.method), reference: await methodDoc(args.method) };
    } catch (e) { throw new ToolError((e as Error).message); }
  },
});

function capResponse(data: unknown, maxItems: number): { data: unknown; truncated?: string } {
  if (Array.isArray(data) && data.length > maxItems) {
    return { data: data.slice(0, maxItems), truncated: `showing ${maxItems} of ${data.length} items; raise max_items or narrow the request` };
  }
  const text = JSON.stringify(data) ?? '';
  if (text.length > 200_000) return { data: text.slice(0, 200_000), truncated: 'response cut at 200k characters; narrow the request' };
  return { data };
}

export const posterRead = tool({
  name: 'poster_read',
  title: 'Live read from Poster',
  kind: 'live',
  description:
    'Call any read-only Poster API method (section.get…) directly and return the raw response — for data that is not in '
    + 'the local mirror or must be fresh this second (e.g. open checks via dash.getTransactions status=1, cash shifts, '
    + 'promotions, a single supply). Prefer the analytics tools for aggregates. See poster_docs for parameters.',
  input: {
    method: METHOD,
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    max_items: z.number().int().min(1).max(2000).optional().describe('Cap for array responses (default 100).'),
  },
  handler: async (args, ctx) => {
    const name = args.method.split('.')[1];
    if (!/^get[A-Z0-9]?/.test(name)) throw new ToolError('poster_read only calls get* methods. Use poster_write for changes.');
    try {
      const data = await ctx.client.get(args.method, args.params ?? {});
      return { method: args.method, ...capResponse(data, args.max_items ?? 100) };
    } catch (e) {
      if (e instanceof PosterError) throw new ToolError(`${e.message}. Reference: ${docUrl(args.method)}`);
      throw e;
    }
  },
});

// ------------------------------------------------------------------------------- poster_write

/** Sections the owner opted into. Everything else (orders, settings, access, …) is refused. */
export const WRITE_SECTIONS = ['menu', 'storage', 'clients', 'finance'];
/** Never callable: messages customers / has side effects outside the account data. */
const BLOCKED = new Set(['clients.sendSms']);
const REMOVE = /^(remove|delete)/i;

const pending = new Map<string, { hash: string; expires: number }>();
const CONFIRM_TTL = 10 * 60_000;

function fingerprint(method: string, params: unknown, encoding: string): string {
  return createHash('sha256').update(JSON.stringify([method, params, encoding])).digest('hex');
}

export function checkWritable(method: string, cfg: Ctx['cfg']): void {
  const [section, name] = method.split('.');
  if (!cfg.writeEnabled) throw new ToolError('Writes are disabled (POSTER_WRITE_ENABLED=false).');
  if (/^get/i.test(name)) throw new ToolError('This is a read method; use poster_read.');
  if (!WRITE_SECTIONS.includes(section)) throw new ToolError(`Writes are limited to sections: ${WRITE_SECTIONS.join(', ')}.`);
  if (BLOCKED.has(method)) throw new ToolError(`${method} is blocked on this server.`);
  if (REMOVE.test(name) && !cfg.writeAllowRemove) {
    throw new ToolError(`${method} deletes data and is disabled. The owner can allow it with POSTER_WRITE_ALLOW_REMOVE=true.`);
  }
}

export const posterWrite = tool({
  name: 'poster_write',
  title: 'Change data in Poster',
  kind: 'poster_write',
  description:
    'Create or update data IN THE REAL POSTER ACCOUNT: menu (products, dishes, categories, ingredients, prices), stock '
    + '(supplies, write-offs, transfers, suppliers), clients (create/update, groups, bonuses) and finance transactions. '
    + 'Two steps, always: (1) call without confirm_token — nothing is sent, you get a preview and a confirm_token; show '
    + 'the preview to the user and get their explicit approval; (2) call again with the same method/params and the '
    + 'confirm_token to execute. Read poster_docs for the method first: parameter names and units vary (e.g. menu price in '
    + 'minor units, storage.createSupply sum in currency units). Use `find` to resolve ids. Every call is written to the '
    + 'audit log. Delete/remove methods are disabled unless the owner enabled them.',
  input: {
    method: METHOD.describe('e.g. storage.createSupply, menu.updateProduct, clients.createClient, finance.createTransactions'),
    params: z.record(z.string(), z.any()).describe('Request body exactly as the method reference describes it.'),
    encoding: z.enum(['json', 'form']).optional()
      .describe('Body encoding. json (default) suits most methods; use form if a method rejects JSON (keys like price[1]).'),
    confirm_token: z.string().optional().describe('Token from the preview step. Omit to preview.'),
  },
  handler: async (args, ctx) => {
    checkWritable(args.method, ctx.cfg);
    const encoding = args.encoding ?? 'json';
    const hash = fingerprint(args.method, args.params, encoding);
    const log = ctx.db.prepare('INSERT INTO write_log (method, params, executed, ok, response, actor) VALUES (?, ?, ?, ?, ?, ?)');
    const paramsJson = JSON.stringify(args.params);

    if (!args.confirm_token) {
      const token = randomBytes(6).toString('hex');
      for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
      pending.set(token, { hash, expires: Date.now() + CONFIRM_TTL });
      log.run(args.method, paramsJson, 0, null, null, 'mcp');
      return {
        executed: false,
        preview: { method: args.method, http: `POST /api/${args.method}`, encoding, body: args.params },
        reference: docUrl(args.method),
        confirm_token: token,
        next_step: 'Nothing was sent. Show this preview to the user. After their explicit approval call poster_write again '
          + 'with identical method/params/encoding and this confirm_token (valid 10 minutes).',
      };
    }

    const p = pending.get(args.confirm_token);
    if (!p || p.expires < Date.now()) throw new ToolError('confirm_token is unknown or expired. Request a new preview.');
    if (p.hash !== hash) throw new ToolError('method/params differ from the previewed request. Request a new preview.');
    pending.delete(args.confirm_token);

    try {
      const response = await ctx.client.post(args.method, args.params, encoding);
      log.run(args.method, paramsJson, 1, 1, JSON.stringify(response).slice(0, 4000), 'mcp');
      // Refresh the mirror in the background so the next read reflects the change.
      void ctx.sync.run('quick').catch(() => undefined);
      return { executed: true, method: args.method, response, note: 'Mirror refresh started; check sync_status / synced_at.' };
    } catch (e) {
      const message = e instanceof Error ? ctx.client.redact(e.message) : String(e);
      log.run(args.method, paramsJson, 1, 0, message.slice(0, 4000), 'mcp');
      throw new ToolError(`${message}. Reference: ${docUrl(args.method)}`);
    }
  },
});

export const writeLog = tool({
  name: 'write_log',
  title: 'Audit log of writes',
  kind: 'live',
  description: 'Recent poster_write calls (previews and executed requests) with their results.',
  input: { limit: z.number().int().min(1).max(200).optional() },
  handler: (args, ctx) => ({
    entries: (ctx.ro.prepare('SELECT id, at, method, params, executed, ok, response FROM write_log ORDER BY id DESC LIMIT ?')
      .all(args.limit ?? 30) as any[]).map((r) => ({ ...r, params: JSON.parse(r.params ?? 'null'), executed: !!r.executed, ok: r.ok == null ? null : !!r.ok })),
  }),
});
