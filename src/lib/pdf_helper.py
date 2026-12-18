#!/usr/bin/env python3
"""Read-only PDF inspection, page rendering, and latexdiff-aware bounding-box search helper."""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import sys

import pymupdf as fitz


def clean_latex_for_search(raw: str) -> str:
    s = re.sub(r"(?<!\\)%.*$", " ", raw, flags=re.MULTILINE)
    s = re.sub(
        r"\\begin\{(?:equation|align|eqnarray|gather|multline)\*?\}[\s\S]*?\\end\{(?:equation|align|eqnarray|gather|multline)\*?\}",
        " ",
        s,
    )
    s = re.sub(
        r"\\begin\{(?:equation|align|eqnarray|gather|multline)\*?\}[\s\S]*$",
        " ",
        s,
    )
    s = re.sub(
        r"\\(?:cite[a-zA-Z]*|ref|eqref|label|autoref|cref)(?:\[[^\]]*\])?\{[^{}]*\}",
        " ",
        s,
    )
    s = re.sub(
        r"\\(?:textbf|textit|emph|mathrm|rm|text|abstract|bmhead|section|subsection|caption)\{([^{}]*)\}",
        r" \1 ",
        s,
    )
    s = re.sub(r"\$[^$\n]+\$", " ", s)
    s = re.sub(r"\\[a-zA-Z@]+\*?", " ", s)
    s = re.sub(r"[${}\\]", " ", s)
    s = s.replace("~", " ").replace("--", " ")
    return re.sub(r"\s+", " ", s).strip()


def normalize_token(tok: str) -> str:
    # Strip ulem wavy-underline colon glyphs (latexdiff \DIFadd artifacts) and punctuation
    t = tok.strip(":~`'\"").lower()
    t = re.sub(r":+", "", t)
    t = re.sub(r"[^a-z0-9\-]+", "", t)
    return t.strip("-")


def tokenize_query(raw: str) -> list[str]:
    clean = clean_latex_for_search(raw)
    out: list[str] = []
    for part in re.split(r"[\s/]+", clean):
        # Also split hyphenated words so line-break hyphens match uniformly
        for sub in part.split("-"):
            t = normalize_token(sub)
            if len(t) >= 2:
                out.append(t)
    return out


def extract_clean_page_words(page: fitz.Page) -> list[tuple[str, float, float, float, float]]:
    """Extract normalized words with bounding boxes, stripping latexdiff ulem `::::` glyphs."""
    raw_words = page.get_text("words")
    cleaned: list[tuple[str, float, float, float, float]] = []
    i = 0
    n = len(raw_words)
    while i < n:
        x0, y0, x1, y1, text = (
            float(raw_words[i][0]),
            float(raw_words[i][1]),
            float(raw_words[i][2]),
            float(raw_words[i][3]),
            str(raw_words[i][4]),
        )
        # Drop pure latexdiff underline/strikethrough glyph tokens (:::::::)
        stripped = re.sub(r"[:~_]+", "", text).strip()
        if not stripped:
            i += 1
            continue

        # Handle end-of-line hyphenation (e.g. "substan-" + "tial")
        if stripped.endswith("-") and len(stripped) > 2 and i + 1 < n:
            next_text = re.sub(r"[:~_]+", "", str(raw_words[i + 1][4])).strip()
            next_y0 = float(raw_words[i + 1][1])
            if next_text and next_y0 > y0 + 2.0:
                joined = normalize_token(stripped[:-1] + next_text)
                if len(joined) >= 2:
                    cleaned.append((joined, x0, y0, x1, y1))
                    i += 2
                    continue

        for sub in stripped.split("-"):
            tok = normalize_token(sub)
            if len(tok) >= 2:
                cleaned.append((tok, x0, y0, x1, y1))
        i += 1
    return cleaned


