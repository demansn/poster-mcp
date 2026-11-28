import { z } from 'zod';
import type { DB } from '../db.js';
import type { PosterClient } from '../poster/client.js';
import { localParts } from '../util.js';

/**
 * The only Poster methods a proposal may use. Each one has its own input schema written for the
 * assistant (plain hryvnias, named kinds), builds the exact request body itself, renders the
 * Telegram card and knows how to undo itself. Adding a method = adding an entry here + tests.
 */

export interface BuildCtx { db: DB; timezone: string; now: number }

export interface Built {
  /** Request body sent to Poster, exactly as the owner approves it. */
  body: Record<string, unknown>;
  /** Total money involved, minor units; counted against the limits. 0 = no money moves. */
  amountCents: number;
  /** Card heading, e.g. "Поставка". */
  title: string;
  /** Card lines in Ukrainian, plain text. */
  lines: string[];
  /** Highlighted warnings (suspicious quantities etc.). */
  warnings: string[];
}

export interface VerifyResult { ok: boolean | null; note: string }

export interface WriteSpec<S extends z.ZodTypeAny = z.ZodTypeAny> {
  method: string;
  input: S;
  /** One line for the tool description. */
  help: string;
  /** Proposed only by poster_revert, never directly. */
  revertOnly?: boolean;
  build(input: z.infer<S>, ctx: BuildCtx): Built;
  /** Read the created record back and compare it with what was approved. */
  verify?(client: PosterClient, input: z.infer<S>, resultId: string): Promise<VerifyResult>;
  /** The compensating proposal for an executed operation, or a reason it cannot be undone. */
  revert?(input: z.infer<S>, resultId: string): { method: string; input: unknown } | { impossible: string };
}

// ------------------------------------------------------------------------------------- helpers

const DATETIME = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/, 'expected "YYYY-MM-DD HH:MM" in the account timezone');
const ID = z.number().int().positive();
const UAH = z.number().min(0).max(1_000_000);

export function uah(cents: number): string {
  const v = Math.round(cents) / 100;
  const [int, frac] = Math.abs(v).toFixed(2).split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${v < 0 ? '−' : ''}${grouped}${frac === '00' ? '' : `,${frac}`} ₴`;
}

function qtyText(qty: number, unit: string | null): string {
  const u = unit === 'kg' ? 'кг' : unit === 'l' ? 'л' : unit === 'p' ? 'шт' : (unit ?? '');
  return `${String(qty).replace('.', ',')}${u ? ` ${u}` : ''}`;
}

function withSeconds(dt: string): string { return dt.length === 16 ? `${dt}:00` : dt; }

function nowLocal(ctx: BuildCtx): string { return localParts(ctx.now, ctx.timezone).datetime; }

type Kind = 'ingredient' | 'product' | 'dish' | 'prepack' | 'modifier';

function itemName(db: DB, kind: Kind, id: number): { name: string; unit: string | null } {
  const row = kind === 'ingredient'
    ? db.prepare(`SELECT name, unit FROM ingredients WHERE ingredient_id = ?
        UNION ALL SELECT name, unit FROM stock WHERE ingredient_id = ? LIMIT 1`).get(id, id)
    : kind === 'modifier'
      ? db.prepare('SELECT name, NULL AS unit FROM product_modifications WHERE modification_id = ?').get(id)
      : db.prepare('SELECT name, unit FROM products WHERE product_id = ?').get(id);
  const r = row as { name: string | null; unit: string | null } | undefined;
  return { name: r?.name ?? `#${id} (не знайдено в копії)`, unit: r?.unit ?? null };
}

function storageName(db: DB, id: number): string {
  const r = db.prepare('SELECT name FROM storages WHERE storage_id = ?').get(id) as { name: string } | undefined;
  return r?.name ? `${r.name} (#${id})` : `#${id} (не знайдено в копії)`;
}

function supplierName(db: DB, id: number): string {
  const r = db.prepare('SELECT supplier_name AS name FROM supplies WHERE supplier_id = ? AND supplier_name IS NOT NULL ORDER BY date DESC LIMIT 1')
    .get(id) as { name: string } | undefined;
  return r?.name ? `${r.name} (#${id})` : `#${id}`;
}

/** Weighed goods are counted in kg; a three-digit "kg" quantity is almost always grams typed by mistake. */
function qtyWarnings(name: string, qty: number, unit: string | null): string[] {
  if (unit === 'kg' && qty >= 20) return [`${name}: ${qtyText(qty, unit)} — це точно кілограми, а не грами?`];
  return [];
}

