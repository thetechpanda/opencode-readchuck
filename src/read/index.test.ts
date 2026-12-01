import { describe, expect, test } from 'bun:test';
import {
  buildIndex,
  buildIndexFromHandle,
  INDEX_MAX_LINES_DEFAULT,
} from './index';
import { stripAnsi } from './limits';

// --- helpers ---------------------------------------------------------------

/** Build lines for a markdown fixture with the given heading texts. */
function markdownFixtures(headingTexts: string[]): string[] {
  const lines: string[] = [];
  for (const heading of headingTexts) {
    lines.push(`# ${heading}`);
    lines.push('Some body text under the heading.');
    lines.push('');
  }
  return lines;
}

/** Parse the range rows out of an index output. */
function parseRanges(indexLines: string[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const line of indexLines) {
    const match = /^  (\d+)-(\d+)\s+#/.exec(line);
    if (match) {
      ranges.push([Number(match[1]), Number(match[2])]);
    }
  }
  return ranges;
}

/** Assert that ranges are contiguous and cover 1..total. */
function assertContiguous(
  ranges: Array<[number, number]>,
  total: number,
): void {
  expect(ranges.length).toBeGreaterThan(0);
  expect(ranges[0][0]).toBe(1);
  expect(ranges[ranges.length - 1][1]).toBe(total);
  for (let i = 0; i < ranges.length - 1; i++) {
    expect(ranges[i + 1][0]).toBe(ranges[i][1] + 1);
  }
}

// --- markdown headings -----------------------------------------------------

describe('buildIndex: markdown headings', () => {
  test('heading-labeled ranges', () => {
    const lines = markdownFixtures(['Intro', 'Methods', 'Results', 'Discussion']);
    const index = buildIndex(lines, 200);
    // Header line
    expect(index[0]).toMatch(/^index: \d+ lines, \d+\.\d KB \(\d+ bytes\), \d+ ranges$/);
    // Each heading produces a range row
    const ranges = parseRanges(index);
    expect(ranges.length).toBe(4);
    assertContiguous(ranges, lines.length);
    // Labels match the heading text
    expect(index).toContain(`  ${ranges[0][0]}-${ranges[0][1]}  # Intro`);
    expect(index).toContain(`  ${ranges[1][0]}-${ranges[1][1]}  # Methods`);
    expect(index).toContain(`  ${ranges[2][0]}-${ranges[2][1]}  # Results`);
    expect(index).toContain(`  ${ranges[3][0]}-${ranges[3][1]}  # Discussion`);
  });

  test('h2/h3 headings also detected', () => {
    const lines = [
      '## Section One',
      'body',
      '### Subsection',
      'body',
      '## Section Two',
      'body',
    ];
    const index = buildIndex(lines, 100);
    const ranges = parseRanges(index);
    expect(ranges.length).toBe(3);
    expect(index.some((l) => l.includes('# Section One'))).toBe(true);
    expect(index.some((l) => l.includes('# Subsection'))).toBe(true);
    expect(index.some((l) => l.includes('# Section Two'))).toBe(true);
  });
});

// --- symbol lines ----------------------------------------------------------

describe('buildIndex: symbol lines', () => {
  test('function/class lines produce symbol-labeled ranges', () => {
    const lines = [
      'function alpha() {',
      '  return 1;',
      '}',
      'class Beta {',
      '  method() { return 2; }',
      '}',
      'def gamma():',
      '    return 3',
    ];
    const index = buildIndex(lines, 100);
    const ranges = parseRanges(index);
    expect(ranges.length).toBe(3);
    assertContiguous(ranges, lines.length);
    expect(index.some((l) => l.includes('# alpha'))).toBe(true);
    expect(index.some((l) => l.includes('# Beta'))).toBe(true);
    expect(index.some((l) => l.includes('# gamma'))).toBe(true);
  });

  test('export function / async function / interface', () => {
    const lines = [
      'export function hello() {}',
      'async function world() {}',
      'interface Foo {}',
    ];
    const index = buildIndex(lines, 100);
    const ranges = parseRanges(index);
    expect(ranges.length).toBe(3);
    expect(index.some((l) => l.includes('# hello'))).toBe(true);
    expect(index.some((l) => l.includes('# world'))).toBe(true);
    expect(index.some((l) => l.includes('# Foo'))).toBe(true);
  });

  test('const arrow function assignment', () => {
    // Two symbols so we get >1 boundary and avoid the single-section summary.
    const lines = [
      'const fn = () => {',
      '  return 1;',
      '};',
      '',
      'const other = () => {',
      '  return 2;',
      '};',
    ];
    const index = buildIndex(lines, 100);
    const ranges = parseRanges(index);
    expect(ranges.length).toBe(2);
    assertContiguous(ranges, lines.length);
    expect(index.some((l) => l.includes('# fn'))).toBe(true);
    expect(index.some((l) => l.includes('# other'))).toBe(true);
  });
});