def merge_line_rects(
    boxes: list[tuple[float, float, float, float]], pw: float, ph: float
) -> list[dict[str, float]]:
    """Merge matched word boxes on the same visual line into sleek per-line highlight rects."""
    if not boxes:
        return []
    boxes_sorted = sorted(boxes, key=lambda b: (round(b[1] / 5.0), b[0]))
    merged: list[list[float]] = []
    for x0, y0, x1, y1 in boxes_sorted:
        if (
            merged
            and abs(merged[-1][1] - y0) <= 6.0
            and abs(merged[-1][3] - y1) <= 6.0
            and x0 <= merged[-1][2] + 42.0
        ):
            merged[-1][0] = min(merged[-1][0], x0)
            merged[-1][1] = min(merged[-1][1], y0)
            merged[-1][2] = max(merged[-1][2], x1)
            merged[-1][3] = max(merged[-1][3], y1)
        else:
            merged.append([x0, y0, x1, y1])

    out: list[dict[str, float]] = []
    for x0, y0, x1, y1 in merged[:14]:
        pad_x = 2.0
        pad_y = 1.5
        out.append(
            {
                "x0": round(max(0.0, (x0 - pad_x) / pw), 5),
                "y0": round(max(0.0, (y0 - pad_y) / ph), 5),
                "x1": round(min(1.0, (x1 + pad_x) / pw), 5),
                "y1": round(min(1.0, (y1 + pad_y) / ph), 5),
            }
        )
    return out


def match_tokens_on_page(
    page_words: list[tuple[str, float, float, float, float]],
    query_tokens: list[str],
    max_gap: int = 3,
) -> list[tuple[float, float, float, float]]:
    """Find best sequential match of query_tokens in page_words allowing small gaps (for latexdiff interleaving)."""
    if len(query_tokens) < 2 or len(page_words) < 2:
        return []

    # Build sliding sub-queries (head, middle, tail) of 4..9 tokens
    q_len = len(query_tokens)
    sub_queries: list[list[str]] = []
    if q_len <= 9:
        sub_queries.append(query_tokens)
    else:
        sub_queries.append(query_tokens[:8])
        mid = q_len // 2
        sub_queries.append(query_tokens[max(0, mid - 3) : mid + 5])
        sub_queries.append(query_tokens[-8:])
    if q_len >= 5:
        sub_queries.append(query_tokens[:4])

    # Build inverted index for fast anchor lookup
    index: dict[str, list[int]] = {}
    for idx, (tok, *_rest) in enumerate(page_words):
        index.setdefault(tok, []).append(idx)

    best_boxes: list[tuple[float, float, float, float]] = []
    best_score = 0.0

    for sq_idx, sq in enumerate(sub_queries):
        first_tok = sq[0]
        starts = index.get(first_tok, [])
        if not starts:
            continue
        needed = len(sq)
        for s_idx in starts:
            matched_indices = [s_idx]
            cur = s_idx
            for q_tok in sq[1:]:
                found_next = -1
                limit = min(len(page_words), cur + 1 + max_gap)
                for k in range(cur + 1, limit):
                    if page_words[k][0] == q_tok:
                        found_next = k
                        break
                if found_next == -1:
                    break
                matched_indices.append(found_next)
                cur = found_next

            matched_count = len(matched_indices)
            min_required = needed if needed <= 4 else max(4, needed - 1)
            if matched_count >= min_required:
                # Score favors longer exact matches with tighter word spans
                span = matched_indices[-1] - matched_indices[0] + 1
                score = matched_count * 10.0 - (span - matched_count) * 1.5
                if score > best_score:
                    best_score = score
                    best_boxes = [
                        (
                            page_words[idx][1],
                            page_words[idx][2],
                            page_words[idx][3],
                            page_words[idx][4],
                        )
                        for idx in matched_indices
                    ]
                    # If we matched the leading query cleanly, extend forward across the rest of the phrase
                    if matched_count >= 6 and sq_idx == 0 and q_len > 8:
                        ext_cur = matched_indices[-1]
                        for q_tok in query_tokens[8:32]:
                            limit = min(len(page_words), ext_cur + 1 + max_gap)
                            found_next = -1
                            for k in range(ext_cur + 1, limit):
                                if page_words[k][0] == q_tok:
                                    found_next = k
                                    break
                            if found_next == -1:
                                break
                            ext_cur = found_next
                            best_boxes.append(
                                (
                                    page_words[ext_cur][1],
                                    page_words[ext_cur][2],
                                    page_words[ext_cur][3],
                                    page_words[ext_cur][4],
                                )
                            )
                        return best_boxes

    return best_boxes


