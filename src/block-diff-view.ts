import { Component, MarkdownRenderer, type App } from 'obsidian';
import { computeRevisionsV3, type RevisionHunkV3 } from './core/index.js';

export type ReviewViewMode = 'all' | 'final' | 'original';

export interface MarkdownBlock {
  kind: 'frontmatter' | 'code' | 'math' | 'table' | 'prose';
  text: string;
  startLine: number;
  endLine: number;
  headingLevel?: number;
}

export interface OutlineHeading {
  level: number;
  text: string;
  line: number;
}

export function extractOutlineHeadings(raw: string): OutlineHeading[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const out: OutlineHeading[] = [];
  let inCode = false;
  let i = 0;
  if (lines[0] === '---') {
    let j = 1;
    while (j < lines.length && lines[j] !== '---') j++;
    if (j < lines.length && lines[j] === '---') i = j + 1;
  }
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:```|~~~)/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (m) {
      out.push({ level: m[1].length, text: m[2].trim(), line: i + 1 });
    }
  }
  return out;
}

export function splitMarkdownBlocks(raw: string): MarkdownBlock[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  if (lines[0] === '---') {
    let j = 1;
    while (j < lines.length && lines[j] !== '---') j++;
    if (j < lines.length && lines[j] === '---') {
      blocks.push({ kind: 'frontmatter', text: lines.slice(0, j + 1).join('\n'), startLine: 1, endLine: j + 1 });
      i = j + 1;
    }
  }

  while (i < lines.length) {
    if (!lines[i].trim()) {
      i++;
      continue;
    }

    const fence = lines[i].match(/^(\s*)(`{3,}|~{3,})/);
    if (fence) {
      const marker = fence[2][0];
      const minLen = fence[2].length;
      const start = i;
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${marker}{${minLen},}\\s*$`).test(lines[i])) i++;
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', text: lines.slice(start, i).join('\n'), startLine: start + 1, endLine: i });
      continue;
    }

    if (/^\s*\$\$/.test(lines[i])) {
      const start = i;
      if (/^\s*\$\$[\s\S]+\$\$\s*$/.test(lines[i])) {
        i++;
      } else {
        i++;
        while (i < lines.length && !/^\s*\$\$\s*$/.test(lines[i])) i++;
        if (i < lines.length) i++;
      }
      blocks.push({ kind: 'math', text: lines.slice(start, i).join('\n'), startLine: start + 1, endLine: i });
      continue;
    }

    if (lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      const start = i;
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) i++;
      blocks.push({ kind: 'table', text: lines.slice(start, i).join('\n'), startLine: start + 1, endLine: i });
      continue;
    }

    const hm = lines[i].match(/^(#{1,6})\s/);
    if (hm) {
      blocks.push({ kind: 'prose', text: lines[i], startLine: i + 1, endLine: i + 1, headingLevel: hm[1].length });
      i++;
      continue;
    }

    const start = i;
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(\s*)(`{3,}|~{3,})/.test(lines[i]) &&
      !/^\s*\$\$/.test(lines[i]) &&
      !/^#{1,6}\s/.test(lines[i])
    ) {
      i++;
    }
    blocks.push({ kind: 'prose', text: lines.slice(start, i).join('\n'), startLine: start + 1, endLine: i });
  }

  return blocks;
}

export type BlockDiffOp =
  | { kind: 'equal'; block: MarkdownBlock }
  | { kind: 'delete'; block: MarkdownBlock }
  | { kind: 'insert'; block: MarkdownBlock }
  | { kind: 'replace'; oldBlock: MarkdownBlock; newBlock: MarkdownBlock };

