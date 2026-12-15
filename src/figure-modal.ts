import { Modal, Notice, type App } from 'obsidian';
import type { CommentCategory, ReviewThreadV2 } from './core/index.js';
import type { ObsidianStrings } from './i18n.js';
import { getReviewerHex, resolveReviewerColor } from './reviewer-colors.js';

export interface FigureBoxSubmitPayload {
  kind: 'rect' | 'point';
  x: number;
  y: number;
  w: number;
  h: number;
  naturalWidth: number;
  naturalHeight: number;
  body: string;
  author: string;
  category: CommentCategory;
  annotatedPngDataUri: string | null;
}

function clearEl(el: HTMLElement): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function describeRegion(x: number, y: number, w: number, h: number, isZh: boolean): string {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const v = cy < 0.34 ? (isZh ? '上部' : 'Top') : cy > 0.66 ? (isZh ? '下部' : 'Bottom') : isZh ? '中部' : 'Middle';
  const hz = cx < 0.34 ? (isZh ? '偏左' : 'Left') : cx > 0.66 ? (isZh ? '偏右' : 'Right') : isZh ? '居中' : 'Center';
  return isZh ? `${v}${hz}` : `${v}-${hz}`;
}

/**
 * Pure-DOM Interactive Figure Box Annotator Modal (zero HTML string injection!):
 * - Drag a rectangle or click a pin directly on the figure.
 * - Shows existing figure annotations from `_sideink/` / `.sideink/`.
 * - Renders a baked annotated PNG via offscreen `<canvas>` for Word (.docx) export & cross-client AI vision!
 */
export class SideinkFigureAnnotatorModal extends Modal {
  private body = '';
  private category: CommentCategory = 'revision';
  private author: string;
  private rect: { x: number; y: number; w: number; h: number } | null = null;
  private imgEl: HTMLImageElement | null = null;

  constructor(
    app: App,
    private readonly imageSrcLabel: string,
    private readonly resourceUrl: string,
    private readonly existingThreads: ReviewThreadV2[],
    defaultAuthor: string,
    private readonly t: ObsidianStrings,
    private readonly isZh: boolean,
    private readonly onSubmit: (payload: FigureBoxSubmitPayload) => void,
  ) {
    super(app);
    this.author = defaultAuthor || 'Author';
  }

  onOpen(): void {
    const { contentEl, t } = this;
    const doc = contentEl.ownerDocument;
    contentEl.classList.add('si-obs-modal', 'si-obs-fig-modal');
    clearEl(contentEl);

    const head = el(doc, 'div', 'si-obs-card-head');
    head.appendChild(el(doc, 'h3', undefined, t.figModalTitle));
    head.appendChild(el(doc, 'span', 'si-obs-meta', this.imageSrcLabel));
    contentEl.appendChild(head);
    contentEl.appendChild(el(doc, 'div', 'si-obs-meta', t.figModalHint));

    const stage = el(doc, 'div', 'si-obs-fig-stage');
    const wrap = el(doc, 'div', 'si-obs-fig-wrap');
    const img = el(doc, 'img', 'si-obs-fig-img');
    img.src = this.resourceUrl;
    img.draggable = false;
    this.imgEl = img;

    const overlay = el(doc, 'div', 'si-obs-fig-overlay');
    const activeBox = el(doc, 'div', 'si-obs-fig-box is-active');
    activeBox.style.display = 'none';
    overlay.appendChild(activeBox);

    // Draw existing figure boxes
    this.existingThreads.forEach((thr, idx) => {
      if (thr.anchor.kind !== 'figure') return;
      const box = el(doc, 'div', 'si-obs-fig-box');
      const color = getReviewerHex(resolveReviewerColor(thr.author, thr.authorRole));
      box.style.borderColor = color;
      box.style.left = `${(thr.anchor.x * 100).toFixed(2)}%`;
      box.style.top = `${(thr.anchor.y * 100).toFixed(2)}%`;
      box.style.width = `${Math.max(2, thr.anchor.w * 100).toFixed(2)}%`;
      box.style.height = `${Math.max(2, thr.anchor.h * 100).toFixed(2)}%`;
      const tag = el(doc, 'span', 'si-obs-fig-tag', `#${idx + 1} ${thr.author}`);
      tag.style.background = color;
      box.appendChild(tag);
      box.title = `${thr.author}: ${thr.body}`;
      overlay.appendChild(box);
    });

    wrap.append(img, overlay);
    stage.appendChild(wrap);
    contentEl.appendChild(stage);

    const coordInfo = el(doc, 'div', 'si-obs-meta', t.figModalNoBox);
    contentEl.appendChild(coordInfo);

    // Pointer drag selection inside overlay
    let dragging = false;
    let startX = 0;
    let startY = 0;

    const toNorm = (e: MouseEvent) => {
      const r = overlay.getBoundingClientRect();
      const x = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
      const y = Math.max(0, Math.min(1, (e.clientY - r.top) / Math.max(1, r.height)));
      return { x, y };
    };

    const syncBoxDom = () => {
      if (!this.rect) {
        activeBox.style.display = 'none';
        coordInfo.textContent = t.figModalNoBox;
        return;
      }
      const { x, y, w, h } = this.rect;
      const isPoint = w < 0.015 && h < 0.015;
      activeBox.style.display = 'block';
      activeBox.style.left = `${(x * 100).toFixed(2)}%`;
      activeBox.style.top = `${(y * 100).toFixed(2)}%`;
      activeBox.style.width = `${(isPoint ? 2.4 : w * 100).toFixed(2)}%`;
      activeBox.style.height = `${(isPoint ? 2.4 : h * 100).toFixed(2)}%`;
      const region = describeRegion(x, y, w, h, this.isZh);
      coordInfo.textContent = `${region} (${Math.round(x * 100)}%, ${Math.round(y * 100)}% · ${Math.round(w * 100)}%×${Math.round(h * 100)}%)`;
    };

    overlay.addEventListener('mousedown', (e: MouseEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      const pt = toNorm(e);
      startX = pt.x;
      startY = pt.y;
      this.rect = { x: startX, y: startY, w: 0, h: 0 };
      syncBoxDom();
    });

    const onMove = (e: MouseEvent) => {
      if (!dragging) return;
      const pt = toNorm(e);
      const x = Math.min(startX, pt.x);
      const y = Math.min(startY, pt.y);
      const w = Math.abs(pt.x - startX);
      const h = Math.abs(pt.y - startY);
      this.rect = { x, y, w, h };
      syncBoxDom();
    };

    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      syncBoxDom();
    };