def resolve_synctex_bin() -> str | None:
    for c in ("/opt/homebrew/bin/synctex", "/Library/TeX/texbin/synctex", "/usr/local/bin/synctex"):
        if os.path.exists(c):
            return c
    return shutil.which("synctex")


def synctex_boxes(bin_path: str, pdf_path: str, tex_path: str, line: int, col: int) -> dict[int, list[list[float]]]:
    """Return {page: [[x0, y0, x1, y1], ...]} in PDF points (top-left origin) for a source line."""
    try:
        out = subprocess.run(
            [bin_path, "view", "-i", f"{line}:{max(0, col)}:{tex_path}", "-o", pdf_path],
            capture_output=True,
            text=True,
            timeout=15,
        ).stdout
    except Exception:
        return {}
    pages: dict[int, list[list[float]]] = {}
    cur: dict[str, float] = {}
    for raw in out.splitlines():
        if ":" not in raw:
            continue
        k, _, v = raw.partition(":")
        if k == "Page":
            cur = {"Page": float(v)}
        elif k in ("h", "v", "W", "H") and cur:
            try:
                cur[k] = float(v)
            except ValueError:
                continue
            if all(x in cur for x in ("h", "v", "W", "H")):
                p = int(cur["Page"])
                box = [cur["h"], cur["v"] - cur["H"], cur["h"] + cur["W"], cur["v"] + 2.5]
                if box not in pages.setdefault(p, []):
                    pages[p].append(box)
                cur = {"Page": cur["Page"]}
    return pages


def page_words_plain(page: fitz.Page) -> list[tuple[str, float, float, float, float]]:
    out: list[tuple[str, float, float, float, float]] = []
    for w in page.get_text("words"):
        for sub in re.split(r"[-/]", str(w[4])):
            t = re.sub(r"[^a-z0-9]+", "", sub.lower())
            if t:
                out.append((t, float(w[0]), float(w[1]), float(w[2]), float(w[3])))
    return out


def plain_tokens(raw: str) -> list[str]:
    toks: list[str] = []
    for part in re.split(r"[\s/\-]+", clean_latex_for_search(raw)):
        t = re.sub(r"[^a-z0-9]+", "", part.lower())
        if t:
            toks.append(t)
    return toks


def find_sequence(words: list, toks: list[str], max_gap: int = 2) -> list[list[int]]:
    """All index runs in `words` matching `toks` in order (small gaps allowed for glyph noise)."""
    runs: list[list[int]] = []
    if not toks:
        return runs
    for s in range(len(words)):
        if words[s][0] != toks[0]:
            continue
        idxs = [s]
        cur = s
        for t in toks[1:]:
            nxt = -1
            for k in range(cur + 1, min(len(words), cur + 2 + max_gap)):
                if words[k][0] == t:
                    nxt = k
                    break
            if nxt < 0:
                break
            idxs.append(nxt)
            cur = nxt
        if len(idxs) >= max(1, len(toks) - (1 if len(toks) > 4 else 0)):
            runs.append(idxs)
    return runs


