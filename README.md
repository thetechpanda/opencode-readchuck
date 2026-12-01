# opencode-readchuck

![readchuck panda-chuck logo](logo.png)

opencode-readchuck is an OpenCode v2 plugin that replaces the built-in `read`, `grep`
and `glob` tools by bare name (a later registration wins, so there is never a
second `read` to choose between). Every read returns a budget-bounded output
window: a whole-file structure index prepended to the content, plus an exact
continuation marker when the window is cut. `grep` and `glob` are forked,
hardened versions of the native tools. Forked from the MIT-licensed
[dhaern/better-opencode-tools](https://github.com/dhaern/better-opencode-tools)
packages, ported to OpenCode v2.

## Why

Unbounded tool output burns context: the built-in `read` hands the model as
much of a file as it can, silently truncated, with no way to know what it did
not get. opencode-readchuck caps every read window to a configurable line/byte budget
and gives the model a whole-file structure index
(`index: N lines, X.X KB (N bytes), M ranges` plus one line per range), so it
can navigate a file without reading all of it.

## Install

Add it to the `plugins` array in your OpenCode config (`opencode.json` /
`opencode.jsonc`). The `package` value accepts an npm name, a local directory
path, or a git spec.

**Local directory** (development) — a plain string path:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/absolute/path/to/opencode-readchuck",
  ],
}
```

Loader note (verified on OpenCode 2.4.x, 2026-11-30): for local directories
the 2.4.x server resolves the conventional root `index.js` (this package's
shim over `dist/`). Two things break local loading if changed: the v2 object
form `{ "package": "<dir>" }` does not resolve local paths, and an
`exports` map in `package.json` switches the loader to a self-reference
resolution path that the compiled server fails silently (Bun CLI resolves
it fine; the server does not). The package therefore ships `main` and no
`exports` map.

**Published npm package:** [`@thetechpanda/opencode-readchuck`](https://www.npmjs.com/package/@thetechpanda/opencode-readchuck)

Add the package to OpenCode's plugin list:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@thetechpanda/opencode-readchuck",
      "options": {
        "tool_output": { "max_lines": 250, "max_bytes": 32768 },
        "readchuck": { "index_max_lines": 20, "ansi_strip": true },
      },
    },
  ],
}
```

