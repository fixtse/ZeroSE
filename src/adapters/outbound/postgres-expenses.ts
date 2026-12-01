import { and, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { Database } from './database.js';
import {
  expenseLinks,
  expensePeople,
  expenseSettlements,
  expenseShares,
  expenses,
} from './database-schema.js';
import type {
  ExpenseRecord,
  ExpensesRepository,
  Ledger,
  NewExpense,
  SettlementRecord,
} from '../../application/expenses.js';
import type { ExpensePerson } from '../../domain/expenses.js';

const person = (row: typeof expensePeople.$inferSelect): ExpensePerson => ({
  id: row.id,
  name: row.name,
  telegramUserId: row.telegram_user_id,
});
const settlement = (row: typeof expenseSettlements.$inferSelect): SettlementRecord => ({
  id: row.id,
  fromId: row.from_id,
  toId: row.to_id,
  currency: row.currency,
  cents: row.cents,
  status: row.status,
  proof: row.proof,
  note: row.note,
  created: row.created.toISOString(),
});
const unique = (error: unknown) =>
  (error as { code?: string; cause?: { code?: string } })?.code === '23505' ||
  (error as { cause?: { code?: string } })?.cause?.code === '23505';

export class PostgresExpenses implements ExpensesRepository {
  constructor(private db: Database) {}
  private scope<T extends { bot: any; chat_id: any }>(table: T, ledger: Ledger) {
    return and(eq(table.bot, ledger.bot), eq(table.chat_id, ledger.chatId));
  }
  async people(ledger: Ledger) {
    const rows = await this.db
      .select()
      .from(expensePeople)
      .where(this.scope(expensePeople, ledger))
      .orderBy(expensePeople.name, expensePeople.id);
    return rows.map(person);
  }
  async addPerson(ledger: Ledger, name: string, telegramUserId?: string | null) {
    try {
      const [row] = await this.db
        .insert(expensePeople)
        .values({
          bot: ledger.bot,
          chat_id: ledger.chatId,
          name: name.trim().slice(0, 100),
          telegram_user_id: telegramUserId || null,
        })
        .returning();
      return person(row);
    } catch (error) {
      if (unique(error)) throw new Error(`"${name}" already exists in this ledger`);
      throw error;
    }
  }
  async updatePerson(
    ledger: Ledger,
    id: number,
    change: { name?: string; telegramUserId?: string | null },
  ) {
    try {
      const [row] = await this.db
        .update(expensePeople)
        .set({
          ...(change.name ? { name: change.name.trim().slice(0, 100) } : {}),
          ...(change.telegramUserId !== undefined
            ? { telegram_user_id: change.telegramUserId }
            : {}),
        })
        .where(and(this.scope(expensePeople, ledger), eq(expensePeople.id, id)))
        .returning();
      if (!row) throw new Error('Unknown person');
      return person(row);
    } catch (error) {
      if (unique(error))
        throw new Error('That name or Telegram member is already used by another person');
      throw error;
    }
  }
  async addExpense(ledger: Ledger, value: NewExpense, createdBy?: string) {
    return this.db.transaction(async (tx) => {
      const ids = [value.payerId, ...value.shares.map((s) => s.personId)];
      const owned = await tx
        .select({ id: expensePeople.id })
        .from(expensePeople)
        .where(and(this.scope(expensePeople, ledger), inArray(expensePeople.id, ids)));
      if (owned.length !== new Set(ids).size) throw new Error('Unknown person in this ledger');
      const [row] = await tx
        .insert(expenses)
        .values({
          bot: ledger.bot,
          chat_id: ledger.chatId,
          description: value.description,
          currency: value.currency,
          total_cents: value.totalCents,
          payer_id: value.payerId,
          spent_on: value.spentOn,
          receipt: value.receipt,
          created_by: createdBy || null,
        })
        .returning();
      await tx
        .insert(expenseShares)
        .values(
          value.shares.map((s) => ({ expense_id: row.id, person_id: s.personId, cents: s.cents })),
        );
      return {
        ...value,
        id: row.id,
        created: row.created.toISOString(),
      } satisfies ExpenseRecord;
    });
  }
  async expenses(ledger: Ledger) {
    const rows = await this.db
      .select()
      .from(expenses)
      .where(and(this.scope(expenses, ledger), isNull(expenses.deleted_at)));
    if (!rows.length) return [];
    const shares = await this.db
      .select()
      .from(expenseShares)
      .where(
        inArray(
          expenseShares.expense_id,
          rows.map((r) => r.id),
        ),
      );
    return rows.map(
      (row): ExpenseRecord => ({
        id: row.id,
        description: row.description,
        currency: row.currency,
        totalCents: row.total_cents,
        payerId: row.payer_id,
        spentOn: row.spent_on,
        receipt: row.receipt,
        created: row.created.toISOString(),
        shares: shares
          .filter((s) => s.expense_id === row.id)
          .map((s) => ({ personId: s.person_id, cents: s.cents })),
      }),
    );
  }
  async updateExpense(ledger: Ledger, id: number, value: NewExpense) {
    return this.db.transaction(async (tx) => {
      const ids = [value.payerId, ...value.shares.map((s) => s.personId)];
      const owned = await tx
        .select({ id: expensePeople.id })
        .from(expensePeople)
        .where(and(this.scope(expensePeople, ledger), inArray(expensePeople.id, ids)));
      if (owned.length !== new Set(ids).size) throw new Error('Unknown person in this ledger');
      const [row] = await tx
        .update(expenses)
        .set({
          description: value.description,
          currency: value.currency,
          total_cents: value.totalCents,
          payer_id: value.payerId,
          spent_on: value.spentOn,
          receipt: value.receipt,
        })
        .where(and(this.scope(expenses, ledger), eq(expenses.id, id), isNull(expenses.deleted_at)))
        .returning();
      if (!row) return undefined;
      await tx.delete(expenseShares).where(eq(expenseShares.expense_id, id));
      await tx
        .insert(expenseShares)
        .values(
          value.shares.map((s) => ({ expense_id: id, person_id: s.personId, cents: s.cents })),
        );
      return { ...value, id, created: row.created.toISOString() } satisfies ExpenseRecord;
    });
  }
  async createLink(ledger: Ledger, tokenHash: string, expiresAt: Date, createdBy?: string) {
    await this.db.delete(expenseLinks).where(lte(expenseLinks.expires_at, sql`now()`));
    await this.db.insert(expenseLinks).values({
      token_hash: tokenHash,
      bot: ledger.bot,
      chat_id: ledger.chatId,
      expires_at: expiresAt,
      created_by: createdBy || null,
    });
  }
  async link(tokenHash: string) {
    const [row] = await this.db
      .select({ bot: expenseLinks.bot, chatId: expenseLinks.chat_id })
      .from(expenseLinks)
      .where(and(eq(expenseLinks.token_hash, tokenHash), gt(expenseLinks.expires_at, sql`now()`)));
    return row;
  }
  async migrateLedger(bot: string, from: string, to: string) {
    return this.db.transaction(async (tx) => {
      const old = await tx
        .select()
        .from(expensePeople)
        .where(and(eq(expensePeople.bot, bot), eq(expensePeople.chat_id, from)));
      const current = await tx
        .select()
        .from(expensePeople)
        .where(and(eq(expensePeople.bot, bot), eq(expensePeople.chat_id, to)));
      for (const person of old) {
        // The same Telegram user wins over a matching name; otherwise the person moves as-is.
        const match =
          current.find(
            (p) => person.telegram_user_id && p.telegram_user_id === person.telegram_user_id,
          ) ||
          current.find(
            (p) =>
              p.name.toLowerCase() === person.name.toLowerCase() &&
              (!p.telegram_user_id ||
                !person.telegram_user_id ||
                p.telegram_user_id === person.telegram_user_id),
          );
        if (!match) {
          await tx
            .update(expensePeople)
            .set({ chat_id: to })
            .where(eq(expensePeople.id, person.id));
          continue;
        }
        if (!match.telegram_user_id && person.telegram_user_id)
          await tx
            .update(expensePeople)
            .set({ telegram_user_id: person.telegram_user_id })
            .where(eq(expensePeople.id, match.id));
        await tx
          .update(expenses)
          .set({ payer_id: match.id })
          .where(eq(expenses.payer_id, person.id));
        await tx
          .update(expenseShares)
          .set({ person_id: match.id })
          .where(eq(expenseShares.person_id, person.id));
        await tx
          .update(expenseSettlements)
          .set({ from_id: match.id })
          .where(eq(expenseSettlements.from_id, person.id));
        await tx
          .update(expenseSettlements)
          .set({ to_id: match.id })
          .where(eq(expenseSettlements.to_id, person.id));
        await tx.delete(expensePeople).where(eq(expensePeople.id, person.id));
      }
      const moved = await tx
        .update(expenses)
        .set({ chat_id: to })
        .where(and(eq(expenses.bot, bot), eq(expenses.chat_id, from)))
        .returning({ id: expenses.id });
      await tx
        .update(expenseSettlements)
        .set({ chat_id: to })
        .where(and(eq(expenseSettlements.bot, bot), eq(expenseSettlements.chat_id, from)));
      // Old links pointed at a chat that no longer exists.
      await tx
        .delete(expenseLinks)
        .where(and(eq(expenseLinks.bot, bot), eq(expenseLinks.chat_id, from)));
      return { expenses: moved.length };
    });
  }
  async revokeLinks(ledger: Ledger) {
    const rows = await this.db
      .delete(expenseLinks)
      .where(this.scope(expenseLinks, ledger))
      .returning({ hash: expenseLinks.token_hash });
    return rows.length;
  }
  async deleteExpenses(ledger: Ledger, ids: number[]) {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .update(expenses)
        .set({ deleted_at: sql`now()` })
        .where(
          and(
            this.scope(expenses, ledger),
            inArray(expenses.id, [...new Set(ids)]),
            isNull(expenses.deleted_at),
          ),
        )
        .returning({ id: expenses.id });
      if (rows.length !== new Set(ids).size)
        throw new Error('Every expense must exist in this ledger; nothing was deleted');
      return rows.length;
    });
  }
  async settlements(ledger: Ledger) {
    const rows = await this.db
      .select()
      .from(expenseSettlements)
      .where(and(this.scope(expenseSettlements, ledger), isNull(expenseSettlements.deleted_at)));
    return rows.map(settlement);
  }
  async addSettlement(
    ledger: Ledger,
    value: Omit<SettlementRecord, 'id' | 'created'>,
    createdBy?: string,
  ) {
    const [row] = await this.db
      .insert(expenseSettlements)
      .values({
        bot: ledger.bot,
        chat_id: ledger.chatId,
        from_id: value.fromId,
        to_id: value.toId,
        currency: value.currency,
        cents: value.cents,
        status: value.status,
        proof: value.proof,
        note: value.note,
        created_by: createdBy || null,
        confirmed_by: value.status === 'confirmed' ? createdBy || null : null,
      })
      .returning();
    return settlement(row);
  }
  async confirmSettlement(
    ledger: Ledger,
    id: number,
    proof: 'confirmation' | 'payment_image' | 'owner' | 'link',
    by?: string,
  ) {
    const [row] = await this.db
      .update(expenseSettlements)
      .set({ status: 'confirmed', proof, confirmed_by: by || null })
      .where(
        and(
          this.scope(expenseSettlements, ledger),
          eq(expenseSettlements.id, id),
          eq(expenseSettlements.status, 'pending'),
          isNull(expenseSettlements.deleted_at),
        ),
      )
      .returning();
    return row ? settlement(row) : undefined;
  }
  async deleteSettlement(ledger: Ledger, id: number) {
    const rows = await this.db
      .update(expenseSettlements)
      .set({ deleted_at: sql`now()` })
      .where(
        and(
          this.scope(expenseSettlements, ledger),
          eq(expenseSettlements.id, id),
          isNull(expenseSettlements.deleted_at),
        ),
      )
      .returning({ id: expenseSettlements.id });
    return rows.length > 0;
  }
}
