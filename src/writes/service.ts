import { createHash, createHmac } from 'node:crypto';
import type { Config } from '../config.js';
import type { DB } from '../db.js';
import { PosterError, type PosterClient } from '../poster/client.js';
import type { SyncService } from '../sync.js';
import { localParts } from '../util.js';
import { SPECS, type WriteSpec, uah } from './specs.js';
import { type InlineButton, type TelegramBot, TelegramError, type TgUpdate } from './telegram.js';

/**
 * Writes to Poster that a human approves outside the assistant's reach.
 *
 *   assistant ── poster_propose ──▶ write_ops (pending) ──▶ Telegram card to the owner
 *   owner taps "Виконати" ──▶ atomic claim ──▶ one POST to Poster ──▶ read-back ──▶ done | mismatch
 *
 * There is no tool, REST route or token that approves an operation: only a button press whose
 * callback comes from TELEGRAM_OWNER_ID. The request body is built and stored at proposal time;
 * the executor sends that stored body, never anything the assistant sends later.
 */

export type OpStatus = 'pending' | 'rejected' | 'expired' | 'executing' | 'done' | 'mismatch' | 'failed' | 'unknown';

export interface WriteOp {
  op_id: number; created_at: string; expires_at: string;
  method: string; input: string; body: string; params_hash: string; summary: string; amount_cents: number;
  idempotency_key: string | null; proposed_by: string | null; revert_of: number | null; reverted_by: number | null;
  status: OpStatus; decided_by: string | null; decided_at: string | null; finished_at: string | null;
  result_id: string | null; response: string | null; verify_note: string | null; tg_message_id: number | null;
}

export class WriteRefused extends Error {}

const sqlTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const STATUS_UA: Record<OpStatus, string> = {
  pending: 'чекає на рішення', rejected: 'відхилено', expired: 'термін минув', executing: 'виконується',
  done: 'виконано', mismatch: 'виконано, але перевірка не збіглася', failed: 'помилка, у Poster нічого не записано',
  unknown: 'невідомо, чи записалося — перевірте в Poster',
};

export interface WriteServiceDeps {
  db: DB; client: PosterClient; sync: SyncService; cfg: Config;
  bot: TelegramBot | null;
  now?: () => number;
  log?: (m: string) => void;
}

export class WriteService {
  private db: DB; private client: PosterClient; private sync: SyncService; private cfg: Config;
  readonly bot: TelegramBot | null;
  now: () => number;
  log: (m: string) => void;
  private polling = false;
  private offset = 0;

  constructor(d: WriteServiceDeps) {
    this.db = d.db; this.client = d.client; this.sync = d.sync; this.cfg = d.cfg; this.bot = d.bot;
    this.now = d.now ?? Date.now;
    this.log = d.log ?? ((m) => console.error(`[writes] ${m}`));
  }

  get ownerId(): number { return Number(this.cfg.telegramOwnerId) || 0; }
  /** Writes need somewhere a human can say yes. Without it nothing is proposed at all. */
  get ready(): string | null {
    if (!this.bot) return 'TELEGRAM_BOT_TOKEN is not set: there is no channel to approve writes.';
    if (!this.ownerId) return 'TELEGRAM_OWNER_ID is not set: nobody may approve writes. Send /start to the bot to learn the id.';
    if (!this.client.configured) return 'POSTER_TOKEN is not configured.';
    return null;
  }

  // --------------------------------------------------------------------------------- proposals

