# Sideink for Obsidian (Desktop)

Word-style Track Changes, zero-pollution margin comments (`_sideink/` or `.sideink/`), AI Commenter threads, Vault-wide review overview, and a block-level Word Review View rendered with Obsidian's native `MarkdownRenderer` (native MathJax, tables, callouts, wikilinks & local images).

## Highlights (`v0.9.1`)

- **Zero Source Pollution**: Your `.md` notes stay 100% pure Markdown. Comments, proposals, baselines, and compressed checkpoints live inside `_sideink/` (default in new Obsidian vaults for Obsidian Sync compatibility) or automatically reuse `.sideink/` when shared with VS Code / Cursor / MCP.
- **Lazy Storage**: Sideink never creates `_sideink/` until you explicitly lock a baseline or add a comment. Recommended: add `_sideink` to **Settings -> Files and links -> Excluded files**.
- **Automatic Rename & Move Tracking**: Renaming or moving a note or folder in Obsidian automatically re-keys comments, proposals, baselines, and checkpoints (plus one-click orphan relinking if moved outside Obsidian).
- **Live Native Editing & Paragraph-Synced Sidebar**: Edit directly in Obsidian's native Live Preview (preserving MathJax, tables, callouts & plugins) with live red/blue Track Changes, hover/cursor inline `✓ / ✕` micro-buttons, a zero-modal inline comment composer, and a 60fps paragraph-synced (`Synced | List`) right sidebar.
- **Native Word (`.docx`) Export & Bilingual UI (`zh` / `en`)**: Zero-dependency pure-Node OOXML exporter writes real `<w:ins>`, `<w:del>`, anchored margin `word/comments.xml`, three-line tables, and embedded annotated figures — no Python required.
- **Ultra-Light & Store-Safe**: ~187 KiB `main.js`, zero `innerHTML`, zero bundled CodeMirror 6 (uses Obsidian's built-in `@codemirror/state` & `@codemirror/view` as externals), zero resident daemons, zero SQLite, zero network calls.
- **Vault-Wide Overview**: Switch between **This note** and **All files** in the right sidebar without ever scanning untouched vault notes.
- **Pure Proofread Word Review View**: 3-mode (`Markup | Final | Original`) archival paper view with collapsible Outline, Find, figure box-annotation, and paragraph-aligned margin comments.

## Installation

### From Release Assets (Manual / BRAT)

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [Release](https://github.com/Zheng-QianChen/sideink-obsidian/releases).
2. Copy them into `<your-vault>/.obsidian/plugins/sideink/`.
3. Enable **Sideink** in **Settings -> Community plugins**.

### Build From Source

```bash
npm install
npm run build
```

This bundles `src/main.ts` into `main.js` using `esbuild` with `obsidian`, `@codemirror/*`, `@lezer/*`, and Electron/Node builtins kept external.

## Ecosystem

Part of the open-source MIT [Sideink](https://github.com/Zheng-QianChen/sideink) project — works seamlessly with the **VS Code / Cursor extension** and **MCP / CLI server** (`npx -y sideink`) on the exact same sidecar protocol.
