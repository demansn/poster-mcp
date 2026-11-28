import type { FetchLike } from '../src/poster/client.js';
import { addDays, localParts, localToMs, today } from '../src/util.js';

export const TZ = 'Europe/Kyiv';
export const TOKEN = 'demo:secret-token-123';
export const EVENT_OFFSET = 10; // the tasting happened this many days ago
const DAYS = 35;

interface Line { product_id: number; name: string; mod: string | null; cat: number; weight: number; num: number; price: number; cost: number }
interface Tx { id: number; start: number; close: number; status: number; client: number; lines: Line[]; sum: number; payed: number }

const P1 = (mod: string): Line => ({ product_id: 1, name: 'Да Хун Пао', mod, cat: 10, weight: 0, num: 1, price: 25000, cost: 5000 });
const P2 = (kg: number): Line => ({ product_id: 2, name: 'Шу Пуер 2015', mod: null, cat: 11, weight: 1, num: kg, price: Math.round(400000 * kg), cost: Math.round(150000 * kg) });
const P3 = (n: number): Line => ({ product_id: 3, name: 'Тістечко', mod: null, cat: 12, weight: 0, num: n, price: 9000 * n, cost: 3000 * n });

/** Deterministic history: every day one morning and one evening check; a tasting 10 days ago; more loose tea after it. */
export function buildData() {
  const now = today(TZ);
  const txs: Tx[] = [];
  let id = 1000;
  const add = (date: string, time: string, client: number, lines: Line[], status = 2) => {
    const close = localToMs(`${date} ${time}`, TZ);
    const sum = lines.reduce((s, l) => s + l.price, 0);
    txs.push({ id: id++, start: close - 20 * 60_000, close, status, client, lines, sum, payed: sum });
  };
  const eventDate = addDays(now, -EVENT_OFFSET);
  for (let i = DAYS; i >= 1; i--) {
    const d = addDays(now, -i);
    add(d, '10:15', 0, [P1('графин')]);
    add(d, '19:30', i % 2 === 0 ? 7 : 0, [P3(2), P2(0.05)]);
    if (d === eventDate) {
      for (let k = 0; k < 5; k++) add(d, `18:${10 + k * 10}`, k < 2 ? 8 : 0, [P1('пін-ча')]);
    }
    // attendee #8 comes back for loose tea on the three days after the tasting
    if (i < EVENT_OFFSET && i >= EVENT_OFFSET - 3) add(d, '15:00', 8, [P2(0.1)]);
  }
  add(addDays(now, -2), '12:00', 0, [P3(1)], 3); // a removed check must never count
  return { now, eventDate, txs };
}

export interface Fake {
  fetch: FetchLike; calls: Array<{ method: string; verb: string; params: Record<string, string>; body?: any }>; data: ReturnType<typeof buildData>;
  /** Per-method handlers; tests override them to simulate Poster behaviour. Throwing = Poster error 44. */
  handlers: Record<string, (q: Record<string, string>, body?: any) => any>;
}

