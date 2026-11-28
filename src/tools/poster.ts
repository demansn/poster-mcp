import { z } from 'zod';
import { PosterError } from '../poster/client.js';
import { docUrl, listMethods, methodDoc } from '../poster/docs.js';
import { SPECS, PROPOSABLE } from '../writes/specs.js';
import { type WriteOp, WriteRefused } from '../writes/service.js';
import { type Ctx, ToolError, tool } from './core.js';

const METHOD = z.string().regex(/^[A-Za-z]+\.[A-Za-z0-9]+$/, 'expected "section.methodName", e.g. menu.getProducts');

export const posterMethods = tool({
  name: 'poster_methods',
  title: 'List Poster API methods',
  kind: 'live',
  description:
    'Catalogue of Poster Web API methods from the official documentation, grouped by section (menu, storage, clients, '
    + 'finance, dash, …). Use with poster_docs to learn exact parameters before poster_read / poster_propose.',
  input: { section: z.string().optional().describe('Only this section, e.g. "storage".') },
  handler: async (args) => {
    const all = await listMethods();
    if (args.section) {
      if (!all[args.section]) throw new ToolError(`Unknown section. Available: ${Object.keys(all).join(', ')}`);
      return { section: args.section, methods: all[args.section] };
    }
    return { sections: all };
  },
});

export const posterDocs = tool({
  name: 'poster_docs',
  title: 'Poster API method reference',
  kind: 'live',
  description:
    'Official reference for one Poster API method: parameters, units and response fields. ALWAYS read it before '
    + 'poster_propose — units differ between methods (prices in minor units, supply sums in currency units, etc.).',
  input: { method: METHOD },
  handler: async (args) => {
    try {
      return { method: args.method, source: docUrl(args.method), reference: await methodDoc(args.method) };
    } catch (e) { throw new ToolError((e as Error).message); }
  },
});

function capResponse(data: unknown, maxItems: number): { data: unknown; truncated?: string } {
  if (Array.isArray(data) && data.length > maxItems) {
    return { data: data.slice(0, maxItems), truncated: `showing ${maxItems} of ${data.length} items; raise max_items or narrow the request` };
  }
  const text = JSON.stringify(data) ?? '';
  if (text.length > 200_000) return { data: text.slice(0, 200_000), truncated: 'response cut at 200k characters; narrow the request' };
  return { data };
}

export const posterRead = tool({
  name: 'poster_read',
  title: 'Live read from Poster',
  kind: 'live',
  description:
    'Call any read-only Poster API method (section.get…) directly and return the raw response — for data that is not in '
    + 'the local mirror or must be fresh this second (e.g. open checks via dash.getTransactions status=1, cash shifts, '
    + 'promotions, a single supply). Prefer the analytics tools for aggregates. See poster_docs for parameters.',
  input: {
    method: METHOD,
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    max_items: z.number().int().min(1).max(2000).optional().describe('Cap for array responses (default 100).'),
  },
  handler: async (args, ctx) => {
    const name = args.method.split('.')[1];
    if (!/^get[A-Z0-9]?/.test(name)) throw new ToolError('poster_read only calls get* methods. Use poster_propose for changes.');
    try {
      const data = await ctx.client.get(args.method, args.params ?? {});
      return { method: args.method, ...capResponse(data, args.max_items ?? 100) };
    } catch (e) {
      if (e instanceof PosterError) throw new ToolError(`${e.message}. Reference: ${docUrl(args.method)}`);
      throw e;
    }
  },
});

// ------------------------------------------------------------------------- writes (approved in Telegram)

function writes(ctx: Ctx) {
  if (!ctx.writes) throw new ToolError('Writes are disabled (POSTER_WRITE_ENABLED=false).');
  return ctx.writes;
}

function view(op: WriteOp) {
  return {
    op_id: op.op_id, status: op.status, method: op.method, summary: op.summary,
    amount_uah: op.amount_cents / 100, proposed_by: op.proposed_by, created_at_utc: op.created_at, expires_at_utc: op.expires_at,
    decided_by: op.decided_by, decided_at_utc: op.decided_at, poster_id: op.result_id, check: op.verify_note,
    revert_of: op.revert_of, reverted_by: op.reverted_by,
  };
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    if (e instanceof WriteRefused) throw new ToolError(e.message);
    throw e;
  }
}

const NEXT_STEP = 'Nothing has been sent to Poster. The owner got a card with this summary in Telegram and decides there; '
  + 'you cannot approve it. Tell the user what you proposed and check later with poster_op_status.';

export const posterPropose = tool({
  name: 'poster_propose',
  title: 'Propose a change in Poster',
  kind: 'poster_write',
  description:
    'Propose a change IN THE REAL POSTER ACCOUNT. Nothing is executed by this call: the owner gets a Telegram card '
    + '(what changes, sums in hryvnias) and taps "Виконати" or "Відхилити". There is no way for you to approve it. '
    + 'Only these methods are allowed:\n'
    + PROPOSABLE.map((m) => `- ${SPECS[m].help}`).join('\n')
    + '\nResolve ids with `find` first. Money is plain hryvnias per unit; quantities are kg for weighed goods. '
    + 'Repeating an identical pending proposal returns the existing one. Limits per operation and per 24 h apply.',
  input: {
    method: z.enum(PROPOSABLE as [string, ...string[]]),
    input: z.record(z.string(), z.any()).describe('Fields exactly as listed for the method above.'),
    idempotency_key: z.string().max(100).optional().describe('Same key = same operation, never a second card.'),
  },
  handler: (args, ctx) => guarded(async () => {
    const op = await writes(ctx).propose(args.method, args.input, { proposedBy: 'assistant', idempotencyKey: args.idempotency_key });
    return { ...view(op), next_step: op.status === 'pending' ? NEXT_STEP : `Operation already exists with status ${op.status}.` };
  }),
});

export const posterOpStatus = tool({
  name: 'poster_op_status',
  title: 'Status of proposed Poster changes',
  kind: 'live',
  description: 'One proposed write by op_id, or the latest ones: pending, rejected, expired, done, mismatch (done but the '
    + 'read-back differs), failed (nothing written) or unknown (no answer from Poster: the owner must check by hand).',
  input: {
    op_id: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  },
  handler: (args, ctx) => {
    const w = writes(ctx);
    if (args.op_id) {
      const op = w.get(args.op_id);
      if (!op) throw new ToolError(`Operation #${args.op_id} not found.`);
      return view(op);
    }
    return { operations: w.recent(args.limit ?? 20).map(view) };
  },
});

export const posterRevert = tool({
  name: 'poster_revert',
  title: 'Propose undoing a Poster change',
  kind: 'poster_write',
  description: 'Propose the compensating operation for an executed write (e.g. delete the supply it created). It needs the '
    + 'owner\'s approval in Telegram like any other write. Some operations cannot be undone through the API.',
  input: { op_id: z.number().int().positive() },
  handler: (args, ctx) => guarded(async () => {
    const op = await writes(ctx).proposeRevert(args.op_id, 'assistant');
    return { ...view(op), next_step: NEXT_STEP };
  }),
});

export const writeLog = tool({
  name: 'write_log',
  title: 'Audit log of writes',
  kind: 'live',
  description: 'History of proposed writes step by step: proposed, approved/rejected by whom, Poster answer, read-back check.',
  input: { limit: z.number().int().min(1).max(500).optional() },
  handler: (args, ctx) => ({ events: writes(ctx).events(args.limit ?? 50) }),
});
