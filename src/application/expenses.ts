import { createHash, randomBytes } from 'node:crypto';
import {
  balances,
  currencyPattern,
  fromCents,
  pairDebt,
  simplify,
  textTable,
  amountText,
  allocate,
  toCents,
  type Expense,
  type ExpensePerson,
  type ExpenseShare,
  type Settlement,
} from '../domain/expenses.js';
import type { GroupMembersRepository } from './group-members.js';
import { replyText } from '../domain/language.js';
import type { ReplyLanguage } from '../domain/language.js';

/** A chat's ledger. Every member of a group chat shares the same one. */
export interface Ledger {
  bot: string;
  chatId: string;
  kind: 'user' | 'group';
}
export interface NewExpense {
  description: string;
  currency: string;
  totalCents: number;
  payerId: number;
  spentOn: string;
  shares: ExpenseShare[];
  receipt: boolean;
}
export interface ExpenseRecord extends Expense {
  created: string;
}
export interface SettlementRecord extends Settlement {
  proof: 'confirmation' | 'payment_image' | 'owner' | 'link' | null;
  note: string;
  created: string;
}

export interface ExpensesRepository {
  people(ledger: Ledger): Promise<ExpensePerson[]>;
  addPerson(ledger: Ledger, name: string, telegramUserId?: string | null): Promise<ExpensePerson>;
  updatePerson(
    ledger: Ledger,
    id: number,
    change: { name?: string; telegramUserId?: string | null },
  ): Promise<ExpensePerson>;
  addExpense(ledger: Ledger, expense: NewExpense, createdBy?: string): Promise<ExpenseRecord>;
  expenses(ledger: Ledger): Promise<ExpenseRecord[]>;
  updateExpense(
    ledger: Ledger,
    id: number,
    expense: NewExpense,
  ): Promise<ExpenseRecord | undefined>;
  deleteExpenses(ledger: Ledger, ids: number[]): Promise<number>;
  createLink(ledger: Ledger, tokenHash: string, expiresAt: Date, createdBy?: string): Promise<void>;
  /** The ledger of an unexpired link, if any. */
  link(tokenHash: string): Promise<{ bot: string; chatId: string } | undefined>;
  revokeLinks(ledger: Ledger): Promise<number>;
  /** Move a chat's ledger to a new chat ID, merging people with an existing ledger there. */
  migrateLedger(bot: string, from: string, to: string): Promise<{ expenses: number }>;
  settlements(ledger: Ledger): Promise<SettlementRecord[]>;
  addSettlement(
    ledger: Ledger,
    value: Omit<SettlementRecord, 'id' | 'created'>,
    createdBy?: string,
  ): Promise<SettlementRecord>;
  confirmSettlement(
    ledger: Ledger,
    id: number,
    proof: 'confirmation' | 'payment_image' | 'owner' | 'link',
    by?: string,
  ): Promise<SettlementRecord | undefined>;
  deleteSettlement(ledger: Ledger, id: number): Promise<boolean>;
}

/** Who is talking and what came with the message; server state, never a model argument. */
export interface ExpenseActor {
  telegramUserId?: string;
  image?: boolean;
  /** Acting through a shared editor link, which is trusted like the ledger spreadsheet. */
  link?: boolean;
}
export interface ExpenseInput {
  description: string;
  amount: number;
  currency: string;
  paidBy: string;
  split: SplitInput[];
  spentOn: string;
  receipt: boolean;
  remainder?: 'even' | 'proportional';
}
export interface SplitInput {
  person: string;
  amount?: number;
  /** Item prices this person had; code adds them up. */
  items?: number[];
  weight?: number;
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const fold = (value: string) =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
const words = (value: string) => fold(value).split(/\s+/).filter(Boolean);
const me = /^(me|yo|i|mí|mi)$/i;
const money = (cents: number, currency: string) => ({ amount: fromCents(cents), currency });

export class Expenses {
  constructor(
    private repository: ExpensesRepository,
    private members?: Pick<GroupMembersRepository, 'list' | 'get'>,
  ) {}

