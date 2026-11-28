import { sleep } from '../util.js';

export class PosterError extends Error {
  constructor(public method: string, public code: number, message: string, public httpStatus?: number) {
    super(`Poster ${method}: [${code}] ${message}`);
    this.name = 'PosterError';
  }
}

export type Params = Record<string, string | number | boolean | undefined | null>;
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface PosterClientOptions {
  token: string;
  baseUrl?: string;
  minIntervalMs?: number;
  maxRetries?: number;
  fetch?: FetchLike;
}

const RETRYABLE_CODES = new Set([700]); // rate restriction

/**
 * Thin Poster Web API client: https://joinposter.com/api/{method}?token=…
 * Serialises requests (one at a time, min interval between them), retries rate limits and 5xx,
 * and never lets the token leak into error messages.
 */
export class PosterClient {
  private token: string;
  private baseUrl: string;
  private minIntervalMs: number;
  private maxRetries: number;
  private fetchImpl: FetchLike;
  private queue: Promise<unknown> = Promise.resolve();
  private lastAt = 0;
  requestCount = 0;

  constructor(opts: PosterClientOptions) {
    this.token = opts.token;
    this.baseUrl = opts.baseUrl ?? 'https://joinposter.com/api';
    this.minIntervalMs = opts.minIntervalMs ?? 150;
    this.maxRetries = opts.maxRetries ?? 4;
    this.fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  get configured(): boolean { return this.token.length > 0; }
  /** Account name is the part of a personal token before the colon. */
  get account(): string { return this.token.split(':')[0] ?? ''; }

  redact(text: string): string {
    if (!this.token) return text;
    return text.split(this.token).join('***').split(encodeURIComponent(this.token)).join('***');
  }

  get<T = any>(method: string, params: Params = {}): Promise<T> {
    return this.enqueue(() => this.request<T>(method, 'GET', params));
  }

  /** Returns the full response envelope ({success, response, …}). */
  post<T = any>(method: string, body: unknown, encoding: 'json' | 'form' = 'json', query: Params = {}): Promise<T> {
    return this.enqueue(() => this.request<T>(method, 'POST', query, body, encoding, false));
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async request<T>(
    method: string, verb: 'GET' | 'POST', params: Params, body?: unknown, encoding: 'json' | 'form' = 'json', unwrap = true,
  ): Promise<T> {
    if (!this.token) throw new PosterError(method, 10, 'POSTER_TOKEN is not configured');
    if (!/^[A-Za-z]+\.[A-Za-z0-9]+$/.test(method)) throw new PosterError(method, 400, 'Bad method name');

    const qs = new URLSearchParams({ token: this.token });
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) qs.set(k, String(v));
    const url = `${this.baseUrl}/${method}?${qs.toString()}`;

    const init: RequestInit = { method: verb, headers: { Accept: 'application/json' } };
    if (verb === 'POST') {
      if (encoding === 'form') {
        init.body = new URLSearchParams(flattenForm(body)).toString();
        (init.headers as Record<string, string>)['Content-Type'] = 'application/x-www-form-urlencoded';
      } else {
        init.body = JSON.stringify(body ?? {});
        (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
      }
    }

    let attempt = 0;
    for (;;) {
      const wait = this.lastAt + this.minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastAt = Date.now();
      this.requestCount++;

      let res: Response;
      try {
        res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(60_000) });
      } catch (e) {
        // Writes are never retried on network failure: the request may have been applied.
        if (verb === 'GET' && attempt++ < this.maxRetries) { await sleep(backoff(attempt)); continue; }
        throw new PosterError(method, 0, this.redact(`network error: ${(e as Error).message}`));
      }

      if ((res.status === 429 || res.status >= 500) && verb === 'GET' && attempt++ < this.maxRetries) {
        await sleep(backoff(attempt));
        continue;
      }

      const text = await res.text();
      let json: any;
      try { json = JSON.parse(text); } catch {
        throw new PosterError(method, res.status, this.redact(`non-JSON response: ${text.slice(0, 200)}`), res.status);
      }

      const err = json?.error;
      if (err !== undefined && err !== null && err !== 0) {
        const code = typeof err === 'object' ? Number(err.code) : Number(err);
        const message = typeof err === 'object' ? String(err.message ?? '') : String(json.message ?? err);
        if (RETRYABLE_CODES.has(code) && verb === 'GET' && attempt++ < this.maxRetries) {
          await sleep(backoff(attempt) * 2);
          continue;
        }
        throw new PosterError(method, code, this.redact(message), res.status);
      }
      return (unwrap && json && typeof json === 'object' && 'response' in json ? json.response : json) as T;
    }
  }
}

function backoff(attempt: number): number {
  return Math.min(30_000, 500 * 2 ** attempt);
}

/** {a:{b:1}, c:[{d:2}]} -> {"a[b]":"1","c[0][d]":"2"} — PHP-style form encoding expected by Poster. */
export function flattenForm(value: unknown, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  if (value === null || value === undefined) return out;
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      flattenForm(v, prefix ? `${prefix}[${k}]` : k, out);
    }
  } else {
    out[prefix] = String(value);
  }
  return out;
}
