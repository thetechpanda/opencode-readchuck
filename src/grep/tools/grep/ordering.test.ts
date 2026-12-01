/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test';
import {
  comparePathBytes,
  sortFiles,
} from './fallback-results';
import {
  countVisibleMatches,
  trimFilesToLineLimit,
  finalizeMtimeContentResult,
} from './result-utils';
import { createFileMatch } from './result-utils';
import type { GrepFileMatch, NormalizedGrepInput } from './types';

function fileMatch(
  absolutePath: string,
  matches: Array<{ lineNumber: number; text: string }> = [],
): GrepFileMatch {
  const file = createFileMatch({ file: absolutePath, absolutePath });
  file.matches = matches.map((m) => ({
    lineNumber: m.lineNumber,
    lineText: m.text,
    submatches: [m.text],
    before: [],
    after: [],
  }));
  file.matchCount = matches.length;
  return file;
}

function contentInput(maxResults: number): NormalizedGrepInput {
  return {
    pattern: 'x',
    requestedPath: '.',
    resolvedPath: '/repo',
    searchPath: '/repo',
    outputMode: 'content',
    caseSensitive: true,
    smartCase: false,
    wordRegexp: false,
    context: 0,
    beforeContext: 0,
    afterContext: 0,
    maxResults,
    timeoutMs: 1000,
    hidden: true,
    followSymlinks: false,
    fixedStrings: false,
    invertMatch: false,
    multiline: false,
    multilineDotall: false,
    pcre2: false,
    fileTypes: [],
    excludeFileTypes: [],
    sortBy: 'path',
    sortOrder: 'asc',
    cwd: '/repo',
    worktree: '/repo',
  } as unknown as NormalizedGrepInput;
}

// --- deterministic ordering: mtime, then raw path bytes -----------------------

describe('grep ordering (P6 unit)', () => {
  test('sortFiles orders by raw path bytes ascending (not locale)', () => {
    const files = [
      fileMatch('/repo/package.json'),
      fileMatch('/repo/README.md'),
      fileMatch('/repo/src/a.ts'),
      fileMatch('/repo/README2.md'),
    ];
    const sorted = sortFiles(files, { sortBy: 'path', sortOrder: 'asc' });
    expect(sorted.map((f) => f.absolutePath)).toEqual([
      '/repo/README.md',
      '/repo/README2.md',
      '/repo/package.json',
      '/repo/src/a.ts',
    ]);
  });

  test('sortFiles desc reverses the byte order', () => {
    const files = [
      fileMatch('/repo/a'),
      fileMatch('/repo/B'),
      fileMatch('/repo/1'),
    ];
    const sorted = sortFiles(files, { sortBy: 'path', sortOrder: 'desc' });
    // ASCII: 'B'(0x42) < 'a'(0x61); digits sort before letters.
    expect(sorted.map((f) => f.absolutePath)).toEqual([
      '/repo/a',
      '/repo/B',
      '/repo/1',
    ]);
  });

  test('sortBy none leaves order untouched (rg pre-sort preserved)', () => {
    const files = [
      fileMatch('/repo/b'),
      fileMatch('/repo/a'),
    ];
    const sorted = sortFiles(files, { sortBy: 'none', sortOrder: 'asc' });
    expect(sorted.map((f) => f.absolutePath)).toEqual(['/repo/b', '/repo/a']);
  });

  test('comparePathBytes is a strict total order on path bytes', () => {
    const a = fileMatch('/repo/a');
    const b = fileMatch('/repo/b');
    const c = fileMatch('/repo/a');
    expect(comparePathBytes(a, b)).toBeLessThan(0);
    expect(comparePathBytes(b, a)).toBeGreaterThan(0);
    expect(comparePathBytes(a, c)).toBe(0);
  });

  test('non-UTF8 paths sort by their raw base64 pathKey bytes', () => {
    const decoded = Buffer.from([0x61, 0xff, 0x62]); // "a<0xff>b"
    const a = fileMatch('a', []);
    a.pathKey = `bytes:base64:${decoded.toString('base64')}`;
    const b = fileMatch('z', []);
    b.pathKey = 'bytes:base64:' + Buffer.from([0x7a]).toString('base64');
    // 0x61 < 0x7a regardless of the undecodable middle byte.
    expect(comparePathBytes(a, b)).toBeLessThan(0);
  });
});

