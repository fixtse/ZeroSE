import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';
import { PostgresAccess } from '../src/adapters/outbound/postgres-access.js';
import { PostgresExpenses } from '../src/adapters/outbound/postgres-expenses.js';
import { PostgresGroupMembers } from '../src/adapters/outbound/postgres-group-members.js';
import { Expenses, type Ledger } from '../src/application/expenses.js';
import { Access } from '../src/application/access.js';
import { GroupMembers } from '../src/application/group-members.js';
import { allocate, balances, simplify, splitCents } from '../src/domain/expenses.js';
import { toolCapability } from '../src/domain/access.js';
import { Tools } from '../src/application/tool-registry.js';
import { registerExpenseTools } from '../src/adapters/inbound/expense-tools.js';

test('splits keep every cent and simplify settles each currency separately', () => {
  assert.deepEqual(
    splitCents(1000, [1, 2, 3]).map((s) => s.cents),
    [334, 333, 333],
  );
  assert.deepEqual(
    splitCents(1000, [1, 2], [3, 1]).map((s) => s.cents),
    [750, 250],
  );
  const ledgers = balances(
    [
      {
        id: 1,
        description: 'Uber',
        currency: 'EUR',
        totalCents: 1695,
        payerId: 1,
        spentOn: '2026-11-01',
        receipt: false,
        shares: splitCents(1695, [1, 2]),
      },
      {
        id: 2,
        description: 'Gel',
        currency: 'EUR',
        totalCents: 498,
        payerId: 2,
        spentOn: '2026-11-02',
        receipt: false,
        shares: splitCents(498, [1, 2]),
      },
      {
        id: 3,
        description: 'Menú',
        currency: 'PEN',
        totalCents: 3000,
        payerId: 2,
        spentOn: '2026-11-03',
        receipt: false,
        shares: [{ personId: 1, cents: 3000 }],
      },
    ],
    [],
  );
  assert.deepEqual(simplify(ledgers), [
    { fromId: 2, toId: 1, currency: 'EUR', cents: 598 },
    { fromId: 1, toId: 2, currency: 'PEN', cents: 3000 },
  ]);
  assert.equal(toolCapability('expense_add'), 'expenses');
});