def locate_comment(page: fitz.Page, region: list[list[float]], item: dict) -> list[tuple[float, float, float, float]]:
    """Narrow a SyncTeX region (often a whole paragraph) down to the commented words."""
    words_all = page_words_plain(page)

    def inside(w) -> bool:
        cx = (w[1] + w[3]) / 2
        cy = (w[2] + w[4]) / 2
        return any(b[0] - 4 <= cx <= b[2] + 4 and b[1] - 4 <= cy <= b[3] + 4 for b in region)

    words = [w for w in words_all if inside(w)] if region else words_all
    if not words:
        return []
    line_text = str(item.get("lineText") or "")
    col_s = max(1, int(item.get("colStart") or 1))
    frac = min(1.0, max(0.0, (col_s - 1) / max(1, len(line_text)))) if line_text else 0.0

    def pick(runs: list[list[int]]) -> list[int]:
        target = frac * max(1, len(words) - 1)
        return min(runs, key=lambda r: abs(r[0] - target))

    toks = plain_tokens(str(item.get("text") or ""))
    if toks and len(toks) <= 8:
        runs = find_sequence(words, toks)
        if runs:
            best = pick(runs)
            return [tuple(words[i][1:5]) for i in range(best[0], best[-1] + 1)]
    elif toks:
        # Long anchors: match a head probe and a tail probe, highlight everything between
        head_runs = find_sequence(words, toks[:6])
        tail_runs = find_sequence(words, toks[-6:])
        if head_runs:
            head = pick(head_runs)
            tails = [t for t in tail_runs if t[0] >= head[-1]]
            if tails:
                tail = min(tails, key=lambda t: t[0] - head[-1])
                end = tail[-1]
            else:
                end = min(len(words) - 1, head[0] + int(len(toks) * 1.15))
            return [tuple(words[i][1:5]) for i in range(head[0], end + 1)]
        if tail_runs:
            tail = pick(tail_runs)
            start = max(0, tail[-1] - int(len(toks) * 1.15))
            return [tuple(words[i][1:5]) for i in range(start, tail[-1] + 1)]

    # Math or markup-only anchors: bracket them between neighbouring words
    if line_text:
        col_e = int(item.get("colEnd") or col_s)
        before = plain_tokens(line_text[: col_s - 1])[-3:]
        after = plain_tokens(line_text[col_e:])[:3]
        b_runs = find_sequence(words, before) if before else []
        a_runs = find_sequence(words, after) if after else []
        if b_runs and a_runs:
            target = frac * max(1, len(words) - 1)
            best_pair = None
            for br in b_runs:
                for ar in a_runs:
                    if ar[0] > br[-1] and ar[0] - br[-1] <= 40:
                        score = abs(br[-1] - target) + (ar[0] - br[-1])
                        if best_pair is None or score < best_pair[0]:
                            best_pair = (score, br[-1], ar[0])
            if best_pair:
                _, bi, ai = best_pair
                if ai - bi > 1:
                    return [tuple(words[i][1:5]) for i in range(bi + 1, ai)]
                w0, w1 = words[bi], words[ai]
                if abs(w0[2] - w1[2]) < 4 and w1[1] > w0[3]:
                    return [(w0[3] + 1, min(w0[2], w1[2]), w1[1] - 1, max(w0[4], w1[4]))]
    return []


def cmd_locate(pdf_path: str, payload_path: str) -> dict:
    payload = json.loads(open(payload_path, encoding="utf-8").read())
    synctex_pdf = payload.get("synctexPdf") or pdf_path
    tex_path = payload.get("texPath") or ""
    sbin = resolve_synctex_bin()
    doc = fitz.open(pdf_path)
    marks = []
    try:
        for item in payload.get("items", []):
            boxes = (
                synctex_boxes(sbin, synctex_pdf, tex_path, int(item["line"]), int(item.get("colStart") or 0))
                if sbin and tex_path
                else {}
            )
            page_num = None
            rects: list[tuple[float, float, float, float]] = []
            method = "none"
            for p in sorted(boxes.keys()):
                if 1 <= p <= len(doc):
                    page = doc[p - 1]
                    found = locate_comment(page, boxes[p], item)
                    if found:
                        page_num, rects, method = p, found, "text"
                        break
            if page_num is None and boxes:
                p = sorted(boxes.keys())[0]
                if 1 <= p <= len(doc):
                    page_num = p
                    rects = [tuple(b) for b in boxes[p]]
                    method = "synctex"
            if page_num is None:
                # Last resort without SyncTeX: plain text search over every page
                toks = plain_tokens(str(item.get("text") or ""))
                if len(toks) >= 2:
                    for idx, page in enumerate(doc, start=1):
                        ws = page_words_plain(page)
                        runs = find_sequence(ws, toks[:16])
                        if runs:
                            r = runs[0]
                            page_num, rects, method = idx, [tuple(ws[i][1:5]) for i in range(r[0], r[-1] + 1)], "search"
                            break
            if page_num is None:
                continue
            page = doc[page_num - 1]
            pw = max(1.0, float(page.rect.width))
            ph = max(1.0, float(page.rect.height))
            clamped = [
                (max(0.0, r[0]), max(0.0, r[1]), min(pw, r[2]), min(ph, r[3]))
                for r in rects
                if r[2] > r[0] and r[3] > r[1]
            ]
            norm = merge_line_rects(clamped, pw, ph) if method != "synctex" else [
                {
                    "x0": round(r[0] / pw, 5),
                    "y0": round(r[1] / ph, 5),
                    "x1": round(r[2] / pw, 5),
                    "y1": round(r[3] / ph, 5),
                }
                for r in clamped[:14]
            ]
            if norm:
                marks.append({"id": item["id"], "page": page_num, "rects": norm, "method": method})
    finally:
        doc.close()
    return {"ok": True, "marks": marks, "synctex": bool(sbin)}


