import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GroupReachAdmin } from '../src/adapters/inbound/group-reach-admin.js';

test('group reach reports whether Telegram delivers every message to the bot', async () => {
  let status = 'member';
  let privacyOff = false;
  const calls: string[] = [];
  const admin = new GroupReachAdmin(
    {
      profile: async (_bot, chatId) => (chatId === '-100' ? ({ kind: 'group' } as any) : undefined),
    },
    async () => ({
      async call(method: string, body: any) {
        calls.push(method);
        if (method === 'getMe')
          return { id: 9, username: 'fixtchat_bot', can_read_all_group_messages: privacyOff };
        if (method === 'getChat') return { id: body.chat_id, type: 'supergroup' };
        if (method === 'getChatMember') return { status };
      },
    }),
  );
  const check = async (path = '/v1/admin/profiles/zero/-100/telegram-reach') => {
    let result: any;
    const handled = await admin.handle({ method: 'GET' } as any, path, (code, value) => {
      result = { code, value };
    });
    return { handled, ...result };
  };
  assert.deepEqual((await check()).value, {
    type: 'supergroup',
    username: 'fixtchat_bot',
    present: true,
    admin: false,
    privacyOff: false,
    receivesAll: false,
  });
  status = 'administrator';
  assert.equal((await check()).value.receivesAll, true);
  status = 'member';
  privacyOff = true;
  assert.equal((await check()).value.receivesAll, true);
  status = 'left';
  assert.equal((await check()).value.receivesAll, false);
  assert.equal((await check('/v1/admin/profiles/zero/-5/telegram-reach')).code, 404);
  assert.equal((await check('/v1/admin/profiles/zero/-100/other')).handled, false);
});
