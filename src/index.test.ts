import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import plugin, {
  resolveReadCunksOptions,
  resolveReadLimits,
} from './index';
import { MAX_OUTPUT_BYTES } from './read/constants';

describe('readchuck entry', () => {
  test('default export has id and setup', () => {
    expect(plugin.id).toBe('opencode-readchuck');
    expect(typeof plugin.setup).toBe('function');
  });
});

// --- P5: options schema ------------------------------------------------------

describe('resolveReadCunksOptions (plugin-specific options)', () => {
  test('no options -> defaults { indexMaxLines: 20, ansiStrip: true }', () => {
    expect(resolveReadCunksOptions(undefined)).toEqual({
      indexMaxLines: 20,
      ansiStrip: true,
    });
    expect(resolveReadCunksOptions({})).toEqual({
      indexMaxLines: 20,
      ansiStrip: true,
    });
    expect(resolveReadCunksOptions({ readchuck: {} })).toEqual({
      indexMaxLines: 20,
      ansiStrip: true,
    });
  });

  test('valid values are applied per key', () => {
    const options = {
      readchuck: { index_max_lines: 7, ansi_strip: false },
    };
    expect(resolveReadCunksOptions(options)).toEqual({
      indexMaxLines: 7,
      ansiStrip: false,
    });
  });

  test('invalid index_max_lines falls back to 20', () => {
    for (const value of [0, -1, 10.5, Infinity, '20', null, ['20']]) {
      expect(
        resolveReadCunksOptions({ readchuck: { index_max_lines: value } })
          .indexMaxLines,
      ).toBe(20);
    }
  });

  test('non-boolean ansi_strip keeps the default true', () => {
    expect(
      resolveReadCunksOptions({ readchuck: { ansi_strip: 'false' } })
        .ansiStrip,
    ).toBe(true);
    expect(
      resolveReadCunksOptions({ readchuck: { ansi_strip: 0 } }).ansiStrip,
    ).toBe(true);
    expect(
      resolveReadCunksOptions({ readchuck: { ansi_strip: true } }).ansiStrip,
    ).toBe(true);
    expect(
      resolveReadCunksOptions({ readchuck: { ansi_strip: false } }).ansiStrip,
    ).toBe(false);
  });
});

// The "window budget from tool_output" tests exercise the per-plugin options
// bag in isolation. They point OPENCODE_CONFIG at a non-existent path so the
// live host config file does not leak into the expected fallback values.
describe('resolveReadLimits (window budget from tool_output)', () => {
  const savedEnv = process.env.OPENCODE_CONFIG;

  beforeEach(() => {
    process.env.OPENCODE_CONFIG =
      '/tmp/readchuck-test-no-host-config-DO-NOT-CREATE.jsonc';
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.OPENCODE_CONFIG;
    else process.env.OPENCODE_CONFIG = savedEnv;
  });

  test('no options -> 2000/51200 plus readchuck defaults', () => {
    expect(resolveReadLimits(undefined, '')).toEqual({
      maxLines: 2000,
      maxBytes: 51200,
      indexMaxLines: 20,
      ansiStrip: true,
    });
  });

  test('tool_output 400/262144 is applied (live config regression)', () => {
    expect(
      resolveReadLimits(
        { tool_output: { max_lines: 400, max_bytes: 262144 } },
        '',
      ),
    ).toEqual({
      maxLines: 400,
      maxBytes: 262144,
      indexMaxLines: 20,
      ansiStrip: true,
    });
  });

  test('per-key fallback: max_lines valid, max_bytes missing', () => {
    expect(resolveReadLimits({ tool_output: { max_lines: 400 } }, '')).toEqual({
      maxLines: 400,
      maxBytes: 51200,
      indexMaxLines: 20,
      ansiStrip: true,
    });
  });

  test('invalid tool_output values fall back', () => {
    expect(
      resolveReadLimits({ tool_output: { max_lines: 0, max_bytes: -5 } }, ''),
    ).toEqual({
      maxLines: 2000,
      maxBytes: 51200,
      indexMaxLines: 20,
      ansiStrip: true,
    });
  });

  test('max_bytes is clamped to MAX_OUTPUT_BYTES', () => {
    expect(
      resolveReadLimits(
        { tool_output: { max_bytes: MAX_OUTPUT_BYTES + 1 } },
        '',
      ).maxBytes,
    ).toBe(MAX_OUTPUT_BYTES);
  });

  test('combined tool_output + readchuck', () => {
    expect(
      resolveReadLimits(
        {
          tool_output: { max_lines: 120, max_bytes: 99999 },
          readchuck: { index_max_lines: 7, ansi_strip: false },
        },
        '',
      ),
    ).toEqual({
      maxLines: 120,
      maxBytes: 99999,
      indexMaxLines: 7,
      ansiStrip: false,
    });
  });

  test('readchuck max_lines/max_bytes are IGNORED for the window budget', () => {
    expect(
      resolveReadLimits(
        {
          readchuck: { max_lines: 400, max_bytes: 262144 },
        },
        '',
      ),
    ).toEqual({
      maxLines: 2000,
      maxBytes: 51200,
      indexMaxLines: 20,
      ansiStrip: true,
    });
  });

  test('R6: onReadAfter stub is removed from the module', async () => {
    // onReadAfter was a no-op stub with zero importers. It and the wrapper
    // IIFE that called it are removed. The setup function should not
    // reference it. We verify the module's exports do not include it.
    const mod = await import('./index');
    expect((mod as Record<string, unknown>)['onReadAfter']).toBeUndefined();
  });
});

