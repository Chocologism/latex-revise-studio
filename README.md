# LaTeX Revise Studio

English | [简体中文](./README.zh-CN.md)

Wide-screen LaTeX diff review studio plugin for [Orca](https://github.com/stablyai/orca) — **100% self-contained, zero directory pollution, zero PyMuPDF hard requirement, and bilingual (EN / 简体中文) out of the box**.

Review every text edit, untracked file, and image/PDF figure change between any Git branch or commit and your manuscript baseline, inspect synced clean/diff/original PDFs side-by-side, optionally dispatch parallel or manuscript-wide AI refinements with automatic rollback snapshots, and close out locally to Git or sync safely to Overleaf and any self-hosted Overleaf CE instance.

---

## Highlights

- **Real-Time Overleaf & Overleaf CE Co-Editing (`v1.0`)**: Connect your left baseline directly to the live Overleaf / self-hosted Overleaf CE cloud manuscript via persistent Socket.IO while keeping your local working draft & AI Bot proposals on the right. See online collaborators' colored cursors (`file`, `line`, `column`) and real-time streaming edits as they type.
- **Full Dual-Column Live Manuscript View ↔ Collapsed Diff Cards (`v1.0`)**: Toggle in one click between **Diff Cards** (focused review) and **Full Dual-Column View** (complete side-by-side manuscript with live collaborator cursor carets, purple cloud-edit gutter tags, inline word diffs, and per-paragraph actions). Includes sentence-level word alignment for 2,000+ character single-line LaTeX paragraphs and a visual **`Hide %`** comment folder that safely preserves `\%` percents and `\url{%20}`.
- **Per-Block Surgical ShareJS OT Push & 5s Idle Auto-Absorb (`v1.0`)**: Click **Accept & Push** on any single block (or multi-selected subset) to push *only* that block's minimal character-level ShareJS OT ops to Overleaf in ~200 ms — leaving unreviewed local edits untouched and preserving online comment anchors. Incoming cloud edits on untouched local paragraphs auto-absorb cleanly after 5 seconds of idle typing, while concurrent same-paragraph edits surface one-click `[Push Local]` / `[Use Cloud]` / `[Bot Merge]` controls.
- **Single-Branch Linear Milestone Timeline (`M → M+1`) & 4-Actor Provenance (`v1.0`)**: Work directly on `main` with linear milestone tags (no multi-branch worktree sprawl required, while remaining backward-compatible with worktrees). Click any milestone `M` on the top timeline strip to inspect **`M → M+1`** increments with `◀ Prev / Next ▶` stepping and filter changes by real-name **`☁️ Cloud Collaborator`**, **`🤖 AI Bot`**, **`✍️ Manual Edit`**, or **`🔀 Merged`**.

- **Zero-Config Discovery + Explicit Local Binding**: Automatically discovers LaTeX Git projects and worktrees open in Orca, plus lets you bind any local paper folder or parent scan directory directly from the sidebar. Non-Git folders are detected and can be initialized with a clean Git baseline in one click.
- **Zero Directory Pollution (Standard OS Cache)**: Sessions, compiled PDFs, AI proposal receipts, and temp caches live strictly inside your OS cache directory (`~/Library/Caches/latex-revise-studio` on macOS, `~/.cache/latex-revise-studio` on Linux, `%LOCALAPPDATA%\latex-revise-studio\Cache` on Windows) — never dirtying your paper folder, cloud sync drives (iCloud/Dropbox/OneDrive), or arXiv submission archives. Built-in auto-pruning, **Open/Clear Cache**, and **Export PDF** controls included.
- **Author-Controlled Pass Checkpoints & Round Closeout**: Bots edit files only and never commit or bump pass/round numbers behind your back. Open **Pass / Round** on the compare bar to **Checkpoint Pass** (commits & tags `revise-pass/<branch>/<N>` and switches to a focused **Current Pass** baseline showing only newer edits while preserving every accepted decision in the durable branch ledger) or **Finish Round** (merges cleanly into `main`, tags `revise-round/<branch>-final`, and optionally spins up a clean next-round worktree like `revise/R2`).
- **Zero-Omission Multi-Branch & Arbitrary A → B Stage Comparison**: Compare **Current Pass** (`last-pass`), `merge-base(main)`, latest `main`, the read-only online mirror, past pass checkpoints, or any custom Git ref against either a live worktree or any historical pass/commit/online mirror in read-only mode (including one-click **Pass diff** increments like `#4 → #5`) without ever overwriting live review decisions. Captures tracked edits, deletions, renames, untracked new files, and external edits live — auto-reopening previously kept blocks if modified externally.
- **First-Class Figure & Vector PDF Diffs (No PyMuPDF Required)**: Inspect PNG, JPG, SVG, WebP, GIF, and vector PDF figure changes in **Side-by-Side**, **Swipe**, and **Pixel Diff** modes rendered directly via bundled PDF.js and browser Canvas, with `\includegraphics` reference lookup and lossless revert/restore.
- **Synced Continuous PDF Preview & Auto-Detected TeX Engine**: Built-in offline PDF.js viewer (Original / Diff / Clean) with chunked loading, warm-tint toggle, hunk-to-PDF navigation, **Export PDF**, and automatic `pdflatex` / `xelatex` / `lualatex` engine selection (auto-detects CJK/fontspec and `% !TEX program`).
- **Optional AI Refinement with Strict Separation of Concerns**: Auto-detects **Orca Bots**, **Claude Code CLI**, or **Codex CLI**, and degrades gracefully to a pure Diff/PDF studio when no AI is configured. Parallel per-hunk proposals stay strictly read-only until applied; manuscript-wide, batch, and figure dispatches auto-capture hidden Git snapshots under `refs/revise-studio/snapshots/*` for one-click lossless rollback.
- **Self-Contained Lossless Overleaf & Overleaf CE Sync (Read-Only Mirror + Safe 3-Way Merge)**: Overleaf-first with automatic host registration for any self-hosted Overleaf CE / ShareLaTeX URL (`https://<your-host>/project/<id>`). Credentials default to Orca's OS Keyring encrypted secrets; online pulls write strictly into a read-only Git mirror (`refs/revise-studio/remote-sync`) and **never silently mutate `main`**. When online edits arrive, a neutral top banner lets you preview the exact online text & figure diff read-only and safely 3-way merge them into your current revision branch (with automatic rollback snapshot + pass checkpoint tag, zero forced round reset). Existing `.tex`/`.bib` text files push via **surgical ShareJS / Socket.IO Operational Transformation (`applyOtUpdate`)** — preserving online inline review comment anchors in place and failing closed without destructive whole-file `/upload` overwrite — while new files and binary figures upload incrementally via CSRF-protected `/upload`.
- **Bilingual UI + First-Run Onboarding + Environment Check**: Follows Orca's locale automatically (English / 简体中文) with manual override, includes a 3-step welcome card for first-time users, and provides a collapsible Environment Check drawer for `git`, `latexmk`, `latexdiff`, AI engines, Python 3, and optional `pymupdf`.

---

## Installation

### From GitHub via Orca CLI

```bash
orca plugin install Chocologism/latex-revise-studio
```

Because `LaTeX Revise Studio` runs a local `trusted-worker` (for Git diffing, LaTeX compilation, and local file operations), Orca prints a consent fingerprint on first install. Review the requested permissions and approve:

```bash
orca plugin install Chocologism/latex-revise-studio --approve <fingerprint>
```

### From Orca Desktop UI

Open **Settings → Plugins → Install from GitHub**, enter `Chocologism/latex-revise-studio`, and approve the permissions prompt.

---

## Prerequisites

- **Orca** `>= 1.4.291`
- **Git** (core requirement; non-Git paper folders can be initialized in one click from the sidebar)
- **Optional — Local PDF compilation**: TeX Live / MacTeX (`latexmk` + `latexdiff`)
- **Optional — AI refinement**: At least one **Orca Bot**, or local **Claude Code CLI** (`claude`) / **Codex CLI** (`codex`). Without AI, the studio works completely as a pure Diff/Figure/PDF review tool.
- **Optional — Online Overleaf / Overleaf CE sync**: Python 3 standard library only (zero pip packages needed)
- **Optional — SyncTeX accelerator**: `python3 -m pip install pymupdf` (accelerates word-level bounding-box PDF highlights; without it, bundled PDF.js handles PDF viewing, figure rendering, and text search automatically)

---

## Usage

1. Open the **LaTeX Revise Studio** panel in Orca's right sidebar.
2. Any LaTeX Git project or worktree already open in Orca appears automatically — or click **Add Local Folder** (folder picker or path paste) to bind a paper or parent directory.
3. Select a branch and click **Open Wide Studio**.
4. Review text hunks (`A` keep, `R` revert, `E` inline edit, `C` ask AI) and figure diffs (Side-by-Side / Swipe / Pixel Diff).
5. Click **Compile PDF** to build Clean + red/blue Diff PDFs (stored cleanly in OS cache; use the toolbar download icon to **Export PDF** anywhere).
6. Use the comparison bar to open **Pass / Round** (checkpoint the current refinement pass, or close out & merge into `main` to start the next round), or open **Overleaf Sync** to bind any Overleaf / Overleaf CE project URL with encrypted Keyring credentials and pull-before-push protection.

---

## Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `J` / `K` | Next / previous change block |
| `A` | Keep current block and advance |
| `R` | Revert current block to baseline |
| `E` | Inline-edit revised block (split view) |
| `C` | Open AI refinement composer (supports `@Bot` mentions) |
| `⌘↵` / `Ctrl+↵` | Dispatch refinement instruction |
| `P` | Locate current block in the PDF preview |
| `G` | Toggle floating global AI command bar |
| `Esc` | Close active composer, modal, or popover |

---

## Progressive-Disclosure Modification Rationales

Every text diff card and figure change card supports a collapsible rationale bar backed by three automatic layers:

1. **Optional Markdown Changelog (per branch or in-repo)** — Auto-detects `REVISION_CHANGELOG.md`, `CHANGELOG_REVISION.md`, or `.latex-revise/changelog.md` inside the repository, or click **Changelog** on the compare bar to bind any external `.md` file or multi-pass changelog folder for the current branch (merged chronologically across passes, including delta tables for `.tex` spans and replaced figures).
2. **Applied Studio AI Rationales** — AI proposals applied inside the studio automatically persist their rationale and prompt history on the corresponding card.
3. **Git Commit Fallback** — Changes not covered by a changelog (or committed after the latest changelog snapshot) automatically display their matching `base..HEAD` Git commit message.

Minimal `REVISION_CHANGELOG.md` table format (3–6 columns, English or Chinese headers supported):

```markdown
| ID | Location | Summary / Rationale |
| :--- | :--- | :--- |
| `C01` | `main.tex:L42-48` | Clarify radial scaling factor in response to Reviewer 1 |
| `C02` | `figures/fig2.pdf` | Replace Fig. 2 with wide-field inset panel |
```

---

## Settings

Configured in **Orca Settings → Plugins → LaTeX Revise Studio** (most can also be switched directly from the sidebar):

| Setting | Default | Description |
| :--- | :--- | :--- |
| `language` | `auto` | `auto` (follow Orca locale), `en`, or `zh-CN` |
| `runnerMode` | `auto` | `auto` (Orca Bot → Claude CLI → Codex CLI → pure Diff), `orca-bot`, `claude`, `codex`, or `none` |
| `botNameOrId` | `""` | Optional preferred Orca Bot name or UUID (blank auto-selects or lets you pick in the panel) |
| `maxConcurrency` | `3` | Max concurrent background AI refinement jobs (`1–6`) |
| `botWaitTimeoutMinutes` | `60` | Max minutes to wait for an Orca Bot job (`0` = no limit, wait until finished or cancelled) |
| `latexEngine` | `auto` | `auto` (detects `xelatex` for CJK/fontspec, `lualatex` for LuaTeX, else `pdflatex`), or force an engine |

---

## Permissions

Declared in [`orca-plugin.json`](./orca-plugin.json):

- `workspace:read` — Discover open Orca projects and workspaces containing LaTeX Git repositories.
- `workspace:write` — Open source `.tex` files and switch workspaces when requested.
- `storage:own` — Persist bound local folders, job history, and non-secret platform metadata.
- `settings:own` — Read and update plugin preferences.
- `secrets:own` — Store online LaTeX platform cookies encrypted in the OS Keyring (never written to paper repos or logs).
- `notifications:show` — Notify when background AI refinements finish or need attention.

---

## Development

```bash
# Validate manifest and capabilities
orca plugin validate .

# Run UI scenario and custom editor checks
orca plugin check .

# Run the full test suite (67 tests across 13 files)
LATEX_REVISE_STUDIO_SKIP_CLI_OPEN=1 orca plugin test .

# Load locally in Orca dev mode
orca plugin dev load .
```

---

## Third-Party Attributions

Bundles offline frontend assets so the isolated editor frame requires zero external network requests:

- [KaTeX](https://katex.org/) — MIT License
- [PDF.js](https://mozilla.github.io/pdf.js/) — Apache-2.0 License
- [Lucide Icons](https://lucide.dev/) — ISC License

---

## License

[MIT](./LICENSE) © 2026 Chocologism
