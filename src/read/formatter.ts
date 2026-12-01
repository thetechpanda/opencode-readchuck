import path from 'node:path';
import {
  ATTACHMENT_DATA_URL_NOTE,
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_CHARS,
  OUTPUT_CAPPED_NOTE,
} from './constants';
import { LEGACY_OUTPUT_LIMITS, type ReadOutputLimits } from './limits';
import type {
  DirectoryReadResult,
  ImageInfoResult,
  NotebookReadResult,
  PdfReadResult,
  TextReadResult,
} from './types';

const LINE_TRUNCATED_NOTE = `(One or more lines were truncated to ${MAX_LINE_LENGTH} characters.)`;

// P6: the exact continuation marker for a partial read (D7 contract). The
// model continues with `offset: N` where N is the first unread line.
export function continuationNote(nextOffset: number): string {
  return `[Output truncated. Continue reading with offset: ${nextOffset}]`;
}

export type RenderedTextResult = {
  output: string;
  preview: string;
  truncated: boolean;
  hasMore: boolean;
  truncatedByBytes: boolean;
  truncatedByLineLength: boolean;
  startLine: number;
  endLine: number;
};

export function escapeStructuredTagValue(value: string): string {
  return value
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

// Like escapeStructuredTagValue, but also escapes backslashes so the \r/\n
// escapes stay unambiguous on a single line.
export function escapeStructuredSingleLineValue(value: string): string {
  return escapeStructuredTagValue(value.replaceAll('\\', '\\\\'));
}

function formatFooter(
  start: number,
  end: number,
  total: number | undefined,
  hasMore: boolean,
): string {
  if (end < start) {
    if (total === 0 && !hasMore) return '(End of file - 0 lines)';
    if (total !== undefined && start >= total)
      return `(Line ${start} exceeds budget. End of file.)`;
    return `(Line ${start} exceeds budget. Use offset=${start + 1} to continue.)`;
  }
  if (total !== undefined && !hasMore) {
    return `(End of file - showing lines ${start}-${end} of ${total})`;
  }
  return `(Showing lines ${start}-${end}. Use offset=${end + 1} to continue.)`;
}

function buildTextOutput(
  result: TextReadResult | NotebookReadResult,
  numberedLines: string[],
  hasMore: boolean,
  cappedByBudget: boolean,
  truncatedLineShown: boolean,
  endLine: number,
  indexLines?: string[],
  /**
   * Item E: when zero content lines were selected, this flag distinguishes
   * (a) the first line is genuinely too long (keep "Line N exceeds budget")
   * from (b) no room for content for any other reason (truthful note).
   */
  zeroContentLineTooLong = false,
): string {
  const indexBlock = (indexLines ?? []).join('\n');
  // Item E: truthful footer for the zero-content case.
  let footer: string;
  if (numberedLines.length === 0 && !zeroContentLineTooLong) {
    footer = '(No content lines fit within the remaining output budget.)';
  } else {
    footer = formatFooter(result.startLine, endLine, result.totalLines, hasMore);
  }
  return [
    `<path>${escapeStructuredTagValue(result.path)}</path>`,
    `<type>${result.kind === 'notebook' ? 'notebook' : 'file'}</type>`,
    indexBlock.length > 0 ? indexBlock : '',
    numberedLines.length === 0
      ? '<content>\n</content>'
      : `<content>\n${numberedLines.join('\n')}\n</content>`,
    footer,
    // Item C: only emit a continuation note when it can actually progress
    // (offset > startLine). When zero content lines were selected, the
    // offset would equal startLine, which cannot advance.
    ...(hasMore && numberedLines.length > 0
      ? [continuationNote(endLine + 1)]
      : []),
    ...(truncatedLineShown ? [LINE_TRUNCATED_NOTE] : []),
    ...(cappedByBudget ? [OUTPUT_CAPPED_NOTE] : []),
  ]
    .filter((line) => line !== '')
    .join('\n');
}

// Renders the reader window; when numbering and framing push it past the
// output budget, walks line costs once and keeps the largest fitting prefix.
export function renderTextResult(
  result: TextReadResult | NotebookReadResult,
  outputLimits: ReadOutputLimits = LEGACY_OUTPUT_LIMITS,
  indexLines?: string[],
): RenderedTextResult {
  const rawLines =
    result.endLine < result.startLine ? [] : result.content.split('\n');
  const numberedLines: string[] = [];
  const truncatedLineShown = (count: number): boolean =>
    result.firstTruncatedLine === undefined
      ? result.truncatedByLineLength
      : count > 0 && result.firstTruncatedLine <= result.startLine + count - 1;
  const maxBytes = Math.min(MAX_OUTPUT_BYTES, outputLimits.maxBytes);

  // P4: the structure index is additive — it is prepended before the numbered
  // window and counted against the same output budgets.
  //
  // Item C/D/E: budget saturation guard. The index-fitting pass reserves room
  // for at least ONE content line (the floor is the exact cost of
  // frame + index + 1 content line + real tail, not a conservative estimate)
  // so the render always makes progress. The index is degraded (rows dropped,
  // omission note added, or omitted entirely) before the first content line
  // is sacrificed. When even the minimal 1-line document cannot fit, the
  // budget is impossible: the index is omitted, the render emits the minimal
  // document with an honest footer (Item E), and no misleading continuation
  // offset is invented.
  const frame = `<path>${escapeStructuredTagValue(result.path)}</path>\n<type>${result.kind === 'notebook' ? 'notebook' : 'file'}</type>\n<content>\n</content>\n`;
  const frameBytes = Buffer.byteLength(frame, 'utf8');
  const frameChars = frame.length;

  // The first content line (numbered). Used to compute the exact cost of the
  // minimal 1-line document for the index-fitting test.
  const firstRawLine = rawLines.length > 0 ? rawLines[0] : '';
  const firstNumberedLine = `${result.startLine}: ${firstRawLine}`;
  const firstLineChars = firstNumberedLine.length + 1;
  const firstLineBytes = Buffer.byteLength(firstNumberedLine, 'utf8') + 1;

  // Exact tail for a partial read of `n` content lines. The footer uses the
  // real endLine so the digit count is exact (R2).
  const exactTail = (
    n: number,
    showTruncatedLine: boolean,
    showCapped: boolean,
  ): string => {
    const end = result.startLine + n - 1;
    const next = end + 1;
    return [
      formatFooter(result.startLine, end, undefined, true),
      continuationNote(next),
      ...(showTruncatedLine ? [LINE_TRUNCATED_NOTE] : []),
      ...(showCapped ? [OUTPUT_CAPPED_NOTE] : []),
    ].join('\n');
  };

  // Cost of the minimal document with ONE content line and no index:
  // frame + 1 line + tail(1). Line count = 7 (path+type+<content>+1 line+
  // </content>+footer+continuation).
  const oneLineTail = exactTail(1, false, true);
  const oneLineTailChars = oneLineTail.length;
  const oneLineTailBytes = Buffer.byteLength(oneLineTail, 'utf8');
  const minOneLineChars = frameChars + firstLineChars + oneLineTailChars;
  const minOneLineBytes = frameBytes + firstLineBytes + oneLineTailBytes;
  const minOneLineCount = 7;

  // Does the minimal 1-line document (no index) fit? If not, the budget is
  // impossible — omit the index entirely; the selection loop will yield 0
  // content lines and the render carries an honest footer (Item E).
  const minOneLineFits =
    minOneLineCount <= outputLimits.maxLines &&
    minOneLineChars <= MAX_OUTPUT_CHARS &&
    minOneLineBytes <= maxBytes;

  let effectiveIndexLines: string[];
  if (!minOneLineFits) {
    effectiveIndexLines = [];
  } else if (!indexLines || indexLines.length === 0) {
    effectiveIndexLines = [];
  } else {
    // The minimal 1-line document fits. Test whether the FULL index fits
    // alongside it. The document is: frame + index + 1 line + tail(1).
    // Line count = 7 + indexLineCount.
    const fullIndexText = indexLines.join('\n');
    const fullIndexChars = fullIndexText.length + 1;
    const fullIndexBytes = Buffer.byteLength(fullIndexText, 'utf8') + 1;
    const fullDocLines = 7 + indexLines.length;
    const fullDocChars = frameChars + fullIndexChars + firstLineChars + oneLineTailChars;
    const fullDocBytes = frameBytes + fullIndexBytes + firstLineBytes + oneLineTailBytes;
    if (
      fullDocLines <= outputLimits.maxLines &&
      fullDocChars <= MAX_OUTPUT_CHARS &&
      fullDocBytes <= maxBytes
    ) {
      effectiveIndexLines = indexLines;
    } else {
      // Degrade: keep the header line and as many range rows as fit
      // alongside the minimal 1-line document. When rows are dropped, an
      // omission note line is appended and counted in the budget.
      const header = indexLines[0];
      const rows = indexLines.slice(1);
      let kept = 0;
      for (let i = 0; i < rows.length; i += 1) {
        const willDrop = i + 1 < rows.length;
        const candidate = willDrop
          ? [header, ...rows.slice(0, i + 1), `  ... ${rows.length - i - 1} more ranges omitted`]
          : [header, ...rows.slice(0, i + 1)];
        const candText = candidate.join('\n');
        const candChars = candText.length + 1;
        const candBytes = Buffer.byteLength(candText, 'utf8') + 1;
        const docLines = 7 + candidate.length;
        const docChars = frameChars + candChars + firstLineChars + oneLineTailChars;
        const docBytes = frameBytes + candBytes + firstLineBytes + oneLineTailBytes;
        if (
          docLines <= outputLimits.maxLines &&
          docChars <= MAX_OUTPUT_CHARS &&
          docBytes <= maxBytes
        ) {
          kept = i + 1;
        } else {
          break;
        }
      }
      // Check if the header + omission note fits (the minimum degraded index).
      const headerWithOmission = [header, `  ... ${rows.length} more ranges omitted`];
      const hoText = headerWithOmission.join('\n');
      const hoChars = hoText.length + 1;
      const hoBytes = Buffer.byteLength(hoText, 'utf8') + 1;
      const hoDocLines = 7 + headerWithOmission.length;
      const hoDocChars = frameChars + hoChars + firstLineChars + oneLineTailChars;
      const hoDocBytes = frameBytes + hoBytes + firstLineBytes + oneLineTailBytes;
      const headerAloneFits =
        hoDocLines <= outputLimits.maxLines &&
        hoDocChars <= MAX_OUTPUT_CHARS &&
        hoDocBytes <= maxBytes;

      if (!headerAloneFits) {
        // Not even header + omission note fits alongside 1 content line.
        // Omit the index entirely so the content line can be rendered.
        effectiveIndexLines = [];
      } else if (kept === 0) {
        effectiveIndexLines = headerWithOmission;
      } else if (kept < rows.length) {
        const dropped = rows.length - kept;
        effectiveIndexLines = [
          header,
          ...rows.slice(0, kept),
          `  ... ${dropped} more ranges omitted`,
        ];
      } else {
        effectiveIndexLines = [header, ...rows];
      }
    }
  }

  const indexText = effectiveIndexLines.join('\n');
  const indexChars = indexText.length + (indexText.length > 0 ? 1 : 0);
  const indexBytes = Buffer.byteLength(indexText, 'utf8') + (indexText.length > 0 ? 1 : 0);
  const baseChars = frameChars + indexChars;
  const baseBytes = frameBytes + indexBytes;
  const indexLineCount = effectiveIndexLines.length;

  // Exact rendered line count for a PARTIAL read of `n` content lines.
  // The rendered document is: path(1) + type(1) + (index) + <content>(1)
  // + n content lines + </content>(1) + footer(1) + continuation(1)
  // = 6 + index + n, plus one line for each optional note.
  //
  // The byte-budget note (OUTPUT_CAPPED_NOTE) is NOT counted: it is a
  // byte-budget artifact present only in byte-capped reads. A line-capped
  // read does not emit it, and a byte-capped read is constrained by bytes,
  // not lines.
  //
  // History: the original base was 7 (already 1 too high — the real
  // constant parts are path, type, <content>, </content>, footer,
  // continuation = 6). R1 changed 7→8 to fix an off-by-one, which made
  // the overcount worse. Item C corrects it to 6.
  const partialLineCost = (
    n: number,
    showTruncatedLine: boolean,
  ): number =>
    6 +
    indexLineCount +
    n +
    (showTruncatedLine ? 1 : 0);

  // Exact rendered tail (footer + continuation + notes) for a partial read of
  // `n` content lines. Building the real string makes the footer's variable
  // digit count AND the continuation note's offset digits exact (R2).
  // Same function as `exactTail` above; aliased for the selection loop.
  const partialTail = exactTail;

  // Exact rendered line count for a FULL read (no continuation note):
  // path(1) + type(1) + (index) + <content>(1) + n + </content>(1) + tail
  // = 4 + index + n + tailLines.
  const fullLineCost = (
    n: number,
    tailLines: number,
    showTruncatedLine: boolean,
  ): number => 4 + indexLineCount + n + tailLines + (showTruncatedLine ? 1 : 0);

  let chars = 0;
  let bytes = 0;
  const asciiContent =
    Buffer.byteLength(result.content, 'utf8') === result.content.length;
  let selected = 0;
  // The zero-content gate: with no content lines the document is
  // path + type + <content>\n</content> + footer + continuation = 6 lines
  // (+index + line-truncation note), i.e. partialLineCost(0).
  let checking =
    partialLineCost(0, truncatedLineShown(0)) <= outputLimits.maxLines &&
    baseChars + partialTail(0, truncatedLineShown(0), true).length <=
      MAX_OUTPUT_CHARS &&
    baseBytes +
      Buffer.byteLength(partialTail(0, truncatedLineShown(0), true), 'utf8') <=
      maxBytes;
  let fullTooLarge = false;
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = `${result.startLine + index}: ${rawLines[index]}`;
    numberedLines.push(line);
    chars += line.length + 1;
    bytes += (asciiContent ? line.length : Buffer.byteLength(line, 'utf8')) + 1;
    if (baseChars + chars > MAX_OUTPUT_CHARS || baseBytes + bytes > maxBytes) {
      fullTooLarge = true;
      break;
    }
    if (!checking) continue;
    const n = index + 1;
    const showTrunc = truncatedLineShown(n);
    // Budget the byte-budget note conservatively (it is one short ASCII line);
    // the final note is only emitted when bytes actually bound (R3).
    const tail = partialTail(n, showTrunc, true);
    checking =
      baseChars + chars + tail.length <= MAX_OUTPUT_CHARS &&
      baseBytes + Buffer.byteLength(tail, 'utf8') <= maxBytes &&
      partialLineCost(n, showTrunc) <= outputLimits.maxLines;
    if (checking) selected = n;
  }
  const fullTail = `${formatFooter(result.startLine, result.endLine, result.totalLines, result.hasMore)}${truncatedLineShown(rawLines.length) ? `\n${LINE_TRUNCATED_NOTE}` : ''}${result.truncatedByBytes ? `\n${OUTPUT_CAPPED_NOTE}` : ''}`;
  const fullFits =
    !fullTooLarge &&
    baseChars + chars + fullTail.length <= MAX_OUTPUT_CHARS &&
    baseBytes + bytes + fullTail.length <= maxBytes &&
    fullLineCost(
      rawLines.length,
      fullTail.split('\n').length,
      truncatedLineShown(rawLines.length),
    ) <= outputLimits.maxLines;
  // The reader admits content lines until their bytes reach maxBytes, but it
  // does NOT reserve the renderer's tail (footer + continuation + index). When
  // that tail would push the rendered output past the budget, shrink the
  // window so the final output fits EXACTLY (R1/R2). The window only grows
  // monotonically, so the largest fitting count is found in one pass.
  const prefixCost = (n: number): number => {
    if (n >= rawLines.length) return asciiContent ? chars : bytes;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += asciiContent
        ? numberedLines[i].length + 1
        : Buffer.byteLength(numberedLines[i], 'utf8') + 1;
    }
    return sum;
  };
  let count = fullFits ? numberedLines.length : selected;
  if (!fullFits) {
    while (count > 0) {
      const showTrunc = truncatedLineShown(count);
      const tail = partialTail(count, showTrunc, true);
      const fits =
        baseBytes + prefixCost(count) + Buffer.byteLength(tail, 'utf8') <=
          maxBytes &&
        baseChars + prefixCost(count) + tail.length <= MAX_OUTPUT_CHARS &&
        partialLineCost(count, showTrunc) <= outputLimits.maxLines;
      if (fits) break;
      count -= 1;
    }
  }
  const visible = numberedLines.slice(0, count);
  const hasMore = fullFits ? result.hasMore : true;
  // R3: report which constraint actually bound. The reader's
  // `truncatedByBytes` is true whenever its byte budget was exhausted — even
  // when the renderer's LINE budget is what actually bound the window. A
  // partial read is byte-bound only when the byte/char budget (not the line
  // budget) excluded the next line; a line-bound partial read must not carry
  // the byte-budget note. The window is line-bound when adding one more line
  // would exceed the line budget (the byte budget would have admitted it).
  const nextLineBound =
    count < rawLines.length &&
    partialLineCost(count + 1, truncatedLineShown(count + 1)) >
      outputLimits.maxLines;
  const truncatedByBytes = fullFits
    ? result.truncatedByBytes
    : nextLineBound
      ? false
      : // The byte/char budget constrained the window: the reader exhausted
        // its byte budget (result.truncatedByBytes), or the frame alone
        // exceeds the budget (count === 0 with no content fitting).
        result.truncatedByBytes ||
        (count === 0 &&
          baseBytes +
            Buffer.byteLength(
              partialTail(0, truncatedLineShown(0), true),
              'utf8',
            ) >
            maxBytes);
  const truncatedByLineLength = truncatedLineShown(count);
  const endLine = fullFits ? result.endLine : result.startLine + count - 1;
  return {
    startLine: result.startLine,
    output: buildTextOutput(
      result,
      visible,
      hasMore,
      truncatedByBytes,
      truncatedLineShown(count),
      endLine,
      effectiveIndexLines,
      // Item E: the zero-content footer says "Line N exceeds budget" only
      // when the first line is genuinely too long (truncated by line length).
      // Otherwise it says "No content lines fit within the remaining output
      // budget."
      count === 0 && truncatedLineShown(0),
    ),
    preview: visible.slice(0, 20).join('\n'),
    truncated: hasMore || truncatedByBytes || truncatedByLineLength,
    hasMore,
    truncatedByBytes,
    truncatedByLineLength,
    endLine: fullFits ? result.endLine : result.startLine + count - 1,
  };
}

