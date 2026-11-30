import { createHmac } from 'node:crypto';
import { telegramSession } from '../domain/access.js';
import type { AccessRepository } from './access.js';

export type PanelTimerAction = 'pause' | 'resume' | 'cancel' | 'add_minute';
export interface PanelTimerSnapshot {
  count: number;
  timers: {
    id: string;
    name: string;
    duration: number;
    remaining: number;
    deadline: string | null;
  }[];
}

export class PanelTimers {
  constructor(
    private access: Pick<AccessRepository, 'profiles'>,
    private secret: string,
    private read: (session: string, now: Date) => Promise<PanelTimerSnapshot>,
    private change: (session: string, timer: string, action: PanelTimerAction) => Promise<void>,
  ) {}

  private async *sharedProfiles() {
    for (let offset = 0; ; offset += 100) {
      const page = await this.access.profiles('', offset, 100);
      for (const profile of page.items) {
        if (profile.kind !== 'user' || !profile.enabled || !profile.notifications?.sharePanelTimers)
          continue;
        const session = telegramSession(profile.bot, profile.chatId);
        const id = createHmac('sha256', this.secret)
          .update('panel-timers:' + session)
          .digest('hex');
        yield { id, session, name: profile.label.slice(0, 100) };
      }
      if (!page.items.length || offset + page.items.length >= page.total) return;
    }
  }

  async list(offset: number, limit: number) {
    const profiles = [];
    const now = new Date();
    let index = 0;
    for await (const { id, session, name } of this.sharedProfiles()) {
      if (index++ < offset) continue;
      if (profiles.length === limit) return { profiles, next_offset: offset + limit };
      profiles.push({ id, name, ...(await this.read(session, now)) });
    }
    return { profiles, next_offset: null };
  }

  async control(profileId: string, timer: string, action: PanelTimerAction) {
    for await (const profile of this.sharedProfiles()) {
      if (profile.id !== profileId) continue;
      await this.change(profile.session, timer, action);
      return true;
    }
    return false;
  }
}