// --- blank-line gaps -------------------------------------------------------

describe('buildIndex: blank-line gaps', () => {
  test('>=3 blank lines start a new range', () => {
    // Two gap-separated blocks plus a heading so we get >1 boundary.
    const lines = [
      '# Heading A',
      'first block line',
      '',
      '',
      '',
      'second block line',
      '',
      '',
      '',
      'third block line',
    ];
    const index = buildIndex(lines, 100);
    const ranges = parseRanges(index);
    expect(ranges.length).toBeGreaterThanOrEqual(2);
    assertContiguous(ranges, lines.length);
    expect(index.some((l) => l.includes('# Heading A'))).toBe(true);
  });

  test('2 blank lines do NOT start a new range', () => {
    // Only a heading as a boundary -> single section for a short file.
    const lines = [
      '# Only heading',
      'line one',
      '',
      '',
      'line two',
    ];
    const index = buildIndex(lines, 100);
    // 1 boundary -> single section summary (short file)
    expect(index.length).toBe(1);
    expect(index[0]).toContain('single section');
  });
});

// --- long file (>400 lines) ------------------------------------------------

describe('buildIndex: long file', () => {
  test('>400 lines produces multiple ranges, capped at 20 rows', () => {
    const lines: string[] = [];
    for (let i = 0; i < 500; i++) {
      if (i % 50 === 0) {
        lines.push(`# Section ${i / 50}`);
      }
      lines.push(`line ${i + 1}`);
    }
    const index = buildIndex(lines, 10_000);
    // 10 sections (i=0,50,...,450)
    const ranges = parseRanges(index);
    expect(ranges.length).toBe(10);
    assertContiguous(ranges, lines.length);
    // Header says 10 ranges
    expect(index[0]).toContain('10 ranges');
  });

  test('capped at 20 range rows', () => {
    const lines: string[] = [];
    // 25 sections
    for (let i = 0; i < 25; i++) {
      lines.push(`# Heading ${i + 1}`);
      for (let j = 0; j < 10; j++) lines.push(`body ${i + 1}.${j + 1}`);
    }
    const index = buildIndex(lines, 20_000, { maxLines: INDEX_MAX_LINES_DEFAULT });
    const rows = index.filter((l) => /^  \d+-\d+/.test(l));
    expect(rows.length).toBeLessThanOrEqual(INDEX_MAX_LINES_DEFAULT);
    // Header reflects total range count, not just displayed rows
    const match = /(\d+) ranges/.exec(index[0]);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThan(INDEX_MAX_LINES_DEFAULT);
  });
});

// --- short file (single section) -------------------------------------------

describe('buildIndex: short file', () => {
  test('<=400 lines, single section -> one-line summary', () => {
    const lines = [
      'just a short file',
      'with a few lines',
      'and no structure',
    ];
    const index = buildIndex(lines, 50);
    expect(index.length).toBe(1);
    expect(index[0]).toMatch(/^index: 3 lines, \d+\.\d KB, single section$/);
  });

  test('empty file -> no index', () => {
    const index = buildIndex([], 0);
    expect(index).toEqual([]);
  });
});

// --- contiguity invariant --------------------------------------------------

describe('buildIndex: contiguity invariant', () => {
  test('ranges always cover 1..total with no gaps', () => {
    const fixtures = [
      markdownFixtures(['A', 'B', 'C', 'D', 'E']),
      Array.from({ length: 100 }, (_, i) => `line ${i + 1}`),
      [
        'function a() {}',
        '',
        '',
        '',
        'function b() {}',
        '## Heading',
        'class C {}',
        'def d():',
      ],
    ];
    for (const lines of fixtures) {
      const index = buildIndex(lines, 1000);
      const ranges = parseRanges(index);
      if (index[0]?.includes('single section')) continue;
      assertContiguous(ranges, lines.length);
    }
  });
});

