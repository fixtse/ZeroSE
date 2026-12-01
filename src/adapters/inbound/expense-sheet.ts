import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Expenses, Ledger } from '../../application/expenses.js';
import type { AccessProfile } from '../../domain/access.js';
import { localClock } from '../../domain/time.js';

const page = readFileSync('assets/expense-sheet.html', 'utf8');
const id = z.coerce.number().int().positive();
const money = z.number().finite().positive().max(10_000_000);
const expense = z
  .object({
    description: z.string().trim().min(1).max(200),
    amount: money,
    currency: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/),
    payerId: id,
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    split: z
      .array(
        z.object({
          personId: id,
          amount: z.number().finite().min(0).max(10_000_000).optional(),
        }),
      )
      .min(1)
      .max(50),
  })
  .strict();

/**
 * Unauthenticated shared editor for one chat's ledger. Possession of the unguessable link token
 * (kept in the URL fragment and sent as a header) is the authorization, like a shared spreadsheet.
 */
export class ExpenseSheet {
  constructor(
    private expenses: Expenses,
    private profile: (bot: string, chatId: string) => Promise<AccessProfile | undefined>,
  ) {}
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    read: () => Promise<unknown>,
    send: (status: number, value: unknown) => void,
  ) {
    if (req.method === 'GET' && (path === '/cuentas' || path === '/cuentas/')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
      });
      res.end(page);
      return true;
    }
    const match = /^\/v1\/expense-sheet(?:\/(expenses|people|settlements)(?:\/(\d{1,10}))?)?$/.exec(
      path,
    );
    if (!match) return false;
    const token = String(req.headers['x-expense-token'] || '');
    const found = await this.expenses.linkLedger(token);
    const profile = found && (await this.profile(found.bot, found.chatId));
    if (!profile?.enabled || !profile.capabilities.includes('expenses')) {
      send(404, { error: 'Enlace no válido o caducado.' });
      return true;
    }
    const ledger: Ledger = { bot: profile.bot, chatId: profile.chatId, kind: profile.kind };
    const actor = { link: true };
    const [, kind, rawId] = match;
    const target = rawId ? Number(rawId) : undefined;
    try {
      const names = async () =>
        new Map((await this.expenses.sheet(ledger)).people.map((p) => [p.id, p.name]));
      const name = (map: Map<number, string>, personId: number) => {
        const value = map.get(personId);
        if (!value) throw new Error('Persona desconocida.');
        return value;
      };
      if (req.method === 'GET' && !kind) {
        const sheet = await this.expenses.sheet(ledger, profile.replyLanguage);
        return (
          send(200, {
            ...sheet,
            title: profile.label,
            today: localClock(new Date(), profile.timezone || 'UTC').day,
          }),
          true
        );
      }
      if (kind === 'expenses' && (req.method === 'POST' || (req.method === 'PUT' && target))) {
        const input = expense.parse(await read());
        const map = await names();
        const value = {
          description: input.description,
          amount: input.amount,
          currency: input.currency,
          paidBy: name(map, input.payerId),
          split: input.split.map((s) => ({ person: name(map, s.personId), amount: s.amount })),
          spentOn: input.date,
          receipt: false,
        };
        send(
          200,
          target
            ? await this.expenses.edit(ledger, actor, target, value)
            : await this.expenses.add(ledger, actor, value),
        );
        return true;
      }
      if (kind === 'expenses' && req.method === 'DELETE' && target)
        return (send(200, await this.expenses.remove(ledger, [target])), true);
      if (kind === 'people' && (req.method === 'POST' || (req.method === 'PUT' && target))) {
        const input = z
          .object({ name: z.string().trim().min(1).max(100) })
          .strict()
          .parse(await read());
        send(
          200,
          target
            ? await this.expenses.renamePerson(ledger, target, input.name)
            : await this.expenses.addPerson(ledger, input.name),
        );
        return true;
      }
      if (kind === 'settlements' && req.method === 'POST' && !target) {
        const input = z
          .object({
            fromId: id,
            toId: id,
            currency: z
              .string()
              .trim()
              .regex(/^[A-Za-z]{3}$/),
            amount: money.optional(),
          })
          .strict()
          .parse(await read());
        const map = await names();
        send(
          200,
          await this.expenses.settle(ledger, actor, {
            from: name(map, input.fromId),
            to: name(map, input.toId),
            currency: input.currency,
            amount: input.amount,
            note: '',
          }),
        );
        return true;
      }
      if (kind === 'settlements' && req.method === 'DELETE' && target)
        return (send(200, await this.expenses.cancelSettlement(ledger, actor, target)), true);
      send(405, { error: 'Operación no permitida.' });
    } catch (error) {
      send(400, {
        error:
          error instanceof z.ZodError
            ? 'Revisa los datos.'
            : error instanceof Error
              ? error.message
              : 'Error',
      });
    }
    return true;
  }
}
