import fs from 'node:fs';
import path from 'node:path';
import type {
  BibCitationEntry,
  DocumentFormat,
  TexFigureRef,
  TexIncludeEdge,
  TexProjectFileNode,
  TexProjectGraph,
} from './types.js';
import { normalizeRelPath } from './protocol-store.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.sideink',
  '_sideink',
  '.markreview',
  '_markreview',
  '.md-review',
  'dist',
  'build',
  '.venv',
  'out',
]);
const FIGURE_EXTS = ['.pdf', '.png', '.jpg', '.jpeg', '.eps', '.svg', '.webp'];

function isInsideWorkspace(workspaceRoot: string, candidateAbs: string): boolean {
  try {
    const realRoot = fs.realpathSync(workspaceRoot);
    const realCand = fs.realpathSync(candidateAbs);
    const rel = path.relative(realRoot, realCand);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    const rel = path.relative(path.resolve(workspaceRoot), path.resolve(candidateAbs));
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  }
}

/**
 * Strip unescaped `% ...` LaTeX comments from a single line without touching `\%`.
 */
export function stripLatexLineComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '%') {
      let backslashes = 0;
      for (let k = i - 1; k >= 0 && line[k] === '\\'; k--) backslashes++;
      if (backslashes % 2 === 0) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

/**
 * Resolve `% !TEX root = ...` magic directive from the top 20 lines of a `.tex` file.
 */
export function parseTexRootMagicDirective(texContent: string, currentTexAbsPath: string): string | null {
  const topLines = texContent.split(/\r?\n/, 20);
  for (const line of topLines) {
    const m = line.match(/^\s*%\s*!TEX\s+root\s*=\s*(.+?)\s*$/i);
    if (m && m[1]) {
      return path.resolve(path.dirname(currentTexAbsPath), m[1].trim());
    }
  }
  return null;
}

function findDocumentclassRoots(workspaceRoot: string, maxDepth = 4): string[] {
  const roots: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.tex')) {
        try {
          const head = fs.readFileSync(full, 'utf8').slice(0, 4096);
          if (/\\documentclass(?:\[[^\]]*\])?\{[^}]+\}/.test(head)) {
            roots.push(full);
          }
        } catch {
          // ignore
        }
      }
    }
  };
  walk(workspaceRoot, 0);
  roots.sort((a, b) => {
    // Prefer main.tex / paper.tex / manuscript.tex at shallowest depth
    const score = (p: string) => {
      const base = path.basename(p).toLowerCase();
      const depth = p.split(path.sep).length;
      const bonus = /^(main|paper|manuscript|thesis|article)\.tex$/.test(base) ? -10 : 0;
      return depth + bonus;
    };
    return score(a) - score(b);
  });
  return roots;
}

export function resolveTexRootFile(workspaceRoot: string, activeTexAbsPath?: string): string | null {
  const absRoot = path.resolve(workspaceRoot);
  if (activeTexAbsPath && fs.existsSync(activeTexAbsPath)) {
    const content = fs.readFileSync(activeTexAbsPath, 'utf8');
    const magic = parseTexRootMagicDirective(content, activeTexAbsPath);
    if (magic && fs.existsSync(magic) && isInsideWorkspace(absRoot, magic)) {
      return magic;
    }
    if (/\\documentclass(?:\[[^\]]*\])?\{[^}]+\}/.test(content.slice(0, 8192))) {
      return path.resolve(activeTexAbsPath);
    }
  }
  const found = findDocumentclassRoots(absRoot);
  if (found.length > 0) return found[0];
  return activeTexAbsPath && fs.existsSync(activeTexAbsPath) ? path.resolve(activeTexAbsPath) : null;
}

export function parseGraphicsPaths(texContent: string): string[] {
  const paths: string[] = [];
  const re = /\\graphicspath\s*\{((?:\s*\{[^}]+\}\s*)+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(texContent)) !== null) {
    const inner = m[1];
    const br = /\{([^}]+)\}/g;
    let bm: RegExpExecArray | null;
    while ((bm = br.exec(inner)) !== null) {
      const p = bm[1].trim();
      if (p && !paths.includes(p)) paths.push(p);
    }
  }
  return paths;
}