// --- label truncation ------------------------------------------------------

describe('buildIndex: label truncation', () => {
  test('labels are truncated to 60 chars', () => {
    const longLabel = 'x'.repeat(100);
    // Two headings so we get range rows (not the single-section summary).
    const lines = [`# ${longLabel}`, 'body', `# Short`];
    const index = buildIndex(lines, 100);
    const row = index.find((l) => /^  \d+-\d+/.test(l));
    expect(row).toBeDefined();
    const label = row!.split('#  # ')[1] ?? row!.split('  # ')[1];
    expect(label).toBeDefined();
    expect(label!.length).toBeLessThanOrEqual(60);
  });
});

// --- index_max_lines option ------------------------------------------------

describe('buildIndex: index_max_lines option', () => {
  test('respects custom maxLines', () => {
    const lines: string[] = [];
    for (let i = 0; i < 10; i++) {
      lines.push(`# H${i + 1}`);
      lines.push('body');
    }
    const index = buildIndex(lines, 1000, { maxLines: 3 });
    const rows = index.filter((l) => /^  \d+-\d+/.test(l));
    expect(rows.length).toBeLessThanOrEqual(3);
  });
});

// --- D8: ANSI stripping ------------------------------------------------------

describe('stripAnsi (D8)', () => {
  test('strips CSI color/attribute sequences', () => {
    expect(stripAnsi('\x1b[31mred\x1b[0m')).toBe('red');
    expect(stripAnsi('\x1b[38;5;196mhi\x1b[38;2;1;2;3mthere\x1b[0m')).toBe('hithere');
    expect(stripAnsi('\x1b[1mbold\x1b[22m plain')).toBe('bold plain');
  });

  test('strips OSC strings (BEL and ST terminated)', () => {
    expect(stripAnsi('\x1b]0;title\x07rest')).toBe('rest');
    expect(stripAnsi('\x1b]2;alt\x1b\\rest')).toBe('rest');
  });

  test('strips two-byte and bare ESC sequences', () => {
    expect(stripAnsi('\x1bMreverse')).toBe('reverse');
    expect(stripAnsi('\x1bcreset')).toBe('reset');
    expect(stripAnsi('a\x1b[?25l cursor')).toBe('a cursor');
  });

  test('leaves plain text untouched', () => {
    expect(stripAnsi('no escapes here')).toBe('no escapes here');
    expect(stripAnsi('')).toBe('');
  });

  test('R4: strips 8-bit C1 controls (0x9B CSI, 0x9D OSC/ST)', () => {
    // 0x9B is the single-byte CSI (equivalent to ESC [).
    expect(stripAnsi('\x9b[31mred\x9b[0m')).toBe('red');
    // 0x9D is the single-byte OSC introducer (equivalent to ESC ]); terminated
    // by 0x9C (ST) or ESC \.
    expect(stripAnsi('\x9d0;title\x9crest')).toBe('rest');
    expect(stripAnsi('\x9d2;alt\x1b\\rest')).toBe('rest');
    // A bare 0x9C (ST) is stripped on its own.
    expect(stripAnsi('a\x9cb')).toBe('ab');
  });

  test('R4: strips a bare trailing ESC at EOF', () => {
    expect(stripAnsi('text\x1b')).toBe('text');
    // A mid-string ESC followed by a printable byte is a two-byte sequence.
    expect(stripAnsi('a\x1bMb')).toBe('ab');
  });
});

describe('buildIndex with stripAnsi (D8)', () => {
  test('labels are built from visible text, not escape codes', () => {
    const lines = [
      '\x1b[1m# Alpha\x1b[0m',
      'body',
      '',
      '\x1b[1m# Beta\x1b[0m',
      'body',
    ];
    const index = buildIndex(lines, 100, { stripAnsi: true });
    expect(index.some((l) => l.includes('# Alpha'))).toBe(true);
    expect(index.some((l) => l.includes('# Beta'))).toBe(true);
    for (const line of index) {
      expect(line).not.toContain('\x1b');
    }
  });

  test('without stripAnsi the raw codes reach the labels', () => {
    // Twenty headings with body lines so the index emits range rows (not the
    // single-section summary); the labels then carry the raw escape codes when
    // stripping is off.
    const lines: string[] = [];
    for (let i = 0; i < 20; i++) {
      lines.push(`\x1b[1m# Heading ${i + 1}\x1b[0m`);
      for (let j = 0; j < 5; j++) lines.push(`body ${i + 1}.${j + 1}`);
    }
    const index = buildIndex(lines, 2000, { stripAnsi: false });
    // The first range row carries the first heading's label verbatim.
    expect(index[1]).toContain('\x1b[1m');
  });
});