  /** Find a person by name, "me", or a group member's name/@username; optionally create them. */
  async person(ledger: Ledger, ref: string, actor: ExpenseActor, create = false) {
    const people = await this.repository.people(ledger);
    const value = ref.trim().replace(/^@/, '');
    if (me.test(value)) return this.self(ledger, people, actor);
    const key = fold(value);
    const found = people.find((p) => fold(p.name) === key);
    if (found?.telegramUserId) return found;
    // A chat member named by full name, first name or @username is that member, never a new person.
    const member = await this.member(ledger, key);
    if (member) {
      if (member.userId === actor.telegramUserId) return this.self(ledger, people, actor);
      const linked = people.find((p) => p.telegramUserId === member.userId);
      if (linked) return linked;
      const unlinked = found || this.unlinkedMatch(people, member.name);
      if (unlinked)
        return this.repository.updatePerson(ledger, unlinked.id, { telegramUserId: member.userId });
    }
    if (found) return found;
    const partial = people.filter((p) => words(p.name).includes(key));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1)
      throw new Error(
        `"${ref}" matches several people: ${partial.map((p) => p.name).join(', ')}. Use the full name.`,
      );
    if (!create)
      throw new Error(`Unknown person "${ref}". Check expense_people for the ledger's names.`);
    return this.repository.addPerson(ledger, member?.name || value, member?.userId || null);
  }
  /** One unlinked ledger person whose name is the member's full name or one of its words. */
  private unlinkedMatch(people: ExpensePerson[], memberName: string) {
    const full = fold(memberName);
    const parts = words(memberName);
    const matches = people.filter(
      (p) => !p.telegramUserId && (fold(p.name) === full || parts.includes(fold(p.name))),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  private async self(ledger: Ledger, people: ExpensePerson[], actor: ExpenseActor) {
    if (ledger.kind === 'user') {
      const owner = people.find((p) => p.telegramUserId === ledger.chatId);
      return owner || this.repository.addPerson(ledger, 'Yo', ledger.chatId);
    }
    if (!actor.telegramUserId) throw new Error('Cannot tell who is speaking; use a name instead');
    const linked = people.find((p) => p.telegramUserId === actor.telegramUserId);
    if (linked) return linked;
    const member = await this.members?.get(ledger.bot, ledger.chatId, actor.telegramUserId);
    const name = member?.name || 'User ' + actor.telegramUserId;
    const unlinked = this.unlinkedMatch(people, name);
    if (unlinked)
      return this.repository.updatePerson(ledger, unlinked.id, {
        telegramUserId: actor.telegramUserId,
      });
    const taken = people.some((p) => fold(p.name) === fold(name));
    return this.repository.addPerson(
      ledger,
      taken ? `${name} (${actor.telegramUserId})` : name,
      actor.telegramUserId,
    );
  }
  private async member(ledger: Ledger, key: string) {
    if (ledger.kind !== 'group' || !this.members) return undefined;
    const page = await this.members.list(ledger.bot, ledger.chatId, '', 0, 200);
    const present = page.items.filter((m) => m.present);
    const exact = present.filter(
      (m) => fold(m.name) === key || fold(m.username) === key || m.userId === key,
    );
    if (exact.length) return exact.length === 1 ? exact[0] : undefined;
    const byWord = present.filter((m) => words(m.name).includes(key));
    return byWord.length === 1 ? byWord[0] : undefined;
  }

  async add(ledger: Ledger, actor: ExpenseActor, input: ExpenseInput) {
    const value = await this.build(ledger, actor, input);
    const saved = await this.repository.addExpense(ledger, value, actor.telegramUserId);
    return {
      expense: this.describe(saved, await this.names(ledger)),
      balance: await this.balance(ledger, actor, value.currency),
    };
  }
  /** Replace an expense's fields and split (used by the shared editor). */
  async edit(ledger: Ledger, actor: ExpenseActor, id: number, input: ExpenseInput) {
    const value = await this.build(ledger, actor, input);
    const saved = await this.repository.updateExpense(ledger, id, value);
    if (!saved) throw new Error('No expense with that id');
    return { expense: this.describe(saved, await this.names(ledger)) };
  }
  private async build(ledger: Ledger, actor: ExpenseActor, input: ExpenseInput) {
    const currency = input.currency.toUpperCase();
    if (!currencyPattern.test(currency)) throw new Error('Use a 3-letter ISO currency code');
    const total = toCents(input.amount);
    const payer = await this.person(ledger, input.paidBy, actor, true);
    const people: ExpensePerson[] = [];
    for (const part of input.split)
      people.push(await this.person(ledger, part.person, actor, true));
    const ids = people.map((p) => p.id);
    if (new Set(ids).size !== ids.length) throw new Error('Each person may appear once in split');
    const shares = allocate(
      total,
      input.split.map((part, i) => {
        if (part.amount !== undefined && part.items?.length)
          throw new Error(`Give ${part.person} either amount or items, not both`);
        const cents = part.items?.length
          ? part.items.reduce((sum, price) => sum + Math.round(price * 100), 0)
          : part.amount === undefined
            ? undefined
            : Math.round(part.amount * 100);
        return { personId: people[i].id, fixedCents: cents, weight: part.weight };
      }),
      input.remainder,
    );
    return {
      description: input.description,
      currency,
      totalCents: total,
      payerId: payer.id,
      spentOn: input.spentOn,
      shares,
      receipt: input.receipt,
    } satisfies NewExpense;
  }

  async list(
    ledger: Ledger,
    filter: { query?: string; person?: string; currency?: string; offset: number; limit: number },
    actor: ExpenseActor,
  ) {
    const names = await this.names(ledger);
    const person = filter.person ? (await this.person(ledger, filter.person, actor)).id : undefined;
    const query = filter.query?.trim().toLowerCase();
    const items = (await this.repository.expenses(ledger))
      .filter(
        (e) =>
          (!query || e.description.toLowerCase().includes(query)) &&
          (!filter.currency || e.currency === filter.currency.toUpperCase()) &&
          (person === undefined ||
            e.payerId === person ||
            e.shares.some((s) => s.personId === person)),
      )
      .sort((a, b) => b.spentOn.localeCompare(a.spentOn) || b.id - a.id);
    const page = items.slice(filter.offset, filter.offset + filter.limit);
    return {
      items: page.map((e) => this.describe(e, names)),
      total: items.length,
      next_offset: filter.offset + page.length < items.length ? filter.offset + page.length : null,
    };
  }

  async balance(ledger: Ledger, actor: ExpenseActor | undefined, currency?: string) {
    const [expenses, settlements, names] = await Promise.all([
      this.repository.expenses(ledger),
      this.repository.settlements(ledger),
      this.names(ledger),
    ]);
    const all = balances(expenses, settlements);
    if (currency) for (const key of [...all.keys()]) if (key !== currency) all.delete(key);
    const self = actor
      ? await this.self(ledger, await this.repository.people(ledger), actor).catch(() => undefined)
      : undefined;
    const transfers = simplify(all);
    const name = (id: number) => names.get(id) || '#' + id;
    return {
      currencies: [...all]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([code, ledgerBalances]) => ({
          currency: code,
          people: [...ledgerBalances]
            .filter(([, cents]) => cents !== 0)
            .map(([id, cents]) => ({ person: name(id), net: fromCents(cents) }))
            .sort((a, b) => b.net - a.net),
        }))
        .filter((c) => c.people.length),
      settle_up: transfers.map((t) => ({
        from: name(t.fromId),
        to: name(t.toId),
        ...money(t.cents, t.currency),
      })),
      you: self
        ? {
            person: self.name,
            owe: transfers
              .filter((t) => t.fromId === self.id)
              .map((t) => ({ to: name(t.toId), ...money(t.cents, t.currency) })),
            owed: transfers
              .filter((t) => t.toId === self.id)
              .map((t) => ({ from: name(t.fromId), ...money(t.cents, t.currency) })),
          }
        : undefined,
      pending_settlements: settlements
        .filter((s) => s.status === 'pending' && (!currency || s.currency === currency))
        .map((s) => this.settlement(s, names)),
      note: 'Positive net: others owe this person. Each currency is settled separately.',
    };
  }

  /** Chat-ready summary: balances per currency, payments to settle, optionally recent entries. */
  async report(
    ledger: Ledger,
    actor: ExpenseActor,
    options: { currency?: string; detail: boolean; recent: number; language?: ReplyLanguage },
  ) {
    const say = (es: string, en: string) => replyText(options.language, es, en);
    const [all, settlements, names] = await Promise.all([
      this.repository.expenses(ledger),
      this.repository.settlements(ledger),
      this.names(ledger),
    ]);
    const expenses = options.currency ? all.filter((e) => e.currency === options.currency) : all;
    const ledgers = balances(expenses, settlements);
    if (options.currency)
      for (const key of [...ledgers.keys()]) if (key !== options.currency) ledgers.delete(key);
    const name = (id: number) => names.get(id) || '#' + id;
    const sections: string[] = [];
    for (const [currency, people] of [...ledgers].sort(([a], [b]) => a.localeCompare(b))) {
      const rows = [...people].filter(([, c]) => c !== 0).sort(([, a], [, b]) => b - a);
      if (!rows.length) continue;
      const spent = new Map<number, number>();
      const owes = new Map<number, number>();
      for (const e of expenses.filter((x) => x.currency === currency)) {
        spent.set(e.payerId, (spent.get(e.payerId) || 0) + e.totalCents);
        for (const s of e.shares) owes.set(s.personId, (owes.get(s.personId) || 0) + s.cents);
      }
      sections.push(
        `${say('Saldo', 'Balance')} ${currency}\n` +
          textTable(
            [say('Persona', 'Person'), say('Pagó', 'Paid'), say('Consumo', 'Share'), 'Neto'],
            rows.map(([id, cents]) => [
              name(id),
              amountText(spent.get(id) || 0),
              amountText(owes.get(id) || 0),
              (cents > 0 ? '+' : '') + amountText(cents),
            ]),
            [false, true, true, true],
          ),
      );
    }
    const transfers = simplify(ledgers);
    sections.push(
      transfers.length
        ? `${say('Para quedar a mano', 'To settle up')}\n` +
            transfers
              .map(
                (t) => `${name(t.fromId)} → ${name(t.toId)}: ${amountText(t.cents)} ${t.currency}`,
              )
              .join('\n')
        : say('Todo saldado ✓', 'All settled ✓'),
    );
    const pending = settlements.filter(
      (s) => s.status === 'pending' && (!options.currency || s.currency === options.currency),
    );
    if (pending.length)
      sections.push(
        `${say('Pagos por confirmar', 'Payments awaiting confirmation')}\n` +
          pending
            .map(
              (s) =>
                `#${s.id} ${name(s.fromId)} → ${name(s.toId)}: ${amountText(s.cents)} ${s.currency}`,
            )
            .join('\n'),
      );
    if (options.recent > 0) {
      const recent = [...expenses]
        .sort((a, b) => b.spentOn.localeCompare(a.spentOn) || b.id - a.id)
        .slice(0, options.recent);
      if (recent.length)
        sections.push(
          `${say('Últimos registros', 'Latest entries')}\n` +
            (options.detail
              ? recent
                  .map(
                    (e) =>
                      `#${e.id} ${e.spentOn.slice(5)} ${e.description} — ${amountText(e.totalCents)} ${e.currency}\n` +
                      `  ${say('pagó', 'paid by')} ${name(e.payerId)}${e.receipt ? ' 🧾' : ''}\n` +
                      e.shares
                        .map((s) => `  · ${name(s.personId)} ${amountText(s.cents)}`)
                        .join('\n'),
                  )
                  .join('\n')
              : textTable(
                  ['#', say('Concepto', 'Item'), 'Total', say('Pagó', 'Paid')],
                  recent.map((e) => [
                    String(e.id),
                    e.description,
                    amountText(e.totalCents) +
                      (ledgers.size > 1 || !options.currency ? ' ' + e.currency : ''),
                    name(e.payerId),
                  ]),
                  [false, false, true, false],
                )),
        );
    }
    const self = actor.telegramUserId
      ? await this.self(ledger, await this.repository.people(ledger), actor).catch(() => undefined)
      : undefined;
    return {
      text: sections.join('\n\n'),
      speaker: self?.name,
      instructions:
        'Reply with text inside a ``` code block exactly as given (it is aligned for monospace), then at most one short sentence. Positive Neto: others owe this person.',
    };
  }

  /**
   * Record a payment that clears debt. It counts immediately when the creditor confirms it,
   * a payment image came with the message, or the ledger belongs to a single user; otherwise it
   * waits for the creditor to confirm.
   */
  async settle(
    ledger: Ledger,
    actor: ExpenseActor,
    input: { from: string; to: string; currency: string; amount?: number; note: string },
  ) {
    const currency = input.currency.toUpperCase();
    if (!currencyPattern.test(currency)) throw new Error('Use a 3-letter ISO currency code');
    const from = await this.person(ledger, input.from, actor);
    const to = await this.person(ledger, input.to, actor);
    if (from.id === to.id) throw new Error('A payment needs two different people');
    const [expenses, settlements] = await Promise.all([
      this.repository.expenses(ledger),
      this.repository.settlements(ledger),
    ]);
    let cents: number;
    if (input.amount !== undefined) cents = toCents(input.amount);
    else {
      const suggested = simplify(balances(expenses, settlements)).find(
        (t) => t.fromId === from.id && t.toId === to.id && t.currency === currency,
      );
      cents = suggested?.cents || pairDebt(expenses, settlements, from.id, to.id, currency);
      if (cents <= 0)
        throw new Error(`${from.name} owes ${to.name} nothing in ${currency}; nothing recorded`);
    }
    const proof = this.proof(ledger, actor, from, to);
    const saved = await this.repository.addSettlement(
      ledger,
      {
        fromId: from.id,
        toId: to.id,
        currency,
        cents,
        status: proof ? 'confirmed' : 'pending',
        proof: proof || null,
        note: input.note,
      },
      actor.telegramUserId,
    );
    const names = await this.names(ledger);
    return {
      settlement: this.settlement(saved, names),
      ...(proof
        ? { balance: await this.balance(ledger, actor, currency) }
        : {
            notice: `Pending: ${to.name} must confirm receipt (expense_settlement_confirm) or a payment image must be sent before it counts.`,
          }),
    };
  }
  private proof(ledger: Ledger, actor: ExpenseActor, from: ExpensePerson, to: ExpensePerson) {
    if (ledger.kind === 'user') return 'owner' as const;
    if (actor.link) return 'link' as const;
    if (actor.telegramUserId && to.telegramUserId === actor.telegramUserId)
      return 'confirmation' as const;
    if (actor.image) return 'payment_image' as const;
    // A creditor who is not in the chat cannot confirm; anyone but the debtor may vouch.
    if (!to.telegramUserId && actor.telegramUserId && from.telegramUserId !== actor.telegramUserId)
      return 'confirmation' as const;
    return undefined;
  }

  async confirm(ledger: Ledger, actor: ExpenseActor, id: number) {
    const settlement = (await this.repository.settlements(ledger)).find((s) => s.id === id);
    if (!settlement || settlement.status !== 'pending')
      throw new Error('No pending settlement with that id');
    const people = await this.repository.people(ledger);
    const from = people.find((p) => p.id === settlement.fromId)!;
    const to = people.find((p) => p.id === settlement.toId)!;
    const proof = this.proof(ledger, actor, from, to);
    if (!proof)
      throw new Error(`Only ${to.name} can confirm this payment, or send a payment image`);
    const saved = await this.repository.confirmSettlement(ledger, id, proof, actor.telegramUserId);
    if (!saved) throw new Error('No pending settlement with that id');
    return {
      settlement: this.settlement(saved, await this.names(ledger)),
      balance: await this.balance(ledger, actor, saved.currency),
    };
  }
  async cancelSettlement(ledger: Ledger, actor: ExpenseActor, id: number) {
    const settlement = (await this.repository.settlements(ledger)).find((s) => s.id === id);
    if (!settlement) throw new Error('No settlement with that id');
    if (settlement.status === 'confirmed' && ledger.kind === 'group' && !actor.link) {
      const to = (await this.repository.people(ledger)).find((p) => p.id === settlement.toId);
      if (to?.telegramUserId && to.telegramUserId !== actor.telegramUserId)
        throw new Error('Only the person who received a confirmed payment can undo it');
    }
    return { deleted: await this.repository.deleteSettlement(ledger, id) };
  }
  async settlements(ledger: Ledger, offset: number, limit: number) {
    const names = await this.names(ledger);
    const all = (await this.repository.settlements(ledger)).sort((a, b) => b.id - a.id);
    const page = all.slice(offset, offset + limit);
    return {
      items: page.map((s) => this.settlement(s, names)),
      total: all.length,
      next_offset: offset + page.length < all.length ? offset + page.length : null,
    };
  }

  /** A random editor link token; only its hash is stored. */
  async createLink(ledger: Ledger, actor: ExpenseActor, days: number) {
    const token = randomBytes(32).toString('base64url');
    const expires = new Date(Date.now() + days * 86_400_000);
    await this.repository.createLink(ledger, hashToken(token), expires, actor.telegramUserId);
    return { token, expires: expires.toISOString() };
  }
  async linkLedger(token: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    return this.repository.link(hashToken(token));
  }
  /** Telegram changed the group's chat ID (e.g. upgrade to supergroup): keep one ledger. */
  async migrate(bot: string, from: string, to: string) {
    return this.repository.migrateLedger(bot, from, to);
  }
  async revokeLinks(ledger: Ledger) {
    return { revoked: await this.repository.revokeLinks(ledger) };
  }
  /** Everything the shared editor shows: people, all entries, settlements and the report. */
  async sheet(ledger: Ledger, language?: ReplyLanguage) {
    const [people, expenses, settlements] = await Promise.all([
      this.repository.people(ledger),
      this.repository.expenses(ledger),
      this.repository.settlements(ledger),
    ]);
    const names = new Map(people.map((p) => [p.id, p.name]));
    return {
      kind: ledger.kind,
      people: people.map((p) => ({ id: p.id, name: p.name, linked: !!p.telegramUserId })),
      expenses: expenses
        .sort((a, b) => b.spentOn.localeCompare(a.spentOn) || b.id - a.id)
        .map((e) => ({
          id: e.id,
          description: e.description,
          amount: fromCents(e.totalCents),
          currency: e.currency,
          payerId: e.payerId,
          date: e.spentOn,
          receipt: e.receipt,
          shares: e.shares.map((x) => ({ personId: x.personId, amount: fromCents(x.cents) })),
        })),
      settlements: settlements.sort((a, b) => b.id - a.id).map((x) => this.settlement(x, names)),
      balance: await this.balance(ledger, undefined),
      report: (await this.report(ledger, {}, { detail: false, recent: 0, language })).text,
    };
  }
  async addPerson(ledger: Ledger, name: string) {
    const person = await this.repository.addPerson(ledger, name);
    return { id: person.id, name: person.name };
  }
  async renamePerson(ledger: Ledger, id: number, name: string) {
    const person = await this.repository.updatePerson(ledger, id, { name });
    return { id: person.id, name: person.name };
  }

  async remove(ledger: Ledger, ids: number[]) {
    return { deleted: await this.repository.deleteExpenses(ledger, ids) };
  }
  async people(ledger: Ledger) {
    return (await this.repository.people(ledger)).map((p) => ({
      name: p.name,
      linked: !!p.telegramUserId,
    }));
  }
  async updatePerson(
    ledger: Ledger,
    actor: ExpenseActor,
    ref: string,
    change: { name?: string; member?: string },
  ) {
    const person = await this.person(ledger, ref, actor);
    let telegramUserId: string | undefined;
    if (change.member) {
      const member = await this.member(ledger, fold(change.member.replace(/^@/, '')));
      if (!member) throw new Error(`No single group member matches "${change.member}"`);
      telegramUserId = member.userId;
    }
    const saved = await this.repository.updatePerson(ledger, person.id, {
      name: change.name,
      telegramUserId,
    });
    return { name: saved.name, linked: !!saved.telegramUserId };
  }

  private async names(ledger: Ledger) {
    return new Map((await this.repository.people(ledger)).map((p) => [p.id, p.name]));
  }
  private describe(e: ExpenseRecord, names: Map<number, string>) {
    return {
      id: e.id,
      description: e.description,
      ...money(e.totalCents, e.currency),
      paid_by: names.get(e.payerId),
      date: e.spentOn,
      receipt: e.receipt,
      split: e.shares.map((s) => ({ person: names.get(s.personId), amount: fromCents(s.cents) })),
    };
  }
  private settlement(s: SettlementRecord, names: Map<number, string>) {
    return {
      id: s.id,
      from: names.get(s.fromId),
      to: names.get(s.toId),
      ...money(s.cents, s.currency),
      status: s.status,
      proof: s.proof,
      note: s.note || undefined,
      created: s.created,
    };
  }
}
