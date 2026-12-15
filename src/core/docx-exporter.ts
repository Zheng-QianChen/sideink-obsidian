import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { computeRevisionsV3, resolveThreadAnchor } from './diff-engine.js';
import type { ReviewThreadV2, RevisionHunkV3 } from './types.js';

export interface DocxExportOptions {
  absFilePath: string;
  content: string;
  baselineContent?: string | null;
  threads?: ReviewThreadV2[];
  outputPath?: string;
  workspaceRoot?: string;
  includeTrackChanges?: boolean;
  includeComments?: boolean;
  includeResolvedComments?: boolean;
  softWrap?: boolean;
  defaultAuthor?: string;
}

export interface DocxExportResult {
  outputPath: string;
  anchoredComments: number;
  fallbackComments: number;
  hunkCount: number;
  embeddedFigures: number;
  bytes: number;
}

// ==================== Minimal Zero-Dependency ZIP Writer (STORE / DEFLATE) ====================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  data: Buffer;
}

function buildZipBuffer(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const raw = entry.data;
    const checksum = crc32(raw);
    const deflated = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(dosTime, 10);
    localHdr.writeUInt16LE(dosDate, 12);
    localHdr.writeUInt32LE(checksum, 14);
    localHdr.writeUInt32LE(payload.length, 18);
    localHdr.writeUInt32LE(raw.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, payload);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0x0800, 8);
    centralHdr.writeUInt16LE(method, 10);
    centralHdr.writeUInt16LE(dosTime, 12);
    centralHdr.writeUInt16LE(dosDate, 14);
    centralHdr.writeUInt32LE(checksum, 16);
    centralHdr.writeUInt32LE(payload.length, 20);
    centralHdr.writeUInt32LE(raw.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// ==================== OOXML Escaping & Image Dimension Helpers ====================

function stripIllegalXmlChars(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (
      (c >= 0x00 && c <= 0x08) ||
      c === 0x0b ||
      c === 0x0c ||
      (c >= 0x0e && c <= 0x1f) ||
      c === 0xfffe ||
      c === 0xffff
    ) {
      continue;
    }
    out += s[i];
  }
  return out;
}

function xmlEsc(s: string): string {
  // Strip illegal XML 1.0 control chars except \t, \n, \r
  return stripIllegalXmlChars(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getImageDimensions(buf: Buffer, ext: string): { w: number; h: number } {
  const low = ext.toLowerCase();
  if (low === '.png' && buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    if (w > 0 && h > 0) return { w, h };
  }
  if ((low === '.jpg' || low === '.jpeg') && buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      const segLen = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const h = buf.readUInt16BE(i + 5);
        const w = buf.readUInt16BE(i + 7);
        if (w > 0 && h > 0) return { w, h };
      }
      if (segLen < 2) break;
      i += 2 + segLen;
    }
  }
  return { w: 800, h: 500 };
}

interface EmbeddedMedia {
  relId: string;
  fileName: string;
  ext: string;
  data: Buffer;
  cx: number;
  cy: number;
  docPrId: number;
}

interface PositionedComment {
  numId: number;
  thread: ReviewThreadV2;
  from: number;
  to: number;
  deleted: boolean;
  anchored: boolean;
}

interface TextSegment {
  kind: 'eq' | 'ins' | 'del';
  text: string;
  docFrom: number;
  docTo: number;
  hunkId?: string;
}

function buildRunXml(
  text: string,
  opts?: { bold?: boolean; italic?: boolean; code?: boolean; strike?: boolean; color?: string; del?: boolean },
): string {
  if (!text) return '';
  const rPrParts: string[] = [];
  if (opts?.bold) rPrParts.push('<w:b/>');
  if (opts?.italic) rPrParts.push('<w:i/>');
  if (opts?.strike) rPrParts.push('<w:strike/>');
  if (opts?.color) rPrParts.push(`<w:color w:val="${opts.color}"/>`);
  if (opts?.code) {
    rPrParts.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>');
    rPrParts.push('<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>');
  }
  const rPr = rPrParts.length > 0 ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : '';
  const tag = opts?.del ? 'w:delText' : 'w:t';
  const parts = text.split('\n');
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) out += '<w:r><w:br/></w:r>';
    if (parts[i].length > 0) {
      out += `<w:r>${rPr}<${tag} xml:space="preserve">${xmlEsc(parts[i])}</${tag}></w:r>`;
    }
  }
  return out;
}

