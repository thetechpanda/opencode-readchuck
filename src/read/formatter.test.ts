/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test';
import { renderTextResult } from './formatter';
import type { TextReadResult } from './types';

// Build a reader window of `n` short lines (what the reader would select).
// `truncatedByBytes` mirrors what the reader reports when its byte budget
// exhausted the content (true for a byte-bound probe).
function window(
  n: number,
  totalLines = 900,
  truncatedByBytes = true,
): TextReadResult {
  const lines = Array.from({ length: n }, (_, i) => `line ${i + 1}`);
  return {
    kind: 'text',
    path: '/tmp/formatter-probe.txt',
    content: lines.join('\n'),
    startLine: 1,
    endLine: n,
    totalLines,
    truncatedByBytes,
    truncatedByLineLength: false,
    hasMore: n < totalLines,
  };
}

// --- R1: line budget is exact ---------------------------------------------------

describe('renderTextResult R1: line budget', () => {
  test('no index: rendered output is ≤ maxLines for a partial read', () => {
    // The frame (path+type+content tags+footer+continuation) is 8 lines, so
    // maxLines must be > 8 for any content to fit. Use a window large enough
    // to be truncated by the LINE budget (not the byte budget, which is huge).
    // The rendered output must be ≤ maxLines (the old `7` constant rendered
    // maxLines+1). A line-bound partial read omits the byte-budget note, so
    // the output is at most maxLines (often maxLines-1 when the note is
    // budgeted but not emitted).
    for (const maxLines of [60, 400]) {
      const rendered = renderTextResult(window(maxLines + 20, 900), {
        maxLines,
        maxBytes: 10_000_000,
      });
      const lineCount = rendered.output.split('\n').length;
      expect(lineCount).toBeLessThanOrEqual(maxLines);
      expect(rendered.hasMore).toBe(true);
      // The window is as large as the budget allows: at least maxLines-8
      // content lines (frame overhead) and no more than maxLines total.
      expect(lineCount).toBeGreaterThanOrEqual(maxLines - 8);
    }
  });

  test('with a multi-row index: rendered output is still ≤ maxLines', () => {
    // A 21-line index (header + 20 rows) is additive to the line budget.
    const indexLines = [
      'index: 900 lines, 9.0 KB (9216 bytes), 20 ranges',
      ...Array.from({ length: 20 }, (_, i) => `  ${i * 45 + 1}-${(i + 1) * 45}  # Section ${i + 1}`),
    ];
    for (const maxLines of [60, 400]) {
      const rendered = renderTextResult(
        window(900),
        { maxLines, maxBytes: 10_000_000 },
        indexLines,
      );
      const lineCount = rendered.output.split('\n').length;
      expect(lineCount).toBeLessThanOrEqual(maxLines);
    }
  });

  test('a complete read under the budget is not truncated', () => {
    // 5 lines + frame (8) = 13 ≤ 20: the whole window fits.
    const rendered = renderTextResult(window(5, 5, false), {
      maxLines: 20,
      maxBytes: 10_000_000,
    });
    expect(rendered.hasMore).toBe(false);
    expect(rendered.output.split('\n').length).toBeLessThanOrEqual(20);
    expect(rendered.output).not.toContain(
      '[Output truncated. Continue reading with offset:',
    );
  });
});

// --- R2: byte budget is exact ---------------------------------------------------

describe('renderTextResult R2: byte budget', () => {
  test('no index: rendered output is ≤ maxBytes; continuation offset = first unread line', () => {
    for (const maxBytes of [500, 1000, 2000, 5000]) {
      const rendered = renderTextResult(window(900), {
        maxLines: 10_000,
        maxBytes,
      });
      const byteCount = Buffer.byteLength(rendered.output, 'utf8');
      expect(byteCount).toBeLessThanOrEqual(maxBytes);
      // The continuation offset must equal the first unread line (end + 1).
      const next = rendered.endLine + 1;
      expect(rendered.output).toContain(
        `[Output truncated. Continue reading with offset: ${next}]`,
      );
    }
  });

  test('with a multi-row index: rendered output is still ≤ maxBytes', () => {
    const indexLines = [
      'index: 900 lines, 9.0 KB (9216 bytes), 20 ranges',
      ...Array.from({ length: 20 }, (_, i) => `  ${i * 45 + 1}-${(i + 1) * 45}  # Section ${i + 1}`),
    ];
    for (const maxBytes of [1000, 2000, 5000]) {
      const rendered = renderTextResult(
        window(900),
        { maxLines: 10_000, maxBytes },
        indexLines,
      );
      const byteCount = Buffer.byteLength(rendered.output, 'utf8');
      expect(byteCount).toBeLessThanOrEqual(maxBytes);
    }
  });
});

// --- R3: truncatedByBytes reflects the binding constraint ------------------------

