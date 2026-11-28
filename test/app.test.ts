import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadConfig } from '../src/config.js';
import { gramsOf } from '../src/db.js';
import { writeoffQty } from '../src/sync.js';
import { createHttpApp } from '../src/http.js';
import { type FetchLike, PosterClient, flattenForm } from '../src/poster/client.js';
import { TelegramBot } from '../src/writes/telegram.js';
import { type App, createApp } from '../src/server.js';
import { ToolError, callTool, resolvePeriod, weekStart } from '../src/tools/core.js';
import { addDays, localParts, localToMs, moneyAuto, windowsDesc } from '../src/util.js';
import { EVENT_OFFSET, TOKEN, TZ, type Fake, fakePoster } from './fake-poster.js';

function makeApp(env: Record<string, string> = {}, fake: Fake = fakePoster()): { app: App; fake: Fake } {
  const cfg = loadConfig({ DB_PATH: ':memory:', POSTER_TOKEN: TOKEN, STALE_MINUTES: '0', SYNC_START_DATE: addDays(fake.data.now, -60), ...env });
  const client = new PosterClient({ token: TOKEN, fetch: fake.fetch, minIntervalMs: 0, maxRetries: 0 });
  return { app: createApp(cfg, { client }), fake };
}
const run = (app: App, name: string, args: unknown = {}) =>
  callTool(app.tools.find((t) => t.name === name)!, args, app.ctx) as Promise<any>;

describe('util', () => {
  it('converts wall clock <-> epoch across DST', () => {
    for (const local of ['2026-01-15 10:30:00', '2026-07-15 23:05:00', '2026-03-29 12:00:00', '2026-10-25 12:00:00']) {
      assert.equal(localParts(localToMs(local, TZ), TZ).datetime, local);
    }
    assert.equal(localParts(Date.UTC(2026, 10, 14, 22, 30), TZ).date, '2026-11-15'); // past midnight in Kyiv
    assert.equal(localParts(Date.UTC(2026, 10, 15, 12), TZ).weekday, 7); // Sunday
  });
  it('normalises money and windows', () => {
    assert.equal(moneyAuto('252.00'), 25200);
    assert.equal(moneyAuto('45000'), 45000);
    assert.equal(moneyAuto(4536), 4536);
    assert.deepEqual(windowsDesc('2026-01-01', '2026-01-05', 3), [{ from: '2026-01-03', to: '2026-01-05' }, { from: '2026-01-01', to: '2026-01-02' }]);
    assert.equal(weekStart('2026-11-14'), '2026-11-09');
    assert.deepEqual(resolvePeriod({ date_from: '2026-01-01', date_to: '2026-01-31' }, TZ), { from: '2026-01-01', to: '2026-01-31' });
    assert.deepEqual(flattenForm({ a: { b: 1 }, c: [{ d: 2 }] }), { 'a[b]': '1', 'c[0][d]': '2' });
    assert.deepEqual(['25г', ' 10 г.', '0,5 кг', '100g', 'Кокосове Молоко', 'Габа Шен г. × 7', null].map(gramsOf), [25, 10, 500, 100, null, null, null]);
    assert.deepEqual([writeoffQty(10, 'kg'), writeoffQty('250', 'l'), writeoffQty(3, 'p')], [0.01, 0.25, 3]);
  });
});

