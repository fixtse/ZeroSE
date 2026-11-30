import { z } from 'zod';

export const notificationTarget = z
  .object({
    entity_id: z
      .string()
      .max(200)
      .regex(/^(notify|assist_satellite|media_player)\.[a-z0-9_]+$/),
    tts_entity_id: z
      .string()
      .max(200)
      .regex(/^tts\.[a-z0-9_]+$/)
      .optional(),
  })
  .refine(
    ({ entity_id, tts_entity_id }) => entity_id.startsWith('media_player.') === !!tts_entity_id,
    'Choose a TTS entity for a media player only',
  );