function renderFormattedInlineRuns(text: string, isDel: boolean): string {
  if (!text) return '';
  const re = /(\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`)/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      out += buildRunXml(text.slice(last, m.index), { del: isDel });
    }
    const tok = m[0];
    if (tok.startsWith('**') && tok.endsWith('**')) {
      out += buildRunXml(tok.slice(2, -2), { bold: true, del: isDel });
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      out += buildRunXml(tok.slice(1, -1), { italic: true, del: isDel });
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      out += buildRunXml(tok.slice(1, -1), { code: true, del: isDel });
    }
    last = m.index + tok.length;
  }
  if (last < text.length) {
    out += buildRunXml(text.slice(last), { del: isDel });
  }
  return out;
}

interface ParsedBlock {
  kind: 'heading' | 'paragraph' | 'quote' | 'code' | 'math' | 'table' | 'figure' | 'list';
  level?: number;
  rawStart: number;
  rawEnd: number;
  textStart: number;
  text: string;
  figSrc?: string;
  figCaption?: string;
  tableRows?: string[][];
}

function parseFrontmatter(content: string): { meta: Record<string, string>; bodyStart: number } {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return { meta: {}, bodyStart: 0 };
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
    if (kv) {
      meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, '');
    }
  }
  return { meta, bodyStart: m[0].length };
}

function parseBlocksWithOffsets(content: string, startAt: number): ParsedBlock[] {
  const lines: Array<{ text: string; start: number; end: number }> = [];
  let pos = startAt;
  const n = content.length;
  while (pos <= n) {
    const nl = content.indexOf('\n', pos);
    if (nl === -1) {
      lines.push({ text: content.slice(pos).replace(/\r$/, ''), start: pos, end: n });
      break;
    }
    const rawLine = content.slice(pos, nl).replace(/\r$/, '');
    lines.push({ text: rawLine, start: pos, end: nl });
    pos = nl + 1;
    if (pos === n) break;
  }

  const blocks: ParsedBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const cur = lines[i];
    const trimmed = cur.text.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code
    const fence = cur.text.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      const marker = fence[1][0];
      const minLen = fence[1].length;
      const startLine = i;
      i++;
      const codeLines: string[] = [];
      while (i < lines.length && !new RegExp(`^\\s*${marker}{${minLen},}\\s*$`).test(lines[i].text)) {
        codeLines.push(lines[i].text);
        i++;
      }
      const endOffset = i < lines.length ? lines[i].end : lines[lines.length - 1].end;
      if (i < lines.length) i++;
      blocks.push({
        kind: 'code',
        rawStart: lines[startLine].start,
        rawEnd: endOffset,
        textStart: lines[startLine].start,
        text: codeLines.join('\n'),
      });
      continue;
    }

    // Display math $$ ... $$
    if (/^\s*\$\$/.test(cur.text)) {
      const startLine = i;
      if (/^\s*\$\$[\s\S]+\$\$\s*$/.test(cur.text)) {
        const inner = cur.text.trim().replace(/^\$\$/, '').replace(/\$\$$/, '').trim();
        blocks.push({
          kind: 'math',
          rawStart: cur.start,
          rawEnd: cur.end,
          textStart: cur.start,
          text: inner,
        });
        i++;
      } else {
        i++;
        const mathLines: string[] = [];
        while (i < lines.length && !/^\s*\$\$\s*$/.test(lines[i].text)) {
          mathLines.push(lines[i].text);
          i++;
        }
        const endOffset = i < lines.length ? lines[i].end : lines[lines.length - 1].end;
        if (i < lines.length) i++;
        blocks.push({
          kind: 'math',
          rawStart: lines[startLine].start,
          rawEnd: endOffset,
          textStart: lines[startLine].start,
          text: mathLines.join('\n').trim(),
        });
      }
      continue;
    }

    // GFM Table
    if (
      cur.text.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1].text)
    ) {
      const startLine = i;
      const parseRow = (s: string) =>
        s
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const rows: string[][] = [parseRow(cur.text)];
      i += 2;
      while (i < lines.length && lines[i].text.trim() && lines[i].text.includes('|')) {
        rows.push(parseRow(lines[i].text));
        i++;
      }
      blocks.push({
        kind: 'table',
        rawStart: lines[startLine].start,
        rawEnd: lines[i - 1].end,
        textStart: lines[startLine].start,
        text: '',
        tableRows: rows,
      });
      continue;
    }

    // Standalone image: ![caption](path) or ![[path|caption]]
    const mdImg = trimmed.match(/^!\[([^\]]*)\]\((?:<([^>]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\)$/);
    const wikiImg = trimmed.match(/^!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]$/);
    if (mdImg || wikiImg) {
      const figSrc = (mdImg ? mdImg[2] || mdImg[3] : wikiImg![1]).trim();
      const figCaption = (mdImg ? mdImg[1] : wikiImg![2] || '').trim();
      blocks.push({
        kind: 'figure',
        rawStart: cur.start,
        rawEnd: cur.end,
        textStart: cur.start,
        text: trimmed,
        figSrc,
        figCaption,
      });
      i++;
      continue;
    }

    // Heading
    const hm = cur.text.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      const prefixLen = cur.text.length - hm[2].length;
      blocks.push({
        kind: 'heading',
        level: hm[1].length,
        rawStart: cur.start,
        rawEnd: cur.end,
        textStart: cur.start + prefixLen,
        text: hm[2],
      });
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(cur.text)) {
      const startLine = i;
      const qLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i].text)) {
        qLines.push(lines[i].text.replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push({
        kind: 'quote',
        rawStart: lines[startLine].start,
        rawEnd: lines[i - 1].end,
        textStart: lines[startLine].start,
        text: qLines.join('\n'),
      });
      continue;
    }

    // Bullet / numbered list item
    const lm = cur.text.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);
    if (lm) {
      const prefixLen = cur.text.length - lm[1].length;
      blocks.push({
        kind: 'list',
        rawStart: cur.start,
        rawEnd: cur.end,
        textStart: cur.start + prefixLen,
        text: lm[1],
      });
      i++;
      continue;
    }

    // Paragraph (contiguous prose lines)
    const startLine = i;
    i++;
    while (
      i < lines.length &&
      lines[i].text.trim() &&
      !/^\s*(?:```|~~~|\$\$|#{1,6}\s|>\s?|[-*+]\s|\d+\.\s|!\[)/.test(lines[i].text) &&
      !(lines[i].text.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?/.test(lines[i + 1].text))
    ) {
      i++;
    }
    const rawStart = lines[startLine].start;
    const rawEnd = lines[i - 1].end;
    blocks.push({
      kind: 'paragraph',
      rawStart,
      rawEnd,
      textStart: rawStart,
      text: content.slice(rawStart, rawEnd),
    });
  }

  return blocks;
}