describe('sync + analytics', () => {
  let app: App; let fake: Fake;
  before(async () => {
    ({ app, fake } = makeApp());
    const report = await app.ctx.sync.run('full');
    for (const [name, e] of Object.entries(report.entities)) assert.ok(e.ok, `${name}: ${e.error}`);
    await app.ctx.sync.backfill();
  });
  after(() => app.close());

  it('mirrors the whole history, pages through next_tr and is idempotent', async () => {
    const st = app.ctx.sync.status();
    assert.equal(st.timezone, TZ);
    assert.equal(st.currency, 'UAH');
    assert.equal(st.sales_data.checks, 78);
    assert.equal(st.history_backfill.done, true);
    assert.ok(fake.calls.some((c) => c.method === 'dash.getTransactions' && c.params.next_tr));
    const lines = () => (app.ctx.db.prepare('SELECT COUNT(*) AS n FROM transaction_products').get() as { n: number }).n;
    const n = lines();
    const lineCalls = fake.calls.filter((c) => c.method === 'dash.getTransactionsProducts').length;
    await app.ctx.sync.run('quick');
    assert.equal(lines(), n);
    assert.equal(app.ctx.sync.status().sales_data.checks, 78);
    assert.equal(fake.calls.filter((c) => c.method === 'dash.getTransactionsProducts').length, lineCalls, 'unchanged checks are not re-fetched');
  });

  it('sales: totals, hours, lines and freshness metadata', async () => {
    const all = await run(app, 'sales', { period: 'all' });
    assert.ok(all.synced_at);
    assert.equal(all.totals.revenue, 24500);
    assert.equal(all.totals.checks, 78);
    assert.equal(all.totals.avg_check, 314.1);

    const mornings = await run(app, 'sales', { period: 'all', hour_from: 8, hour_to: 11 });
    assert.deepEqual([mornings.totals.revenue, mornings.totals.checks], [8750, 35]);

    const byHour = await run(app, 'sales', { period: 'all', group_by: ['hour'] });
    assert.deepEqual(byHour.rows.map((r: any) => r.hour), [10, 15, 18, 19]);
    assert.equal(byHour.rows[0].revenue_per_day, 250);

    const weight = await run(app, 'sales', { period: 'all', weight_only: true, group_by: ['product'] });
    assert.equal(weight.based_on, 'lines');
    assert.deepEqual([weight.totals.revenue, weight.totals.qty], [8200, 2.05]);
    assert.equal(weight.rows[0].margin_pct, 62.5);

    const cat = await run(app, 'sales', { period: 'all', group_by: ['category'], category: 'улун' });
    assert.equal(cat.rows.length, 1);
    assert.equal(cat.rows[0].revenue, 10000);
    await assert.rejects(run(app, 'sales', { group_by: ['nope'] }), ToolError);
    await assert.rejects(run(app, 'sales', { bogus: 1 }), /Invalid arguments/);
  });

  it('tag rules drive custom dimensions', async () => {
    await assert.rejects(run(app, 'sales', { period: 'all', group_by: ['tag:format'] }), /Unknown tag dimension/);
    const preview = await run(app, 'tag_rule_save', { dimension: 'format', value: 'графин', field: 'modificator_name', pattern: 'ГРАФИН', preview: true });
    assert.equal(preview.matches[0].lines, 35);
    await run(app, 'tag_rule_save', { dimension: 'format', value: 'графин', field: 'modificator_name', pattern: 'ГРАФИН' });
    const saved = await run(app, 'tag_rule_save', { dimension: 'format', value: 'пін-ча', field: 'modificator_name', pattern: 'пін' });
    assert.deepEqual(saved.values, [{ value: 'графин', lines: 35 }, { value: 'пін-ча', lines: 5 }]);
    const res = await run(app, 'sales', { period: 'all', group_by: ['tag:format'] });
    const by = Object.fromEntries(res.rows.map((r: any) => [r.format, r.revenue]));
    assert.deepEqual(by, { 'графин': 8750, 'пін-ча': 1250, '(untagged)': 14500 });
    const only = await run(app, 'sales', { period: 'all', tags: { format: 'пін-ча' } });
    assert.equal(only.totals.checks, 5);
    const rules = await run(app, 'tag_rules', {});
    assert.equal(rules.coverage.format.untagged_examples.length, 2);
  });

  it('compare_periods', async () => {
    const now = fake.data.now;
    const res = await run(app, 'compare_periods', {
      a_from: addDays(now, -7), a_to: addDays(now, -1), b_from: addDays(now, -14), b_to: addDays(now, -8), group_by: 'product',
    });
    // B contains the tasting (5 × 250) and two of the loose-tea follow-ups… A contains one follow-up day.
    assert.equal(res.totals.revenue.a, 7 * 630 + 400);
    assert.equal(res.totals.revenue.b, 7 * 630 + 1250 + 800);
    assert.equal(res.breakdown[0]['product'], 'Да Хун Пао');
    const preset = await run(app, 'compare_periods', { preset: 'month_over_month' });
    assert.equal(preset.a.to < preset.a.from, false);
  });

  it('product_margin and stock', async () => {
    const m = await run(app, 'product_margin', { period: 'all', sort_by: 'name' });
    const dhp = m.items.find((i: any) => i.product === 'Да Хун Пао');
    assert.deepEqual([dhp.price, dhp.cost, dhp.margin_pct, dhp.food_cost_pct], [250, 50, 80, 20]);
    assert.equal(dhp.period.qty, 40);
    assert.equal(m.items.find((i: any) => i.product === 'Матча лате').cost_missing, true);

    const s = await run(app, 'stock', {});
    const puer = s.items.find((i: any) => i.name === 'Шу Пуер 2015');
    assert.equal(puer.used_in_window, 1.8);
    assert.equal(puer.days_left, 50);
    assert.equal(puer.last_supply, addDays(fake.data.now, -20));
    assert.equal(s.items.find((i: any) => i.ingredient_id === 100).status, 'low');
    assert.equal(s.items.some((i: any) => i.name === 'Тістечко'), false, 'idle zero-stock items are hidden');
    assert.equal((await run(app, 'stock', { only_attention: true })).items.length, 1);
  });

  it('event_report: uplift, follow-up and fee scenarios', async () => {
    const d = fake.data.eventDate;
    const saved = await run(app, 'event_save', { name: 'Дегустація улунів', host: 'Майстер Лі', starts_at: `${d} 18:00`, ends_at: `${d} 21:00`, ticket_revenue: 500 });
    const { events: [r] } = await run(app, 'event_report', { event_id: saved.saved.event_id });
    assert.deepEqual([r.during_event.revenue, r.during_event.checks], [1630, 6]);
    assert.equal(r.baseline.avg_revenue, 380);
    assert.equal(r.uplift.revenue, 1250);
    assert.equal(r.followup_sales.after.revenue, 2600);
    assert.equal(r.followup_sales.before.revenue, 1400);
    assert.equal(r.followup_sales.change.revenue, 1200);
    assert.equal(r.followup_sales.by_event_attendees.clients_identified, 2);
    assert.equal(r.followup_sales.by_event_attendees.followup_item_revenue, 1800);
    assert.equal(r.host_fee_scenarios.bases.uplift_plus_followup_growth, 1250 + 500 + 1200);
    assert.equal(r.host_fee_scenarios.table.find((t: any) => t.percent === 20).of_event_revenue, 426);
    assert.equal(EVENT_OFFSET > 7, true);
    assert.equal((await run(app, 'event_list', {})).events.length, 1);
    await run(app, 'event_delete', { event_id: saved.saved.event_id });
    assert.equal((await run(app, 'event_report', {})).events.length, 0);
  });

  it('other reports run on the same data', async () => {
    const abc = await run(app, 'abc_analysis', { period: 'all' });
    assert.equal(abc.rows[0].class, 'A');
    const cust = await run(app, 'customers', { period: 'all' });
    assert.equal(cust.clients.active, 2);
    assert.equal(cust.top_clients[0].name, 'Ірина К');
    const fin = await run(app, 'finance_report', { period: 'all' });
    assert.deepEqual([fin.totals.expenses, fin.expenses[0].category], [30000, 'Оренда']);
    const ch = await run(app, 'checks', { period: 'all', order_by: 'largest', limit: 1 });
    assert.equal(ch.checks[0].paid, 400);
    const removed = await run(app, 'checks', { period: 'all', status: 'removed' });
    assert.equal(removed.checks.length, 1);
    const pairs = await run(app, 'basket_pairs', { period: 'all', min_checks: 1 });
    assert.equal(pairs.pairs[0].checks_together, 35);
    const unsold = await run(app, 'unsold_products', {});
    assert.deepEqual(unsold.items.map((i: any) => i.product), ['Матча лате']);
    const found = await run(app, 'find', { search: 'пуер', in: ['products', 'clients'] });
    assert.equal(found.products[0].product_id, 2);
  });

  it('query is read-only', async () => {
    const ok = await run(app, 'query', { sql: 'SELECT COUNT(*) AS n, SUM(revenue) AS r FROM v_sales WHERE hour < ?', params: [12] });
    assert.deepEqual(ok.rows[0], { n: 35, r: 8750 });
    const fn = await run(app, 'query', { sql: "SELECT replace(name, 'а', 'a') AS n FROM categories WHERE rx('ДЕСЕРТ', name)" });
    assert.equal(fn.row_count, 1);
    assert.deepEqual((await run(app, 'query', { sql: "SELECT grams('25г') AS g, grams('графин') AS n" })).rows[0], { g: 25, n: null });
    for (const sql of ['DELETE FROM transactions', 'SELECT 1; DROP TABLE events', "ATTACH 'x.db' AS x", 'PRAGMA writable_schema = 1',
      'WITH x AS (SELECT 1) INSERT INTO events(name, starts_at, ends_at) VALUES (1, 2, 3)']) {
      await assert.rejects(run(app, 'query', { sql }), ToolError, sql);
    }
    assert.equal((await run(app, 'schema')).row_counts.transactions, 79);
    assert.equal((await run(app, 'query', { sql: 'SELECT * FROM transactions', limit: 5 })).truncated, true);
  });
});

