import { z } from 'zod';
import { Tools } from '../../application/tool-registry.js';
import { jsonPage, listPage } from '../../application/context-budget.js';
import type { ZeroSettingsPort } from '../../application/zero-settings.js';
import type { HomeAssistant } from '../outbound/home-assistant.js';

const entityListInput = z.object({
  search: z.string().max(200).default(''),
  domain: z
    .string()
    .regex(/^[a-z_]+$/)
    .max(64)
    .optional(),
  area: z.string().trim().min(1).max(200).optional(),
  state: z.string().trim().min(1).max(255).optional(),
  result_offset: z.number().int().min(0).default(0),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(50).default(20),
});

const entityInput = z.object({
  entity_id: z.string().regex(/^[a-z_]+\.[a-z0-9_]+$/),
  include_items: z.boolean().default(false),
  offset: z.number().int().min(0).default(0),
  result_offset: z.number().int().min(0).default(0),
});

const serviceListInput = z.object({
  result_offset: z.number().int().min(0).default(0),
  search: z.string().max(200).default(''),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(20).default(10),
});

const serviceCallInput = z.object({
  service: z.string().regex(/^[a-z_]+\.[a-z0-9_]+$/),
  data: z.record(z.string(), z.unknown()),
});

export function registerHomeAssistantControl(
  tools: Tools,
  ha: HomeAssistant,
  settings: ZeroSettingsPort,
) {
  const enabled = async () => {
    if (!(await settings.read()).homeAssistant)
      throw new Error('Home Assistant access is disabled');
  };
  tools.add(
    'ha_entities',
    'List Assist-exposed entities and their current states. For questions such as which lights are on, filter by domain=light and state=on in one call. Filter by area name or ID and search. Use offset=next_offset for entity pages or result_offset=next_offset for JSON fragments. Inspect a target before controlling it.',
    entityListInput,
    async (a, c) => {
      await enabled();
      const { result_offset, ...query } = a;
      return jsonPage(
        await ha.assistCommand({ type: 'assistant_zero/assist/entities', ...query }, c.signal),
        result_offset,
      );
    },
  );
  tools.add(
    'ha_entity',
    'Read an entity exposed to Assist. Set include_items for a todo list’s items. Continue item pages with offset=next_offset and JSON fragments with result_offset=next_offset.',
    entityInput,
    async (a, c) => {
      await enabled();
      if (a.include_items) {
        const items = await ha.todoItems(a.entity_id, c.signal);
        return jsonPage(listPage(items, a.offset), a.result_offset);
      }
      return jsonPage(
        await ha.assistCommand(
          { type: 'assistant_zero/assist/entity', entity_id: a.entity_id },
          c.signal,
        ),
        a.result_offset,
      );
    },
  );
  tools.add(
    'ha_services',
    'Discover Home Assistant services for entities exposed to Assist and their field descriptions. Filter and paginate before calling a service; continue large JSON with result_offset=next_offset.',
    serviceListInput,
    async (a, c) => {
      await enabled();
      const { result_offset, ...query } = a;
      return jsonPage(
        await ha.assistCommand({ type: 'assistant_zero/assist/services', ...query }, c.signal),
        result_offset,
      );
    },
  );
  tools.add(
    'ha_service_call',
    'Call a Home Assistant service on explicit entity_id targets exposed to Assist, or an exposed named script. Discover entities and service fields first. Area/device/all targets and untargeted administrative services are unavailable. Never repeat an uncertain action.',
    serviceCallInput,
    async (a, c) => {
      await enabled();
      return ha.assistCommand(
        { type: 'assistant_zero/assist/call', service: a.service, data: a.data },
        c.signal,
      );
    },
  );
}
