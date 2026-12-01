import type { IncomingMessage } from 'node:http';
import { assistantIdPattern } from '../../domain/access.js';
import type { AccessRepository } from '../../application/access.js';
import type { Expenses } from '../../application/expenses.js';

/** Admin access to a chat's shared expense ledger: status, and a short-lived editor link. */
export class ExpensesAdmin {
  constructor(
    private profiles: Pick<AccessRepository, 'profile'>,
    private expenses: Expenses,
  ) {}
  async handle(req: IncomingMessage, path: string, send: (status: number, value: unknown) => void) {
    const match = new RegExp(
      '^/v1/admin/profiles/(' + assistantIdPattern + ')/([^/]{1,100})/expenses(/link)?$',
    ).exec(path);
    if (!match) return false;
    const [, bot, rawChat, link] = match;
    if (req.method !== (link ? 'POST' : 'GET')) {
      send(405, { error: 'Operación no permitida.' });
      return true;
    }
    const chatId = decodeURIComponent(rawChat);
    const profile = await this.profiles.profile(bot, chatId);
    if (!profile) {
      send(404, { error: 'Perfil no encontrado.' });
      return true;
    }
    const ledger = { bot, chatId, kind: profile.kind };
    if (link) {
      // The embedded editor uses the same token-authorized page as shared links, valid for a day.
      send(200, await this.expenses.createLink(ledger, {}, 1));
      return true;
    }
    const [balance, recent, settlements] = await Promise.all([
      this.expenses.balance(ledger, undefined),
      this.expenses.list(ledger, { offset: 0, limit: 50 }, {}),
      this.expenses.settlements(ledger, 0, 20),
    ]);
    send(200, { balance, expenses: recent, settlements });
    return true;
  }
}