export function diffMarkdownBlocks(baselineMd: string, currentMd: string): BlockDiffOp[] {
  const a = splitMarkdownBlocks(baselineMd).filter((b) => b.kind !== 'frontmatter');
  const b = splitMarkdownBlocks(currentMd).filter((b) => b.kind !== 'frontmatter');

  let p = 0;
  while (p < a.length && p < b.length && a[p].text === b[p].text) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s].text === b[b.length - 1 - s].text) s++;

  const ops: BlockDiffOp[] = [];
  for (let i = 0; i < p; i++) ops.push({ kind: 'equal', block: b[i] });

  const midA = a.slice(p, a.length - s);
  const midB = b.slice(p, b.length - s);

  if (midA.length * midB.length <= 250_000) {
    const m = midA.length;
    const n = midB.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i].text === midB[j].text ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const raw: BlockDiffOp[] = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i].text === midB[j].text) {
        raw.push({ kind: 'equal', block: midB[j] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        raw.push({ kind: 'delete', block: midA[i++] });
      } else {
        raw.push({ kind: 'insert', block: midB[j++] });
      }
    }
    while (i < m) raw.push({ kind: 'delete', block: midA[i++] });
    while (j < n) raw.push({ kind: 'insert', block: midB[j++] });

    for (let k = 0; k < raw.length; k++) {
      const cur = raw[k];
      const next = raw[k + 1];
      if (cur.kind === 'delete' && next && next.kind === 'insert') {
        ops.push({ kind: 'replace', oldBlock: cur.block, newBlock: next.block });
        k++;
      } else {
        ops.push(cur);
      }
    }
  } else {
    for (const blk of midA) ops.push({ kind: 'delete', block: blk });
    for (const blk of midB) ops.push({ kind: 'insert', block: blk });
  }

  for (let i = b.length - s; i < b.length; i++) ops.push({ kind: 'equal', block: b[i] });
  return ops;
}

export interface WordStudioRenderOptions {
  app: App;
  baselineMd: string;
  currentMd: string;
  fullDocHunks: RevisionHunkV3[];
  viewMode: ReviewViewMode;
  container: HTMLElement;
  sourcePath: string;
  component: Component;
  softWrap: boolean;
  isStale: () => boolean;
  annotateBtnLabel: string;
  annotateHint: string;
  acceptTip?: string;
  rejectTip?: string;
  onAcceptHunk?: (hunk: RevisionHunkV3) => void;
  onRejectHunk?: (hunk: RevisionHunkV3) => void;
  onAnnotateImage?: (imgEl: HTMLImageElement, lineHint: number) => void;
}

function matchFullDocHunk(
  local: RevisionHunkV3,
  blockStartLine: number,
  blockEndLine: number,
  fullDocHunks: RevisionHunkV3[],
): RevisionHunkV3 | null {
  const candidates = fullDocHunks.filter((fh) => fh.newLine >= blockStartLine - 2 && fh.newLine <= blockEndLine + 2);
  const exact = candidates.find(
    (fh) => fh.oldText.trim() === local.oldText.trim() && fh.newText.trim() === local.newText.trim(),
  );
  if (exact) return exact;
  return (
    candidates.find(
      (fh) =>
        (local.oldText.trim() && fh.oldText.includes(local.oldText.trim())) ||
        (local.newText.trim() && fh.newText.includes(local.newText.trim())),
    ) ||
    candidates[0] ||
    null
  );
}

function attachLineMetadata(el: HTMLElement, startLine: number, endLine: number): void {
  el.dataset.siLineStart = String(startLine);
  el.dataset.siLineEnd = String(endLine);
}

/**
 * Builds crisp inline micro `✓` / `✕` buttons directly inside a revision span or block (ZERO big floating popovers!).
 */
function createInlineMicroActions(
  doc: Document,
  hunk: RevisionHunkV3,
  opts: WordStudioRenderOptions,
  extraClass = 'si-obs-cm-inline-acts',
): HTMLElement {
  const actWrap = doc.createElement('span');
  actWrap.className = extraClass;

  const acc = doc.createElement('button');
  acc.type = 'button';
  acc.className = 'si-obs-micro-act is-accept';
  acc.textContent = '✓';
  acc.title = opts.acceptTip || 'Accept';
  acc.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  acc.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    opts.onAcceptHunk?.(hunk);
  });

  const rej = doc.createElement('button');
  rej.type = 'button';
  rej.className = 'si-obs-micro-act is-reject';
  rej.textContent = '✕';
  rej.title = opts.rejectTip || 'Reject';
  rej.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  rej.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    opts.onRejectHunk?.(hunk);
  });

  actWrap.append(acc, rej);
  return actWrap;
}

function enhanceRenderedImages(
  root: HTMLElement,
  lineHint: number,
  btnLabel: string,
  hint: string,
  onAnnotate?: (img: HTMLImageElement, line: number) => void,
): void {
  if (!onAnnotate) return;
  const doc = root.ownerDocument;
  root.querySelectorAll('img').forEach((imgNode) => {
    const img = imgNode as HTMLImageElement;
    if (img.dataset.siEnhanced === '1') return;
    img.dataset.siEnhanced = '1';
    img.title = hint;
    img.addEventListener('click', (e: MouseEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        onAnnotate(img, lineHint);
      }
    });

    const parent = img.parentElement;
    if (!parent) return;
    const holder = doc.createElement('span');
    holder.className = 'si-obs-img-holder';
    parent.insertBefore(holder, img);
    holder.appendChild(img);

    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'si-obs-img-annotate-btn';
    btn.textContent = btnLabel;
    btn.title = hint;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onAnnotate(img, lineHint);
    });
    holder.appendChild(btn);
  });
}

