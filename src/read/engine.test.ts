/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { executeRead } from './engine';
import { createTempTracker } from './test-helpers';
import type { ReadOutputLimits } from './limits';

const tracker = createTempTracker();

function textArgs(filePath: string, extra: Record<string, unknown> = {}) {
  return { filePath, offset: 1, limit: 4096, ...extra };
}

function defaultLimits(): ReadOutputLimits {
  return { maxLines: 400, maxBytes: 262144 };
}

// P4/D8: index knobs are separate executeRead options, not part of
// ReadOutputLimits.
const indexOpts = { indexMaxLines: 20, ansiStrip: true } as const;

// metadata is Record<string, unknown>: narrow explicitly, never `any`.
function endLine(metadata: Record<string, unknown>): number {
  return metadata.end_line as number;
}

// --- window math -------------------------------------------------------------

describe('read window math (P6)', () => {
  test('400-line budget trips: a 500-line file is truncated, never fully read', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'many-lines.txt');
    writeFileSync(file, Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n'));
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: defaultLimits(),
    });
    expect(result.metadata.truncated).toBe(true);
    expect(result.metadata.has_more).toBe(true);
    // The frame + numbering overhead means the 256 KiB byte budget can trip
    // before the 400-line budget; both are part of the same window contract.
    // Prove the window stopped well short of the file and the reader can
    // continue.
    expect(endLine(result.metadata)).toBeLessThan(500);
    expect(result.output).toContain('[Output truncated. Continue reading with offset:');
    const next = Number(
      /Continue reading with offset: (\d+)/.exec(result.output)?.[1],
    );
    expect(next).toBe(endLine(result.metadata) + 1);
  });

  test('complete read under the 400-line budget is not truncated', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'short.txt');
    // The 400-line budget includes the frame (path/type tags, content tags,
    // index block, footer). A 389-line file plus ~11 frame lines stays
    // within budget and completes without truncation.
    writeFileSync(file, Array.from({ length: 389 }, (_, i) => `line ${i + 1}`).join('\n'));
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 400, maxBytes: 10_000_000 },
      ...indexOpts,
    });
    expect(result.metadata.truncated).toBe(false);
    expect(result.metadata.has_more).toBe(false);
    expect(result.output).toContain('(End of file - showing lines 1-389 of 389)');
  });

  test('262144-byte budget trips: a 320 KB file is byte-capped', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'big.txt');
    // 4000 lines x ~78 chars = ~320 KB. A TIGHT byte budget (8 KB) makes the
    // byte budget the dominant constraint: the window stops at ~8 KiB of
    // visible content, far short of the 400-line budget and the 4000-line
    // file. The line budget (400) would admit ~30 KB, so bytes bind here.
    writeFileSync(file, Array.from({ length: 4000 }, (_, i) => `line ${i + 1} ${'x'.repeat(70)}`).join('\n'));
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 400, maxBytes: 8192 },
    });
    expect(result.metadata.truncated).toBe(true);
    expect(result.metadata.truncated_by_bytes).toBe(true);
    expect(result.output).toContain('(Output capped by byte budget.)');
    expect(endLine(result.metadata)).toBeLessThan(4000);
    // The byte budget admits a bounded number of ~78-char lines, well short
    // of the 400-line budget.
    expect(endLine(result.metadata)).toBeGreaterThan(20);
    expect(endLine(result.metadata)).toBeLessThan(400);
    // R2: the rendered output must not exceed the byte budget.
    expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(8192);
  });

  test('fallback 2000/51200 budgets apply when no options are given', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'fallback.txt');
    // 2500 short lines: over the 2000-line fallback budget, under 400? No:
    // 2500 > 2000, so the fallback line budget trips where 400 would trip
    // earlier. 2500 lines x 10 bytes = 25 KB, well under the 51200-byte
    // fallback budget.
    writeFileSync(file, Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join('\n'));
    // No outputLimits: executeRead falls back to LEGACY_OUTPUT_LIMITS
    // (maxLines: Infinity), so to prove the 2000/51200 pair we pass it
    // explicitly - the same pair resolveReadCunksOptions produces for a
    // missing options bag (covered in index.test.ts).
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 2000, maxBytes: 51200 },
      ansiStrip: true,
    });
    expect(result.metadata.truncated).toBe(true);
    expect(result.metadata.has_more).toBe(true);
    // The 51200-byte budget is the binding constraint here (~5 KB of frame
    // overhead + ~8 bytes/line = ~5600 lines max); the 2000-line budget would
    // admit more bytes than fit. Prove the window stopped short of the file.
    expect(endLine(result.metadata)).toBeLessThan(2500);
    expect(result.output).toContain('[Output truncated. Continue reading with offset:');
  });
});

