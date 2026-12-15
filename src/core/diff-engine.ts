import { diffArrays, diffLines } from 'diff';
import type {
  DocumentFormat,
  MinimalEditRange,
  ResolvedAnchorResult,
  ReviewThreadV2,
  RevisionHunkV3,
} from './types.js';

export interface DiffOptions {
  format?: DocumentFormat;
  /** Normalize soft-wrapped paragraph line breaks (eliminates noisy reflow diffs in .tex / wrapped .md). */
  softWrap?: boolean;
}

export interface RejectMergeResult {
  ok: boolean;
  conflict: boolean;
  newDoc: string;
  minimalEdit?: MinimalEditRange;
  reason?: string;
  humanEditedSlice?: string;
}

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/;
const DELIM_RE = /^[\s\u3000，。！？；：、（）【】《》“”‘’,.!?;:()\[\]{}"'<>\/\\|+-=*_~`^@#$%&]+$/;
const MAX_ATOMIC_CMD_LEN = 256;
const MAX_INLINE_MATH_LEN = 128;

function countLinesUpTo(text: string, offset: number): number {
  let line = 1;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function stableShortHash(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * Computes the minimal single-range replacement (`start`, `end`, `insert`) turning `oldText` into `newText`.
 * Used by VS Code / Obsidian WorkspaceEdit so rejecting a hunk NEVER replaces the whole document or jumps cursor/folds!
 */
export function computeMinimalEditRange(oldText: string, newText: string): MinimalEditRange | null {
  if (oldText === newText) return null;
  const minLen = Math.min(oldText.length, newText.length);
  let prefix = 0;
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) === newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix++;
  }
  return {
    start: prefix,
    end: oldText.length - suffix,
    insert: newText.slice(prefix, newText.length - suffix),
  };
}

/**
 * Fail-safe Academic Markdown + LaTeX tokenizer (P0-4):
 * - Protects `\cite`/`\citep`/`\citet`/`\parencite`/`\textcite`/`\autocite`/`\ref`/`\eqref`/`\autoref`/`\cref`/`\Cref`/`\pageref`/`\label`
 * - Enforces strict length/newline bounds so unclosed `$5` or missing `}` NEVER swallows subsequent paragraphs!
 * - Preserves currency (`$50-$100`), Pandoc `[@key]`, decimals, ASCII words, and CJK characters cleanly.
 */
export function tokenizeAcademicV3(text: string, format: DocumentFormat = 'markdown'): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i];

    // Newlines
    if (ch === '\r') {
      if (text[i + 1] === '\n') {
        tokens.push('\r\n');
        i += 2;
      } else {
        tokens.push('\r');
        i++;
      }
      continue;
    }
    if (ch === '\n') {
      tokens.push('\n');
      i++;
      continue;
    }

    // Horizontal whitespace run
    if (ch === ' ' || ch === '\t' || ch === '\u3000') {
      let j = i + 1;
      while (j < n && (text[j] === ' ' || text[j] === '\t' || text[j] === '\u3000')) j++;
      tokens.push(text.slice(i, j));
      i = j;
      continue;
    }

    // LaTeX atomic commands (bounded slice so unclosed brace is strictly fail-safe!)
    if (ch === '\\') {
      const slice = text.slice(i, Math.min(n, i + MAX_ATOMIC_CMD_LEN));
      const atomicRef = slice.match(
        /^\\(?:cite[a-z*]*|parencite|textcite|autocite|footcite|ref|eqref|autoref|cref|Cref|pageref|label)\*?(?:\[[^\]\r\n]{0,80}\]){0,2}\{[^}\r\n]{1,160}\}/,
      );
      if (atomicRef) {
        tokens.push(atomicRef[0]);
        i += atomicRef[0].length;
        continue;
      }
      const cmdMatch = slice.match(/^\\(?:[A-Za-z@]+\*?|[^A-Za-z@\s])/);
      if (cmdMatch) {
        tokens.push(cmdMatch[0]);
        i += cmdMatch[0].length;
        continue;
      }
    }

    // LaTeX comment prefix `%`
    if (format === 'latex' && ch === '%') {
      tokens.push('%');
      i++;
      continue;
    }

    // Currency `$50` / `$50-$100` vs fail-safe bounded inline math `$x_i$`
    if (ch === '$') {
      const slice = text.slice(i, Math.min(n, i + MAX_INLINE_MATH_LEN + 2));
      const curr = slice.match(/^\$\d+(?:[.,]\d+)?(?:\s*[-–—]\s*\$\d+(?:[.,]\d+)?)?/);
      if (curr) {
        tokens.push(curr[0]);
        i += curr[0].length;
        continue;
      }
      // Fail-safe inline math: must close within MAX_INLINE_MATH_LEN on the SAME line without trailing space
      if (text[i + 1] && text[i + 1] !== '$' && text[i + 1] !== ' ' && text[i + 1] !== '\n' && text[i + 1] !== '\r') {
        let j = i + 1;
        const lim = Math.min(n, i + MAX_INLINE_MATH_LEN);
        let closed = false;
        while (j < lim && text[j] !== '\n' && text[j] !== '\r') {
          if (text[j] === '$' && text[j - 1] !== '\\') {
            if (text[j - 1] !== ' ') {
              tokens.push(text.slice(i, j + 1));
              i = j + 1;
              closed = true;
            }
            break;
          }
          j++;
        }
        if (closed) continue;
      }
    }

    // Pandoc citation [@key1; @key2]
    if (ch === '[' && text[i + 1] === '@') {
      const end = text.indexOf(']', i + 2);
      if (end !== -1 && end - i <= 128 && !/[\r\n]/.test(text.slice(i, end))) {
        tokens.push(text.slice(i, end + 1));
        i = end + 1;
        continue;
      }
    }

    // Alphanumeric words / decimals / hyphenated identifiers
    if (/[A-Za-z0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.\-']/.test(text[j])) {
        if ((text[j] === '.' || text[j] === '-' || text[j] === "'") && (j + 1 >= n || !/[A-Za-z0-9]/.test(text[j + 1]))) {
          break;
        }
        j++;
      }
      tokens.push(text.slice(i, j));
      i = j;
      continue;
    }

    // Single CJK character or punctuation symbol
    tokens.push(ch);
    i++;
  }

  return tokens;
}