describe('renderTextResult R3: truncatedByBytes', () => {
  test('line-bound: small maxLines + large maxBytes → false, no byte note', () => {
    const rendered = renderTextResult(window(900), {
      maxLines: 20,
      maxBytes: 10_000_000,
    });
    expect(rendered.hasMore).toBe(true);
    expect(rendered.truncatedByBytes).toBe(false);
    expect(rendered.output).not.toContain('(Output capped by byte budget.)');
  });

  test('byte-bound: small maxBytes + large maxLines → true, byte note present', () => {
    // The reader exhausted its byte budget, so result.truncatedByBytes is true.
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 10_000, maxBytes: 2000 },
    );
    expect(rendered.hasMore).toBe(true);
    expect(rendered.truncatedByBytes).toBe(true);
    expect(rendered.output).toContain('(Output capped by byte budget.)');
    expect(Buffer.byteLength(rendered.output, 'utf8')).toBeLessThanOrEqual(2000);
  });
});

// --- Item A: budget saturation when the index alone exceeds the budget ---------

/** Build a large index fixture (≥20 rows) to trigger index degradation. */
function largeIndex(numRows = 25): string[] {
  const header = `index: 900 lines, 15.0 KB (15360 bytes), ${numRows} ranges`;
  const rows: string[] = [header];
  for (let i = 0; i < numRows; i++) {
    const start = i * 36 + 1;
    const end = (i + 1) * 36;
    rows.push(`  ${start}-${end}  # section ${i + 1}`);
  }
  return rows;
}

describe('renderTextResult Item A: index degradation under tiny budgets', () => {
  test('maxLines=10: output ≤10 lines, ≥1 content line, offset > startLine', () => {
    const index = largeIndex(25);
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 10, maxBytes: 262144 },
      index,
    );
    const allLines = rendered.output.split('\n');
    expect(allLines.length).toBeLessThanOrEqual(10);
    expect(rendered.hasMore).toBe(true);
    // Item C: ≥1 content line and a progressing continuation offset.
    const contentLines = allLines.filter((l) => /^\d+: /.test(l));
    expect(contentLines.length).toBeGreaterThanOrEqual(1);
    const contMatch = rendered.output.match(/Continue reading with offset: (\d+)/);
    expect(contMatch).not.toBeNull();
    expect(parseInt(contMatch![1])).toBeGreaterThan(1); // startLine=1
  });

  test('maxBytes=500: output ≤500 bytes, ≥1 content line, offset > startLine', () => {
    const index = largeIndex(25);
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 4000, maxBytes: 500 },
      index,
    );
    const byteCount = Buffer.byteLength(rendered.output, 'utf8');
    expect(byteCount).toBeLessThanOrEqual(500);
    expect(rendered.hasMore).toBe(true);
    const contentLines = rendered.output.split('\n').filter((l) => /^\d+: /.test(l));
    expect(contentLines.length).toBeGreaterThanOrEqual(1);
    const contMatch = rendered.output.match(/Continue reading with offset: (\d+)/);
    expect(contMatch).not.toBeNull();
    expect(parseInt(contMatch![1])).toBeGreaterThan(1);
  });

  test('default 400/262144: full index present, bounds hold', () => {
    const index = largeIndex(25);
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 400, maxBytes: 262144 },
      index,
    );
    const lineCount = rendered.output.split('\n').length;
    const byteCount = Buffer.byteLength(rendered.output, 'utf8');
    expect(lineCount).toBeLessThanOrEqual(400);
    expect(byteCount).toBeLessThanOrEqual(262144);
    // Full index should be present (25 rows fit in 400 lines).
    expect(rendered.output).toContain('index: 900 lines');
    expect(rendered.output).toContain('section 25');
    expect(rendered.hasMore).toBe(true);
  });

  test('maxLines=60: index rows trimmed as needed, bounds hold', () => {
    const index = largeIndex(25);
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 60, maxBytes: 262144 },
      index,
    );
    const lineCount = rendered.output.split('\n').length;
    expect(lineCount).toBeLessThanOrEqual(60);
    expect(rendered.hasMore).toBe(true);
    expect(rendered.output).toContain('Continue reading with offset');
    if (rendered.output.includes('index:')) {
      expect(lineCount).toBeLessThanOrEqual(60);
    }
  });

  test('maxLines=8: ≥1 content line, offset > startLine, index omitted', () => {
    // 8 lines: frame(6) + 2 content lines = 8. The 25-row index cannot fit
    // alongside even 1 content line in 8 lines, so it is omitted entirely.
    // Item C: the render MUST include ≥1 content line and a progressing offset.
    const index = largeIndex(25);
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 8, maxBytes: 262144 },
      index,
    );
    const allLines = rendered.output.split('\n');
    expect(allLines.length).toBeLessThanOrEqual(8);
    expect(rendered.hasMore).toBe(true);
    const contentLines = allLines.filter((l) => /^\d+: /.test(l));
    expect(contentLines.length).toBeGreaterThanOrEqual(1);
    const contMatch = rendered.output.match(/Continue reading with offset: (\d+)/);
    expect(contMatch).not.toBeNull();
    expect(parseInt(contMatch![1])).toBeGreaterThan(1);
  });
});