**Git spec:**

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:thetechpanda/opencode-readchuck",
      "options": {
        "tool_output": { "max_lines": 250 },
      },
    },
  ],
}
```

A bare string entry (`"plugins": ["@thetechpanda/opencode-readchuck"]`) is also
valid and means "no options"; see Configuration for what that implies.

## Configuration

Options are the object form of a `plugins` entry. OpenCode passes them to the
plugin as `ctx.options`; there is no plugin-facing schema for them, so values
are validated defensively at runtime (see Limitations).

```jsonc
{
  "plugins": [
    {
      "package": "@thetechpanda/opencode-readchuck",
      "options": {
        "tool_output": { "max_lines": 250, "max_bytes": 32768 },
        "readchuck": { "index_max_lines": 20, "ansi_strip": true },
      },
    },
  ],
}
```

### `options.tool_output` — the read window budget

Optional. Overrides the budget that read windows are fitted into.

| Option | Default | Validation |
| --- | --- | --- |
| `max_lines` | `2000` | Positive integer. Non-integer, zero, negative, NaN, Infinity and over-long string numbers fall back to `2000`. |
| `max_bytes` | `51200` | Positive integer, clamped to the hard ceiling `524288`. Invalid values fall back to `51200`. |

**With no options, the read window budget is sourced live from the host
config's `tool_output` key** — the same `tool_output` block an operator
configures for output caps. The plugin reads it from the host config file
(candidate order: the `OPENCODE_CONFIG` env var, which may name a file or a
directory, then the project `.opencode/opencode.json[c]`, then
`~/.config/opencode/opencode.json[c`; the first file that exists wins, parsed
as JSONC). The lookup is fail-open: no file, unparsable JSON, or an absent key
falls back to `2000` lines / `51200` bytes. It is re-read on every read call,
so editing the config file takes effect without a restart, and it never
throws. This is a pragmatic extension beyond the documented plugin API — see
Limitations.

### `options.readchuck` — plugin behaviour

Optional.

| Option | Default | Validation |
| --- | --- | --- |
| `index_max_lines` | `20` | Capped at `200`; non-positive-integer values fall back to `20`. |
| `ansi_strip` | `true` | `false` only when set to boolean `false` or the string `"false"`. |

The hard safety ceilings (`262144` characters, `524288` bytes, and the
`20000`-line read limit) are not configurable.

## Behavior

**Read.** A read returns three parts, and **all three share the one output
budget**: the structure index, the window frame, and the content lines — a
400-line budget renders as index + frame + content drawn from the same pool.
With a 400-line budget, for example, the index and frame lines count against
the same 400 as the file content does.

The index covers the whole file, not just the returned window:

```text
index: 1234 lines, 41.2 KB (42188 bytes), 7 ranges
  1-88       # import os
  90-140     # def load_config
  142-201    # class Editor
  ... 4 more ranges
```

- line 1 is `index: <total> lines, <KB> KB (<bytes> bytes), <N> ranges`;
- up to `index_max_lines` gap-free ranges follow, one line each, with a
  trimmed first-content label of at most 60 characters;
- the tail is `  ... <N> more ranges` when the section list is longer;
- a single-section file reports `index: <N> lines, <KB> KB, single section`
  and no rows;
- binary files get no index.

When the budget is tight, index rows are dropped first (`... <N> more ranges
omitted`), the index is omitted entirely if the header alone cannot fit, and
**content lines always take priority over index rows**.

The window ends with the exact continuation marker:

```text
[Output truncated. Continue reading with offset: 401]
```

If the budget leaves room for no content line at all, the footer reads
`(No content lines fit within the remaining output budget.)` and no offset is
emitted, because there is no offset that would help. Partial reads set
`metadata.truncated` so the host's generic output truncator does not re-cut
the text and destroy the marker.

**Grep.** Forked and hardened: ripgrep with a GNU grep fallback, deterministic
ordering (mtime, then raw path bytes), `max_results` respected, hard deadline
enforced (SIGTERM then SIGKILL). Same native input surface as the built-in.

**Glob.** Forked and hardened: `rg --files`, default limit `500`,
deterministic ordering, hard deadline enforced. Same native input surface as
the built-in.

## Compatibility

OpenCode **v2 only** — V1 plugins do not run in V2, and this is a v2 plugin.
Developed and verified against OpenCode 2.4.x. The plugin runs in the
server's Bun runtime; it needs no build step at install time because `dist/`
ships in the package.

## Limitations

- **Scope: `read`, `grep`, `glob` only.** The plugin does not wrap `shell`
  (or any other tool). Shell output is budgeted by the host itself from the
  same `tool_output` key: output above the limit comes back as a tail
  preview plus a pointer to the full output saved on disk, and output below
  the limit is returned in full by the host. That is host behavior, not a
  gap in this plugin.
- **The host config file read.** OpenCode documents exactly one plugin-facing
  config surface: the `ctx.options` bag. There is no documented plugin API for
  reading the host's full config, so sourcing the budget from the host's
  `tool_output` key is done by reading the host config file directly. It is a
  pragmatic extension: best-effort and fail-open (never throws), re-read on
  every read call (hot-reload friendly), but it depends on the config file's
  location and shape.
- **Schemaless options.** OpenCode has no host-side validation of plugin
  options in 2.4.x; `ctx.options` is passed through as untyped JSON. Every
  option above is validated in code with a documented fallback, so a typo
  degrades to the default rather than throwing.
- **Budget is per tool call, not per session.** The window budget applies to
  each read call. Nothing caps the total output an agent accumulates across a
  session.

## Development

```text
src/
  read/     # forked opencode-betterread (upstream LICENSE kept)
  grep/     # forked opencode-bettergrep (upstream LICENSE kept)
  glob/     # forked opencode-betterglob (upstream LICENSE kept)
  shared/   # v2 adapter, output budget, host-config read, option resolver
  hooks/    # render-metadata hooks for grep and glob
  index.ts  # plugin entry: registers read/grep/glob by bare name
  *.test.ts # bun test suite (7 files, 115 tests)
dist/       # built entry: index.js + .d.ts tree (shipped in the package)
spike/      # P1 spike: the replacement proof, kept as evidence
```

`src/` compiles to `dist/` with `bun build` plus `tsc --emitDeclarationOnly` for
TypeScript declarations. The v2 `@opencode/plugin` API is used for plugin
registration; runtime libraries such as `effect`, `proper-lockfile`, `which`,
and `zod` are declared package dependencies. Scripts: `bun run test` (115 tests),
`bun run typecheck`, `bun run build`, and `bun run prepack` (the clean build
used by `npm pack`/`npm publish`).

The v2 replacement mechanism is proven by the P1 spike (`spike/RESULT.md`) on
OpenCode 2.4.1: `editor.add({ name: 'read', ... })` **replaces** the built-in
registration — a bare-name `add` is last-wins, the tool count stays 28 before
and after, and no duplicate appears — while `editor.update('opencode.tool.read',
...)` is a silent no-op. The bare tool name is the effective id; there is no
`opencode.tool.*` id space for core built-ins.

## License

MIT. This is a fork of `opencode-betterread`, `opencode-bettergrep` and
`opencode-betterglob` from [dhaern/better-opencode-tools](https://github.com/dhaern/better-opencode-tools)
(MIT, © dhaern). See [`LICENSE`](./LICENSE) and [`NOTICE.md`](./NOTICE.md), and
the per-tree `LICENSE` files under `src/`.