def _open_asset_as_pixmap(file_path: str, max_side: int = 1100, dpi: int = 150) -> tuple[fitz.Pixmap, int]:
    """Open any PDF/PNG/JPG/SVG/WEBP/GIF/EPS asset into an RGB PyMuPDF Pixmap (bounded size)."""
    ext = os.path.splitext(file_path)[1].lower()
    open_path = file_path
    tmp_converted = None
    if ext in (".eps", ".ps"):
        gs_bin = shutil.which("gs") or shutil.which("ps2pdf")
        if gs_bin:
            import tempfile
            tmp_converted = tempfile.mktemp(suffix=".pdf", prefix="lrs_eps_")
            if os.path.basename(gs_bin) == "ps2pdf":
                subprocess.run([gs_bin, "-dEPSCrop", file_path, tmp_converted], capture_output=True, timeout=20)
            else:
                subprocess.run(
                    [gs_bin, "-dSAFER", "-dBATCH", "-dNOPAUSE", "-dEPSCrop", "-sDEVICE=pdfwrite", f"-sOutputFile={tmp_converted}", file_path],
                    capture_output=True,
                    timeout=20,
                )
            if os.path.exists(tmp_converted) and os.path.getsize(tmp_converted) > 0:
                open_path = tmp_converted
    try:
        doc = fitz.open(open_path)
        try:
            page_count = len(doc)
            if page_count == 0:
                raise RuntimeError("empty_asset")
            page = doc[0]
            rect = page.rect
            scale = dpi / 72.0 if ext in (".pdf", ".eps", ".ps", ".svg") else 1.0
            longest = max(rect.width * scale, rect.height * scale, 1.0)
            if longest > max_side:
                scale = scale * (max_side / longest)
            mat = fitz.Matrix(scale, scale)
            pix = page.get_pixmap(matrix=mat, alpha=False)
            if pix.colorspace is not None and pix.n != 3:
                pix = fitz.Pixmap(fitz.csRGB, pix)
            return pix, page_count
        finally:
            doc.close()
    finally:
        if tmp_converted and os.path.exists(tmp_converted):
            try:
                os.remove(tmp_converted)
            except OSError:
                pass


def _pixmap_to_data_url(pix: fitz.Pixmap, max_bytes: int = 230_000) -> str:
    """Encode a PyMuPDF RGB pixmap into a compact data URL staying well under Orca's 1 MiB IPC cap."""
    png_bytes = pix.tobytes("png")
    if len(png_bytes) <= max_bytes:
        return "data:image/png;base64," + base64.b64encode(png_bytes).decode("ascii")
    for q in (84, 72, 60):
        jpg_bytes = pix.tobytes("jpeg", jpg_quality=q)
        if len(jpg_bytes) <= max_bytes or q == 60:
            return "data:image/jpeg;base64," + base64.b64encode(jpg_bytes).decode("ascii")
    return "data:image/png;base64," + base64.b64encode(png_bytes).decode("ascii")