interface NormalizedWrapView {
  text: string;
  /** Maps each char index k in normalized `text` to exact UTF-16 offset in the ORIGINAL raw string (CRLF-safe!). */
  rawOffsets: number[];
}

interface RawLineSlice {
  /** Line content strictly WITHOUT trailing `\r` or `\n` */
  body: string;
  /** Exact UTF-16 start offset in raw text */
  bodyStart: number;
  /** Trailing line ending (`'\r\n'`, `'\n'`, `'\r'`, or `''` on EOF) */
  eol: string;
  /** Exact UTF-16 offset where `eol` starts */
  eolStart: number;
}

function splitLinesPreserveOffsets(raw: string): RawLineSlice[] {
  const slices: RawLineSlice[] = [];
  let start = 0;
  let i = 0;
  const n = raw.length;
  while (i < n) {
    const ch = raw.charCodeAt(i);
    if (ch === 13 || ch === 10) {
      const eolLen = ch === 13 && i + 1 < n && raw.charCodeAt(i + 1) === 10 ? 2 : 1;
      slices.push({
        body: raw.slice(start, i),
        bodyStart: start,
        eol: raw.slice(i, i + eolLen),
        eolStart: i,
      });
      i += eolLen;
      start = i;
    } else {
      i++;
    }
  }
  if (start <= n) {
    slices.push({
      body: raw.slice(start, n),
      bodyStart: start,
      eol: '',
      eolStart: n,
    });
  }
  return slices;
}

function endsWithUnescapedPercent(line: string): boolean {
  const trimmed = line.trimEnd();
  if (!trimmed.endsWith('%')) return false;
  let bs = 0;
  for (let i = trimmed.length - 2; i >= 0 && trimmed[i] === '\\'; i--) bs++;
  return bs % 2 === 0;
}

function hasUnescapedPercentComment(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '%') {
      let bs = 0;
      for (let k = i - 1; k >= 0 && line[k] === '\\'; k--) bs++;
      if (bs % 2 === 0) return true;
    }
  }
  return false;
}