// --- host config file resolution ---------------------------------------------

describe('resolveReadLimits (host config file)', () => {
  const savedEnv = process.env.OPENCODE_CONFIG;
  let tmpDir: string | null = null;

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.OPENCODE_CONFIG;
    else process.env.OPENCODE_CONFIG = savedEnv;
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  function writeTempConfig(content: string): string {
    tmpDir = mkdtempSync(join(tmpdir(), 'readchuck-cfg-'));
    const file = join(tmpDir, 'opencode.jsonc');
    writeFileSync(file, content, 'utf8');
    return file;
  }

  test('JSONC config file via OPENCODE_CONFIG is read (comments ok)', () => {
    const file = writeTempConfig(
      '// comment\n{"tool_output": {"max_lines": 123, "max_bytes": 4567}}',
    );
    process.env.OPENCODE_CONFIG = file;
    try {
      expect(resolveReadLimits({}, '')).toEqual({
        maxLines: 123,
        maxBytes: 4567,
        indexMaxLines: 20,
        ansiStrip: true,
      });
    } finally {
      if (savedEnv === undefined) delete process.env.OPENCODE_CONFIG;
      else process.env.OPENCODE_CONFIG = savedEnv;
    }
  });

  test('explicit per-plugin tool_output beats the config file value', () => {
    const file = writeTempConfig(
      '{"tool_output": {"max_lines": 123, "max_bytes": 4567}}',
    );
    process.env.OPENCODE_CONFIG = file;
    try {
      expect(
        resolveReadLimits(
          { tool_output: { max_lines: 400, max_bytes: 262144 } },
          '',
        ),
      ).toEqual({
        maxLines: 400,
        maxBytes: 262144,
        indexMaxLines: 20,
        ansiStrip: true,
      });
    } finally {
      if (savedEnv === undefined) delete process.env.OPENCODE_CONFIG;
      else process.env.OPENCODE_CONFIG = savedEnv;
    }
  });

  test('missing config file falls back to 2000/51200', () => {
    const file = writeTempConfig('{}');
    process.env.OPENCODE_CONFIG = join(
      file,
      'does-not-exist',
      'opencode.jsonc',
    );
    try {
      expect(resolveReadLimits({}, '')).toEqual({
        maxLines: 2000,
        maxBytes: 51200,
        indexMaxLines: 20,
        ansiStrip: true,
      });
    } finally {
      if (savedEnv === undefined) delete process.env.OPENCODE_CONFIG;
      else process.env.OPENCODE_CONFIG = savedEnv;
    }
  });
});