// ---------------------------------------------------------------------------- storage.createSupply

const SUPPLY_KIND = { ingredient: 4, product: 1, modifier: 5 } as const;

const supplyInput = z.object({
  storage_id: ID.describe('Storage (склад) id, see `find` / storages table'),
  supplier_id: ID.describe('Supplier id'),
  date: DATETIME.optional().describe('Supply date, account timezone. Default: now'),
  comment: z.string().max(300).optional(),
  account_id: ID.optional().describe('Finance account the supply is paid from (optional)'),
  items: z.array(z.object({
    kind: z.enum(['ingredient', 'product', 'modifier']),
    id: ID,
    qty: z.number().positive().max(100_000).describe('Quantity in the item unit: kg for weighed goods, pieces otherwise'),
    price_per_unit_uah: UAH.describe('Cost of ONE unit in hryvnias, without tax (e.g. 3200 for 3 200 ₴ per kg)'),
  }).strict()).min(1).max(40),
}).strict();

const createSupply: WriteSpec<typeof supplyInput> = {
  method: 'storage.createSupply',
  input: supplyInput,
  help: 'storage.createSupply — поставка: {storage_id, supplier_id, date?, comment?, account_id?, items:[{kind: ingredient|product|modifier, id, qty, price_per_unit_uah}]}',
  build(input, ctx) {
    let total = 0;
    const lines = [
      `Склад: ${storageName(ctx.db, input.storage_id)}`,
      `Постачальник: ${supplierName(ctx.db, input.supplier_id)}`,
      `Дата: ${input.date ?? `${nowLocal(ctx).slice(0, 16)} (зараз)`}`,
    ];
    const warnings: string[] = [];
    for (const it of input.items) {
      const { name, unit } = itemName(ctx.db, it.kind, it.id);
      const line = Math.round(it.qty * it.price_per_unit_uah * 100);
      total += line;
      lines.push(`• ${name} — ${qtyText(it.qty, unit)} × ${uah(it.price_per_unit_uah * 100)} = ${uah(line)}`);
      warnings.push(...qtyWarnings(name, it.qty, unit));
    }
    lines.push(`Разом: ${uah(total)}`);
    if (input.comment) lines.push(`Коментар: ${input.comment}`);
    return {
      title: 'Поставка',
      amountCents: total,
      lines,
      warnings,
      body: {
        supply: {
          date: withSeconds(input.date ?? nowLocal(ctx)),
          supplier_id: input.supplier_id,
          storage_id: input.storage_id,
          ...(input.comment ? { supply_comment: input.comment } : {}),
          ...(input.account_id ? { account_id: input.account_id } : {}),
        },
        ingredient: input.items.map((it) => ({ id: it.id, type: SUPPLY_KIND[it.kind], num: it.qty, sum: it.price_per_unit_uah })),
      },
    };
  },
  async verify(client, input, resultId) {
    const s = await client.get<any>('storage.getSupply', { supply_id: resultId });
    if (!s || typeof s !== 'object') return { ok: false, note: `поставку #${resultId} не знайдено при перевірці` };
    const problems: string[] = [];
    if (Number(s.storage_id) !== input.storage_id) problems.push(`склад ${s.storage_id} замість ${input.storage_id}`);
    if (Number(s.supplier_id) !== input.supplier_id) problems.push(`постачальник ${s.supplier_id} замість ${input.supplier_id}`);
    const n = Array.isArray(s.ingredients) ? s.ingredients.length : 0;
    if (n !== input.items.length) problems.push(`${n} позицій замість ${input.items.length}`);
    const expected = input.items.reduce((a, it) => a + it.qty * it.price_per_unit_uah, 0);
    const got = Number(s.supply_sum);
    if (Number.isFinite(got) && Math.abs(got - expected) > Math.max(0.05, expected * 0.005)) {
      const ratio = expected > 0 ? got / expected : 0;
      problems.push(`сума ${got} замість ${expected.toFixed(2)}${Math.abs(ratio - 100) < 1 || Math.abs(ratio - 0.01) < 0.0001 ? ' (різниця в 100 разів — гривні/копійки)' : ''}`);
    }
    return problems.length ? { ok: false, note: problems.join('; ') } : { ok: true, note: `поставка #${resultId} перечитана, сума ${got}` };
  },
  revert(_input, resultId) { return { method: 'storage.deleteSupply', input: { supply_id: Number(resultId) } }; },
};

// -------------------------------------------------------------------------- storage.createWriteOff

const WRITEOFF_KIND = { product: 1, dish: 2, prepack: 3, ingredient: 4, modifier: 5 } as const;