export function formatImageInfoResult(result: ImageInfoResult): string {
  return [
    `<path>${escapeStructuredTagValue(result.path)}</path>`,
    '<type>image</type>',
    `<mime>${escapeStructuredTagValue(result.mime)}</mime>`,
    `<size>${result.sizeBytes}</size>`,
    ...(result.width !== undefined && result.height !== undefined
      ? [`<dimensions>${result.width}x${result.height}</dimensions>`]
      : []),
    `Image metadata extracted: ${escapeStructuredSingleLineValue(
      path.basename(result.path),
    )}`,
  ].join('\n');
}

export function formatPdfResult(result: PdfReadResult): string {
  return [
    `<path>${escapeStructuredTagValue(result.path)}</path>`,
    '<type>pdf</type>',
    ...(result.pageCount !== undefined
      ? [`<page_count>${result.pageCount}</page_count>`]
      : []),
    ATTACHMENT_DATA_URL_NOTE,
  ].join('\n');
}

export function escapeDirectoryEntry(entry: string): string {
  return /[\\\r\n&<>]/.test(entry)
    ? escapeStructuredSingleLineValue(entry)
    : entry;
}

type MetadataPath = { filePath: string; realPath?: string };

export function buildStaticMetadata(
  input: MetadataPath & { kind: string },
  preview: string,
  truncated: boolean,
): Record<string, unknown> {
  return {
    enhancedBy: 'opencode-betterread',
    enhancedPath: input.filePath,
    resolved_path: input.filePath,
    ...(input.realPath && input.realPath !== input.filePath
      ? { real_path: input.realPath }
      : {}),
    kind: input.kind,
    loaded: [],
    preview,
    truncated,
  };
}

