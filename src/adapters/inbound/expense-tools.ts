import { z } from 'zod';
import { Tools } from '../../application/tool-registry.js';
import { jsonPage } from '../../application/context-budget.js';
import type { Expenses, Ledger } from '../../application/expenses.js';
import type { ToolContext } from '../../domain/models.js';
import { localClock } from '../../domain/time.js';
import type { ReplyLanguage } from '../../domain/language.js';

const person = z.string().trim().min(1).max(100);
const currency = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/)
  .describe('ISO code such as EUR, PEN, USD');
const amount = z.number().finite().positive().max(10_000_000);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const resultOffset = z.number().int().min(0).default(0);
const actor = (c: ToolContext) => ({ telegramUserId: c.telegramUserId, image: c.messageImage });

/** Shared expense ledger of the current chat. Who speaks and attached images are server state. */
export function registerExpenseTools(
  tools: Tools,
  expenses: Expenses,
  ledger: Ledger,
  timezone: string,
  language?: ReplyLanguage,
  baseUrl?: () => string,
) {
  tools.add(
    'expense_add',
    'Record a shared expense in this chat\'s ledger (each currency is tracked separately). Use person names or "me" for the speaker; unknown names are added to the ledger, so check expense_people first and reuse existing spellings. For a receipt photo, read the total, currency, date and items; if anything is unclear or the split was not stated, ask before saving and never guess who participated. split lists everyone who shares the cost, including the payer when they take part: without amounts it splits evenly (weight for unequal shares); for people with their own items list each item price in items (never add them up yourself; code sums them) or give amount when the receipt shows one figure, and the rest is split among the others. When everyone has items and the total also includes tip, tax, service or delivery, set remainder proportional to spread that extra in proportion. Never compute shares yourself. Returns the expense and updated balances. Do not repeat after an uncertain failure; check expense_list.',
    z.object({
      description: z.string().trim().min(1).max(200),
      amount,
      currency,
      paid_by: person.default('me'),
      split: z
        .array(
          z.object({
            person,
            amount: z.number().finite().min(0).max(10_000_000).optional(),
            items: z.array(z.number().finite().min(0).max(10_000_000)).max(100).optional(),
            weight: z.number().finite().positive().max(1000).optional(),
          }),
        )
        .min(1)
        .max(50),
      remainder: z.enum(['even', 'proportional']).default('even'),
      date: day.optional(),
      receipt: z.boolean().default(false).describe('true when a receipt image was the source'),
    }),
    async (a, c) =>
      expenses.add(ledger, actor(c), {
        description: a.description,
        amount: a.amount,
        currency: a.currency,
        paidBy: a.paid_by,
        split: a.split,
        remainder: a.remainder,
        spentOn: a.date || localClock(new Date(), timezone).day,
        receipt: a.receipt,
      }),
  );
  tools.add(
    'expense_report',
    'Preferred way to show the ledger status in chat ("cuentas", "¿cómo vamos?", "who owes what"): returns a ready-made monospace table of paid/share/net per person and currency, the payments to settle up, pending confirmations and the latest entries. Use detail true (or more recent entries) when the user asks for the breakdown or to clarify recent records; detail shows each entry\'s split. Send its text unchanged in a code block, followed by its editor_url link to the editable sheet. Also use it when someone asks for the expenses link.',
    z.object({
      currency: currency.optional(),
      detail: z.boolean().default(false),
      recent: z.number().int().min(0).max(30).default(5),
    }),
    async (a, c) => {
      const report = await expenses.report(ledger, actor(c), {
        currency: a.currency?.toUpperCase(),
        detail: a.detail,
        recent: a.recent,
        language,
      });
      if (!baseUrl) return report;
      // Every report carries a fresh editor link so people can open the full sheet directly.
      const link = await expenses.createLink(ledger, actor(c), 30);
      return {
        ...report,
        editor_url: baseUrl().replace(/\/+$/, '') + '/cuentas/#' + link.token,
        editor_expires: link.expires,
        instructions:
          report.instructions +
          ' After the code block always include editor_url as given, as a link to see and edit the full sheet (anyone with it can edit; it expires in 30 days).',
      };
    },
  );
  if (baseUrl) {
    tools.add(
      'expense_link_revoke',
      "Disable every editor link of this chat's ledger shared so far (e.g. one was shared by mistake). Only when asked.",
      z.object({}),
      async () => expenses.revokeLinks(ledger),
    );
  }
  tools.add(
    'expense_balance',
    'Structured balances: net per person and currency, the fewest payments to settle up, what the speaker owes and is owed, and pending payments with IDs. For showing status to people prefer expense_report.',
    z.object({ currency: currency.optional(), result_offset: resultOffset }),
    async (a, c) =>
      jsonPage(
        await expenses.balance(ledger, actor(c), a.currency?.toUpperCase()),
        a.result_offset,
      ),
  );
  tools.add(
    'expense_list',
    "List recorded expenses in this chat's ledger, newest first, with split details and IDs. Filter by description text, person or currency; offset/limit pages.",
    z.object({
      query: z.string().trim().max(200).optional(),
      person: person.optional(),
      currency: currency.optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(50).default(20),
      result_offset: resultOffset,
    }),
    async (a, c) =>
      jsonPage(
        await expenses.list(
          ledger,
          {
            query: a.query,
            person: a.person,
            currency: a.currency,
            offset: a.offset,
            limit: a.limit,
          },
          actor(c),
        ),
        a.result_offset,
      ),
  );
  tools.add(
    'expense_delete',
    'Delete expenses only when the user asks to remove or correct them (to correct, delete and add again). Find exact IDs with expense_list and confirm which first.',
    z.object({ ids: z.array(z.number().int().positive()).min(1).max(20) }),
    async (a) => expenses.remove(ledger, a.ids),
  );
  tools.add(
    'expense_settle',
    'Record a payment that settles debt between two people (from pays to) in one currency. Omit amount to clear everything from owes to in that currency (reset their balance). It counts immediately when the receiving person says they were paid, when the message includes a payment image (transfer/Bizum/Yape screenshot; read its amount and check it matches), or in a private chat; otherwise it stays pending until the receiver confirms with expense_settlement_confirm. Do not repeat after an uncertain failure; check expense_settlements.',
    z.object({
      from: person.default('me'),
      to: person,
      currency,
      amount: amount.optional(),
      note: z.string().trim().max(200).default(''),
    }),
    async (a, c) =>
      expenses.settle(ledger, actor(c), {
        from: a.from,
        to: a.to,
        currency: a.currency,
        amount: a.amount,
        note: a.note,
      }),
  );
  tools.add(
    'expense_settlement_confirm',
    'Confirm a pending payment when its receiver says they got it (or a payment image is attached now). Get the ID from expense_balance or expense_settlements.',
    z.object({ id: z.number().int().positive() }),
    async (a, c) => expenses.confirm(ledger, actor(c), a.id),
  );
  tools.add(
    'expense_settlement_cancel',
    'Remove a pending or mistaken payment record only when the user asks. A confirmed payment can only be undone by its receiver.',
    z.object({ id: z.number().int().positive() }),
    async (a, c) => expenses.cancelSettlement(ledger, actor(c), a.id),
  );
  tools.add(
    'expense_settlements',
    'List recorded payments (pending and confirmed), newest first.',
    z.object({
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(50).default(20),
      result_offset: resultOffset,
    }),
    async (a) => jsonPage(await expenses.settlements(ledger, a.offset, a.limit), a.result_offset),
  );
  tools.add(
    'expense_people',
    "List the people in this chat's expense ledger and whether each is linked to a chat member.",
    z.object({}),
    async () => expenses.people(ledger),
  );
  tools.add(
    'expense_person_update',
    'Rename a ledger person or link them to a group member (name or @username) so they can confirm payments and use "me". Only when asked.',
    z
      .object({ person, name: person.optional(), member: person.optional() })
      .refine((a) => a.name || a.member, 'Give name or member'),
    async (a, c) =>
      expenses.updatePerson(ledger, actor(c), a.person, { name: a.name, member: a.member }),
  );
}