describe('production paths', () => {
  it('a partial bulk answer never leaves checks without lines', async () => {
    const { app, fake } = makeApp({}, fakePoster({ bulkOnlyFirst: true }));
    await app.ctx.sync.run('quick');
    await app.ctx.sync.backfill();
    const all = await run(app, 'sales', { period: 'all', group_by: ['product'] });
    assert.equal(all.totals.revenue, 24500);
    const empty = app.ctx.db.prepare(`SELECT COUNT(*) AS n FROM transactions t WHERE status = 2
      AND NOT EXISTS (SELECT 1 FROM transaction_products l WHERE l.transaction_id = t.transaction_id)`).get() as { n: number };
    assert.equal(empty.n, 0);
    assert.ok(fake.calls.some((c) => c.method === 'dash.getTransactionProducts'));
    app.close();
  });

  it('stale data is refreshed before a read, but a failing API is not hammered', async () => {
    const good = makeApp({ STALE_MINUTES: '20' });
    const first = await run(good.app, 'sales', { period: 'yesterday' });
    assert.equal(first.totals.revenue, 630, 'first read triggers the initial sync by itself');
    const n = good.fake.calls.length;
    await run(good.app, 'sales', { period: 'yesterday' });
    assert.equal(good.fake.calls.length, n, 'fresh data: no extra requests');
    good.app.close();

    const bad = makeApp({ STALE_MINUTES: '20' }, fakePoster({ failTransactions: true }));
    const res = await run(bad.app, 'sales', {});
    assert.match(res.warning, /No data synced/);
    assert.equal(bad.app.ctx.sync.status().entities.find((e: any) => e.entity === 'transactions').status, 'error');
    const attempts = () => bad.fake.calls.filter((c) => c.method === 'dash.getTransactions').length;
    const before = attempts();
    for (let i = 0; i < 5; i++) await run(bad.app, 'sales', {});
    assert.equal(attempts(), before, 'no new sync attempts within the throttle window');
    bad.app.close();
  });

  it('the query tool runs on a connection that cannot write (file DB)', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'poster-mcp-')), 'db.sqlite');
    const fake = fakePoster();
    const cfg = loadConfig({ DB_PATH: file, POSTER_TOKEN: TOKEN, STALE_MINUTES: '0', SYNC_START_DATE: addDays(fake.data.now, -60) });
    const app = createApp(cfg, { client: new PosterClient({ token: TOKEN, fetch: fake.fetch, minIntervalMs: 0, maxRetries: 0 }) });
    assert.notEqual(app.ctx.ro, app.ctx.db);
    await app.ctx.sync.run('quick'); // written after the read-only connection was opened
    assert.equal((await run(app, 'query', { sql: 'SELECT COUNT(*) AS n FROM transactions' })).rows[0].n > 0, true);
    await assert.rejects(run(app, 'query', {
      sql: "WITH x AS (SELECT 1) INSERT INTO events(name, starts_at, ends_at) SELECT 'x', 'a', 'b' FROM x RETURNING event_id",
    }), ToolError);
    assert.throws(() => app.ctx.ro.prepare("INSERT INTO events(name, starts_at, ends_at) VALUES ('x', 'a', 'b')").run(), /readonly/);
    assert.throws(() => app.ctx.ro.exec('CREATE TABLE hack (a)'), /readonly/);
    assert.equal((app.ctx.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n, 0);
    await run(app, 'event_save', { name: 'e', starts_at: '2026-01-01 10:00', ends_at: '2026-01-01 12:00' });
    assert.equal((await run(app, 'event_list', {})).events.length, 1, 'local writes are visible to the read-only connection');
    app.close();
    fs.rmSync(path.dirname(file), { recursive: true });
  });
});