export function buildTextMetadata(
  input: MetadataPath,
  result: TextReadResult | NotebookReadResult,
  rendered: RenderedTextResult,
): Record<string, unknown> {
  return {
    ...buildStaticMetadata(
      { ...input, kind: result.kind },
      rendered.preview,
      rendered.truncated,
    ),
    start_line: rendered.startLine,
    end_line: rendered.endLine,
    total_lines: result.totalLines,
    has_more: rendered.hasMore,
    truncated_by_bytes: rendered.truncatedByBytes,
    truncated_by_line_length: rendered.truncatedByLineLength,
    ...(result.kind === 'notebook' ? { notebookMode: result.mode } : {}),
  };
}

export function buildDirectoryMetadata(
  input: MetadataPath,
  result: DirectoryReadResult,
): Record<string, unknown> {
  return {
    ...buildStaticMetadata(
      { ...input, kind: result.kind },
      result.entries.slice(0, 20).map(escapeDirectoryEntry).join('\n'),
      result.hasMore || result.truncatedByBytes,
    ),
    offset: result.offset,
    limit: result.limit,
    total_entries: result.totalEntries,
    total_entries_known: result.totalEntriesKnown,
    ...(result.totalEntriesKnown
      ? {}
      : { scanned_entries: result.totalEntries }),
    entry_count: result.entries.length,
    has_more: result.hasMore,
    truncated_by_bytes: result.truncatedByBytes,
  };
}

export function buildPdfMetadata(
  input: MetadataPath,
  result: PdfReadResult,
): Record<string, unknown> {
  return {
    ...buildStaticMetadata(
      { ...input, kind: result.kind },
      result.pageCount !== undefined
        ? `PDF metadata extracted (${result.pageCount} pages)`
        : 'PDF metadata extracted',
      false,
    ),
    page_count: result.pageCount,
    attachment_support: 'embedded',
    attachment_note: ATTACHMENT_DATA_URL_NOTE,
  };
}

export function buildImageMetadata(
  input: MetadataPath,
  result: ImageInfoResult,
): Record<string, unknown> {
  return {
    ...buildStaticMetadata(
      { ...input, kind: result.kind },
      `Image metadata extracted: ${escapeStructuredSingleLineValue(result.path)}`,
      false,
    ),
    mime: result.mime,
    size_bytes: result.sizeBytes,
    width: result.width,
    height: result.height,
    attachment_support: 'embedded',
    attachment_note: ATTACHMENT_DATA_URL_NOTE,
  };
}