function isHardLineBoundary(line: string, format: DocumentFormat): boolean {
  const s = line.trim();
  if (!s) return true;
  if (format === 'latex') {
    if (s.startsWith('%')) return true;
    if (/^\\(?:section|subsection|subsubsection|paragraph|chapter|part|begin|end|item|caption|label|includegraphics|documentclass|usepackage|title|author|date|maketitle|bibliography|addbibresource|input|include|subfile|\[|\])/.test(s)) {
      return true;
    }
    if (/\\\\\s*$/.test(s)) return true;
    // Lines with mid-line `% comment` cannot safely fold into the next line
    if (hasUnescapedPercentComment(line) && !endsWithUnescapedPercent(line)) return true;
    return false;
  }
  // Markdown hard breaks (two trailing spaces or trailing `\`) & structural lines
  if (/ {2,}$/.test(line) || /\\$/.test(line)) return true;
  if (/^(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s?|```|~~~|\$\$|\||---\s*$|\*\*\*\s*$)/.test(s)) {
    return true;
  }
  return false;
}

const LATEX_RAW_ENV_BEGIN_RE = /\\begin\{(?:verbatim|lstlisting|minted|tabular\*?|tabularx|longtable|equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?)\}/;
const LATEX_RAW_ENV_END_RE = /\\end\{(?:verbatim|lstlisting|minted|tabular\*?|tabularx|longtable|equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?)\}/;

/**
 * CRLF Offset-Safe Soft-Wrap Normalizer (P0-4):
 * - Strips `\r\n` cleanly inside the comparison view with ZERO stray `\r`
 * - Maps EVERY normalized character index back to its exact UTF-16 offset in the original CRLF/LF string!
 * - Preserves verbatim/tabular/align/code/table/hard-break boundaries and LaTeX `%` line-end continuations (`foo%\nbar` -> `foobar`).
 */
export function buildSoftWrapView(raw: string, format: DocumentFormat): NormalizedWrapView {
  const lines = splitLinesPreserveOffsets(raw);
  const outChars: string[] = [];
  const rawOffsets: number[] = [];

  let inFencedCode = false;
  let latexRawEnvDepth = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const cur = lines[idx];
    const body = cur.body;
    const trimmed = body.trim();

    if (format === 'markdown' && /^(?:```|~~~)/.test(trimmed)) {
      inFencedCode = !inFencedCode;
    }
    if (format === 'latex' && LATEX_RAW_ENV_BEGIN_RE.test(trimmed)) {
      latexRawEnvDepth++;
    }

    const latexJoinPercent =
      format === 'latex' &&
      latexRawEnvDepth === 0 &&
      idx < lines.length - 1 &&
      endsWithUnescapedPercent(body) &&
      !trimmed.startsWith('%');

    // Emit line body chars (excluding trailing `%` when doing LaTeX `foo%\nbar` continuation)
    const emitEnd = latexJoinPercent ? body.trimEnd().length - 1 : body.length;
    for (let k = 0; k < emitEnd; k++) {
      outChars.push(body[k]);
      rawOffsets.push(cur.bodyStart + k);
    }

    if (cur.eol) {
      if (latexJoinPercent) {
        // LaTeX `%` at end of line swallows newline + leading whitespace on next line without inserting space
      } else if (idx < lines.length - 1) {
        const nextLine = lines[idx + 1];
        const nextTrim = nextLine.body.trim();
        const canSoftJoin =
          !inFencedCode &&
          latexRawEnvDepth === 0 &&
          trimmed.length > 0 &&
          nextTrim.length > 0 &&
          !isHardLineBoundary(body, format) &&
          !isHardLineBoundary(nextLine.body, format);

        if (canSoftJoin) {
          const prevLast = trimmed[trimmed.length - 1];
          const nextFirst = nextTrim[0];
          if (CJK_RE.test(prevLast) && CJK_RE.test(nextFirst)) {
            // CJK-to-CJK wrap joins without injecting a space
          } else {
            outChars.push(' ');
            rawOffsets.push(cur.eolStart);
          }
        } else {
          outChars.push('\n');
          rawOffsets.push(cur.eolStart);
        }
      } else {
        outChars.push('\n');
        rawOffsets.push(cur.eolStart);
      }
    }

    if (format === 'latex' && LATEX_RAW_ENV_END_RE.test(trimmed) && latexRawEnvDepth > 0) {
      latexRawEnvDepth--;
    }
  }

  rawOffsets.push(raw.length);
  return { text: outChars.join(''), rawOffsets };
}