def _build_pixel_diff(old_pix: fitz.Pixmap, new_pix: fitz.Pixmap) -> tuple[str | None, float]:
    """Compute a crisp magenta-highlighted pixel diff overlay between two RGB pixmaps."""
    try:
        w = max(old_pix.width, new_pix.width)
        h = max(old_pix.height, new_pix.height)
        # Keep diff matrix fast and compact (<= 720px longest side)
        scale = min(1.0, 720.0 / max(w, h, 1))
        tw = max(1, int(round(w * scale)))
        th = max(1, int(round(h * scale)))

        def resample(pix: fitz.Pixmap, target_w: int, target_h: int) -> bytes:
            if pix.width == target_w and pix.height == target_h and pix.n == 3:
                return bytes(pix.samples)
            # Re-render through an in-memory PDF page for crisp bilinear scaling with zero extra deps
            tmp = fitz.open()
            try:
                p = tmp.new_page(width=target_w, height=target_h)
                p.insert_image(fitz.Rect(0, 0, target_w, target_h), stream=pix.tobytes("png"))
                rp = p.get_pixmap(dpi=72, alpha=False)
                if rp.n != 3:
                    rp = fitz.Pixmap(fitz.csRGB, rp)
                return bytes(rp.samples)
            finally:
                tmp.close()

        a = resample(old_pix, tw, th)
        b = resample(new_pix, tw, th)
        n_pix = tw * th
        if len(a) < n_pix * 3 or len(b) < n_pix * 3:
            return None, 0.0

        try:
            import numpy as np  # type: ignore

            arr_a = np.frombuffer(a[: n_pix * 3], dtype=np.uint8).reshape((th, tw, 3)).astype(np.int16)
            arr_b = np.frombuffer(b[: n_pix * 3], dtype=np.uint8).reshape((th, tw, 3)).astype(np.int16)
            delta = np.max(np.abs(arr_a - arr_b), axis=2)
            changed = delta >= 14
            diff_pct = round(float(np.count_nonzero(changed)) * 100.0 / max(1, n_pix), 2)

            # Soft washed-out grayscale background of new image + vivid magenta/crimson overlay on changed pixels
            gray = (0.299 * arr_b[:, :, 0] + 0.587 * arr_b[:, :, 1] + 0.114 * arr_b[:, :, 2])
            bg = np.clip(255.0 - (255.0 - gray) * 0.38, 0, 255).astype(np.uint8)
            out = np.stack([bg, bg, bg], axis=2)
            out[changed, 0] = 228
            out[changed, 1] = 46
            out[changed, 2] = 112
            out_bytes = out.tobytes()
        except Exception:
            out_ba = bytearray(n_pix * 3)
            changed_count = 0
            for idx in range(0, n_pix * 3, 3):
                dr = abs(a[idx] - b[idx])
                dg = abs(a[idx + 1] - b[idx + 1])
                db = abs(a[idx + 2] - b[idx + 2])
                if max(dr, dg, db) >= 14:
                    changed_count += 1
                    out_ba[idx] = 228
                    out_ba[idx + 1] = 46
                    out_ba[idx + 2] = 112
                else:
                    g = int(0.299 * b[idx] + 0.587 * b[idx + 1] + 0.114 * b[idx + 2])
                    v = min(255, int(255 - (255 - g) * 0.38))
                    out_ba[idx] = v
                    out_ba[idx + 1] = v
                    out_ba[idx + 2] = v
            diff_pct = round(changed_count * 100.0 / max(1, n_pix), 2)
            out_bytes = bytes(out_ba)

        diff_pix = fitz.Pixmap(fitz.csRGB, tw, th, out_bytes, False)
        return _pixmap_to_data_url(diff_pix, max_bytes=220_000), diff_pct
    except Exception:
        return None, 0.0


def cmd_image_compare(payload_path: str) -> dict:
    payload = json.loads(open(payload_path, encoding="utf-8").read())
    old_path = payload.get("oldPath")
    new_path = payload.get("newPath")
    dpi = int(payload.get("dpi") or 150)

    res: dict = {"ok": True}
    old_pix = None
    new_pix = None

    try:
        if old_path and os.path.exists(old_path):
            old_pix, old_pages = _open_asset_as_pixmap(old_path, max_side=1050, dpi=dpi)
            res["oldDataUrl"] = _pixmap_to_data_url(old_pix, max_bytes=220_000)
            res["oldWidth"] = old_pix.width
            res["oldHeight"] = old_pix.height
            res["oldPages"] = old_pages
        if new_path and os.path.exists(new_path):
            new_pix, new_pages = _open_asset_as_pixmap(new_path, max_side=1050, dpi=dpi)
            res["newDataUrl"] = _pixmap_to_data_url(new_pix, max_bytes=220_000)
            res["newWidth"] = new_pix.width
            res["newHeight"] = new_pix.height
            res["newPages"] = new_pages
        if old_pix is not None and new_pix is not None:
            diff_url, diff_pct = _build_pixel_diff(old_pix, new_pix)
            res["diffDataUrl"] = diff_url
            res["diffPercent"] = diff_pct
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    return res


