import { z } from 'zod';

/** Internal execution inputs shared by the v2 tool implementations. */
export type PluginInput = {
  directory: string;
  worktree: string;
};

export type ToolContext = {
  sessionID: string;
  messageID: string;
  agent: string;
  directory: string;
  worktree: string;
  abort: AbortSignal;
  metadata(input: {
    title?: string;
    metadata?: Record<string, unknown>;
  }): void | Promise<void>;
  ask(input: {
    permission: string;
    patterns: string[];
    always: string[];
    metadata: Record<string, unknown>;
  }): Promise<void>;
};

export type ToolDefinition<Args extends z.ZodRawShape = z.ZodRawShape> = {
  description: string;
  args: Args;
  execute(
    args: z.infer<z.ZodObject<Args>>,
    context: ToolContext,
  ): Promise<string | {
    title?: string;
    output: string;
    metadata?: Record<string, unknown>;
    attachments?: Array<{
      type: 'file';
      mime: string;
      url: string;
      filename?: string;
    }>;
  }>;
};

export const schema = z;

export function defineTool<Args extends z.ZodRawShape>(
  definition: ToolDefinition<Args>,
): ToolDefinition<Args> {
  return definition;
}