/**
 * Builds a CRLF-normalized view WITHOUT soft-wrap folding (still preserves exact UTF-16 raw offsets!).
 */
function buildLfNormalizedView(raw: string): NormalizedWrapView {
  if (!raw.includes('\r')) {
    return {
      text: raw,
      rawOffsets: Array.from({ length: raw.length + 1 }, (_, i) => i),
    };
  }
  const outChars: string[] = [];
  const rawOffsets: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) === 13 && i + 1 < raw.length && raw.charCodeAt(i + 1) === 10) {
      outChars.push('\n');
      rawOffsets.push(i);
      i++; // skip \n
    } else if (raw.charCodeAt(i) === 13) {
      outChars.push('\n');
      rawOffsets.push(i);
    } else {
      outChars.push(raw[i]);
      rawOffsets.push(i);
    }
  }
  rawOffsets.push(raw.length);
  return { text: outChars.join(''), rawOffsets };
}

interface TokenOp {
  kind: 'eq' | 'del' | 'ins';
  tokens: string[];
}

function slideSpuriousMatches(ops: TokenOp[]): TokenOp[] {
  const out = ops.map((o) => ({ kind: o.kind, tokens: [...o.tokens] }));
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 64) {
    changed = false;
    for (let i = 1; i + 1 < out.length; i++) {
      const prev = out[i - 1];
      const cur = out[i];
      const next = out[i + 1];
      if (cur.kind !== 'eq' || prev.kind === 'eq' || next.kind === 'eq') continue;
      const curStr = cur.tokens.join('');
      if (curStr.length <= 2 && prev.kind !== next.kind && (CJK_RE.test(curStr) || DELIM_RE.test(curStr))) {
        const prevLen = prev.tokens.join('').length;
        const nextLen = next.tokens.join('').length;
        if (prevLen >= 4 && nextLen >= 4) {
          out.splice(i, 1, { kind: 'del', tokens: [...cur.tokens] }, { kind: 'ins', tokens: [...cur.tokens] });
          changed = true;
          break;
        }
      }
    }
    for (let i = 0; i + 1 < out.length; ) {
      if (out[i].kind === out[i + 1].kind) {
        out[i].tokens.push(...out[i + 1].tokens);
        out.splice(i + 1, 1);
      } else {
        i++;
      }
    }
  }
  return out;
}

function alignEditsToBoundaries(ops: TokenOp[]): TokenOp[] {
  const out = ops.map((o) => ({ kind: o.kind, tokens: [...o.tokens] }));
  for (let i = 1; i + 1 < out.length; i++) {
    const prev = out[i - 1];
    const cur = out[i];
    const next = out[i + 1];
    if (cur.kind === 'eq' || prev.kind !== 'eq' || next.kind !== 'eq') continue;
    while (cur.tokens.length > 0 && next.tokens.length > 0 && cur.tokens[0] === next.tokens[0]) {
      const tok = cur.tokens.shift()!;
      prev.tokens.push(tok);
      cur.tokens.push(next.tokens.shift()!);
    }
  }
  return out.filter((o) => o.tokens.length > 0);
}

/**
 * Academic Diff Engine v3 (Sideink Core):
 * - Fast O(n) common prefix/suffix trimming before diffLines (massive speedup on 50k-word typing!)
 * - CRLF offset-safe mapping back to original raw UTF-16 offsets
 * - Soft-wrap normalization for `.tex` & hard-wrapped `.md` (preserving verbatim/tabular/code/hard breaks)
 * - Fail-safe LaTeX tokenizer protecting `\cite`/`\citep`/`\cref`/`\eqref`/`\label` & bounded `$...$`
 */