export function parseBibFileContent(bibText: string, sourceFile: string): Record<string, BibCitationEntry> {
  const out: Record<string, BibCitationEntry> = {};
  const entryRe = /@([A-Za-z]+)\s*\{\s*([^,\s]+)\s*,([\s\S]*?)\n\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = entryRe.exec(bibText)) !== null) {
    const type = m[1].toLowerCase();
    if (type === 'comment' || type === 'preamble' || type === 'string') continue;
    const key = m[2].trim();
    const body = m[3];
    const readField = (name: string): string => {
      const fm = body.match(new RegExp(`\\b${name}\\s*=\\s*(?:\\{([^{}]*(?:\\{[^{}]*\\}[^{}]*)*)\\}|"([^"]*)")`, 'i'));
      return (fm?.[1] || fm?.[2] || '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
    };
    const author = readField('author');
    const title = readField('title');
    const year = readField('year');
    const venue = readField('journal') || readField('booktitle') || readField('publisher') || '';
    const firstAuthor = author.split(/\s+and\s+/i)[0] || '';
    const surname = firstAuthor.includes(',')
      ? firstAuthor.split(',')[0].trim()
      : firstAuthor.split(/\s+/).pop() || key;
    const shortAuthor = /\s+and\s+/i.test(author) ? `${surname} et al.` : surname;

    out[key] = {
      key,
      type,
      author,
      shortAuthor,
      title,
      year,
      venue,
      sourceFile,
    };
  }
  return out;
}

/**
 * Build a physical multi-file `.tex` project graph (NEVER concatenates files into a virtual string!).
 * Safely tracks `\input`, `\include`, `\subfile`, `\graphicspath`, and `\bibliography` / `\addbibresource`.
 */
export function buildTexProjectGraph(workspaceRoot: string, activeTexAbsPath?: string): TexProjectGraph {
  const absRoot = path.resolve(workspaceRoot);
  const rootAbs = resolveTexRootFile(absRoot, activeTexAbsPath);
  const files: TexProjectFileNode[] = [];
  const edges: TexIncludeEdge[] = [];
  const graphicsPaths: string[] = [];
  const bibFiles: string[] = [];
  const bibliography: Record<string, BibCitationEntry> = {};

  if (!rootAbs || !fs.existsSync(rootAbs)) {
    return {
      workspaceRoot: absRoot,
      rootTexRelPath: null,
      files,
      edges,
      graphicsPaths,
      bibFiles,
      bibliography,
    };
  }

  const rootDir = path.dirname(rootAbs);
  const rootRel = normalizeRelPath(absRoot, rootAbs);
  const visited = new Set<string>();

  const tryResolveTexChild = (rawTarget: string, fromDir: string): string | null => {
    const cleaned = rawTarget.trim().replace(/^["']|["']$/g, '');
    // Reject shell-escape pipes like \input{|"cmd"} strictly!
    if (!cleaned || cleaned.startsWith('|')) return null;
    const candidates = [
      path.resolve(rootDir, cleaned),
      path.resolve(rootDir, `${cleaned}.tex`),
      path.resolve(fromDir, cleaned),
      path.resolve(fromDir, `${cleaned}.tex`),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c) && fs.statSync(c).isFile() && isInsideWorkspace(absRoot, c)) {
        return c;
      }
    }
    return null;
  };

  const tryResolveBib = (rawTarget: string, fromDir: string): string | null => {
    const cleaned = rawTarget.trim().replace(/^["']|["']$/g, '');
    if (!cleaned) return null;
    const candidates = [
      path.resolve(rootDir, cleaned),
      path.resolve(rootDir, `${cleaned}.bib`),
      path.resolve(fromDir, cleaned),
      path.resolve(fromDir, `${cleaned}.bib`),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c) && fs.statSync(c).isFile() && isInsideWorkspace(absRoot, c)) {
        return c;
      }
    }
    return null;
  };

  const visitTex = (
    texAbs: string,
    kind: TexProjectFileNode['kind'],
    includedFrom?: string,
    includeLine?: number,
  ) => {
    const canonical = path.resolve(texAbs);
    const key = canonical.toLowerCase();
    if (visited.has(key)) return;
    visited.add(key);

    const relPath = normalizeRelPath(absRoot, canonical);
    files.push({
      relPath,
      kind,
      ...(includedFrom ? { includedFrom } : {}),
      ...(includeLine ? { includeLine } : {}),
    });

    let content = '';
    try {
      content = fs.readFileSync(canonical, 'utf8');
    } catch {
      return;
    }

    for (const gp of parseGraphicsPaths(content)) {
      if (!graphicsPaths.includes(gp)) graphicsPaths.push(gp);
    }

    const lines = content.split(/\r?\n/);
    const curDir = path.dirname(canonical);
    let inVerbatim = false;

    for (let i = 0; i < lines.length; i++) {
      const code = stripLatexLineComment(lines[i]);
      if (/\\begin\{(?:verbatim|lstlisting|minted)\}/.test(code)) inVerbatim = true;
      if (/\\end\{(?:verbatim|lstlisting|minted)\}/.test(code)) {
        inVerbatim = false;
        continue;
      }
      if (inVerbatim || !code.trim()) continue;

      // \input{...}, \include{...}, \subfile{...}
      const incRe = /\\(input|include|subfile)\s*\{([^}\n]+)\}/g;
      let im: RegExpExecArray | null;
      while ((im = incRe.exec(code)) !== null) {
        const incKind = im[1] as 'input' | 'include' | 'subfile';
        const target = tryResolveTexChild(im[2], curDir);
        if (target) {
          const toRel = normalizeRelPath(absRoot, target);
          edges.push({ fromRelPath: relPath, toRelPath: toRel, kind: incKind, line: i + 1 });
          visitTex(target, incKind, relPath, i + 1);
        }
      }

      // \bibliography{a,b} or \addbibresource{refs.bib}
      const bibRe = /\\(?:bibliography|addbibresource)(?:\[[^\]]*\])?\s*\{([^}\n]+)\}/g;
      let bm: RegExpExecArray | null;
      while ((bm = bibRe.exec(code)) !== null) {
        for (const piece of bm[1].split(',')) {
          const bibAbs = tryResolveBib(piece, curDir);
          if (bibAbs) {
            const bibRel = normalizeRelPath(absRoot, bibAbs);
            if (!bibFiles.includes(bibRel)) {
              bibFiles.push(bibRel);
              try {
                Object.assign(bibliography, parseBibFileContent(fs.readFileSync(bibAbs, 'utf8'), bibRel));
              } catch {
                // ignore
              }
            }
          }
        }
      }
    }
  };

  visitTex(rootAbs, 'root');

  return {
    workspaceRoot: absRoot,
    rootTexRelPath: rootRel,
    files,
    edges,
    graphicsPaths,
    bibFiles,
    bibliography,
  };
}