export function fakePoster(opts: { pageSize?: number; bulkOnlyFirst?: boolean; failTransactions?: boolean } = {}): Fake {
  const data = buildData();
  const calls: Fake['calls'] = [];
  const pageSize = opts.pageSize ?? 7;
  const ok = (response: unknown) => new Response(JSON.stringify({ response }), { status: 200 });
  const dateOf = (ms: number) => localParts(ms, TZ).date.replaceAll('-', '');

  const handlers: Record<string, (q: Record<string, string>, body?: any) => any> = {
    'settings.getAllSettings': () => ({ company_name: 'Demo Tea House', timezones: TZ,
      currency: { currency_code_iso: 'UAH', currency_symbol: '₴' } }),
    'access.getSpots': () => [{ spot_id: '1', spot_name: 'Чайна', spot_adress: 'Kyiv' }],
    'storage.getStorages': () => [{ storage_id: '1', storage_name: 'Склад', delete: '0' }],
    'access.getEmployees': () => [{ user_id: 1, name: 'Оля', role_name: 'Майстер' }],
    'menu.getCategories': () => [
      { category_id: '10', category_name: 'Улуни', parent_category: '0', category_hidden: '0', level: '1' },
      { category_id: '11', category_name: 'Чай на вагу', parent_category: '0', category_hidden: '0', level: '1' },
      { category_id: '12', category_name: 'Десерти', parent_category: '0', category_hidden: '0', level: '1' },
    ],
    'menu.getProducts': () => [
      { product_id: '1', product_name: 'Да Хун Пао', menu_category_id: '10', category_name: 'Улуни', type: '2', weight_flag: '0',
        cost: '5000', price: { 1: '25000' }, hidden: '0', ingredient_id: '0',
        ingredients: [{ structure_id: '1', ingredient_id: '100', ingredient_name: 'Да Хун Пао лист', structure_type: '1', structure_unit: 'kg', structure_brutto: '0.008', structure_netto: '0.008', structure_selfprice: '5000' }] },
      { product_id: '2', product_name: 'Шу Пуер 2015', menu_category_id: '11', category_name: 'Чай на вагу', type: '3', weight_flag: '1',
        cost: '150000', spots: [{ spot_id: '1', price: '400000', visible: '1' }], hidden: '0', ingredient_id: '200' },
      { product_id: '3', product_name: 'Тістечко', menu_category_id: '12', category_name: 'Десерти', type: '3', weight_flag: '0',
        cost: '3000', spots: [{ spot_id: '1', price: '9000', visible: '1' }], hidden: '0', ingredient_id: '300' },
      { product_id: '4', product_name: 'Матча лате', menu_category_id: '12', category_name: 'Десерти', type: '2', weight_flag: '0',
        cost: '0', price: { 1: '12000' }, hidden: '0', ingredient_id: '0' },
    ],
    'menu.getIngredients': () => [
      { ingredient_id: '100', ingredient_name: 'Да Хун Пао лист', ingredient_unit: 'kg', ingredient_left: '0.4', limit_value: '0.5', ingredients_type: '1', delete: '0' },
    ],
    'storage.getStorageLeftovers': () => [
      { ingredient_id: '100', ingredient_name: 'Да Хун Пао лист', ingredient_unit: 'kg', ingredients_type: '1', storage_ingredient_left: '0.4', storage_ingredient_sum: '25000', prime_cost: '62500', limit_value: '0.5', hidden: '0' },
      { ingredient_id: '200', ingredient_name: 'Шу Пуер 2015', ingredient_unit: 'kg', ingredients_type: '2', storage_ingredient_left: '3', storage_ingredient_sum: '450000', prime_cost: '150000', limit_value: '0', hidden: '0' },
      { ingredient_id: '300', ingredient_name: 'Тістечко', ingredient_unit: 'p', ingredients_type: '2', storage_ingredient_left: '0', storage_ingredient_sum: '0', prime_cost: '3000', limit_value: '0', hidden: '0' },
    ],
    'dash.getTransactions': (q) => {
      if (opts.failTransactions) throw new Error('boom');
      let list = data.txs.filter((t) => dateOf(t.close) >= q.dateFrom && dateOf(t.close) <= q.dateTo).sort((a, b) => b.id - a.id);
      if (q.next_tr) list = list.filter((t) => t.id < Number(q.next_tr));
      return list.slice(0, pageSize).map((t) => ({
        transaction_id: String(t.id), date_start: String(t.start), date_close: String(t.close), status: String(t.status),
        guests_count: '2', discount: '0', pay_type: '2', payed_bonus: '0', payed_card: String(t.payed), payed_cash: '0',
        payed_sum: String(t.payed), payed_cert: '0', tip_sum: '0', sum: String(t.sum), spot_id: '1', table_id: '5', name: 'Оля',
        user_id: '1', client_id: String(t.client), transaction_comment: null, reason: '', table_name: '5', service_mode: '1',
        total_profit: String(t.lines.reduce((s, l) => s + l.price - l.cost, 0)),
      }));
    },
    'dash.getTransactionProducts': (q) => handlers['dash.getTransactionsProducts']({ transactions_id: q.transaction_id, single: '1' }),
    'dash.getTransactionsProducts': (q) => {
      // bulkOnlyFirst imitates an endpoint that silently answers for one check only.
      const ids = q.transactions_id.split(',').map(Number).slice(0, opts.bulkOnlyFirst && !q.single ? 1 : undefined);
      return data.txs.filter((t) => ids.includes(t.id)).flatMap((t) => t.lines.map((l) => ({
        transaction_id: t.id, product_id: l.product_id, product_name: l.name, modification_id: l.mod ? 5 : 0,
        modificator_name: l.mod, weight_flag: l.weight, num: l.num, time: t.close,
        // Poster returns line sums as decimal strings in currency units here, profit as integer minor units.
        payed_sum: (l.price / 100).toFixed(2), product_sum: (l.price / 100).toFixed(2), discount: 0,
        product_cost: l.cost, product_profit: l.price - l.cost, category_id: l.cat,
      })));
    },
    'storage.getIngredientWriteOff': (q) => data.txs
      .filter((t) => t.status === 2 && dateOf(t.close) >= q.dateFrom && dateOf(t.close) <= q.dateTo)
      .flatMap((t) => t.lines.filter((l) => l.product_id === 2).map((l, i) => ({
        write_off_id: String(t.id * 10 + i), transaction_id: String(t.id), storage_id: '1', ingredient_id: '200',
        product_id: '2', weight: String(l.num * 1000) /* grams labelled kg, as the real API does */, unit: 'kg', cost: String(l.cost), type: '1', time: String(t.close),
      }))),
    'storage.getSupplies': () => [{ supply_id: '48', storage_id: '1', supplier_id: '1', supplier_name: 'Tea Import',
      date: `${addDays(data.now, -20)} 09:00:00`, supply_sum: '750000', supply_comment: '', delete: '0' }],
    'storage.getSupplyIngredients': () => [{ ingredient_id: '200', ingredient_name: 'Шу Пуер 2015', ingredient_unit: 'kg',
      supply_ingredient_num: '5.00000', supply_ingredient_sum: '750000' }],
    'storage.getWastes': () => [],
    'clients.getClients': () => [
      { client_id: '7', firstname: 'Ірина', lastname: 'К', phone: '+380500000007', client_groups_id: '1', client_groups_name: 'Гості', bonus: '0', total_payed_sum: '0', delete: '0' },
      { client_id: '8', firstname: 'Марко', lastname: 'П', phone: '+380500000008', client_groups_id: '1', client_groups_name: 'Гості', bonus: '0', total_payed_sum: '0', delete: '0' },
    ],
    'finance.getAccounts': () => [{ account_id: '1', name: 'Каса', type: '3', balance: '1000000', currency_code_iso: 'UAH' }],
    'finance.getCategories': () => [{ category_id: '5', name: 'Оренда', parent_id: '0', delete: '0' }],
    'finance.getTransactions': (q) => (addDays(data.now, -5).replaceAll('-', '') >= q.dateFrom && addDays(data.now, -5).replaceAll('-', '') <= q.dateTo)
      ? [{ transaction_id: '900', account_id: '1', category_id: '5', category_name: 'Оренда', type: '0', amount: '-3000000',
        date: `${addDays(data.now, -5)} 10:00:00`, comment: 'rent', user_id: '1', delete: '0' }] : [],
    'storage.createSupply': () => 77,
    'storage.getSupply': (q) => (q.supply_id === '77'
      ? { supply_id: '77', storage_id: '1', supplier_id: '3', supply_sum: '1600.00', ingredients: [{ ingredient_id: '200', supply_ingredient_num: '0.5' }] }
      : null),
    'storage.deleteSupply': () => undefined,
    'storage.createWriteOff': () => 31,
  };

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const method = u.pathname.split('/').pop()!;
    const params = Object.fromEntries(u.searchParams);
    if (params.token !== TOKEN) return new Response(JSON.stringify({ error: { code: 11, message: `Bad access token ${params.token}` } }));
    delete params.token;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, verb: init?.method ?? 'GET', params, body });
    const h = handlers[method];
    if (!h) return new Response(JSON.stringify({ error: { code: 404, message: 'unknown method' } }));
    let response: unknown;
    try { response = h(params, body); } catch { return new Response(JSON.stringify({ error: { code: 44, message: 'Error saving data' } })); }
    return init?.method === 'POST' ? new Response(JSON.stringify({ success: 1, response })) : ok(response);
  };
  return { fetch, calls, data, handlers };
}