test('group ledger: shared entries, settlements need creditor confirmation or a payment image', async () => {
  const f = await fixture();
  try {
    const profiles = new PostgresAccess(f.store.db, f.config.apiKey);
    await profiles.discover('zero', '-20', 'Piso', 'group');
    const members = new PostgresGroupMembers(f.store.db);
    for (const [userId, name, username] of [
      ['1', 'Sergio', 'sergio'],
      ['2', 'Edson', 'edson'],
    ])
      await members.observe('zero', '-20', { userId, name, username, present: true });
    const expenses = new Expenses(new PostgresExpenses(f.store.db), members);
    const ledger: Ledger = { bot: 'zero', chatId: '-20', kind: 'group' };
    const edson = { telegramUserId: '2' };
    const sergio = { telegramUserId: '1' };

    await expenses.add(ledger, edson, {
      description: 'Uber',
      amount: 16.95,
      currency: 'eur',
      paidBy: 'me',
      split: [{ person: 'me' }, { person: '@sergio' }],
      spentOn: '2026-11-01',
      receipt: false,
    });
    const added = await expenses.add(ledger, sergio, {
      description: 'Cena',
      amount: 30,
      currency: 'EUR',
      paidBy: 'me',
      split: [{ person: 'Edson', amount: 20 }, { person: 'me' }, { person: 'Ken' }],
      spentOn: '2026-11-02',
      receipt: true,
    });
    assert.deepEqual(
      added.expense.split.map((s) => [s.person, s.amount]),
      [
        ['Edson', 20],
        ['Sergio', 5],
        ['Ken', 5],
      ],
    );
    assert.deepEqual(
      (await expenses.people(ledger)).map((p) => [p.name, p.linked]),
      [
        ['Edson', true],
        ['Ken', false],
        ['Sergio', true],
      ],
    );
    let balance = await expenses.balance(ledger, edson);
    // Edson paid 8.47 for Sergio; Sergio paid 20 for Edson and 5 for Ken.
    assert.deepEqual(balance.you?.owe, [{ to: 'Sergio', amount: 11.53, currency: 'EUR' }]);

    const summary = await expenses.report(ledger, sergio, { detail: false, recent: 5 });
    assert.match(summary.text, /Saldo EUR\nPersona +Pagó +Consumo +Neto/);
    assert.match(
      summary.text,
      /Para quedar a mano\nEdson → Sergio: 11\.53 EUR\nKen → Sergio: 5\.00 EUR/,
    );
    assert.match(summary.text, /Cena +30\.00 EUR +Sergio/);
    const detail = await expenses.report(ledger, sergio, {
      detail: true,
      recent: 1,
      language: 'en',
    });
    assert.match(detail.text, /Latest entries\n#\d+ 11-02 Cena — 30\.00 EUR\n  paid by Sergio 🧾/);
    assert.match(detail.text, /  · Edson 20\.00/);
    assert.equal(summary.speaker, 'Sergio');

    // The debtor alone cannot clear the debt without proof.
    const pending = await expenses.settle(ledger, edson, {
      from: 'me',
      to: 'Sergio',
      currency: 'EUR',
      note: '',
    });
    assert.equal(pending.settlement.status, 'pending');
    assert.equal(pending.settlement.amount, 11.53);
    await assert.rejects(expenses.confirm(ledger, edson, pending.settlement.id), /Only Sergio/);
    await expenses.confirm(ledger, sergio, pending.settlement.id);
    balance = await expenses.balance(ledger, edson);
    assert.deepEqual(balance.you?.owe, []);

    // A payment image settles immediately; Ken is not linked so anyone else may vouch.
    const image = await expenses.settle(
      ledger,
      { telegramUserId: '2', image: true },
      { from: 'Ken', to: 'Sergio', currency: 'EUR', note: 'Bizum' },
    );
    assert.equal(image.settlement.status, 'confirmed');
    assert.equal(image.settlement.proof, 'payment_image');
    assert.deepEqual((await expenses.balance(ledger, sergio)).settle_up, []);
    assert.match(
      (await expenses.report(ledger, sergio, { detail: false, recent: 0 })).text,
      /^Todo saldado/,
    );

    // Other chats never see this ledger.
    assert.equal(
      (
        await expenses.list(
          { bot: 'zero', chatId: '-21', kind: 'group' },
          { offset: 0, limit: 10 },
          sergio,
        )
      ).total,
      0,
    );
    // Every chat report carries a working editor link; there is no separate link request.
    const tools = new Tools({ audit: async () => {} } as any);
    registerExpenseTools(
      tools,
      expenses,
      ledger,
      'Europe/Madrid',
      'es',
      () => 'https://zero.test/',
    );
    assert.equal(
      tools.definitions().some((d) => d.name === 'expense_link'),
      false,
    );
    const reported = (await tools.call(
      'expense_report',
      {},
      {
        session: 'telegram:-20',
        jobId: 'j',
        signal: AbortSignal.timeout(5000),
        telegramUserId: '1',
      },
    )) as { editor_url: string };
    const token = /^https:\/\/zero\.test\/cuentas\/#([A-Za-z0-9_-]{43})$/.exec(
      reported.editor_url,
    )?.[1];
    assert.ok(token);
    assert.deepEqual(await expenses.linkLedger(token), { bot: 'zero', chatId: '-20' });
    await expenses.revokeLinks(ledger);

    // Shared editor links: only the hash is stored, edits keep the ledger consistent.
    const link = await expenses.createLink(ledger, sergio, 1);
    assert.deepEqual(await expenses.linkLedger(link.token), { bot: 'zero', chatId: '-20' });
    assert.equal(await expenses.linkLedger(link.token.slice(0, -1) + 'A'), undefined);
    const edited = await expenses.edit(ledger, { link: true }, added.expense.id, {
      description: 'Cena editada',
      amount: 33,
      currency: 'EUR',
      paidBy: 'Sergio',
      split: [{ person: 'Sergio' }, { person: 'Edson' }, { person: 'Ken' }],
      spentOn: '2026-11-02',
      receipt: false,
    });
    assert.deepEqual(
      edited.expense.split.map((s) => s.amount),
      [11, 11, 11],
    );
    const sheet = await expenses.sheet(ledger);
    assert.equal(sheet.expenses[0].description, 'Cena editada');
    assert.equal(sheet.people.length, 3);
    assert.deepEqual(await expenses.revokeLinks(ledger), { revoked: 1 });
    assert.equal(await expenses.linkLedger(link.token), undefined);

    await expenses.remove(ledger, [added.expense.id]);
    assert.equal((await expenses.list(ledger, { offset: 0, limit: 10 }, sergio)).total, 1);
  } finally {
    await f.close();
  }
});

