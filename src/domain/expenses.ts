/** Shared expenses are kept per chat ledger. Amounts are integer cents in the expense currency. */
export const currencyPattern = /^[A-Z]{3}$/;

export interface ExpensePerson {
  id: number;
  name: string;
  /** Telegram user that speaks for this person in the chat, when known. */
  telegramUserId: string | null;
}
export interface ExpenseShare {
  personId: number;
  cents: number;
}
export interface Expense {
  id: number;
  description: string;
  currency: string;
  totalCents: number;
  payerId: number;
  spentOn: string;
  shares: ExpenseShare[];
  receipt: boolean;
}
export interface Settlement {
  id: number;
  fromId: number;
  toId: number;
  currency: string;
  cents: number;
  status: 'pending' | 'confirmed';
}
export interface Transfer {
  fromId: number;
  toId: number;
  currency: string;
  cents: number;
}

export function toCents(amount: number) {
  const cents = Math.round(amount * 100);
  if (!Number.isSafeInteger(cents) || cents <= 0) throw new Error('Amounts must be positive');
  return cents;
}
export const fromCents = (cents: number) => Math.round(cents) / 100;

/**
 * Split a total among participants. Without weights the split is even; with weights each share
 * is proportional. Leftover cents go to the first participants so shares always add up exactly.
 */