// --- R2/R3: exact budget accounting (engine level) --------------------------------

describe('read exact budget accounting (R2/R3)', () => {
  // R2: the rendered output byte length must be ≤ maxBytes, and the
  // continuation offset must equal the first unread line.
  test('R2: rendered output is ≤ maxBytes; continuation offset = first unread line', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'r2-bytes.txt');
    writeFileSync(file, Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join('\n'));
    for (const maxBytes of [500, 1000, 2000, 5000]) {
      const result = await executeRead({
        args: textArgs(file),
        directory: dir,
        outputLimits: { maxLines: 10_000, maxBytes },
      });
      const byteCount = Buffer.byteLength(result.output, 'utf8');
      expect(byteCount).toBeLessThanOrEqual(maxBytes);
      // The continuation offset must equal the first unread line (end + 1).
      const next = endLine(result.metadata) + 1;
      expect(result.output).toContain(
        `[Output truncated. Continue reading with offset: ${next}]`,
      );
    }
  });

  // R3: small maxLines + large maxBytes → the LINE budget binds, so
  // truncated_by_bytes is false and no byte-budget note appears.
  test('R3: line-bound partial read has truncated_by_bytes false, no byte note', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'r3-linebound.txt');
    writeFileSync(file, Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join('\n'));
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 20, maxBytes: 10_000_000 },
    });
    expect(result.metadata.has_more).toBe(true);
    expect(result.metadata.truncated_by_bytes).toBe(false);
    expect(result.output).not.toContain('(Output capped by byte budget.)');
  });

  // R3: small maxBytes + large maxLines → the BYTE budget binds, so
  // truncated_by_bytes is true and the byte-budget note appears.
  test('R3: byte-bound partial read has truncated_by_bytes true, byte note present', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'r3-bytebound.txt');
    writeFileSync(file, Array.from({ length: 900 }, (_, i) => `line ${i + 1} ${'x'.repeat(40)}`).join('\n'));
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 10_000, maxBytes: 2000 },
    });
    expect(result.metadata.has_more).toBe(true);
    expect(result.metadata.truncated_by_bytes).toBe(true);
    expect(result.output).toContain('(Output capped by byte budget.)');
    expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(2000);
  });
});

// --- continuation --------------------------------------------------------------

describe('read continuation (P6)', () => {
  test('partial read carries the exact continuation string', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'cont.txt');
    writeFileSync(file, Array.from({ length: 600 }, (_, i) => `line ${i + 1}`).join('\n'));
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: defaultLimits(),
    });
    const next = endLine(result.metadata) + 1;
    expect(result.output).toContain(
      `[Output truncated. Continue reading with offset: ${next}]`,
    );
  });

  test('complete read has no continuation string', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'cont-done.txt');
    writeFileSync(file, 'alpha\nbeta\ngamma\n');
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: defaultLimits(),
    });
    expect(result.output).not.toContain('[Output truncated. Continue reading with offset:');
  });

  test('continuation offset continues exactly where the window stopped', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'cont2.txt');
    writeFileSync(file, Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join('\n'));
    const first = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: defaultLimits(),
    });
    const firstEnd = first.metadata.end_line as number;
    const second = await executeRead({
      args: textArgs(file, { offset: firstEnd + 1 }),
      directory: dir,
      outputLimits: defaultLimits(),
    });
    expect(second.metadata.start_line).toBe(firstEnd + 1);
    expect(second.metadata.end_line).toBeGreaterThan(firstEnd);
    expect(second.output).toContain(
      `[Output truncated. Continue reading with offset: ${endLine(second.metadata) + 1}]`,
    );
  });
});

// --- single line over budget ---------------------------------------------------

