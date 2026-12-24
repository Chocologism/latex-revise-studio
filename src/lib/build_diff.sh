#!/usr/bin/env bash
# Deterministic LaTeX compilation, log verification, and latexdiff builder for LaTeX Revise Studio.
# - Supports both repo-root (`main.tex`) and nested (`source/main.tex`) manuscript layouts cleanly
# - Compiles clean PDF from the isolated worktree and checks .log for errors & undefined refs/citations (??/[?])
# - Auto-resolves latexdiff (PATH, Homebrew TeX Live latexdiff.pl, or /Library/TeX/texbin/latexdiff)
# - Generates red/blue Diff PDF from <base_commit> -> current worktree; falls back gracefully to git diff patch on macro failure

set -euo pipefail

REPO=""
BASE_COMMIT=""
BASE_OVERLAY=""
TARGET_OVERLAY=""
MAIN_TEX="main.tex"
OUT_DIR=""
TAG="R1.1"
ENGINE="pdflatex"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --base) BASE_COMMIT="$2"; shift 2 ;;
    --base-overlay) BASE_OVERLAY="$2"; shift 2 ;;
    --target-overlay) TARGET_OVERLAY="$2"; shift 2 ;;
    --main) MAIN_TEX="$2"; shift 2 ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    --tag) TAG="$2"; shift 2 ;;
    --engine) ENGINE="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$REPO" || -z "$BASE_COMMIT" || -z "$OUT_DIR" ]]; then
  echo "Usage: $0 --repo <worktree_path> --base <base_commit> --main <source/main.tex|main.tex> --out <output_dir> --tag <R1.1> [--engine pdflatex|xelatex|lualatex]" >&2
  exit 2
fi

REPO="$(cd "$REPO" && pwd)"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

if [[ ! -f "$REPO/$MAIN_TEX" ]]; then
  # Auto-fallback to source/<MAIN_TEX> when repo follows mirrored source/ layout
  if [[ -f "$REPO/source/$MAIN_TEX" ]]; then
    MAIN_TEX="source/$MAIN_TEX"
  else
    echo "ERROR: main TeX file not found: $REPO/$MAIN_TEX" >&2
    exit 1
  fi
fi

TEX_SUBDIR="$(dirname "$MAIN_TEX")"
MAIN_FILENAME="$(basename "$MAIN_TEX")"
MAIN_BASE="${MAIN_FILENAME%.tex}"
TEX_WORK_DIR="$REPO"
if [[ "$TEX_SUBDIR" != "." ]]; then
  TEX_WORK_DIR="$REPO/$TEX_SUBDIR"
fi

ENGINE_FLAG="-pdf"
case "$ENGINE" in
  pdflatex) ENGINE_FLAG="-pdf" ;;
  xelatex) ENGINE_FLAG="-xelatex" ;;
  lualatex) ENGINE_FLAG="-lualatex" ;;
  *) echo "Unsupported engine: $ENGINE" >&2; exit 2 ;;
esac