export function splitCents(total: number, people: number[], weights?: number[]): ExpenseShare[] {
  if (!people.length) throw new Error('An expense needs at least one participant');
  if (new Set(people).size !== people.length) throw new Error('Participants must be distinct');
  const w = weights || people.map(() => 1);
  if (w.length !== people.length || w.some((value) => !(value > 0) || !Number.isFinite(value)))
    throw new Error('Each participant needs a positive weight');
  const sum = w.reduce((a, b) => a + b, 0);
  const raw = w.map((value) => (total * value) / sum);
  const shares = raw.map(Math.floor);
  let left = total - shares.reduce((a, b) => a + b, 0);
  const order = raw
    .map((value, index) => ({ index, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (let i = 0; left > 0; i++, left--) shares[order[i % order.length].index]++;
  return people.map((personId, index) => ({ personId, cents: shares[index] }));
}

/** Net balance per currency and person: positive means others owe them money. */
export function balances(expenses: Expense[], settlements: Settlement[]) {
  const result = new Map<string, Map<number, number>>();
  const add = (currency: string, person: number, cents: number) => {
    const ledger = result.get(currency) || new Map<number, number>();
    ledger.set(person, (ledger.get(person) || 0) + cents);
    result.set(currency, ledger);
  };
  for (const expense of expenses) {
    add(expense.currency, expense.payerId, expense.totalCents);
    for (const share of expense.shares) add(expense.currency, share.personId, -share.cents);
  }
  for (const settlement of settlements) {
    if (settlement.status !== 'confirmed') continue;
    add(settlement.currency, settlement.fromId, settlement.cents);
    add(settlement.currency, settlement.toId, -settlement.cents);
  }
  return result;
}

/** Fewest practical transfers that settle each currency independently (greedy matching). */
export function simplify(ledgers: Map<string, Map<number, number>>): Transfer[] {
  const transfers: Transfer[] = [];
  for (const [currency, ledger] of [...ledgers].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = (sign: 1 | -1) =>
      [...ledger]
        .filter(([, cents]) => cents * sign > 0)
        .map(([id, cents]) => ({ id, cents: Math.abs(cents) }))
        .sort((a, b) => b.cents - a.cents || a.id - b.id);
    const creditors = sorted(1);
    const debtors = sorted(-1);
    let c = 0,
      d = 0;
    while (c < creditors.length && d < debtors.length) {
      const cents = Math.min(creditors[c].cents, debtors[d].cents);
      transfers.push({ fromId: debtors[d].id, toId: creditors[c].id, currency, cents });
      creditors[c].cents -= cents;
      debtors[d].cents -= cents;
      if (!creditors[c].cents) c++;
      if (!debtors[d].cents) d++;
    }
  }
  return transfers;
}

/** What `from` owes `to` in one currency, counting only debts between the two of them. */
export function pairDebt(
  expenses: Expense[],
  settlements: Settlement[],
  from: number,
  to: number,
  currency: string,
) {
  let cents = 0;
  for (const expense of expenses) {
    if (expense.currency !== currency) continue;
    const share = (id: number) => expense.shares.find((s) => s.personId === id)?.cents || 0;
    if (expense.payerId === to) cents += share(from);
    if (expense.payerId === from) cents -= share(to);
  }
  for (const s of settlements) {
    if (s.status !== 'confirmed' || s.currency !== currency) continue;
    if (s.fromId === from && s.toId === to) cents -= s.cents;
    if (s.fromId === to && s.toId === from) cents += s.cents;
  }
  return cents;
}

/** Monospace table for chat replies; narrow enough for a phone. Numbers align right. */
export function textTable(headers: string[], rows: string[][], numeric: boolean[] = []) {
  const clip = (value: string, max: number) =>
    value.length > max ? value.slice(0, max - 1) + '…' : value;
  const max = headers.map((_, i) => (numeric[i] ? 12 : i === 0 ? 14 : 12));
  const cells = [headers, ...rows].map((row) => row.map((cell, i) => clip(cell, max[i])));
  const width = headers.map((_, i) => Math.max(...cells.map((row) => row[i]?.length || 0)));
  const line = (row: string[]) =>
    row
      .map((cell, i) => (numeric[i] ? cell.padStart(width[i]) : cell.padEnd(width[i])))
      .join('  ')
      .trimEnd();
  return [
    line(cells[0]),
    width.map((w) => '─'.repeat(w)).join('  '),
    ...cells.slice(1).map(line),
  ].join('\n');
}
export const amountText = (cents: number) =>
  (cents < 0 ? '-' : '') + (Math.abs(cents) / 100).toFixed(2);

export interface SharePart {
  personId: number;
  /** Exact cents for this person (an amount, or the sum of their item prices). */
  fixedCents?: number;
  weight?: number;
}
/**
 * Turn a receipt total and its parts into exact shares. Fixed parts are kept as given. The rest of
 * the total goes evenly (or by weight) to parts without a fixed amount; with `proportional`, every
 * part is fixed and the leftover (tip, tax, service, delivery) is spread in proportion to them.
 */
export function allocate(
  totalCents: number,
  parts: SharePart[],
  remainder: 'even' | 'proportional' = 'even',
): ExpenseShare[] {
  if (!parts.length) throw new Error('An expense needs at least one participant');
  if (parts.some((p) => p.fixedCents !== undefined && !(p.fixedCents >= 0)))
    throw new Error('Fixed amounts must not be negative');
  const fixed = parts.reduce((sum, p) => sum + (p.fixedCents ?? 0), 0);
  if (fixed > totalCents)
    throw new Error(
      `Item amounts add up to ${fromCents(fixed)}, more than the total ${fromCents(totalCents)}`,
    );
  const left = totalCents - fixed;
  const open = parts.filter((p) => p.fixedCents === undefined);
  if (remainder === 'proportional') {
    if (open.length) throw new Error('Proportional extras need items or an amount for everyone');
    if (!fixed) throw new Error('Proportional extras need item amounts');
    const extra = splitCents(
      left,
      parts.map((p) => p.personId),
      parts.map((p) => p.fixedCents! || Number.MIN_VALUE),
    );
    return parts.map((p, i) => ({ personId: p.personId, cents: p.fixedCents! + extra[i].cents }));
  }
  if (!open.length && left)
    throw new Error(
      `Item amounts add up to ${fromCents(fixed)}, not the total ${fromCents(totalCents)}; ` +
        'use remainder proportional to spread tip/tax, or include everyone who shares the rest',
    );
  const rest = open.length
    ? splitCents(
        left,
        open.map((p) => p.personId),
        open.map((p) => p.weight ?? 1),
      )
    : [];
  return parts.map(
    (p) =>
      rest.find((r) => r.personId === p.personId) ?? {
        personId: p.personId,
        cents: p.fixedCents!,
      },
  );
}
