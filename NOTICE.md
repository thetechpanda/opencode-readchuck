# Attribution

`readchuck` is a fork of three packages from the MIT-licensed
**better-opencode-tools** monorepo:

- Upstream: <https://github.com/dhaern/better-opencode-tools>
- Author: **dhaern**
- License: MIT (see `LICENSE` at the package root, and per-tree copies at
  `src/read/LICENSE`, `src/grep/LICENSE`, `src/glob/LICENSE`)

Forked packages (upstream path → local path):

| Upstream package | Local path |
| --- | --- |
| `packages/opencode-betterread` | `src/read` |
| `packages/opencode-bettergrep` | `src/grep` |
| `packages/opencode-betterglob` | `src/glob` |

The shared v2 adapter (`src/shared/adapter.ts`) is a verbatim copy of the
byte-identical `src/v2/adapter.ts` found in all three upstream packages.

Modifications made for this fork:

- Unified plugin entry (`src/index.ts`) registering all three tools by bare
  name (`read`, `grep`, `glob`) in a single `setup` so that a single
  `plugins: ["/path/to/opencode-readchuck"]` config entry replaces all three
  built-ins on OpenCode v2.
- `read` output budget defaults changed to `max_lines: 400`,
  `max_bytes: 262144` (upstream: 2000 / 51200), read from plugin options
  with the upstream pair as fallback.
- ANSI escape sequences are stripped before line/byte counting and from the
  returned text (`ansi_strip`, default true).
- A whole-file structure index on `read`: line-1 summary
  (`index: <total> lines, <KB> KB (<bytes> bytes), <N> ranges`), up to 20
  contiguous gap-free range rows, a `... N more ranges` tail, a one-line
  single-section summary for short files, no index for binary files
  (upstream has no index at all).
- v2 porting: `Info.execute` is readonly, so the read hook is wired by
  cloning the tool object and swapping `execute` on the copy; the read arg
  schema is renamed `filePath` -> `path` to match the native v2 surface;
  the plugin entry must be a directory containing `index.js` (single-file
  `.mjs` URLs are rejected by the v2 loader).
- SDK pinned to `@opencode/plugin` 2.4.2 (devDependency, matching the running
  2.4.x line); upstream packages pinned at 2.2.2.
- Test files and snapshot directories were dropped from the fork; the
  structure index and options carry their own unit tests.
