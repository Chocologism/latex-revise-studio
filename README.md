# LaTeX Revise Studio

English | [简体中文](./README.zh-CN.md)

A wide-screen LaTeX revision review studio plugin for [Orca](https://github.com/stablyai/orca). Compare any Git branch or worktree against `main`, inspect word-level LaTeX diffs and vector figure changes side by side with synced PDF previews, refine passages in parallel via Orca Bots / Claude Code / Codex with automatic rollback snapshots, and safely push verified revisions back to Overleaf, CSTCloud LaTeX, or USTC LaTeX.

---

## Highlights

- **Multi-branch, zero-omission Git diffing**
  - Groups all branches and worktrees per LaTeX repository (no rigid folder naming required).
  - Defaults to `merge-base(main, target) → working tree` so upstream commits on `main` never masquerade as deletions, with a custom popover switcher to compare against latest `main`, changelog `Base Commit`, any local branch, or an arbitrary commit SHA.
  - Captures tracked edits, deletions, renames, **untracked new files**, figure assets, and other non-ignored files while filtering TeX build noise (`*.aux`, `*.log`, `*.synctex.gz`, compiled main PDF).
  - Read-only diff preview for normal local branches with one-click isolated Git worktree creation.
  - Background watcher automatically syncs external/chat edits into open review tabs and reopens previously accepted hunks when modified again.

- **First-class image & vector PDF figure diffs**
  - Renders `.pdf` (vector figures via PyMuPDF), `.png`, `.jpg`, `.svg`, `.eps`, and `.webp` directly in the review stream.
  - Three comparison modes: **Side-by-Side**, interactive **Swipe Slider**, and **Pixel Diff** highlight overlay with changed-pixel percentage.
  - Automatically locates `\includegraphics` references in `.tex` sources, supports lossless revert/restore of binary figures, and allows dispatching figure revisions directly to Bots.

- **LaTeX-aware prose & synced PDF preview**
  - Offline KaTeX rendering for inline/display math inside prose diffs and editorial notes, plus inline & split diff views and direct in-place `.tex` editing.
  - Continuous PDF.js viewer for **Original** (compiled with SyncTeX + highlighted collaborator comments), **Diff** (`latexdiff`), and **Clean** builds—strictly **manual-compile** with clear branch/staleness indicators.

- **Dual-track Bot collaboration with hidden Git snapshots**
  - **Per-hunk parallel proposals**: dispatch multiple non-blocking refinements on the same `.tex` file concurrently (read-only proposal JSONs applied safely bottom-to-top).
  - **Global & batch prompt bar**: select multiple text hunks and/or figures (or write a paper-wide instruction), `@mention` collaborator Bots across local or paired Orca servers, and bind every prompt strictly to the active branch/worktree.
  - **Hidden pre-dispatch snapshots**: captures tracked, untracked, and binary worktree state under `refs/revise-studio/snapshots/*` (zero pollution to branch `git log`) with one-click rollback.

- **Local Git closeout & conflict-guarded online LaTeX sync**
  - Optional user-triggered actions to commit the worktree locally, merge cleanly into `main` (auto-aborting on conflict), or sync back to **Overleaf**, **CSTCloud LaTeX (`latex.cstcloud.cn`)**, **USTC LaTeX (`latex.ustc.edu.cn`)**, or custom self-hosted Overleaf/ShareLaTeX instances.
  - **Mandatory pre-push guard**: performs a single-project read-only pull first and blocks pushing if concurrent collaborator edits or new open comments are detected.
  - **Isolated credentials**: platform-level cookies are stored exclusively in Orca's encrypted secrets store (`secrets:own`) or local `chmod 600` cookie files—never inside paper repositories, `.revise-review.json`, or logs.

---

## Installation

### Via Orca CLI

```sh
orca plugin install Chocologism/latex-revise-studio
```

Because this is a `trusted-worker` plugin, Orca will print the requested permissions and an approval fingerprint on first run. Re-run with the printed fingerprint to approve and enable:

```sh
orca plugin install Chocologism/latex-revise-studio --approve <fingerprint>
```

### Via Orca UI

1. Open **Orca** → **Settings → Plugins**.
2. Install from Git repository: `https://github.com/Chocologism/latex-revise-studio.git`.
3. Review the requested permissions and approve.

### Prerequisites

- **Orca** `>= 1.4.291`
- **Git** (for worktree/branch diffing and hidden snapshots)
- **Python 3** with **PyMuPDF** (`pip install pymupdf`) for PDF text search, SyncTeX comment anchoring, and vector PDF figure rendering/pixel-diff
- **TeX Live / MacTeX** (`latexmk`, `latexdiff`, `synctex`) for manual Clean / Diff / Original PDF compilation

---

## Usage

1. Open the **LaTeX 审阅台** panel in Orca's right sidebar—it automatically discovers LaTeX Git repositories from open Orca workspaces and your configured `manuscriptsRoot`.
2. Select any paper branch or worktree and click **打开审阅台** (or run the command `latex-revise-studio.openReview`).
3. Use the top comparison bar to switch the baseline (`merge-base`, latest `main`, changelog base, or custom commit) and target branch/worktree at any time.
4. Review text hunks and image cards, edit inline, dispatch per-hunk or batched Bot refinements, compile PDFs manually when ready, and use the closeout toolbar (**提交** / **合入 main** / **同步线上**) when finished.

### Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `J` / `K` | Next / previous hunk |
| `A` | Accept focused hunk and jump to next pending |
| `R` | Revert focused hunk (or restore if reverted) |
| `C` | Open comment composer for focused hunk |
| `E` | Edit revised text inline (switches to split view) |
| `⌘↵` / `Ctrl+↵` | Send comment or global/batch instruction |
| `P` | Locate focused hunk in synced PDF viewer |
| `Esc` | Close active editor, composer, popover, or modal |
| `?` | Toggle shortcuts help |

---

## Settings

Configure in **Orca → Settings → Plugins → LaTeX Revise Studio**:

| Key | Default | Description |
| :--- | :--- | :--- |
| `botNameOrId` | `""` | Orca Bot name or UUID for refinement dispatch (leave blank to pick the first available Bot). |
| `runnerMode` | `"orca-bot"` | Execution backend: `orca-bot` (parallel multi-chat), `claude` (`claude -p`), or `codex` (`codex exec`). |
| `maxConcurrency` | `3` | Maximum concurrent background refinement tasks (`1`–`6`). |
| `manuscriptsRoot` | `""` | Additional root directory to scan for LaTeX Git repositories and worktrees. |
| `syncPullScript` | `""` | Optional path to an existing single-project read-only pull script used during pre-push checks. |
| `cstcloudConfigPath` | `""` | Optional path to a `cstcloud_papers.json` config file for automatic project URL and cookie path detection. |

---

## Permissions

Declared in [`orca-plugin.json`](./orca-plugin.json) (`execution: "trusted-worker"`):

- `workspace:read` / `workspace:write` — discover open workspaces, open `.revise-review.json` in the wide custom editor, and jump to `.tex` source files.
- `storage:own` — persist refinement job queues, draft comments, and non-sensitive platform/project bindings.
- `settings:own` — read plugin settings.
- `secrets:own` — encrypt inline platform cookies at rest using Orca's OS keyring-backed secrets store.
- `notifications:show` — notify when background Bot refinements finish or fail.

---

## Development

Orca transpiles TypeScript directly when loading the plugin folder—no separate build step is required.

```sh
# Validate manifest & capabilities
orca plugin validate .

# Render sidebar scenarios & statically verify custom editor assets
orca plugin check .

# Run full Node test suite
orca plugin test .

# Load this folder in live development mode with auto-reload
orca plugin dev watch .
```

---

## Third-Party Attributions

The custom editor bundles offline copies of:

- [KaTeX](https://katex.org/) — MIT License
- [PDF.js](https://mozilla.github.io/pdf.js/) — Apache-2.0 License
- [Lucide Icons](https://lucide.dev/) (inline SVG paths) — ISC License

## License

[MIT](./LICENSE)
