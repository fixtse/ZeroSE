import type { IncomingMessage } from 'node:http';
import { assistantIdPattern } from '../../domain/access.js';
import type { AccessRepository } from '../../application/access.js';

interface TelegramApi {
  call(method: string, body: unknown, signal?: AbortSignal): Promise<any>;
}

/**
 * Whether the chat's bot actually receives every group message. Telegram only delivers
 * ordinary messages to a bot with privacy mode off (@BotFather /setprivacy) or that is a group
 * administrator; otherwise it sees only mentions, replies to it and commands.
 */
export class GroupReachAdmin {
  constructor(
    private profiles: Pick<AccessRepository, 'profile'>,
    private telegram: (bot: string) => Promise<TelegramApi>,
  ) {}
  async handle(req: IncomingMessage, path: string, send: (status: number, value: unknown) => void) {
    const match = new RegExp(
      '^/v1/admin/profiles/(' + assistantIdPattern + ')/(-\\d{1,16})/telegram-reach$',
    ).exec(path);
    if (!match || req.method !== 'GET') return false;
    const [, bot, chatId] = match;
    const profile = await this.profiles.profile(bot, chatId);
    if (!profile || profile.kind !== 'group') {
      send(404, { error: 'Grupo no encontrado.' });
      return true;
    }
    const signal = AbortSignal.timeout(10_000);
    try {
      const api = await this.telegram(bot);
      const me = await api.call('getMe', {}, signal);
      const chat = await api.call('getChat', { chat_id: chatId }, signal);
      const member = await api.call('getChatMember', { chat_id: chatId, user_id: me.id }, signal);
      const admin = ['administrator', 'creator'].includes(member?.status);
      const present = admin || ['member', 'restricted'].includes(member?.status);
      const privacyOff = me.can_read_all_group_messages === true;
      send(200, {
        type: chat?.type,
        username: me.username,
        present,
        admin,
        privacyOff,
        receivesAll: present && (privacyOff || admin),
      });
    } catch (error) {
      send(200, {
        error:
          error instanceof Error && /migrated|upgraded/i.test(error.message)
            ? 'Telegram convirtió este grupo en supergrupo; usa el perfil del nuevo grupo.'
            : 'No se pudo consultar el grupo en Telegram.',
      });
    }
    return true;
  }
}
