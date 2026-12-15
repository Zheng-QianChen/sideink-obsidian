import path from 'path';
import {
  App,
  Component,
  FileSystemAdapter,
  ItemView,
  MarkdownView,
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  debounce,
  editorInfoField,
  type Editor,
  type MarkdownFileInfo,
  type Menu,
  type WorkspaceLeaf,
} from 'obsidian';
import type { EditorView } from '@codemirror/view';
import {
  SideinkProtocolStore,
  acceptHunkOnBaseline,
  computeMinimalEditRange,
  computeRevisionsV3,
  exportMarkdownToDocx,
  extractSectionHeadingAtLine,
  rejectHunkWithMerge,
  resolveThreadAnchor,
  resolveUniqueProposalRange,
  type CommentCategory,
  type EditProposalV2,
  type OrphanDocInfo,
  type ResolvedAnchorResult,
  type ReviewThreadV2,
  type RevisionHunkV3,
  type SidecarDirName,
  type WorkspaceDocSummary,
} from './core/index.js';
import {
  extractOutlineHeadings,
  renderWordStudioDocument,
  type ReviewViewMode,
} from './block-diff-view.js';
import { createSideinkCm6Extension, type Cm6HighlightData, type SideinkCm6Bridge } from './cm6-highlights.js';
import { SideinkFigureAnnotatorModal } from './figure-modal.js';
import {
  getObsidianStrings,
  resolveObsidianLang,
  type ObsidianStrings,
  type SideinkLangSetting,
} from './i18n.js';
import { createSideinkLogoSvg, resolveReviewerColor } from './reviewer-colors.js';

export const VIEW_TYPE_STREAM = 'sideink-stream-view';
export const VIEW_TYPE_READ_LEAF = 'sideink-read-leaf-view';

export type MarkupThemeSetting = 'red-blue' | 'classic-red';

export interface SideinkObsidianSettings {
  language: SideinkLangSetting;
  markupTheme: MarkupThemeSetting;
  serifPaper: boolean;
  authorName: string;
  sidecarDir: SidecarDirName;
  softWrapDiff: boolean;
  inlineHighlights: boolean;
  inlineDeletions: boolean;
  showEditorRibbon: boolean;
  selectionCommentButton: boolean;
  hideSidecarFolder: boolean;
  shownExcludeTip: boolean;
}

const DEFAULT_SETTINGS: SideinkObsidianSettings = {
  language: 'auto',
  markupTheme: 'red-blue',
  serifPaper: true,
  authorName: 'Author',
  sidecarDir: '_sideink',
  softWrapDiff: true,
  inlineHighlights: true,
  inlineDeletions: true,
  showEditorRibbon: true,
  selectionCommentButton: true,
  hideSidecarFolder: false,
  shownExcludeTip: false,
};

const PASSIVE_CHECKPOINT_INTERVAL_MS = 180_000;

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function makeEl<K extends keyof HTMLElementTagNameMap>(
  _doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  return createEl(tag, { cls: className, text });
}

function formatCategoryLabel(cat: CommentCategory, t: ObsidianStrings): string {
  if (cat === 'polish') return t.catPolish;
  if (cat === 'question') return t.catQuestion;
  if (cat === 'citation') return t.catCitation;
  if (cat === 'praise') return t.catPraise;
  return t.catRevision;
}

function formatHunkType(type: RevisionHunkV3['type'], t: ObsidianStrings): string {
  if (type === 'insert') return t.hunkInsert;
  if (type === 'delete') return t.hunkDelete;
  return t.hunkReplace;
}

function extractFirstImageSrcFromMarkdown(md: string): { rawSrc: string; line: number } | null {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const mdImg = lines[i].match(/!\[[^\]]*\]\((?:<([^>]+)>|([^)\s]+))/);
    if (mdImg) return { rawSrc: (mdImg[1] || mdImg[2]).trim(), line: i + 1 };
    const wikiImg = lines[i].match(/!\[\[([^\]|]+?)(?:\|[^\]]*)?\]\]/);
    if (wikiImg && /\.(png|jpe?g|webp|gif|svg)$/i.test(wikiImg[1].trim())) {
      return { rawSrc: wikiImg[1].trim(), line: i + 1 };
    }
  }
  return null;
}

function clearFindHighlights(root: HTMLElement): void {
  root.querySelectorAll('mark.si-obs-find-hit').forEach((m) => {
    const parent = m.parentNode;
    if (!parent) return;
    parent.replaceChild(root.ownerDocument.createTextNode(m.textContent || ''), m);
    parent.normalize();
  });
}

function highlightFindMatches(root: HTMLElement, query: string): HTMLElement[] {
  clearFindHighlights(root);
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const doc = root.ownerDocument;
  const hits: HTMLElement[] = [];
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const nodes: Text[] = [];
  let cur: Node | null;
  while ((cur = walker.nextNode())) {
    const parent = cur.parentElement;
    if (!parent || parent.closest('button, input, textarea, script, style, .mjx-container')) continue;
    if ((cur.nodeValue || '').toLowerCase().includes(needle)) nodes.push(cur as Text);
  }
  for (const textNode of nodes) {
    const val = textNode.nodeValue || '';
    const low = val.toLowerCase();
    const frag = createFragment();
    let idx = 0;
    let found = low.indexOf(needle, idx);
    while (found !== -1) {
      if (found > idx) frag.appendChild(doc.createTextNode(val.slice(idx, found)));
      const mark = createEl('mark', { cls: 'si-obs-find-hit', text: val.slice(found, found + needle.length) });
      frag.appendChild(mark);
      hits.push(mark);
      idx = found + needle.length;
      found = low.indexOf(needle, idx);
    }
    if (idx < val.length) frag.appendChild(doc.createTextNode(val.slice(idx)));
    textNode.parentNode?.replaceChild(frag, textNode);
  }
  return hits;
}

class SideinkConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly titleText: string,
    private readonly messageText: string,
    private readonly confirmLabel: string,
    private readonly cancelLabel: string,
    private readonly onConfirm: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    const doc = contentEl.ownerDocument;
    contentEl.classList.add('si-obs-modal');
    clearElement(contentEl);
    contentEl.appendChild(makeEl(doc, 'h3', undefined, this.titleText));
    contentEl.appendChild(makeEl(doc, 'p', 'si-obs-body', this.messageText));
    const foot = makeEl(doc, 'div', 'si-obs-modal-foot');
    const cancelBtn = makeEl(doc, 'button', 'si-obs-btn-subtle', this.cancelLabel);
    cancelBtn.addEventListener('click', () => this.close());
    const okBtn = makeEl(doc, 'button', 'si-obs-btn-primary', this.confirmLabel);
    okBtn.addEventListener('click', () => {
      this.close();
      this.onConfirm();
    });
    foot.append(cancelBtn, okBtn);
    contentEl.appendChild(foot);
  }

  onClose(): void {
    clearElement(this.contentEl);
  }
}

interface DraftCommentContext {
  file: TFile;
  quote: string;
  prefix: string;
  suffix: string;
  sectionPath: string;
  lineHint: number;
  offset?: number;
  body: string;
  author: string;
  category: CommentCategory;
}

/**
 * Renders a sleek zero-modal inline Draft Comment Composer card right inside
 * the Right Sidebar or Word View margin rail so the manuscript stays 100% visible while writing!
 */
function buildInlineDraftComposerCard(
  doc: Document,
  draft: DraftCommentContext,
  t: ObsidianStrings,
  extraClass: string,
  onSubmit: (result: { body: string; author: string; category: CommentCategory }) => void,
  onCancel: () => void,
): HTMLElement {
  const card = makeEl(doc, 'div', `si-obs-card si-obs-composer-card${extraClass ? ` ${extraClass}` : ''}`);
  card.dataset.siCardId = '__draft__';

  const head = makeEl(doc, 'div', 'si-obs-card-head');
  const titleGroup = makeEl(doc, 'div', 'si-obs-card-who');
  titleGroup.appendChild(makeEl(doc, 'span', 'si-obs-author', t.modalAddComment));
  titleGroup.appendChild(makeEl(doc, 'span', 'si-obs-badge', `L${draft.lineHint}`));
  const closeBtn = makeEl(doc, 'button', 'si-obs-chip', '×');
  closeBtn.type = 'button';
  closeBtn.title = t.btnCancel;
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    onCancel();
  });
  head.append(titleGroup, closeBtn);
  card.appendChild(head);

  card.appendChild(
    makeEl(doc, 'div', 'si-obs-quote', draft.quote.trim() ? draft.quote.slice(0, 140) : t.modalNoteLevel),
  );

  const submit = () => {
    const trimmed = draft.body.trim();
    if (!trimmed) {
      new Notice(t.modalEnterBody);
      ta.focus();
      return;
    }
    onSubmit({
      body: trimmed,
      author: draft.author.trim() || 'Author',
      category: draft.category,
    });
  };

  const ta = makeEl(doc, 'textarea', 'si-obs-composer-ta');
  ta.rows = 3;
  ta.placeholder = t.modalPlaceholder;
  ta.value = draft.body;
  ta.addEventListener('input', () => {
    draft.body = ta.value;
  });
  ta.addEventListener('keydown', (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  });
  card.appendChild(ta);

  const metaRow = makeEl(doc, 'div', 'si-obs-composer-meta');
  const authorInput = makeEl(doc, 'input', 'si-obs-composer-input');
  authorInput.type = 'text';
  authorInput.placeholder = t.modalReviewer;
  authorInput.title = t.modalReviewer;
  authorInput.value = draft.author;
  authorInput.addEventListener('input', () => {
    draft.author = authorInput.value;
  });

  const catSelect = makeEl(doc, 'select', 'si-obs-composer-select');
  catSelect.title = t.modalCategory;
  const cats: Array<[CommentCategory, string]> = [
    ['revision', t.catRevision],
    ['polish', t.catPolish],
    ['question', t.catQuestion],
    ['citation', t.catCitation],
    ['praise', t.catPraise],
  ];
  for (const [val, label] of cats) {
    const opt = makeEl(doc, 'option', undefined, label);
    opt.value = val;
    if (val === draft.category) opt.selected = true;
    catSelect.appendChild(opt);
  }
  catSelect.addEventListener('change', () => {
    draft.category = catSelect.value as CommentCategory;
  });
  metaRow.append(authorInput, catSelect);
  card.appendChild(metaRow);

  const foot = makeEl(doc, 'div', 'si-obs-composer-foot');
  const cancelBtn = makeEl(doc, 'button', 'si-obs-chip', t.btnCancel);
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    onCancel();
  });
  const saveBtn = makeEl(doc, 'button', 'si-obs-btn-primary', t.btnSaveComment);
  saveBtn.type = 'button';
  saveBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    submit();
  });
  foot.append(cancelBtn, saveBtn);
  card.appendChild(foot);

  window.setTimeout(() => {
    if (doc.body.contains(ta)) {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
  }, 20);

  return card;
}

class SideinkRelinkModal extends Modal {
  constructor(
    app: App,
    private readonly targetFile: TFile,
    private readonly orphans: OrphanDocInfo[],
    private readonly t: ObsidianStrings,
    private readonly onPick: (oldRelPath: string) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, t } = this;
    const doc = contentEl.ownerDocument;
    contentEl.classList.add('si-obs-modal');
    clearElement(contentEl);
    contentEl.appendChild(makeEl(doc, 'h3', undefined, t.modalRelinkTitle(this.targetFile.basename)));

    if (this.orphans.length === 0) {
      contentEl.appendChild(makeEl(doc, 'p', 'si-obs-empty', t.emptyNoOrphans));
      return;
    }

    for (const o of this.orphans) {
      const row = makeEl(doc, 'div', 'si-obs-file-row');
      row.appendChild(makeEl(doc, 'div', 'si-obs-author', o.oldRelPath));
      const reason =
        o.matchReason === 'content-hash'
          ? t.orphanReasonHash
          : o.matchReason === 'case-only-path'
            ? t.orphanReasonCase
            : t.orphanReasonOther;
      row.appendChild(makeEl(doc, 'div', 'si-obs-meta', t.orphanMeta(o.openComments, reason)));
      row.addEventListener('click', () => {
        this.close();
        this.onPick(o.oldRelPath);
      });
      contentEl.appendChild(row);
    }
  }

  onClose(): void {
    clearElement(this.contentEl);
  }
}

interface ActiveFileReviewState {
  file: TFile;
  absPath: string;
  content: string;
  baselineContent: string | null;
  hunks: RevisionHunkV3[];
  threads: ReviewThreadV2[];
  anchors: Map<string, ResolvedAnchorResult>;
  proposals: EditProposalV2[];
  conflictCopyCount: number;
  conflictBothDirs: boolean;
  activeSidecarDir: SidecarDirName;
  orphanHint: OrphanDocInfo | null;
}

interface SyncCardItem {
  id: string;
  el: HTMLElement;
  line: number;
  offset?: number;
  pinned: boolean;
}

