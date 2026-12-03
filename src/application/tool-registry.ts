import { z } from 'zod';
import type { AuditPort } from './ports.js';
import type { ToolContext } from '../domain/models.js';
import { jsonPage } from './context-budget.js';
export type { ToolContext } from '../domain/models.js';
export interface Tool {
  name: string;
  description: string;
  schema: z.ZodType;
  invoke: (args: any, ctx: ToolContext) => Promise<unknown>;
}
const toInputSchema = (schema: z.ZodType) => z.toJSONSchema(schema);

export class Tools {
  private static schemas = new WeakMap<z.ZodType, ReturnType<typeof toInputSchema>>();
  private tools = new Map<string, Tool>();
  constructor(
    private store: AuditPort,
    private authorize?: (name: string, context: ToolContext) => Promise<boolean>,
    private permitted?: (name: string) => boolean,
    private visible?: (name: string) => boolean,
  ) {}
  add(name: string, description: string, schema: z.ZodType, invoke: Tool['invoke']) {
    if (this.permitted && !this.permitted(name)) return;
    if (this.tools.has(name)) throw new Error(`Duplicate tool ${name}`);
    this.tools.set(name, { name, description, schema, invoke });
  }
  definitions() {
    return [...this.tools.values()]
      .filter((tool) => !this.visible || this.visible(tool.name))
      .map((tool) => {
        let inputSchema = Tools.schemas.get(tool.schema);
        if (!inputSchema) {
          inputSchema = toInputSchema(tool.schema);
          Tools.schemas.set(tool.schema, inputSchema);
        }
        return { name: tool.name, description: tool.description, inputSchema };
      });
  }
  async call(name: string, args: unknown, context: ToolContext) {
    if (this.authorize && !(await this.authorize(name, context)))
      throw new Error('Tool is not permitted for this profile');
    const tool = this.tools.get(name);
    if (!tool) throw new Error('Unknown tool');
    context.signal.throwIfAborted();
    const input = tool.schema.parse(args),
      start = Date.now();
    try {
      const result = await tool.invoke(input, context);
      await this.store.audit(context.jobId, name, true, Date.now() - start);
      return jsonPage(result);
    } catch (error) {
      await this.store.audit(context.jobId, name, false, Date.now() - start);
      throw error;
    }
  }
}
export const text = z.string().min(1).max(100_000);
