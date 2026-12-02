import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Access } from '../src/application/access.js';
import { PostgresAccess } from '../src/adapters/outbound/postgres-access.js';
import { fixture } from './helpers.js';

test('Zero answers groups only when addressed and keeps other messages as context', async () => {
  const f = await fixture();
  try {
    const repository = new PostgresAccess(f.store.db, f.config.apiKey);
    const access = new Access(repository, f.store, async () => 'fixtchat_bot');
    await repository.discover('zero', '-100700', 'Piso', 'group');
    await repository.saveProfile({
      ...(await repository.profile('zero', '-100700'))!,
      enabled: true,
    });
    assert.equal((await repository.profile('zero', '-100700'))?.mentionOnly, true);
    let id = 0;
    const send = (message: object) =>
      access.receive('zero', {
        update_id: ++id,
        message: {
          chat: { id: -100700, type: 'supergroup' },
          from: { id: 5, first_name: 'Sergio' },
          ...message,
        },
      });
    const mention = (text: string, name: string) => ({
      text,
      entities: [{ type: 'mention', offset: text.indexOf('@'), length: name.length + 1 }],
    });

    assert.equal(await send(mention('@edson mañana pagas tú', 'edson')), undefined);
    assert.equal(await send({ text: 'qué tal todo' }), undefined);
    assert.equal(await send({ text: '/cuentas@otrobot' }), undefined);
    const history = await f.store.history('telegram:-100700');
    assert.deepEqual(
      history.map((m) => m.text),
      [
        '[Sergio, sin dirigirse al asistente]: @edson mañana pagas tú',
        '[Sergio, sin dirigirse al asistente]: qué tal todo',
        '[Sergio, sin dirigirse al asistente]: /cuentas@otrobot',
      ],
    );
    assert.equal(await f.store.claim([]), undefined, 'Context must not run the assistant');

    assert.ok(await send(mention('@fixtchat_bot ¿cómo vamos?', 'fixtchat_bot')));
    assert.ok(await send({ text: '/cuentas' }));
    assert.ok(await send({ text: '/cuentas@fixtchat_bot' }));
    assert.ok(
      await send({
        text: 'sí, añádelo',
        reply_to_message: { from: { id: 99, is_bot: true, username: 'fixtchat_bot' } },
      }),
    );

    // The setting can be turned off to answer every message again.
    await repository.saveProfile({
      ...(await repository.profile('zero', '-100700'))!,
      mentionOnly: false,
    });
    assert.equal((await repository.profile('zero', '-100700'))?.mentionOnly, false);
    const ambient = await send({ text: 'hola' });
    assert.equal((ambient as any).payload.ambient, true);
    const direct = await send(mention('@fixtchat_bot hola', 'fixtchat_bot'));
    assert.equal((direct as any).payload.ambient, undefined);
  } finally {
    await f.close();
  }
});