    doc.addEventListener('mousemove', onMove);
    doc.addEventListener('mouseup', onUp);
    this.onClose = () => {
      doc.removeEventListener('mousemove', onMove);
      doc.removeEventListener('mouseup', onUp);
      clearEl(this.contentEl);
    };

    // Meta row (Reviewer + Category)
    const metaRow = el(doc, 'div', 'si-obs-modal-row');
    const authorField = el(doc, 'div', 'si-obs-field');
    authorField.appendChild(el(doc, 'label', undefined, t.modalReviewer));
    const authorInput = el(doc, 'input');
    authorInput.type = 'text';
    authorInput.value = this.author;
    authorInput.addEventListener('input', () => {
      this.author = authorInput.value;
    });
    authorField.appendChild(authorInput);

    const catField = el(doc, 'div', 'si-obs-field');
    catField.appendChild(el(doc, 'label', undefined, t.modalCategory));
    const catSelect = el(doc, 'select', 'dropdown');
    const cats: Array<[CommentCategory, string]> = [
      ['revision', t.catRevision],
      ['polish', t.catPolish],
      ['question', t.catQuestion],
      ['citation', t.catCitation],
      ['praise', t.catPraise],
    ];
    for (const [val, label] of cats) {
      const opt = el(doc, 'option', undefined, label);
      opt.value = val;
      if (val === this.category) opt.selected = true;
      catSelect.appendChild(opt);
    }
    catSelect.addEventListener('change', () => {
      this.category = catSelect.value as CommentCategory;
    });
    catField.appendChild(catSelect);
    metaRow.append(authorField, catField);
    contentEl.appendChild(metaRow);

    const submit = () => {
      if (!this.rect) {
        new Notice(t.figModalNeedBox);
        return;
      }
      if (!this.body.trim()) {
        new Notice(t.modalEnterBody);
        return;
      }
      const nw = this.imgEl?.naturalWidth || 800;
      const nh = this.imgEl?.naturalHeight || 500;
      const isPoint = this.rect.w < 0.015 && this.rect.h < 0.015;
      const pngDataUri = this.bakeAnnotatedPng(nw, nh, this.rect, isPoint);
      this.onSubmit({
        kind: isPoint ? 'point' : 'rect',
        x: Number(this.rect.x.toFixed(4)),
        y: Number(this.rect.y.toFixed(4)),
        w: Number((isPoint ? 0.03 : this.rect.w).toFixed(4)),
        h: Number((isPoint ? 0.03 : this.rect.h).toFixed(4)),
        naturalWidth: nw,
        naturalHeight: nh,
        body: this.body.trim(),
        author: this.author.trim() || 'Author',
        category: this.category,
        annotatedPngDataUri: pngDataUri,
      });
      this.close();
    };

    const ta = el(doc, 'textarea');
    ta.placeholder = t.modalPlaceholder;
    ta.addEventListener('input', () => {
      this.body = ta.value;
    });
    ta.addEventListener('keydown', (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        submit();
      }
    });
    contentEl.appendChild(ta);

    const foot = el(doc, 'div', 'si-obs-modal-foot');
    const cancelBtn = el(doc, 'button', 'si-obs-btn', t.btnCancel);
    cancelBtn.addEventListener('click', () => this.close());
    const saveBtn = el(doc, 'button', 'mod-cta si-obs-btn', t.btnSaveComment);
    saveBtn.addEventListener('click', submit);
    foot.append(cancelBtn, saveBtn);
    contentEl.appendChild(foot);
  }

  private bakeAnnotatedPng(
    nw: number,
    nh: number,
    rect: { x: number; y: number; w: number; h: number },
    isPoint: boolean,
  ): string | null {
    try {
      if (!this.imgEl || !this.imgEl.complete || nw <= 0 || nh <= 0) return null;
      const maxDim = 1400;
      const scale = Math.min(1, maxDim / Math.max(nw, nh));
      const cw = Math.max(1, Math.round(nw * scale));
      const ch = Math.max(1, Math.round(nh * scale));
      const canvas = this.contentEl.ownerDocument.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(this.imgEl, 0, 0, cw, ch);

      const stroke = '#E11D48';
      ctx.strokeStyle = stroke;
      ctx.lineWidth = Math.max(2.5, Math.round(cw / 220));
      if (isPoint) {
        ctx.fillStyle = stroke;
        ctx.beginPath();
        ctx.arc(rect.x * cw, rect.y * ch, Math.max(6, cw / 90), 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = 'rgba(225, 29, 72, 0.14)';
        ctx.fillRect(rect.x * cw, rect.y * ch, rect.w * cw, rect.h * ch);
        ctx.strokeRect(rect.x * cw, rect.y * ch, rect.w * cw, rect.h * ch);
      }
      return canvas.toDataURL('image/png');
    } catch {
      return null;
    }
  }
}
