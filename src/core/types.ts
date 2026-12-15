export type DocumentFormat = 'markdown' | 'latex';

export type CommentCategory = 'revision' | 'question' | 'citation' | 'polish' | 'praise';

export type ThreadStatus = 'open' | 'resolved' | 'archived';

export type AuthorRole = 'human' | 'ai';

export type SidecarDirName = '.sideink' | '_sideink';

export interface ResolvedReviewRoot {
  workspaceRoot: string;
  sidecarDirName: SidecarDirName;
  storeRoot: string;
  existed: boolean;
  conflictBothDirs: boolean;
  legacyDirsFound: string[];
}

export interface TextAnchorV2 {
  kind: 'text';
  quote: string;
  prefix: string;
  suffix: string;
  sectionPath: string;
  lineHint: number;
  startOffset?: number;
  endOffset?: number;
}

export interface FigureAnchorV2 {
  kind: 'figure';
  src: string;
  shape: 'rect' | 'point';
  x: number;
  y: number;
  w: number;
  h: number;
  page?: number;
  naturalWidth?: number;
  naturalHeight?: number;
  imageSha256?: string;
  imageMtimeMs?: number;
  imageSize?: number;
  stale?: boolean;
  annotatedSnapshotRelPath?: string;
}

export type ThreadAnchorV2 = TextAnchorV2 | FigureAnchorV2;

export interface ThreadReplyV2 {
  id: string;
  author: string;
  authorRole: AuthorRole;
  body: string;
  createdAt: string;
}

export interface ReviewThreadV2 {
  schemaVersion: 2;
  id: string;
  rev: number;
  docRelPath: string;
  docKey: string;
  format: DocumentFormat;
  anchor: ThreadAnchorV2;
  quote: string;
  sectionPath: string;
  lineHint: number;
  body: string;
  author: string;
  authorRole: AuthorRole;
  category: CommentCategory;
  status: ThreadStatus;
  createdAt: string;
  updatedAt: string;
  replies: ThreadReplyV2[];
}

export interface EditProposalV2 {
  schemaVersion: 2;
  id: string;
  rev: number;
  docRelPath: string;
  docKey: string;
  baseSha256: string;
  oldText: string;
  newText: string;
  lineHint: number;
  rationale: string;
  author: string;
  authorRole: AuthorRole;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: string;
  updatedAt: string;
}

export interface CheckpointMeta {
  id: string;
  sha256: string;
  actor: 'human' | 'ai' | 'external' | 'baseline';
  createdAt: string;
  label: string;
  compressedBytes: number;
}

export interface CheckpointRecord extends CheckpointMeta {
  content: string;
}

export interface DocumentBaselineV2 {
  schemaVersion: 2;
  docRelPath: string;
  docKey: string;
  baselineContent: string;
  baselineSha256: string;
  updatedAt: string;
  label: string;
  lastKnownSha256?: string;
  lastKnownSize?: number;
  lastKnownMtimeMs?: number;
  /** Lightweight metadata index only — full historical text lives in compressed `local/checkpoints/<docKey>/<sha256>.txt.gz`! */
  checkpoints: CheckpointMeta[];
}

export interface RekeyConflict {
  oldRelPath: string;
  newRelPath: string;
  oldKey: string;
  newKey: string;
  reason: string;
}

export interface RekeyResult {
  status: 'applied' | 'noop' | 'conflict';
  movedDocs: number;
  movedThreads: number;
  movedProposals: number;
  movedBaselines: number;
  conflicts: RekeyConflict[];
}

export interface WorkspaceDocSummary {
  docKey: string;
  docRelPath: string;
  absPath: string;
  format: DocumentFormat;
  openComments: number;
  resolvedComments: number;
  pendingProposals: number;
  hasBaseline: boolean;
  existsOnDisk: boolean;
  possiblyChanged: boolean;
  baselineSha256?: string;
  latestActivityAt: string;
}

export interface OrphanDocInfo {
  oldDocKey: string;
  oldRelPath: string;
  openComments: number;
  hasBaseline: boolean;
  matchReason: 'case-only-path' | 'content-hash' | 'orphan';
}

export interface ProposalMatchResult {
  ok: boolean;
  start?: number;
  end?: number;
  reason?: 'not_found' | 'ambiguous';
  occurrences?: number;
}

export interface TexProjectFileNode {
  relPath: string;
  includedFrom?: string;
  includeLine?: number;
  kind: 'root' | 'input' | 'include' | 'subfile';
}

export interface SideinkProjectMeta {
  schemaVersion: 2;
  protocol: 2;
  tool: 'sideink';
  rootKind: 'markdown' | 'latex' | 'mixed';
  sidecarDirName: SidecarDirName;
  texRoot?: string;
  texFiles?: TexProjectFileNode[];
  graphicsPaths?: string[];
  bibFiles?: string[];
  createdAt: string;
  updatedAt: string;
}

/** @deprecated Alias kept for transition readability */
export type MarkReviewProjectMeta = SideinkProjectMeta;

export interface ImageHashCacheEntry {
  mtimeMs: number;
  size: number;
  sha256: string;
  updatedAt: string;
}

export interface RevisionHunkV3 {
  id: string;
  type: 'insert' | 'delete' | 'replace';
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
  oldText: string;
  newText: string;
  oldLine: number;
  newLine: number;
  contextBefore: string;
  contextAfter: string;
}

export interface MinimalEditRange {
  start: number;
  end: number;
  insert: string;
}

export interface ResolvedAnchorResult {
  from: number;
  to: number;
  line: number;
  tier: 'exact-context' | 'exact-quote' | 'normalized-whitespace' | 'deleted-tombstone' | 'figure-line' | 'line-fallback';
  deleted: boolean;
  stale?: boolean;
}

export interface BibCitationEntry {
  key: string;
  type: string;
  author: string;
  shortAuthor: string;
  title: string;
  year: string;
  venue: string;
  sourceFile: string;
}

export interface TexIncludeEdge {
  fromRelPath: string;
  toRelPath: string;
  kind: 'input' | 'include' | 'subfile';
  line: number;
}

export interface TexFigureRef {
  rawSrc: string;
  resolvedRelPath: string | null;
  resolvedAbsPath: string | null;
  line: number;
  startOffset: number;
  endOffset: number;
  ext: string;
  isVectorPdf: boolean;
  page?: number;
}

export interface TexProjectGraph {
  workspaceRoot: string;
  rootTexRelPath: string | null;
  files: TexProjectFileNode[];
  edges: TexIncludeEdge[];
  graphicsPaths: string[];
  bibFiles: string[];
  bibliography: Record<string, BibCitationEntry>;
}
