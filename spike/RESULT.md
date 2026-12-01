# Plugin registration probe — OpenCode 2.4.1

This note records an isolated compatibility probe for replacing the built-in
`read` tool from a v2 plugin. It excludes machine-specific paths, service
addresses, process details, and authentication information.

## Findings

**Updating by `opencode.tool.read` is a silent no-op.** On OpenCode 2.4.1 the
built-in tool's effective id is `read`. Calling `editor.update('read', …)`
changes its definition in place.

**Adding a tool with the same name replaces the built-in.**
`editor.add({ name: 'read', … })` leaves the tool count unchanged and the
resulting list contains one `read` entry with the plugin's definition.

Therefore, a v2 plugin can replace a built-in by adding a tool with the same
name or by updating it using the bare id. Core built-ins do not use an
`opencode.tool.*` id prefix.

## Evidence summary

- The id-based update left the tool list unchanged.
- Updating with the bare `read` id changed its description without changing
  the number of tools.
- Adding a tool named `read` replaced that updated definition; it did not add
  a duplicate.
- The plugin context exposed `ctx.tool.list()` and
  `ctx.tool.transform(editor => …)`, which the production plugin uses.
- A file URL pointing to a single plugin source file was rejected by the
  tested loader. A plugin directory containing a conventional entry file
  loaded successfully.

The probe ran against an isolated local OpenCode 2.4.1 server. Tool listings
and temporary logs were kept outside this repository and are not included.
