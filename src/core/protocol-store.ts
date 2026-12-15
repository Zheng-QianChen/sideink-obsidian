import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  AuthorRole,
  CheckpointMeta,
  CheckpointRecord,
  CommentCategory,
  DocumentBaselineV2,
  DocumentFormat,
  EditProposalV2,
  ImageHashCacheEntry,
  OrphanDocInfo,
  ProposalMatchResult,
  RekeyConflict,
  RekeyResult,
  ResolvedReviewRoot,
  ReviewThreadV2,
  SidecarDirName,
  SideinkProjectMeta,
  ThreadAnchorV2,
  ThreadReplyV2,
  ThreadStatus,
  WorkspaceDocSummary,
} from './types.js';

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));
const MAX_CHECKPOINTS = 32;
const MAX_CHECKPOINTS_BYTES = 6 * 1024 * 1024; // 6 MiB compressed budget per document
const LOCK_STALE_MS = 5000;
const LOCK_RETRY_TIMEOUT_MS = 1200;

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_SAB, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback
    }
  }
}

export function generateUlid(nowMs = Date.now()): string {
  let time = nowMs;
  let timePart = '';
  for (let i = 0; i < 10; i++) {
    timePart = ULID_ALPHABET[time % 32] + timePart;
    time = Math.floor(time / 32);
  }
  const bytes = crypto.randomBytes(16);
  let randPart = '';
  for (let i = 0; i < 16; i++) {
    randPart += ULID_ALPHABET[bytes[i] % 32];
  }
  return timePart + randPart;
}

export function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function detectDocumentFormat(filePath: string): DocumentFormat {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.tex' || ext === '.ltx' || ext === '.sty' || ext === '.cls' || ext === '.bib') {
    return 'latex';
  }
  return 'markdown';
}

/**
 * Cross-platform normalized POSIX relative path (Unicode NFC, forward slashes, no leading `./`).
 */
export function isSyncConflictFileName(name: string): boolean {
  return /conflicted copy|sync-conflict|\(\d+\)\.json$|\.tmp\./i.test(name);
}

/**
 * Shared safe proposal target resolver (fixes ambiguous duplicate-text matching across VS Code & Obsidian!).
 * - 0 matches -> not_found
 * - 1 match -> exact range
 * - >1 matches -> accepts ONLY if a single match sits uniquely closest within ±2 lines of `lineHint`; otherwise rejects as ambiguous!
 */
export function resolveUniqueProposalRange(content: string, oldText: string, lineHint?: number): ProposalMatchResult {
  if (!oldText) {
    return { ok: true, start: 0, end: 0, occurrences: 1 };
  }
  const hits: { start: number; end: number; line: number }[] = [];
  let from = 0;
  while (from <= content.length - oldText.length) {
    const idx = content.indexOf(oldText, from);
    if (idx === -1) break;
    const line = content.slice(0, idx).split('\n').length;
    hits.push({ start: idx, end: idx + oldText.length, line });
    from = idx + Math.max(1, oldText.length);
  }
  if (hits.length === 0) {
    return { ok: false, reason: 'not_found', occurrences: 0 };
  }
  if (hits.length === 1) {
    return { ok: true, start: hits[0].start, end: hits[0].end, occurrences: 1 };
  }
  if (lineHint && lineHint > 0) {
    const sorted = [...hits].sort((a, b) => Math.abs(a.line - lineHint) - Math.abs(b.line - lineHint));
    const bestDist = Math.abs(sorted[0].line - lineHint);
    const secondDist = Math.abs(sorted[1].line - lineHint);
    if (bestDist <= 2 && bestDist < secondDist) {
      return { ok: true, start: sorted[0].start, end: sorted[0].end, occurrences: hits.length };
    }
  }
  return { ok: false, reason: 'ambiguous', occurrences: hits.length };
}

function renamePathTwoStepSafe(oldPath: string, newPath: string): void {
  if (oldPath === newPath) return;
  fs.mkdirSync(path.dirname(newPath), { recursive: true });
  const sameCaseInsensitive = oldPath.toLowerCase() === newPath.toLowerCase();
  const moveWithRetry = (src: string, dst: string) => {
    const delays = [15, 40, 80];
    let lastErr: unknown = null;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        fs.renameSync(src, dst);
        return;
      } catch (err: unknown) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (!code || !['EPERM', 'EBUSY', 'EACCES'].includes(code) || attempt === delays.length) break;
        sleepSync(delays[attempt]);
      }
    }
    throw lastErr;
  };
  if (sameCaseInsensitive) {
    const tmp = `${oldPath}.rekey-tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    moveWithRetry(oldPath, tmp);
    moveWithRetry(tmp, newPath);
  } else {
    moveWithRetry(oldPath, newPath);
  }
}

export function normalizeRelPath(workspaceRoot: string, absFilePath: string): string {
  const rel = path.relative(path.resolve(workspaceRoot), path.resolve(absFilePath));
  return rel.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
}

/**
 * Deterministic cross-platform safe document key (P0-1):
 * POSIX relative path + Unicode NFC + case-insensitive hash + compact slug <= 36 chars (safe for Windows 260-char paths!).
 */
export function makeDocKey(docRelPath: string): string {
  const norm = docRelPath.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
  const hash = sha256Text(norm.toLowerCase()).slice(0, 10);
  const slug =
    norm
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/\.+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 36) || 'doc';
  return `${slug}__${hash}`;
}

/**
 * Windows-safe atomic JSON write (`write tmp -> rename` with 3x exponential backoff on EPERM/EBUSY/EACCES).
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, 'utf8');

  const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
  const delays = [15, 40, 80];
  let lastErr: unknown = null;

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err: unknown) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !retryCodes.has(code) || attempt === delays.length) break;
      sleepSync(delays[attempt]);
    }
  }
  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // ignore
  }
  throw lastErr;
}

/**
 * Atomic binary write (for gzipped checkpoints & PNG snapshots) with Windows backoff.
 */
function writeBufferAtomic(filePath: string, buf: Buffer): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, buf);
  const delays = [15, 40, 80];
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !['EPERM', 'EBUSY', 'EACCES'].includes(code) || attempt === delays.length) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        throw err;
      }
      sleepSync(delays[attempt]);
    }
  }
}

/**
 * Short-TTL directory lock (`mkdir`) located in `os.tmpdir()` (P0-2):
 * NEVER placed inside iCloud / OneDrive / Obsidian Sync workspace folders!
 * Automatically reaps stale locks > 5s. Zero daemon, zero open ports, zero SQLite.
 */
export function withShortDirLock<T>(lockDirPath: string, fn: () => T): T {
  fs.mkdirSync(path.dirname(lockDirPath), { recursive: true });
  const deadline = Date.now() + LOCK_RETRY_TIMEOUT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      fs.mkdirSync(lockDirPath);
      acquired = true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockDirPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockDirPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Sideink short lock timeout: ${lockDirPath}`);
      }
      sleepSync(15 + Math.floor(Math.random() * 20));
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lockDirPath, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export interface LegacyMdReviewComment {
  id: string;
  quote: string;
  prefix: string;
  suffix: string;
  headingContext: string;
  lineHint: number;
  body: string;
  author: string;
  category: CommentCategory;
  status: 'open' | 'resolved';
  createdAt: string;
  updatedAt: string;
  replies: Array<{ id: string; author: string; body: string; createdAt: string }>;
  imageAnchor?: {
    src: string;
    kind: 'rect' | 'point';
    x: number;
    y: number;
    w: number;
    h: number;
    naturalWidth?: number;
    naturalHeight?: number;
    annotatedImagePath?: string;
    imageMtimeMs?: number;
  };
}

export interface LegacyMdReviewSidecar {
  version: 1;
  filePath: string;
  baseline: { content: string; updatedAt: string; label: string };
  history: Array<{ id: string; content: string; createdAt: string; label: string }>;
  comments: LegacyMdReviewComment[];
}

const AI_NAME_RE =
  /^(?:ai(?:\b|[\s_-]*(?:审稿|助手|评论|编辑|评审|reviewer|commenter|assistant|agent|editor))|claude\b|gpt\b|gemini\b|codex\b|cursor\b|antigravity\b|deepseek\b|copilot\b|assistant\b)/i;