/**
 * Resolve all `\includegraphics[...]{...}` occurrences in a `.tex` file,
 * honoring `\graphicspath` and LaTeX's omitted-extension lookup (`.pdf`, `.png`, `.jpg`, ...).
 */
export function extractTexFigures(
  texContent: string,
  texAbsPath: string,
  workspaceRoot: string,
  graphicsPaths: string[] = [],
  texRootAbsPath?: string,
): TexFigureRef[] {
  const absRoot = path.resolve(workspaceRoot);
  const texDir = path.dirname(path.resolve(texAbsPath));
  const rootDir = texRootAbsPath ? path.dirname(path.resolve(texRootAbsPath)) : texDir;
  const searchDirs = [
    rootDir,
    texDir,
    ...graphicsPaths.map((gp) => path.resolve(rootDir, gp)),
    ...graphicsPaths.map((gp) => path.resolve(texDir, gp)),
    path.join(rootDir, 'figures'),
    path.join(rootDir, 'figs'),
    path.join(rootDir, 'images'),
  ];

  const resolveGraphic = (rawSrc: string): string | null => {
    const cleaned = rawSrc.trim().replace(/^["']|["']$/g, '');
    if (!cleaned) return null;
    const hasExt = Boolean(path.extname(cleaned));
    for (const dir of searchDirs) {
      const cands = hasExt
        ? [path.resolve(dir, cleaned)]
        : FIGURE_EXTS.map((ext) => path.resolve(dir, `${cleaned}${ext}`));
      for (const c of cands) {
        if (fs.existsSync(c) && fs.statSync(c).isFile() && isInsideWorkspace(absRoot, c)) {
          return c;
        }
      }
    }
    return null;
  };

  const results: TexFigureRef[] = [];
  const lines = texContent.split(/\r?\n/);
  let offset = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const code = stripLatexLineComment(rawLine);
    const re = /\\includegraphics(?:\[([^\]]*)\])?\s*\{([^}\n]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code)) !== null) {
      const opts = m[1] || '';
      const pageM = opts.match(/\bpage\s*=\s*(\d+)/i);
      const page = pageM ? Math.max(1, Number(pageM[1])) : undefined;
      const rawSrc = m[2].trim();
      const resolvedAbs = resolveGraphic(rawSrc);
      const ext = path.extname(resolvedAbs || rawSrc).toLowerCase();
      results.push({
        rawSrc,
        resolvedRelPath: resolvedAbs ? normalizeRelPath(absRoot, resolvedAbs) : null,
        resolvedAbsPath: resolvedAbs,
        line: i + 1,
        startOffset: offset + m.index,
        endOffset: offset + m.index + m[0].length,
        ext,
        isVectorPdf: ext === '.pdf',
        ...(page ? { page } : {}),
      });
    }
    offset += rawLine.length + 1;
  }

  return results;
}

/**
 * Extract Markdown or LaTeX section outline headings cleanly.
 */
export function extractSectionHeadingAtLine(content: string, oneBasedLine: number, format: DocumentFormat): string {
  const lines = content.split(/\r?\n/);
  const limit = Math.min(lines.length, Math.max(1, oneBasedLine));
  let latest = '';
  for (let i = 0; i < limit; i++) {
    const line = format === 'latex' ? stripLatexLineComment(lines[i]).trim() : lines[i].trim();
    if (format === 'latex') {
      const lm = line.match(/^\\(?:chapter|section|subsection|subsubsection|paragraph)\*?(?:\[[^\]]*\])?\{([^}]+)\}/);
      if (lm) latest = lm[1].trim();
    } else {
      const mm = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
      if (mm) latest = mm[1].trim();
    }
  }
  return latest;
}