describe('writes', () => {
  const OWNER = 4242;
  const BOT = '123456:bot-secret-token';
  function fakeTelegram() {
    const calls: Array<{ method: string; body: any }> = [];
    let nextId = 500;
    const fetch: FetchLike = async (url, init) => {
      assert.ok(url.includes(`/bot${BOT}/`));
      const method = url.split('/').pop()!;
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ method, body });
      const result = method === 'sendMessage' ? { message_id: nextId++ } : method === 'getUpdates' ? [] : true;
      return new Response(JSON.stringify({ ok: true, result }));
    };
    return { calls, bot: new TelegramBot(BOT, { fetch }) };
  }
  async function writesApp(env: Record<string, string> = {}, posterFetch?: (f: Fake) => FetchLike) {
    const fake = fakePoster();
    const tg = fakeTelegram();
    const clock = { now: Date.now() };
    const cfg = loadConfig({
      DB_PATH: ':memory:', POSTER_TOKEN: TOKEN, STALE_MINUTES: '0', SYNC_START_DATE: addDays(fake.data.now, -60),
      POSTER_WRITE_ENABLED: 'true', TELEGRAM_BOT_TOKEN: BOT, TELEGRAM_OWNER_ID: String(OWNER), ...env,
    });
    const client = new PosterClient({ token: TOKEN, fetch: posterFetch ? posterFetch(fake) : fake.fetch, minIntervalMs: 0, maxRetries: 0 });
    const app = createApp(cfg, { client, bot: tg.bot, now: () => clock.now });
    await app.ctx.sync.run('quick');
    return { app, fake, tg, clock, w: app.ctx.writes! };
  }
  const supply = (over: Record<string, unknown> = {}) => ({
    storage_id: 1, supplier_id: 3, date: '2026-11-28 10:00',
    items: [{ kind: 'ingredient', id: 100, qty: 0.5, price_per_unit_uah: 3200 }], ...over,
  });
  const posts = (fake: Fake) => fake.calls.filter((c) => c.verb === 'POST');
  const press = (w: any, tg: ReturnType<typeof fakeTelegram>, opId: number, action: 'a' | 'r' = 'a', from = OWNER) => {
    const card = tg.calls.filter((c) => c.method === 'sendMessage' && c.body.reply_markup).find((c) => c.body.text.startsWith(`Запис у Poster #${opId}\n`))!;
    const data = card.body.reply_markup.inline_keyboard[0].find((b: any) => b.callback_data.startsWith(`${action}:`)).callback_data;
    return w.handleUpdate({ update_id: 1, callback_query: { id: 'q', data, from: { id: from } } });
  };

  it('write tools exist only when enabled, and none of them can approve', async () => {
    const { app } = makeApp();
    assert.equal(app.tools.some((t) => t.kind === 'poster_write'), false);
    app.close();
    const { app: on } = await writesApp();
    const names = on.tools.map((t) => t.name);
    for (const n of ['poster_propose', 'poster_op_status', 'poster_revert', 'write_log']) assert.ok(names.includes(n), n);
    assert.equal(names.some((n) => /approve|confirm|execute|poster_write$/.test(n)), false);
    on.close();
  });

  it('refuses to propose without an approval channel', async () => {
    const { app } = await writesApp({ TELEGRAM_OWNER_ID: '' });
    await assert.rejects(run(app, 'poster_propose', { method: 'storage.createSupply', input: supply() }), /TELEGRAM_OWNER_ID/);
    app.close();
  });

  it('a proposal sends nothing to Poster, only a card to the owner; a repeat is the same operation', async () => {
    const { app, fake, tg } = await writesApp();
    const op = await run(app, 'poster_propose', { method: 'storage.createSupply', input: supply() });
    assert.equal(op.status, 'pending');
    assert.equal(op.amount_uah, 1600);
    assert.equal(posts(fake).length, 0);
    const cards = tg.calls.filter((c) => c.method === 'sendMessage');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].body.chat_id, OWNER);
    assert.match(cards[0].body.text, /Да Хун Пао лист — 0,5 кг × 3 200 ₴ = 1 600 ₴/);
    assert.match(cards[0].body.text, /Разом: 1 600 ₴/);
    const again = await run(app, 'poster_propose', { method: 'storage.createSupply', input: supply() });
    assert.equal(again.op_id, op.op_id);
    assert.equal(tg.calls.filter((c) => c.method === 'sendMessage').length, 1);
    app.close();
  });

  it('validates input, the whitelist and the per-operation limit', async () => {
    const { app, w } = await writesApp({ WRITE_MAX_UAH_PER_OP: '1000' });
    await assert.rejects(run(app, 'poster_propose', { method: 'clients.sendSms', input: {} }), /Invalid arguments/);
    await assert.rejects(run(app, 'poster_propose', { method: 'storage.createSupply', input: { ...supply(), extra: 1 } }), /Unrecognized key/i);
    await assert.rejects(run(app, 'poster_propose', { method: 'storage.createSupply', input: supply() }), /per-operation limit/);
    await assert.rejects(w.propose('storage.deleteSupply', { supply_id: 1 }, { proposedBy: 'x' }), /poster_revert/);
    await assert.rejects(w.propose('access.updateEmployee', {}, { proposedBy: 'x' }), /whitelist/);
    app.close();
  });

  it('only the owner\'s button executes, exactly once, with the stored body, then reads it back', async () => {
    const { app, fake, tg, w } = await writesApp();
    const op = await run(app, 'poster_propose', { method: 'storage.createSupply', input: supply({ comment: 'чай' }) });
    assert.equal(await press(w, tg, op.op_id, 'a', 999), 'denied');
    assert.equal(await w.handleUpdate({ update_id: 2, callback_query: { id: 'q', data: `a:${op.op_id}:0000000000000000`, from: { id: OWNER } } }), 'bad-button');
    assert.equal(posts(fake).length, 0);

    assert.equal(await press(w, tg, op.op_id), 'done');
    assert.equal(await press(w, tg, op.op_id), 'already-decided');
    assert.equal(posts(fake).length, 1);
    assert.deepEqual(posts(fake)[0].body, {
      supply: { date: '2026-11-28 10:00:00', supplier_id: 3, storage_id: 1, supply_comment: 'чай' },
      ingredient: [{ id: 100, type: 4, num: 0.5, sum: 3200 }],
    });
    const done = await run(app, 'poster_op_status', { op_id: op.op_id });
    assert.equal(done.status, 'done');
    assert.equal(done.poster_id, '77');
    assert.equal(done.decided_by, `telegram:${OWNER}`);
    assert.match(done.check, /перечитана/);
    assert.ok(tg.calls.some((c) => c.method === 'editMessageText' && /виконано/.test(c.body.text) && !c.body.reply_markup));
    const log = await run(app, 'write_log', {});
    assert.deepEqual(log.events.map((e: any) => e.event).reverse(), ['proposed', 'denied', 'approved', 'done']);
    await new Promise((r) => setTimeout(r, 50));
    app.close();
  });

  it('flags a read-back that differs, e.g. a sum 100 times off', async () => {
    const { app, fake, tg, w } = await writesApp();
    fake.handlers['storage.getSupply'] = () => ({ supply_id: '77', storage_id: '1', supplier_id: '3', supply_sum: '160000.00', ingredients: [{}] });
    const op = await run(app, 'poster_propose', { method: 'storage.createSupply', input: supply() });
    assert.equal(await press(w, tg, op.op_id), 'mismatch');
    assert.match((await run(app, 'poster_op_status', { op_id: op.op_id })).check, /100 разів/);
    await new Promise((r) => setTimeout(r, 50));
    app.close();
  });

  it('Poster refusing = failed; no answer = unknown, never retried', async () => {
    const { app, fake, tg, w } = await writesApp({}, (f) => async (url, init) => {
      if (init?.method === 'POST' && url.includes('createWriteOff')) throw new Error('socket hang up');
      return f.fetch(url, init);
    });
    fake.handlers['storage.createSupply'] = () => { throw new Error('no'); };
    const a = await run(app, 'poster_propose', { method: 'storage.createSupply', input: supply() });
    assert.equal(await press(w, tg, a.op_id), 'failed');
    const b = await run(app, 'poster_propose', { method: 'storage.createWriteOff', input: { storage_id: 1, items: [{ kind: 'ingredient', id: 200, qty: 0.1 }] } });
    assert.equal(await press(w, tg, b.op_id), 'unknown');
    assert.equal(fake.calls.filter((c) => c.method === 'storage.createWriteOff').length, 0, 'the throwing fetch never reached the fake');
    assert.ok(tg.calls.some((c) => c.method === 'sendMessage' && /невідомо/.test(c.body.text)));
    app.close();
  });

  it('rejected and expired operations cannot be executed later', async () => {
    const { app, fake, tg, w, clock } = await writesApp();
    const a = await run(app, 'poster_propose', { method: 'storage.createSupply', input: supply() });
    assert.equal(await press(w, tg, a.op_id, 'r'), 'rejected');
    assert.equal(await press(w, tg, a.op_id, 'a'), 'already-decided');
    const b = await run(app, 'poster_propose', { method: 'storage.createSupply', input: supply({ comment: 'b' }) });
    clock.now += 25 * 3_600_000;
    assert.equal(await press(w, tg, b.op_id), 'expired');
    await w.sweep();
    assert.equal((await run(app, 'poster_op_status', { op_id: b.op_id })).status, 'expired');
    assert.equal(posts(fake).length, 0);
    app.close();
  });

  it('enforces the 24-hour limit at the moment of execution', async () => {
    const { app, fake, tg, w } = await writesApp({ WRITE_MAX_UAH_PER_DAY: '2000' });
    const a = await run(app, 'poster_propose', { method: 'storage.createSupply', input: supply() });
    const b = await run(app, 'poster_propose', { method: 'storage.createSupply', input: supply({ comment: 'b' }) });
    assert.equal(await press(w, tg, a.op_id), 'done');
    assert.equal(await press(w, tg, b.op_id), 'limit');
    assert.equal((await run(app, 'poster_op_status', { op_id: b.op_id })).status, 'pending');
    assert.equal(posts(fake).length, 1);
    await new Promise((r) => setTimeout(r, 50));
    app.close();
  });

  it('undo is a new proposal that also needs the button', async () => {
    const { app, fake, tg, w } = await writesApp();
    const op = await run(app, 'poster_propose', { method: 'storage.createSupply', input: supply() });
    await assert.rejects(run(app, 'poster_revert', { op_id: op.op_id }), /only executed/);
    await press(w, tg, op.op_id);
    const rev = await run(app, 'poster_revert', { op_id: op.op_id });
    assert.equal(rev.method, 'storage.deleteSupply');
    assert.equal(rev.revert_of, op.op_id);
    await assert.rejects(run(app, 'poster_revert', { op_id: op.op_id }), /already has a revert/);
    assert.equal(posts(fake).length, 1);
    assert.equal(await press(w, tg, rev.op_id), 'done');
    assert.deepEqual(posts(fake)[1], { method: 'storage.deleteSupply', verb: 'POST', params: {}, body: { supply_id: 77 } });
    await new Promise((r) => setTimeout(r, 50));
    app.close();
  });

  it('answers /start with the sender id so the owner can configure TELEGRAM_OWNER_ID', async () => {
    const { app, tg, w } = await writesApp();
    await w.handleUpdate({ update_id: 3, message: { message_id: 1, chat: { id: 77 }, from: { id: 77 }, text: '/start' } });
    assert.match(tg.calls.at(-1)!.body.text, /Ваш Telegram id: 77/);
    app.close();
  });
});

