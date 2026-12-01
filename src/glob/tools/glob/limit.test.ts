/// <reference types="bun-types" />
import { Readable } from 'node:stream';
import { describe, expect, test } from 'bun:test';
import {
  collectMatchedPaths,
  sliceLimit,
} from './runner-output';
import { formatGlobResult } from './format';
import { DEFAULT_GLOB_LIMIT } from './constants';
import type { NormalizedGlobInput } from './types';

function globInput(limit: number): NormalizedGlobInput {
  return {
    pattern: '**/*.txt',
    relativePattern: '**/*.txt',
    requestedPath: '.',
    resolvedPath: '/repo',
    searchPath: '/repo',
    limit,
    sortBy: 'mtime',
    sortOrder: 'desc',
    hidden: true,
    timeoutMs: 80000,
    cwd: '/repo',
    worktree: '/repo',
  };
}

// A readable stream of the given Buffer chunks, in order.
function chunkStream(chunks: Buffer[]): Readable {
  return Readable.from(chunks);
}

async function drain(stream: Readable): Promise<void> {
  for await (const _ of stream) {
    // Consume so the data listeners fire and the stream settles.
  }
}

describe('glob limit (P6 unit)', () => {
  test('DEFAULT_GLOB_LIMIT is 500', () => {
    expect(DEFAULT_GLOB_LIMIT).toBe(500);
  });

  test('sliceLimit caps the result list at input.limit', () => {
    const input = globInput(3);
    const files = ['/a', '/b', '/c', '/d', '/e'];
    expect(sliceLimit(input, files)).toEqual(['/a', '/b', '/c']);
  });

  test('sliceLimit keeps everything when below the limit', () => {
    const input = globInput(500);
    const files = ['/a', '/b'];
    expect(sliceLimit(input, files)).toEqual(['/a', '/b']);
  });

  test('collectMatchedPaths publishes only NUL-terminated records', async () => {
    const input = globInput(500);
    // 'a/b.txt\0' complete, 'c/d.txt' incomplete (no NUL): only the first is
    // published.
    const stream = chunkStream([
      Buffer.from('a/b.txt\0c/d.txt'),
    ]);
    const watched = collectMatchedPaths(input, stream);
    await drain(stream);
    expect(watched.read()).toEqual(['/repo/a/b.txt']);
    watched.stop();
  });

  test('a record split across chunks is reassembled before publishing', async () => {
    const input = globInput(500);
    // Split 'hello.txt' across three chunks; the NUL arrives last.
    const stream = chunkStream([
      Buffer.from('he'),
      Buffer.from('llo.tx'),
      Buffer.from('t\0'),
    ]);
    const watched = collectMatchedPaths(input, stream);
    await drain(stream);
    expect(watched.read()).toEqual(['/repo/hello.txt']);
    watched.stop();
  });

  test('overflow stops collection once the limit is exceeded', async () => {
    const input = globInput(2);
    let overflows = 0;
    const stream = chunkStream([Buffer.from('a\0b\0c\0d\0')]);
    const watched = collectMatchedPaths(input, stream, {
      onOverflow: () => {
        overflows += 1;
      },
    });
    await drain(stream);
    // 4 records for a limit of 2: the third record trips overflow; the
    // fourth chunk is ignored after overflow.
    expect(overflows).toBe(1);
    expect(watched.read()).toEqual(['/repo/a', '/repo/b', '/repo/c']);
    watched.stop();
  });

  test('no stream publishes nothing', () => {
    const input = globInput(500);
    const watched = collectMatchedPaths(input, null);
    expect(watched.read()).toEqual([]);
  });

  test('formatGlobResult reports the truncated note at the limit', () => {
    const input = globInput(2);
    const result = {
      files: ['/a', '/b'],
      count: 2,
      backend: 'rg' as const,
      truncated: true,
      incomplete: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      command: ['rg'],
      cwd: '/repo',
      stderr: '',
    };
    const output = formatGlobResult(input, result);
    expect(output).toContain('/a');
    expect(output).toContain('/b');
    expect(output).toContain(
      '(Results are truncated: reached the 2-result limit.',
    );
  });

  test('formatGlobResult has no truncated note below the limit', () => {
    const input = globInput(500);
    const result = {
      files: ['/a'],
      count: 1,
      backend: 'rg' as const,
      truncated: false,
      incomplete: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      command: ['rg'],
      cwd: '/repo',
      stderr: '',
    };
    const output = formatGlobResult(input, result);
    expect(output).not.toContain('truncated');
    expect(output).toContain('/a');
  });
});

// --- glob sort determinism ------------------------------------------------------

describe('glob sort (P6 unit)', () => {
  test('stream order (rg mtime order) is preserved and capped by the limit', async () => {
    // rg itself orders by mtime (--sort=mtime); in-process we verify that
    // collectMatchedPaths preserves arrival order and sliceLimit caps it,
    // which is the deterministic contract the format layer relies on.
    const input = globInput(2);
    const stream = chunkStream([
      Buffer.from('newest.txt\0older.txt\0oldest.txt\0'),
    ]);
    const watched = collectMatchedPaths(input, stream);
    await drain(stream);
    const capped = sliceLimit(input, watched.read());
    expect(capped).toEqual(['/repo/newest.txt', '/repo/older.txt']);
    watched.stop();
  });
});

// NOTE: the live SIGTERM/SIGKILL deadline behavior (timeout_ms aborting rg,
// escalation from SIGTERM to SIGKILL after the grace period) is verified in
// the P7 live rig pass, not in-process here. The limit + ordering logic above
// is the deterministic core that the deadline wraps.