function buildBlockSegments(
  content: string,
  rangeStart: number,
  rangeEnd: number,
  hunks: RevisionHunkV3[],
): TextSegment[] {
  const segs: TextSegment[] = [];
  let cursor = rangeStart;

  for (const h of hunks) {
    if (h.newEnd < rangeStart) continue;
    if (h.newStart > rangeEnd) break;
    if (h.newStart === rangeEnd && h.newEnd === rangeEnd && h.type !== 'delete') continue;

    const hStart = Math.max(rangeStart, h.newStart);
    const hEnd = Math.min(rangeEnd, h.newEnd);
    if (hStart > cursor) {
      segs.push({ kind: 'eq', text: content.slice(cursor, hStart), docFrom: cursor, docTo: hStart });
    }
    if (h.oldText && h.newStart >= rangeStart && h.newStart <= rangeEnd) {
      segs.push({ kind: 'del', text: h.oldText, docFrom: hStart, docTo: hStart, hunkId: h.id });
    }
    if (hEnd > hStart) {
      segs.push({ kind: 'ins', text: content.slice(hStart, hEnd), docFrom: hStart, docTo: hEnd, hunkId: h.id });
    }
    cursor = Math.max(cursor, hEnd);
  }

  if (cursor < rangeEnd) {
    segs.push({ kind: 'eq', text: content.slice(cursor, rangeEnd), docFrom: cursor, docTo: rangeEnd });
  }
  return segs;
}