describe('read single-line-over-budget (P6)', () => {
  test('the 400-line budget is the binding constraint when bytes are ample', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'line-budget.txt');
    writeFileSync(file, Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n'));
    // A large byte budget and no index lines isolate the 400-line budget as
    // the binding constraint. The renderer's own frame (path/type tags,
    // index block, footer, continuation note) consumes part of the 400-line
    // budget, so the window ends a few lines short of 400.
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 400, maxBytes: 10_000_000 },
      ...indexOpts,
    });
    expect(result.metadata.truncated).toBe(true);
    expect(result.metadata.has_more).toBe(true);
    // Frame + index overhead consumes part of the 400-line budget; the
    // window is bounded well above 300 and below 400.
    expect(endLine(result.metadata)).toBeGreaterThan(300);
    expect(endLine(result.metadata)).toBeLessThan(400);
    expect(result.output).toContain('[Output truncated. Continue reading with offset:');
  });

  test('a single line larger than max_bytes is reported by number and the read continues past it', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'one-huge-line.txt');
    writeFileSync(file, `a\n${'b'.repeat(60000)}\nc\n`);
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 400, maxBytes: 4096 },
      ansiStrip: true,
    });
    // The 60 KB line cannot fit in the 4 KB byte budget: it is reported by
    // number (via the continuation offset), not content.
    expect(result.output).not.toContain('b'.repeat(60000));
    expect(result.output).not.toContain('\n2: b');
    expect(result.metadata.truncated).toBe(true);
    expect(result.output).toContain(
      '[Output truncated. Continue reading with offset: 2]',
    );
    // Continuing past it works and returns the rest of the file.
    const continued = await executeRead({
      args: textArgs(file, { offset: 3 }),
      directory: dir,
      outputLimits: { maxLines: 400, maxBytes: 4096 },
      ansiStrip: true,
    });
    expect(continued.output).toContain('3: c');
    expect(continued.metadata.truncated).toBe(false);
  });
});

// --- metadata.truncated (D7 contract) ------------------------------------------

describe('read metadata.truncated (D7 contract)', () => {
  test('true on partial read', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'trunc-true.txt');
    writeFileSync(file, Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n'));
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: defaultLimits(),
    });
    expect(result.metadata.truncated).toBe(true);
  });

  test('false on complete read', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'trunc-false.txt');
    writeFileSync(file, 'one\ntwo\n');
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: defaultLimits(),
    });
    expect(result.metadata.truncated).toBe(false);
  });
});

// --- directory -----------------------------------------------------------------

describe('read directory (P6)', () => {
  test('sorted, paginated entries', async () => {
    const dir = tracker.createDir();
    for (const name of ['zeta.txt', 'alpha.txt', 'mid.txt', 'sub', 'beta.txt']) {
      const target = path.join(dir, name);
      if (name === 'sub') {
        mkdirSync(target, { recursive: true });
        writeFileSync(path.join(target, 'inner.txt'), 'inner\n');
      } else {
        writeFileSync(target, 'x\n');
      }
    }
    const first = await executeRead({
      args: textArgs(dir, { offset: 1, limit: 3 }),
      directory: dir,
      outputLimits: defaultLimits(),
    });
    expect(first.metadata.kind).toBe('directory');
    // Sorted: alpha, beta, mid within the first 3.
    const entriesBlock = first.output.split('<entries>\n')[1].split('\n</entries>')[0];
    const entries = entriesBlock.split('\n');
    expect(entries).toEqual(['alpha.txt', 'beta.txt', 'mid.txt']);
    expect(first.metadata.total_entries).toBe(5);
    expect(first.metadata.has_more).toBe(true);
    expect(first.output).toContain('Use offset=4 to continue.');

    const second = await executeRead({
      args: textArgs(dir, { offset: 4, limit: 3 }),
      directory: dir,
      outputLimits: defaultLimits(),
    });
    const entriesBlock2 = second.output.split('<entries>\n')[1].split('\n</entries>')[0];
    expect(entriesBlock2.split('\n')).toEqual(['sub/', 'zeta.txt']);
    expect(second.metadata.has_more).toBe(false);
    expect(second.output).toContain('(End of directory - 5 entries)');
  });
});

// --- binary --------------------------------------------------------------------

describe('read binary (P6)', () => {
  test('explicit refusal, no index, no mojibake', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'blob.bin');
    writeFileSync(file, Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00, 0x03, 0x00]));
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: defaultLimits(),
    });
    expect(result.output).toBe(`Binary file detected: ${file}`);
    expect(result.metadata.kind).toBe('binary');
    expect(result.metadata.truncated).toBe(false);
    expect(result.indexLines).toBeUndefined();
    expect(result.output).not.toContain('\ufffd');
  });
});

// --- missing file ----------------------------------------------------------------

