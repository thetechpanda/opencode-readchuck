import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Read the host config's `tool_output` key (the window budget: max_lines /
 * max_bytes) from the host config FILE.
 *
 * In OpenCode v2 `ctx.options` is only the per-plugin options bag (empty when
 * the plugin is configured as a bare path string), NOT the full app config.
 * The live server runs with `OPENCODE_CONFIG` pointing at a JSONC file, so the
 * file itself is the source of truth.
 *
 * Candidate order:
 *   1. `process.env.OPENCODE_CONFIG` — a file path (used as-is) or a directory
 *      (then `<dir>/opencode.jsonc`, then `<dir>/opencode.json`).
 *   2. `<cwd>/.opencode/opencode.jsonc`, then `<cwd>/.opencode/opencode.json`.
 *   3. `<HOME>/.config/opencode/opencode.jsonc`, then
 *      `<HOME>/.config/opencode/opencode.json`.
 *
 * Fail-open: any error (missing file, parse failure, stat failure) returns
 * null. Side-effect-free and safe to call on every read.
 */
export function hostToolOutput(): {
  max_lines?: unknown;
  max_bytes?: unknown;
} | null {
  try {
    const candidates: string[] = [];
    const env = process.env.OPENCODE_CONFIG;
    if (env && env.length > 0) {
      try {
        if (statSync(env).isDirectory()) {
          candidates.push(join(env, 'opencode.jsonc'));
          candidates.push(join(env, 'opencode.json'));
        } else {
          candidates.push(env);
        }
      } catch {
        // Unresolvable env value: treat as a file path candidate.
        candidates.push(env);
      }
    }
    candidates.push(join(process.cwd(), '.opencode', 'opencode.jsonc'));
    candidates.push(join(process.cwd(), '.opencode', 'opencode.json'));
    const home = process.env.HOME;
    if (home && home.length > 0) {
      candidates.push(join(home, '.config', 'opencode', 'opencode.jsonc'));
      candidates.push(join(home, '.config', 'opencode', 'opencode.json'));
    }

    for (const path of candidates) {
      if (!existsSync(path)) continue;
      let parsed: unknown;
      try {
        const raw = readFileSync(path, 'utf8');
        if (
          typeof Bun !== 'undefined' &&
          typeof Bun.JSONC?.parse === 'function'
        ) {
          parsed = Bun.JSONC.parse(raw);
        } else {
          parsed = JSON.parse(raw);
        }
      } catch {
        // Unparseable file: try the next candidate.
        continue;
      }
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
      ) {
        const toolOutput = (parsed as { tool_output?: unknown }).tool_output;
        if (toolOutput !== null && typeof toolOutput === 'object') {
          return toolOutput as {
            max_lines?: unknown;
            max_bytes?: unknown;
          };
        }
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}