export function computeRevisionsV3(
  rawOld: string,
  rawNew: string,
  options?: DiffOptions,
): RevisionHunkV3[] {
  if (rawOld === rawNew) return [];
  const format: DocumentFormat = options?.format || 'markdown';
  const useSoftWrap = options?.softWrap ?? (format === 'latex');

  const oldView: NormalizedWrapView = useSoftWrap
    ? buildSoftWrapView(rawOld, format)
    : buildLfNormalizedView(rawOld);
  const newView: NormalizedWrapView = useSoftWrap
    ? buildSoftWrapView(rawNew, format)
    : buildLfNormalizedView(rawNew);

  if (oldView.text === newView.text) return [];

  // O(n) line-aligned common prefix/suffix trim so 50k-word edits only diff the changed middle window!
  const oldStr = oldView.text;
  const newStr = newView.text;
  const minLen = Math.min(oldStr.length, newStr.length);
  let pre = 0;
  while (pre < minLen && oldStr.charCodeAt(pre) === newStr.charCodeAt(pre)) pre++;
  // Snap prefix back to start of line so line diffs stay intact
  while (pre > 0 && oldStr.charCodeAt(pre - 1) !== 10) pre--;

  let suf = 0;
  const maxSuf = minLen - pre;
  while (
    suf < maxSuf &&
    oldStr.charCodeAt(oldStr.length - 1 - suf) === newStr.charCodeAt(newStr.length - 1 - suf)
  ) {
    suf++;
  }
  // Snap suffix forward to next newline boundary
  while (suf > 0 && oldStr.charCodeAt(oldStr.length - suf) !== 10) suf--;

  const oldMid = oldStr.slice(pre, oldStr.length - suf);
  const newMid = newStr.slice(pre, newStr.length - suf);

  const lineParts = diffLines(oldMid, newMid);
  const rawHunks: Array<{ oldStart: number; oldEnd: number; newStart: number; newEnd: number }> = [];

  let oldCursor = pre;
  let newCursor = pre;
  let i = 0;

  while (i < lineParts.length) {
    const part = lineParts[i];
    if (!part.added && !part.removed) {
      oldCursor += part.value.length;
      newCursor += part.value.length;
      i++;
      continue;
    }

    let blockOld = '';
    let blockNew = '';
    const blockOldStart = oldCursor;
    const blockNewStart = newCursor;

    while (i < lineParts.length && (lineParts[i].added || lineParts[i].removed)) {
      if (lineParts[i].removed) {
        blockOld += lineParts[i].value;
        oldCursor += lineParts[i].value.length;
      } else if (lineParts[i].added) {
        blockNew += lineParts[i].value;
        newCursor += lineParts[i].value.length;
      }
      i++;
    }

    if (blockOld && blockNew && blockOld.length + blockNew.length <= 40000) {
      const oldTokens = tokenizeAcademicV3(blockOld, format);
      const newTokens = tokenizeAcademicV3(blockNew, format);
      const rawOps: TokenOp[] = diffArrays(oldTokens, newTokens).map((tp) => ({
        kind: tp.removed ? 'del' : tp.added ? 'ins' : 'eq',
        tokens: tp.value,
      }));
      const cleanOps = alignEditsToBoundaries(slideSpuriousMatches(rawOps));

      let subOld = blockOldStart;
      let subNew = blockNewStart;
      let j = 0;
      while (j < cleanOps.length) {
        const op = cleanOps[j];
        if (op.kind === 'eq') {
          const len = op.tokens.join('').length;
          subOld += len;
          subNew += len;
          j++;
          continue;
        }
        const hOldStart = subOld;
        const hNewStart = subNew;
        while (j < cleanOps.length && cleanOps[j].kind !== 'eq') {
          const len = cleanOps[j].tokens.join('').length;
          if (cleanOps[j].kind === 'del') subOld += len;
          else subNew += len;
          j++;
        }
        while (
          j + 1 < cleanOps.length &&
          cleanOps[j].kind === 'eq' &&
          subOld > hOldStart &&
          subNew > hNewStart &&
          cleanOps[j].tokens.join('').length <= 2 &&
          !/\n/.test(cleanOps[j].tokens.join(''))
        ) {
          const gapLen = cleanOps[j].tokens.join('').length;
          subOld += gapLen;
          subNew += gapLen;
          j++;
          while (j < cleanOps.length && cleanOps[j].kind !== 'eq') {
            const len = cleanOps[j].tokens.join('').length;
            if (cleanOps[j].kind === 'del') subOld += len;
            else subNew += len;
            j++;
          }
        }
        rawHunks.push({ oldStart: hOldStart, oldEnd: subOld, newStart: hNewStart, newEnd: subNew });
      }
    } else {
      rawHunks.push({
        oldStart: blockOldStart,
        oldEnd: blockOldStart + blockOld.length,
        newStart: blockNewStart,
        newEnd: blockNewStart + blockNew.length,
      });
    }
  }

  const hunks: RevisionHunkV3[] = [];
  const seenIds = new Map<string, number>();

  for (const rh of rawHunks) {
    const rawOldStart = oldView.rawOffsets[Math.min(rh.oldStart, oldView.rawOffsets.length - 1)];
    const rawOldEnd = oldView.rawOffsets[Math.min(rh.oldEnd, oldView.rawOffsets.length - 1)];
    const rawNewStart = newView.rawOffsets[Math.min(rh.newStart, newView.rawOffsets.length - 1)];
    const rawNewEnd = newView.rawOffsets[Math.min(rh.newEnd, newView.rawOffsets.length - 1)];

    const oldText = rawOld.slice(rawOldStart, rawOldEnd);
    const newText = rawNew.slice(rawNewStart, rawNewEnd);
    if (oldText === newText) continue;

    const type: RevisionHunkV3['type'] = !oldText ? 'insert' : !newText ? 'delete' : 'replace';
    const baseSig = `rev_${stableShortHash(`${type}|${oldText}|${newText}|${rawNew.slice(Math.max(0, rawNewStart - 20), rawNewStart)}`)}`;
    const occ = seenIds.get(baseSig) || 0;
    seenIds.set(baseSig, occ + 1);
    const id = occ === 0 ? baseSig : `${baseSig}_${occ}`;

    hunks.push({
      id,
      type,
      oldStart: rawOldStart,
      oldEnd: rawOldEnd,
      newStart: rawNewStart,
      newEnd: rawNewEnd,
      oldText,
      newText,
      oldLine: countLinesUpTo(rawOld, rawOldStart),
      newLine: countLinesUpTo(rawNew, rawNewStart),
      contextBefore: rawNew.slice(Math.max(0, rawNewStart - 32), rawNewStart),
      contextAfter: rawNew.slice(rawNewEnd, Math.min(rawNew.length, rawNewEnd + 32)),
    });
  }

  return hunks;
}