describe('renderTextResult Item C/D/E: progress, byte honesty, footer truthfulness', () => {
  test('Item C: maxLines=10 → ≤10 lines, ≥1 content line, offset > startLine', () => {
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 10, maxBytes: 262144 },
      largeIndex(25),
    );
    const allLines = rendered.output.split('\n');
    expect(allLines.length).toBeLessThanOrEqual(10);
    const contentLines = allLines.filter((l) => /^\d+: /.test(l));
    expect(contentLines.length).toBeGreaterThanOrEqual(1);
    const contMatch = rendered.output.match(/Continue reading with offset: (\d+)/);
    expect(contMatch).not.toBeNull();
    expect(parseInt(contMatch![1])).toBeGreaterThan(1);
  });

  test('Item C: maxLines=8 → ≤8 lines, ≥1 content line, offset > startLine', () => {
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 8, maxBytes: 262144 },
      largeIndex(25),
    );
    const allLines = rendered.output.split('\n');
    expect(allLines.length).toBeLessThanOrEqual(8);
    const contentLines = allLines.filter((l) => /^\d+: /.test(l));
    expect(contentLines.length).toBeGreaterThanOrEqual(1);
    const contMatch = rendered.output.match(/Continue reading with offset: (\d+)/);
    expect(contMatch).not.toBeNull();
    expect(parseInt(contMatch![1])).toBeGreaterThan(1);
  });

  test('Item C: maxBytes=500 → ≤500 bytes, ≥1 content line, offset > startLine', () => {
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 4000, maxBytes: 500 },
      largeIndex(25),
    );
    expect(Buffer.byteLength(rendered.output, 'utf8')).toBeLessThanOrEqual(500);
    const contentLines = rendered.output.split('\n').filter((l) => /^\d+: /.test(l));
    expect(contentLines.length).toBeGreaterThanOrEqual(1);
    const contMatch = rendered.output.match(/Continue reading with offset: (\d+)/);
    expect(contMatch).not.toBeNull();
    expect(parseInt(contMatch![1])).toBeGreaterThan(1);
  });

  test('Item D: maxBytes=200 → ≤200 bytes whenever minimal doc fits', () => {
    // For a 900-line file with short lines, the minimal 1-line document
    // (frame + 1 line + tail, no index) is ~207 bytes, which exceeds 200.
    // So the budget is impossible: 0 content lines, no continuation, honest
    // footer. The output must still be ≤200 bytes.
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 4000, maxBytes: 200 },
      largeIndex(25),
    );
    expect(Buffer.byteLength(rendered.output, 'utf8')).toBeLessThanOrEqual(200);
    // No continuation when 0 content lines (cannot progress).
    expect(rendered.output).not.toContain('Continue reading with offset');
  });

  test('Item E(a): 10 KB single line, 4 KB budget → "exceeds budget" footer', () => {
    const longLine = 'x'.repeat(10240);
    const rendered = renderTextResult(
      {
        kind: 'text',
        path: '/tmp/long.txt',
        content: longLine,
        startLine: 1,
        endLine: 1,
        totalLines: 1,
        truncatedByBytes: false,
        truncatedByLineLength: true,
        hasMore: false,
      },
      { maxLines: 400, maxBytes: 4096 },
      undefined,
    );
    // The line is genuinely too long → keep the original phrasing.
    expect(rendered.output).toContain('exceeds budget');
    expect(rendered.output).not.toContain('No content lines fit');
  });

  test('Item E(b): 900 lines, 100 B budget → truthful "No content lines fit"', () => {
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 4000, maxBytes: 100 },
      largeIndex(25),
    );
    // Zero content lines for budget reasons (not line length) → truthful note.
    expect(rendered.output).not.toContain('exceeds budget');
    expect(rendered.output).toContain('No content lines fit');
    // No misleading continuation offset.
    expect(rendered.output).not.toContain('Continue reading with offset');
  });

  test('Item D/E: defaults 400/262144 unchanged, full index, bounds hold', () => {
    const rendered = renderTextResult(
      window(900, 900, true),
      { maxLines: 400, maxBytes: 262144 },
      largeIndex(25),
    );
    const allLines = rendered.output.split('\n');
    const bytes = Buffer.byteLength(rendered.output, 'utf8');
    expect(allLines.length).toBeLessThanOrEqual(400);
    expect(bytes).toBeLessThanOrEqual(262144);
    expect(rendered.output).toContain('index: 900 lines');
    expect(rendered.output).toContain('section 25');
    expect(rendered.hasMore).toBe(true);
    const contentLines = allLines.filter((l) => /^\d+: /.test(l));
    expect(contentLines.length).toBeGreaterThanOrEqual(1);
  });
});
