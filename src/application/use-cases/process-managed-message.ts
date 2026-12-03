import { replyText } from '../../domain/language.js';
import type { Config } from '../../domain/config.js';
import {
  membershipEvent,
  requestsTelegramTranscription,
  sessionAddress,
  type AccessProfile,
  type BotId,
} from '../../domain/access.js';
import type { Job, ToolContext } from '../../domain/models.js';
import type { AgentPort, ConversationStore, GooglePort, TelegramPort } from '../ports.js';
import { ProcessMessage } from './process-message.js';
import type { JobResult } from './contracts.js';
import type { AssistantDefinitions } from '../assistant-definitions.js';

export interface ProfileScope {
  config: Config;
  google: GooglePort;
  profile?: AccessProfile;
}

/** Apply chat access before loading media, account context or invoking an agent. */
export class ProcessManagedMessage {
  constructor(
    private store: ConversationStore,
    private agent: AgentPort,
    private scope: (context: ToolContext) => Promise<ProfileScope>,
    private telegram: (bot: BotId, session?: string) => Promise<TelegramPort>,
    private permitted: (job: Job) => Promise<boolean>,
    private ownerPrompt: string | (() => Promise<string>),
    private definitions?: Pick<AssistantDefinitions, 'resolve'>,
  ) {}
  async executeNotification(job: Job, context: ToolContext, request: string): Promise<JobResult> {
    return this.execute(
      {
        ...job,
        payload: {
          ...job.payload,
          text: `Scheduled assistant task triggered at ${new Date().toISOString()}. Execute the user's saved request now and send the result to this chat:
${request}`,
        },
      },
      context,
    );
  }
  async execute(job: Job, context: ToolContext): Promise<JobResult> {
    const address = sessionAddress(job.session);
    let identity = 'Zero';
    const telegram = await this.telegram(address?.bot || 'zero', job.session);
    if (job.payload.kind === 'telegram' && membershipEvent(job.payload.message)) {
      const input = await telegram.input(job.payload.message, job.id, context.signal);
      return { output: input.serviceReply || '', deliver: !!input.serviceReply, voice: false };
    }
    if (!(await this.permitted(job))) return { output: '', deliver: false };
    const sender =
      job.payload.kind === 'telegram' && !job.payload.message?.sender_chat
        ? job.payload.message?.from
        : undefined;
    context.telegramUserId =
      sender && !sender.is_bot && Number.isSafeInteger(sender.id) && sender.id > 0
        ? String(sender.id)
        : undefined;
    const scope = await this.scope(context);
    context.capabilities = scope.profile?.capabilities;
    context.memoryMode = scope.profile?.memoryMode || scope.config.memory.mode || 'advanced';
    if (job.payload.kind === 'telegram' && !context.capabilities?.includes('transcription')) {
      const message = job.payload.message;
      if (requestsTelegramTranscription(message))
        return {
          output: replyText(
            scope.config.replyLanguage,
            'La transcripción no está habilitada para este chat.',
            'Transcription is not enabled for this chat.',
          ),
          voice: false,
        };
      if (!message.text && !message.caption && job.payload.ambient === true)
        return { output: '', deliver: false, voice: false };
      if (!message.text && !message.caption)
        return {
          output: replyText(
            scope.config.replyLanguage,
            'Los archivos multimedia no están habilitados para este chat.',
            'Media files are not enabled for this chat.',
          ),
          voice: false,
        };
      job = {
        ...job,
        payload: { ...job.payload, message: { text: message.text || message.caption } },
      };
    }
    const incoming = job.payload.kind === 'telegram' ? job.payload.message : undefined;
    context.messageImage = !!(
      incoming?.photo?.length || String(incoming?.document?.mime_type || '').startsWith('image/')
    );
    const selected = await this.definitions?.resolve(
      scope.profile,
      address?.bot,
      job.payload.source === 'home_assistant_voice' ? job.payload.assistantId : undefined,
    );
    if (selected) identity = selected.name;
    const memoryPolicy = scope.profile?.memoryPolicy || selected?.memoryPolicy || 'automatic';
    const prompt = selected
      ? selected.prompt
      : scope.profile && !scope.profile.owner
        ? ''
        : typeof this.ownerPrompt === 'string'
          ? this.ownerPrompt
          : await this.ownerPrompt();
    return new ProcessMessage(
      scope.config,
      this.store,
      this.agent,
      scope.google,
      telegram,
      prompt,
      identity,
      memoryPolicy,
      scope.profile?.context || '',
      true,
    ).execute(
      { ...job, payload: { ...job.payload, name: job.payload.name || scope.profile?.label } },
      context,
    );
  }
}