function resolveLocalImageFile(
  rawSrc: string,
  docAbsPath: string,
  workspaceRoot: string,
  annotatedRelPath?: string,
): string | null {
  const wsNorm = path.resolve(workspaceRoot).toLowerCase();
  const candidates: string[] = [];
  if (annotatedRelPath) {
    candidates.push(path.resolve(workspaceRoot, annotatedRelPath));
  }
  const cleaned = rawSrc.trim().split(/[?#]/)[0];
  if (cleaned && !/^(https?:|data:)/i.test(cleaned)) {
    const docDir = path.dirname(docAbsPath);
    candidates.push(
      path.resolve(docDir, cleaned),
      path.resolve(workspaceRoot, cleaned),
      path.resolve(docDir, 'figures', cleaned),
      path.resolve(docDir, 'images', cleaned),
      path.resolve(docDir, 'assets', cleaned),
    );
  }
  for (const cand of candidates) {
    const norm = path.resolve(cand);
    if (!norm.toLowerCase().startsWith(wsNorm)) continue;
    if (fs.existsSync(norm) && fs.statSync(norm).isFile()) {
      const ext = path.extname(norm).toLowerCase();
      if (ext === '.png' || ext === '.jpg' || ext === '.jpeg') {
        return norm;
      }
    }
  }
  return null;
}

function buildDrawingParagraphXml(media: EmbeddedMedia, caption: string, commentIds: number[]): string {
  const startTags = commentIds.map((id) => `<w:commentRangeStart w:id="${id}"/>`).join('');
  const endTags = commentIds
    .map((id) => `<w:commentRangeEnd w:id="${id}"/><w:r><w:commentReference w:id="${id}"/></w:r>`)
    .join('');

  const imgP = `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="120" w:after="60"/></w:pPr>${startTags}<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${media.cx}" cy="${media.cy}"/><wp:docPr id="${media.docPrId}" name="${xmlEsc(media.fileName)}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${media.docPrId}" name="${xmlEsc(media.fileName)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${media.relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${media.cx}" cy="${media.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>${endTags}</w:p>`;

  const capP = caption
    ? `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="160"/></w:pPr><w:r><w:rPr><w:i/><w:color w:val="475569"/><w:sz w:val="19"/></w:rPr><w:t xml:space="preserve">${xmlEsc(caption)}</w:t></w:r></w:p>`
    : '';
  return imgP + capP;
}

/**
 * Pure-Node zero-dependency native Word (.docx) OOXML exporter:
 * - Native Word Track Changes (`<w:ins>`, `<w:del>`, `<w:delText>`)
 * - Native Word Margin Comments (`word/comments.xml` + anchored `<w:commentRangeStart/End>`)
 * - Headings, paragraphs, inline formatting, lists, blockquotes, math blocks, GFM tables, and embedded PNG/JPEG figures
 * - Zero Python, zero external dependencies, 100% offline, < 20 ms!
 */
export function exportMarkdownToDocx(options: DocxExportOptions): DocxExportResult {
  const absPath = path.resolve(options.absFilePath);
  const wsRoot = path.resolve(options.workspaceRoot || path.dirname(absPath));
  const includeTrackChanges = options.includeTrackChanges !== false;
  const includeComments = options.includeComments !== false;
  const includeResolved = options.includeResolvedComments !== false;
  const defaultAuthor = options.defaultAuthor || 'Author';
  const nowIso = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

  const content = options.content.replace(/\r\n?/g, '\n');
  const baseline = options.baselineContent !== undefined && options.baselineContent !== null
    ? options.baselineContent.replace(/\r\n?/g, '\n')
    : null;

  const hunks: RevisionHunkV3[] =
    includeTrackChanges && baseline !== null
      ? computeRevisionsV3(baseline, content, { format: 'markdown', softWrap: options.softWrap !== false })
      : [];

  const rawThreads = (options.threads || []).filter((t) => includeComments && (includeResolved || t.status === 'open'));
  const positionedComments: PositionedComment[] = rawThreads.map((thread, idx) => {
    const resolved = resolveThreadAnchor(content, thread, hunks);
    return {
      numId: idx + 1,
      thread,
      from: resolved.from,
      to: Math.max(resolved.from, resolved.to),
      deleted: resolved.deleted,
      anchored: false,
    };
  });

  const { meta, bodyStart } = parseFrontmatter(content);
  const blocks = parseBlocksWithOffsets(content, bodyStart);

  const mediaList: EmbeddedMedia[] = [];
  let revIdCounter = 100;
  let bodyXml = '';

  // Frontmatter academic header block
  if (meta.title) {
    bodyXml += `<w:p><w:pPr><w:pStyle w:val="Title"/><w:spacing w:after="100"/></w:pPr>${buildRunXml(meta.title, { bold: true })}</w:p>`;
  }
  if (meta.author) {
    bodyXml += `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:after="160"/></w:pPr><w:r><w:rPr><w:color w:val="475569"/></w:rPr><w:t xml:space="preserve">${xmlEsc(meta.author)}</w:t></w:r></w:p>`;
  }
  if (meta.abstract) {
    bodyXml += `<w:p><w:pPr><w:ind w:left="360" w:right="360"/><w:spacing w:after="200"/></w:pPr>${buildRunXml('Abstract: ', { bold: true })}${buildRunXml(meta.abstract)}</w:p>`;
  }

  const renderSegmentedParagraph = (
    pPrXml: string,
    rangeStart: number,
    rangeEnd: number,
  ): string => {
    const segs = buildBlockSegments(content, rangeStart, rangeEnd, hunks);

    // Find text comments overlapping this block
    const blockComments = positionedComments.filter(
      (c) =>
        !c.anchored &&
        c.thread.anchor.kind === 'text' &&
        c.from >= rangeStart &&
        c.from <= rangeEnd,
    );

    // Split segments at exact comment boundaries so `<w:commentRangeStart/End>` wraps the exact quoted span!
    const cuts = new Set<number>();
    for (const c of blockComments) {
      cuts.add(Math.max(rangeStart, Math.min(rangeEnd, c.from)));
      cuts.add(Math.max(rangeStart, Math.min(rangeEnd, c.to)));
    }

    const splitSegs: TextSegment[] = [];
    for (const seg of segs) {
      if (seg.kind === 'del') {
        splitSegs.push(seg);
        continue;
      }
      const innerCuts = Array.from(cuts)
        .filter((p) => p > seg.docFrom && p < seg.docTo)
        .sort((a, b) => a - b);
      if (innerCuts.length === 0) {
        splitSegs.push(seg);
        continue;
      }
      let curOff = seg.docFrom;
      for (const cut of innerCuts) {
        splitSegs.push({
          kind: seg.kind,
          text: content.slice(curOff, cut),
          docFrom: curOff,
          docTo: cut,
          hunkId: seg.hunkId,
        });
        curOff = cut;
      }
      if (curOff < seg.docTo) {
        splitSegs.push({
          kind: seg.kind,
          text: content.slice(curOff, seg.docTo),
          docFrom: curOff,
          docTo: seg.docTo,
          hunkId: seg.hunkId,
        });
      }
    }

    const opened = new Set<number>();
    const closed = new Set<number>();
    let innerXml = '';

    const openAt = (pos: number) => {
      for (const c of blockComments) {
        const cStart = Math.max(rangeStart, Math.min(rangeEnd, c.from));
        if (!opened.has(c.numId) && cStart === pos) {
          innerXml += `<w:commentRangeStart w:id="${c.numId}"/>`;
          opened.add(c.numId);
          c.anchored = true;
        }
      }
    };

    const closeAt = (pos: number) => {
      for (const c of blockComments) {
        const cEnd = Math.max(rangeStart, Math.min(rangeEnd, c.to));
        if (opened.has(c.numId) && !closed.has(c.numId) && cEnd === pos) {
          innerXml += `<w:commentRangeEnd w:id="${c.numId}"/><w:r><w:commentReference w:id="${c.numId}"/></w:r>`;
          closed.add(c.numId);
        }
      }
    };

    for (const seg of splitSegs) {
      if (seg.kind !== 'del') openAt(seg.docFrom);
      if (seg.kind === 'eq') {
        innerXml += renderFormattedInlineRuns(seg.text, false);
      } else if (seg.kind === 'del') {
        const id = revIdCounter++;
        innerXml += `<w:del w:id="${id}" w:author="${xmlEsc(defaultAuthor)}" w:date="${nowIso}">${buildRunXml(seg.text, { del: true })}</w:del>`;
      } else {
        const id = revIdCounter++;
        innerXml += `<w:ins w:id="${id}" w:author="${xmlEsc(defaultAuthor)}" w:date="${nowIso}">${renderFormattedInlineRuns(seg.text, false)}</w:ins>`;
      }
      if (seg.kind !== 'del') closeAt(seg.docTo);
    }

    // Handle zero-width (deleted pin) or end-of-block comments cleanly
    for (const c of blockComments) {
      if (!opened.has(c.numId)) {
        innerXml += `<w:commentRangeStart w:id="${c.numId}"/>`;
        opened.add(c.numId);
        c.anchored = true;
      }
      if (!closed.has(c.numId)) {
        innerXml += `<w:commentRangeEnd w:id="${c.numId}"/><w:r><w:commentReference w:id="${c.numId}"/></w:r>`;
        closed.add(c.numId);
      }
    }

    return `<w:p>${pPrXml}${innerXml}</w:p>`;
  };

  for (const blk of blocks) {
    if (blk.kind === 'heading') {
      const lvl = Math.max(1, Math.min(4, blk.level || 1));
      bodyXml += renderSegmentedParagraph(`<w:pPr><w:pStyle w:val="Heading${lvl}"/></w:pPr>`, blk.textStart, blk.rawEnd);
    } else if (blk.kind === 'paragraph') {
      bodyXml += renderSegmentedParagraph('<w:pPr><w:spacing w:after="140" w:line="300" w:lineRule="auto"/></w:pPr>', blk.textStart, blk.rawEnd);
    } else if (blk.kind === 'list') {
      bodyXml += renderSegmentedParagraph(
        '<w:pPr><w:ind w:left="420" w:hanging="210"/><w:spacing w:after="80"/></w:pPr>',
        blk.textStart,
        blk.rawEnd,
      );
    } else if (blk.kind === 'quote') {
      bodyXml += `<w:p><w:pPr><w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="94A3B8"/></w:pBdr><w:ind w:left="360"/><w:spacing w:after="140"/></w:pPr>${buildRunXml(blk.text, { italic: true, color: '475569' })}</w:p>`;
    } else if (blk.kind === 'code') {
      bodyXml += `<w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F8FAFC"/><w:pBdr><w:left w:val="single" w:sz="6" w:space="6" w:color="CBD5E1"/></w:pBdr><w:ind w:left="240"/><w:spacing w:after="140"/></w:pPr>${buildRunXml(blk.text, { code: true })}</w:p>`;
    } else if (blk.kind === 'math') {
      bodyXml += `<w:p><w:pPr><w:jc w:val="center"/><w:shd w:val="clear" w:color="auto" w:fill="F8FAFC"/><w:spacing w:before="100" w:after="140"/></w:pPr>${buildRunXml(blk.text, { code: true })}</w:p>`;
    } else if (blk.kind === 'table' && blk.tableRows && blk.tableRows.length > 0) {
      const rowsXml = blk.tableRows
        .map((row, rIdx) => {
          const isHeader = rIdx === 0;
          const isLast = rIdx === blk.tableRows!.length - 1;
          const cellsXml = row
            .map((cell) => {
              const borders = isHeader
                ? '<w:tcBorders><w:top w:val="single" w:sz="12" w:color="1E293B"/><w:bottom w:val="single" w:sz="6" w:color="1E293B"/></w:tcBorders>'
                : isLast
                  ? '<w:tcBorders><w:bottom w:val="single" w:sz="12" w:color="1E293B"/></w:tcBorders>'
                  : '';
              return `<w:tc><w:tcPr>${borders}<w:tcMar><w:top w:w="80" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar></w:tcPr><w:p>${renderFormattedInlineRuns(cell, false)}</w:p></w:tc>`;
            })
            .join('');
          return `<w:tr>${cellsXml}</w:tr>`;
        })
        .join('');
      bodyXml += `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders><w:insideH w:val="single" w:sz="4" w:color="E2E8F0"/></w:tblBorders></w:tblPr>${rowsXml}</w:tbl><w:p/>`;
    } else if (blk.kind === 'figure' && blk.figSrc) {
      const figComments = positionedComments.filter(
        (c) =>
          !c.anchored &&
          c.thread.anchor.kind === 'figure' &&
          (c.thread.anchor.src === blk.figSrc || path.basename(c.thread.anchor.src) === path.basename(blk.figSrc!)),
      );
      const annotatedRel = figComments.find(
        (c) => c.thread.anchor.kind === 'figure' && c.thread.anchor.annotatedSnapshotRelPath,
      )?.thread.anchor;
      const snapRel = annotatedRel && annotatedRel.kind === 'figure' ? annotatedRel.annotatedSnapshotRelPath : undefined;
      const imgAbs = resolveLocalImageFile(blk.figSrc, absPath, wsRoot, snapRel);

      if (imgAbs) {
        const imgData = fs.readFileSync(imgAbs);
        const ext = path.extname(imgAbs).toLowerCase();
        const dims = getImageDimensions(imgData, ext);
        const maxWidthEmu = 5400000; // ~5.9 inches
        const naturalCx = dims.w * 9525;
        const naturalCy = dims.h * 9525;
        const scale = naturalCx > maxWidthEmu ? maxWidthEmu / naturalCx : 1;
        const idx = mediaList.length + 1;
        const media: EmbeddedMedia = {
          relId: `rIdImg${idx}`,
          fileName: `image${idx}${ext}`,
          ext,
          data: imgData,
          cx: Math.max(914400, Math.round(naturalCx * scale)),
          cy: Math.max(457200, Math.round(naturalCy * scale)),
          docPrId: 1000 + idx,
        };
        mediaList.push(media);
        for (const c of figComments) c.anchored = true;
        bodyXml += buildDrawingParagraphXml(media, blk.figCaption || path.basename(blk.figSrc), figComments.map((c) => c.numId));
      } else {
        const startTags = figComments.map((c) => `<w:commentRangeStart w:id="${c.numId}"/>`).join('');
        const endTags = figComments
          .map((c) => `<w:commentRangeEnd w:id="${c.numId}"/><w:r><w:commentReference w:id="${c.numId}"/></w:r>`)
          .join('');
        for (const c of figComments) c.anchored = true;
        bodyXml += `<w:p><w:pPr><w:jc w:val="center"/></w:pPr>${startTags}${buildRunXml(`[Figure: ${blk.figSrc}${blk.figCaption ? ` — ${blk.figCaption}` : ''}]`, { italic: true, color: '64748B' })}${endTags}</w:p>`;
      }
    }
  }

  // Fallback section ONLY for unanchored / note-level comments so zero comments are ever lost
  const unanchored = positionedComments.filter((c) => !c.anchored);
  if (unanchored.length > 0) {
    bodyXml += `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr>${buildRunXml('Additional Review Comments', { bold: true })}</w:p>`;
    for (const c of unanchored) {
      const label = c.thread.quote ? `"${c.thread.quote.slice(0, 100)}"` : '(Note-level comment)';
      bodyXml += `<w:p><w:commentRangeStart w:id="${c.numId}"/>${buildRunXml(label, { italic: true, color: '475569' })}<w:commentRangeEnd w:id="${c.numId}"/><w:r><w:commentReference w:id="${c.numId}"/></w:r></w:p>`;
    }
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
  <w:body>
    ${bodyXml}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;

  const commentsXmlEntries = positionedComments.map((c) => {
    const t = c.thread;
    const authorLabel = t.authorRole === 'ai' ? `✦ ${t.author}` : t.author;
    const initials = (t.author || 'AU').replace(/[^A-Za-z0-9\u4e00-\u9fff]/g, '').slice(0, 2).toUpperCase() || 'AU';
    const dateStr = (t.createdAt || nowIso).replace(/\.\d+Z$/, 'Z');
    const headerTag = `[${t.category}${t.status === 'resolved' ? ' · resolved' : ''}] `;
    let pXml = `<w:p>${buildRunXml(headerTag, { bold: true, color: t.authorRole === 'ai' ? '0891B2' : 'B45309' })}${buildRunXml(t.body)}</w:p>`;
    for (const rep of t.replies) {
      const repAuthor = rep.authorRole === 'ai' ? `✦ ${rep.author}: ` : `${rep.author}: `;
      pXml += `<w:p>${buildRunXml(repAuthor, { bold: true })}${buildRunXml(rep.body)}</w:p>`;
    }
    return `<w:comment w:id="${c.numId}" w:author="${xmlEsc(authorLabel)}" w:date="${xmlEsc(dateStr)}" w:initials="${xmlEsc(initials)}">${pXml}</w:comment>`;
  });

  const commentsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  ${commentsXmlEntries.join('\n  ')}
</w:comments>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Georgia" w:hAnsi="Georgia" w:eastAsia="SimSun"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:pPr><w:jc w:val="center"/></w:pPr><w:rPr><w:b/><w:sz w:val="34"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:spacing w:before="280" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="30"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:spacing w:before="240" w:after="100"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:pPr><w:spacing w:before="200" w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:pPr><w:spacing w:before="160" w:after="60"/></w:pPr><w:rPr><w:b/><w:sz w:val="22"/></w:rPr></w:style>
</w:styles>`;

  const docRels: string[] = [
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
  ];
  if (positionedComments.length > 0) {
    docRels.push(
      '<Relationship Id="rIdComments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>',
    );
  }
  for (const m of mediaList) {
    docRels.push(
      `<Relationship Id="${m.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.fileName}"/>`,
    );
  }

  const documentRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${docRels.join('\n  ')}
</Relationships>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const hasPng = mediaList.some((m) => m.ext === '.png');
  const hasJpg = mediaList.some((m) => m.ext === '.jpg' || m.ext === '.jpeg');
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${hasPng ? '<Default Extension="png" ContentType="image/png"/>' : ''}
  ${hasJpg ? '<Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="jpeg" ContentType="image/jpeg"/>' : ''}
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  ${positionedComments.length > 0 ? '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>' : ''}
</Types>`;

  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(documentRelsXml, 'utf8') },
  ];
  if (positionedComments.length > 0) {
    entries.push({ name: 'word/comments.xml', data: Buffer.from(commentsXml, 'utf8') });
  }
  for (const m of mediaList) {
    entries.push({ name: `word/media/${m.fileName}`, data: m.data });
  }

  const zipBuf = buildZipBuffer(entries);
  const parsedPath = path.parse(absPath);
  const outPath = path.resolve(options.outputPath || path.join(parsedPath.dir, `${parsedPath.name}.reviewed.docx`));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, zipBuf);

  return {
    outputPath: outPath,
    anchoredComments: positionedComments.filter((c) => c.anchored).length,
    fallbackComments: unanchored.length,
    hunkCount: hunks.length,
    embeddedFigures: mediaList.length,
    bytes: zipBuf.length,
  };
}