describe('poster client', () => {
  it('never leaks the token and reports auth errors per entity', async () => {
    const fake = fakePoster();
    const bad = new PosterClient({ token: 'demo:wrong-token', fetch: fake.fetch, minIntervalMs: 0, maxRetries: 0 });
    await assert.rejects(bad.get('menu.getProducts'), (e: Error) => /\[11\]/.test(e.message) && !e.message.includes('wrong-token'));
    const cfg = loadConfig({ DB_PATH: ':memory:', POSTER_TOKEN: 'demo:wrong-token', STALE_MINUTES: '0' });
    const app = createApp(cfg, { client: bad });
    const report = await app.ctx.sync.run('quick');
    assert.equal(report.entities.catalog.ok, false);
    assert.equal(Object.keys(report.entities).length, 1, 'aborts after an auth failure');
    assert.ok(!JSON.stringify(app.ctx.sync.status()).includes('wrong-token'));
    const res = await run(app, 'sales', {});
    assert.match(res.warning, /No data synced/);
    app.close();
  });
});

describe('http', () => {
  let app: App; let base: string; let server: import('node:http').Server;
  before(async () => {
    ({ app } = makeApp({ MCP_AUTH_TOKEN: 'test-key' }));
    await app.ctx.sync.run('quick');
    server = createHttpApp(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => { server.close(); app.close(); });

  it('refuses a public bind without a token', () => {
    const { app: open } = makeApp({ HOST: '0.0.0.0' });
    assert.throws(() => createHttpApp(open), /MCP_AUTH_TOKEN/);
    open.close();
  });

  it('REST: auth, tool call, validation errors', async () => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/api/tools`)).status, 401);
    assert.equal((await fetch(`${base}/mcp`, { method: 'POST', body: '{}' })).status, 401);
    const h = { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' };
    const tools = await (await fetch(`${base}/api/tools`, { headers: h })).json() as any;
    assert.ok(tools.tools.find((t: any) => t.name === 'sales').input_schema.properties.group_by);
    const res = await fetch(`${base}/api/tools/sales`, { method: 'POST', headers: h, body: JSON.stringify({ period: 'yesterday' }) });
    assert.equal(((await res.json()) as any).totals.revenue, 630);
    assert.equal((await fetch(`${base}/api/tools/sales`, { method: 'POST', headers: h, body: '{"limit":"x"}' })).status, 400);
    assert.equal((await fetch(`${base}/api/tools/nope`, { method: 'POST', headers: h, body: '{}' })).status, 404);
    assert.equal((await fetch(`${base}/api/sync/status?key=test-key`)).status, 200);
  });

  it('MCP over Streamable HTTP with a real client', async () => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: 'Bearer test-key' } },
    }));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ['sales', 'compare_periods', 'product_margin', 'stock', 'event_report', 'query', 'sync_now']) assert.ok(names.includes(n), n);
    assert.equal(names.includes('poster_write'), false);
    assert.equal(tools.find((t) => t.name === 'sales')!.annotations?.readOnlyHint, true);

    const res = await client.callTool({ name: 'sales', arguments: { period: 'yesterday', group_by: ['hour'] } }) as any;
    const body = JSON.parse(res.content[0].text);
    assert.ok(body.synced_at);
    assert.deepEqual(body.rows.map((r: any) => r.revenue), [250, 380]);

    const synced = JSON.parse(((await client.callTool({ name: 'sync_now', arguments: {} })) as any).content[0].text);
    assert.equal(synced.report.entities.transactions.ok, true);
    const bad = await client.callTool({ name: 'query', arguments: { sql: 'DROP TABLE events' } }) as any;
    assert.equal(bad.isError, true);
    await client.close();
  });
});