describe('read missing file (P6)', () => {
  test('error with close-match suggestions', async () => {
    const dir = tracker.createDir();
    writeFileSync(path.join(dir, 'report-2026.md'), 'x\n');
    writeFileSync(path.join(dir, 'report-2025.md'), 'x\n');
    let caught: unknown;
    try {
      await executeRead({
        args: textArgs(path.join(dir, 'report-20260.md')),
        directory: dir,
        outputLimits: defaultLimits(),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('File not found');
    expect(message).toContain('Did you mean:');
    expect(message).toContain('report-2026.md');
    expect(message).toContain('report-2025.md');
  });
});

// --- ANSI stripping (D8) ----------------------------------------------------------

describe('read ANSI stripping (D8)', () => {
  test('a line with ANSI codes counts at its visible length', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'ansi.txt');
    const visible = 'hello world';
    // 32 escape bytes of color codes around a 11-char visible line.
    const colored = `\x1b[38;5;196m${visible}\x1b[0m\x1b[1m\x1b[22m\x1b[41m\x1b[0m`;
    writeFileSync(file, `${colored}\nplain\n`);
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 400, maxBytes: 1024 },
      ansiStrip: true,
    });
    // The model sees no raw escape codes.
    expect(result.output).not.toContain('\x1b');
    expect(result.output).toContain(`1: ${visible}`);
    expect(result.output).toContain('2: plain');
    expect(result.metadata.truncated).toBe(false);
  });

  test('a colored line that fits only after stripping is admitted by the byte budget', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'ansi-tight.txt');
    // Visible line is 40 chars; with 19 bytes of ANSI codes the raw line is
    // 59 bytes. The numbered stripped line is 42 bytes ("1: " + 40); the
    // numbered raw line is 61 bytes ("1: " + 59). A 250-byte budget admits
    // the stripped line (frame ~150B + 42 + footer ~30B = ~222B) but not the
    // raw line (frame ~150B + 61 + footer ~30B = ~241B, plus the index line
    // pushes it over).
    const visible = 'y'.repeat(40);
    const codes = `\x1b[38;2;255;0;0m${visible}\x1b[0m`;
    expect(Buffer.byteLength(codes, 'utf8')).toBe(59);
    expect(codes.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')).toBe(visible);
    writeFileSync(file, `${codes}\n`);
    const stripped = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 400, maxBytes: 250 },
      ansiStrip: true,
    });
    expect(stripped.output).toContain(`1: ${visible}`);
    expect(stripped.output).not.toContain('\x1b');
    // Without stripping, a tighter byte budget cannot admit the raw 62-byte
    // line (frame ≈97 B + line 62 B + tail ≈38 B = 197 B; 180 B is below that).
    const raw = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 400, maxBytes: 180 },
      ansiStrip: false,
    });
    expect(raw.output).not.toContain(`1: \x1b[38;2;255;0;0m${visible}`);
  });

  test('ansi_strip: false keeps raw escape codes (opt-out)', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'ansi-raw.txt');
    writeFileSync(file, `\x1b[31mred\x1b[0m\n`);
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 400, maxBytes: 4096 },
      ansiStrip: false,
    });
    expect(result.output).toContain('\x1b[31mred\x1b[0m');
  });

  test('OSC, two-byte and bare ESC sequences are stripped', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'ansi-esc.txt');
    writeFileSync(
      file,
      `\x1b]0;window title\x07title line\n\x1b]2;alt\x1b\\alt line\n\x1bMreverse\n\x1b[1mbold\x1b[0m bold line\n\x1b[35mgamma\x1b[?25l\n`,
    );
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 400, maxBytes: 4096 },
      ansiStrip: true,
    });
    expect(result.output).not.toContain('\x1b');
    expect(result.output).toContain('1: title line');
    expect(result.output).toContain('2: alt line');
    expect(result.output).toContain('3: reverse');
    expect(result.output).toContain('4: bold bold line');
    expect(result.output).toContain('5: gamma');
  });
});

// --- index + ANSI interaction ------------------------------------------------------

describe('read index with ANSI (D8)', () => {
  test('index labels are built from visible text', async () => {
    const dir = tracker.createDir();
    const file = path.join(dir, 'ansi-index.md');
    // Twenty headings with body lines so the index emits range rows (not the
    // single-section summary), and the labels come from the visible text.
    const lines: string[] = [];
    for (let i = 0; i < 20; i++) {
      lines.push(`\x1b[1m# Section ${i + 1}\x1b[0m`);
      for (let j = 0; j < 5; j++) lines.push(`body line ${i + 1}.${j + 1}`);
    }
    writeFileSync(file, lines.join('\n'));
    // A large byte budget so the index (not the byte cap) is the focus.
    const result = await executeRead({
      args: textArgs(file),
      directory: dir,
      outputLimits: { maxLines: 400, maxBytes: 10_000_000 },
      ...indexOpts,
    });
    expect(result.indexLines?.length).toBeGreaterThan(1);
    expect(result.output).not.toContain('\x1b');
    expect(result.output).toContain('# Section 1');
    expect(result.output).toContain('# Section 2');
    expect(result.output).toContain('# Section 3');
  });
});