  async propose(method: string, rawInput: unknown, meta: { proposedBy: string; idempotencyKey?: string; revertOf?: number } = { proposedBy: 'mcp' }): Promise<WriteOp> {
    const notReady = this.ready;
    if (notReady) throw new WriteRefused(notReady);
    const spec = SPECS[method];
    if (!spec) throw new WriteRefused(`${method} is not on the write whitelist. Allowed: ${Object.values(SPECS).filter((s) => !s.revertOnly).map((s) => s.method).join(', ')}.`);
    if (spec.revertOnly && !meta.revertOf) throw new WriteRefused(`${method} is used only to undo an executed operation: call poster_revert.`);
    const parsed = spec.input.safeParse(rawInput);
    if (!parsed.success) {
      throw new WriteRefused(`Invalid input for ${method}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
    }
    const input = parsed.data;

    if (meta.idempotencyKey) {
      const same = this.db.prepare('SELECT * FROM write_ops WHERE idempotency_key = ?').get(meta.idempotencyKey) as WriteOp | undefined;
      if (same) return same;
    }
    const built = spec.build(input, { db: this.db, timezone: this.sync.timezone, now: this.now() });
    const bodyJson = JSON.stringify(built.body);
    const hash = createHash('sha256').update(`${method}\n${bodyJson}`).digest('hex');
    const twin = this.db.prepare("SELECT * FROM write_ops WHERE params_hash = ? AND status = 'pending'").get(hash) as WriteOp | undefined;
    if (twin) return twin;

    const maxOp = this.cfg.writeMaxUahPerOp * 100;
    if (built.amountCents > maxOp) throw new WriteRefused(`${uah(built.amountCents)} is above the per-operation limit ${uah(maxOp)} (WRITE_MAX_UAH_PER_OP).`);
    const pending = (this.db.prepare("SELECT COUNT(*) AS n FROM write_ops WHERE status = 'pending'").get() as { n: number }).n;
    if (pending >= this.cfg.writeMaxPending) throw new WriteRefused(`${pending} operations already wait for a decision. Ask the owner to decide on them first.`);

    const summary = [
      `${built.title} · ${method}`,
      ...built.lines,
      ...built.warnings.map((w) => `⚠️ ${w}`),
      ...(meta.revertOf ? [`Скасовує операцію #${meta.revertOf}`] : []),
    ].join('\n');
    const now = this.now();
    const info = this.db.prepare(`INSERT INTO write_ops (created_at, expires_at, method, input, body, params_hash, summary, amount_cents,
        idempotency_key, proposed_by, revert_of, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`)
      .run(sqlTime(now), sqlTime(now + this.cfg.writeOpTtlHours * 3_600_000), method, JSON.stringify(input), bodyJson, hash, summary,
        built.amountCents, meta.idempotencyKey ?? null, meta.proposedBy, meta.revertOf ?? null);
    const id = Number(info.lastInsertRowid);
    this.event(id, 'proposed', meta.proposedBy, summary);
    await this.sendCard(this.get(id)!);
    return this.get(id)!;
  }

  get(id: number): WriteOp | undefined {
    return this.db.prepare('SELECT * FROM write_ops WHERE op_id = ?').get(id) as WriteOp | undefined;
  }

  recent(limit: number): WriteOp[] {
    return this.db.prepare('SELECT * FROM write_ops ORDER BY op_id DESC LIMIT ?').all(limit) as WriteOp[];
  }

  /** Propose the compensating operation for an executed one; it goes through the same approval. */
  async proposeRevert(id: number, proposedBy: string): Promise<WriteOp> {
    const op = this.get(id);
    if (!op) throw new WriteRefused(`Operation #${id} not found.`);
    if (op.status !== 'done' && op.status !== 'mismatch') throw new WriteRefused(`Operation #${id} is "${op.status}"; only executed operations can be undone.`);
    if (op.reverted_by) {
      const r = this.get(op.reverted_by);
      if (r && !['rejected', 'expired', 'failed'].includes(r.status)) throw new WriteRefused(`Operation #${id} already has a revert: #${r.op_id} (${r.status}).`);
    }
    const spec = SPECS[op.method];
    const plan = spec.revert?.(JSON.parse(op.input), op.result_id ?? '');
    if (!plan) throw new WriteRefused(`${op.method} cannot be undone through the API: change it by hand in Poster.`);
    if ('impossible' in plan) throw new WriteRefused(`Operation #${id}: ${plan.impossible}.`);
    if (!op.result_id) throw new WriteRefused(`Operation #${id} has no Poster id to undo.`);
    const rev = await this.propose(plan.method, plan.input, { proposedBy, revertOf: id });
    this.db.prepare('UPDATE write_ops SET reverted_by = ? WHERE op_id = ?').run(rev.op_id, id);
    return rev;
  }

  // ---------------------------------------------------------------------------------- decisions

  private sign(action: string, op: Pick<WriteOp, 'op_id' | 'params_hash'>): string {
    return createHmac('sha256', this.cfg.telegramBotToken).update(`${action}:${op.op_id}:${op.params_hash}`).digest('hex').slice(0, 16);
  }

  buttons(op: WriteOp): InlineButton[][] {
    return [[
      { text: 'Виконати', callback_data: `a:${op.op_id}:${this.sign('a', op)}` },
      { text: 'Відхилити', callback_data: `r:${op.op_id}:${this.sign('r', op)}` },
    ]];
  }

  cardText(op: WriteOp): string {
    const tz = this.sync.timezone;
    const until = localParts(Date.parse(`${op.expires_at.replace(' ', 'T')}Z`), tz).datetime.slice(0, 16);
    const head = op.status === 'pending' ? `Запис у Poster #${op.op_id}` : `Запис у Poster #${op.op_id} — ${STATUS_UA[op.status]}`;
    const tail = op.status === 'pending'
      ? `Запропонував: ${op.proposed_by ?? '?'} · чинне до ${until}`
      : [op.verify_note ? `Перевірка: ${op.verify_note}` : '', op.result_id ? `Poster id: ${op.result_id}` : ''].filter(Boolean).join('\n');
    return [head, '', op.summary, '', tail].join('\n').trim();
  }

  private async sendCard(op: WriteOp): Promise<void> {
    if (!this.bot || !this.ownerId) return;
    try {
      const m = await this.bot.sendMessage(this.ownerId, this.cardText(op), this.buttons(op));
      this.db.prepare('UPDATE write_ops SET tg_message_id = ? WHERE op_id = ?').run(m.message_id, op.op_id);
    } catch (e) {
      this.log(`card for #${op.op_id} not sent: ${(e as Error).message}`); // resent by sweep()
    }
  }

  private async refreshCard(op: WriteOp): Promise<void> {
    if (!this.bot || !op.tg_message_id) return;
    try { await this.bot.editMessageText(this.ownerId, op.tg_message_id, this.cardText(op)); } catch (e) {
      this.log(`card for #${op.op_id} not updated: ${(e as Error).message}`);
    }
  }

  /** Telegram update → decision. Returns what was done, for tests and logs. */
  async handleUpdate(u: TgUpdate): Promise<string> {
    if (u.message?.text && /^\/(start|id)\b/.test(u.message.text) && this.bot) {
      const from = u.message.from?.id ?? u.message.chat.id;
      const isOwner = from === this.ownerId;
      await this.bot.sendMessage(u.message.chat.id, isOwner
        ? 'Це бот підтвердження записів у Poster. Сюди приходитимуть картки з кнопками «Виконати» / «Відхилити».'
        : `Ваш Telegram id: ${from}. Щоб підтверджувати записи в Poster, власник вписує його в TELEGRAM_OWNER_ID на сервері.`).catch(() => undefined);
      return 'hello';
    }
    const q = u.callback_query;
    if (!q?.data) return 'ignored';
    const answer = (text: string) => this.bot?.answerCallbackQuery(q.id, text).catch(() => undefined);
    const m = /^([ar]):(\d+):([0-9a-f]{16})$/.exec(q.data);
    const op = m ? this.get(Number(m[2])) : undefined;
    if (!m || !op || this.sign(m[1], op) !== m[3]) { await answer('Невідома кнопка'); return 'bad-button'; }
    if (q.from.id !== this.ownerId) {
      this.event(op.op_id, 'denied', `telegram:${q.from.id}`, 'button pressed by someone who is not the owner');
      await answer('Підтверджувати може лише власник');
      return 'denied';
    }
    const actor = `telegram:${q.from.id}`;
    if (m[1] === 'r') {
      const ok = this.db.prepare("UPDATE write_ops SET status = 'rejected', decided_by = ?, decided_at = ? WHERE op_id = ? AND status = 'pending'")
        .run(actor, sqlTime(this.now()), op.op_id).changes === 1;
      if (ok) this.event(op.op_id, 'rejected', actor, '');
      await answer(ok ? 'Відхилено' : `Уже: ${STATUS_UA[this.get(op.op_id)!.status]}`);
      await this.refreshCard(this.get(op.op_id)!);
      return ok ? 'rejected' : 'already-decided';
    }
    await answer('Виконую…');
    const result = await this.execute(op.op_id, actor);
    await this.refreshCard(this.get(op.op_id)!);
    return result;
  }

  // ---------------------------------------------------------------------------------- execution

  /**
   * Claim → send → verify. The claim is one UPDATE guarded by status = 'pending', so a double tap,
   * a second process or a replayed button sends nothing twice.
   */
  async execute(id: number, actor: string): Promise<string> {
    const now = this.now();
    const op = this.get(id);
    if (!op) return 'missing';
    const dayCents = (this.db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS s FROM write_ops
        WHERE status IN ('executing', 'done', 'mismatch', 'unknown') AND decided_at >= ?`).get(sqlTime(now - 86_400_000)) as { s: number }).s;
    const maxDay = this.cfg.writeMaxUahPerDay * 100;
    if (op.status === 'pending' && op.amount_cents > 0 && dayCents + op.amount_cents > maxDay) {
      this.event(id, 'limit', actor, `24h total would be ${uah(dayCents + op.amount_cents)} > ${uah(maxDay)}`);
      await this.notify(`#${id} не виконано: за останні 24 години вийде ${uah(dayCents + op.amount_cents)}, ліміт ${uah(maxDay)} (WRITE_MAX_UAH_PER_DAY).`);
      return 'limit';
    }
    const claimed = this.db.prepare(`UPDATE write_ops SET status = 'executing', decided_by = ?, decided_at = ?
        WHERE op_id = ? AND status = 'pending' AND expires_at > ?`).run(actor, sqlTime(now), id, sqlTime(now)).changes === 1;
    if (!claimed) return this.get(id)!.status === 'pending' ? 'expired' : 'already-decided';
    this.event(id, 'approved', actor, '');

    const spec: WriteSpec = SPECS[op.method];
    const body = JSON.parse(op.body);
    if (createHash('sha256').update(`${op.method}\n${op.body}`).digest('hex') !== op.params_hash) {
      return this.finish(id, 'failed', { note: 'stored body does not match its hash; nothing sent' });
    }
    let envelope: any;
    try {
      envelope = await this.client.post(op.method, body, 'json');
    } catch (e) {
      const msg = this.client.redact((e as Error).message);
      // Code 0 = no answer from Poster: the request may or may not have been applied. Never retried.
      const status: OpStatus = e instanceof PosterError && e.code !== 0 ? 'failed' : 'unknown';
      return this.finish(id, status, { response: msg, note: msg });
    }
    const resultId = envelope?.response != null && typeof envelope.response !== 'object' ? String(envelope.response) : null;
    let verify = { ok: null as boolean | null, note: 'автоматичної перевірки для цього методу немає' };
    if (spec.verify && resultId) {
      try { verify = await spec.verify(this.client, JSON.parse(op.input), resultId); } catch (e) {
        verify = { ok: null, note: `перечитати не вдалося: ${this.client.redact((e as Error).message)}` };
      }
    }
    const status: OpStatus = verify.ok === false ? 'mismatch' : 'done';
    const r = this.finish(id, status, { response: JSON.stringify(envelope).slice(0, 4000), resultId, note: verify.note });
    if (op.revert_of && status === 'done') this.event(op.revert_of, 'reverted', actor, `by #${id}`);
    void this.sync.run('quick').catch(() => undefined);
    return r;
  }

  private finish(id: number, status: OpStatus, x: { response?: string; resultId?: string | null; note?: string }): string {
    this.db.prepare('UPDATE write_ops SET status = ?, finished_at = ?, response = ?, result_id = ?, verify_note = ? WHERE op_id = ?')
      .run(status, sqlTime(this.now()), x.response ?? null, x.resultId ?? null, x.note ?? null, id);
    this.event(id, status, 'executor', x.note ?? '');
    if (status !== 'done') void this.notify(`#${id}: ${STATUS_UA[status]}.${x.note ? ` ${x.note}` : ''}`);
    return status;
  }

  private async notify(text: string): Promise<void> {
    if (!this.bot || !this.ownerId) return;
    await this.bot.sendMessage(this.ownerId, text).catch((e) => this.log(`notify failed: ${(e as Error).message}`));
  }

  private event(opId: number, event: string, actor: string, detail: string): void {
    this.db.prepare('INSERT INTO write_events (op_id, at, event, actor, detail) VALUES (?, ?, ?, ?, ?)')
      .run(opId, sqlTime(this.now()), event, actor, detail);
  }

  events(limit: number): unknown[] {
    return this.db.prepare('SELECT id, op_id, at, event, actor, detail FROM write_events ORDER BY id DESC LIMIT ?').all(limit);
  }

  // ---------------------------------------------------------------------------- housekeeping

  /** Expire stale proposals, resend cards that never left, flag executions that died mid-way. */
  async sweep(): Promise<void> {
    const now = sqlTime(this.now());
    const stale = this.db.prepare("SELECT * FROM write_ops WHERE status = 'pending' AND expires_at <= ?").all(now) as WriteOp[];
    for (const op of stale) {
      if (this.db.prepare("UPDATE write_ops SET status = 'expired', finished_at = ? WHERE op_id = ? AND status = 'pending'").run(now, op.op_id).changes) {
        this.event(op.op_id, 'expired', 'sweep', '');
        await this.refreshCard(this.get(op.op_id)!);
      }
    }
    const unsent = this.db.prepare("SELECT * FROM write_ops WHERE status = 'pending' AND tg_message_id IS NULL").all() as WriteOp[];
    for (const op of unsent) await this.sendCard(op);
    // A process that died between the claim and Poster's answer leaves "executing" behind.
    const dead = this.db.prepare("SELECT op_id FROM write_ops WHERE status = 'executing' AND decided_at <= ?")
      .all(sqlTime(this.now() - 5 * 60_000)) as Array<{ op_id: number }>;
    for (const d of dead) this.finish(d.op_id, 'unknown', { note: 'процес зупинився під час запису' });
  }

  /** Long-poll Telegram for button presses. One poller per bot: a second one gets 409 and backs off. */
  start(): () => void {
    if (!this.bot || this.polling) return () => undefined;
    this.polling = true;
    const loop = async () => {
      while (this.polling) {
        try {
          await this.sweep();
          const updates = await this.bot!.getUpdates(this.offset, 25);
          for (const u of updates) {
            this.offset = u.update_id + 1;
            await this.handleUpdate(u).catch((e) => this.log(`update ${u.update_id}: ${(e as Error).message}`));
          }
        } catch (e) {
          const conflict = e instanceof TelegramError && e.code === 409;
          this.log(conflict ? 'another process is polling this bot; retrying in 60 s' : (e as Error).message);
          await new Promise((r) => setTimeout(r, conflict ? 60_000 : 5_000).unref?.());
        }
      }
    };
    void loop();
    return () => { this.polling = false; };
  }
}
