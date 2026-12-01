/**
 * readchuck — unified fork of the Better-OpenCode-Tools plugins.
 *
 * Forked from https://github.com/dhaern/better-opencode-tools (MIT):
 *   packages/opencode-betterread  -> src/read
 *   packages/opencode-bettergrep  -> src/grep
 *   packages/opencode-betterglob  -> src/glob
 *
 * Registers all three tools by bare name (`read`, `grep`, `glob`) so that on
 * OpenCode v2 they replace the built-ins (add-by-name = last wins, verified in
 * the P1 spike against v2.4.1).
 */
import type { Plugin } from '@opencode/plugin';

import { adaptTool } from './shared/adapter';
import { GREP_DESCRIPTION } from './grep/tools/grep/constants';
import { createGrepTool } from './grep/tools/grep/tool';
import { GLOB_DESCRIPTION } from './glob/tools/glob/constants';
import { createGlobTool } from './glob/tools/glob/tool';
import { initLogger } from './glob/utils/logger';
import { READ_DESCRIPTION } from './read/constants';
import { INDEX_MAX_LINES_DEFAULT } from './read/index';
import { createReadTool } from './read/tool';
import { hostOutputLimits, type ReadOutputLimits } from './read/limits';
import { hostToolOutput } from './read/host-config';

import type { PluginInput, ToolDefinition } from '@opencode-ai/plugin';

/**
 * readchuck options schema (P5, D8).
 *
 * Window budget — sourced from the host `tool_output` key, read LIVE from the
 * host config file (src/read/host-config.ts): `OPENCODE_CONFIG` (file, or a
 * directory containing `opencode.jsonc`/`opencode.json`), then the project
 * `.opencode/opencode.json{c}`, then `~/.config/opencode/opencode.json{c}`.
 * In OpenCode v2 `ctx.options` is only the per-plugin options bag, not the
 * full app config, so the file is the source of truth. An optional
 * per-plugin `tool_output` override in the plugin options bag wins over the
 * file. Fallbacks (2000 / 51200) apply when no source provides a value.
 *
 *   | key         | source            | default | validation                              |
 *   |-------------|-------------------|---------|-----------------------------------------|
 *   | max_lines   | tool_output       | 2000    | positive integer, else fallback 2000    |
 *   | max_bytes   | tool_output       | 51200   | positive integer, else fallback 51200,
 *               |                   |         | clamped to MAX_OUTPUT_BYTES             |
 *
 * Plugin-specific — read from `ctx.options.readchuck` (`index_max_lines` /
 * `ansi_strip` remain `readchuck`-block options):
 *
 *   | key             | default | validation                          |
 *   |-----------------|---------|-------------------------------------|
 *   | index_max_lines | 20      | positive integer, else default 20   |
 *   | ansi_strip      | true    | explicit boolean, else default true |
 *
 * Fallback semantics: a missing, non-positive, non-integer or non-finite
 * value falls back per key. A valid value replaces the default per key.
 */
const READCHUCK_DEFAULTS = {
  indexMaxLines: INDEX_MAX_LINES_DEFAULT,
  ansiStrip: true,
};

export type ReadCunksOptions = {
  indexMaxLines: number;
  ansiStrip: boolean;
};

export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function resolveReadCunksOptions(options: unknown): ReadCunksOptions {
  const bag = (options ?? {}) as {
    readchuck?: {
      index_max_lines?: unknown;
      ansi_strip?: unknown;
    };
  };
  const opts = bag.readchuck;
  const valid = (value: unknown, fallback: number): number =>
    isPositiveSafeInteger(value) ? value : fallback;
  return {
    indexMaxLines: valid(
      opts?.index_max_lines,
      READCHUCK_DEFAULTS.indexMaxLines,
    ),
    // Only an explicit boolean overrides; anything else keeps the default.
    ansiStrip:
      typeof opts?.ansi_strip === 'boolean'
        ? opts.ansi_strip
        : READCHUCK_DEFAULTS.ansiStrip,
  };
}

export type ResolvedReadLimits = ReadOutputLimits & {
  indexMaxLines: number;
  ansiStrip: boolean;
};

export function resolveReadLimits(
  options: unknown,
  directory: string,
): ResolvedReadLimits {
  const bag = (options ?? {}) as { tool_output?: unknown };
  const hasBagToolOutput =
    bag.tool_output !== null && typeof bag.tool_output === 'object';
  const toolOutputFromBag = hasBagToolOutput ? bag.tool_output : null;
  const toolOutputFromFile = hostToolOutput();
  const toolOutput = toolOutputFromBag ?? toolOutputFromFile;
  const config = toolOutput !== null ? { tool_output: toolOutput } : undefined;
  return {
    ...hostOutputLimits(config), // window budget from tool_output
    ...resolveReadCunksOptions(options), // readchuck-specific
  };
}

export const setup: Plugin.Plugin['setup'] = async (ctx) => {
  // --- read ---------------------------------------------------------------
  const readLimits = () =>
    resolveReadLimits(ctx.options, ctx.location.directory);
  const legacyRead = createReadTool({
    directory: ctx.location.directory,
    worktree: ctx.location.project.directory,
    readLimits,
  } as unknown as PluginInput & {
    readLimits: () => ReadOutputLimits & {
      indexMaxLines: number;
      ansiStrip?: boolean;
    };
  });
  // The upstream adapter takes the raw v1 zod arg schema. We rename
  // `filePath` -> `path` to match the native v2 `read` surface. The zod
  // schema objects pass through `tool.schema.object` unchanged.
  const legacyArgs = legacyRead.args as ToolDefinition['args'];
  const { filePath, ...restReadArgs } = legacyArgs;
  const adaptedRead = adaptTool(ctx, 'read', legacyRead, {
    args: { path: filePath, ...restReadArgs },
    description: READ_DESCRIPTION.replaceAll('filePath', 'path'),
    input: (input: Record<string, unknown>) => ({
      ...(input as object),
      filePath: (input as { path?: unknown }).path,
    }),
  });
  await ctx.tool.transform((editor) => editor.add(adaptedRead));

  // --- grep ---------------------------------------------------------------
  const legacyGrep = createGrepTool({
    directory: ctx.location.directory,
    worktree: ctx.location.project.directory,
  } as unknown as PluginInput);
  const adaptedGrep = adaptTool(ctx, 'grep', legacyGrep, {
    description: GREP_DESCRIPTION,
  });
  await ctx.tool.transform((editor) => editor.add(adaptedGrep));

  // --- glob ---------------------------------------------------------------
  initLogger(ctx.location.project.id);
  const legacyGlob = createGlobTool({
    directory: ctx.location.directory,
    worktree: ctx.location.project.directory,
  } as unknown as PluginInput);
  const adaptedGlob = adaptTool(ctx, 'glob', legacyGlob);
  await ctx.tool.transform((editor) => editor.add(adaptedGlob));
};

export default {
  id: 'opencode-readchuck',
  setup,
} satisfies { id: string; setup: Plugin.Plugin['setup'] };
