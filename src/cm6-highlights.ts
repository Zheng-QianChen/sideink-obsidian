import { StateEffect, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import type { ResolvedAnchorResult, ReviewThreadV2, RevisionHunkV3 } from './core/index.js';
import { resolveReviewerColor, type ReviewerColorKey } from './reviewer-colors.js';

export interface Cm6HighlightData {
  hunks: RevisionHunkV3[];
  threads: ReviewThreadV2[];
  anchors: Map<string, ResolvedAnchorResult>;
}

export interface Cm6InteractionCallbacks {
  getHighlightsEnabled: () => boolean;
  getInlineDeletionsEnabled: () => boolean;
  getSelectionButtonEnabled: () => boolean;
  getCommentButtonLabel: () => string;
  getCommentButtonTip: () => string;
  getAcceptTip: () => string;
  getRejectTip: () => string;
  formatDeletionTitle: (oldText: string) => string;
  getFilePathForView: (view: EditorView) => string | null;
  getHighlightsForView: (view: EditorView) => Cm6HighlightData | null;
  onEditorDocChanged: (view: EditorView) => void;
  onEditorScrollOrLayout: (filePath: string) => void;
  onRequestComment: (req: { view: EditorView; from: number; to: number; quote: string }) => void;
  onClickComment: (threadId: string) => void;
  onAcceptHunk: (view: EditorView, hunkId: string) => void;
  onRejectHunk: (view: EditorView, hunkId: string) => void;
  onCtrlClickImage: (view: EditorView, imgEl: HTMLImageElement) => void;
}

export interface SideinkCm6Bridge {
  extension: Extension;
  triggerAllViewsRefresh: () => void;
  /** Returns live viewport Y (clientTop) of an offset or 1-based line in the open CM6 editor for paragraph-synced margin comments! */
  getViewportTopForFile: (filePath: string, target: { offset?: number; line: number }) => { top: number; editorTop: number; editorBottom: number } | null;
}

function findFrontmatterEndOffset(text: string): number {
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  return m ? m[0].length : 0;
}

function isSensitiveMarkdownLine(lineText: string): boolean {
  const t = lineText.trim();
  if (/^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(t)) return true;
  if (/^(`{3,}|~{3,}|\$\$)/.test(t)) return true;
  return false;
}

function pushSingleLineRanges(
  doc: EditorView['state']['doc'],
  from: number,
  to: number,
  skipBefore: number,
  deco: Decoration,
  out: Range<Decoration>[],
): void {
  const clampedFrom = Math.max(skipBefore, Math.min(doc.length, from));
  const clampedTo = Math.max(clampedFrom, Math.min(doc.length, to));
  if (clampedFrom >= clampedTo) return;

  let pos = clampedFrom;
  while (pos < clampedTo) {
    const line = doc.lineAt(pos);
    const segEnd = Math.min(clampedTo, line.to);
    if (pos < segEnd) {
      out.push(deco.range(pos, segEnd));
    }
    pos = line.to + 1;
  }
}

/**
 * External CM6 editor extension (Plan A — zero big popovers, zero blocking modals!):
 * - Per-reviewer colored comment highlights (`si-rc-*`) + dedicated AI teal.
 * - Live inline Track Changes: deletion pills with embedded hover `✓ / ✕` micro-buttons,
 *   plus cursor-local inline `[✓][✕]` micro-chips right at the end of an active insertion/replacement!
 * - Alt+Click on any deletion/insertion still works as an instant shortcut.
 * - 60fps viewport coordinate bridge (`getViewportTopForFile`) so Right Sidebar comment cards
 *   follow paragraphs smoothly as you scroll Obsidian's native Live Preview editor!
 */
export function createSideinkCm6Extension(callbacks: Cm6InteractionCallbacks): SideinkCm6Bridge {
  const setSideinkDecos = StateEffect.define<DecorationSet>();
  const colorKeys: ReviewerColorKey[] = ['blue', 'amber', 'purple', 'emerald', 'rose', 'orange', 'teal', 'indigo'];
  const commentMarks = new Map<ReviewerColorKey, Decoration>();
  for (const key of colorKeys) {
    commentMarks.set(key, Decoration.mark({ class: `si-obs-cm-comment si-rc-${key}`, inclusive: false }));
  }
  const insMark = Decoration.mark({ class: 'si-obs-cm-ins', inclusive: false });
  const delLineMark = Decoration.line({ class: 'si-obs-cm-del-line' });

  class DeletionPillWidget extends WidgetType {
    constructor(
      private readonly view: EditorView,
      private readonly hunk: RevisionHunkV3,
    ) {
      super();
    }

    eq(other: DeletionPillWidget): boolean {
      return other.hunk.id === this.hunk.id && other.hunk.oldText === this.hunk.oldText;
    }

    toDOM(): HTMLElement {
      const wrap = document.createElement('span');
      wrap.className = 'si-obs-cm-del-wrap';

      const textSpan = document.createElement('span');
      textSpan.className = 'si-obs-cm-del-pill';
      const singleLine = this.hunk.oldText.replace(/\s+/g, ' ').trim();
      const clipped =
        singleLine.length > 48
          ? `${singleLine.slice(0, 48)}… (+${singleLine.length - 48})`
          : singleLine || '↵';
      textSpan.textContent = clipped;
      textSpan.title = callbacks.formatDeletionTitle(this.hunk.oldText.slice(0, 240));
      textSpan.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      textSpan.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.altKey) {
          callbacks.onRejectHunk(this.view, this.hunk.id);
        } else {
          wrap.classList.toggle('is-open');
        }
      });

      const actSpan = document.createElement('span');
      actSpan.className = 'si-obs-cm-inline-acts';

      const acc = document.createElement('button');
      acc.type = 'button';
      acc.className = 'si-obs-micro-act is-accept';
      acc.textContent = '✓';
      acc.title = callbacks.getAcceptTip();
      acc.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      acc.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        callbacks.onAcceptHunk(this.view, this.hunk.id);
      });

      const rej = document.createElement('button');
      rej.type = 'button';
      rej.className = 'si-obs-micro-act is-reject';
      rej.textContent = '✕';
      rej.title = callbacks.getRejectTip();
      rej.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      rej.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        callbacks.onRejectHunk(this.view, this.hunk.id);
      });

      actSpan.append(acc, rej);
      wrap.append(textSpan, actSpan);
      return wrap;
    }

    ignoreEvent(): boolean {
      return true;
    }
  }

  class InlineHunkActionWidget extends WidgetType {
    constructor(
      private readonly view: EditorView,
      private readonly hunkId: string,
    ) {
      super();
    }

    eq(other: InlineHunkActionWidget): boolean {
      return other.hunkId === this.hunkId;
    }

    toDOM(): HTMLElement {
      const wrap = document.createElement('span');
      wrap.className = 'si-obs-cm-cursor-acts';

      const acc = document.createElement('button');
      acc.type = 'button';
      acc.className = 'si-obs-micro-act is-accept';
      acc.textContent = '✓';
      acc.title = callbacks.getAcceptTip();
      acc.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      acc.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        callbacks.onAcceptHunk(this.view, this.hunkId);
      });

      const rej = document.createElement('button');
      rej.type = 'button';
      rej.className = 'si-obs-micro-act is-reject';
      rej.textContent = '✕';
      rej.title = callbacks.getRejectTip();
      rej.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      rej.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        callbacks.onRejectHunk(this.view, this.hunkId);
      });

      wrap.append(acc, rej);
      return wrap;
    }

    ignoreEvent(): boolean {
      return true;
    }
  }

  function buildDecorations(view: EditorView, data: Cm6HighlightData | null): DecorationSet {
    if (!data) return Decoration.none;
    const doc = view.state.doc;
    const text = doc.toString();
    const fmEnd = findFrontmatterEndOffset(text);
    const ranges: Range<Decoration>[] = [];
    const delLines = new Set<number>();
    const showInlineDel = callbacks.getInlineDeletionsEnabled();
    const sel = view.state.selection.main;
    const cursorPos = sel.empty ? sel.head : -1;

    for (const thr of data.threads) {
      if (thr.status !== 'open' || thr.anchor.kind !== 'text') continue;
      const resolved = data.anchors.get(thr.id);
      if (!resolved || resolved.deleted || resolved.from >= resolved.to) continue;
      const key = resolveReviewerColor(thr.author, thr.authorRole);
      const mark = commentMarks.get(key) || commentMarks.get('amber')!;
      pushSingleLineRanges(doc, resolved.from, resolved.to, fmEnd, mark, ranges);
    }

    for (const h of data.hunks) {
      if (h.newEnd > h.newStart && (h.type === 'insert' || h.type === 'replace')) {
        pushSingleLineRanges(doc, h.newStart, h.newEnd, fmEnd, insMark, ranges);
        // Show tiny inline [✓][✕] chips right after the modified span ONLY when cursor is inside/adjacent to it!
        if (cursorPos >= h.newStart && cursorPos <= h.newEnd) {
          const endPos = Math.max(fmEnd, Math.min(doc.length, h.newEnd));
          const endLine = doc.lineAt(endPos);
          if (endLine.from >= fmEnd && !isSensitiveMarkdownLine(endLine.text)) {
            ranges.push(
              Decoration.widget({
                widget: new InlineHunkActionWidget(view, h.id),
                side: 1,
              }).range(endPos),
            );
          }
        }
      }
      if (h.oldText && (h.type === 'delete' || h.type === 'replace')) {
        const targetPos = Math.max(fmEnd, Math.min(doc.length, h.newStart));
        const line = doc.lineAt(targetPos);
        if (line.from >= fmEnd) {
          if (!delLines.has(line.from)) {
            delLines.add(line.from);
            ranges.push(delLineMark.range(line.from));
          }
          if (showInlineDel && !isSensitiveMarkdownLine(line.text)) {
            ranges.push(
              Decoration.widget({
                widget: new DeletionPillWidget(view, h),
                side: -1,
              }).range(targetPos),
            );
          }
        }
      }
    }

    return Decoration.set(ranges, true);
  }

  const activeViews = new Set<EditorView>();

  const sideinkField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(decos, tr) {
      let next = tr.docChanged ? decos.map(tr.changes) : decos;
      for (const eff of tr.effects) {
        if (eff.is(setSideinkDecos)) next = eff.value;
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  const plugin = ViewPlugin.fromClass(
    class {
      private timer: ReturnType<typeof setTimeout> | null = null;
      private selTimer: ReturnType<typeof setTimeout> | null = null;
      private scrollRaf: number | null = null;
      private floatBtn: HTMLButtonElement | null = null;
      private isMouseDown = false;
      private lastCursorHunkId: string | null = null;
      private pendingSel: { from: number; to: number; quote: string } | null = null;

      private readonly onMouseDown = () => {
        this.isMouseDown = true;
        this.hideFloatBtn();
      };

      private readonly onMouseUp = () => {
        this.isMouseDown = false;
        this.scheduleSelectionCheck(25);
      };

      private readonly onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') this.hideFloatBtn();
      };

      private readonly onScroll = () => {
        this.hideFloatBtn();
        if (this.scrollRaf !== null) return;
        const win = this.view.dom.ownerDocument.defaultView;
        const scheduleFrame = win?.requestAnimationFrame?.bind(win) || ((cb: () => void) => setTimeout(cb, 16) as unknown as number);
        this.scrollRaf = scheduleFrame(() => {
          this.scrollRaf = null;
          const fp = callbacks.getFilePathForView(this.view);
          if (fp) callbacks.onEditorScrollOrLayout(fp);
        });
      };

      private readonly onBlur = () => {
        setTimeout(() => {
          if (!this.view.hasFocus) this.hideFloatBtn();
        }, 120);
      };

      private readonly onClick = (e: MouseEvent) => {
        if ((e.ctrlKey || e.metaKey) && e.target instanceof HTMLImageElement) {
          e.preventDefault();
          e.stopPropagation();
          callbacks.onCtrlClickImage(this.view, e.target);
          return;
        }
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
        const sel = this.view.state.selection.main;
        if (!sel.empty) return;
        const data = callbacks.getHighlightsForView(this.view);
        if (!data) return;
        const pos = this.view.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos === null) return;

        // Alt+Click on an insertion quickly accepts it (no big floating popover on normal click — inline [✓][✕] chips appear right at cursor!)
        if (e.altKey) {
          for (const h of data.hunks) {
            if (h.newEnd > h.newStart && pos >= h.newStart && pos <= h.newEnd) {
              callbacks.onAcceptHunk(this.view, h.id);
              return;
            }
          }
          return;
        }

        for (const thr of data.threads) {
          if (thr.status !== 'open' || thr.anchor.kind !== 'text') continue;
          const anchor = data.anchors.get(thr.id);
          if (anchor && !anchor.deleted && pos >= anchor.from && pos <= anchor.to) {
            callbacks.onClickComment(thr.id);
            return;
          }
        }
      };

      constructor(private readonly view: EditorView) {
        activeViews.add(view);
        this.schedule(80, false);
        view.dom.addEventListener('mousedown', this.onMouseDown);
        view.dom.addEventListener('keydown', this.onKeyDown);
        view.dom.addEventListener('focusout', this.onBlur);
        view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
        view.contentDOM.addEventListener('click', this.onClick);
        view.dom.ownerDocument.addEventListener('mouseup', this.onMouseUp);
      }

      update(update: ViewUpdate): void {
        if (update.docChanged) {
          this.hideFloatBtn();
          this.schedule(250, true);
        }
        if (update.geometryChanged || update.viewportChanged) {
          const fp = callbacks.getFilePathForView(this.view);
          if (fp) callbacks.onEditorScrollOrLayout(fp);
        }
        if (update.selectionSet) {
          const sel = update.state.selection.main;
          if (sel.empty) {
            this.hideFloatBtn();
            // Refresh inline cursor-local [✓][✕] widget only when entering/leaving a hunk!
            const data = callbacks.getHighlightsForView(this.view);
            const hit =
              data?.hunks.find((h) => h.newEnd > h.newStart && sel.head >= h.newStart && sel.head <= h.newEnd)?.id || null;
            if (hit !== this.lastCursorHunkId) {
              this.lastCursorHunkId = hit;
              this.schedule(15, false);
            }
          } else if (!this.isMouseDown) {
            this.scheduleSelectionCheck(80);
          }
        }
      }

      schedule(delayMs: number, recomputeDiff: boolean): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = null;
          if (!activeViews.has(this.view)) return;
          if (recomputeDiff) {
            callbacks.onEditorDocChanged(this.view);
            return;
          }
          const next = callbacks.getHighlightsEnabled()
            ? buildDecorations(this.view, callbacks.getHighlightsForView(this.view))
            : Decoration.none;
          this.view.dispatch({ effects: setSideinkDecos.of(next) });
        }, delayMs);
      }

      private scheduleSelectionCheck(delayMs: number): void {
        if (this.selTimer) clearTimeout(this.selTimer);
        this.selTimer = setTimeout(() => {
          this.selTimer = null;
          this.updateFloatBtn();
        }, delayMs);
      }

      private updateFloatBtn(): void {
        if (!activeViews.has(this.view) || !callbacks.getSelectionButtonEnabled() || this.isMouseDown) {
          this.hideFloatBtn();
          return;
        }
        const sel = this.view.state.selection.main;
        if (sel.empty || sel.to - sel.from < 2) {
          this.hideFloatBtn();
          return;
        }
        const rawQuote = this.view.state.doc.sliceString(sel.from, Math.min(sel.to, sel.from + 400)).trim();
        if (rawQuote.length < 2) {
          this.hideFloatBtn();
          return;
        }

        const cFrom = this.view.coordsAtPos(sel.from);
        const cTo = this.view.coordsAtPos(sel.to);
        const anchor = cFrom || cTo;
        if (!anchor) {
          this.hideFloatBtn();
          return;
        }

        this.pendingSel = { from: sel.from, to: sel.to, quote: rawQuote };
        const doc = this.view.dom.ownerDocument;
        if (!this.floatBtn) {
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'si-obs-float-btn';
          btn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const captured = this.pendingSel;
            this.hideFloatBtn();
            if (captured) {
              callbacks.onRequestComment({
                view: this.view,
                from: captured.from,
                to: captured.to,
                quote: captured.quote,
              });
            }
          });
          doc.body.appendChild(btn);
          this.floatBtn = btn;
        }

        this.floatBtn.textContent = callbacks.getCommentButtonLabel();
        this.floatBtn.title = callbacks.getCommentButtonTip();

        const win = doc.defaultView;
        const vw = win ? win.innerWidth : 1200;
        const centerX = cFrom && cTo && Math.abs(cFrom.top - cTo.top) < 24 ? (cFrom.left + cTo.right) / 2 : (cTo || anchor).right;
        const topY = Math.min(cFrom ? cFrom.top : anchor.top, cTo ? cTo.top : anchor.top);
        const left = Math.max(12, Math.min(vw - 110, centerX - 42));
        const top = topY > 52 ? topY - 36 : (cTo || anchor).bottom + 6;
        this.floatBtn.style.left = `${Math.round(left)}px`;
        this.floatBtn.style.top = `${Math.round(top)}px`;
        this.floatBtn.style.display = 'inline-flex';
      }

      private hideFloatBtn(): void {
        if (this.selTimer) {
          clearTimeout(this.selTimer);
          this.selTimer = null;
        }
        this.pendingSel = null;
        if (this.floatBtn) this.floatBtn.style.display = 'none';
      }

      destroy(): void {
        if (this.timer) clearTimeout(this.timer);
        if (this.selTimer) clearTimeout(this.selTimer);
        this.view.dom.removeEventListener('mousedown', this.onMouseDown);
        this.view.dom.removeEventListener('keydown', this.onKeyDown);
        this.view.dom.removeEventListener('focusout', this.onBlur);
        this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
        this.view.contentDOM.removeEventListener('click', this.onClick);
        this.view.dom.ownerDocument.removeEventListener('mouseup', this.onMouseUp);
        if (this.floatBtn) {
          this.floatBtn.remove();
          this.floatBtn = null;
        }
        activeViews.delete(this.view);
      }
    },
  );

  return {
    extension: [sideinkField, plugin],
    triggerAllViewsRefresh: () => {
      for (const view of activeViews) {
        try {
          const next = callbacks.getHighlightsEnabled()
            ? buildDecorations(view, callbacks.getHighlightsForView(view))
            : Decoration.none;
          view.dispatch({ effects: setSideinkDecos.of(next) });
        } catch {
          // ignore detached editor views
        }
      }
    },
    getViewportTopForFile: (filePath: string, target: { offset?: number; line: number }) => {
      for (const view of activeViews) {
        try {
          if (callbacks.getFilePathForView(view) !== filePath) continue;
          const doc = view.state.doc;
          const scRect = view.scrollDOM.getBoundingClientRect();
          if (scRect.height <= 0) continue;
          let pos: number;
          if (typeof target.offset === 'number' && target.offset >= 0 && target.offset <= doc.length) {
            pos = target.offset;
          } else {
            const clampedLine = Math.max(1, Math.min(doc.lines, target.line || 1));
            pos = doc.line(clampedLine).from;
          }
          const coords = view.coordsAtPos(pos);
          if (coords) {
            return { top: coords.top, editorTop: scRect.top, editorBottom: scRect.bottom };
          }
          // Off-viewport fallback using CM6 exact lineBlockAt vertical layout!
          const block = view.lineBlockAt(pos);
          const estTop = scRect.top + (block.top - view.scrollDOM.scrollTop);
          return { top: estTop, editorTop: scRect.top, editorBottom: scRect.bottom };
        } catch {
          // try next matching view
        }
      }
      return null;
    },
  };
}
