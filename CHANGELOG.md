# Changelog

All notable changes to `readchuck` are documented here.

## 1.0.1 — 2026-12-01

- Keep the published plugin on OpenCode v2: remove the runtime dependency on
  the v1 `@opencode-ai/plugin` package, use Zod directly for schemas, and emit
  native v2 `Info` tool definitions through `@opencode/plugin`'s v2 transform
  API. This also fixes the missing `@opencode-ai/plugin` import in the 1.0.0
  npm artifact.

## 1.0.0 — 2026-11-30

- Published as [`@thetechpanda/opencode-readchuck`](https://www.npmjs.com/package/@thetechpanda/opencode-readchuck).
  The package ships compiled `dist/` plus TypeScript declarations, with a
  root `index.js` shim for local directory loading; `prepack` runs a clean
  build.
- Read window budget sourced from the host `tool_output` config key:
  `options.tool_output` (`max_lines`, `max_bytes`) overrides it explicitly,
  and with no options the plugin reads the host config file (env
  `OPENCODE_CONFIG`, project `.opencode/opencode.json[c]`, user config) live
  on every read call, fail-open to `2000` lines / `51200` bytes.
- Structure index: whole-file line/size header, gap-free section ranges with
  content labels, single-section and binary forms, budget-aware row dropping
  (`... N more ranges omitted`), content-priority fallback.
- v2 object-form plugin options documented: `plugins: [{ package, options }]`
  with `options.tool_output` and `options.readchuck` (`index_max_lines`,
  `ansi_strip`), each validated with a documented fallback.
- README rewritten for the published contract.

## 0.1.1

Code-review hardening. 111 tests / 0 failures.

- **Exact budget enforcement (`read`).** Rendered output is now `<= max_lines`
  and `<= max_bytes` in every case where a content line fits; the line cost
  includes frame, index, content and footer, and the byte cost includes the
  continuation note. Fixed an off-by-one that always emitted `max_lines + 1`
  and a footer undercount that overran `max_bytes` by ~41 B.
- **Index degradation.** When the structure index alone would exceed the
  budget, rows are trimmed (`... N more ranges omitted`) or the index omitted;
  content lines are never starved. A partial read always includes at least one
  content line and a strictly advancing continuation offset, or an honest
  `(No content lines fit within the remaining output budget.)` footer.
- **Truthful notes.** `truncated_by_bytes` and the "(Output capped by byte
  budget.)" note now reflect the constraint that actually bound; the
  "(Line N exceeds budget)" footer is only used when the line itself is too
  long.
- **ANSI.** Added 8-bit C1 forms (`0x9B` CSI, `0x9D`/`0x9C` OSC/ST) and a bare
  trailing `ESC`.
- **Option clamp.** `max_bytes` is clamped to the documented 524288 B ceiling
  by the option resolver.
- **Index honesty.** Files over the 2 MiB scan cap are labelled
  `(partial scan of first 2.0 MB)`.
- **grep.** Archive download streams with a 512 MiB cap, the final redirect URL
  must be an allowed GitHub host (`isAllowedDownloadHost`), extracted-entry
  scan capped at 100 000, count-mode replay bounded by `MAX_GREP_LIMIT`,
  `smart_case` + `case_sensitive:false` is rejected, and `sort_by` is
  validated against the enum.
- **glob.** Same download host allowlist, supervisor timers unref'd, and
  post-extraction path-traversal validation.
- **Cleanup.** Removed the unused `onReadAfter` stub and the dead
  `hooks/read-render-metadata` module.

## 0.1.0

- **Fork + port to OpenCode v2.4.x.** Forked the three MIT-licensed
  packages from [dhaern/better-opencode-tools](https://github.com/dhaern/better-opencode-tools)
  (`opencode-betterread`, `opencode-bettergrep`, `opencode-betterglob`) and
  unified them into a single v2 plugin entry that registers all three tools by
  bare name (`read`, `grep`, `glob`), replacing the built-ins (add-by-name =
  last wins, verified against v2.4.1).
- **Structure index on `read`.** Every text read is prepended with a
  whole-file, heuristic structure index: line 1
  `index: <total> lines, <KB> KB (<bytes> bytes), <N> ranges`, then up to 20
  contiguous gap-free range rows `  <start>-<end>  # <label>` (labels ≤ 60
  chars), a `  ... N more ranges` tail when the cap is exceeded, a one-line
  `index: N lines, X.X KB, single section` summary for short single-section
  files, and no index for binary files. Boundaries: markdown headings,
  top-level symbols, ≥3-blank-line gaps, fixed ~200-line fallback.
- **Budgets + options.** `read` window defaults to 400 lines / 262144 bytes
  (256 KiB), read from `ctx.options.readchuck`; the upstream pair
  2000 / 51200 is the fallback for missing/invalid (non-positive,
  non-integer) values. `index_max_lines` (default 20) and `ansi_strip`
  (default true) are the remaining options.
- **ANSI strip.** Escape sequences are stripped before line/byte counting and
  from the returned text (`ansi_strip`, default true).
- **Deterministic grep/glob ordering.** mtime, then raw path bytes;
  `max_results` / `limit` (glob default 500) respected.
- **Deadlines.** grep and glob run under a hard search deadline — SIGTERM at
  the deadline, then SIGKILL. **Live-verified** against the running rig; not
  covered by the unit suite.