// --- buildIndexFromHandle --------------------------------------------------

describe('buildIndexFromHandle', () => {
  test('streams a real file and builds the index', async () => {
    const { open } = await import('node:fs/promises');
    const { mkdirSync, writeFileSync, unlinkSync } = await import('node:fs');
    const path = '/tmp/opencode/index-test-fixture.md';
    const content = ['# Alpha', 'body', '', '# Beta', 'body'].join('\n');
    mkdirSync('/tmp/opencode', { recursive: true });
    writeFileSync(path, content);
    try {
      const handle = await open(path);
      const index = await buildIndexFromHandle(handle, content.length, {});
      await handle.close();
      expect(index.length).toBeGreaterThan(0);
      expect(index[0]).toMatch(/^index: 5 lines/);
      expect(index.some((l) => l.includes('# Alpha'))).toBe(true);
      expect(index.some((l) => l.includes('# Beta'))).toBe(true);
    } finally {
      try { unlinkSync(path); } catch { /* ignore */ }
    }
  });

  test('empty file -> no index', async () => {
    const { open } = await import('node:fs/promises');
    const { mkdirSync, writeFileSync, unlinkSync } = await import('node:fs');
    const path = '/tmp/opencode/index-test-empty.md';
    mkdirSync('/tmp/opencode', { recursive: true });
    writeFileSync(path, '');
    try {
      const handle = await open(path);
      const index = await buildIndexFromHandle(handle, 0, {});
      await handle.close();
      expect(index).toEqual([]);
    } finally {
      try { unlinkSync(path); } catch { /* ignore */ }
    }
  });

  test('R7: partial scan appends an honesty note when size > cap', async () => {
    const { open } = await import('node:fs/promises');
    const { mkdirSync, writeFileSync, unlinkSync } = await import('node:fs');
    const path = '/tmp/opencode/index-test-partial.md';
    // Build content just over 2 MB so the sample cap (2 MB) is exceeded.
    const lines: string[] = [];
    for (let i = 0; i < 50_000; i++) {
      lines.push(`line ${i + 1} with some padding text to grow the file`);
    }
    const content = lines.join('\n');
    mkdirSync('/tmp/opencode', { recursive: true });
    writeFileSync(path, content);
    try {
      const handle = await open(path);
      // Pass a size larger than the actual content to simulate a file that
      // exceeds the 2 MB sample cap. The index is built from the first 2 MB
      // only, and the honesty note is appended.
      const fakeSize = content.length + 1024 * 1024; // 1 MB over
      const index = await buildIndexFromHandle(handle, fakeSize, {});
      await handle.close();
      expect(index.length).toBeGreaterThan(0);
      // The last line should be the partial-scan honesty note.
      expect(index[index.length - 1]).toMatch(/partial scan/);
      expect(index[index.length - 1]).toMatch(/line count covers the scanned prefix/);
    } finally {
      try { unlinkSync(path); } catch { /* ignore */ }
    }
  });

  test('R7: no partial-scan note when size <= cap', async () => {
    const { open } = await import('node:fs/promises');
    const { mkdirSync, writeFileSync, unlinkSync } = await import('node:fs');
    const path = '/tmp/opencode/index-test-full.md';
    const content = ['# Alpha', 'body', '', '# Beta', 'body'].join('\n');
    mkdirSync('/tmp/opencode', { recursive: true });
    writeFileSync(path, content);
    try {
      const handle = await open(path);
      const index = await buildIndexFromHandle(handle, content.length, {});
      await handle.close();
      // No partial-scan note for a small file.
      expect(index.every((l) => !l.includes('partial scan'))).toBe(true);
    } finally {
      try { unlinkSync(path); } catch { /* ignore */ }
    }
  });
});
