import type { FileHandle } from 'node:fs/promises';
import { splitLogicalLines, stripAnsi } from './limits';

/**
 * Whole-file structure index for the `read` tool (P4).
 *
 * A compact, heuristic map of a file's shape is returned with every text-file
 * read, positioned BEFORE the numbered window so a deep-offset read still
 * shows the global structure. The index is computed on the FULL file
 * (seek/stream scan), independent of the read window.
 *
 * Range detection is HEURISTIC-FIRST (no real parser):
 *   - Markdown headings (`^#{1,6} `) start new ranges; label = heading text.
 *   - Top-level symbol lines start new ranges: `function `, `class `, `def `,
 *     `export `, `async function `, `interface `, `const ... = (async|function)`
 *     at low indent (col 0-1); label = the symbol name.
 *   - Large blank-line gaps (>=3 consecutive blank lines) start new ranges;
 *     label = first non-blank line of the next block, trimmed.
 *   - Fallback: if fewer than 2 boundaries are found, emit fixed-size ranges
 *     of ~200 lines each; label = first line of the range, trimmed.
 *
 * Ranges are contiguous and cover 1..total_lines with no gaps/overlaps.
 * Binary / non-text reads emit no index (the engine already returns a binary
 * refusal for those).
 */

export const INDEX_MAX_LINES_DEFAULT = 20;
export const INDEX_FIXED_RANGE_LINES = 200;
const LABEL_MAX_CHARS = 60;
const INDEX_SAMPLE_BYTES = 2 * 1024 * 1024;
// `const x = async function` / `const x = function` / `const x = (async|function)
const CONST_ASSIGN_RE =
  /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function|\()/;

export type IndexOptions = {
  /** Maximum number of contiguous range rows (default 20). */
  maxLines?: number;
  /** Read window size; the SHORT FILE threshold (default 400). */
  windowLines?: number;
  /** D8: strip ANSI escape sequences before building the index. */
  stripAnsi?: boolean;
};

/**
 * Detect the 1-based line number of a range boundary, or 0 when the line is
 * not one. Lines are 0-indexed in `lines`; the returned number is the
 * 1-indexed line number (index + 1).
 */