test('itemised receipts: code sums items and spreads tip in proportion', () => {
  // Ana had 8.50 + 2.80, Luis 7.90; 21.60 total includes a 2.40 tip.
  const shares = allocate(
    2160,
    [
      { personId: 1, fixedCents: 850 + 280 },
      { personId: 2, fixedCents: 790 },
    ],
    'proportional',
  );
  assert.deepEqual(shares, [
    { personId: 1, cents: 1271 },
    { personId: 2, cents: 889 },
  ]);
  assert.equal(
    shares.reduce((a, s) => a + s.cents, 0),
    2160,
  );
  // Items for one person, the rest shared evenly by the others.
  assert.deepEqual(
    allocate(3000, [{ personId: 1, fixedCents: 1200 }, { personId: 2 }, { personId: 3 }]),
    [
      { personId: 1, cents: 1200 },
      { personId: 2, cents: 900 },
      { personId: 3, cents: 900 },
    ],
  );
  assert.throws(
    () =>
      allocate(2160, [
        { personId: 1, fixedCents: 1130 },
        { personId: 2, fixedCents: 790 },
      ]),
    /remainder proportional/,
  );
});

test('a supergroup upgrade moves the ledger to the new chat ID and retires the old profile', async () => {
  const f = await fixture();
  try {
    const profiles = new PostgresAccess(f.store.db, f.config.apiKey);
    const members = new PostgresGroupMembers(f.store.db);
    const expenses = new Expenses(new PostgresExpenses(f.store.db), members);
    const access = new Access(
      profiles,
      f.store,
      async () => '',
      new GroupMembers(members),
      async (bot, from, to) => {
        await expenses.migrate(bot, from, to);
        await profiles.removeProfile(bot, from);
      },
    );
    await profiles.discover('zero', '-30', 'Piso', 'group');
    await profiles.saveProfile({
      ...(await profiles.profile('zero', '-30'))!,
      enabled: true,
      capabilities: ['expenses'],
    });
    await members.observe('zero', '-30', {
      userId: '1',
      name: 'Ana',
      username: 'ana',
      present: true,
    });
    const old: Ledger = { bot: 'zero', chatId: '-30', kind: 'group' };
    await expenses.add(
      old,
      { telegramUserId: '1' },
      {
        description: 'Luz',
        amount: 40,
        currency: 'EUR',
        paidBy: 'me',
        split: [{ person: 'me' }, { person: 'Luis' }],
        spentOn: '2026-11-30',
        receipt: false,
      },
    );
    const link = await expenses.createLink(old, {}, 1);
    // Telegram announces the upgrade in the old chat (and again in the new one).
    const upgrade = (id: number, extra: object) => ({
      update_id: id,
      message: {
        chat: { id: id === 1 ? -30 : -100300, type: id === 1 ? 'group' : 'supergroup' },
        ...extra,
      },
    });
    await access.receive('zero', upgrade(1, { migrate_to_chat_id: -100300 }));
    await access.receive('zero', upgrade(2, { migrate_from_chat_id: -30 }));
    assert.equal(await profiles.profile('zero', '-30'), undefined);
    assert.deepEqual((await profiles.profile('zero', '-100300'))?.capabilities, ['expenses']);
    const ledger: Ledger = { bot: 'zero', chatId: '-100300', kind: 'group' };
    const sheet = await expenses.sheet(ledger);
    assert.deepEqual(
      sheet.expenses.map((e) => e.description),
      ['Luz'],
    );
    assert.deepEqual(
      sheet.people.map((p) => [p.name, p.linked]),
      [
        ['Ana', true],
        ['Luis', false],
      ],
    );
    assert.equal(await expenses.linkLedger(link.token), undefined);
    // "me" still resolves to Ana in the new chat, so no duplicate person is created.
    await members.observe('zero', '-100300', {
      userId: '1',
      name: 'Ana',
      username: 'ana',
      present: true,
    });
    const balance = await expenses.balance(ledger, { telegramUserId: '1' });
    assert.deepEqual(balance.you?.owed, [{ from: 'Luis', amount: 20, currency: 'EUR' }]);

    // Merging into a chat that already has entries keeps one person per member.
    await profiles.discover('zero', '-40', 'Viaje', 'group');
    await profiles.discover('zero', '-100400', 'Viaje', 'group');
    const a: Ledger = { bot: 'zero', chatId: '-40', kind: 'group' };
    const b: Ledger = { bot: 'zero', chatId: '-100400', kind: 'group' };
    for (const target of [a, b])
      await expenses.add(
        target,
        {},
        {
          description: target.chatId,
          amount: 10,
          currency: 'EUR',
          paidBy: 'Ana',
          split: [{ person: 'Ana' }, { person: 'Luis' }],
          spentOn: '2026-11-30',
          receipt: false,
        },
      );
    assert.deepEqual(await expenses.migrate('zero', '-40', '-100400'), { expenses: 1 });
    assert.deepEqual(
      (await expenses.people(b)).map((p) => p.name),
      ['Ana', 'Luis'],
    );
    assert.equal((await expenses.list(b, { offset: 0, limit: 10 }, {})).total, 2);
  } finally {
    await f.close();
  }
});

