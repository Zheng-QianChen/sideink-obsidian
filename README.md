# Sideink for Obsidian (Desktop)

Ultra-light Word-style Track Changes, zero-pollution margin comments (`.sideink/` or `_sideink/`), dedicated **AI Commenter** threads, and an isolated Read-Only Word Review Leaf rendered with Obsidian's native `MarkdownRenderer` (native MathJax, local images, wikilinks & Callouts).

## Why It Stays Fast & Store-Safe

- **Zero `innerHTML` & zero second CodeMirror 6**: Pure DOM APIs + Obsidian's built-in `MarkdownRenderer` (~45 KiB `main.js`).
- **Zero resident daemons / zero SQLite / zero open ports**: Plain atomic JSON sidecar files (`1 thread = 1 file`) with locks safely in `os.tmpdir()`.
- **Obsidian Sync & iCloud Safe**: Automatically reuses `.sideink/` if initialized by VS Code/MCP, or defaults to non-dot `_sideink/` for new Obsidian vaults.
- **Zero Theme Collisions**: All UI styles are strictly isolated under `.si-obs-*`.

## Installation

1. Download `sideink-obsidian-0.9.0.zip` from [GitHub Releases](https://github.com/Zheng-QianChen/sideink/releases).
2. Extract `main.js`, `manifest.json`, and `styles.css` into `<your-vault>/.obsidian/plugins/sideink/`.
3. Enable **Sideink** in **Settings -> Community plugins**.