export function acceptHunkOnBaseline(baseline: string, hunk: RevisionHunkV3): string {
  return baseline.slice(0, hunk.oldStart) + hunk.newText + baseline.slice(hunk.oldEnd);
}

/**
 * Option C `diff3` Human-Edit-Preserving Hunk Reject (P0-3):
 * Always returns `minimalEdit` (`{ start, end, insert }`) so editors apply ONLY the exact hunk range
 * without replacing the entire document or clobbering concurrent human edits!
 */
export function rejectHunkWithMerge(
  baseline: string,
  aiCheckpoint: string | null,
  currentDoc: string,
  hunk: RevisionHunkV3,
): RejectMergeResult {
  const refAfter = aiCheckpoint ?? currentDoc;

  // Fast path: exact match at hunk range with surrounding context intact
  if (
    currentDoc.slice(hunk.newStart, hunk.newEnd) === hunk.newText &&
    (hunk.contextBefore.length === 0 ||
      currentDoc.slice(Math.max(0, hunk.newStart - hunk.contextBefore.length), hunk.newStart) === hunk.contextBefore)
  ) {
    const newDoc = currentDoc.slice(0, hunk.newStart) + hunk.oldText + currentDoc.slice(hunk.newEnd);
    return {
      ok: true,
      conflict: false,
      newDoc,
      minimalEdit: { start: hunk.newStart, end: hunk.newEnd, insert: hunk.oldText },
    };
  }

  // 3-way projection from aiCheckpoint (A) -> currentDoc (C)
  const humanHunks = computeRevisionsV3(refAfter, currentDoc, { softWrap: false });

  let delta = 0;
  for (const hh of humanHunks) {
    if (hh.oldEnd <= hunk.newStart && (hh.oldEnd < hunk.newStart || hh.oldStart < hunk.newStart)) {
      delta += hh.newText.length - hh.oldText.length;
      continue;
    }
    if (hh.oldStart >= hunk.newEnd && (hh.oldStart > hunk.newEnd || hh.oldEnd > hunk.newEnd)) {
      continue;
    }
    const mappedStart = Math.max(0, Math.min(currentDoc.length, hunk.newStart + delta));
    const mappedEnd = Math.max(mappedStart, Math.min(currentDoc.length, hunk.newEnd + delta + (hh.newText.length - hh.oldText.length)));
    return {
      ok: false,
      conflict: true,
      newDoc: currentDoc,
      reason: 'Human edited text overlapping this AI revision hunk; refusing to overwrite manual edits.',
      humanEditedSlice: currentDoc.slice(mappedStart, mappedEnd),
    };
  }

  const shiftedStart = hunk.newStart + delta;
  const shiftedEnd = hunk.newEnd + delta;
  if (
    shiftedStart >= 0 &&
    shiftedEnd <= currentDoc.length &&
    currentDoc.slice(shiftedStart, shiftedEnd) === hunk.newText
  ) {
    const newDoc = currentDoc.slice(0, shiftedStart) + hunk.oldText + currentDoc.slice(shiftedEnd);
    return {
      ok: true,
      conflict: false,
      newDoc,
      minimalEdit: { start: shiftedStart, end: shiftedEnd, insert: hunk.oldText },
    };
  }

  if (baseline === currentDoc) {
    return { ok: true, conflict: false, newDoc: currentDoc };
  }

  return {
    ok: false,
    conflict: true,
    newDoc: currentDoc,
    reason: 'Target hunk could not be safely located without risking concurrent human edits.',
  };
}