function renderInlineProseDiff(
  doc: Document,
  oldText: string,
  newText: string,
  startLine: number,
  endLine: number,
  container: HTMLElement,
  opts: WordStudioRenderOptions,
): void {
  const localHunks = computeRevisionsV3(oldText, newText, { format: 'markdown', softWrap: opts.softWrap });
  const headingMatch = newText.match(/^(#{1,6})\s+/);
  const tagName: keyof HTMLElementTagNameMap = headingMatch
    ? (`h${Math.min(6, headingMatch[1].length)}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6')
    : 'p';
  const blockEl = doc.createElement(tagName);
  blockEl.className = 'si-obs-rev-inline-block';

  let cursor = headingMatch && oldText.startsWith(headingMatch[0]) ? headingMatch[0].length : 0;
  for (const h of localHunks) {
    if (h.newStart < cursor) continue;
    if (h.newStart > cursor) {
      blockEl.appendChild(doc.createTextNode(newText.slice(cursor, h.newStart)));
    }
    const matched = matchFullDocHunk(h, startLine, endLine, opts.fullDocHunks);
    const unit = doc.createElement('span');
    unit.className = 'si-obs-rev-unit';
    if (matched) {
      unit.dataset.siHunkId = matched.id;
    }

    if (h.oldText) {
      const del = doc.createElement('del');
      del.className = 'si-obs-del si-obs-rev-hit';
      del.textContent = h.oldText;
      if (matched) {
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          if (e.altKey) {
            opts.onRejectHunk?.(matched);
          } else {
            unit.classList.toggle('is-open');
          }
        });
      }
      unit.appendChild(del);
    }
    if (h.newText) {
      const ins = doc.createElement('ins');
      ins.className = 'si-obs-ins si-obs-rev-hit';
      ins.textContent = h.newText;
      if (matched) {
        ins.addEventListener('click', (e) => {
          e.stopPropagation();
          if (e.altKey) {
            opts.onAcceptHunk?.(matched);
          } else {
            unit.classList.toggle('is-open');
          }
        });
      }
      unit.appendChild(ins);
    }
    if (matched) {
      unit.appendChild(createInlineMicroActions(doc, matched, opts, 'si-obs-cm-inline-acts'));
    }
    blockEl.appendChild(unit);
    cursor = h.newEnd;
  }
  if (cursor < newText.length) {
    blockEl.appendChild(doc.createTextNode(newText.slice(cursor)));
  }
  container.appendChild(blockEl);
}

/**
 * Pure Proofread Word Studio renderer (Markup | Final | Original — Plan A: zero popovers, zero fake textareas!):
 * - Zero HTML string injection, zero `~~`/`==` Markdown corruption.
 * - Tracks exact source line bounds on every block for Word-style paragraph-aligned margin comments!
 * - Clean inline hover/click micro `✓` / `✕` revision buttons + figure box-annotate buttons.
 */
export async function renderWordStudioDocument(opts: WordStudioRenderOptions): Promise<void> {
  const { app, baselineMd, currentMd, viewMode, container, sourcePath, component, isStale } = opts;
  const doc = container.ownerDocument;

  const renderMarkdownBlock = async (
    blk: MarkdownBlock,
    cls: string,
    asRawPre = false,
    hunkForBox?: RevisionHunkV3 | null,
    part?: 'del' | 'ins',
  ) => {
    const box = doc.createElement('div');
    box.className = cls;
    attachLineMetadata(box, blk.startLine, blk.endLine);
    if (hunkForBox) {
      box.dataset.siHunkId = hunkForBox.id;
      box.classList.add('si-obs-rev-block-hit');
      box.addEventListener('click', (e) => {
        if ((e.target as HTMLElement)?.closest('button')) return;
        if (e.altKey) {
          if (part === 'del') opts.onRejectHunk?.(hunkForBox);
          else opts.onAcceptHunk?.(hunkForBox);
        } else {
          box.classList.toggle('is-open');
        }
      });
    }
    container.appendChild(box);
    if (asRawPre) {
      const pre = doc.createElement('pre');
      pre.className = 'si-obs-rev-pre';
      pre.textContent = blk.text;
      box.appendChild(pre);
    } else {
      await MarkdownRenderer.render(app, blk.text, box, sourcePath, component);
      if (!isStale()) {
        enhanceRenderedImages(box, blk.startLine, opts.annotateBtnLabel, opts.annotateHint, opts.onAnnotateImage);
      }
    }
    if (hunkForBox && !isStale()) {
      box.appendChild(createInlineMicroActions(doc, hunkForBox, opts, 'si-obs-block-acts'));
    }
  };

  // Clean Final or Original single-source view modes
  if (viewMode === 'final' || viewMode === 'original') {
    const src = viewMode === 'original' ? baselineMd : currentMd;
    const blocks = splitMarkdownBlocks(src).filter((b) => b.kind !== 'frontmatter');
    for (const blk of blocks) {
      if (isStale()) return;
      await renderMarkdownBlock(blk, 'si-obs-rev-eq', false, null);
    }
    return;
  }

  // All Markup mode: word-level inline red/blue prose + isolated math/table/code blocks
  const ops = diffMarkdownBlocks(baselineMd, currentMd);
  for (const op of ops) {
    if (isStale()) return;
    if (op.kind === 'equal') {
      await renderMarkdownBlock(op.block, 'si-obs-rev-eq');
    } else if (op.kind === 'insert') {
      const hit = opts.fullDocHunks.find((h) => h.newLine >= op.block.startLine - 1 && h.newLine <= op.block.endLine + 1) || null;
      await renderMarkdownBlock(op.block, 'si-obs-rev-ins', false, hit, 'ins');
    } else if (op.kind === 'delete') {
      const hit = opts.fullDocHunks.find((h) => h.type === 'delete' && h.oldText.includes(op.block.text.slice(0, 24))) || null;
      const safeRaw = op.block.kind === 'code' || op.block.kind === 'table';
      await renderMarkdownBlock(op.block, 'si-obs-rev-del', safeRaw, hit, 'del');
    } else if (op.oldBlock.kind === 'prose' && op.newBlock.kind === 'prose') {
      const wrap = doc.createElement('div');
      wrap.className = 'si-obs-rev-inline-wrap';
      attachLineMetadata(wrap, op.newBlock.startLine, op.newBlock.endLine);
      renderInlineProseDiff(doc, op.oldBlock.text, op.newBlock.text, op.newBlock.startLine, op.newBlock.endLine, wrap, opts);
      container.appendChild(wrap);
    } else {
      const pair = doc.createElement('div');
      pair.className = 'si-obs-rev-pair';
      attachLineMetadata(pair, op.newBlock.startLine, op.newBlock.endLine);
      container.appendChild(pair);

      const hit = opts.fullDocHunks.find((h) => h.newLine >= op.newBlock.startLine - 2 && h.newLine <= op.newBlock.endLine + 2) || null;
      if (hit) {
        pair.dataset.siHunkId = hit.id;
        pair.classList.add('si-obs-rev-block-hit');
      }

      const delBox = doc.createElement('div');
      delBox.className = 'si-obs-rev-del';
      if (hit) {
        delBox.addEventListener('click', (e) => {
          if ((e.target as HTMLElement)?.closest('button')) return;
          if (e.altKey) opts.onRejectHunk?.(hit);
          else pair.classList.toggle('is-open');
        });
      }
      pair.appendChild(delBox);
      if (op.oldBlock.kind === 'code' || op.oldBlock.kind === 'table') {
        const pre = doc.createElement('pre');
        pre.className = 'si-obs-rev-pre';
        pre.textContent = op.oldBlock.text;
        delBox.appendChild(pre);
      } else {
        await MarkdownRenderer.render(app, op.oldBlock.text, delBox, sourcePath, component);
      }
      if (isStale()) return;

      const insBox = doc.createElement('div');
      insBox.className = 'si-obs-rev-ins';
      if (hit) {
        insBox.addEventListener('click', (e) => {
          if ((e.target as HTMLElement)?.closest('button')) return;
          if (e.altKey) opts.onAcceptHunk?.(hit);
          else pair.classList.toggle('is-open');
        });
      }
      pair.appendChild(insBox);
      await MarkdownRenderer.render(app, op.newBlock.text, insBox, sourcePath, component);
      if (!isStale()) {
        enhanceRenderedImages(insBox, op.newBlock.startLine, opts.annotateBtnLabel, opts.annotateHint, opts.onAnnotateImage);
        if (hit) {
          pair.appendChild(createInlineMicroActions(doc, hit, opts, 'si-obs-block-acts'));
        }
      }
    }
  }
}