// --- max_results respected -----------------------------------------------------

describe('grep max_results (P6 unit)', () => {
  test('trimFilesToLineLimit keeps exactly maxResults matches', () => {
    const files = [
      fileMatch('/repo/f1', [
        { lineNumber: 1, text: 'x' },
        { lineNumber: 2, text: 'x' },
      ]),
      fileMatch('/repo/f2', [
        { lineNumber: 1, text: 'x' },
        { lineNumber: 2, text: 'x' },
        { lineNumber: 3, text: 'x' },
      ]),
    ];
    const trimmed = trimFilesToLineLimit(files, 3);
    expect(countVisibleMatches(trimmed)).toBe(3);
    expect(trimmed[0].matches.length).toBe(2);
    expect(trimmed[1].matches.length).toBe(1);
    expect(trimmed[1].matchCount).toBe(1);
  });

  test('trimFilesToLineLimit stops at the file boundary when the limit lands mid-file', () => {
    const files = [
      fileMatch('/repo/f1', [
        { lineNumber: 1, text: 'x' },
        { lineNumber: 2, text: 'x' },
      ]),
      fileMatch('/repo/f2', [
        { lineNumber: 1, text: 'x' },
        { lineNumber: 2, text: 'x' },
      ]),
      fileMatch('/repo/f3', [{ lineNumber: 1, text: 'x' }]),
    ];
    const trimmed = trimFilesToLineLimit(files, 2);
    expect(trimmed).toHaveLength(1);
    expect(countVisibleMatches(trimmed)).toBe(2);
  });

  test('finalizeMtimeContentResult trims to maxResults and flags limitReached', () => {
    const input = contentInput(2);
    const files = [
      fileMatch('/repo/f1', [
        { lineNumber: 1, text: 'x' },
        { lineNumber: 2, text: 'x' },
        { lineNumber: 3, text: 'x' },
      ]),
      fileMatch('/repo/f2', [{ lineNumber: 1, text: 'x' }]),
    ];
    const base = {
      files: [],
      totalMatches: 0,
      totalFiles: 0,
      outputMode: 'content' as const,
      matchKind: 'match' as const,
      truncated: false,
      limitReached: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      retryCount: 0,
      command: ['rg'],
      cwd: '/repo',
      stderr: '',
      warnings: [],
    };
    const result = finalizeMtimeContentResult(input, files, base, false);
    expect(countVisibleMatches(result.files)).toBe(2);
    expect(result.totalMatches).toBe(2);
    expect(result.limitReached).toBe(true);
    expect(result.truncated).toBe(true);
  });

  test('finalizeMtimeContentResult below the limit is not truncated', () => {
    const input = contentInput(10);
    const files = [
      fileMatch('/repo/f1', [
        { lineNumber: 1, text: 'x' },
        { lineNumber: 2, text: 'x' },
      ]),
    ];
    const base = {
      files: [],
      totalMatches: 0,
      totalFiles: 0,
      outputMode: 'content' as const,
      matchKind: 'match' as const,
      truncated: false,
      limitReached: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      retryCount: 0,
      command: ['rg'],
      cwd: '/repo',
      stderr: '',
      warnings: [],
    };
    const result = finalizeMtimeContentResult(input, files, base, false);
    expect(countVisibleMatches(result.files)).toBe(2);
    expect(result.limitReached).toBe(false);
    expect(result.truncated).toBe(false);
  });
});

// NOTE: the live SIGTERM/SIGKILL deadline behavior (timeout_ms aborting rg,
// escalation from SIGTERM to SIGKILL after the grace period) is verified in
// the P7 live rig pass, not in-process here. The ordering + limit logic above
// is the deterministic core that the deadline wraps.