export function inferAuthorRole(author: string): AuthorRole {
  return AI_NAME_RE.test((author || '').trim()) ? 'ai' : 'human';
}

function hasStoreDir(rootDir: string, dirName: string): boolean {
  const p = path.join(rootDir, dirName);
  return fs.existsSync(path.join(p, 'project.json')) || fs.existsSync(path.join(p, 'threads')) || fs.existsSync(path.join(p, 'local'));
}

/**
 * Single unified review-root discovery across VS Code, Obsidian, MCP, and Standalone CLI (P0-1):
 * - Reuses whichever of `.sideink/` or `_sideink/` ALREADY exists in the workspace/ancestors so all clients share ONE store!
 * - Flags `conflictBothDirs: true` if both `.sideink/` and `_sideink/` exist simultaneously.
 * - Uses `preferredDirName` ONLY when initializing a brand-new project with neither directory.
 */
export function resolveReviewRoot(
  workspaceRoot: string,
  absFilePath?: string,
  preferredDirName: SidecarDirName = '.sideink',
): ResolvedReviewRoot {
  const candidates: string[] = [];
  if (absFilePath) {
    let cur = path.dirname(path.resolve(absFilePath));
    const wsResolved = path.resolve(workspaceRoot);
    for (let depth = 0; depth < 8; depth++) {
      if (!candidates.includes(cur)) candidates.push(cur);
      if (cur.toLowerCase() === wsResolved.toLowerCase() || fs.existsSync(path.join(cur, '.git'))) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const absWs = path.resolve(workspaceRoot);
  if (!candidates.includes(absWs)) candidates.push(absWs);

  const legacyDirsFound: string[] = [];
  for (const dir of candidates) {
    for (const leg of ['.markreview', '_markreview', '.md-review']) {
      const lp = path.join(dir, leg);
      if (fs.existsSync(lp) && !legacyDirsFound.includes(lp)) {
        legacyDirsFound.push(lp);
      }
    }
    const hasDot = hasStoreDir(dir, '.sideink');
    const hasUnder = hasStoreDir(dir, '_sideink');
    if (hasDot && hasUnder) {
      return {
        workspaceRoot: dir,
        sidecarDirName: preferredDirName,
        storeRoot: path.join(dir, preferredDirName),
        existed: true,
        conflictBothDirs: true,
        legacyDirsFound,
      };
    }
    if (hasDot) {
      return {
        workspaceRoot: dir,
        sidecarDirName: '.sideink',
        storeRoot: path.join(dir, '.sideink'),
        existed: true,
        conflictBothDirs: false,
        legacyDirsFound,
      };
    }
    if (hasUnder) {
      return {
        workspaceRoot: dir,
        sidecarDirName: '_sideink',
        storeRoot: path.join(dir, '_sideink'),
        existed: true,
        conflictBothDirs: false,
        legacyDirsFound,
      };
    }
  }

  return {
    workspaceRoot: absWs,
    sidecarDirName: preferredDirName,
    storeRoot: path.join(absWs, preferredDirName),
    existed: false,
    conflictBothDirs: false,
    legacyDirsFound,
  };
}

export class SideinkProtocolStore {
  readonly workspaceRoot: string;
  readonly sidecarDirName: SidecarDirName;
  readonly storeRoot: string;
  readonly threadsDir: string;
  readonly proposalsDir: string;
  readonly localDir: string;
  readonly baselinesDir: string;
  readonly checkpointsDir: string;
  readonly annotatedDir: string;
  readonly locksDir: string;

  /** In-memory thread cache keyed by `threadsDir` mtimeMs for zero-I/O typing hot path (P0-2) */
  private threadCache: { dirMtimeMs: number; all: ReviewThreadV2[]; corruptFiles: string[] } | null = null;
  private imageCacheMem: { fileMtimeMs: number; map: Record<string, ImageHashCacheEntry> } | null = null;

  constructor(workspaceRoot: string, sidecarDirName: SidecarDirName = '.sideink') {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.sidecarDirName = sidecarDirName;
    this.storeRoot = path.join(this.workspaceRoot, sidecarDirName);
    this.threadsDir = path.join(this.storeRoot, 'threads');
    this.proposalsDir = path.join(this.storeRoot, 'proposals');
    this.localDir = path.join(this.storeRoot, 'local');
    this.baselinesDir = path.join(this.localDir, 'baselines');
    this.checkpointsDir = path.join(this.localDir, 'checkpoints');
    this.annotatedDir = path.join(this.localDir, 'annotated');
    // P0-2: Put short-TTL locks in os.tmpdir() so OneDrive / iCloud / Obsidian Sync NEVER sync lock dirs!
    const storeHash = sha256Text(this.storeRoot.toLowerCase()).slice(0, 16);
    this.locksDir = path.join(os.tmpdir(), 'sideink-locks', storeHash);
  }

  static forFile(
    workspaceRoot: string,
    absFilePath?: string,
    preferredDirName: SidecarDirName = '.sideink',
  ): { store: SideinkProtocolStore; resolved: ResolvedReviewRoot } {
    const resolved = resolveReviewRoot(workspaceRoot, absFilePath, preferredDirName);
    return {
      store: new SideinkProtocolStore(resolved.workspaceRoot, resolved.sidecarDirName),
      resolved,
    };
  }

  invalidateMemoryCache(): void {
    this.threadCache = null;
    this.imageCacheMem = null;
  }

  getCorruptThreadFiles(): string[] {
    return this.threadCache?.corruptFiles || [];
  }

  ensureInitialized(rootKind: SideinkProjectMeta['rootKind'] = 'markdown'): SideinkProjectMeta {
    fs.mkdirSync(this.threadsDir, { recursive: true });
    fs.mkdirSync(this.proposalsDir, { recursive: true });
    fs.mkdirSync(this.baselinesDir, { recursive: true });
    fs.mkdirSync(this.checkpointsDir, { recursive: true });
    fs.mkdirSync(this.annotatedDir, { recursive: true });

    const giPath = path.join(this.storeRoot, '.gitignore');
    if (!fs.existsSync(giPath)) {
      fs.writeFileSync(
        giPath,
        '# Sideink local ephemeral state (baselines, gzipped checkpoints, image/pdf cache, annotated PNGs)\nlocal/\n*.tmp\n*.lock/\n',
        'utf8',
      );
    }

    const metaPath = path.join(this.storeRoot, 'project.json');
    if (fs.existsSync(metaPath)) {
      try {
        return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as SideinkProjectMeta;
      } catch {
        // recreate cleanly below
      }
    }

    const now = new Date().toISOString();
    const meta: SideinkProjectMeta = {
      schemaVersion: 2,
      protocol: 2,
      tool: 'sideink',
      rootKind,
      sidecarDirName: this.sidecarDirName,
      createdAt: now,
      updatedAt: now,
    };
    writeJsonAtomic(metaPath, meta);
    return meta;
  }

  readProjectMeta(): SideinkProjectMeta | null {
    const metaPath = path.join(this.storeRoot, 'project.json');
    if (!fs.existsSync(metaPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as SideinkProjectMeta;
    } catch {
      return null;
    }
  }

  saveProjectMeta(patch: Partial<SideinkProjectMeta>): SideinkProjectMeta {
    const cur = this.ensureInitialized(patch.rootKind || 'markdown');
    const next: SideinkProjectMeta = {
      ...cur,
      ...patch,
      schemaVersion: 2,
      protocol: 2,
      tool: 'sideink',
      sidecarDirName: this.sidecarDirName,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(path.join(this.storeRoot, 'project.json'), next);
    return next;
  }

  private assertInsideWorkspace(absPath: string): string {
    const resolved = path.resolve(absPath);
    const rel = path.relative(this.workspaceRoot, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Path escapes workspace root: ${absPath}`);
    }
    return resolved;
  }

  getDocIdentity(absFilePath: string): { absPath: string; docRelPath: string; docKey: string; format: DocumentFormat } {
    const absPath = this.assertInsideWorkspace(absFilePath);
    const docRelPath = normalizeRelPath(this.workspaceRoot, absPath);
    const docKey = makeDocKey(docRelPath);
    const format = detectDocumentFormat(absPath);
    return { absPath, docRelPath, docKey, format };
  }

  // ==================== Single-Thread Files with In-Memory Cache & Corrupt File Guard ====================

  private threadFilePath(docKey: string, threadId: string): string {
    return path.join(this.threadsDir, `${docKey}__${threadId}.json`);
  }

  private loadAllThreadsCached(forceDisk = false): ReviewThreadV2[] {
    if (!fs.existsSync(this.threadsDir)) {
      this.threadCache = null;
      return [];
    }
    let dirMtimeMs = 0;
    try {
      dirMtimeMs = fs.statSync(this.threadsDir).mtimeMs;
    } catch {
      return [];
    }
    if (!forceDisk && this.threadCache && this.threadCache.dirMtimeMs === dirMtimeMs) {
      return this.threadCache.all;
    }

    const all: ReviewThreadV2[] = [];
    const corruptFiles: string[] = [];
    for (const name of fs.readdirSync(this.threadsDir)) {
      if (!name.endsWith('.json') || isSyncConflictFileName(name)) continue;
      try {
        const raw = fs.readFileSync(path.join(this.threadsDir, name), 'utf8');
        const parsed = JSON.parse(raw) as ReviewThreadV2;
        if (parsed && parsed.schemaVersion === 2 && parsed.id) {
          all.push(parsed);
        } else {
          corruptFiles.push(name);
        }
      } catch {
        corruptFiles.push(name);
      }
    }
    all.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    this.threadCache = { dirMtimeMs, all, corruptFiles };
    return all;
  }

  /**
   * Keystroke-safe thread listing: returns cached threads with ZERO per-file disk reads unless `threadsDir` changed!
   */
  listThreads(absFilePath?: string, options?: { forceDisk?: boolean }): ReviewThreadV2[] {
    const all = this.loadAllThreadsCached(Boolean(options?.forceDisk));
    if (!absFilePath) return [...all];
    const { docKey } = this.getDocIdentity(absFilePath);
    return all.filter((t) => t.docKey === docKey);
  }

  getThread(absFilePath: string, threadId: string): ReviewThreadV2 | null {
    const { docKey } = this.getDocIdentity(absFilePath);
    const fp = this.threadFilePath(docKey, threadId);
    if (!fs.existsSync(fp)) return null;
    try {
      return JSON.parse(fs.readFileSync(fp, 'utf8')) as ReviewThreadV2;
    } catch {
      return null;
    }
  }

  createThread(
    absFilePath: string,
    input: {
      id?: string;
      anchor: ThreadAnchorV2;
      quote: string;
      sectionPath?: string;
      lineHint?: number;
      body: string;
      author: string;
      authorRole?: AuthorRole;
      category?: CommentCategory;
      status?: ThreadStatus;
      createdAt?: string;
      updatedAt?: string;
      replies?: ThreadReplyV2[];
    },
  ): ReviewThreadV2 {
    const { docRelPath, docKey, format } = this.getDocIdentity(absFilePath);
    this.ensureInitialized(format);
    const now = new Date().toISOString();
    const id = input.id || `thr_${generateUlid()}`;
    const thread: ReviewThreadV2 = {
      schemaVersion: 2,
      id,
      rev: 1,
      docRelPath,
      docKey,
      format,
      anchor: input.anchor,
      quote: input.quote,
      sectionPath: input.sectionPath || (input.anchor.kind === 'text' ? input.anchor.sectionPath : ''),
      lineHint: input.lineHint || (input.anchor.kind === 'text' ? input.anchor.lineHint : 1),
      body: input.body.trim(),
      author: input.author.trim() || 'Author',
      authorRole: input.authorRole || inferAuthorRole(input.author),
      category: input.category || 'revision',
      status: input.status || 'open',
      createdAt: input.createdAt || now,
      updatedAt: input.updatedAt || now,
      replies: input.replies ? [...input.replies] : [],
    };
    const fp = this.threadFilePath(docKey, id);
    const lockPath = path.join(this.locksDir, `${docKey}_${id}.lock`);
    withShortDirLock(lockPath, () => {
      writeJsonAtomic(fp, thread);
    });
    this.threadCache = null;
    return thread;
  }

  updateThread(
    absFilePath: string,
    threadId: string,
    updater: (cur: ReviewThreadV2) => ReviewThreadV2,
    expectedRev?: number,
  ): ReviewThreadV2 {
    const { docKey } = this.getDocIdentity(absFilePath);
    const fp = this.threadFilePath(docKey, threadId);
    const lockPath = path.join(this.locksDir, `${docKey}_${threadId}.lock`);
    const result = withShortDirLock(lockPath, () => {
      if (!fs.existsSync(fp)) {
        throw new Error(`Thread not found: ${threadId}`);
      }
      const cur = JSON.parse(fs.readFileSync(fp, 'utf8')) as ReviewThreadV2;
      if (expectedRev !== undefined && cur.rev !== expectedRev) {
        throw new Error(`CAS revision conflict on thread ${threadId}: expected rev ${expectedRev}, found rev ${cur.rev}`);
      }
      const next = updater(cur);
      next.rev = cur.rev + 1;
      next.updatedAt = new Date().toISOString();
      writeJsonAtomic(fp, next);
      return next;
    });
    this.threadCache = null;
    return result;
  }

  /**
   * Append-only reply with unique reply ID deduplication (prevents losing concurrent replies!).
   */
  replyToThread(
    absFilePath: string,
    threadId: string,
    reply: { id?: string; author: string; authorRole?: AuthorRole; body: string; resolve?: boolean },
  ): ReviewThreadV2 {
    const repId = reply.id || `rep_${generateUlid()}`;
    return this.updateThread(absFilePath, threadId, (cur) => {
      if (cur.replies.some((r) => r.id === repId)) return cur;
      const nextReply: ThreadReplyV2 = {
        id: repId,
        author: reply.author.trim() || 'Author',
        authorRole: reply.authorRole || inferAuthorRole(reply.author),
        body: reply.body.trim(),
        createdAt: new Date().toISOString(),
      };
      return {
        ...cur,
        status: reply.resolve ? 'resolved' : cur.status,
        replies: [...cur.replies, nextReply],
      };
    });
  }

  deleteThread(absFilePath: string, threadId: string): boolean {
    const { docKey } = this.getDocIdentity(absFilePath);
    const fp = this.threadFilePath(docKey, threadId);
    const lockPath = path.join(this.locksDir, `${docKey}_${threadId}.lock`);
    const removed = withShortDirLock(lockPath, () => {
      if (!fs.existsSync(fp)) return false;
      try {
        const cur = JSON.parse(fs.readFileSync(fp, 'utf8')) as ReviewThreadV2;
        if (cur.anchor.kind === 'figure' && cur.anchor.annotatedSnapshotRelPath) {
          const snapAbs = path.resolve(this.workspaceRoot, cur.anchor.annotatedSnapshotRelPath);
          if (snapAbs.startsWith(this.annotatedDir) && fs.existsSync(snapAbs)) {
            fs.unlinkSync(snapAbs);
          }
        }
      } catch {
        // ignore snapshot cleanup errors
      }
      fs.unlinkSync(fp);
      return true;
    });
    this.threadCache = null;
    return removed;
  }

  // ==================== Option C Edit Proposals ====================

  private proposalFilePath(docKey: string, proposalId: string): string {
    return path.join(this.proposalsDir, `${docKey}__${proposalId}.json`);
  }

  createProposal(
    absFilePath: string,
    input: {
      baseSha256: string;
      oldText: string;
      newText: string;
      lineHint?: number;
      rationale: string;
      author: string;
      authorRole?: AuthorRole;
    },
  ): EditProposalV2 {
    const { docRelPath, docKey, format } = this.getDocIdentity(absFilePath);
    this.ensureInitialized(format);
    const now = new Date().toISOString();
    const id = `prp_${generateUlid()}`;
    const proposal: EditProposalV2 = {
      schemaVersion: 2,
      id,
      rev: 1,
      docRelPath,
      docKey,
      baseSha256: input.baseSha256,
      oldText: input.oldText,
      newText: input.newText,
      lineHint: input.lineHint || 1,
      rationale: input.rationale.trim(),
      author: input.author.trim() || 'AI Commenter',
      authorRole: input.authorRole || inferAuthorRole(input.author),
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };
    writeJsonAtomic(this.proposalFilePath(docKey, id), proposal);
    return proposal;
  }

  listProposals(absFilePath?: string, statusFilter?: EditProposalV2['status']): EditProposalV2[] {
    if (!fs.existsSync(this.proposalsDir)) return [];
    let prefixFilter: string | null = null;
    if (absFilePath) {
      const { docKey } = this.getDocIdentity(absFilePath);
      prefixFilter = `${docKey}__`;
    }
    const proposals: EditProposalV2[] = [];
    for (const name of fs.readdirSync(this.proposalsDir)) {
      if (!name.endsWith('.json') || isSyncConflictFileName(name)) continue;
      if (prefixFilter && !name.startsWith(prefixFilter)) continue;
      try {
        const p = JSON.parse(fs.readFileSync(path.join(this.proposalsDir, name), 'utf8')) as EditProposalV2;
        if (p && p.schemaVersion === 2 && (!statusFilter || p.status === statusFilter)) {
          proposals.push(p);
        }
      } catch {
        // skip corrupt proposal
      }
    }
    proposals.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return proposals;
  }

  updateProposalStatus(absFilePath: string, proposalId: string, status: EditProposalV2['status']): EditProposalV2 {
    const { docKey } = this.getDocIdentity(absFilePath);
    const fp = this.proposalFilePath(docKey, proposalId);
    const lockPath = path.join(this.locksDir, `${docKey}_${proposalId}.lock`);
    return withShortDirLock(lockPath, () => {
      const cur = JSON.parse(fs.readFileSync(fp, 'utf8')) as EditProposalV2;
      const next: EditProposalV2 = {
        ...cur,
        status,
        rev: cur.rev + 1,
        updatedAt: new Date().toISOString(),
      };
      writeJsonAtomic(fp, next);
      return next;
    });
  }

  // ==================== Hot/Cold Split: Lightweight Single Baseline + Content-Addressed Gzipped Checkpoints (P0-2) ====================

  private baselineFilePath(docKey: string): string {
    return path.join(this.baselinesDir, `${docKey}.base.json`);
  }

  private checkpointDocDir(docKey: string): string {
    return path.join(this.checkpointsDir, docKey);
  }

  private checkpointIndexPath(docKey: string): string {
    return path.join(this.checkpointDocDir(docKey), 'index.json');
  }

  private checkpointBlobPath(docKey: string, sha256: string): string {
    return path.join(this.checkpointDocDir(docKey), `${sha256.slice(0, 32)}.txt.gz`);
  }

  private readCheckpointIndex(docKey: string): CheckpointMeta[] {
    const idxPath = this.checkpointIndexPath(docKey);
    if (!fs.existsSync(idxPath)) return [];
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
      return Array.isArray(parsed) ? (parsed as CheckpointMeta[]) : [];
    } catch {
      return [];
    }
  }

  private writeCheckpointBlob(docKey: string, content: string): { sha256: string; compressedBytes: number } {
    const sha256 = sha256Text(content);
    const blobPath = this.checkpointBlobPath(docKey, sha256);
    if (fs.existsSync(blobPath)) {
      return { sha256, compressedBytes: fs.statSync(blobPath).size };
    }
    const gz = zlib.gzipSync(Buffer.from(content, 'utf8'), { level: 6 });
    writeBufferAtomic(blobPath, gz);
    return { sha256, compressedBytes: gz.length };
  }

  readCheckpointContent(absFilePath: string, checkpointIdOrSha: string): string | null {
    const { docKey } = this.getDocIdentity(absFilePath);
    const list = this.readCheckpointIndex(docKey);
    const meta = list.find((m) => m.id === checkpointIdOrSha || m.sha256 === checkpointIdOrSha);
    const sha = meta ? meta.sha256 : checkpointIdOrSha;
    const blobPath = this.checkpointBlobPath(docKey, sha);
    if (!fs.existsSync(blobPath)) return null;
    try {
      return zlib.gunzipSync(fs.readFileSync(blobPath)).toString('utf8');
    } catch {
      return null;
    }
  }

  listCheckpointsWithContent(absFilePath: string, limit = 15): CheckpointRecord[] {
    const { docKey } = this.getDocIdentity(absFilePath);
    const metas = this.readCheckpointIndex(docKey).slice(-limit).reverse();
    const out: CheckpointRecord[] = [];
    for (const m of metas) {
      const content = this.readCheckpointContent(absFilePath, m.sha256);
      if (content !== null) {
        out.push({ ...m, content });
      }
    }
    return out;
  }

  getLatestActorCheckpointContent(absFilePath: string, actors: CheckpointMeta['actor'][]): string | null {
    const { docKey } = this.getDocIdentity(absFilePath);
    const metas = this.readCheckpointIndex(docKey);
    for (let i = metas.length - 1; i >= 0; i--) {
      if (actors.includes(metas[i].actor)) {
        return this.readCheckpointContent(absFilePath, metas[i].sha256);
      }
    }
    return null;
  }

  private pruneAndSaveCheckpointIndex(docKey: string, list: CheckpointMeta[]): CheckpointMeta[] {
    let pruned = [...list];
    while (pruned.length > MAX_CHECKPOINTS) {
      pruned.shift();
    }
    // Also enforce total compressed byte ceiling (6 MiB)
    let totalBytes = pruned.reduce((sum, item) => sum + (item.compressedBytes || 0), 0);
    while (pruned.length > 1 && totalBytes > MAX_CHECKPOINTS_BYTES) {
      const dropped = pruned.shift()!;
      totalBytes -= dropped.compressedBytes || 0;
    }
    writeJsonAtomic(this.checkpointIndexPath(docKey), pruned);

    // Delete orphaned `.txt.gz` blobs no longer referenced by index
    const keepFiles = new Set(pruned.map((m) => `${m.sha256.slice(0, 32)}.txt.gz`));
    try {
      const dir = this.checkpointDocDir(docKey);
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith('.txt.gz') && !keepFiles.has(name)) {
          fs.unlinkSync(path.join(dir, name));
        }
      }
    } catch {
      // ignore cleanup error
    }
    return pruned;
  }

  private loadBaselineRaw(docKey: string): DocumentBaselineV2 | null {
    const fp = this.baselineFilePath(docKey);
    if (!fs.existsSync(fp)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8')) as DocumentBaselineV2;
      if (parsed && parsed.schemaVersion === 2 && typeof parsed.baselineContent === 'string') {
        return {
          ...parsed,
          checkpoints: this.readCheckpointIndex(docKey),
        };
      }
    } catch {
      // ignore corrupt baseline
    }
    return null;
  }

  /**
   * Pure read-only baseline lookup: NEVER creates `.sideink/` or `_sideink/` directories on disk!
   */
  readBaseline(absFilePath: string): DocumentBaselineV2 | null {
    if (!fs.existsSync(this.baselinesDir)) return null;
    const { docKey } = this.getDocIdentity(absFilePath);
    return this.loadBaselineRaw(docKey);
  }

  hasSidecarData(): boolean {
    return fs.existsSync(this.storeRoot);
  }

  isInsideSidecarPath(absOrRelPath: string): boolean {
    const rel = path.isAbsolute(absOrRelPath)
      ? normalizeRelPath(this.workspaceRoot, absOrRelPath)
      : absOrRelPath.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
    const segs = rel.split('/');
    return segs.some((s) => s === '.sideink' || s === '_sideink' || s === '.markreview' || s === '_markreview' || s === '.md-review');
  }

  countSyncConflictFiles(): number {
    let count = 0;
    for (const dir of [this.threadsDir, this.proposalsDir]) {
      if (!fs.existsSync(dir)) continue;
      try {
        for (const name of fs.readdirSync(dir)) {
          if (isSyncConflictFileName(name)) count++;
        }
      } catch {
        // ignore
      }
    }
    return count;
  }

  getLatestCheckpointByLabel(absFilePath: string, labelPattern: string | RegExp): CheckpointRecord | null {
    const { docKey } = this.getDocIdentity(absFilePath);
    const metas = this.readCheckpointIndex(docKey);
    for (let i = metas.length - 1; i >= 0; i--) {
      const m = metas[i];
      const matched = typeof labelPattern === 'string'
        ? m.label.toLowerCase().includes(labelPattern.toLowerCase())
        : labelPattern.test(m.label);
      if (!matched) continue;
      const content = this.readCheckpointContent(absFilePath, m.sha256);
      if (content !== null) return { ...m, content };
    }
    return null;
  }

  loadOrInitBaseline(absFilePath: string, currentContent: string, label = 'Initial Baseline'): DocumentBaselineV2 {
    const { docRelPath, docKey, format } = this.getDocIdentity(absFilePath);
    this.ensureInitialized(format);
    const existing = this.loadBaselineRaw(docKey);
    if (existing) return existing;

    const now = new Date().toISOString();
    const { sha256, compressedBytes } = this.writeCheckpointBlob(docKey, currentContent);
    const initialMeta: CheckpointMeta = {
      id: `chk_${generateUlid()}`,
      sha256,
      actor: 'baseline',
      createdAt: now,
      label,
      compressedBytes,
    };
    const checkpoints = this.pruneAndSaveCheckpointIndex(docKey, [initialMeta]);

    let fileSize: number | undefined;
    let fileMtimeMs: number | undefined;
    try {
      const st = fs.statSync(absFilePath);
      fileSize = st.size;
      fileMtimeMs = st.mtimeMs;
    } catch {
      // file may not exist on disk yet
    }

    const data: DocumentBaselineV2 = {
      schemaVersion: 2,
      docRelPath,
      docKey,
      baselineContent: currentContent,
      baselineSha256: sha256,
      updatedAt: now,
      label,
      lastKnownSha256: sha256,
      ...(fileSize !== undefined ? { lastKnownSize: fileSize } : {}),
      ...(fileMtimeMs !== undefined ? { lastKnownMtimeMs: fileMtimeMs } : {}),
      checkpoints: [],
    };
    // Keep baseline JSON strictly constant size (1x current baseline only; checkpoints live in index.json + .txt.gz!)
    writeJsonAtomic(this.baselineFilePath(docKey), data);
    return { ...data, checkpoints };
  }

  setBaseline(absFilePath: string, content: string, label = 'Locked Baseline'): DocumentBaselineV2 {
    const { docRelPath, docKey, format } = this.getDocIdentity(absFilePath);
    this.ensureInitialized(format);
    const lockPath = path.join(this.locksDir, `baseline_${docKey}.lock`);
    return withShortDirLock(lockPath, () => {
      const now = new Date().toISOString();
      const { sha256, compressedBytes } = this.writeCheckpointBlob(docKey, content);
      const curIdx = this.readCheckpointIndex(docKey);
      const last = curIdx[curIdx.length - 1];
      const nextIdx =
        last && last.sha256 === sha256 && last.label === label
          ? curIdx
          : this.pruneAndSaveCheckpointIndex(docKey, [
              ...curIdx,
              {
                id: `chk_${generateUlid()}`,
                sha256,
                actor: 'baseline',
                createdAt: now,
                label,
                compressedBytes,
              },
            ]);
      let fileSize: number | undefined;
      let fileMtimeMs: number | undefined;
      try {
        const st = fs.statSync(absFilePath);
        fileSize = st.size;
        fileMtimeMs = st.mtimeMs;
      } catch {
        // ignore
      }
      const data: DocumentBaselineV2 = {
        schemaVersion: 2,
        docRelPath,
        docKey,
        baselineContent: content,
        baselineSha256: sha256,
        updatedAt: now,
        label,
        lastKnownSha256: sha256,
        ...(fileSize !== undefined ? { lastKnownSize: fileSize } : {}),
        ...(fileMtimeMs !== undefined ? { lastKnownMtimeMs: fileMtimeMs } : {}),
        checkpoints: [],
      };
      writeJsonAtomic(this.baselineFilePath(docKey), data);
      return { ...data, checkpoints: nextIdx };
    });
  }

  /**
   * Append passive compressed checkpoint (content-addressed `.txt.gz`, deduplicated by trailing sha256).
   * NEVER alters the active review baseline!
   */
  recordCheckpoint(
    absFilePath: string,
    content: string,
    actor: CheckpointMeta['actor'],
    label = '',
  ): CheckpointMeta[] {
    const { docKey, format } = this.getDocIdentity(absFilePath);
    this.ensureInitialized(format);
    const lockPath = path.join(this.locksDir, `chk_${docKey}.lock`);
    return withShortDirLock(lockPath, () => {
      const curIdx = this.readCheckpointIndex(docKey);
      const sha256 = sha256Text(content);
      const last = curIdx[curIdx.length - 1];
      if (last && last.sha256 === sha256) return curIdx;
      const blob = this.writeCheckpointBlob(docKey, content);
      return this.pruneAndSaveCheckpointIndex(docKey, [
        ...curIdx,
        {
          id: `chk_${generateUlid()}`,
          sha256: blob.sha256,
          actor,
          createdAt: new Date().toISOString(),
          label: label || `${actor} checkpoint`,
          compressedBytes: blob.compressedBytes,
        },
      ]);
    });
  }

  // ==================== Image SHA-256 Fast-Path Cache (In-Memory Cached) ====================

  private imageCachePath(): string {
    return path.join(this.localDir, 'image-cache.json');
  }

  private readImageCache(): Record<string, ImageHashCacheEntry> {
    const cachePath = this.imageCachePath();
    if (!fs.existsSync(cachePath)) return {};
    try {
      const st = fs.statSync(cachePath);
      if (this.imageCacheMem && this.imageCacheMem.fileMtimeMs === st.mtimeMs) {
        return this.imageCacheMem.map;
      }
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<string, ImageHashCacheEntry>;
      this.imageCacheMem = { fileMtimeMs: st.mtimeMs, map: parsed };
      return parsed;
    } catch {
      return {};
    }
  }

  computeImageHashFast(absImagePath: string): { sha256: string; mtimeMs: number; size: number; cacheHit: boolean } | null {
    const resolved = path.resolve(absImagePath);
    if (!fs.existsSync(resolved)) return null;
    const st = fs.statSync(resolved);
    if (!st.isFile()) return null;

    const relKey = normalizeRelPath(this.workspaceRoot, resolved).toLowerCase();
    const cache = this.readImageCache();
    const hit = cache[relKey];
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.sha256) {
      return { sha256: hit.sha256, mtimeMs: st.mtimeMs, size: st.size, cacheHit: true };
    }

    const sha256 = sha256Buffer(fs.readFileSync(resolved));
    cache[relKey] = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      sha256,
      updatedAt: new Date().toISOString(),
    };
    this.ensureInitialized();
    const cachePath = this.imageCachePath();
    writeJsonAtomic(cachePath, cache);
    this.imageCacheMem = { fileMtimeMs: fs.statSync(cachePath).mtimeMs, map: cache };
    return { sha256, mtimeMs: st.mtimeMs, size: st.size, cacheHit: false };
  }

  refreshFigureStaleness(
    absFilePath: string,
    resolveImageAbs: (rawSrc: string) => string | null,
  ): { totalFigures: number; staleIds: string[] } {
    const threads = this.listThreads(absFilePath);
    let totalFigures = 0;
    const staleIds: string[] = [];

    for (const thr of threads) {
      if (thr.anchor.kind !== 'figure') continue;
      totalFigures++;
      const imgAbs = resolveImageAbs(thr.anchor.src);
      if (!imgAbs) continue;
      const hashInfo = this.computeImageHashFast(imgAbs);
      if (!hashInfo) continue;

      if (!thr.anchor.imageSha256) {
        this.updateThread(absFilePath, thr.id, (cur) => ({
          ...cur,
          anchor:
            cur.anchor.kind === 'figure'
              ? {
                  ...cur.anchor,
                  imageSha256: hashInfo.sha256,
                  imageMtimeMs: hashInfo.mtimeMs,
                  imageSize: hashInfo.size,
                  stale: false,
                }
              : cur.anchor,
        }));
      } else {
        const isStale = thr.anchor.imageSha256 !== hashInfo.sha256;
        if (isStale) staleIds.push(thr.id);
        if (Boolean(thr.anchor.stale) !== isStale) {
          this.updateThread(absFilePath, thr.id, (cur) => ({
            ...cur,
            anchor: cur.anchor.kind === 'figure' ? { ...cur.anchor, stale: isStale } : cur.anchor,
          }));
        }
      }
    }

    return { totalFigures, staleIds };
  }

  // ==================== Annotated PNG Snapshot Storage ====================

  saveAnnotatedSnapshotPng(threadId: string, base64PngDataUri: string): string | null {
    const m = base64PngDataUri.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return null;
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length < 32 || buf.length > 8 * 1024 * 1024) return null;
    fs.mkdirSync(this.annotatedDir, { recursive: true });
    const safeId = threadId.replace(/[^A-Za-z0-9_-]/g, '_');
    const outAbs = path.join(this.annotatedDir, `${safeId}.png`);
    writeBufferAtomic(outAbs, buf);
    return normalizeRelPath(this.workspaceRoot, outAbs);
  }

  // ==================== Zero-Scan Workspace Overview & Orphan Relink (v0.9.1) ====================

  /**
   * Reads ONLY sidecar metadata (`threads/`, `proposals/`, `local/baselines/`) — NEVER scans vault/workspace `.md`/`.tex` files!
   */
  listWorkspaceSummaries(options?: { forceDisk?: boolean }): WorkspaceDocSummary[] {
    if (!fs.existsSync(this.storeRoot)) return [];
    const byKey = new Map<string, WorkspaceDocSummary>();

    const ensureEntry = (docKey: string, docRelPath: string, activityAt: string): WorkspaceDocSummary => {
      let cur = byKey.get(docKey);
      if (!cur) {
        const absPath = path.resolve(this.workspaceRoot, docRelPath);
        const existsOnDisk = fs.existsSync(absPath);
        cur = {
          docKey,
          docRelPath,
          absPath,
          format: detectDocumentFormat(docRelPath),
          openComments: 0,
          resolvedComments: 0,
          pendingProposals: 0,
          hasBaseline: false,
          existsOnDisk,
          possiblyChanged: false,
          latestActivityAt: activityAt,
        };
        byKey.set(docKey, cur);
      } else if (activityAt && activityAt > cur.latestActivityAt) {
        cur.latestActivityAt = activityAt;
      }
      return cur;
    };

    for (const thr of this.listThreads(undefined, options)) {
      const e = ensureEntry(thr.docKey, thr.docRelPath, thr.updatedAt || thr.createdAt);
      if (thr.status === 'open') e.openComments++;
      else if (thr.status === 'resolved') e.resolvedComments++;
    }

    for (const prop of this.listProposals(undefined, 'pending')) {
      const e = ensureEntry(prop.docKey, prop.docRelPath, prop.updatedAt || prop.createdAt);
      e.pendingProposals++;
    }

    if (fs.existsSync(this.baselinesDir)) {
      for (const name of fs.readdirSync(this.baselinesDir)) {
        if (!name.endsWith('.base.json') || isSyncConflictFileName(name)) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(this.baselinesDir, name), 'utf8')) as DocumentBaselineV2;
          if (!parsed || parsed.schemaVersion !== 2 || !parsed.docKey || !parsed.docRelPath) continue;
          const e = ensureEntry(parsed.docKey, parsed.docRelPath, parsed.updatedAt || '');
          e.hasBaseline = true;
          e.baselineSha256 = parsed.baselineSha256;
          if (e.existsOnDisk) {
            try {
              const st = fs.statSync(e.absPath);
              if (
                (parsed.lastKnownSize !== undefined && st.size !== parsed.lastKnownSize) ||
                (parsed.lastKnownMtimeMs !== undefined && Math.abs(st.mtimeMs - parsed.lastKnownMtimeMs) > 500)
              ) {
                e.possiblyChanged = true;
              }
            } catch {
              // ignore stat error
            }
          }
        } catch {
          // ignore corrupt baseline
        }
      }
    }

    return Array.from(byKey.values()).sort((a, b) => {
      const scoreA = (a.openComments > 0 || a.pendingProposals > 0 ? 2 : 0) + (a.possiblyChanged ? 1 : 0);
      const scoreB = (b.openComments > 0 || b.pendingProposals > 0 ? 2 : 0) + (b.possiblyChanged ? 1 : 0);
      if (scoreA !== scoreB) return scoreB - scoreA;
      return b.latestActivityAt.localeCompare(a.latestActivityAt);
    });
  }

  /**
   * Checks ONLY orphaned sidecar entries (`existsOnDisk === false`) against a newly opened untracked file for external `git mv` recovery.
   */
  findOrphanMatchesForFile(absFilePath: string, currentContent?: string): OrphanDocInfo[] {
    if (!fs.existsSync(this.storeRoot)) return [];
    const { docRelPath } = this.getDocIdentity(absFilePath);
    const contentSha = currentContent !== undefined ? sha256Text(currentContent) : null;
    const orphans = this.listWorkspaceSummaries().filter((s) => !s.existsOnDisk && (s.openComments > 0 || s.hasBaseline));
    const out: OrphanDocInfo[] = [];
    for (const o of orphans) {
      let matchReason: OrphanDocInfo['matchReason'] = 'orphan';
      if (o.docRelPath.toLowerCase() === docRelPath.toLowerCase()) {
        matchReason = 'case-only-path';
      } else if (contentSha && o.baselineSha256 === contentSha) {
        matchReason = 'content-hash';
      }
      if (matchReason !== 'orphan' || o.openComments > 0) {
        out.push({
          oldDocKey: o.docKey,
          oldRelPath: o.docRelPath,
          openComments: o.openComments,
          hasBaseline: o.hasBaseline,
          matchReason,
        });
      }
    }
    const rank = { 'case-only-path': 0, 'content-hash': 1, orphan: 2 } as const;
    out.sort((a, b) => rank[a.matchReason] - rank[b.matchReason]);
    return out;
  }

  // ==================== Atomic, Idempotent, Crash-Recoverable Rekey (v0.9.1 P0) ====================

  private rekeyJournalPath(): string {
    return path.join(this.localDir, 'rekey-journal.json');
  }

  private mergeCheckpointDirs(oldKey: string, newKey: string): void {
    const oldDir = this.checkpointDocDir(oldKey);
    const newDir = this.checkpointDocDir(newKey);
    if (!fs.existsSync(oldDir)) return;
    if (oldDir === newDir) return;
    if (!fs.existsSync(newDir) || oldDir.toLowerCase() === newDir.toLowerCase()) {
      renamePathTwoStepSafe(oldDir, newDir);
      return;
    }
    const oldMetas = this.readCheckpointIndex(oldKey);
    const newMetas = this.readCheckpointIndex(newKey);
    for (const name of fs.readdirSync(oldDir)) {
      if (!name.endsWith('.txt.gz')) continue;
      const src = path.join(oldDir, name);
      const dst = path.join(newDir, name);
      if (!fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
      }
    }
    const mergedMap = new Map<string, CheckpointMeta>();
    for (const m of [...oldMetas, ...newMetas]) {
      mergedMap.set(`${m.sha256}:${m.createdAt}`, m);
    }
    const merged = Array.from(mergedMap.values()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    this.pruneAndSaveCheckpointIndex(newKey, merged);
    try {
      fs.rmSync(oldDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }

  private executeSingleDocRekeyUnlocked(oldRelRaw: string, newRelRaw: string): RekeyResult {
    const oldRel = oldRelRaw.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
    const newRel = newRelRaw.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
    if (!oldRel || !newRel || oldRel === newRel) {
      return { status: 'noop', movedDocs: 0, movedThreads: 0, movedProposals: 0, movedBaselines: 0, conflicts: [] };
    }
    if (this.isInsideSidecarPath(oldRel) || this.isInsideSidecarPath(newRel)) {
      return { status: 'noop', movedDocs: 0, movedThreads: 0, movedProposals: 0, movedBaselines: 0, conflicts: [] };
    }
    if (!fs.existsSync(this.storeRoot)) {
      return { status: 'noop', movedDocs: 0, movedThreads: 0, movedProposals: 0, movedBaselines: 0, conflicts: [] };
    }

    const oldKey = makeDocKey(oldRel);
    const newKey = makeDocKey(newRel);
    const sameCaseInsensitiveKey = oldKey.toLowerCase() === newKey.toLowerCase();

    const oldBaselineFp = this.baselineFilePath(oldKey);
    const newBaselineFp = this.baselineFilePath(newKey);
    const hasOldBaseline = fs.existsSync(oldBaselineFp);
    const hasOldCheckpoints = fs.existsSync(this.checkpointDocDir(oldKey));

    const matchingThreadFiles: string[] = [];
    if (fs.existsSync(this.threadsDir)) {
      const prefix = `${oldKey}__`;
      for (const name of fs.readdirSync(this.threadsDir)) {
        if (name.endsWith('.json') && !isSyncConflictFileName(name) && name.startsWith(prefix)) {
          matchingThreadFiles.push(name);
        }
      }
    }

    const matchingProposalFiles: string[] = [];
    if (fs.existsSync(this.proposalsDir)) {
      const prefix = `${oldKey}__`;
      for (const name of fs.readdirSync(this.proposalsDir)) {
        if (name.endsWith('.json') && !isSyncConflictFileName(name) && name.startsWith(prefix)) {
          matchingProposalFiles.push(name);
        }
      }
    }

    if (!hasOldBaseline && !hasOldCheckpoints && matchingThreadFiles.length === 0 && matchingProposalFiles.length === 0) {
      return { status: 'noop', movedDocs: 0, movedThreads: 0, movedProposals: 0, movedBaselines: 0, conflicts: [] };
    }

    if (!sameCaseInsensitiveKey) {
      const targetHasBaseline = fs.existsSync(newBaselineFp);
      const targetHasThreads =
        fs.existsSync(this.threadsDir) &&
        fs.readdirSync(this.threadsDir).some((n) => n.endsWith('.json') && !isSyncConflictFileName(n) && n.startsWith(`${newKey}__`));
      if (targetHasBaseline || targetHasThreads) {
        let sameSha = false;
        if (hasOldBaseline && targetHasBaseline && !targetHasThreads) {
          const oldBl = this.loadBaselineRaw(oldKey);
          const newBl = this.loadBaselineRaw(newKey);
          if (oldBl && newBl && oldBl.baselineSha256 === newBl.baselineSha256) sameSha = true;
        }
        if (!sameSha) {
          return {
            status: 'conflict',
            movedDocs: 0,
            movedThreads: 0,
            movedProposals: 0,
            movedBaselines: 0,
            conflicts: [
              {
                oldRelPath: oldRel,
                newRelPath: newRel,
                oldKey,
                newKey,
                reason: 'Target document already has separate Sideink review data; original data preserved.',
              },
            ],
          };
        }
      }
    }

    const journalFp = this.rekeyJournalPath();
    writeJsonAtomic(journalFp, { oldRel, newRel, oldKey, newKey, startedAt: new Date().toISOString() });

    let movedThreads = 0;
    let movedProposals = 0;
    let movedBaselines = 0;

    if (hasOldCheckpoints) {
      this.mergeCheckpointDirs(oldKey, newKey);
    }

    if (hasOldBaseline) {
      try {
        const parsed = JSON.parse(fs.readFileSync(oldBaselineFp, 'utf8')) as DocumentBaselineV2;
        const updated: DocumentBaselineV2 = { ...parsed, docRelPath: newRel, docKey: newKey, checkpoints: [] };
        if (sameCaseInsensitiveKey && oldBaselineFp !== newBaselineFp) {
          renamePathTwoStepSafe(oldBaselineFp, newBaselineFp);
          writeJsonAtomic(newBaselineFp, updated);
        } else {
          writeJsonAtomic(newBaselineFp, updated);
          if (oldBaselineFp !== newBaselineFp && fs.existsSync(oldBaselineFp)) {
            fs.unlinkSync(oldBaselineFp);
          }
        }
        movedBaselines = 1;
      } catch {
        // leave untouched
      }
    }

    const newFormat = detectDocumentFormat(newRel);
    for (const oldName of matchingThreadFiles) {
      const oldFp = path.join(this.threadsDir, oldName);
      if (!fs.existsSync(oldFp)) continue;
      try {
        const thr = JSON.parse(fs.readFileSync(oldFp, 'utf8')) as ReviewThreadV2;
        const nextThr: ReviewThreadV2 = {
          ...thr,
          docRelPath: newRel,
          docKey: newKey,
          format: newFormat,
          rev: (thr.rev || 1) + 1,
        };
        const newFp = this.threadFilePath(newKey, thr.id);
        if (sameCaseInsensitiveKey && oldFp !== newFp) {
          renamePathTwoStepSafe(oldFp, newFp);
          writeJsonAtomic(newFp, nextThr);
        } else {
          writeJsonAtomic(newFp, nextThr);
          if (oldFp !== newFp && fs.existsSync(oldFp)) {
            fs.unlinkSync(oldFp);
          }
        }
        movedThreads++;
      } catch {
        // skip corrupt thread
      }
    }

    for (const oldName of matchingProposalFiles) {
      const oldFp = path.join(this.proposalsDir, oldName);
      if (!fs.existsSync(oldFp)) continue;
      try {
        const prop = JSON.parse(fs.readFileSync(oldFp, 'utf8')) as EditProposalV2;
        const nextProp: EditProposalV2 = {
          ...prop,
          docRelPath: newRel,
          docKey: newKey,
          rev: (prop.rev || 1) + 1,
        };
        const newFp = this.proposalFilePath(newKey, prop.id);
        if (sameCaseInsensitiveKey && oldFp !== newFp) {
          renamePathTwoStepSafe(oldFp, newFp);
          writeJsonAtomic(newFp, nextProp);
        } else {
          writeJsonAtomic(newFp, nextProp);
          if (oldFp !== newFp && fs.existsSync(oldFp)) {
            fs.unlinkSync(oldFp);
          }
        }
        movedProposals++;
      } catch {
        // skip corrupt proposal
      }
    }

    try {
      if (fs.existsSync(journalFp)) fs.unlinkSync(journalFp);
    } catch {
      // ignore
    }
    this.threadCache = null;

    return {
      status: 'applied',
      movedDocs: 1,
      movedThreads,
      movedProposals,
      movedBaselines,
      conflicts: [],
    };
  }

  rekeyDocument(oldAbsOrRelPath: string, newAbsOrRelPath: string): RekeyResult {
    if (!fs.existsSync(this.storeRoot)) {
      return { status: 'noop', movedDocs: 0, movedThreads: 0, movedProposals: 0, movedBaselines: 0, conflicts: [] };
    }
    const oldRel = path.isAbsolute(oldAbsOrRelPath)
      ? normalizeRelPath(this.workspaceRoot, this.assertInsideWorkspace(oldAbsOrRelPath))
      : oldAbsOrRelPath.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
    const newRel = path.isAbsolute(newAbsOrRelPath)
      ? normalizeRelPath(this.workspaceRoot, this.assertInsideWorkspace(newAbsOrRelPath))
      : newAbsOrRelPath.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
    const lockPath = path.join(this.locksDir, 'rekey.lock');
    return withShortDirLock(lockPath, () => this.executeSingleDocRekeyUnlocked(oldRel, newRel));
  }

  rekeyDirectory(oldDirAbsOrRel: string, newDirAbsOrRel: string): RekeyResult {
    if (!fs.existsSync(this.storeRoot)) {
      return { status: 'noop', movedDocs: 0, movedThreads: 0, movedProposals: 0, movedBaselines: 0, conflicts: [] };
    }
    const normDir = (p: string) => {
      const r = path.isAbsolute(p)
        ? normalizeRelPath(this.workspaceRoot, this.assertInsideWorkspace(p))
        : p.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC');
      return r.replace(/\/+$/, '');
    };
    const oldDir = normDir(oldDirAbsOrRel);
    const newDir = normDir(newDirAbsOrRel);
    if (!oldDir || !newDir || oldDir === newDir || this.isInsideSidecarPath(oldDir) || this.isInsideSidecarPath(newDir)) {
      return { status: 'noop', movedDocs: 0, movedThreads: 0, movedProposals: 0, movedBaselines: 0, conflicts: [] };
    }

    const oldDirLower = oldDir.toLowerCase();
    const lockPath = path.join(this.locksDir, 'rekey.lock');
    return withShortDirLock(lockPath, () => {
      const summaries = this.listWorkspaceSummaries({ forceDisk: true });
      const affected = summaries.filter((s) => {
        const lower = s.docRelPath.toLowerCase();
        return lower === oldDirLower || lower.startsWith(`${oldDirLower}/`);
      });
      if (affected.length === 0) {
        return { status: 'noop', movedDocs: 0, movedThreads: 0, movedProposals: 0, movedBaselines: 0, conflicts: [] };
      }

      let movedDocs = 0;
      let movedThreads = 0;
      let movedProposals = 0;
      let movedBaselines = 0;
      const conflicts: RekeyConflict[] = [];

      for (const item of affected) {
        const suffix = item.docRelPath.slice(oldDir.length);
        const targetRel = `${newDir}${suffix}`;
        const res = this.executeSingleDocRekeyUnlocked(item.docRelPath, targetRel);
        movedDocs += res.movedDocs;
        movedThreads += res.movedThreads;
        movedProposals += res.movedProposals;
        movedBaselines += res.movedBaselines;
        conflicts.push(...res.conflicts);
      }

      const status: RekeyResult['status'] =
        conflicts.length > 0 && movedDocs === 0 ? 'conflict' : movedDocs > 0 ? 'applied' : 'noop';
      return { status, movedDocs, movedThreads, movedProposals, movedBaselines, conflicts };
    });
  }

  recoverPendingRekey(): RekeyResult | null {
    const journalFp = this.rekeyJournalPath();
    if (!fs.existsSync(journalFp)) return null;
    try {
      const j = JSON.parse(fs.readFileSync(journalFp, 'utf8')) as { oldRel?: string; newRel?: string };
      if (j.oldRel && j.newRel) {
        return this.rekeyDocument(j.oldRel, j.newRel);
      }
      fs.unlinkSync(journalFp);
    } catch {
      try {
        fs.unlinkSync(journalFp);
      } catch {
        // ignore
      }
    }
    return null;
  }

  // ==================== Idempotent Lossless Migration from `.md-review/` AND `.markreview/` / `_markreview/` ====================

  static getLegacySidecarPath(absFilePath: string): string {
    const resolved = path.resolve(absFilePath);
    return path.join(path.dirname(resolved), '.md-review', `${path.basename(resolved)}.review.json`);
  }

  static readLegacyMdReviewSidecar(absFilePath: string): LegacyMdReviewSidecar | null {
    const legacyPath = SideinkProtocolStore.getLegacySidecarPath(absFilePath);
    if (!fs.existsSync(legacyPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as LegacyMdReviewSidecar;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.comments)) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Idempotent lossless migration from BOTH legacy `.md-review/` (v1) AND `.markreview/`/`_markreview/` (v2 alpha).
   * Running migration twice produces identical threads with zero duplicates!
   */
  migrateLegacyMdReview(
    absFilePath: string,
    options?: { removeLegacy?: boolean },
  ): { migratedThreads: number; migratedBaseline: boolean; alreadyMigrated: boolean } {
    const existingIds = new Set(this.listThreads(absFilePath, { forceDisk: true }).map((t) => t.id));
    let migratedThreads = 0;
    let migratedBaseline = false;
    const { docKey } = this.getDocIdentity(absFilePath);

    // 1. Migrate legacy v1 `.md-review/<file>.review.json`
    const legacy = SideinkProtocolStore.readLegacyMdReviewSidecar(absFilePath);
    if (legacy) {
      for (const c of legacy.comments) {
        if (existingIds.has(c.id)) continue;
        const anchor: ThreadAnchorV2 = c.imageAnchor?.src
          ? {
              kind: 'figure',
              src: c.imageAnchor.src,
              shape: c.imageAnchor.kind === 'point' ? 'point' : 'rect',
              x: c.imageAnchor.x,
              y: c.imageAnchor.y,
              w: c.imageAnchor.w,
              h: c.imageAnchor.h,
              naturalWidth: c.imageAnchor.naturalWidth,
              naturalHeight: c.imageAnchor.naturalHeight,
              imageMtimeMs: c.imageAnchor.imageMtimeMs,
              annotatedSnapshotRelPath: c.imageAnchor.annotatedImagePath
                ? normalizeRelPath(this.workspaceRoot, c.imageAnchor.annotatedImagePath)
                : undefined,
            }
          : {
              kind: 'text',
              quote: c.quote,
              prefix: c.prefix,
              suffix: c.suffix,
              sectionPath: c.headingContext,
              lineHint: c.lineHint,
            };

        this.createThread(absFilePath, {
          id: c.id,
          anchor,
          quote: c.quote,
          sectionPath: c.headingContext,
          lineHint: c.lineHint,
          body: c.body,
          author: c.author,
          category: c.category,
          status: c.status,
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
          replies: (c.replies || []).map((r) => ({
            id: r.id,
            author: r.author,
            authorRole: inferAuthorRole(r.author),
            body: r.body,
            createdAt: r.createdAt,
          })),
        });
        existingIds.add(c.id);
        migratedThreads++;
      }

      if (!fs.existsSync(this.baselineFilePath(docKey)) && legacy.baseline?.content !== undefined) {
        this.setBaseline(absFilePath, legacy.baseline.content, legacy.baseline.label || 'Migrated v1 Baseline');
        for (const h of legacy.history || []) {
          this.recordCheckpoint(absFilePath, h.content, 'baseline', h.label || 'Migrated History');
        }
        migratedBaseline = true;
      }

      if (options?.removeLegacy) {
        try {
          fs.unlinkSync(SideinkProtocolStore.getLegacySidecarPath(absFilePath));
        } catch {
          // ignore
        }
      }
    }

    // 2. Migrate legacy v2 alpha `.markreview/` & `_markreview/`
    for (const oldDirName of ['.markreview', '_markreview']) {
      const oldThreadsDir = path.join(this.workspaceRoot, oldDirName, 'threads');
      if (fs.existsSync(oldThreadsDir)) {
        for (const name of fs.readdirSync(oldThreadsDir)) {
          if (!name.endsWith('.json')) continue;
          try {
            const parsed = JSON.parse(fs.readFileSync(path.join(oldThreadsDir, name), 'utf8')) as ReviewThreadV2;
            if (!parsed || !parsed.id || existingIds.has(parsed.id)) continue;
            if (normalizeRelPath(this.workspaceRoot, path.resolve(this.workspaceRoot, parsed.docRelPath)) !== normalizeRelPath(this.workspaceRoot, absFilePath)) {
              continue;
            }
            this.createThread(absFilePath, {
              id: parsed.id,
              anchor: parsed.anchor,
              quote: parsed.quote,
              sectionPath: parsed.sectionPath,
              lineHint: parsed.lineHint,
              body: parsed.body,
              author: parsed.author,
              authorRole: parsed.authorRole,
              category: parsed.category,
              status: parsed.status,
              createdAt: parsed.createdAt,
              updatedAt: parsed.updatedAt,
              replies: parsed.replies,
            });
            existingIds.add(parsed.id);
            migratedThreads++;
          } catch {
            // skip
          }
        }
      }
    }

    return {
      migratedThreads,
      migratedBaseline,
      alreadyMigrated: migratedThreads === 0 && !migratedBaseline,
    };
  }
}

/** @deprecated Alias kept during Sideink transition */
export const MarkReviewProtocolStore = SideinkProtocolStore;
