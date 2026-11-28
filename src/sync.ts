import type { Config } from './config.js';
import { type DB, getMeta, setMeta, upsert } from './db.js';
import { PosterClient, PosterError } from './poster/client.js';
import { applyTags } from './tags.js';
import {
  addDays, cents, chunk, diffDays, intOrNull, localParts, maxDate, minDate, moneyAuto, num, str, today,
  windowsDesc, ymd,
} from './util.js';

export type SyncScope = 'quick' | 'full';
export interface EntityResult { ok: boolean; rows: number; error?: string; skipped?: string; fatal?: boolean }
export interface SyncReport {
  scope: SyncScope;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  poster_requests: number;
  entities: Record<string, EntityResult>;
  backfill?: { done: boolean; covered_from: string | null };
}

const AUTH_CODES = new Set([10, 11, 12]);
const TX_WINDOW_DAYS = 31;
const EMPTY_WINDOWS_TO_STOP = 6;
const WRITEOFF_HISTORY_DAYS = 180;
const LINE_BATCH = 50;
const SUPPLY_ITEMS_CHUNK = 20;
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);

export class SyncService {
  private chain: Promise<unknown> = Promise.resolve();
  private backfillRunning = false;
  private lastAttemptAt = 0;
  private refreshing: Promise<void> | null = null;
  log: (msg: string) => void = () => undefined;

  constructor(private db: DB, private client: PosterClient, private cfg: Config) {}

  // ---------------------------------------------------------------------------------- public API

  get timezone(): string {
    return this.cfg.timezoneOverride || getMeta(this.db, 'timezone') || 'UTC';
  }
  get currency(): string { return getMeta(this.db, 'currency') ?? ''; }

  /** ISO time of the last successful sales sync, or null if never synced. */
  syncedAt(): string | null {
    const row = this.db.prepare("SELECT last_ok_at FROM sync_state WHERE entity = 'transactions'")
      .get() as { last_ok_at: string | null } | undefined;
    return row?.last_ok_at ?? null;
  }

  status() {
    const rows = this.db.prepare('SELECT entity, last_ok_at, last_run_at, status, error, rows FROM sync_state ORDER BY entity').all();
    const range = this.db.prepare(
      'SELECT MIN(close_date) AS first, MAX(close_date) AS last, COUNT(*) AS checks FROM transactions WHERE status = 2',
    ).get() as { first: string | null; last: string | null; checks: number };
    return {
      configured: this.client.configured,
      account: getMeta(this.db, 'company_name') ?? this.client.account,
      timezone: this.timezone,
      currency: this.currency,
      synced_at: this.syncedAt(),
      sales_data: range,
      history_backfill: {
        done: getMeta(this.db, 'tx_backfill_done') === '1',
        covered_from: getMeta(this.db, 'tx_backfill_cursor') ?? null,
        running: this.backfillRunning,
      },
      entities: rows,
    };
  }

  /**
   * Runs are serialised: a second caller waits for the first one. The slow extras of a full pass
   * (clients, per-supply details) take the lock in short separate sections, so a quick sync or a
   * tool call never queues behind the whole pass.
   */
  async run(scope: SyncScope = 'quick'): Promise<SyncReport> {
    this.lastAttemptAt = Date.now();
    const report = await this.lock(() => this.runLocked(scope));
    if (scope === 'full' && !Object.values(report.entities).some((e) => e.fatal)) {
      const started = Date.now();
      const before = this.client.requestCount;
      report.entities.clients = this.cfg.syncClients
        ? await this.lock(() => this.entity('clients', () => this.syncClients()))
        : { ok: true, rows: 0, skipped: 'disabled' };
      let items = 0;
      for (let n = SUPPLY_ITEMS_CHUNK; n === SUPPLY_ITEMS_CHUNK;) {
        const res = await this.lock(() => this.entity('supply_items', () => this.syncSupplyItems(SUPPLY_ITEMS_CHUNK)));
        if (!res.ok) { report.entities.supply_items = res; break; }
        n = res.rows; items += n;
        report.entities.supply_items = { ok: true, rows: items };
      }
      report.duration_ms += Date.now() - started;
      report.poster_requests += this.client.requestCount - before;
      report.finished_at = new Date().toISOString();
    }
    return report;
  }