function normalizeImageRef(src: string): string {
  return src
    .trim()
    .replace(/^<|>$/g, '')
    .replace(/\\/g, '/')
    .replace(/[?#].*$/, '')
    .replace(/^(?:\.\/)+/, '')
    .toLowerCase();
}

export function imageRefsMatchSafe(a: string, b: string): boolean {
  const na = normalizeImageRef(a);
  const nb = normalizeImageRef(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const stripExt = (s: string) => s.replace(/\.(?:png|jpe?g|gif|webp|svg|pdf|eps|bmp)$/i, '');
  if (stripExt(na) === stripExt(nb)) return true;
  if (!na.includes('/') || !nb.includes('/')) {
    const ba = na.split('/').pop() || '';
    const bb = nb.split('/').pop() || '';
    return Boolean(ba && (ba === bb || stripExt(ba) === stripExt(bb)));
  }
  return false;
}

function lineOffset(text: string, oneBasedLine: number): number {
  if (oneBasedLine <= 1) return 0;
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      if (line === oneBasedLine) return i + 1;
    }
  }
  return text.length;
}

/**
 * 4-Tier Anti-Drift Anchor Resolver for BOTH Markdown (.md) and LaTeX (.tex) (CRLF-safe!).
 */
export function resolveThreadAnchor(
  docText: string,
  thread: Pick<ReviewThreadV2, 'anchor' | 'quote' | 'lineHint'>,
  revisions: RevisionHunkV3[] = [],
): ResolvedAnchorResult {
  if (thread.anchor.kind === 'figure') {
    const targetSrc = thread.anchor.src;
    const slices = splitLinesPreserveOffsets(docText);
    for (let i = 0; i < slices.length; i++) {
      const line = slices[i].body;
      const matches = [
        line.match(/!\[[^\]]*\]\((?:<([^>\n]+)>|([^\n)]+?))(?:\s+["'][^"']*["'])?\)/),
        line.match(/!\[\[([^\]|\n]+?)(?:\|[^\]]*)?\]\]/),
        line.match(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i),
        line.match(/\\includegraphics(?:\[[^\]]*\])?\{([^}\n]+)\}/),
      ];
      for (const m of matches) {
        const candidate = (m?.[1] || m?.[2] || '').trim();
        if (candidate && imageRefsMatchSafe(candidate, targetSrc)) {
          return {
            from: slices[i].bodyStart,
            to: slices[i].bodyStart + line.length,
            line: i + 1,
            tier: 'figure-line',
            deleted: false,
            stale: thread.anchor.stale,
          };
        }
      }
    }
    const fbOff = lineOffset(docText, Math.max(1, thread.lineHint || 1));
    return {
      from: fbOff,
      to: fbOff,
      line: countLinesUpTo(docText, fbOff),
      tier: 'line-fallback',
      deleted: true,
      stale: thread.anchor.stale,
    };
  }

  const quote = (thread.anchor.quote || thread.quote || '').trim();
  const prefix = thread.anchor.prefix || '';
  const suffix = thread.anchor.suffix || '';
  const hint = Math.max(1, thread.anchor.lineHint || thread.lineHint || 1);

  if (quote) {
    const hits: number[] = [];
    let from = 0;
    while (from < docText.length) {
      const idx = docText.indexOf(quote, from);
      if (idx === -1) break;
      hits.push(idx);
      from = idx + Math.max(1, quote.length);
    }
    if (hits.length > 0) {
      let bestIdx = hits[0];
      let bestScore = -Infinity;
      for (const idx of hits) {
        let score = 0;
        if (prefix) {
          const before = docText.slice(Math.max(0, idx - prefix.length), idx);
          if (before === prefix) score += 100;
          else if (before.endsWith(prefix.slice(-12))) score += 40;
        }
        if (suffix) {
          const after = docText.slice(idx + quote.length, idx + quote.length + suffix.length);
          if (after === suffix) score += 100;
          else if (after.startsWith(suffix.slice(0, 12))) score += 40;
        }
        const ln = countLinesUpTo(docText, idx);
        score -= Math.abs(ln - hint) * 0.5;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = idx;
        }
      }
      return {
        from: bestIdx,
        to: bestIdx + quote.length,
        line: countLinesUpTo(docText, bestIdx),
        tier: bestScore >= 40 ? 'exact-context' : 'exact-quote',
        deleted: false,
      };
    }

    // Tier 2: Soft-wrap / CRLF collapsed whitespace match
    const normQuote = quote.replace(/\s+/g, ' ');
    if (normQuote.length >= 4) {
      const escaped = normQuote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
      const re = new RegExp(escaped, 'g');
      const m = re.exec(docText);
      if (m) {
        return {
          from: m.index,
          to: m.index + m[0].length,
          line: countLinesUpTo(docText, m.index),
          tier: 'normalized-whitespace',
          deleted: false,
        };
      }
    }

    // Tier 3: Deleted-text tombstone pinning
    for (const h of revisions) {
      if (h.oldText && h.oldText.includes(quote)) {
        const pinPos = Math.max(0, Math.min(docText.length, h.newStart));
        return {
          from: pinPos,
          to: pinPos,
          line: countLinesUpTo(docText, pinPos),
          tier: 'deleted-tombstone',
          deleted: true,
        };
      }
    }
    if (prefix.trim().length >= 8) {
      const tail = prefix.trim().slice(-24);
      const pIdx = docText.indexOf(tail);
      if (pIdx !== -1) {
        const pinPos = pIdx + tail.length;
        return {
          from: pinPos,
          to: pinPos,
          line: countLinesUpTo(docText, pinPos),
          tier: 'deleted-tombstone',
          deleted: true,
        };
      }
    }
    if (suffix.trim().length >= 8) {
      const head = suffix.trim().slice(0, 24);
      const sIdx = docText.indexOf(head);
      if (sIdx !== -1) {
        return {
          from: sIdx,
          to: sIdx,
          line: countLinesUpTo(docText, sIdx),
          tier: 'deleted-tombstone',
          deleted: true,
        };
      }
    }
  }

  const fbOff = lineOffset(docText, hint);
  return {
    from: fbOff,
    to: fbOff,
    line: countLinesUpTo(docText, fbOff),
    tier: 'line-fallback',
    deleted: Boolean(quote),
  };
}
