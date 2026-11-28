#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { createHttpApp, startScheduler } from './http.js';
import { type App, createApp, createMcpServer } from './server.js';

const USAGE = `poster-mcp <command>

  serve            HTTP server: /mcp (MCP Streamable HTTP), /api (REST), background sync
  stdio            MCP over stdio (for Claude Desktop / Claude Code), background sync
  sync [--full]    one-off sync and exit; --full also back-fills the whole history
  tools            print the tool catalogue
`;

/** Telegram polling for approval buttons; says loudly why writes cannot work if setup is incomplete. */
function startWrites(app: App): () => void {
  const w = app.ctx.writes;
  if (!w) return () => undefined;
  if (w.ready) console.error(`[writes] ${w.ready}`);
  return w.start();
}

async function main(): Promise<void> {
  const [cmd = 'serve', ...rest] = process.argv.slice(2);
  const cfg = loadConfig();

  switch (cmd) {
    case 'serve': {
      const app = createApp(cfg);
      const web = createHttpApp(app);
      const server = web.listen(cfg.port, cfg.host, () => {
        console.error(`poster-mcp listening on http://${cfg.host}:${cfg.port}  (MCP: /mcp, REST: /api, writes: ${cfg.writeEnabled ? 'by Telegram approval' : 'off'})`);
      });
      const stop = startScheduler(app);
      const stopWrites = startWrites(app);
      const shutdown = () => { stop(); stopWrites(); server.close(() => { app.close(); process.exit(0); }); setTimeout(() => process.exit(0), 3000).unref(); };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      break;
    }
    case 'stdio': {
      const app = createApp(cfg);
      const server = createMcpServer(app);
      await server.connect(new StdioServerTransport());
      startScheduler(app);
      startWrites(app);
      break;
    }
    case 'sync': {
      const app = createApp(cfg);
      if (!app.ctx.client.configured) throw new Error('POSTER_TOKEN is not set (see .env.example)');
      app.ctx.sync.log = (m) => console.error(`[sync] ${m}`);
      const full = rest.includes('--full');
      const report = await app.ctx.sync.run(full ? 'full' : 'quick');
      if (full) await app.ctx.sync.backfill();
      console.log(JSON.stringify({ report, status: app.ctx.sync.status() }, null, 2));
      app.close();
      break;
    }
    case 'tools': {
      for (const t of createApp({ ...cfg, dbPath: ':memory:' }).tools) console.log(`${t.name.padEnd(18)} [${t.kind}] ${t.title}`);
      break;
    }
    default:
      console.error(USAGE);
      process.exit(cmd === 'help' || cmd === '--help' ? 0 : 1);
  }
}

main().catch((e) => {
  console.error(`fatal: ${(e as Error).message}`);
  process.exit(1);
});