test('first names and later-joining members resolve to existing people, never duplicates', async () => {
  const f = await fixture();
  try {
    const profiles = new PostgresAccess(f.store.db, f.config.apiKey);
    await profiles.discover('zero', '-50', 'Casa', 'group');
    const members = new PostgresGroupMembers(f.store.db);
    await members.observe('zero', '-50', {
      userId: '7',
      name: 'Sergio Romero',
      username: 'fixt_de',
      present: true,
    });
    const expenses = new Expenses(new PostgresExpenses(f.store.db), members);
    const ledger: Ledger = { bot: 'zero', chatId: '-50', kind: 'group' };
    const sergio = { telegramUserId: '7' };
    // "Pagado por Sergio, dividido entre los dos": Sergio is the speaker, Edson is not in the chat yet.
    const added = await expenses.add(ledger, sergio, {
      description: 'Twist and Shout',
      amount: 18,
      currency: 'EUR',
      paidBy: 'Sergio',
      split: [{ person: 'Sergio' }, { person: 'Edson' }],
      spentOn: '2026-12-01',
      receipt: true,
    });
    assert.equal(added.expense.paid_by, 'Sergio Romero');
    assert.deepEqual(
      (await expenses.people(ledger)).map((p) => [p.name, p.linked]),
      [
        ['Edson', false],
        ['Sergio Romero', true],
      ],
    );
    // Edson joins with his full Telegram name; both "Edson" and his own "yo" find the same person.
    await members.observe('zero', '-50', {
      userId: '8',
      name: 'Edson Pérez',
      username: 'edsonp',
      present: true,
    });
    await expenses.add(
      ledger,
      { telegramUserId: '8' },
      {
        description: 'Pan',
        amount: 2,
        currency: 'EUR',
        paidBy: 'yo',
        split: [{ person: 'yo' }, { person: 'sergio' }],
        spentOn: '2026-12-02',
        receipt: false,
      },
    );
    await expenses.add(ledger, sergio, {
      description: 'Agua',
      amount: 1,
      currency: 'EUR',
      paidBy: '@edsonp',
      split: [{ person: 'Edson' }],
      spentOn: '2026-12-02',
      receipt: false,
    });
    assert.deepEqual(
      (await expenses.people(ledger)).map((p) => [p.name, p.linked]),
      [
        ['Edson', true],
        ['Sergio Romero', true],
      ],
    );
  } finally {
    await f.close();
  }
});
