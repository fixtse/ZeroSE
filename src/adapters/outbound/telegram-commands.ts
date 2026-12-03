import type { ChatCommandsControl } from '../../application/access.js';
import {
  telegramTranscriptionCommand,
  type AccessProfile,
  type BotId,
} from '../../domain/access.js';

interface TelegramApi {
  call(method: string, body: unknown, signal?: AbortSignal): Promise<any>;
}

/** Publish only implemented slash commands, scoped to the approved chat. */
export class TelegramCommands implements ChatCommandsControl {
  constructor(
    private telegram: (bot: BotId) => Promise<TelegramApi>,
    /** Whether the chat has a task list to clear; defaults to having the tasks permission. */
    private hasTaskList: (profile: AccessProfile) => boolean = (profile) =>
      profile.capabilities.includes('tasks'),
  ) {}

  async configure(profile: AccessProfile) {
    const commands = profile.enabled
      ? [
          { command: 'nuevo', description: 'Iniciar una conversación nueva sin borrar recuerdos' },
          ...(profile.capabilities.includes('transcription')
            ? [
                {
                  command: telegramTranscriptionCommand,
                  description: 'Transcribir un audio a texto',
                },
              ]
            : []),
          ...(profile.alternateModels?.length
            ? [{ command: 'model', description: 'Elegir el modelo de este perfil' }]
            : []),
          ...(profile.capabilities.includes('expenses')
            ? [{ command: 'cuentas', description: 'Ver las cuentas y el enlace para editarlas' }]
            : []),
          ...(this.hasTaskList(profile)
            ? [{ command: 'clean', description: 'Vaciar la lista de tareas configurada' }]
            : []),
        ]
      : [];
    const result = await (
      await this.telegram(profile.bot)
    ).call(
      'setMyCommands',
      { commands, scope: { type: 'chat', chat_id: profile.chatId }, language_code: '' },
      AbortSignal.timeout(15_000),
    );
    if (result !== true) throw new Error('Telegram did not confirm chat command registration');
  }
}