const writeOffInput = z.object({
  storage_id: ID,
  date: DATETIME.optional().describe('Account timezone. Default: now'),
  reason_id: ID.optional().describe('Waste reason id (storage.getWasteReasons)'),
  items: z.array(z.object({
    kind: z.enum(['ingredient', 'product', 'dish', 'prepack', 'modifier']),
    id: ID,
    qty: z.number().positive().max(10_000).describe('kg for weighed goods, pieces otherwise'),
    price_per_unit_uah: UAH.optional().describe('Cost of one unit in hryvnias; omit to let Poster use the current cost'),
    comment: z.string().max(200).optional(),
  }).strict()).min(1).max(40),
}).strict();

const createWriteOff: WriteSpec<typeof writeOffInput> = {
  method: 'storage.createWriteOff',
  input: writeOffInput,
  help: 'storage.createWriteOff — списання: {storage_id, date?, reason_id?, items:[{kind: ingredient|product|dish|prepack|modifier, id, qty, price_per_unit_uah?, comment?}]}',
  build(input, ctx) {
    let total = 0;
    const lines = [`Склад: ${storageName(ctx.db, input.storage_id)}`, `Дата: ${input.date ?? `${nowLocal(ctx).slice(0, 16)} (зараз)`}`];
    const warnings: string[] = [];
    for (const it of input.items) {
      const { name, unit } = itemName(ctx.db, it.kind === 'dish' || it.kind === 'prepack' ? 'product' : it.kind, it.id);
      const price = it.price_per_unit_uah;
      const line = price === undefined ? 0 : Math.round(it.qty * price * 100);
      total += line;
      lines.push(`• ${name} — ${qtyText(it.qty, unit)}${price === undefined ? ' (собівартість порахує Poster)' : ` × ${uah(price * 100)} = ${uah(line)}`}${it.comment ? ` · ${it.comment}` : ''}`);
      warnings.push(...qtyWarnings(name, it.qty, unit));
    }
    if (total > 0) lines.push(`Разом: ${uah(total)}`);
    return {
      title: 'Списання',
      amountCents: total,
      lines,
      warnings,
      body: {
        write_off: {
          storage_id: input.storage_id,
          date: withSeconds(input.date ?? nowLocal(ctx)),
          ...(input.reason_id ? { reason_id: input.reason_id } : {}),
        },
        ingredient: input.items.map((it) => ({
          id: it.id, type: WRITEOFF_KIND[it.kind], weight: it.qty,
          ...(it.price_per_unit_uah !== undefined ? { sum: it.price_per_unit_uah } : {}),
          ...(it.comment ? { reason: it.comment } : {}),
        })),
      },
    };
  },
  // Poster has no reliable read-back of a manual write-off by the id createWriteOff returns.
  revert(_input, resultId) { return { method: 'storage.deleteWriteOff', input: { write_off_id: Number(resultId) } }; },
};

// ------------------------------------------------------------------------- compensations (revert)

const deleteSupplyInput = z.object({ supply_id: ID }).strict();
const deleteSupply: WriteSpec<typeof deleteSupplyInput> = {
  method: 'storage.deleteSupply',
  input: deleteSupplyInput,
  revertOnly: true,
  help: 'storage.deleteSupply — only through poster_revert',
  build(input) {
    return { title: 'Скасувати поставку', amountCents: 0, warnings: [], lines: [`Видалити поставку #${input.supply_id} з Poster`], body: { supply_id: input.supply_id } };
  },
  revert() { return { impossible: 'видалену поставку не відновити через API' }; },
};

const deleteWriteOffInput = z.object({ write_off_id: ID }).strict();
const deleteWriteOff: WriteSpec<typeof deleteWriteOffInput> = {
  method: 'storage.deleteWriteOff',
  input: deleteWriteOffInput,
  revertOnly: true,
  help: 'storage.deleteWriteOff — only through poster_revert',
  build(input) {
    return { title: 'Скасувати списання', amountCents: 0, warnings: [], lines: [`Видалити списання #${input.write_off_id} з Poster`], body: { write_off_id: input.write_off_id } };
  },
  revert() { return { impossible: 'видалене списання не відновити через API' }; },
};

export const SPECS: Record<string, WriteSpec> = Object.fromEntries(
  [createSupply, createWriteOff, deleteSupply, deleteWriteOff].map((s) => [s.method, s as WriteSpec]),
);

export const PROPOSABLE = Object.values(SPECS).filter((s) => !s.revertOnly).map((s) => s.method);