  /**
   * Refresh if the mirror is older than `maxAgeMinutes`. Never throws, never waits longer than
   * `maxWaitMs` (the caller then answers from what is there), and does not start a new attempt
   * more often than once a minute, so a failing Poster API cannot be hammered by read calls.
   */
  async ensureFresh(maxAgeMinutes: number, maxWaitMs = 20_000): Promise<void> {
    if (!this.client.configured || maxAgeMinutes <= 0) return;
    const at = this.syncedAt();
    if (at && Date.now() - Date.parse(at) < maxAgeMinutes * 60_000) return;
    if (Date.now() - this.lastAttemptAt < 60_000 && !this.refreshing) return;
    this.refreshing ??= this.run('quick').then(() => undefined)
      .catch((e) => { this.log(`auto-sync failed: ${(e as Error).message}`); })
      .finally(() => { this.refreshing = null; });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.refreshing, new Promise((r) => { timer = setTimeout(r, maxWaitMs); })]);
    clearTimeout(timer);
  }

  /** Walk history backwards window by window, releasing the lock between windows. */
  async backfill(): Promise<void> {
    if (this.backfillRunning || !this.client.configured) return;
    this.backfillRunning = true;
    try {
      let empty = 0;
      while (getMeta(this.db, 'tx_backfill_done') !== '1') {
        const more = await this.lock(async () => {
          const tz = this.timezone;
          const cursor = getMeta(this.db, 'tx_backfill_cursor') ?? addDays(today(tz), 1);
          const floor = this.cfg.syncStartDate || '2013-01-01';
          const to = addDays(cursor, -1);
          if (to < floor) return false;
          const from = maxDate(floor, addDays(to, -(TX_WINDOW_DAYS - 1)));
          const n = await this.syncTransactionRange(from, to);
          setMeta(this.db, 'tx_backfill_cursor', from);
          empty = n === 0 ? empty + 1 : 0;
          this.log(`backfill ${from}..${to}: ${n} checks`);
          // Without an explicit start date, half a year without a single check means "before opening".
          return !(from <= floor || (!this.cfg.syncStartDate && empty >= EMPTY_WINDOWS_TO_STOP));
        });
        if (!more) setMeta(this.db, 'tx_backfill_done', '1');
      }
      if (this.cfg.syncFinance && getMeta(this.db, 'fin_backfill_done') !== '1') {
        const res = await this.lock(() => this.entity('finance', () => this.syncFinance(true)));
        if (res.ok) setMeta(this.db, 'fin_backfill_done', '1');
      }
    } catch (e) {
      this.log(`backfill stopped: ${(e as Error).message}`);
    } finally {
      this.backfillRunning = false;
    }
  }

  // ------------------------------------------------------------------------------------ internals

  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async runLocked(scope: SyncScope): Promise<SyncReport> {
    const started = Date.now();
    const before = this.client.requestCount;
    const entities: Record<string, EntityResult> = {};
    const step = async (name: string, fn: () => Promise<number>, enabled = true) => {
      entities[name] = enabled ? await this.entity(name, fn) : { ok: true, rows: 0, skipped: 'disabled' };
      // A rejected token fails every call the same way: stop instead of hammering the API.
      if (entities[name].fatal) throw new AbortSync(entities[name].error);
    };

    try {
      await step('catalog', () => this.syncCatalog());
      await step('stock', () => this.syncStock());
      await step('transactions', () => this.syncTransactionsIncremental());
      await step('writeoffs', () => this.syncWriteoffs(), this.cfg.syncWriteoffs);
      await step('supplies', () => this.syncSupplies());
      await step('finance', () => this.syncFinance(false), this.cfg.syncFinance);
    } catch (e) {
      if (!(e instanceof AbortSync)) throw e;
    }

    return {
      scope,
      started_at: new Date(started).toISOString(),
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - started,
      poster_requests: this.client.requestCount - before,
      entities,
      backfill: {
        done: getMeta(this.db, 'tx_backfill_done') === '1',
        covered_from: getMeta(this.db, 'tx_backfill_cursor') ?? null,
      },
    };
  }

  private async entity(name: string, fn: () => Promise<number>): Promise<EntityResult> {
    const now = () => new Date().toISOString();
    this.db.prepare(`INSERT INTO sync_state(entity, status, last_run_at) VALUES(?, 'running', ?)
      ON CONFLICT(entity) DO UPDATE SET status = 'running', last_run_at = excluded.last_run_at`).run(name, now());
    try {
      const rows = await fn();
      this.db.prepare("UPDATE sync_state SET status = 'ok', error = NULL, rows = ?, last_ok_at = ? WHERE entity = ?")
        .run(rows, now(), name);
      return { ok: true, rows };
    } catch (e) {
      const message = this.client.redact((e as Error).message);
      this.db.prepare("UPDATE sync_state SET status = 'error', error = ? WHERE entity = ?").run(message, name);
      this.log(`sync ${name} failed: ${message}`);
      const fatal = e instanceof PosterError && AUTH_CODES.has(e.code);
      return { ok: false, rows: 0, error: message, ...(fatal ? { fatal } : {}) };
    }
  }

  // -- catalog ------------------------------------------------------------------------------------

  private async syncCatalog(): Promise<number> {
    const { db, client } = this;
    let rows = 0;

    const settings = await client.get<any>('settings.getAllSettings');
    if (settings?.timezones) setMeta(db, 'timezone', String(settings.timezones));
    if (settings?.company_name) setMeta(db, 'company_name', String(settings.company_name));
    const cur = settings?.currency;
    if (cur) {
      setMeta(db, 'currency', String(cur.currency_code_iso ?? cur.currency_code ?? ''));
      setMeta(db, 'currency_symbol', String(cur.currency_symbol ?? ''));
    }

    const spots = arr(await client.get('access.getSpots'));
    const storages = arr(await client.get('storage.getStorages'));
    const employees = arr(await client.get('access.getEmployees'));
    const categories = arr(await client.get('menu.getCategories'));
    const products = arr(await client.get('menu.getProducts'));
    const ingredients = arr(await client.get('menu.getIngredients'));

    const upSpot = upsert(db, 'spots', ['spot_id', 'name', 'address'], ['spot_id']);
    const upStorage = upsert(db, 'storages', ['storage_id', 'name', 'deleted'], ['storage_id']);
    const upEmp = upsert(db, 'employees', ['user_id', 'name', 'role_name', 'last_in'], ['user_id']);
    const upCat = upsert(db, 'categories', ['category_id', 'name', 'parent_id', 'hidden', 'level', 'tag'], ['category_id']);
    const upProd = upsert(db, 'products', ['product_id', 'name', 'category_id', 'category_name', 'type', 'weight_flag',
      'unit', 'cost_cents', 'price_cents', 'hidden', 'ingredient_id', 'removed', 'raw'], ['product_id']);
    const upMod = upsert(db, 'product_modifications', ['product_id', 'modification_id', 'name', 'cost_cents', 'price_cents'],
      ['product_id', 'modification_id']);
    const upPrice = upsert(db, 'product_prices', ['product_id', 'modification_id', 'spot_id', 'price_cents', 'visible'],
      ['product_id', 'modification_id', 'spot_id']);
    const upStruct = upsert(db, 'product_ingredients', ['product_id', 'structure_id', 'ingredient_id', 'ingredient_name',
      'structure_type', 'unit', 'brutto', 'netto', 'cost_cents'], ['product_id', 'structure_id']);
    const upIng = upsert(db, 'ingredients', ['ingredient_id', 'name', 'category_id', 'unit', 'weight', 'total_left',
      'limit_value', 'type', 'deleted'], ['ingredient_id']);

    db.transaction(() => {
      for (const s of spots) upSpot.run({ spot_id: num(s.spot_id), name: str(s.spot_name ?? s.name), address: str(s.spot_adress ?? s.address) });
      for (const s of storages) upStorage.run({ storage_id: num(s.storage_id), name: str(s.storage_name), deleted: num(s.delete) });
      for (const e of employees) upEmp.run({ user_id: num(e.user_id), name: str(e.name), role_name: str(e.role_name), last_in: str(e.last_in) });
      for (const c of categories) {
        upCat.run({ category_id: num(c.category_id), name: str(c.category_name), parent_id: intOrNull(c.parent_category),
          hidden: num(c.category_hidden), level: intOrNull(c.level), tag: str(c.category_tag) });
      }

      db.prepare('UPDATE products SET removed = 1').run();
      db.prepare('DELETE FROM product_modifications').run();
      db.prepare('DELETE FROM product_prices').run();
      db.prepare('DELETE FROM product_ingredients').run();
      for (const p of products) {
        const id = num(p.product_id);
        const prices: number[] = [];
        const addPrices = (modId: number, spotsArr: any[]) => {
          const seen = new Set<number>();
          let best: number | null = null;
          for (const sp of spotsArr) {
            const spotId = num(sp.spot_id);
            if (seen.has(spotId)) continue;
            seen.add(spotId);
            const price = cents(sp.price);
            const visible = num(sp.visible ?? 1);
            upPrice.run({ product_id: id, modification_id: modId, spot_id: spotId, price_cents: price, visible });
            if (visible && (best === null || price < best)) best = price;
          }
          if (best !== null) prices.push(best);
          return best;
        };
        const mods = arr(p.modifications);
        if (mods.length) {
          for (const m of mods) {
            const modId = num(m.modificator_id);
            const best = addPrices(modId, arr(m.spots));
            upMod.run({ product_id: id, modification_id: modId, name: str(m.modificator_name),
              cost_cents: cents(m.modificator_selfprice), price_cents: best });
          }
        } else if (arr(p.spots).length) {
          addPrices(0, arr(p.spots));
        } else if (p.price && typeof p.price === 'object') {
          addPrices(0, Object.entries(p.price).map(([spot_id, price]) => ({ spot_id, price, visible: 1 })));
        }
        for (const s of arr(p.ingredients)) {
          upStruct.run({ product_id: id, structure_id: num(s.structure_id), ingredient_id: num(s.ingredient_id),
            ingredient_name: str(s.ingredient_name), structure_type: num(s.structure_type), unit: str(s.structure_unit),
            brutto: num(s.structure_brutto), netto: num(s.structure_netto), cost_cents: cents(s.structure_selfprice) });
        }
        upProd.run({
          product_id: id, name: str(p.product_name), category_id: intOrNull(p.menu_category_id),
          category_name: str(p.category_name), type: num(p.type), weight_flag: num(p.weight_flag), unit: str(p.unit),
          cost_cents: cents(p.cost), price_cents: prices.length ? Math.min(...prices) : null,
          hidden: num(p.hidden), ingredient_id: intOrNull(p.ingredient_id), removed: 0, raw: JSON.stringify(p),
        });
      }

      for (const i of ingredients) {
        upIng.run({ ingredient_id: num(i.ingredient_id), name: str(i.ingredient_name), category_id: intOrNull(i.category_id),
          unit: str(i.ingredient_unit), weight: num(i.ingredient_weight), total_left: num(i.ingredient_left),
          limit_value: num(i.limit_value), type: num(i.ingredients_type), deleted: num(i.delete) });
      }
    })();
    rows = spots.length + storages.length + employees.length + categories.length + products.length + ingredients.length;
    return rows;
  }

  // -- stock --------------------------------------------------------------------------------------

  private async syncStock(): Promise<number> {
    const { db, client } = this;
    const storages = db.prepare('SELECT storage_id FROM storages WHERE deleted = 0').all() as Array<{ storage_id: number }>;
    const date = today(this.timezone);
    const all: any[] = [];
    for (const { storage_id } of storages) {
      const rows = arr(await client.get('storage.getStorageLeftovers', { storage_id, zero_leftovers: 'true' }));
      for (const r of rows) all.push({ storage_id, r });
    }
    const ins = db.prepare(`INSERT OR REPLACE INTO stock (storage_id, ingredient_id, name, unit, item_type, qty, sum_cents,
      prime_cost_cents, limit_value, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const daily = db.prepare('INSERT OR REPLACE INTO stock_daily (date, storage_id, ingredient_id, qty, sum_cents) VALUES (?, ?, ?, ?, ?)');
    db.transaction(() => {
      db.prepare('DELETE FROM stock').run();
      for (const { storage_id, r } of all) {
        const qty = num(r.storage_ingredient_left ?? r.ingredient_left);
        const sum = cents(r.storage_ingredient_sum);
        ins.run(storage_id, num(r.ingredient_id), str(r.ingredient_name), str(r.ingredient_unit), num(r.ingredients_type),
          qty, sum, cents(r.prime_cost), num(r.limit_value), num(r.hidden));
        if (qty !== 0) daily.run(date, storage_id, num(r.ingredient_id), qty, sum);
      }
    })();
    return all.length;
  }

  // -- transactions -------------------------------------------------------------------------------

  private async syncTransactionsIncremental(): Promise<number> {
    const tz = this.timezone;
    const now = today(tz);
    const through = getMeta(this.db, 'tx_synced_through');
    const trailingStart = addDays(now, -this.cfg.syncTrailingDays);
    // Re-read the trailing days (checks get closed, edited or removed later) plus any gap since the last run.
    const from = through ? minDate(addDays(through, -this.cfg.syncTrailingDays), trailingStart) : trailingStart;
    let total = 0;
    for (const w of windowsDesc(from, now, TX_WINDOW_DAYS).reverse()) {
      total += await this.syncTransactionRange(w.from, w.to);
      setMeta(this.db, 'tx_synced_through', w.to);
    }
    if (!getMeta(this.db, 'tx_backfill_cursor')) setMeta(this.db, 'tx_backfill_cursor', from);
    return total;
  }

  /** Fetch checks closed/opened in [from, to] and their lines. Returns the number of checks seen. */
  async syncTransactionRange(from: string, to: string): Promise<number> {
    const list = await this.fetchTransactions(from, to);
    if (!list.length) return 0;
    const { db } = this;
    const tz = this.timezone;

    const existing = new Map<number, { status: number; payed: number; close: number; lines: number }>();
    const sel = db.prepare(`SELECT transaction_id AS id, status, payed_sum_cents AS payed, date_close_ms AS close,
      lines_synced AS lines FROM transactions WHERE transaction_id = ?`);
    const up = upsert(db, 'transactions', ['transaction_id', 'status', 'date_start_ms', 'date_close_ms', 'close_date',
      'close_time', 'close_hour', 'close_weekday', 'open_date', 'open_hour', 'spot_id', 'table_id', 'table_name', 'user_id',
      'waiter_name', 'client_id', 'guests_count', 'service_mode', 'pay_type', 'reason', 'comment', 'discount', 'sum_cents',
      'payed_sum_cents', 'payed_cash_cents', 'payed_card_cents', 'payed_bonus_cents', 'payed_cert_cents',
      'payed_third_party_cents', 'tip_cents', 'round_cents', 'profit_cents', 'raw'], ['transaction_id']);

    const needLines: number[] = [];
    db.transaction(() => {
      for (const t of list) {
        const id = num(t.transaction_id);
        const prev = sel.get(id) as any;
        if (prev) existing.set(id, prev);
        const startMs = num(t.date_start);
        const closeMs = num(t.date_close);
        const open = startMs ? localParts(startMs, tz) : null;
        const close = closeMs ? localParts(closeMs, tz) : null;
        const status = num(t.status);
        const payed = cents(t.payed_sum);
        up.run({
          transaction_id: id, status, date_start_ms: startMs || null, date_close_ms: closeMs || null,
          close_date: close?.date ?? null, close_time: close?.time ?? null, close_hour: close?.hour ?? null,
          close_weekday: close?.weekday ?? null, open_date: open?.date ?? null, open_hour: open?.hour ?? null,
          spot_id: intOrNull(t.spot_id), table_id: intOrNull(t.table_id), table_name: str(t.table_name),
          user_id: intOrNull(t.user_id), waiter_name: str(t.name), client_id: intOrNull(t.client_id),
          guests_count: intOrNull(t.guests_count), service_mode: intOrNull(t.service_mode), pay_type: intOrNull(t.pay_type),
          reason: str(t.reason), comment: str(t.transaction_comment), discount: num(t.discount),
          sum_cents: cents(t.sum), payed_sum_cents: payed, payed_cash_cents: cents(t.payed_cash),
          payed_card_cents: cents(t.payed_card), payed_bonus_cents: cents(t.payed_bonus), payed_cert_cents: cents(t.payed_cert),
          payed_third_party_cents: cents(t.payed_third_party), tip_cents: cents(t.tip_sum), round_cents: cents(t.round_sum),
          profit_cents: cents(t.total_profit), raw: JSON.stringify(t),
        });
        if (status === 2 && (!prev || !prev.lines || prev.status !== 2 || prev.payed !== payed || prev.close !== closeMs)) {
          needLines.push(id);
        }
      }
    })();

    if (needLines.length) await this.syncLines(needLines);
    return list.length;
  }

  private async fetchTransactions(from: string, to: string): Promise<any[]> {
    const byId = new Map<string, any>();
    const page = async (nextTr?: string) => arr(await this.client.get('dash.getTransactions', {
      dateFrom: ymd(from), dateTo: ymd(to), status: 0, include_products: 'false', next_tr: nextTr,
    }));
    try {
      let batch = await page();
      // Page size of next_tr is undocumented: keep asking until a page brings nothing new.
      for (let guard = 0; batch.length && guard < 10_000; guard++) {
        let fresh = 0;
        for (const t of batch) {
          const id = String(t.transaction_id);
          if (!byId.has(id)) { byId.set(id, t); fresh++; }
        }
        if (!fresh) break;
        batch = await page(String(batch[batch.length - 1].transaction_id));
      }
    } catch (e) {
      // Error 52: "The date range must be no more than 3 days" — narrow the window and retry.
      if (e instanceof PosterError && e.code === 52 && diffDays(from, to) >= 3) {
        const out: any[] = [];
        for (const w of windowsDesc(from, to, 3)) out.push(...await this.fetchTransactions(w.from, w.to));
        return out;
      }
      throw e;
    }
    return [...byId.values()];
  }

  private async syncLines(ids: number[]): Promise<void> {
    const { db } = this;
    const del = db.prepare('DELETE FROM transaction_products WHERE transaction_id = ?');
    const delTags = db.prepare('DELETE FROM line_tags WHERE line_id IN (SELECT line_id FROM transaction_products WHERE transaction_id = ?)');
    const ins = db.prepare(`INSERT INTO transaction_products (transaction_id, product_id, modification_id, product_name,
      modificator_name, category_id, weight_flag, qty, product_sum_cents, payed_sum_cents, discount, cost_cents,
      profit_cents, time_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const mark = db.prepare('UPDATE transactions SET lines_synced = 1 WHERE transaction_id = ?');

    const store = (batchIds: number[], lines: any[]) => {
      db.transaction(() => {
        for (const id of batchIds) { delTags.run(id); del.run(id); }
        for (const l of lines) {
          ins.run(num(l.transaction_id), intOrNull(l.product_id), str(l.modification_id), str(l.product_name),
            cleanName(l.modificator_name), intOrNull(l.category_id), num(l.weight_flag), num(l.num),
            moneyAuto(l.product_sum), moneyAuto(l.payed_sum), num(l.discount), moneyAuto(l.product_cost),
            moneyAuto(l.product_profit), intOrNull(l.time));
        }
        for (const id of batchIds) mark.run(id);
      })();
      applyTags(db, { transactionIds: batchIds });
    };

    const one = async (id: number): Promise<any[]> =>
      arr(await this.client.get('dash.getTransactionProducts', { transaction_id: id })).map((l) => ({ ...l, transaction_id: id }));

    // A transient failure of the bulk method must not degrade the whole process: decided per call.
    let bulkBroken = false;
    for (const batch of chunk(ids, LINE_BATCH)) {
      let lines: any[] = [];
      if (!bulkBroken && batch.length > 1) {
        try {
          lines = arr(await this.client.get('dash.getTransactionsProducts', { transactions_id: batch.join(',') }));
        } catch (e) {
          if (e instanceof PosterError && AUTH_CODES.has(e.code)) throw e;
          bulkBroken = true;
          this.log(`bulk line fetch failed (${(e as Error).message}); using per-check requests for this range`);
        }
      }
      // Trust the bulk answer only for the checks it actually covers; ask for the others one by one,
      // so a partial response can never mark a check as complete with no lines.
      const wanted = new Set(batch);
      lines = lines.filter((l) => wanted.has(num(l.transaction_id)));
      const covered = new Set(lines.map((l) => num(l.transaction_id)));
      for (const id of batch) if (!covered.has(id)) lines.push(...await one(id));
      store(batch, lines);
    }
  }

  // -- storage movements --------------------------------------------------------------------------

  private async syncWriteoffs(): Promise<number> {
    const { db } = this;
    const tz = this.timezone;
    const now = today(tz);
    const through = getMeta(db, 'wo_synced_through');
    const from = through ? addDays(through, -this.cfg.syncTrailingDays) : addDays(now, -WRITEOFF_HISTORY_DAYS);
    const up = upsert(db, 'writeoffs', ['write_off_id', 'transaction_id', 'storage_id', 'ingredient_id', 'product_id', 'qty',
      'unit', 'cost_cents', 'type', 'time_ms', 'date'], ['write_off_id']);
    let total = 0;
    const load = async (wFrom: string, wTo: string): Promise<void> => {
      let rows: any[];
      try {
        rows = arr(await this.client.get('storage.getIngredientWriteOff', { dateFrom: ymd(wFrom), dateTo: ymd(wTo) }));
      } catch (e) {
        if (e instanceof PosterError && e.code === 52 && diffDays(wFrom, wTo) >= 3) {
          for (const w of windowsDesc(wFrom, wTo, 3).reverse()) await load(w.from, w.to);
          return;
        }
        throw e;
      }
      db.transaction(() => {
        for (const r of rows) {
          const ms = num(r.time);
          up.run({ write_off_id: num(r.write_off_id), transaction_id: intOrNull(r.transaction_id), storage_id: intOrNull(r.storage_id),
            ingredient_id: intOrNull(r.ingredient_id), product_id: intOrNull(r.product_id), qty: writeoffQty(r.weight, r.unit), unit: str(r.unit),
            cost_cents: cents(r.cost), type: intOrNull(r.type), time_ms: ms || null,
            date: ms ? localParts(ms, tz).date : str(r.date)?.slice(0, 10) ?? null });
        }
      })();
      total += rows.length;
    };
    for (const w of windowsDesc(from, now, 7).reverse()) {
      await load(w.from, w.to);
      setMeta(db, 'wo_synced_through', w.to);
    }
    return total;
  }

  private async syncSupplies(): Promise<number> {
    const { db, client } = this;
    const supplies = arr(await client.get('storage.getSupplies'));
    const up = db.prepare(`INSERT INTO supplies (supply_id, storage_id, supplier_id, supplier_name, date, sum_cents, comment, deleted)
      VALUES (@supply_id, @storage_id, @supplier_id, @supplier_name, @date, @sum_cents, @comment, @deleted)
      ON CONFLICT(supply_id) DO UPDATE SET storage_id = excluded.storage_id, supplier_id = excluded.supplier_id,
        supplier_name = excluded.supplier_name, date = excluded.date, comment = excluded.comment, deleted = excluded.deleted,
        items_synced = CASE WHEN supplies.sum_cents = excluded.sum_cents THEN supplies.items_synced ELSE 0 END,
        sum_cents = excluded.sum_cents`);
    db.transaction(() => {
      for (const s of supplies) {
        up.run({ supply_id: num(s.supply_id), storage_id: intOrNull(s.storage_id), supplier_id: intOrNull(s.supplier_id),
          supplier_name: str(s.supplier_name), date: str(s.date), sum_cents: cents(s.supply_sum),
          comment: str(s.supply_comment), deleted: num(s.delete) });
      }
    })();
    // Newest supplies first; a full pass drains the rest in chunks (see run()).
    await this.syncSupplyItems(SUPPLY_ITEMS_CHUNK);

    const wastes = arr(await client.get('storage.getWastes', { dateFrom: '20130101', dateTo: ymd(today(this.timezone)), '1c_id': 'true' }));
    const upWaste = upsert(db, 'wastes', ['waste_id', 'storage_id', 'user_id', 'date', 'sum_cents', 'reason_name', 'deleted'], ['waste_id']);
    db.transaction(() => {
      for (const w of wastes) {
        upWaste.run({ waste_id: num(w.waste_id), storage_id: intOrNull(w.storage_id), user_id: intOrNull(w.user_id),
          date: str(w.date), sum_cents: cents(w.total_sum), reason_name: str(w.reason_name), deleted: num(w.delete) });
      }
    })();
    return supplies.length + wastes.length;
  }

  /** Load line items for up to `max` supplies that do not have them yet. Returns how many were loaded. */
  private async syncSupplyItems(max: number): Promise<number> {
    const { db, client } = this;
    const pending = db.prepare('SELECT supply_id FROM supplies WHERE items_synced = 0 AND deleted = 0 ORDER BY date DESC LIMIT ?')
      .all(max) as Array<{ supply_id: number }>;
    const ins = db.prepare('INSERT INTO supply_items (supply_id, ingredient_id, name, unit, qty, sum_cents) VALUES (?, ?, ?, ?, ?, ?)');
    for (const { supply_id } of pending) {
      const items = arr(await client.get('storage.getSupplyIngredients', { supply_id }));
      db.transaction(() => {
        db.prepare('DELETE FROM supply_items WHERE supply_id = ?').run(supply_id);
        for (const i of items) {
          ins.run(supply_id, intOrNull(i.ingredient_id), str(i.ingredient_name), str(i.ingredient_unit),
            num(i.supply_ingredient_num), cents(i.supply_ingredient_sum));
        }
        db.prepare('UPDATE supplies SET items_synced = 1 WHERE supply_id = ?').run(supply_id);
      })();
    }
    return pending.length;
  }

  // -- clients & finance --------------------------------------------------------------------------

  private async syncClients(): Promise<number> {
    const { db, client } = this;
    const up = upsert(db, 'clients', ['client_id', 'firstname', 'lastname', 'phone', 'email', 'birthday', 'group_id',
      'group_name', 'discount_per', 'bonus_cents', 'total_payed_cents', 'date_activated', 'comment', 'deleted'], ['client_id']);
    const PAGE = 1000;
    let total = 0;
    for (let offset = 0; offset < 1_000_000; offset += PAGE) {
      const rows = arr(await client.get('clients.getClients', { num: PAGE, offset, order_by: 'client_id', sort: 'asc' }));
      db.transaction(() => {
        for (const c of rows) {
          up.run({ client_id: num(c.client_id), firstname: str(c.firstname), lastname: str(c.lastname), phone: str(c.phone),
            email: str(c.email), birthday: str(c.birthday), group_id: intOrNull(c.client_groups_id),
            group_name: str(c.client_groups_name), discount_per: num(c.discount_per), bonus_cents: cents(c.bonus),
            total_payed_cents: cents(c.total_payed_sum), date_activated: str(c.date_activale), comment: str(c.comment),
            deleted: num(c.delete) });
        }
      })();
      total += rows.length;
      if (rows.length < PAGE) break;
    }
    return total;
  }

  private async syncFinance(fullHistory: boolean): Promise<number> {
    const { db, client } = this;
    const accounts = arr(await client.get('finance.getAccounts'));
    const categories = arr(await client.get('finance.getCategories'));
    const upAcc = upsert(db, 'finance_accounts', ['account_id', 'name', 'type', 'balance_cents', 'currency'], ['account_id']);
    const upCat = upsert(db, 'finance_categories', ['category_id', 'name', 'parent_id', 'deleted'], ['category_id']);
    const upTx = upsert(db, 'finance_transactions', ['transaction_id', 'account_id', 'category_id', 'category_name', 'type',
      'amount_cents', 'date', 'comment', 'user_id', 'deleted'], ['transaction_id']);
    db.transaction(() => {
      for (const a of accounts) {
        upAcc.run({ account_id: num(a.account_id), name: str(a.name), type: intOrNull(a.type), balance_cents: cents(a.balance),
          currency: str(a.currency_code_iso) });
      }
      for (const c of categories) {
        upCat.run({ category_id: num(c.category_id), name: str(c.name), parent_id: intOrNull(c.parent_id), deleted: num(c.delete) });
      }
    })();

    const now = today(this.timezone);
    const first = (db.prepare('SELECT MIN(close_date) AS d FROM transactions').get() as { d: string | null }).d;
    const from = fullHistory ? (this.cfg.syncStartDate || first || addDays(now, -35)) : addDays(now, -35);
    let total = accounts.length + categories.length;
    for (const w of windowsDesc(from, now, 31)) {
      const rows = arr(await client.get('finance.getTransactions', { dateFrom: ymd(w.from), dateTo: ymd(w.to), timezone: 'client' }));
      db.transaction(() => {
        for (const t of rows) {
          upTx.run({ transaction_id: num(t.transaction_id), account_id: intOrNull(t.account_id), category_id: intOrNull(t.category_id),
            category_name: str(t.category_name), type: intOrNull(t.type), amount_cents: cents(t.amount), date: str(t.date),
            comment: str(t.comment), user_id: intOrNull(t.user_id), deleted: num(t.delete) });
        }
      })();
      total += rows.length;
    }
    return total;
  }
}

class AbortSync extends Error {}

/**
 * Poster reports write-offs of kg / l ingredients in grams / millilitres while labelling them "kg" / "l"
 * (verified on a live account: supplies − stock = Σ write-offs / 1000). Stock and supplies are in kg / l,
 * so write-offs are normalised to the same unit here. Pieces are left as they are.
 */
export function writeoffQty(weight: unknown, unit: unknown): number {
  const q = num(weight);
  return unit === 'kg' || unit === 'l' ? q / 1000 : q;
}

/** Poster leaves HTML entities in modifier names ("Габа Шен г. &times 7"). */
function cleanName(v: unknown): string | null {
  const s = str(v);
  return s === null ? null : s.replace(/&times;?/g, '×').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
}