def main() -> int:
    if len(sys.argv) < 3:
        print(json.dumps({"ok": False, "error": "missing_args"}))
        return 2

    cmd = sys.argv[1]
    pdf_path = sys.argv[2]

    if cmd == "info":
        st = os.stat(pdf_path)
        doc = fitz.open(pdf_path)
        try:
            print(
                json.dumps(
                    {
                        "exists": True,
                        "path": pdf_path,
                        "pageCount": len(doc),
                        "byteLength": st.st_size,
                        "mtimeMs": int(st.st_mtime * 1000),
                    }
                )
            )
        finally:
            doc.close()
        return 0

    if cmd == "render":
        page_num = int(sys.argv[3])
        dpi = max(72, min(200, int(sys.argv[4])))
        doc = fitz.open(pdf_path)
        try:
            total = len(doc)
            if page_num < 1 or page_num > total:
                print(
                    json.dumps(
                        {
                            "ok": False,
                            "page": page_num,
                            "pageCount": total,
                            "width": 0,
                            "height": 0,
                            "error": "page_out_of_range",
                        }
                    )
                )
                return 0
            page = doc[page_num - 1]
            pix = page.get_pixmap(dpi=dpi, alpha=False)
            img_bytes = pix.tobytes("jpeg", jpg_quality=84)
            if len(img_bytes) > 650_000:
                pix = page.get_pixmap(dpi=max(72, int(dpi * 0.72)), alpha=False)
                img_bytes = pix.tobytes("jpeg", jpg_quality=76)
            b64 = base64.b64encode(img_bytes).decode("ascii")
            print(
                json.dumps(
                    {
                        "ok": True,
                        "page": page_num,
                        "pageCount": total,
                        "width": pix.width,
                        "height": pix.height,
                        "dataUrl": f"data:image/jpeg;base64,{b64}",
                    }
                )
            )
        finally:
            doc.close()
        return 0

    if cmd == "search":
        snippets = json.loads(sys.argv[3])
        doc = fitz.open(pdf_path)
        try:
            found_page = None
            matched_q = None
            norm_rects: list[dict[str, float]] = []

            # Cache extracted words lazily per page
            page_word_cache: dict[int, list[tuple[str, float, float, float, float]]] = {}

            for raw in snippets:
                q_tokens = tokenize_query(str(raw))
                if len(q_tokens) < 2:
                    continue
                for idx, page in enumerate(doc, start=1):
                    if idx not in page_word_cache:
                        page_word_cache[idx] = extract_clean_page_words(page)
                    boxes = match_tokens_on_page(page_word_cache[idx], q_tokens)
                    if boxes:
                        found_page = idx
                        matched_q = " ".join(q_tokens[:10])
                        pw = max(1.0, float(page.rect.width))
                        ph = max(1.0, float(page.rect.height))
                        norm_rects = merge_line_rects(boxes, pw, ph)
                        break
                if found_page is not None:
                    break

            print(
                json.dumps(
                    {
                        "ok": True,
                        "page": found_page,
                        "matchedQuery": matched_q,
                        "rects": norm_rects,
                    }
                )
            )
        finally:
            doc.close()
        return 0

    if cmd == "locate":
        print(json.dumps(cmd_locate(pdf_path, sys.argv[3])))
        return 0

    if cmd == "image_compare":
        print(json.dumps(cmd_image_compare(pdf_path)))
        return 0

    print(json.dumps({"ok": False, "error": f"unknown_cmd:{cmd}"}))
    return 2

if __name__ == "__main__":
    sys.exit(main())