function boundaryLabel(lines: string[], index: number, doStrip: boolean): string | undefined {
  const rawLine = lines[index];
  if (rawLine.length === 0) return undefined;
  // D8: boundary detection ALWAYS runs on visible text so a heading or symbol
  // line is recognised even when it is wrapped in escape codes. The label
  // itself preserves raw codes when stripAnsi is false (opt-out contract).
  const visible = stripAnsi(rawLine);
  // Markdown heading: `^#{1,6} ` — heading text is the label.
  const heading = /^#{1,6} (.*)$/.exec(visible);
  if (heading) {
    // When stripping is off the label carries the raw line verbatim.
    return doStrip
      ? heading[1].trim() || 'section'
      : rawLine.trim().replace(/^#{1,6}\s+/, '').slice(0, 60) || 'section';
  }
  // Top-level symbol lines at low indent (col 0-1).
  if (visible.length > 1 && visible[1] === '\t') return undefined;
  const indent = visible.length - visible.trimStart().length;
  if (indent <= 1) {
    const trimmed = visible.trimStart();
    const symbol =
      /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(trimmed) ||
      /^(?:class|def|interface)\s+([A-Za-z_$][\w$]*)/.exec(trimmed) ||
      /^export\s+(?:async\s+)?(?:function|class|interface|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(
        trimmed,
      ) ||
      /^export\s+(?:async\s+)?function\s*\(/.exec(trimmed) ||
      CONST_ASSIGN_RE.exec(trimmed);
    if (symbol) return symbol[1];
  }
  return undefined;
}

/**
 * Build the contiguous, gap-free range table from boundary line numbers.
 * Returns `[start, end, label]` triples covering 1..totalLines exactly.
 */
function assembleRanges(
  totalLines: number,
  boundaries: Array<{ line: number; label: string }>,
  lines: string[],
  fixedRangeLines: number,
): Array<[number, number, string]> {
  // Boundaries are 1-indexed line numbers where a new range starts.
  const starts = boundaries
    .map((b) => b.line)
    .filter((n) => n >= 1 && n <= totalLines);
  const dedup = [...new Set(starts)].sort((a, b) => a - b);
  const labelAt = new Map(boundaries.map((b) => [b.line, b.label]));
  const first = (n: number): string => {
    const value = lines[n - 1]?.trim();
    return value && value.length > 0 ? value : `line ${n}`;
  };
  // A range starting at a boundary uses the boundary's label; otherwise the
  // first line of the range.
  const labelFor = (start: number): string =>
    labelAt.get(start) ?? first(start);

  if (dedup.length < 2) {
    // Fallback: fixed-size ranges of ~fixedRangeLines lines each.
    const ranges: Array<[number, number, string]> = [];
    for (let start = 1; start <= totalLines; start += fixedRangeLines) {
      const end = Math.min(start + fixedRangeLines - 1, totalLines);
      ranges.push([start, end, labelFor(start)]);
    }
    return ranges;
  }

  const ranges: Array<[number, number, string]> = [];
  let cursor = 1;
  for (const start of dedup) {
    if (start > cursor) {
      ranges.push([cursor, start - 1, labelFor(cursor)]);
    }
    cursor = start;
  }
  if (cursor <= totalLines) {
    ranges.push([cursor, totalLines, labelFor(cursor)]);
  }
  return ranges;
}

/**
 * Build the structure index as an array of lines (the first line is the
 * `index:` summary, the rest are range rows). Returns `[]` when no index
 * should be emitted (e.g. binary/non-text).
 *
 * Pure and unit-testable: takes the file's logical lines plus its byte size,
 * so tests never need disk.
 */
export function buildIndex(
  lines: string[],
  totalBytes: number,
  options: IndexOptions = {},
): string[] {
  // D8: measure the index on visible text; escape codes must not count as
  // lines or bytes, and labels must not carry raw escape sequences.
  const visibleLines = options.stripAnsi
    ? lines.map((line) => stripAnsi(line))
    : lines;
  const totalLines = visibleLines.length;
  if (totalLines === 0) return [];
  const maxLines =
    typeof options.maxLines === 'number' &&
    Number.isSafeInteger(options.maxLines) &&
    options.maxLines > 0
      ? options.maxLines
      : INDEX_MAX_LINES_DEFAULT;
  const windowLines =
    typeof options.windowLines === 'number' &&
    Number.isSafeInteger(options.windowLines) &&
    options.windowLines > 0
      ? options.windowLines
      : 400;

  const boundaries: Array<{ line: number; label: string }> = [];
  let blankRun = 0;
  for (let index = 0; index < totalLines; index += 1) {
    const line = visibleLines[index];
    if (line.trim().length === 0) {
      blankRun += 1;
      continue;
    }
    const label = boundaryLabel(visibleLines, index, !!options.stripAnsi);
    if (label !== undefined) {
      boundaries.push({ line: index + 1, label });
    } else if (blankRun >= 3) {
      // Large blank-line gap: this first non-blank line of the next block
      // opens a new range, labelled by its own trimmed text.
      boundaries.push({
        line: index + 1,
        label: line.trim().slice(0, LABEL_MAX_CHARS),
      });
    }
    blankRun = 0;
  }

  const ranges = assembleRanges(
    totalLines,
    boundaries,
    visibleLines,
    INDEX_FIXED_RANGE_LINES,
  );

  const kb = (totalBytes / 1024).toFixed(1);
  // SHORT FILE: within the window and a single section -> one-line summary.
  if (totalLines <= windowLines && ranges.length === 1) {
    return [
      `index: ${totalLines} lines, ${kb} KB, single section`,
    ];
  }

  const header = `index: ${totalLines} lines, ${kb} KB (${totalBytes} bytes), ${ranges.length} ranges`;
  const rows = ranges
    .slice(0, maxLines)
    .map(([start, end, label]) => {
      const clipped =
        label.length > LABEL_MAX_CHARS
          ? `${label.slice(0, LABEL_MAX_CHARS - 3)}...`
          : label;
      return `  ${start}-${end}  # ${clipped}`;
    });
  if (ranges.length > maxLines) {
    rows.push(`  ... ${ranges.length - maxLines} more ranges`);
  }
  return [header, ...rows];
}

/**
 * Stream-scan a file handle for logical lines (bounded), then build the
 * index. Returns `[]` on empty input. The scan is O(n) over the file's
 * line count; bytes are read in chunks and decoded per line, so a huge file
 * is not loaded whole into memory.
 */
export async function buildIndexFromHandle(
  handle: FileHandle,
  size: number,
  options: IndexOptions = {},
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  if (size === 0) return [];
  const cap = Math.min(size, INDEX_SAMPLE_BYTES);
  const chunk = 64 * 1024;
  const buffer = Buffer.alloc(chunk);
  const pieces: Buffer[] = [];
  let position = 0;
  while (position < cap) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(chunk, cap - position),
      position,
    );
    if (bytesRead === 0) break;
    pieces.push(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  const text = Buffer.concat(pieces).toString('utf8');
  // D8 stripping happens inside buildIndex (visible text) so the caller's
  // raw line split is left untouched.
  const index = buildIndex(splitLogicalLines(text), size, options);
  // R7: honesty header — when the file is larger than the sample cap, the
  // index covers only the first `cap` bytes. The line count in the header
  // reflects the partial scan, not the whole file. Append a note so the
  // model knows the index is partial.
  if (size > cap && index.length > 0) {
    const capKb = (cap / 1024).toFixed(0);
    index.push(
      `  (partial scan: first ${capKb} KB of ${(size / 1024).toFixed(0)} KB; ` +
        `line count covers the scanned prefix)`,
    );
  }
  return index;
}