class SideinkStreamView extends ItemView {
  private activeTab: 'note' | 'all' = 'note';
  private sidebarLayout: 'sync' | 'list' = 'sync';
  private commentFilter: 'open' | 'all' = 'open';
  private replyingThreadId: string | null = null;
  private focusedCardId: string | null = null;
  private draftComment: DraftCommentContext | null = null;
  private lastRenderedFilePath: string | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private syncContext: {
    file: TFile;
    rail: HTMLElement;
    stage: HTMLElement;
    abovePill: HTMLButtonElement;
    items: SyncCardItem[];
  } | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly plugin: SideinkObsidianPlugin) {
    super(leaf);
  }

  private disconnectObserver(): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
  }

  isEditingActiveForFile(filePath: string): boolean {
    if (this.lastRenderedFilePath !== filePath) return false;
    const active = this.contentEl.ownerDocument?.activeElement;
    if (!active || !this.contentEl.contains(active)) return false;
    const tag = active.tagName;
    return tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT';
  }

  async openDraftComment(draft: DraftCommentContext): Promise<void> {
    this.activeTab = 'note';
    this.draftComment = draft;
    this.replyingThreadId = null;
    await this.render(true);
    this.repositionSyncedCards(draft.file.path);
    const target = this.contentEl.querySelector<HTMLElement>('[data-si-card-id="__draft__"]');
    target?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async focusCard(cardId: string, forceList = false): Promise<void> {
    this.activeTab = 'note';
    if (forceList) this.sidebarLayout = 'list';
    this.focusedCardId = cardId;
    await this.render(true);
    this.repositionSyncedCards();
    const target = this.contentEl.querySelector<HTMLElement>(`[data-si-card-id="${cardId.replace(/"/g, '')}"]`);
    if (target) {
      target.classList.remove('is-hidden');
      target.classList.add('is-focused');
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      window.setTimeout(() => target.classList.remove('is-focused'), 2200);
    }
    this.focusedCardId = null;
  }

  /**
   * 60fps zero-DOM-rebuild card alignment: tracks Obsidian's live CM6 editor scroll
   * and floats every comment card (and active inline draft composer) right beside its paragraph!
   */
  repositionSyncedCards(onlyFilePath?: string): void {
    const ctx = this.syncContext;
    if (!ctx || this.activeTab !== 'note' || this.sidebarLayout !== 'sync') return;
    if (onlyFilePath && ctx.file.path !== onlyFilePath) return;

    const railRect = ctx.rail.getBoundingClientRect();
    if (railRect.height <= 0 || railRect.width <= 0) return;

    const t = this.plugin.t();
    const measured = ctx.items.map((item) => ({
      item,
      coords: this.plugin.getEditorViewportTop(ctx.file.path, { offset: item.offset, line: item.line }),
    }));

    const hasLiveEditor = measured.some((m) => m.coords !== null);
    measured.sort((a, b) => {
      const aKey = a.item.offset !== undefined ? a.item.offset : a.item.line * 10_000;
      const bKey = b.item.offset !== undefined ? b.item.offset : b.item.line * 10_000;
      return aKey - bKey;
    });

    if (!hasLiveEditor) {
      ctx.abovePill.classList.remove('is-visible');
      let cursorTop = 4;
      for (const { item } of measured) {
        item.el.classList.remove('is-hidden');
        item.el.style.top = `${cursorTop}px`;
        cursorTop += (item.el.offsetHeight || 112) + 8;
      }
      ctx.stage.style.minHeight = `${Math.max(cursorTop + 32, Math.round(railRect.height - 4))}px`;
      return;
    }

    const aboveItems: SyncCardItem[] = [];
    const visibleEntries: typeof measured = [];
    for (const entry of measured) {
      if (entry.coords && entry.coords.top < entry.coords.editorTop - 56 && !entry.item.pinned) {
        aboveItems.push(entry.item);
      } else {
        visibleEntries.push(entry);
      }
    }

    for (const ab of aboveItems) {
      ab.el.classList.add('is-hidden');
    }

    if (aboveItems.length > 0) {
      ctx.abovePill.classList.add('is-visible');
      ctx.abovePill.textContent = t.syncAbovePill(aboveItems.length);
      const nearestAbove = aboveItems[aboveItems.length - 1];
      ctx.abovePill.onclick = () => this.plugin.jumpToLine(ctx.file, nearestAbove.line);
    } else {
      ctx.abovePill.classList.remove('is-visible');
    }

    let cursorTop = aboveItems.length > 0 ? 32 : 4;
    const gap = 8;
    for (const { item, coords } of visibleEntries) {
      item.el.classList.remove('is-hidden');
      const desired = coords ? Math.round(coords.top - railRect.top) : cursorTop;
      const placedTop = Math.max(cursorTop, desired);
      item.el.style.top = `${placedTop}px`;
      cursorTop = placedTop + (item.el.offsetHeight || 112) + gap;
    }
    ctx.stage.style.minHeight = `${Math.max(cursorTop + 36, Math.round(railRect.height - 4))}px`;
  }

  getViewType(): string {
    return VIEW_TYPE_STREAM;
  }

  getDisplayText(): string {
    return this.plugin.t().viewStreamTitle;
  }

  getIcon(): string {
    return 'message-square';
  }

  async onOpen(): Promise<void> {
    await this.render(true);
  }

  async onClose(): Promise<void> {
    this.disconnectObserver();
    this.syncContext = null;
    clearElement(this.contentEl);
  }

  async render(force = false): Promise<void> {
    const t = this.plugin.t();
    const el = this.contentEl;
    const doc = el.ownerDocument;

    if (this.activeTab === 'note') {
      const targetFile = this.plugin.getTargetMarkdownFile();
      if (!force && targetFile && this.isEditingActiveForFile(targetFile.path)) {
        this.repositionSyncedCards(targetFile.path);
        return;
      }
    }

    this.disconnectObserver();
    this.syncContext = null;
    clearElement(el);
    el.classList.add('si-obs-stream');
    el.classList.toggle('is-sync-mode', this.activeTab === 'note' && this.sidebarLayout === 'sync');

    const summaries = this.plugin.getWorkspaceSummaries();
    const pendingFilesCount = summaries.filter((s) => s.openComments > 0 || s.pendingProposals > 0 || !s.existsOnDisk).length;

    const tabs = makeEl(doc, 'div', 'si-obs-tabs');
    const tabNote = makeEl(doc, 'button', `si-obs-tab${this.activeTab === 'note' ? ' is-active' : ''}`, t.tabThisNote);
    tabNote.addEventListener('click', () => {
      this.activeTab = 'note';
      void this.render(true);
    });
    const tabAll = makeEl(
      doc,
      'button',
      `si-obs-tab${this.activeTab === 'all' ? ' is-active' : ''}`,
      pendingFilesCount > 0 ? `${t.tabAllFiles} (${pendingFilesCount})` : t.tabAllFiles,
    );
    tabAll.addEventListener('click', () => {
      this.activeTab = 'all';
      void this.render(true);
    });
    tabs.append(tabNote, tabAll);
    el.appendChild(tabs);

    if (this.activeTab === 'all') {
      this.lastRenderedFilePath = null;
      this.renderAllFilesTab(el, doc, summaries, t);
      return;
    }

    const state = await this.plugin.loadActiveFileState();
    this.lastRenderedFilePath = state ? state.file.path : null;
    if (this.draftComment && (!state || this.draftComment.file.path !== state.file.path)) {
      this.draftComment = null;
    }

    const header = makeEl(doc, 'div', 'si-obs-header');
    const titleRow = makeEl(doc, 'div', 'si-obs-title-row');
    const titleGroup = makeEl(doc, 'div', 'si-obs-title-group');
    titleGroup.appendChild(createSideinkLogoSvg(doc, 17));
    if (state) {
      const tracking = state.baselineContent !== null;
      const dot = makeEl(doc, 'span', `si-obs-dot${tracking ? ' is-tracking' : ''}`);
      dot.title = tracking ? t.trackingOn : t.trackingOff;
      titleGroup.appendChild(dot);
    }
    const titleEl = makeEl(doc, 'div', 'si-obs-title', state ? state.file.basename : 'Sideink');
    if (state) titleEl.title = state.file.path;
    titleGroup.appendChild(titleEl);
    const wordBtn = makeEl(doc, 'button', 'si-obs-btn-icon', t.btnWordView);
    wordBtn.addEventListener('click', () => void this.plugin.openReadLeaf());
    titleRow.append(titleGroup, wordBtn);
    header.appendChild(titleRow);

    const row1 = makeEl(doc, 'div', 'si-obs-btn-grid');
    const commentBtn = makeEl(doc, 'button', 'si-obs-btn-primary', t.btnComment);
    commentBtn.title = t.btnCommentTip;
    commentBtn.addEventListener('click', () => void this.plugin.openCommentModalSmart());

    const exportBtn = makeEl(doc, 'button', 'si-obs-btn-subtle', t.btnExportWord);
    exportBtn.title = t.btnExportWordTip;
    exportBtn.addEventListener('click', () => void this.plugin.exportActiveToDocx());
    row1.append(commentBtn, exportBtn);

    const row2 = makeEl(doc, 'div', 'si-obs-btn-grid');
    const lockBtn = makeEl(
      doc,
      'button',
      'si-obs-btn-subtle',
      state && state.baselineContent !== null ? t.btnRelockBaseline : t.btnLockBaseline,
    );
    lockBtn.addEventListener('click', () => void this.plugin.lockActiveBaseline());

    const copyBtn = makeEl(doc, 'button', 'si-obs-btn-subtle', t.btnCopyAi);
    copyBtn.addEventListener('click', () => void this.plugin.copyOpenNotesForAi());
    row2.append(lockBtn, copyBtn);

    header.append(row1, row2);
    el.appendChild(header);

    if (!state) {
      el.appendChild(makeEl(doc, 'div', 'si-obs-empty-box', t.emptyOpenNote));
      return;
    }

    if (state.conflictBothDirs) {
      el.appendChild(makeEl(doc, 'div', 'si-obs-banner', t.bannerBothDirs));
    }
    if (state.conflictCopyCount > 0) {
      el.appendChild(makeEl(doc, 'div', 'si-obs-banner', t.bannerSyncConflict(state.conflictCopyCount, state.activeSidecarDir)));
    }
    if (state.orphanHint) {
      const banner = makeEl(doc, 'div', 'si-obs-banner');
      banner.appendChild(makeEl(doc, 'div', undefined, t.bannerOrphan(state.orphanHint.oldRelPath, state.orphanHint.openComments)));
      const relinkBtn = makeEl(doc, 'button', 'si-obs-btn-subtle', t.btnRelinkToNote);
      relinkBtn.addEventListener('click', () => void this.plugin.relinkOrphanToFile(state.orphanHint!.oldRelPath, state.file));
      banner.appendChild(relinkBtn);
      el.appendChild(banner);
    }

    const openThreads = state.threads.filter((x) => x.status === 'open');
    const resolvedCount = state.threads.length - openThreads.length;
    const shownThreads =
      this.commentFilter === 'open' && openThreads.length > 0
        ? openThreads
        : this.commentFilter === 'open' && resolvedCount > 0
          ? []
          : state.threads;

    // Prominent Mode Bar: [ 随段 | 列表 ] + Change Count / Filter
    const modeBar = makeEl(doc, 'div', 'si-obs-mode-bar');
    const seg2 = makeEl(doc, 'div', 'si-obs-seg3');
    const btnSync = makeEl(
      doc,
      'button',
      `si-obs-seg-btn${this.sidebarLayout === 'sync' ? ' is-active' : ''}`,
      t.modeSync,
    );
    btnSync.title = t.modeSyncTip;
    btnSync.addEventListener('click', () => {
      this.sidebarLayout = 'sync';
      void this.render(true);
    });
    const btnList = makeEl(
      doc,
      'button',
      `si-obs-seg-btn${this.sidebarLayout === 'list' ? ' is-active' : ''}`,
      t.modeList,
    );
    btnList.title = t.modeListTip;
    btnList.addEventListener('click', () => {
      this.sidebarLayout = 'list';
      void this.render(true);
    });
    seg2.append(btnSync, btnList);
    modeBar.appendChild(seg2);

    const modeRight = makeEl(doc, 'div', 'si-obs-section-tools');
    if (this.sidebarLayout === 'sync' && state.hunks.length > 0) {
      const hunkPill = makeEl(doc, 'button', 'si-obs-hunk-pill', t.hunksSummaryPill(state.hunks.length));
      hunkPill.title = t.modeListTip;
      hunkPill.addEventListener('click', () => {
        this.sidebarLayout = 'list';
        void this.render(true);
      });
      modeRight.appendChild(hunkPill);
    }
    if (resolvedCount > 0) {
      const fOpen = makeEl(doc, 'button', `si-obs-chip${this.commentFilter === 'open' ? ' is-active' : ''}`, t.filterOpen);
      fOpen.addEventListener('click', () => {
        this.commentFilter = 'open';
        void this.render(true);
      });
      const fAll = makeEl(doc, 'button', `si-obs-chip${this.commentFilter === 'all' ? ' is-active' : ''}`, t.filterAll);
      fAll.addEventListener('click', () => {
        this.commentFilter = 'all';
        void this.render(true);
      });
      modeRight.append(fOpen, fAll);
    }
    modeBar.appendChild(modeRight);
    el.appendChild(modeBar);

    const activeDraft = this.draftComment && this.draftComment.file.path === state.file.path ? this.draftComment : null;

    // ==================== 随段 (Paragraph-Synced) Right Sidebar Mode ====================
    if (this.sidebarLayout === 'sync') {
      if (state.proposals.length > 0) {
        const propWrap = makeEl(doc, 'div', 'si-obs-sync-top-stack');
        for (const p of state.proposals) {
          propWrap.appendChild(this.renderProposalCard(doc, state.file, p, t));
        }
        el.appendChild(propWrap);
      }

      const syncRail = makeEl(doc, 'div', 'si-obs-sync-rail');
      const abovePill = makeEl(doc, 'button', 'si-obs-above-pill');
      abovePill.type = 'button';
      syncRail.appendChild(abovePill);

      const syncStage = makeEl(doc, 'div', 'si-obs-sync-stage');
      syncRail.appendChild(syncStage);
      el.appendChild(syncRail);

      const syncItems: SyncCardItem[] = [];

      if (activeDraft) {
        const composerEl = buildInlineDraftComposerCard(
          doc,
          activeDraft,
          t,
          'si-obs-sync-card',
          (payload) => {
            const submitted = activeDraft;
            this.draftComment = null;
            void this.plugin.createTextComment(submitted, payload);
          },
          () => {
            this.draftComment = null;
            void this.render(true);
          },
        );
        syncStage.appendChild(composerEl);
        syncItems.push({
          id: '__draft__',
          el: composerEl,
          line: activeDraft.lineHint,
          offset: activeDraft.offset,
          pinned: true,
        });
      }

      for (const thr of shownThreads) {
        const anchor = state.anchors.get(thr.id) || resolveThreadAnchor(state.content, thr, state.hunks);
        const card = this.renderThreadCard(doc, state.file, thr, anchor.line, anchor.deleted, t);
        card.classList.add('si-obs-sync-card');
        syncStage.appendChild(card);
        syncItems.push({
          id: thr.id,
          el: card,
          line: anchor.line,
          offset: anchor.deleted ? undefined : anchor.from,
          pinned: thr.id === this.replyingThreadId || thr.id === this.focusedCardId,
        });
      }

      if (syncItems.length === 0) {
        if (state.baselineContent === null) {
          const emptyBox = makeEl(doc, 'div', 'si-obs-empty-box');
          emptyBox.appendChild(makeEl(doc, 'div', undefined, t.emptyNoBaseline));
          const startBtn = makeEl(doc, 'button', 'si-obs-btn-subtle', t.btnLockBaseline);
          startBtn.addEventListener('click', () => void this.plugin.lockActiveBaseline());
          emptyBox.appendChild(startBtn);
          syncStage.appendChild(emptyBox);
        } else {
          syncStage.appendChild(makeEl(doc, 'div', 'si-obs-empty-box', t.emptyNoComments));
        }
        return;
      }

      this.syncContext = {
        file: state.file,
        rail: syncRail,
        stage: syncStage,
        abovePill,
        items: syncItems,
      };
      this.repositionSyncedCards(state.file.path);
      window.setTimeout(() => this.repositionSyncedCards(state.file.path), 100);
      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObserver = new ResizeObserver(() => this.repositionSyncedCards(state.file.path));
        this.resizeObserver.observe(syncRail);
      }
      return;
    }

    // ==================== 列表 (Compact List) Right Sidebar Mode ====================
    const hunkHead = makeEl(doc, 'div', 'si-obs-section-head');
    hunkHead.appendChild(makeEl(doc, 'div', 'si-obs-section-title', `${t.secTrackChanges} (${state.hunks.length})`));
    if (state.hunks.length > 0) {
      const tools = makeEl(doc, 'div', 'si-obs-section-tools');
      const accAll = makeEl(doc, 'button', 'si-obs-chip is-accept', `✓ ${t.btnAcceptAll}`);
      accAll.addEventListener('click', () => this.plugin.confirmAcceptAll(state.file, state.hunks.length));
      const rejAll = makeEl(doc, 'button', 'si-obs-chip is-danger', `✕ ${t.btnRejectAll}`);
      rejAll.addEventListener('click', () => this.plugin.confirmRejectAll(state.file, state.hunks.length));
      tools.append(accAll, rejAll);
      hunkHead.appendChild(tools);
    }
    el.appendChild(hunkHead);

    if (state.baselineContent === null) {
      const emptyBox = makeEl(doc, 'div', 'si-obs-empty-box');
      emptyBox.appendChild(makeEl(doc, 'div', undefined, t.emptyNoBaseline));
      const startBtn = makeEl(doc, 'button', 'si-obs-btn-subtle', t.btnLockBaseline);
      startBtn.addEventListener('click', () => void this.plugin.lockActiveBaseline());
      emptyBox.appendChild(startBtn);
      el.appendChild(emptyBox);
    } else if (state.hunks.length === 0) {
      el.appendChild(makeEl(doc, 'div', 'si-obs-empty', t.emptyNoRevisions));
    } else {
      for (const h of state.hunks) {
        el.appendChild(this.renderHunkCard(doc, state.file, h, t));
      }
    }

    if (state.proposals.length > 0) {
      const propHead = makeEl(doc, 'div', 'si-obs-section-head');
      propHead.appendChild(makeEl(doc, 'div', 'si-obs-section-title', `${t.secAiProposals} (${state.proposals.length})`));
      el.appendChild(propHead);
      for (const p of state.proposals) {
        el.appendChild(this.renderProposalCard(doc, state.file, p, t));
      }
    }

    const comHead = makeEl(doc, 'div', 'si-obs-section-head');
    comHead.appendChild(makeEl(doc, 'div', 'si-obs-section-title', `${t.secComments} (${openThreads.length}/${state.threads.length})`));
    el.appendChild(comHead);

    if (activeDraft) {
      el.appendChild(
        buildInlineDraftComposerCard(
          doc,
          activeDraft,
          t,
          '',
          (payload) => {
            const submitted = activeDraft;
            this.draftComment = null;
            void this.plugin.createTextComment(submitted, payload);
          },
          () => {
            this.draftComment = null;
            void this.render(true);
          },
        ),
      );
    }

    if (state.threads.length === 0 && !activeDraft) {
      el.appendChild(makeEl(doc, 'div', 'si-obs-empty-box', t.emptyNoComments));
    } else if (shownThreads.length === 0 && !activeDraft) {
      el.appendChild(makeEl(doc, 'div', 'si-obs-empty', t.emptyNoRevisions));
    } else {
      for (const thr of shownThreads) {
        const anchor = state.anchors.get(thr.id) || resolveThreadAnchor(state.content, thr, state.hunks);
        el.appendChild(this.renderThreadCard(doc, state.file, thr, anchor.line, anchor.deleted, t));
      }
    }
  }

  private renderAllFilesTab(el: HTMLElement, doc: Document, summaries: WorkspaceDocSummary[], t: ObsidianStrings): void {
    const header = makeEl(doc, 'div', 'si-obs-header');
    const row = makeEl(doc, 'div', 'si-obs-title-row');
    row.appendChild(makeEl(doc, 'div', 'si-obs-title', t.overviewTitle));
    const refreshBtn = makeEl(doc, 'button', 'si-obs-btn-icon', t.btnRefresh);
    refreshBtn.addEventListener('click', () => {
      this.plugin.invalidateStoreCache();
      void this.render();
    });
    row.appendChild(refreshBtn);
    header.appendChild(row);
    el.appendChild(header);

    const activeItems = summaries.filter((s) => s.existsOnDisk && (s.openComments > 0 || s.pendingProposals > 0 || s.possiblyChanged || s.hasBaseline));
    const missingItems = summaries.filter((s) => !s.existsOnDisk && (s.openComments > 0 || s.pendingProposals > 0 || s.hasBaseline));

    if (activeItems.length === 0 && missingItems.length === 0) {
      el.appendChild(makeEl(doc, 'div', 'si-obs-empty-box', t.emptyNoReviewedFiles));
      return;
    }

    if (activeItems.length > 0) {
      el.appendChild(makeEl(doc, 'div', 'si-obs-section-title', `${t.secTrackedNotes} (${activeItems.length})`));
      for (const s of activeItems) {
        const item = makeEl(doc, 'div', 'si-obs-file-row');
        const head = makeEl(doc, 'div', 'si-obs-card-head');
        head.appendChild(makeEl(doc, 'span', 'si-obs-author', path.basename(s.docRelPath)));
        const badges: string[] = [];
        if (s.openComments > 0) badges.push(t.badgeOpen(s.openComments));
        if (s.pendingProposals > 0) badges.push(t.badgeProp(s.pendingProposals));
        if (s.possiblyChanged) badges.push(t.badgeChanged);
        else if (s.hasBaseline) badges.push(t.badgeLocked);
        head.appendChild(makeEl(doc, 'span', 'si-obs-meta', badges.join(' · ')));
        item.appendChild(head);
        item.appendChild(makeEl(doc, 'div', 'si-obs-file-path', s.docRelPath));
        item.addEventListener('click', () => {
          this.activeTab = 'note';
          void this.app.workspace.openLinkText(s.docRelPath, '', false);
        });
        el.appendChild(item);
      }
    }

    if (missingItems.length > 0) {
      el.appendChild(makeEl(doc, 'div', 'si-obs-section-title', `${t.secUnlinked} (${missingItems.length})`));
      for (const m of missingItems) {
        const card = makeEl(doc, 'div', 'si-obs-card is-missing');
        card.appendChild(makeEl(doc, 'div', 'si-obs-author', m.docRelPath));
        card.appendChild(makeEl(doc, 'div', 'si-obs-meta', t.missingFileMeta(m.openComments)));
        const foot = makeEl(doc, 'div', 'si-obs-card-foot');
        const relinkBtn = makeEl(doc, 'button', 'si-obs-chip is-accent', t.btnRelinkToActive);
        relinkBtn.addEventListener('click', () => {
          const active = this.plugin.getTargetMarkdownFile();
          if (!active) {
            new Notice(t.noticeOpenNoteRelink);
            return;
          }
          void this.plugin.relinkOrphanToFile(m.docRelPath, active);
        });
        foot.appendChild(relinkBtn);
        card.appendChild(foot);
        el.appendChild(card);
      }
    }
  }

  private renderHunkCard(doc: Document, file: TFile, h: RevisionHunkV3, t: ObsidianStrings): HTMLElement {
    const card = makeEl(doc, 'div', `si-obs-card is-hunk${this.focusedCardId === h.id ? ' is-focused' : ''}`);
    card.dataset.siCardId = h.id;

    const head = makeEl(doc, 'div', 'si-obs-card-head');
    head.appendChild(makeEl(doc, 'span', 'si-obs-badge', formatHunkType(h.type, t)));
    const lineBtn = makeEl(doc, 'span', 'si-obs-line-link', `L${h.newLine} ↗`);
    lineBtn.title = t.jumpLineTip(h.newLine);
    lineBtn.addEventListener('click', () => this.plugin.jumpToLine(file, h.newLine));
    head.appendChild(lineBtn);
    card.appendChild(head);

    const body = makeEl(doc, 'div', 'si-obs-body');
    if (h.oldText) {
      body.appendChild(makeEl(doc, 'span', 'si-obs-del', h.oldText.slice(0, 120)));
      body.appendChild(doc.createTextNode(' '));
    }
    if (h.newText) {
      body.appendChild(makeEl(doc, 'span', 'si-obs-ins', h.newText.slice(0, 120)));
    }
    card.appendChild(body);

    const foot = makeEl(doc, 'div', 'si-obs-card-foot');
    const btnAcc = makeEl(doc, 'button', 'si-obs-chip is-accept', `✓ ${t.btnAccept}`);
    btnAcc.onclick = () => void this.plugin.acceptHunk(file, h.id);
    const btnRej = makeEl(doc, 'button', 'si-obs-chip is-danger', `✕ ${t.btnReject}`);
    btnRej.onclick = () => void this.plugin.rejectHunk(file, h.id);
    foot.append(btnAcc, btnRej);
    card.appendChild(foot);
    return card;
  }

  private renderProposalCard(doc: Document, file: TFile, p: EditProposalV2, t: ObsidianStrings): HTMLElement {
    const card = makeEl(doc, 'div', 'si-obs-card is-proposal');
    const head = makeEl(doc, 'div', 'si-obs-card-head');
    head.appendChild(makeEl(doc, 'span', 'si-obs-author', `✦ ${p.author}`));
    const lineBtn = makeEl(doc, 'span', 'si-obs-line-link', `L${p.lineHint} ↗`);
    lineBtn.title = t.jumpLineTip(p.lineHint);
    lineBtn.addEventListener('click', () => this.plugin.jumpToLine(file, p.lineHint));
    head.appendChild(lineBtn);
    card.appendChild(head);

    card.appendChild(makeEl(doc, 'div', 'si-obs-body', p.rationale));

    const foot = makeEl(doc, 'div', 'si-obs-card-foot');
    const btnApply = makeEl(doc, 'button', 'si-obs-chip is-accept', `✓ ${t.btnApply}`);
    btnApply.onclick = () => void this.plugin.applyProposal(file, p.id);
    const btnDis = makeEl(doc, 'button', 'si-obs-chip is-danger', t.btnDismiss);
    btnDis.onclick = () => void this.plugin.dismissProposal(file, p.id);
    foot.append(btnApply, btnDis);
    card.appendChild(foot);
    return card;
  }

  private renderThreadCard(
    doc: Document,
    file: TFile,
    thr: ReviewThreadV2,
    line: number,
    deleted: boolean,
    t: ObsidianStrings,
  ): HTMLElement {
    const rc = resolveReviewerColor(thr.author, thr.authorRole);
    const card = makeEl(
      doc,
      'div',
      `si-obs-card si-rc-${rc}${thr.authorRole === 'ai' ? ' is-ai' : ''}${thr.status === 'resolved' ? ' is-resolved' : ''}${this.focusedCardId === thr.id ? ' is-focused' : ''}`,
    );
    card.dataset.siCardId = thr.id;

    const head = makeEl(doc, 'div', 'si-obs-card-head');
    const who = makeEl(doc, 'div', 'si-obs-card-who');
    who.appendChild(makeEl(doc, 'span', 'si-obs-author-dot'));
    const prefix = thr.authorRole === 'ai' ? '✦ ' : '';
    who.appendChild(makeEl(doc, 'span', 'si-obs-author', prefix + thr.author));
    who.appendChild(makeEl(doc, 'span', 'si-obs-badge', formatCategoryLabel(thr.category, t)));
    if (deleted) who.appendChild(makeEl(doc, 'span', 'si-obs-badge', t.badgeDeleted));
    const lineBtn = makeEl(doc, 'span', 'si-obs-line-link', `L${line} ↗`);
    lineBtn.title = t.jumpLineTip(line);
    lineBtn.addEventListener('click', () => this.plugin.jumpToLine(file, line));
    head.append(who, lineBtn);
    card.appendChild(head);

    if (thr.quote.trim()) {
      const qEl = makeEl(doc, 'div', 'si-obs-quote', thr.quote.slice(0, 140));
      qEl.title = t.jumpLineTip(line);
      qEl.addEventListener('click', () => this.plugin.jumpToLine(file, line));
      card.appendChild(qEl);
    }

    if (thr.anchor.kind === 'figure') {
      const figSrc = thr.anchor.src;
      const figResUrl = this.plugin.resolveFigureResourceUrl(thr);
      if (figResUrl) {
        const img = makeEl(doc, 'img', 'si-obs-fig-thumb');
        img.src = figResUrl;
        img.alt = figSrc;
        img.title = figSrc;
        img.addEventListener('click', () => void this.app.workspace.openLinkText(figSrc, file.path, true));
        card.appendChild(img);
      }
    }

    card.appendChild(makeEl(doc, 'div', 'si-obs-body', thr.body));

    if (thr.replies.length > 0) {
      const repWrap = makeEl(doc, 'div', 'si-obs-replies');
      for (const r of thr.replies) {
        const repEl = makeEl(doc, 'div', 'si-obs-reply');
        repEl.appendChild(makeEl(doc, 'span', 'si-obs-reply-author', `${r.authorRole === 'ai' ? '✦ ' : ''}${r.author}:`));
        repEl.appendChild(doc.createTextNode(r.body));
        repWrap.appendChild(repEl);
      }
      card.appendChild(repWrap);
    }

    if (this.replyingThreadId === thr.id) {
      const box = makeEl(doc, 'div', 'si-obs-reply-box');
      const ta = makeEl(doc, 'textarea', 'si-obs-reply-input');
      ta.placeholder = t.modalReplyPlaceholder;
      const sendReply = () => {
        if (!ta.value.trim()) return;
        this.replyingThreadId = null;
        void this.plugin.replyToThread(file, thr.id, ta.value.trim());
      };
      ta.addEventListener('keydown', (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          sendReply();
        }
      });
      const row = makeEl(doc, 'div', 'si-obs-actions');
      const sendBtn = makeEl(doc, 'button', 'si-obs-btn-primary', t.btnSend);
      sendBtn.addEventListener('click', sendReply);
      const cancelBtn = makeEl(doc, 'button', 'si-obs-chip', t.btnCancel);
      cancelBtn.addEventListener('click', () => {
        this.replyingThreadId = null;
        void this.render(true);
      });
      row.append(sendBtn, cancelBtn);
      box.append(ta, row);
      card.appendChild(box);
      window.setTimeout(() => ta.focus(), 10);
    }

    const foot = makeEl(doc, 'div', 'si-obs-card-foot');
    const btnReply = makeEl(doc, 'button', 'si-obs-chip', t.btnReply);
    btnReply.onclick = () => {
      this.replyingThreadId = this.replyingThreadId === thr.id ? null : thr.id;
      void this.render(true);
    };
    const btnRes = makeEl(doc, 'button', 'si-obs-chip is-accept', thr.status === 'resolved' ? t.btnReopen : t.btnResolve);
    btnRes.onclick = () => void this.plugin.toggleThreadResolved(file, thr.id);
    const btnDel = makeEl(doc, 'button', 'si-obs-chip is-danger', t.btnDelete);
    btnDel.onclick = () => void this.plugin.deleteThread(file, thr.id);

    foot.append(btnReply, btnRes, btnDel);
    card.appendChild(foot);
    return card;
  }
}

