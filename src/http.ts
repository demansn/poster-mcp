import { createHash, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { z } from 'zod';
import { isLoopback } from './config.js';
import { type App, createMcpServer, toolAnnotations } from './server.js';
import { ToolError, callTool } from './tools/core.js';

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Routes:
 *   GET  /health                 liveness + synced_at (no auth)
 *   POST /mcp                    MCP Streamable HTTP (stateless)
 *   GET  /api/tools              tool catalogue with JSON Schemas
 *   POST /api/tools/:name        run a tool; body = arguments
 *   GET  /api/sync/status        POST /api/sync {scope}
 *   POST /webhooks/poster        Poster webhook → sync (only with POSTER_APP_SECRET)
 */
export function createHttpApp(app: App): express.Express {
  const { cfg } = app.ctx;
  if (!cfg.authToken && !isLoopback(cfg.host)) {
    throw new Error(`Refusing to listen on ${cfg.host} without MCP_AUTH_TOKEN. Set a long random token.`);
  }

  const web = express();
  web.disable('x-powered-by');
  // DNS-rebinding protection for local use; behind a reverse proxy auth is the gate.
  if (isLoopback(cfg.host)) web.use(hostHeaderValidation(['127.0.0.1', 'localhost', '[::1]']));
  web.use(express.json({ limit: '1mb' }));

  web.get('/health', (_req, res) => {
    res.json({ ok: true, configured: app.ctx.client.configured, synced_at: app.ctx.sync.syncedAt() });
  });

  const auth = (req: Request, res: Response, next: NextFunction) => {
    if (!cfg.authToken) return next();
    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : typeof req.query.key === 'string' ? req.query.key : '';
    if (given && safeEqual(given, cfg.authToken)) return next();
    res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
  };

  // ---- MCP: one server + transport per request (stateless, no sessions to leak) ----
  web.post('/mcp', auth, async (req, res) => {
    const server = createMcpServer(app);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('[mcp]', app.ctx.client.redact((e as Error).message));
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });
  const notAllowed = (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  };
  web.get('/mcp', auth, notAllowed);
  web.delete('/mcp', auth, notAllowed);

  // ---- REST ----
  const api = express.Router();
  api.use(auth);
  api.get('/tools', (_req, res) => {
    res.json({
      tools: app.tools.map((t) => ({
        name: t.name, title: t.title, kind: t.kind, description: t.description,
        annotations: toolAnnotations(t), input_schema: z.toJSONSchema(z.object(t.input)),
      })),
    });
  });
  api.post('/tools/:name', async (req, res) => {
    const def = app.tools.find((t) => t.name === req.params.name);
    if (!def) return void res.status(404).json({ error: `Unknown tool "${req.params.name}"` });
    try {
      res.json(await callTool(def, req.body ?? {}, app.ctx));
    } catch (e) {
      if (e instanceof ToolError) return void res.status(400).json({ error: e.message });
      const message = app.ctx.client.redact((e as Error).message);
      console.error(`[api] ${def.name}: ${message}`);
      res.status(500).json({ error: message });
    }
  });
  api.get('/sync/status', (_req, res) => { res.json(app.ctx.sync.status()); });
  api.post('/sync', async (req, res) => {
    try {
      const report = await app.ctx.sync.run(req.body?.scope === 'full' ? 'full' : 'quick');
      void app.ctx.sync.backfill();
      res.json({ synced_at: app.ctx.sync.syncedAt(), report });
    } catch (e) {
      res.status(502).json({ error: app.ctx.client.redact((e as Error).message) });
    }
  });
  web.use('/api', api);

  // ---- Poster webhooks: near-real-time refresh when a check is closed or the menu changes ----
  let debounce: NodeJS.Timeout | null = null;
  web.post('/webhooks/poster', (req, res) => {
    if (!cfg.webhookSecret) return void res.status(404).end();
    const b = req.body ?? {};
    const parts = [b.account, b.object, b.object_id, b.action];
    if (b.data !== undefined && b.data !== null) parts.push(typeof b.data === 'string' ? b.data : JSON.stringify(b.data));
    parts.push(cfg.webhookSecret);
    const expected = createHash('md5').update(parts.join(';')).digest('hex');
    if (typeof b.verify !== 'string' || !safeEqual(b.verify, expected)) return void res.status(403).end();
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => { void app.ctx.sync.run('quick').catch(() => undefined); }, 15_000);
    res.status(200).json({ ok: true });
  });

  return web;
}

/** Initial sync + periodic refresh + background history back-fill. */
export function startScheduler(app: App): () => void {
  const { sync, cfg, client } = app.ctx;
  if (!client.configured) {
    console.error('[sync] POSTER_TOKEN is not set: serving the existing mirror only.');
    return () => undefined;
  }
  let runs = 0;
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    // Quick pass first so data is usable within seconds; the full pass (clients, all supply
    // details) follows right after it on start and then roughly once a day.
    const perDay = Math.max(1, Math.round(1440 / Math.max(cfg.syncIntervalMinutes, 1)));
    const scope = runs % perDay === 0 ? 'full' : 'quick';
    try {
      if (runs++ === 0) await sync.run('quick');
      const r = await sync.run(scope);
      const failed = Object.entries(r.entities).filter(([, e]) => !e.ok).map(([n]) => n);
      console.error(`[sync] ${scope} done in ${r.duration_ms} ms, ${r.poster_requests} requests${failed.length ? `, failed: ${failed.join(', ')}` : ''}`);
      void sync.backfill();
    } catch (e) {
      console.error(`[sync] ${client.redact((e as Error).message)}`);
    }
  };
  void tick();
  const timer = cfg.syncIntervalMinutes > 0 ? setInterval(tick, cfg.syncIntervalMinutes * 60_000) : null;
  timer?.unref();
  return () => { stopped = true; if (timer) clearInterval(timer); };
}
