import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Project root (parent of src/ or dist/): .env and the default DB live here regardless of the caller's cwd. */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// quiet: stdout must stay clean for the stdio MCP transport.
dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });

function bool(v: string | undefined, def: boolean): boolean {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}
function int(v: string | undefined, def: number): number {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : def;
}

export interface Config {
  posterToken: string;
  posterBaseUrl: string;
  posterMinIntervalMs: number;
  dbPath: string;
  host: string;
  port: number;
  /** Bearer token protecting /mcp and /api. Mandatory when host is not loopback. */
  authToken: string;
  syncIntervalMinutes: number;
  /** Auto-refresh before answering a tool call if data is older than this (0 = off). */
  staleMinutes: number;
  /** Earliest date to backfill (YYYY-MM-DD). Empty = scan back until the account has no data. */
  syncStartDate: string;
  syncTrailingDays: number;
  syncWriteoffs: boolean;
  syncClients: boolean;
  syncFinance: boolean;
  /** Owner opted into writes. They still need the Telegram channel below to be proposed at all. */
  writeEnabled: boolean;
  telegramBotToken: string;
  /** Telegram user id of the only person whose button press executes a write. */
  telegramOwnerId: string;
  writeMaxUahPerOp: number;
  writeMaxUahPerDay: number;
  writeMaxPending: number;
  writeOpTtlHours: number;
  webhookSecret: string;
  timezoneOverride: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    posterToken: env.POSTER_TOKEN ?? '',
    posterBaseUrl: (env.POSTER_BASE_URL ?? 'https://joinposter.com/api').replace(/\/+$/, ''),
    posterMinIntervalMs: int(env.POSTER_MIN_INTERVAL_MS, 150),
    dbPath: env.DB_PATH === ':memory:' ? ':memory:' : path.resolve(ROOT, env.DB_PATH ?? './data/poster.sqlite'),
    host: env.HOST ?? '127.0.0.1',
    port: int(env.PORT, 3900),
    authToken: env.MCP_AUTH_TOKEN ?? '',
    syncIntervalMinutes: int(env.SYNC_INTERVAL_MINUTES, 15),
    staleMinutes: int(env.STALE_MINUTES, 20),
    syncStartDate: env.SYNC_START_DATE ?? '',
    syncTrailingDays: int(env.SYNC_TRAILING_DAYS, 3),
    syncWriteoffs: bool(env.SYNC_WRITEOFFS, true),
    syncClients: bool(env.SYNC_CLIENTS, true),
    syncFinance: bool(env.SYNC_FINANCE, true),
    writeEnabled: bool(env.POSTER_WRITE_ENABLED, false),
    telegramBotToken: env.TELEGRAM_BOT_TOKEN ?? '',
    telegramOwnerId: env.TELEGRAM_OWNER_ID ?? '',
    writeMaxUahPerOp: int(env.WRITE_MAX_UAH_PER_OP, 20_000),
    writeMaxUahPerDay: int(env.WRITE_MAX_UAH_PER_DAY, 50_000),
    writeMaxPending: int(env.WRITE_MAX_PENDING, 10),
    writeOpTtlHours: int(env.WRITE_OP_TTL_HOURS, 24),
    webhookSecret: env.POSTER_APP_SECRET ?? '',
    timezoneOverride: env.TIMEZONE ?? '',
  };
}

export function isLoopback(host: string): boolean {
  return ['127.0.0.1', 'localhost', '::1'].includes(host);
}