/**
 * 1:1 Flagship Word Review Studio Leaf:
 * - 2-row serene editorial ribbon (Sideink C2 Logo, Outline, Find, Markup|Final|Original, ↑/↓ Stepper, Accept/Reject All, Export Word)
 * - Collapsible Outline drawer + pure-DOM Find bar
 * - Unified 60fps scroll canvas with warm archival manuscript sheet + paragraph-aligned Word margin comments + inline replies + figure box annotation!
 */
class SideinkReadLeafView extends ItemView {
  private renderComponent: Component | null = null;
  private renderGeneration = 0;
  private floatBtn: HTMLButtonElement | null = null;
  private pendingQuote = '';
  private viewMode: ReviewViewMode = 'all';
  private showToc = false;
  private showFind = false;
  private findQuery = '';
  private findIndex = 0;
  private commentFilter: 'open' | 'all' = 'open';
  private replyingThreadId: string | null = null;
  private draftComment: DraftCommentContext | null = null;
  private lastRenderedFilePath: string | null = null;
  private currentHunkNavIdx = -1;
  private resizeObserver: ResizeObserver | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly plugin: SideinkObsidianPlugin) {
    super(leaf);
  }

  isEditingActiveForFile(filePath: string): boolean {
    if (this.lastRenderedFilePath !== filePath) return false;
    const active = this.contentEl.ownerDocument?.activeElement;
    if (!active || !this.contentEl.contains(active)) return false;
    const tag = active.tagName;
    return tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT';
  }

  async openDraftComment(draft: DraftCommentContext): Promise<void> {
    this.draftComment = draft;
    this.replyingThreadId = null;
    await this.render(true);
    const target = this.contentEl.querySelector<HTMLElement>('[data-si-card-id="__draft__"]');
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  getViewType(): string {
    return VIEW_TYPE_READ_LEAF;
  }

  getDisplayText(): string {
    return this.plugin.t().viewWordTitle;
  }

  getIcon(): string {
    return 'book-open';
  }

  async onOpen(): Promise<void> {
    await this.render(true);
  }

  async onClose(): Promise<void> {
    this.removeFloatBtn();
    this.disconnectObserver();
    this.unloadRenderChild();
    clearElement(this.contentEl);
  }

  private disconnectObserver(): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
  }

  private removeFloatBtn(): void {
    if (this.floatBtn) {
      this.floatBtn.remove();
      this.floatBtn = null;
    }
    this.pendingQuote = '';
  }

  private unloadRenderChild(): void {
    if (this.renderComponent) {
      this.removeChild(this.renderComponent);
      this.renderComponent.unload();
      this.renderComponent = null;
    }
  }

  async render(force = false): Promise<void> {
    const t = this.plugin.t();
    const targetFile = this.plugin.getTargetMarkdownFile();
    if (!force && targetFile && this.isEditingActiveForFile(targetFile.path)) {
      return;
    }
    const gen = ++this.renderGeneration;
    const el = this.contentEl;
    const doc = el.ownerDocument;
    const prevScrollPane = el.querySelector<HTMLElement>('.si-obs-studio-scroll');
    const prevScrollTop = prevScrollPane ? prevScrollPane.scrollTop : 0;
    this.removeFloatBtn();
    this.disconnectObserver();
    this.unloadRenderChild();
    clearElement(el);
    el.classList.add('si-obs-leaf');

    const state = await this.plugin.loadActiveFileState();
    if (gen !== this.renderGeneration) return;
    this.lastRenderedFilePath = state ? state.file.path : null;
    if (this.draftComment && (!state || this.draftComment.file.path !== state.file.path)) {
      this.draftComment = null;
    }
    if (!state) {
      const wrap = makeEl(doc, 'div', 'si-obs-studio-scroll');
      wrap.appendChild(makeEl(doc, 'div', 'si-obs-empty-box', t.emptyPreviewNote));
      el.appendChild(wrap);
      return;
    }

    const childComp = new Component();
    this.addChild(childComp);
    this.renderComponent = childComp;

    // ==================== 2-Row Flagship Editorial Chrome ====================
    const chrome = makeEl(doc, 'header', 'si-obs-studio-chrome');

    // Row 1: Brand + TOC + Title + Find + Actions
    const row1 = makeEl(doc, 'div', 'si-obs-chrome-row');
    const r1Left = makeEl(doc, 'div', 'si-obs-chrome-left');
    r1Left.appendChild(createSideinkLogoSvg(doc, 20));

    const tocBtn = makeEl(doc, 'button', `si-obs-btn-icon${this.showToc ? ' is-active' : ''}`, t.btnToc);
    tocBtn.addEventListener('click', () => {
      this.showToc = !this.showToc;
      void this.render(true);
    });
    r1Left.appendChild(tocBtn);
    r1Left.appendChild(makeEl(doc, 'span', 'si-obs-title', state.file.basename));

    const r1Right = makeEl(doc, 'div', 'si-obs-chrome-right');
    const editBtn = makeEl(doc, 'button', 'si-obs-btn-subtle', `✎ ${t.btnBackToEdit}`);
    editBtn.addEventListener('click', () => this.plugin.focusEditorForFile(state.file));
    const findBtn = makeEl(doc, 'button', `si-obs-btn-icon${this.showFind ? ' is-active' : ''}`, t.btnFind);
    findBtn.addEventListener('click', () => {
      this.showFind = !this.showFind;
      void this.render(true);
    });
    const addComBtn = makeEl(doc, 'button', 'si-obs-btn-primary', t.btnComment);
    addComBtn.addEventListener('click', () => {
      const selText = doc.defaultView?.getSelection()?.toString().trim() || '';
      if (selText.length >= 2) {
        void this.plugin.openCommentModalForQuote(state.file, selText.slice(0, 400));
      } else {
        void this.plugin.openCommentModalForQuote(state.file, '');
      }
    });
    const expBtn = makeEl(doc, 'button', 'si-obs-btn-subtle', t.btnExportWord);
    expBtn.title = t.btnExportWordTip;
    expBtn.addEventListener('click', () => void this.plugin.exportActiveToDocx());
    const copyAiBtn = makeEl(doc, 'button', 'si-obs-btn-subtle', t.btnCopyAi);
    copyAiBtn.addEventListener('click', () => void this.plugin.copyOpenNotesForAi());
    r1Right.append(editBtn, findBtn, addComBtn, expBtn, copyAiBtn);
    row1.append(r1Left, r1Right);

    // Row 2: Serene Word Review Ribbon (● Tracking + Markup|Final|Original + ↑/↓ + Accept/Reject All)
    const row2 = makeEl(doc, 'div', 'si-obs-chrome-row');
    const r2Left = makeEl(doc, 'div', 'si-obs-chrome-left');

    const tracking = state.baselineContent !== null;
    const trackPill = makeEl(doc, 'button', `si-obs-track-pill${tracking ? ' is-on' : ''}`);
    trackPill.appendChild(makeEl(doc, 'span', `si-obs-dot${tracking ? ' is-tracking' : ''}`));
    trackPill.appendChild(doc.createTextNode(tracking ? t.trackingOn : t.btnLockBaseline));
    trackPill.title = tracking ? t.btnRelockBaseline : t.btnLockBaseline;
    trackPill.addEventListener('click', () => void this.plugin.lockActiveBaseline());
    r2Left.appendChild(trackPill);

    const seg3 = makeEl(doc, 'div', 'si-obs-seg3');
    const modes: Array<[ReviewViewMode, string]> = [
      ['all', t.viewModeAll],
      ['final', t.viewModeFinal],
      ['original', t.viewModeOriginal],
    ];
    for (const [mKey, mLabel] of modes) {
      const b = makeEl(doc, 'button', `si-obs-seg-btn${this.viewMode === mKey ? ' is-active' : ''}`, mLabel);
      b.addEventListener('click', () => {
        this.viewMode = mKey;
        void this.render(true);
      });
      seg3.appendChild(b);
    }
    r2Left.appendChild(seg3);

    const r2Right = makeEl(doc, 'div', 'si-obs-chrome-right');
    if (state.hunks.length > 0 && this.viewMode === 'all') {
      const stepper = makeEl(doc, 'div', 'si-obs-stepper');
      const prevBtn = makeEl(doc, 'button', 'si-obs-step-btn', '↑');
      prevBtn.title = t.prevChangeTip;
      const nextBtn = makeEl(doc, 'button', 'si-obs-step-btn', '↓');
      nextBtn.title = t.nextChangeTip;
      prevBtn.addEventListener('click', () => this.stepRevision(sheet, -1));
      nextBtn.addEventListener('click', () => this.stepRevision(sheet, 1));
      stepper.append(prevBtn, nextBtn);

      const accAll = makeEl(doc, 'button', 'si-obs-soft-green', `✓ ${t.btnAcceptAll} (${state.hunks.length})`);
      accAll.addEventListener('click', () => this.plugin.confirmAcceptAll(state.file, state.hunks.length));
      const rejAll = makeEl(doc, 'button', 'si-obs-soft-red', `✕ ${t.btnRejectAll}`);
      rejAll.addEventListener('click', () => this.plugin.confirmRejectAll(state.file, state.hunks.length));
      r2Right.append(stepper, accAll, rejAll);
    } else {
      r2Right.appendChild(
        makeEl(doc, 'span', 'si-obs-meta', tracking ? t.wordBarTrackedZero : t.wordBarUntracked),
      );
    }
    row2.append(r2Left, r2Right);
    chrome.append(row1, row2);
    el.appendChild(chrome);

    // Optional in-studio Find bar
    let findHits: HTMLElement[] = [];
    let findCounterEl: HTMLElement | null = null;
    if (this.showFind) {
      const fBar = makeEl(doc, 'div', 'si-obs-find-bar');
      const fInput = makeEl(doc, 'input');
      fInput.type = 'text';
      fInput.placeholder = t.findPlaceholder;
      fInput.value = this.findQuery;
      findCounterEl = makeEl(doc, 'span', 'si-obs-meta', '0/0');
      const fPrev = makeEl(doc, 'button', 'si-obs-chip', '↑');
      const fNext = makeEl(doc, 'button', 'si-obs-chip', '↓');
      const fClose = makeEl(doc, 'button', 'si-obs-chip', '×');

      const jumpFind = (delta: number) => {
        if (findHits.length === 0) return;
        findHits[this.findIndex]?.classList.remove('is-current');
        this.findIndex = (this.findIndex + delta + findHits.length) % findHits.length;
        const hit = findHits[this.findIndex];
        hit.classList.add('is-current');
        hit.scrollIntoView({ behavior: 'smooth', block: 'center' });
        if (findCounterEl) findCounterEl.textContent = `${this.findIndex + 1}/${findHits.length}`;
      };

      const runFind = () => {
        this.findQuery = fInput.value;
        findHits = highlightFindMatches(sheet, this.findQuery);
        this.findIndex = 0;
        if (findHits.length > 0) {
          findHits[0].classList.add('is-current');
          findHits[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        if (findCounterEl) {
          findCounterEl.textContent = findHits.length > 0 ? `1/${findHits.length}` : '0/0';
        }
      };

      fInput.addEventListener('input', runFind);
      fInput.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          jumpFind(e.shiftKey ? -1 : 1);
        } else if (e.key === 'Escape') {
          this.showFind = false;
          this.findQuery = '';
          void this.render(true);
        }
      });
      fPrev.addEventListener('click', () => jumpFind(-1));
      fNext.addEventListener('click', () => jumpFind(1));
      fClose.addEventListener('click', () => {
        this.showFind = false;
        this.findQuery = '';
        void this.render(true);
      });
      fBar.append(fInput, findCounterEl, fPrev, fNext, fClose);
      el.appendChild(fBar);
      window.setTimeout(() => fInput.focus(), 15);
    }

    // ==================== Studio Body (TOC Drawer + Unified Scroll Paper & Word-Aligned Margin Rail) ====================
    const mainWrap = makeEl(doc, 'div', 'si-obs-studio-main');

    if (this.showToc) {
      const tocDrawer = makeEl(doc, 'aside', 'si-obs-toc-drawer');
      const tocHead = makeEl(doc, 'div', 'si-obs-toc-head');
      tocHead.appendChild(makeEl(doc, 'span', 'si-obs-section-title', t.tocTitle));
      const closeToc = makeEl(doc, 'button', 'si-obs-chip', '×');
      closeToc.addEventListener('click', () => {
        this.showToc = false;
        void this.render(true);
      });
      tocHead.appendChild(closeToc);
      tocDrawer.appendChild(tocHead);

      const filterInp = makeEl(doc, 'input', 'si-obs-toc-filter');
      filterInp.type = 'text';
      filterInp.placeholder = t.tocFilterPlaceholder;
      tocDrawer.appendChild(filterInp);

      const tocList = makeEl(doc, 'div', 'si-obs-toc-list');
      const headings = extractOutlineHeadings(state.content);

      const renderTocItems = (q: string) => {
        clearElement(tocList);
        const low = q.trim().toLowerCase();
        const filtered = low ? headings.filter((h) => h.text.toLowerCase().includes(low)) : headings;
        if (filtered.length === 0) {
          tocList.appendChild(makeEl(doc, 'div', 'si-obs-empty', t.tocEmpty));
          return;
        }
        for (const h of filtered) {
          const item = makeEl(doc, 'div', `si-obs-toc-item lvl-${h.level}`, h.text);
          item.title = `${h.text} (L${h.line})`;
          item.addEventListener('click', () => {
            const target = this.findBlockElementForLine(sheet, h.line);
            if (target) {
              target.scrollIntoView({ behavior: 'smooth', block: 'start' });
            } else {
              this.plugin.jumpToLine(state.file, h.line);
            }
          });
          tocList.appendChild(item);
        }
      };

      filterInp.addEventListener('input', () => renderTocItems(filterInp.value));
      renderTocItems('');
      tocDrawer.appendChild(tocList);
      mainWrap.appendChild(tocDrawer);
    }

    const scrollPane = makeEl(doc, 'div', 'si-obs-studio-scroll');
    const canvas = makeEl(doc, 'div', 'si-obs-studio-canvas');
    const sheet = makeEl(doc, 'div', `si-obs-leaf-sheet${this.plugin.settings.serifPaper ? ' is-serif' : ''}`);

    const marginCol = makeEl(doc, 'aside', 'si-obs-margin-col');
    const openThreads = state.threads.filter((x) => x.status === 'open');
    const resolvedCount = state.threads.length - openThreads.length;
    const shownThreads =
      this.commentFilter === 'open' && openThreads.length > 0
        ? openThreads
        : this.commentFilter === 'open' && resolvedCount > 0
          ? []
          : state.threads;

    const marginHead = makeEl(doc, 'div', 'si-obs-section-head');
    marginHead.appendChild(makeEl(doc, 'div', 'si-obs-section-title', `${t.secMarginComments} (${openThreads.length}/${state.threads.length})`));
    if (resolvedCount > 0) {
      const fTools = makeEl(doc, 'div', 'si-obs-section-tools');
      const fOpen = makeEl(doc, 'button', `si-obs-chip${this.commentFilter === 'open' ? ' is-active' : ''}`, t.filterOpen);
      fOpen.addEventListener('click', () => {
        this.commentFilter = 'open';
        void this.render(true);
      });
      const fAll = makeEl(doc, 'button', `si-obs-chip${this.commentFilter === 'all' ? ' is-active' : ''}`, t.filterAll);
      fAll.addEventListener('click', () => {
        this.commentFilter = 'all';
        void this.render(true);
      });
      fTools.append(fOpen, fAll);
      marginHead.appendChild(fTools);
    }
    marginCol.appendChild(marginHead);

    const marginRail = makeEl(doc, 'div', 'si-obs-margin-rail');
    const marginCards: Array<{ el: HTMLElement; line: number }> = [];
    const activeDraft = this.draftComment && this.draftComment.file.path === state.file.path ? this.draftComment : null;

    if (activeDraft) {
      const composerEl = buildInlineDraftComposerCard(
        doc,
        activeDraft,
        t,
        'si-obs-margin-card',
        (payload) => {
          const submitted = activeDraft;
          this.draftComment = null;
          void this.plugin.createTextComment(submitted, payload);
        },
        () => {
          this.draftComment = null;
          void this.render(true);
        },
      );
      marginRail.appendChild(composerEl);
      marginCards.push({ el: composerEl, line: activeDraft.lineHint });
    }

    if (state.threads.length === 0 && !activeDraft) {
      marginRail.appendChild(makeEl(doc, 'div', 'si-obs-empty-box', t.wordMarginEmpty));
    } else if (shownThreads.length === 0 && !activeDraft) {
      marginRail.appendChild(makeEl(doc, 'div', 'si-obs-empty', t.emptyNoRevisions));
    } else {
      for (const thr of shownThreads) {
        const anchor = state.anchors.get(thr.id) || resolveThreadAnchor(state.content, thr, state.hunks);
        const card = this.renderMarginCard(doc, state.file, thr, anchor.line, anchor.deleted, t);
        marginRail.appendChild(card);
        marginCards.push({ el: card, line: anchor.line });
      }
    }

    marginCol.appendChild(marginRail);
    canvas.append(sheet, marginCol);
    scrollPane.appendChild(canvas);
    mainWrap.appendChild(scrollPane);
    el.appendChild(mainWrap);

    // Selection floating "+ Comment / + 批注" button on the paper sheet
    const hideFloat = () => {
      this.pendingQuote = '';
      if (this.floatBtn) this.floatBtn.classList.remove('is-visible');
    };

    sheet.addEventListener('mouseup', () => {
      if (!this.plugin.settings.selectionCommentButton) return;
      const win = doc.defaultView;
      const sel = win?.getSelection();
      const text = sel ? sel.toString().trim() : '';
      if (!sel || sel.rangeCount === 0 || text.length < 2) {
        hideFloat();
        return;
      }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        hideFloat();
        return;
      }
      this.pendingQuote = text.slice(0, 400);
      if (!this.floatBtn) {
        const btn = createEl('button', { cls: 'si-obs-float-btn', attr: { type: 'button' } });
        btn.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const quote = this.pendingQuote;
          hideFloat();
          if (quote) void this.plugin.openCommentModalForQuote(state.file, quote);
        });
        doc.body.appendChild(btn);
        this.floatBtn = btn;
      }
      this.floatBtn.textContent = t.btnComment;
      const vw = win ? win.innerWidth : 1200;
      const centerX = rect.left + rect.width / 2;
      this.floatBtn.style.left = `${Math.round(Math.max(12, Math.min(vw - 110, centerX - 42)))}px`;
      this.floatBtn.style.top = `${Math.round(rect.top > 52 ? rect.top - 36 : rect.bottom + 6)}px`;
      this.floatBtn.classList.add('is-visible');
    });
    scrollPane.addEventListener('scroll', hideFloat, { passive: true });

    // Render manuscript content in chosen view mode (Markup | Final | Original — pure proofread, inline ✓/✕ chips!)
    const baseText = state.baselineContent !== null ? state.baselineContent : state.content;
    await renderWordStudioDocument({
      app: this.app,
      baselineMd: baseText,
      currentMd: state.content,
      fullDocHunks: state.hunks,
      viewMode: this.viewMode,
      container: sheet,
      sourcePath: state.file.path,
      component: childComp,
      softWrap: this.plugin.settings.softWrapDiff,
      isStale: () => gen !== this.renderGeneration,
      annotateBtnLabel: t.figAnnotateBtn,
      annotateHint: t.figAnnotateHint,
      acceptTip: t.hunkInlineAcceptTip,
      rejectTip: t.hunkInlineRejectTip,
      onAcceptHunk: (hunk) => {
        void this.plugin.acceptHunk(state.file, hunk.id);
      },
      onRejectHunk: (hunk) => {
        void this.plugin.rejectHunk(state.file, hunk.id);
      },
      onAnnotateImage: (imgEl, lineHint) => {
        void this.plugin.openFigureModalFromImg(state.file, imgEl, lineHint);
      },
    });
    if (gen !== this.renderGeneration) return;

    if (prevScrollTop > 0) {
      scrollPane.scrollTop = prevScrollTop;
    }

    // Align Word-style margin cards vertically alongside their matching manuscript paragraphs!
    const layoutCards = () => this.layoutMarginCards(sheet, marginRail, marginCards);
    layoutCards();
    window.setTimeout(layoutCards, 180);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => layoutCards());
      this.resizeObserver.observe(sheet);
    }

    if (this.showFind && this.findQuery.trim()) {
      findHits = highlightFindMatches(sheet, this.findQuery);
      if (findCounterEl) findCounterEl.textContent = findHits.length > 0 ? `1/${findHits.length}` : '0/0';
    }
  }

  private findBlockElementForLine(sheet: HTMLElement, targetLine: number): HTMLElement | null {
    const blocks = Array.from(sheet.querySelectorAll<HTMLElement>('[data-si-line-start]'));
    if (blocks.length === 0) return null;
    let best: HTMLElement = blocks[0];
    let bestDist = Infinity;
    for (const blk of blocks) {
      const s = Number(blk.dataset.siLineStart) || 1;
      const e = Number(blk.dataset.siLineEnd) || s;
      if (targetLine >= s && targetLine <= e) return blk;
      const dist = targetLine < s ? s - targetLine : targetLine - e;
      if (dist < bestDist) {
        bestDist = dist;
        best = blk;
      }
    }
    return best;
  }

  private layoutMarginCards(
    sheet: HTMLElement,
    rail: HTMLElement,
    cards: Array<{ el: HTMLElement; line: number }>,
  ): void {
    if (cards.length === 0) return;
    const railRect = rail.getBoundingClientRect();
    const isStacked = (rail.ownerDocument.defaultView?.innerWidth ?? 1200) <= 640;
    if (railRect.width < 120 || isStacked) {
      rail.style.removeProperty('min-height');
      for (const item of cards) item.el.style.removeProperty('top');
      return;
    }

    const sorted = [...cards].sort((a, b) => a.line - b.line);
    let cursorTop = 0;
    const gap = 10;

    for (const item of sorted) {
      const blk = this.findBlockElementForLine(sheet, item.line);
      let desired = cursorTop;
      if (blk) {
        const blkRect = blk.getBoundingClientRect();
        desired = Math.max(0, Math.round(blkRect.top - railRect.top));
      }
      const placedTop = Math.max(cursorTop, desired);
      item.el.style.top = `${placedTop}px`;
      const h = item.el.offsetHeight || 110;
      cursorTop = placedTop + h + gap;
    }
    rail.style.minHeight = `${Math.max(cursorTop + 24, sheet.offsetHeight)}px`;
  }

  private stepRevision(sheet: HTMLElement, delta: number): void {
    const nodes = Array.from(sheet.querySelectorAll<HTMLElement>('[data-si-hunk-id]'));
    if (nodes.length === 0) return;
    // Deduplicate consecutive del+ins belonging to the same hunk
    const unique: HTMLElement[] = [];
    const seen = new Set<string>();
    for (const n of nodes) {
      const id = n.dataset.siHunkId || '';
      if (id && !seen.has(id)) {
        seen.add(id);
        unique.push(n);
      }
    }
    if (unique.length === 0) return;
    this.currentHunkNavIdx = (this.currentHunkNavIdx + delta + unique.length) % unique.length;
    const hit = unique[this.currentHunkNavIdx];
    hit.scrollIntoView({ behavior: 'smooth', block: 'center' });
    hit.classList.add('is-pulse');
    window.setTimeout(() => hit.classList.remove('is-pulse'), 1500);
  }

  private renderMarginCard(
    doc: Document,
    file: TFile,
    thr: ReviewThreadV2,
    line: number,
    deleted: boolean,
    t: ObsidianStrings,
  ): HTMLElement {
    const rc = resolveReviewerColor(thr.author, thr.authorRole);
    const card = makeEl(
      doc,
      'div',
      `si-obs-card si-obs-margin-card si-rc-${rc}${thr.authorRole === 'ai' ? ' is-ai' : ''}${thr.status === 'resolved' ? ' is-resolved' : ''}`,
    );

    const head = makeEl(doc, 'div', 'si-obs-card-head');
    const who = makeEl(doc, 'div', 'si-obs-card-who');
    who.appendChild(makeEl(doc, 'span', 'si-obs-author-dot'));
    who.appendChild(makeEl(doc, 'span', 'si-obs-author', `${thr.authorRole === 'ai' ? '✦ ' : ''}${thr.author}`));
    who.appendChild(makeEl(doc, 'span', 'si-obs-badge', formatCategoryLabel(thr.category, t)));
    if (deleted) who.appendChild(makeEl(doc, 'span', 'si-obs-badge', t.badgeDeleted));
    const lineBtn = makeEl(doc, 'span', 'si-obs-line-link', `L${line} ↗`);
    lineBtn.title = t.jumpLineTip(line);
    lineBtn.addEventListener('click', () => this.plugin.jumpToLine(file, line));
    head.append(who, lineBtn);
    card.appendChild(head);

    if (thr.quote.trim()) {
      const q = makeEl(doc, 'div', 'si-obs-quote', thr.quote.slice(0, 120));
      q.addEventListener('click', () => this.plugin.jumpToLine(file, line));
      card.appendChild(q);
    }

    if (thr.anchor.kind === 'figure') {
      const figResUrl = this.plugin.resolveFigureResourceUrl(thr);
      if (figResUrl) {
        const img = makeEl(doc, 'img', 'si-obs-fig-thumb');
        img.src = figResUrl;
        img.alt = thr.anchor.src;
        img.addEventListener('click', () => void this.app.workspace.openLinkText(thr.anchor.kind === 'figure' ? thr.anchor.src : '', file.path, true));
        card.appendChild(img);
      }
    }

    card.appendChild(makeEl(doc, 'div', 'si-obs-body', thr.body));

    if (thr.replies.length > 0) {
      const repWrap = makeEl(doc, 'div', 'si-obs-replies');
      for (const r of thr.replies) {
        const repEl = makeEl(doc, 'div', 'si-obs-reply');
        repEl.appendChild(makeEl(doc, 'span', 'si-obs-reply-author', `${r.authorRole === 'ai' ? '✦ ' : ''}${r.author}:`));
        repEl.appendChild(doc.createTextNode(r.body));
        repWrap.appendChild(repEl);
      }
      card.appendChild(repWrap);
    }

    if (this.replyingThreadId === thr.id) {
      const box = makeEl(doc, 'div', 'si-obs-reply-box');
      const ta = makeEl(doc, 'textarea', 'si-obs-reply-input');
      ta.placeholder = t.modalReplyPlaceholder;
      const sendReply = () => {
        if (!ta.value.trim()) return;
        this.replyingThreadId = null;
        void this.plugin.replyToThread(file, thr.id, ta.value.trim());
      };
      ta.addEventListener('keydown', (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          sendReply();
        }
      });
      const row = makeEl(doc, 'div', 'si-obs-actions');
      const sendBtn = makeEl(doc, 'button', 'si-obs-btn-primary', t.btnSend);
      sendBtn.addEventListener('click', sendReply);
      const cancelBtn = makeEl(doc, 'button', 'si-obs-chip', t.btnCancel);
      cancelBtn.addEventListener('click', () => {
        this.replyingThreadId = null;
        void this.render(true);
      });
      row.append(sendBtn, cancelBtn);
      box.append(ta, row);
      card.appendChild(box);
      window.setTimeout(() => ta.focus(), 10);
    }

    const foot = makeEl(doc, 'div', 'si-obs-card-foot');
    const btnReply = makeEl(doc, 'button', 'si-obs-chip', t.btnReply);
    btnReply.onclick = () => {
      this.replyingThreadId = this.replyingThreadId === thr.id ? null : thr.id;
      void this.render(true);
    };
    const btnRes = makeEl(doc, 'button', 'si-obs-chip is-accept', thr.status === 'resolved' ? t.btnReopen : t.btnResolve);
    btnRes.onclick = () => void this.plugin.toggleThreadResolved(file, thr.id);
    const btnDel = makeEl(doc, 'button', 'si-obs-chip is-danger', t.btnDelete);
    btnDel.onclick = () => void this.plugin.deleteThread(file, thr.id);
    foot.append(btnReply, btnRes, btnDel);
    card.appendChild(foot);
    return card;
  }
}

class SideinkSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: SideinkObsidianPlugin) {
    super(app, plugin);
  }

  display(): void {
    const t = this.plugin.t();
    const { containerEl } = this;
    clearElement(containerEl);

    new Setting(containerEl)
      .setName(t.setLangName)
      .setDesc(t.setLangDesc)
      .addDropdown((dd) => {
        dd.addOption('auto', t.setLangAuto);
        dd.addOption('zh', t.setLangZh);
        dd.addOption('en', t.setLangEn);
        dd.setValue(this.plugin.settings.language);
        dd.onChange((v) => {
          this.plugin.settings.language = v === 'zh' || v === 'en' ? v : 'auto';
          void this.plugin.saveSettings();
          this.display();
          void this.plugin.refreshViews();
        });
      });

    new Setting(containerEl)
      .setName(t.setMarkupThemeName)
      .setDesc(t.setMarkupThemeDesc)
      .addDropdown((dd) => {
        dd.addOption('red-blue', t.setMarkupRedBlue);
        dd.addOption('classic-red', t.setMarkupClassicRed);
        dd.setValue(this.plugin.settings.markupTheme);
        dd.onChange((v) => {
          this.plugin.settings.markupTheme = v === 'classic-red' ? 'classic-red' : 'red-blue';
          this.plugin.syncBodyClasses();
          void this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t.setSerifName)
      .setDesc(t.setSerifDesc)
      .addToggle((tg) => {
        tg.setValue(this.plugin.settings.serifPaper);
        tg.onChange((v) => {
          this.plugin.settings.serifPaper = v;
          void this.plugin.saveSettings();
          void this.plugin.refreshViews();
        });
      });

    new Setting(containerEl)
      .setName(t.setAuthorName)
      .setDesc(t.setAuthorDesc)
      .addText((tIn) => {
        tIn.setPlaceholder('Author');
        tIn.setValue(this.plugin.settings.authorName);
        tIn.onChange((v) => {
          this.plugin.settings.authorName = v.trim() || 'Author';
          void this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t.setInlineHlName)
      .setDesc(t.setInlineHlDesc)
      .addToggle((tg) => {
        tg.setValue(this.plugin.settings.inlineHighlights);
        tg.onChange((v) => {
          this.plugin.settings.inlineHighlights = v;
          void this.plugin.saveSettings();
          this.plugin.refreshEditorHighlights();
        });
      });

    new Setting(containerEl)
      .setName(t.setInlineDelName)
      .setDesc(t.setInlineDelDesc)
      .addToggle((tg) => {
        tg.setValue(this.plugin.settings.inlineDeletions);
        tg.onChange((v) => {
          this.plugin.settings.inlineDeletions = v;
          void this.plugin.saveSettings();
          this.plugin.refreshEditorHighlights();
        });
      });

    new Setting(containerEl)
      .setName(t.setEditorRibbonName)
      .setDesc(t.setEditorRibbonDesc)
      .addToggle((tg) => {
        tg.setValue(this.plugin.settings.showEditorRibbon);
        tg.onChange((v) => {
          this.plugin.settings.showEditorRibbon = v;
          void this.plugin.saveSettings();
          if (!v) this.plugin.clearAllEditorRibbons();
          void this.plugin.refreshViews();
        });
      });

    new Setting(containerEl)
      .setName(t.setSelBtnName)
      .setDesc(t.setSelBtnDesc)
      .addToggle((tg) => {
        tg.setValue(this.plugin.settings.selectionCommentButton);
        tg.onChange((v) => {
          this.plugin.settings.selectionCommentButton = v;
          void this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t.setSoftWrapName)
      .setDesc(t.setSoftWrapDesc)
      .addToggle((tg) => {
        tg.setValue(this.plugin.settings.softWrapDiff);
        tg.onChange((v) => {
          this.plugin.settings.softWrapDiff = v;
          void this.plugin.saveSettings();
          void this.plugin.refreshViews();
        });
      });

    new Setting(containerEl).setName(t.setStorageHeading).setHeading();

    new Setting(containerEl)
      .setName(t.setSidecarName)
      .setDesc(t.setSidecarDesc)
      .addDropdown((dd) => {
        dd.addOption('_sideink', t.setSidecarObs);
        dd.addOption('.sideink', t.setSidecarDot);
        dd.setValue(this.plugin.settings.sidecarDir);
        dd.onChange((v) => {
          this.plugin.settings.sidecarDir = v === '.sideink' ? '.sideink' : '_sideink';
          void this.plugin.saveSettings();
          void this.plugin.refreshViews();
        });
      });

    new Setting(containerEl)
      .setName(t.setHideFolderName)
      .setDesc(t.setHideFolderDesc)
      .addToggle((tg) => {
        tg.setValue(this.plugin.settings.hideSidecarFolder);
        tg.onChange((v) => {
          this.plugin.settings.hideSidecarFolder = v;
          this.plugin.syncBodyClasses();
          void this.plugin.saveSettings();
        });
      });
  }
}

export default class SideinkObsidianPlugin extends Plugin {
  settings: SideinkObsidianSettings = { ...DEFAULT_SETTINGS };
  private cachedHighlightByPath = new Map<string, Cm6HighlightData>();
  private cachedBaselineByPath = new Map<string, string | null>();
  private lastCheckpointAt = new Map<string, number>();
  private lastMarkdownFile: TFile | null = null;
  private statusBarEl: HTMLElement | null = null;
  private cachedStore: SideinkProtocolStore | null = null;
  private cm6Bridge: SideinkCm6Bridge | null = null;
  private debouncedModifyRefresh: (() => void) | null = null;

  t(): ObsidianStrings {
    return getObsidianStrings(this.settings.language);
  }

  isZh(): boolean {
    return resolveObsidianLang(this.settings.language) === 'zh';
  }

  async toggleLanguage(): Promise<void> {
    const cur = resolveObsidianLang(this.settings.language);
    this.settings.language = cur === 'zh' ? 'en' : 'zh';
    await this.saveSettings();
    await this.refreshViews();
  }

  private getFileForCm6View(view: EditorView): TFile | null {
    try {
      if (editorInfoField && typeof view.state?.field === 'function') {
        const info = view.state.field(editorInfoField, false);
        if (info?.file) return info.file;
      }
    } catch {
      // fallback
    }
    return this.getTargetMarkdownFile();
  }

  getTargetMarkdownFile(): TFile | null {
    const active = this.app.workspace.getActiveFile();
    if (active && ['md', 'markdown', 'mdx'].includes(active.extension.toLowerCase())) {
      this.lastMarkdownFile = active;
      return active;
    }
    if (this.lastMarkdownFile) {
      const stillExists =
        typeof this.app.vault.getAbstractFileByPath === 'function'
          ? this.app.vault.getAbstractFileByPath(this.lastMarkdownFile.path)
          : this.lastMarkdownFile;
      if (stillExists instanceof TFile) {
        return stillExists;
      }
      this.lastMarkdownFile = null;
    }
    return null;
  }

  findMarkdownView(file?: TFile | null): MarkdownView | null {
    const activeMd = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeMd && (!file || activeMd.file?.path === file.path)) {
      return activeMd;
    }
    const leaves = this.app.workspace.getLeavesOfType('markdown');
    for (const leaf of leaves) {
      const view = leaf.view as unknown as MarkdownView | undefined;
      if (view && view.file && (!file || view.file.path === file.path)) {
        return view;
      }
    }
    return null;
  }

  getEditorViewportTop(
    filePath: string,
    target: { offset?: number; line: number },
  ): { top: number; editorTop: number; editorBottom: number } | null {
    return this.cm6Bridge?.getViewportTopForFile(filePath, target) ?? null;
  }

  private handleEditorScrollSync(filePath: string): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_STREAM)) {
      if (leaf.view instanceof SideinkStreamView) {
        leaf.view.repositionSyncedCards(filePath);
      }
    }
  }

  focusEditorForFile(file: TFile): void {
    const leaves = this.app.workspace.getLeavesOfType('markdown');
    for (const leaf of leaves) {
      const view = leaf.view as unknown as MarkdownView | undefined;
      if (view && view.file?.path === file.path) {
        void this.app.workspace.revealLeaf(leaf);
        return;
      }
    }
    void this.app.workspace.openLinkText(file.path, '', false);
  }

  initPromise: Promise<void> = Promise.resolve();

  onload(): void {
    this.initPromise = this.initPlugin();
  }

  async initPlugin(): Promise<void> {
    const saved = (await this.loadData()) as Partial<SideinkObsidianSettings> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(saved || {}) };
    this.syncBodyClasses();

    this.registerView(VIEW_TYPE_STREAM, (leaf) => new SideinkStreamView(leaf, this));
    this.registerView(VIEW_TYPE_READ_LEAF, (leaf) => new SideinkReadLeafView(leaf, this));
    this.addSettingTab(new SideinkSettingTab(this.app, this));

    try {
      const cm6 = createSideinkCm6Extension({
        getHighlightsEnabled: () => this.settings.inlineHighlights,
        getInlineDeletionsEnabled: () => this.settings.inlineDeletions,
        getSelectionButtonEnabled: () => this.settings.selectionCommentButton,
        getCommentButtonLabel: () => this.t().btnComment,
        getCommentButtonTip: () => this.t().btnCommentTip,
        getAcceptTip: () => this.t().hunkInlineAcceptTip,
        getRejectTip: () => this.t().hunkInlineRejectTip,
        formatDeletionTitle: (oldText) => this.t().delPillTitle(oldText),
        getFilePathForView: (view) => this.getFileForCm6View(view)?.path ?? null,
        getHighlightsForView: (view) => {
          const f = this.getFileForCm6View(view);
          return f ? this.cachedHighlightByPath.get(f.path) || null : null;
        },
        onEditorDocChanged: (view) => {
          this.handleLiveEditorDocChanged(view);
        },
        onEditorScrollOrLayout: (filePath) => {
          this.handleEditorScrollSync(filePath);
        },
        onRequestComment: ({ view, from, quote }) => {
          const f = this.getFileForCm6View(view);
          if (!f) return;
          void this.openCommentModalForQuote(f, quote, from);
        },
        onClickComment: (threadId) => {
          void this.focusCardInStream(threadId);
        },
        onAcceptHunk: (view, hunkId) => {
          const f = this.getFileForCm6View(view);
          if (!f) return;
          void this.acceptHunk(f, hunkId);
        },
        onRejectHunk: (view, hunkId) => {
          const f = this.getFileForCm6View(view);
          if (!f) return;
          void this.rejectHunk(f, hunkId);
        },
        onCtrlClickImage: (view, imgEl) => {
          const f = this.getFileForCm6View(view);
          if (!f) return;
          void this.openFigureModalFromImg(f, imgEl, 1);
        },
      });
      this.cm6Bridge = cm6;
      this.registerEditorExtension(cm6.extension);
    } catch {
      // Safe fallback in headless unit tests where CM6 runtime is absent
    }

    this.addRibbonIcon('message-square', 'Open review stream', () => {
      void this.activateStreamView();
    });

    if (typeof this.addStatusBarItem === 'function') {
      const sb = this.addStatusBarItem();
      sb.className = 'status-bar-item si-obs-status';
      sb.textContent = this.t().statusDefault;
      sb.title = this.t().statusOpenStreamTip;
      sb.addEventListener('click', () => {
        const f = this.getTargetMarkdownFile();
        if (f && this.cachedBaselineByPath.get(f.path) === null) {
          void this.lockActiveBaseline().then(() => this.activateStreamView());
        } else {
          void this.activateStreamView();
        }
      });
      this.statusBarEl = sb;
    }

    this.addCommand({
      id: 'open-review-stream',
      name: 'Open review stream',
      callback: () => void this.activateStreamView(),
    });

    this.addCommand({
      id: 'open-word-review-view',
      name: 'Open Word review view',
      callback: () => void this.openReadLeaf(),
    });

    this.addCommand({
      id: 'add-comment-selection',
      name: 'Add comment on selection',
      editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => {
        if (!ctx.file) return;
        this.openCommentModalForSelection(editor, ctx.file);
      },
    });

    this.addCommand({
      id: 'add-comment-note',
      name: 'Add comment on active note',
      callback: () => void this.openCommentModalSmart(),
    });

    this.addCommand({
      id: 'annotate-figure',
      name: 'Annotate figure region',
      callback: () => void this.openFigureModalForActive(),
    });

    this.addCommand({
      id: 'lock-baseline',
      name: 'Lock baseline for current note',
      callback: () => void this.lockActiveBaseline(),
    });

    this.addCommand({
      id: 'copy-open-notes-for-ai',
      name: 'Copy open comments for AI',
      callback: () => void this.copyOpenNotesForAi(),
    });

    this.addCommand({
      id: 'export-word-docx',
      name: 'Export reviewed Word (.docx)',
      callback: () => void this.exportActiveToDocx(),
    });

    this.addCommand({
      id: 'toggle-language',
      name: 'Switch language (Chinese / English)',
      callback: () => void this.toggleLanguage(),
    });

    this.addCommand({
      id: 'relink-moved-review-data',
      name: 'Relink moved review data to active note',
      callback: () => void this.openRelinkModalForActive(),
    });

    this.addCommand({
      id: 'migrate-legacy-sidecar',
      name: 'Migrate legacy review data',
      callback: () => void this.migrateActiveLegacy(),
    });

    this.registerEvent(
      this.app.workspace.on('editor-menu', (menuArg: unknown, editorArg: unknown, viewArg: unknown) => {
        const menu = menuArg as Menu;
        const editor = editorArg as Editor;
        const view = viewArg as MarkdownView;
        if (!view?.file) return;
        menu.addItem((item) => {
          item
            .setTitle(this.t().menuAddComment)
            .setIcon('message-square')
            .onClick(() => this.openCommentModalForSelection(editor, view.file!));
        });
      }),
    );

    const refreshDebounced =
      typeof debounce === 'function'
        ? debounce(() => {
            void this.refreshViews();
            void this.maybeRecordPassiveCheckpoint();
          }, 800, true)
        : () => {
            void this.refreshViews();
            void this.maybeRecordPassiveCheckpoint();
          };
    this.debouncedModifyRefresh = refreshDebounced;

    const bindWorkspaceListeners = () => {
      const store = this.tryGetStore();
      store?.recoverPendingRekey();

      this.registerEvent(this.app.workspace.on('active-leaf-change', () => void this.refreshViews(false)));
      void this.refreshViews(true);

      this.registerEvent(
        this.app.vault.on('rename', (fileArg: unknown, oldPathArg: unknown) => {
          const oldPath = typeof oldPathArg === 'string' ? oldPathArg : '';
          const s = this.tryGetStore();
          if (!s || !oldPath || !s.hasSidecarData()) return;
          if (s.isInsideSidecarPath(oldPath)) return;

          const base = this.getVaultBasePath();
          if (!base) return;
          const oldAbs = path.resolve(base, oldPath);

          if (fileArg instanceof TFolder) {
            const newAbs = path.resolve(base, fileArg.path);
            const res = s.rekeyDirectory(oldAbs, newAbs);
            if (res.status === 'applied') {
              void this.refreshViews();
            } else if (res.conflicts.length > 0) {
              new Notice(this.t().noticeMoveConflictDir(res.conflicts.length));
            }
          } else if (fileArg instanceof TFile) {
            if (!['md', 'markdown', 'mdx'].includes(fileArg.extension.toLowerCase())) return;
            const newAbs = path.resolve(base, fileArg.path);
            const res = s.rekeyDocument(oldAbs, newAbs);
            if (res.status === 'applied') {
              void this.refreshViews();
            } else if (res.conflicts.length > 0) {
              new Notice(this.t().noticeMoveConflictFile);
            }
          }
        }),
      );

      this.registerEvent(
        this.app.vault.on('modify', (fileArg: unknown) => {
          if (!(fileArg instanceof TFile)) return;
          if (!['md', 'markdown', 'mdx'].includes(fileArg.extension.toLowerCase())) return;
          const s = this.tryGetStore();
          if (s && s.isInsideSidecarPath(fileArg.path)) return;
          const active = this.getTargetMarkdownFile();
          if (active && fileArg.path === active.path) {
            this.debouncedModifyRefresh?.();
          }
        }),
      );
    };

    if (typeof this.app.workspace.onLayoutReady === 'function') {
      this.app.workspace.onLayoutReady(bindWorkspaceListeners);
    } else {
      bindWorkspaceListeners();
    }
  }

  onunload(): void {
    this.clearAllEditorRibbons();
    if (typeof document !== 'undefined' && document.body?.classList) {
      document.body.classList.remove('si-obs-hide-store', 'si-obs-classic-red');
    }
    this.cachedHighlightByPath.clear();
    this.cachedBaselineByPath.clear();
  }

  clearAllEditorRibbons(): void {
    if (typeof document !== 'undefined') {
      document.querySelectorAll('.si-obs-editor-ribbon').forEach((n) => n.remove());
    }
  }

  private editorHunkCursor = new Map<string, number>();

  /**
   * Renders a slim 1-line Sideink Review Ribbon cleanly at the top of tracked Obsidian Markdown editors
   * (NEVER shown on untouched notes with no baseline & no comments — zero intrusion!).
   */
  private syncEditorRibbon(state: ActiveFileReviewState | null): void {
    if (!this.settings.showEditorRibbon) {
      this.clearAllEditorRibbons();
      return;
    }
    if (!state) return;
    const mdView = this.findMarkdownView(state.file);
    const host = mdView?.contentEl;
    if (!host || !host.ownerDocument) return;

    const existing = host.querySelector<HTMLElement>(':scope > .si-obs-editor-ribbon');
    const isTracked = state.baselineContent !== null || state.threads.length > 0;
    if (!isTracked) {
      existing?.remove();
      return;
    }

    const doc = host.ownerDocument;
    const t = this.t();
    const bar = existing || makeEl(doc, 'div', 'si-obs-editor-ribbon');
    clearElement(bar);

    const left = makeEl(doc, 'div', 'si-obs-chrome-left');
    left.appendChild(createSideinkLogoSvg(doc, 16));
    const tracking = state.baselineContent !== null;
    const dot = makeEl(doc, 'span', `si-obs-dot${tracking ? ' is-tracking' : ''}`);
    left.appendChild(dot);
    left.appendChild(
      makeEl(
        doc,
        'span',
        'si-obs-meta',
        tracking
          ? state.hunks.length > 0
            ? `${t.trackingOn} · ${state.hunks.length}`
            : t.trackingOn
          : t.trackingOff,
      ),
    );

    const seg = makeEl(doc, 'div', 'si-obs-seg3');
    const bMarkup = makeEl(doc, 'button', `si-obs-seg-btn${this.settings.inlineHighlights ? ' is-active' : ''}`, t.viewModeAll);
    bMarkup.addEventListener('click', () => {
      this.settings.inlineHighlights = true;
      void this.saveSettings();
      this.refreshEditorHighlights();
      this.syncEditorRibbon(state);
    });
    const bClean = makeEl(doc, 'button', `si-obs-seg-btn${!this.settings.inlineHighlights ? ' is-active' : ''}`, t.ribbonCleanMode);
    bClean.addEventListener('click', () => {
      this.settings.inlineHighlights = false;
      void this.saveSettings();
      this.refreshEditorHighlights();
      this.syncEditorRibbon(state);
    });
    seg.append(bMarkup, bClean);
    left.appendChild(seg);

    if (state.hunks.length > 0) {
      const stepper = makeEl(doc, 'div', 'si-obs-stepper');
      const jumpDelta = (delta: number) => {
        const cur = this.editorHunkCursor.get(state.file.path) ?? -1;
        const next = (cur + delta + state.hunks.length) % state.hunks.length;
        this.editorHunkCursor.set(state.file.path, next);
        this.jumpToLine(state.file, state.hunks[next].newLine);
      };
      const prevBtn = makeEl(doc, 'button', 'si-obs-step-btn', '↑');
      prevBtn.title = t.prevChangeTip;
      prevBtn.addEventListener('click', () => jumpDelta(-1));
      const nextBtn = makeEl(doc, 'button', 'si-obs-step-btn', '↓');
      nextBtn.title = t.nextChangeTip;
      nextBtn.addEventListener('click', () => jumpDelta(1));
      stepper.append(prevBtn, nextBtn);

      const accAll = makeEl(doc, 'button', 'si-obs-soft-green', `✓ ${t.btnAcceptAll}`);
      accAll.addEventListener('click', () => this.confirmAcceptAll(state.file, state.hunks.length));
      const rejAll = makeEl(doc, 'button', 'si-obs-soft-red', `✕ ${t.btnRejectAll}`);
      rejAll.addEventListener('click', () => this.confirmRejectAll(state.file, state.hunks.length));
      left.append(stepper, accAll, rejAll);
    }

    const right = makeEl(doc, 'div', 'si-obs-chrome-right');
    const comBtn = makeEl(doc, 'button', 'si-obs-btn-primary', t.btnComment);
    comBtn.addEventListener('click', () => void this.openCommentModalSmart());
    const expBtn = makeEl(doc, 'button', 'si-obs-btn-subtle', t.btnExportWord);
    expBtn.addEventListener('click', () => void this.exportActiveToDocx());
    const studioBtn = makeEl(doc, 'button', 'si-obs-chip', t.ribbonStudioBtn);
    studioBtn.addEventListener('click', () => void this.openReadLeaf());
    right.append(comBtn, expBtn, studioBtn);

    bar.append(left, right);
    if (!existing) {
      host.insertBefore(bar, host.firstChild);
    }
  }

  syncBodyClasses(): void {
    if (typeof document !== 'undefined' && document.body?.classList) {
      document.body.classList.toggle('si-obs-hide-store', Boolean(this.settings.hideSidecarFolder));
      document.body.classList.toggle('si-obs-classic-red', this.settings.markupTheme === 'classic-red');
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  getVaultBasePath(): string | null {
    const adapter = this.app.vault.adapter;
    if (Platform && Platform.isDesktopApp === false) return null;
    if (typeof FileSystemAdapter !== 'undefined' && adapter instanceof FileSystemAdapter) {
      return adapter.getBasePath();
    }
    if (adapter && typeof (adapter as FileSystemAdapter).getBasePath === 'function') {
      return (adapter as FileSystemAdapter).getBasePath();
    }
    return null;
  }

  tryGetStore(absPath?: string): SideinkProtocolStore | null {
    const base = this.getVaultBasePath();
    if (!base) return null;
    return this.getStoreForFile(absPath).store;
  }

  getStoreForFile(absPath?: string): { store: SideinkProtocolStore; conflictBothDirs: boolean } {
    const base = this.getVaultBasePath();
    if (!base) {
      throw new Error('Sideink requires a local desktop filesystem vault.');
    }
    const { store, resolved } = SideinkProtocolStore.forFile(base, absPath, this.settings.sidecarDir);
    if (
      this.cachedStore &&
      this.cachedStore.workspaceRoot === store.workspaceRoot &&
      this.cachedStore.sidecarDirName === store.sidecarDirName
    ) {
      return { store: this.cachedStore, conflictBothDirs: resolved.conflictBothDirs };
    }
    this.cachedStore = store;
    return { store, conflictBothDirs: resolved.conflictBothDirs };
  }

  invalidateStoreCache(): void {
    this.cachedStore?.invalidateMemoryCache();
  }

  getWorkspaceSummaries(): WorkspaceDocSummary[] {
    const store = this.tryGetStore();
    if (!store || !store.hasSidecarData()) return [];
    return store.listWorkspaceSummaries();
  }

  getAbsPath(file: TFile): string {
    const base = this.getVaultBasePath();
    if (!base) throw new Error('Sideink requires a local desktop filesystem vault.');
    return path.resolve(base, file.path);
  }

  private maybeNotifyFirstSidecarCreated(store: SideinkProtocolStore): void {
    if (this.settings.shownExcludeTip || store.sidecarDirName !== '_sideink') return;
    this.settings.shownExcludeTip = true;
    void this.saveSettings();
    new Notice(this.t().noticeFirstSidecar, 9000);
  }

  resolveFigureResourceUrl(thr: ReviewThreadV2): string | null {
    if (thr.anchor.kind !== 'figure') return null;
    const adapter = this.app.vault.adapter;
    if (!adapter || typeof adapter.getResourcePath !== 'function') return null;
    if (thr.anchor.annotatedSnapshotRelPath) {
      return adapter.getResourcePath(thr.anchor.annotatedSnapshotRelPath);
    }
    return adapter.getResourcePath(thr.anchor.src);
  }

  private async readLiveFileContent(file: TFile): Promise<string> {
    const mdView = this.findMarkdownView(file);
    if (mdView && mdView.file?.path === file.path && mdView.editor && typeof mdView.editor.getValue === 'function') {
      return mdView.editor.getValue();
    }
    return this.app.vault.read(file);
  }

  private updateStatusBar(state: { hasBaseline: boolean; hunks: number; openComments: number } | null): void {
    if (!this.statusBarEl) return;
    const t = this.t();
    if (!state) {
      this.statusBarEl.textContent = t.statusDefault;
      this.statusBarEl.title = t.statusOpenNoteTip;
      return;
    }
    if (!state.hasBaseline) {
      this.statusBarEl.textContent =
        state.openComments > 0 ? t.statusLockWithComments(state.openComments) : t.statusLockBaseline;
      this.statusBarEl.title = t.statusLockTip;
      return;
    }
    this.statusBarEl.textContent = t.statusCounts(state.hunks, state.openComments);
    this.statusBarEl.title = t.statusOpenStreamTip;
  }

  private handleLiveEditorDocChanged(view: EditorView): void {
    const file = this.getFileForCm6View(view);
    if (!file) return;
    const baseline = this.cachedBaselineByPath.get(file.path);
    const liveContent = view.state.doc.toString();
    const prev = this.cachedHighlightByPath.get(file.path);
    const threads = prev?.threads || [];
    const hunks =
      baseline !== undefined && baseline !== null
        ? computeRevisionsV3(baseline, liveContent, {
            format: 'markdown',
            softWrap: this.settings.softWrapDiff,
          })
        : [];
    const anchors = new Map<string, ResolvedAnchorResult>();
    for (const thr of threads) {
      anchors.set(thr.id, resolveThreadAnchor(liveContent, thr, hunks));
    }
    this.cachedHighlightByPath.set(file.path, { hunks, threads, anchors });
    this.cm6Bridge?.triggerAllViewsRefresh();
    this.updateStatusBar({
      hasBaseline: baseline !== undefined && baseline !== null,
      hunks: hunks.length,
      openComments: threads.filter((x) => x.status === 'open').length,
    });
    const base = this.getVaultBasePath();
    if (base) {
      const absPath = path.resolve(base, file.path);
      const { store, conflictBothDirs } = this.getStoreForFile(absPath);
      this.syncEditorRibbon({
        file,
        absPath,
        content: liveContent,
        baselineContent: baseline ?? null,
        hunks,
        threads,
        anchors,
        proposals: [],
        conflictCopyCount: 0,
        conflictBothDirs,
        activeSidecarDir: store.sidecarDirName,
        orphanHint: null,
      });
    }
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_STREAM)) {
      if (leaf.view instanceof SideinkStreamView) void leaf.view.render();
    }
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_READ_LEAF)) {
      if (leaf.view instanceof SideinkReadLeafView) void leaf.view.render();
    }
  }

  async loadActiveFileState(): Promise<ActiveFileReviewState | null> {
    const file = this.getTargetMarkdownFile();
    if (!file || !['md', 'markdown', 'mdx'].includes(file.extension.toLowerCase())) {
      this.updateStatusBar(null);
      return null;
    }
    const base = this.getVaultBasePath();
    if (!base) return null;
    const absPath = path.resolve(base, file.path);
    const content = await this.readLiveFileContent(file);
    const { store, conflictBothDirs } = this.getStoreForFile(absPath);

    const bl = store.readBaseline(absPath);
    const baselineContent = bl ? bl.baselineContent : null;
    this.cachedBaselineByPath.set(file.path, baselineContent);
    const hunks =
      baselineContent !== null
        ? computeRevisionsV3(baselineContent, content, {
            format: 'markdown',
            softWrap: this.settings.softWrapDiff,
          })
        : [];
    const threads = store.hasSidecarData() ? store.listThreads(absPath) : [];
    const proposals = store.hasSidecarData() ? store.listProposals(absPath, 'pending') : [];
    const anchors = new Map<string, ResolvedAnchorResult>();
    for (const thr of threads) {
      anchors.set(thr.id, resolveThreadAnchor(content, thr, hunks));
    }

    this.cachedHighlightByPath.set(file.path, { hunks, threads, anchors });
    this.cm6Bridge?.triggerAllViewsRefresh();
    this.updateStatusBar({
      hasBaseline: baselineContent !== null,
      hunks: hunks.length,
      openComments: threads.filter((x) => x.status === 'open').length,
    });

    let orphanHint: OrphanDocInfo | null = null;
    if (!bl && threads.length === 0 && store.hasSidecarData()) {
      const hits = store.findOrphanMatchesForFile(absPath, content);
      if (hits.length === 1 && (hits[0].matchReason === 'content-hash' || hits[0].matchReason === 'case-only-path')) {
        orphanHint = hits[0];
      }
    }

    const stateObj: ActiveFileReviewState = {
      file,
      absPath,
      content,
      baselineContent,
      hunks,
      threads,
      anchors,
      proposals,
      conflictCopyCount: store.hasSidecarData() ? store.countSyncConflictFiles() : 0,
      conflictBothDirs,
      activeSidecarDir: store.sidecarDirName,
      orphanHint,
    };
    this.syncEditorRibbon(stateObj);
    return stateObj;
  }

  refreshEditorHighlights(): void {
    this.cm6Bridge?.triggerAllViewsRefresh();
  }

  async activateStreamView(): Promise<void> {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_STREAM);
    if (leaves.length > 0) {
      await this.app.workspace.revealLeaf(leaves[0]);
      await this.refreshViews(true);
      return;
    }
    const rightLeaf = this.app.workspace.getRightLeaf(false);
    if (rightLeaf) {
      await rightLeaf.setViewState({ type: VIEW_TYPE_STREAM, active: true });
      await this.app.workspace.revealLeaf(rightLeaf);
    }
  }

  async focusCardInStream(cardId: string, forceList = false): Promise<void> {
    let leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_STREAM);
    if (leaves.length === 0) {
      const rightLeaf = this.app.workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({ type: VIEW_TYPE_STREAM, active: true });
        await this.app.workspace.revealLeaf(rightLeaf);
      }
      leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_STREAM);
    } else {
      await this.app.workspace.revealLeaf(leaves[0]);
    }
    const view = leaves[0]?.view;
    if (view instanceof SideinkStreamView) {
      await view.focusCard(cardId, forceList);
    } else {
      await this.refreshViews(true);
    }
    for (const rLeaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_READ_LEAF)) {
      if (rLeaf.view instanceof SideinkReadLeafView) await rLeaf.view.render(false);
    }
  }

  async openReadLeaf(): Promise<void> {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_READ_LEAF);
    const leaf = leaves[0] || this.app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: VIEW_TYPE_READ_LEAF, active: true });
    await this.app.workspace.revealLeaf(leaf);
    await this.refreshViews(true);
  }

  async refreshViews(force = true): Promise<void> {
    const streamLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_STREAM);
    const readLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_READ_LEAF);

    if (streamLeaves.length === 0 && readLeaves.length === 0) {
      if (this.settings.inlineHighlights) {
        await this.loadActiveFileState();
      }
      return;
    }
    for (const leaf of streamLeaves) {
      if (leaf.view instanceof SideinkStreamView) await leaf.view.render(force);
    }
    for (const leaf of readLeaves) {
      if (leaf.view instanceof SideinkReadLeafView) await leaf.view.render(force);
    }
  }

  private async applyDocumentTextChange(file: TFile, oldText: string, newText: string): Promise<void> {
    const minEdit = computeMinimalEditRange(oldText, newText);
    if (!minEdit) return;
    const mdView = this.findMarkdownView(file);
    if (
      mdView &&
      mdView.file?.path === file.path &&
      mdView.editor &&
      typeof mdView.editor.replaceRange === 'function' &&
      typeof mdView.editor.offsetToPos === 'function'
    ) {
      const fromPos = mdView.editor.offsetToPos(minEdit.start);
      const toPos = mdView.editor.offsetToPos(minEdit.end);
      mdView.editor.replaceRange(minEdit.insert, fromPos, toPos, 'sideink');
      return;
    }
    if (typeof this.app.vault.process === 'function') {
      await this.app.vault.process(file, () => newText);
    } else {
      await this.app.vault.modify(file, newText);
    }
  }

  async openFigureModalFromImg(file: TFile, imgEl: HTMLImageElement, lineHint: number): Promise<void> {
    const resourceUrl = imgEl.currentSrc || imgEl.src;
    if (!resourceUrl) return;
    const altOrSrc = imgEl.getAttribute('alt') || decodeURIComponent(path.basename(resourceUrl.split('?')[0])) || 'figure.png';
    const rawSrc = imgEl.getAttribute('data-src') || altOrSrc;
    await this.launchFigureModal(file, rawSrc, resourceUrl, lineHint);
  }

  async openFigureModalForActive(): Promise<void> {
    const file = this.getTargetMarkdownFile();
    if (!file) {
      new Notice(this.t().noticeOpenNoteFirst);
      return;
    }
    const content = await this.readLiveFileContent(file);
    const hit = extractFirstImageSrcFromMarkdown(content);
    if (!hit) {
      new Notice(this.t().figNoImages);
      return;
    }
    const adapter = this.app.vault.adapter;
    const noteDir = path.posix.dirname(file.path);
    const relCandidate = noteDir === '.' ? hit.rawSrc : path.posix.normalize(path.posix.join(noteDir, hit.rawSrc));
    const url = adapter.getResourcePath(relCandidate);
    await this.launchFigureModal(file, hit.rawSrc, url, hit.line);
  }

  private async launchFigureModal(file: TFile, rawSrc: string, resourceUrl: string, lineHint: number): Promise<void> {
    const absPath = this.getAbsPath(file);
    const { store } = this.getStoreForFile(absPath);
    const existing = store.hasSidecarData()
      ? store.listThreads(absPath).filter(
          (thr) =>
            thr.anchor.kind === 'figure' &&
            (thr.anchor.src === rawSrc || path.basename(thr.anchor.src) === path.basename(rawSrc)),
        )
      : [];

    new SideinkFigureAnnotatorModal(
      this.app,
      path.basename(rawSrc),
      resourceUrl,
      existing,
      this.settings.authorName,
      this.t(),
      this.isZh(),
      (payload) => {
        const wasEmpty = !store.hasSidecarData();
        const created = store.createThread(absPath, {
          anchor: {
            kind: 'figure',
            src: rawSrc,
            shape: payload.kind,
            x: payload.x,
            y: payload.y,
            w: payload.w,
            h: payload.h,
            naturalWidth: payload.naturalWidth,
            naturalHeight: payload.naturalHeight,
          },
          quote: `[Fig] ${path.basename(rawSrc)}`,
          lineHint,
          body: payload.body,
          author: payload.author,
          category: payload.category,
        });
        if (payload.annotatedPngDataUri) {
          const snapRel = store.saveAnnotatedSnapshotPng(created.id, payload.annotatedPngDataUri);
          if (snapRel) {
            store.updateThread(absPath, created.id, (cur) => ({
              ...cur,
              anchor: cur.anchor.kind === 'figure' ? { ...cur.anchor, annotatedSnapshotRelPath: snapRel } : cur.anchor,
            }));
          }
        }
        if (wasEmpty) this.maybeNotifyFirstSidecarCreated(store);
        new Notice(this.t().noticeCommentSaved);
        void this.focusCardInStream(created.id);
      },
    ).open();
  }

  async openCommentModalSmart(): Promise<void> {
    const file = this.getTargetMarkdownFile();
    if (!file) {
      new Notice(this.t().noticeOpenNoteFirst);
      return;
    }
    const mdView = this.findMarkdownView(file);
    if (mdView?.editor) {
      const edSel = mdView.editor.getSelection().trim();
      if (edSel) {
        this.openCommentModalForSelection(mdView.editor, file);
        return;
      }
    }
    const winSel = typeof window !== 'undefined' ? window.getSelection()?.toString().trim() || '' : '';
    if (winSel.length >= 2) {
      await this.openCommentModalForQuote(file, winSel.slice(0, 400));
      return;
    }
    if (mdView?.editor) {
      this.openCommentModalForSelection(mdView.editor, file);
      return;
    }
    await this.openCommentModalForQuote(file, '');
  }

  async createTextComment(
    draft: DraftCommentContext,
    payload: { body: string; author: string; category: CommentCategory },
  ): Promise<void> {
    const absPath = this.getAbsPath(draft.file);
    const { store } = this.getStoreForFile(absPath);
    const wasEmpty = !store.hasSidecarData();
    const created = store.createThread(absPath, {
      anchor: {
        kind: 'text',
        quote: draft.quote,
        prefix: draft.prefix,
        suffix: draft.suffix,
        sectionPath: draft.sectionPath,
        lineHint: draft.lineHint,
      },
      quote: draft.quote,
      sectionPath: draft.sectionPath,
      lineHint: draft.lineHint,
      body: payload.body,
      author: payload.author,
      category: payload.category,
    });
    if (wasEmpty) this.maybeNotifyFirstSidecarCreated(store);
    new Notice(this.t().noticeCommentSaved);
    await this.refreshViews(true);
    const activeRead = this.app.workspace.getActiveViewOfType(SideinkReadLeafView);
    if (!activeRead) {
      await this.focusCardInStream(created.id);
    }
  }

  private async openCommentModalWithAnchor(
    file: TFile,
    quote: string,
    prefix: string,
    suffix: string,
    sectionPath: string,
    lineHint: number,
    offset?: number,
  ): Promise<void> {
    const draft: DraftCommentContext = {
      file,
      quote,
      prefix,
      suffix,
      sectionPath,
      lineHint,
      offset,
      body: '',
      author: this.settings.authorName || 'Author',
      category: 'revision',
    };

    // If user is currently in Word View, open the inline composer right inside its margin rail!
    const activeRead = this.app.workspace.getActiveViewOfType(SideinkReadLeafView);
    if (activeRead) {
      await activeRead.openDraftComment(draft);
      return;
    }

    // Otherwise open/reveal the Right Sidebar and mount the inline composer aligned beside the paragraph!
    let leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_STREAM);
    if (leaves.length === 0) {
      const rightLeaf = this.app.workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({ type: VIEW_TYPE_STREAM, active: true });
        await this.app.workspace.revealLeaf(rightLeaf);
      }
      leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_STREAM);
    } else {
      await this.app.workspace.revealLeaf(leaves[0]);
    }
    const streamView = leaves[0]?.view;
    if (streamView instanceof SideinkStreamView) {
      await streamView.openDraftComment(draft);
    }
  }

  async openCommentModalForQuote(file: TFile, rawQuote: string, exactOffset?: number): Promise<void> {
    const fullText = await this.readLiveFileContent(file);
    const quote = rawQuote.trim();
    const idx =
      exactOffset !== undefined && exactOffset >= 0
        ? exactOffset
        : quote
          ? fullText.indexOf(quote)
          : -1;
    const lineHint = idx >= 0 ? fullText.slice(0, idx).split('\n').length : 1;
    const sectionPath = extractSectionHeadingAtLine(fullText, lineHint, 'markdown');
    const prefix = idx > 0 ? fullText.slice(Math.max(0, idx - 40), idx) : '';
    const suffix = idx >= 0 && quote ? fullText.slice(idx + quote.length, idx + quote.length + 40) : '';
    await this.openCommentModalWithAnchor(file, quote, prefix, suffix, sectionPath, lineHint, idx >= 0 ? idx : undefined);
  }

  openCommentModalForSelection(editor: Editor, file: TFile): void {
    const fullText = editor.getValue();
    const fromPos = editor.getCursor('from');
    const rawSel = editor.getSelection();
    const hasSel = rawSel.trim().length > 0;
    const selected = hasSel ? rawSel.trim() : editor.getLine(fromPos.line).trim();
    const lineHint = fromPos.line + 1;
    const sectionPath = extractSectionHeadingAtLine(fullText, lineHint, 'markdown');
    let idx = -1;
    if (hasSel && typeof editor.posToOffset === 'function') {
      const rawStart = editor.posToOffset(fromPos);
      idx = rawStart + (rawSel.length - rawSel.trimStart().length);
    } else if (selected) {
      const lineStart = typeof editor.posToOffset === 'function' ? editor.posToOffset({ line: fromPos.line, ch: 0 }) : 0;
      const localIdx = fullText.indexOf(selected, lineStart);
      idx = localIdx !== -1 ? localIdx : fullText.indexOf(selected);
    }
    const prefix = idx > 0 ? fullText.slice(Math.max(0, idx - 40), idx) : '';
    const suffix = idx >= 0 ? fullText.slice(idx + selected.length, idx + selected.length + 40) : '';
    void this.openCommentModalWithAnchor(file, selected, prefix, suffix, sectionPath, lineHint, idx >= 0 ? idx : undefined);
  }

  async lockActiveBaseline(): Promise<void> {
    const file = this.getTargetMarkdownFile();
    if (!file) return;
    const absPath = this.getAbsPath(file);
    const content = await this.readLiveFileContent(file);
    const { store } = this.getStoreForFile(absPath);
    const wasEmpty = !store.hasSidecarData();
    store.setBaseline(absPath, content, 'Locked baseline');
    this.cachedBaselineByPath.set(file.path, content);
    if (wasEmpty) this.maybeNotifyFirstSidecarCreated(store);
    new Notice(this.t().noticeBaselineLocked);
    await this.refreshViews();
  }

  async maybeRecordPassiveCheckpoint(): Promise<void> {
    const file = this.getTargetMarkdownFile();
    if (!file) return;
    const absPath = this.getAbsPath(file);
    const { store } = this.getStoreForFile(absPath);
    if (!store.readBaseline(absPath)) return;
    const now = Date.now();
    const last = this.lastCheckpointAt.get(absPath) || 0;
    if (now - last < PASSIVE_CHECKPOINT_INTERVAL_MS) return;
    this.lastCheckpointAt.set(absPath, now);
    const content = await this.readLiveFileContent(file);
    store.recordCheckpoint(absPath, content, 'human', 'Obsidian periodic checkpoint');
  }

  confirmAcceptAll(file: TFile, count: number): void {
    const t = this.t();
    new SideinkConfirmModal(
      this.app,
      t.modalAcceptAllTitle(count),
      t.modalAcceptAllMsg,
      t.btnAcceptAll,
      t.btnCancel,
      () => void this.acceptAllHunks(file),
    ).open();
  }

  confirmRejectAll(file: TFile, count: number): void {
    const t = this.t();
    new SideinkConfirmModal(
      this.app,
      t.modalRejectAllTitle(count),
      t.modalRejectAllMsg,
      t.btnRejectAll,
      t.btnCancel,
      () => void this.rejectAllHunks(file),
    ).open();
  }

  async acceptAllHunks(file: TFile): Promise<void> {
    const absPath = this.getAbsPath(file);
    const content = await this.readLiveFileContent(file);
    const { store } = this.getStoreForFile(absPath);
    const bl = store.readBaseline(absPath);
    if (bl) {
      store.recordCheckpoint(absPath, bl.baselineContent, 'baseline', 'Baseline before accept all');
    }
    store.setBaseline(absPath, content, 'Accepted all revisions');
    this.cachedBaselineByPath.set(file.path, content);
    new Notice(this.t().noticeAcceptedAll);
    await this.refreshViews();
  }

  async rejectAllHunks(file: TFile): Promise<void> {
    const absPath = this.getAbsPath(file);
    const content = await this.readLiveFileContent(file);
    const { store } = this.getStoreForFile(absPath);
    const bl = store.readBaseline(absPath);
    if (!bl) return;
    store.recordCheckpoint(absPath, content, 'human', 'Backup before reject all');
    await this.applyDocumentTextChange(file, content, bl.baselineContent);
    new Notice(this.t().noticeRejectedAll);
    await this.refreshViews();
  }

  async acceptHunk(file: TFile, hunkId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    const content = await this.readLiveFileContent(file);
    const { store } = this.getStoreForFile(absPath);
    const bl = store.readBaseline(absPath);
    if (!bl) return;
    const hunks = computeRevisionsV3(bl.baselineContent, content, { format: 'markdown', softWrap: this.settings.softWrapDiff });
    const hunk = hunks.find((h) => h.id === hunkId);
    if (!hunk) return;
    const nextBase = acceptHunkOnBaseline(bl.baselineContent, hunk);
    store.setBaseline(absPath, nextBase, 'Accepted hunk');
    this.cachedBaselineByPath.set(file.path, nextBase);
    await this.refreshViews();
  }

  async rejectHunk(file: TFile, hunkId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    const content = await this.readLiveFileContent(file);
    const { store } = this.getStoreForFile(absPath);
    const bl = store.readBaseline(absPath);
    if (!bl) return;
    const hunks = computeRevisionsV3(bl.baselineContent, content, { format: 'markdown', softWrap: this.settings.softWrapDiff });
    const hunk = hunks.find((h) => h.id === hunkId);
    if (!hunk) return;
    const lastAi = store.getLatestActorCheckpointContent(absPath, ['ai', 'external']);
    const merged = rejectHunkWithMerge(bl.baselineContent, lastAi, content, hunk);
    if (!merged.ok || merged.conflict) {
      new Notice(this.t().noticeDiff3Conflict(merged.reason || 'Concurrent edit conflict detected.'));
      return;
    }
    store.recordCheckpoint(absPath, content, 'human', 'Before reject hunk');
    await this.applyDocumentTextChange(file, content, merged.newDoc);
    await this.refreshViews();
  }

  async applyProposal(file: TFile, proposalId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    const { store } = this.getStoreForFile(absPath);
    const prop = store.listProposals(absPath, 'pending').find((p) => p.id === proposalId);
    if (!prop) return;
    const content = await this.readLiveFileContent(file);
    const match = resolveUniqueProposalRange(content, prop.oldText, prop.lineHint);
    if (!match.ok || match.start === undefined || match.end === undefined) {
      new Notice(
        match.reason === 'ambiguous'
          ? this.t().noticeProposalAmbiguous(match.occurrences ?? 2)
          : this.t().noticeProposalNoMatch,
      );
      return;
    }
    const next = content.slice(0, match.start) + prop.newText + content.slice(match.end);
    store.recordCheckpoint(absPath, content, 'human', 'Before apply proposal');
    await this.applyDocumentTextChange(file, content, next);
    store.updateProposalStatus(absPath, proposalId, 'accepted');
    await this.refreshViews();
  }

  async dismissProposal(file: TFile, proposalId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    this.getStoreForFile(absPath).store.updateProposalStatus(absPath, proposalId, 'rejected');
    await this.refreshViews();
  }

  async replyToThread(file: TFile, threadId: string, body: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    this.getStoreForFile(absPath).store.replyToThread(absPath, threadId, {
      author: this.settings.authorName || 'Author',
      authorRole: 'human',
      body,
    });
    await this.refreshViews();
  }

  async toggleThreadResolved(file: TFile, threadId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    this.getStoreForFile(absPath).store.updateThread(absPath, threadId, (c) => ({
      ...c,
      status: c.status === 'resolved' ? 'open' : 'resolved',
    }));
    await this.refreshViews();
  }

  async deleteThread(file: TFile, threadId: string): Promise<void> {
    const absPath = this.getAbsPath(file);
    this.getStoreForFile(absPath).store.deleteThread(absPath, threadId);
    await this.refreshViews();
  }

  async openRelinkModalForActive(): Promise<void> {
    const file = this.getTargetMarkdownFile();
    if (!file) {
      new Notice(this.t().noticeOpenNoteRelink);
      return;
    }
    const absPath = this.getAbsPath(file);
    const content = await this.readLiveFileContent(file);
    const { store } = this.getStoreForFile(absPath);
    const orphans = store.findOrphanMatchesForFile(absPath, content);
    new SideinkRelinkModal(this.app, file, orphans, this.t(), (oldRelPath) => {
      void this.relinkOrphanToFile(oldRelPath, file);
    }).open();
  }

  async relinkOrphanToFile(oldRelPath: string, targetFile: TFile): Promise<void> {
    const absPath = this.getAbsPath(targetFile);
    const { store } = this.getStoreForFile(absPath);
    const res = store.rekeyDocument(oldRelPath, absPath);
    if (res.status === 'applied') {
      new Notice(this.t().noticeRelinked(res.movedThreads, oldRelPath));
    } else if (res.conflicts.length > 0) {
      new Notice(this.t().noticeRelinkConflict);
    } else {
      new Notice(this.t().noticeRelinkNone);
    }
    await this.refreshViews();
  }

  jumpToLine(file: TFile, oneBasedLine: number): void {
    const mdView = this.findMarkdownView(file);
    if (mdView && mdView.file?.path === file.path && mdView.editor) {
      const pos = { line: Math.max(0, oneBasedLine - 1), ch: 0 };
      mdView.editor.setCursor(pos);
      mdView.editor.scrollIntoView({ from: pos, to: pos }, true);
      return;
    }
    void this.app.workspace.openLinkText(file.path, '', false);
  }

  async copyOpenNotesForAi(): Promise<void> {
    const state = await this.loadActiveFileState();
    if (!state) return;
    const open = state.threads.filter((x) => x.status === 'open');
    if (open.length === 0) {
      new Notice(this.t().noticeNoOpenCopy);
      return;
    }
    const text = open
      .map((thr, i) => `${i + 1}. [${thr.id}] (${thr.category}) ${thr.docRelPath} L${thr.lineHint}\n   Quote: "${thr.quote}"\n   ${thr.author}: ${thr.body}`)
      .join('\n\n');
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    }
    new Notice(this.t().noticeCopiedAi(open.length));
  }

  async exportActiveToDocx(): Promise<void> {
    const state = await this.loadActiveFileState();
    if (!state) {
      new Notice(this.t().noticeOpenNoteFirst);
      return;
    }
    const base = this.getVaultBasePath();
    if (!base) return;
    try {
      const res = exportMarkdownToDocx({
        absFilePath: state.absPath,
        content: state.content,
        baselineContent: state.baselineContent,
        threads: state.threads,
        workspaceRoot: base,
        softWrap: this.settings.softWrapDiff,
        defaultAuthor: this.settings.authorName || 'Author',
      });
      new Notice(
        this.t().noticeExportedDocx(
          path.relative(base, res.outputPath).replace(/\\/g, '/'),
          res.hunkCount,
          res.anchoredComments + res.fallbackComments,
        ),
        7000,
      );
    } catch (err: unknown) {
      new Notice(this.t().noticeExportFailed(err instanceof Error ? err.message : String(err)), 7000);
    }
  }

  async migrateActiveLegacy(): Promise<void> {
    const file = this.getTargetMarkdownFile();
    if (!file) return;
    const absPath = this.getAbsPath(file);
    const { store } = this.getStoreForFile(absPath);
    const res = store.migrateLegacyMdReview(absPath);
    new Notice(this.t().noticeMigrated(res.migratedThreads, store.sidecarDirName));
    await this.refreshViews();
  }
}
