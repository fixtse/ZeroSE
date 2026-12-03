import { EventEmitter } from 'node:events';
import { membershipEvent } from '../domain/access.js';
import type { Config } from '../domain/config.js';
import type { GeneratedImage, Job, ToolContext } from '../domain/models.js';
import type { ConversationStore, MediaPort, TelegramPort } from './ports.js';
import type { JobHandlers, JobResult } from './use-cases/contracts.js';

/** Executes durable jobs. Domain work lives in the injected use cases. */
export class Assistant {
  private active = new Map<string, Promise<void>>();
  private memory?: Promise<void>;
  private completed = new EventEmitter().setMaxListeners(0);
  private wakeRequested = false;
  private controllers = new Set<AbortController>();
  private timer?: NodeJS.Timeout;
  private claimRetry?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private started = false;
  private pumping?: Promise<void>;
  private stopping = false;
  constructor(
    private config: Config,
    private store: ConversationStore,
    private handlers: JobHandlers,
    private media: MediaPort,
    private telegram: TelegramPort,
    private telegramForJob?: (job: Job) => Promise<TelegramPort>,
    private canRespond: (job: Job, result?: JobResult) => Promise<boolean> = async () => true,
    private voiceRepliesEnabled: (job: Job) => Promise<boolean> = async () => true,
  ) {}
  start() {
    if (this.started) return;
    this.started = true;
    if (this.store.subscribeEnqueue)
      this.unsubscribe = this.store.subscribeEnqueue(() => this.wake());
    else this.timer = setInterval(() => this.wake(), 250);
    this.wake();
  }
  wake() {
    if (this.stopping || !this.started) return;
    if (this.pumping) {
      this.wakeRequested = true;
      return;
    }
    this.pumping = this.pump()
      .catch(() => {
        console.error(JSON.stringify({ event: 'job_claim_failed' }));
        if (!this.stopping && !this.claimRetry) {
          this.claimRetry = setTimeout(() => {
            this.claimRetry = undefined;
            this.wake();
          }, 1000);
        }
      })
      .finally(() => {
        this.pumping = undefined;
        if (this.wakeRequested) {
          this.wakeRequested = false;
          this.wake();
        }
      });
  }
  waitForCompletion(id: string, signal: AbortSignal) {
    return new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const finish = () => {
        this.completed.off(id, finish);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      this.completed.once(id, finish);
      signal.addEventListener('abort', finish, { once: true });
    });
  }
  private run(job: Job) {
    return this.execute(job).catch(() => {
      console.error(JSON.stringify({ event: 'job_state_failed', job: job.id }));
    });
  }
  private async pump() {
    while (!this.stopping && this.active.size < this.config.concurrency) {
      const job = await this.store.claim([...this.active.keys()], 'interactive');
      if (!job) break;
      const work = this.run(job).finally(() => {
        this.active.delete(job.session);
        this.wake();
      });
      this.active.set(job.session, work);
    }
    if (this.stopping || this.memory) return;
    const job = await this.store.claim([...this.active.keys()], 'memory');
    if (!job) return;
    this.memory = this.run(job).finally(() => {
      this.memory = undefined;
      this.wake();
    });
  }
  private chat(job: Job): string | undefined {
    if (job.payload.kind === 'memory_extract' || job.session.startsWith('home-assistant:'))
      return undefined;
    return (
      job.payload.chatId ||
      (job.payload.kind === 'telegram' ? String(job.payload.message.chat.id) : undefined)
    );
  }
  private async deliver(
    job: Job,
    result: JobResult,
    signal: AbortSignal,
    telegram: TelegramPort,
    images: GeneratedImage[] = [],
  ) {
    const chat = this.chat(job);
    if (!chat || result.deliver === false) return;
    if (!(await this.canRespond(job, result)) && !membershipEvent(job.payload.message)) return;
    for (const image of images) {
      if (!(await this.canRespond(job, result))) return;
      await telegram.sendImage(chat, image, signal, job.payload.message?.message_id);
    }
    if (result.output.trim())
      await telegram.send(
        chat,
        result.output,
        signal,
        job.payload.message?.message_id,
        result.choices,
      );
    await result.afterDelivery?.();
    if (
      !result.output.trim() ||
      !this.config.telegram.voiceReplies ||
      result.voice === false ||
      result.output.length > 4000 ||
      !(await this.canRespond(job, result)) ||
      !(await this.voiceRepliesEnabled(job))
    )
      return;
    try {
      await telegram.sendVoice(chat, result.output, job.id, signal);
    } catch {
      console.error(JSON.stringify({ event: 'voice_reply_failed', job: job.id }));
      await telegram.send(
        chat,
        'No se pudo generar la respuesta de voz; la respuesta de texto está arriba.',
        signal,
      );
    }
  }
  private typing(
    job: Job,
    signal: AbortSignal,
    telegram: TelegramPort,
  ): NodeJS.Timeout | undefined {
    const chat = this.chat(job);
    if (!chat || job.payload.kind !== 'telegram') return;
    const send = () => {
      void this.canRespond(job)
        .then((permitted) => (permitted ? telegram.typing(chat, signal) : undefined))
        .catch(() => {});
    };
    send();
    return setInterval(send, 4000);
  }
  private async execute(job: Job) {
    const controller = new AbortController();
    this.controllers.add(controller);
    const deadline = setTimeout(() => controller.abort(), this.config.codex.timeoutMs);
    const context: ToolContext = {
      session: job.session,
      jobId: job.id,
      deadlineAt: Date.now() + this.config.codex.timeoutMs,
      signal: controller.signal,
      ...(job.payload.source === 'home_assistant_voice'
        ? { source: 'home_assistant_voice' as const }
        : {}),
    };
    let typing: NodeJS.Timeout | undefined;
    let telegram: TelegramPort | undefined;
    try {
      if (job.payload.kind !== 'memory_extract') {
        telegram = this.telegramForJob ? await this.telegramForJob(job) : this.telegram;
        if (await this.canRespond(job)) typing = this.typing(job, context.signal, telegram);
      }
      const handler = this.handlers[job.payload.kind];
      if (!handler) throw new Error('Unsupported assistant job');
      const result = await handler(job, context);
      if (telegram)
        await this.deliver(job, result, context.signal, telegram, context.generatedImages);
      await this.store.finish(job.id, result.output);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Assistant failed';
      const cause =
        error instanceof Error &&
        typeof (error.cause as { code?: unknown } | undefined)?.code === 'string'
          ? (error.cause as { code: string }).code
          : undefined;
      await this.store.fail(job.id, message);
      console.error(
        JSON.stringify({
          event: 'job_failed',
          job: job.id,
          kind: job.payload.kind,
          ...(cause ? { cause } : {}),
        }),
      );
      const chat = this.chat(job);
      if (chat && telegram && (await this.canRespond(job)))
        await telegram
          .send(
            chat,
            `No pude completar la solicitud: ${message}. Si hubo una acción, comprueba su resultado antes de repetirla.`,
            AbortSignal.timeout(10_000),
          )
          .catch(() => {});
    } finally {
      clearTimeout(deadline);
      if (typing) clearInterval(typing);
      this.controllers.delete(controller);
      this.completed.emit(job.id);
      await this.media.cleanup(job.id).catch(() => {});
    }
  }
  async close() {
    this.stopping = true;
    this.unsubscribe?.();
    await this.pumping;
    if (this.timer) clearInterval(this.timer);
    if (this.claimRetry) clearTimeout(this.claimRetry);
    for (const controller of this.controllers) controller.abort();
    await Promise.allSettled([...this.active.values(), this.memory]);
  }
}