resolve_latexdiff() {
  if command -v latexdiff >/dev/null 2>&1; then
    command -v latexdiff
    return 0
  fi
  if [[ -x "/opt/homebrew/opt/texlive/share/texmf-dist/scripts/latexdiff/latexdiff.pl" ]]; then
    echo "/opt/homebrew/opt/texlive/share/texmf-dist/scripts/latexdiff/latexdiff.pl"
    return 0
  fi
  local found
  found=$(ls -1 /opt/homebrew/Cellar/texlive/*/share/texmf-dist/scripts/latexdiff/latexdiff.pl 2>/dev/null | tail -n 1 || true)
  if [[ -n "$found" && -x "$found" ]]; then
    echo "$found"
    return 0
  fi
  if [[ -x "/Library/TeX/texbin/latexdiff" ]]; then
    echo "/Library/TeX/texbin/latexdiff"
    return 0
  fi
  return 1
}

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/latex-revise-studio.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

CLEAN_BUILD="$TMP_DIR/clean_build"
mkdir -p "$CLEAN_BUILD"

echo "==> [1/3] Compiling clean PDF via latexmk ($ENGINE) in $TEX_WORK_DIR ($MAIN_FILENAME)..."
set +e
(
  cd "$TEX_WORK_DIR"
  latexmk "$ENGINE_FLAG" -interaction=nonstopmode -halt-on-error -outdir="$CLEAN_BUILD" "$MAIN_FILENAME" \
    >"$TMP_DIR/clean_latexmk.stdout" 2>&1
)
CLEAN_RC=$?
set -e

CLEAN_LOG="$CLEAN_BUILD/$MAIN_BASE.log"
CLEAN_PDF="$CLEAN_BUILD/$MAIN_BASE.pdf"

if [[ $CLEAN_RC -ne 0 || ! -f "$CLEAN_PDF" ]]; then
  echo "CLEAN_BUILD_STATUS=FAILED (exit=$CLEAN_RC)"
  tail -n 60 "$TMP_DIR/clean_latexmk.stdout" || true
  exit 1
fi

cp "$CLEAN_PDF" "$OUT_DIR/${TAG}_clean.pdf"

UNDEF_REFS=0
UNDEF_CITES=0
LATEX_ERRS=0
if [[ -f "$CLEAN_LOG" ]]; then
  UNDEF_REFS=$(grep -cE "LaTeX Warning: Reference .* undefined|There were undefined references" "$CLEAN_LOG" || true)
  UNDEF_CITES=$(grep -cE "LaTeX Warning: Citation .* undefined|There were undefined citations" "$CLEAN_LOG" || true)
  LATEX_ERRS=$(grep -cE "^! " "$CLEAN_LOG" || true)
fi

echo "CLEAN_BUILD_STATUS=PASS"
echo "CLEAN_PDF=$OUT_DIR/${TAG}_clean.pdf"
echo "CLEAN_LOG_ERRORS=$LATEX_ERRS"
echo "CLEAN_UNDEF_REFS=$UNDEF_REFS"
echo "CLEAN_UNDEF_CITES=$UNDEF_CITES"

if [[ "$UNDEF_REFS" -gt 0 || "$UNDEF_CITES" -gt 0 ]]; then
  echo "--- Undefined ref/citation lines ---"
  grep -E "LaTeX Warning: (Reference|Citation) .* undefined" "$CLEAN_LOG" | head -n 30 || true
fi

echo "==> [2/3] Generating latexdiff from $BASE_COMMIT -> current worktree..."
LATEXDIFF_BIN="$(resolve_latexdiff || true)"
DIFF_STATUS="FALLBACK"

if [[ -z "$LATEXDIFF_BIN" ]]; then
  echo "DIFF_NOTE=latexdiff_binary_not_found"
else
  OLD_REPO="$TMP_DIR/old_repo"
  DIFF_WORK="$TMP_DIR/diff_work"
  DIFF_BUILD="$TMP_DIR/diff_build"
  mkdir -p "$OLD_REPO" "$DIFF_WORK" "$DIFF_BUILD"

  git -C "$REPO" archive "$BASE_COMMIT" | tar -x -C "$OLD_REPO"
  if [[ -n "$BASE_OVERLAY" && -d "$BASE_OVERLAY" ]]; then
    rsync -a "$BASE_OVERLAY/" "$OLD_REPO/"
  fi
  # Copy current TeX working directory so relative \input, figures, .bib, and .cls resolve during diff compile
  rsync -a --exclude='.git' "$TEX_WORK_DIR/" "$DIFF_WORK/"
  if [[ -n "$TARGET_OVERLAY" && -d "$TARGET_OVERLAY" ]]; then
    if [[ "$TEX_SUBDIR" != "." && -d "$TARGET_OVERLAY/$TEX_SUBDIR" ]]; then
      rsync -a "$TARGET_OVERLAY/$TEX_SUBDIR/" "$DIFF_WORK/"
    elif [[ "$TEX_SUBDIR" == "." ]]; then
      rsync -a "$TARGET_OVERLAY/" "$DIFF_WORK/"
    fi
  fi

  OLD_MAIN_PATH="$OLD_REPO/$MAIN_TEX"
  if [[ -f "$OLD_MAIN_PATH" ]]; then
    set +e
    (
      cd "$DIFF_WORK"
      "$LATEXDIFF_BIN" --flatten --append-textcmd="abstract,bmhead" "$OLD_MAIN_PATH" "$DIFF_WORK/$MAIN_FILENAME" > "$DIFF_WORK/__diff_main.tex" 2>"$TMP_DIR/latexdiff.stderr"
    )
    LD_RC=$?
    if [[ $LD_RC -eq 0 && -s "$DIFF_WORK/__diff_main.tex" ]]; then
      (
        cd "$DIFF_WORK"
        latexmk "$ENGINE_FLAG" -interaction=nonstopmode -outdir="$DIFF_BUILD" "__diff_main.tex" \
          >"$TMP_DIR/diff_latexmk.stdout" 2>&1
      )
      DCOMP_RC=$?
      if [[ -f "$DIFF_BUILD/__diff_main.pdf" ]]; then
        cp "$DIFF_BUILD/__diff_main.pdf" "$OUT_DIR/${TAG}_diff.pdf"
        DIFF_STATUS="PASS"
        if [[ $DCOMP_RC -ne 0 ]]; then
          DIFF_STATUS="PASS_WITH_WARNINGS"
        fi
      fi
    fi
    set -e
  else
    echo "DIFF_NOTE=base_main_tex_missing_in_${BASE_COMMIT}"
  fi
fi

echo "==> [3/3] Finalizing diff output..."
if [[ "$DIFF_STATUS" == "PASS" || "$DIFF_STATUS" == "PASS_WITH_WARNINGS" ]]; then
  echo "DIFF_BUILD_STATUS=$DIFF_STATUS"
  echo "DIFF_PDF=$OUT_DIR/${TAG}_diff.pdf"
else
  git -C "$REPO" diff "$BASE_COMMIT" -- '*.tex' '*.bib' > "$OUT_DIR/${TAG}_git_diff.patch"
  echo "DIFF_BUILD_STATUS=FALLBACK_GIT_PATCH"
  echo "DIFF_PATCH=$OUT_DIR/${TAG}_git_diff.patch"
  if [[ -f "$TMP_DIR/latexdiff.stderr" ]]; then
    echo "--- latexdiff stderr (tail) ---"
    tail -n 20 "$TMP_DIR/latexdiff.stderr" || true
  fi
  if [[ -f "$TMP_DIR/diff_latexmk.stdout" ]]; then
    echo "--- diff compile log (tail) ---"
    tail -n 25 "$TMP_DIR/diff_latexmk.stdout" || true
  fi
fi
