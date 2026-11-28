import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Config } from './config.js';
import { type DB, openDb, openReadonly } from './db.js';
import { PosterClient } from './poster/client.js';
import { SyncService } from './sync.js';
import { type Ctx, type ToolDef, ToolError, callTool } from './tools/core.js';
import { buildTools } from './tools/index.js';
import { WriteService } from './writes/service.js';
import { TelegramBot } from './writes/telegram.js';

export interface App {
  ctx: Ctx;
  tools: ToolDef<any>[];
  close: () => void;
}

export function createApp(cfg: Config, overrides: { client?: PosterClient; db?: DB; bot?: TelegramBot; now?: () => number } = {}): App {
  const db = overrides.db ?? openDb(cfg.dbPath);
  // An in-memory DB cannot be reopened read-only; tests share the single connection.
  const ro = cfg.dbPath === ':memory:' || overrides.db ? db : openReadonly(cfg.dbPath);
  const client = overrides.client ?? new PosterClient({
    token: cfg.posterToken, baseUrl: cfg.posterBaseUrl, minIntervalMs: cfg.posterMinIntervalMs,
  });
  const sync = new SyncService(db, client, cfg);
  sync.log = (m) => console.error(`[sync] ${m}`);
  const ctx: Ctx = { db, ro, client, sync, cfg };
  if (cfg.writeEnabled) {
    const bot = overrides.bot ?? (cfg.telegramBotToken ? new TelegramBot(cfg.telegramBotToken) : null);
    ctx.writes = new WriteService({ db, client, sync, cfg, bot, now: overrides.now });
  }
  return { ctx, tools: buildTools(cfg), close: () => { if (ro !== db) ro.close(); db.close(); } };
}

const INSTRUCTIONS = `Analytics over a Poster POS account (cafe/shop point of sale), served from a local mirror of its data.

- Every response has synced_at (last successful sync). If the question is about "now"/"today" or synced_at is old, call sync_now first.
- Start with: sales (revenue, checks, average check by day/hour/product/category/…), compare_periods, product_margin, stock, event_report.
  More: abc_analysis, customers, finance_report, checks, basket_pairs, unsold_products. For anything else: schema, then query (read-only SQL).
- Dates and hours are in the account timezone; money is in the account currency. Revenue means money actually paid on closed checks.
- Venue-specific groupings (e.g. serving format, quality level) are tag dimensions: see tag_rules, define with tag_rule_save, then use group_by "tag:<dimension>".
- Events (tastings, workshops) are kept locally: event_save / event_list, analysed by event_report.
- poster_read / poster_docs reach the live Poster API. poster_propose (if present) only PROPOSES a change: the owner approves or rejects it in Telegram, you cannot. Tell the user what you proposed; follow up with poster_op_status.`;

export function toolAnnotations(def: ToolDef<any>) {
  const readOnly = def.kind === 'read' || def.kind === 'live';
  return {
    title: def.title,
    readOnlyHint: readOnly,
    destructiveHint: def.kind === 'poster_write' || def.name.endsWith('_delete'),
    idempotentHint: readOnly || def.kind === 'sync',
    openWorldHint: def.kind !== 'read' && def.kind !== 'local',
  };
}

/** A fresh McpServer bound to the shared app context (one per transport/session). */
export function createMcpServer(app: App): McpServer {
  const server = new McpServer({ name: 'poster-mcp', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  for (const def of app.tools) {
    server.registerTool(def.name, {
      title: def.title, description: def.description, inputSchema: def.input, annotations: toolAnnotations(def),
    }, async (args: unknown) => {
      try {
        const result = await callTool(def, args, app.ctx);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 1) }] };
      } catch (e) {
        const message = e instanceof ToolError ? e.message : app.ctx.client.redact(`${def.name} failed: ${(e as Error).message}`);
        if (!(e instanceof ToolError)) console.error(`[tool] ${message}`);
        return { content: [{ type: 'text' as const, text: message }], isError: true };
      }
    });
  }
  return server;
}
