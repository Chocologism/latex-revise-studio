#!/usr/bin/env python3
"""Self-contained Overleaf & self-hosted Overleaf CE / ShareLaTeX sync bridge.

Uses Python standard library only (zero external packages or scripts).
Reads all configuration and credentials strictly from stdin JSON (never CLI args)
so cookies never appear in process listings, logs, or repository files.

Commands (via stdin JSON `cmd`):
  - `pull_check`: Read-only pull of remote ZIP + threads into local main repo
    (writing threads to the plugin's OS cache path when provided) to detect
    concurrent collaborator edits or new review comments before pushing.
  - `push`: Lossless Overleaf / ShareLaTeX Socket.IO OT (`applyOtUpdate`) for
    existing text documents (preserving online inline comment anchors, fail-closed
    without destructive overwrite) + incremental HTTP `/upload` for images/binaries
    and newly added files.
"""

from __future__ import annotations

import base64
import difflib
import hashlib
import io
import json
import mimetypes
import os
import re
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from datetime import datetime
from pathlib import Path


class AuthError(RuntimeError):
    pass


def _is_domestic_host(base_url: str) -> bool:
    host = (urllib.parse.urlparse(base_url).hostname or "").lower()
    return host.endswith(".cn") or host in ("localhost", "127.0.0.1")


class OverleafHttpClient:
    def __init__(self, base_url: str, cookie: str):
        self.base_url = base_url.rstrip("/")
        self.cookies: dict[str, str] = {}
        raw = cookie.strip()
        if raw.lower().startswith("cookie:"):
            raw = raw.split(":", 1)[1].strip()
        for part in raw.split(";"):
            part = part.strip()
            if "=" in part:
                k, v = part.split("=", 1)
                self.cookies[k.strip()] = v.strip()
        if not self.cookies:
            raise AuthError("Cookie 内容为空或格式不正确")
        if _is_domestic_host(self.base_url):
            self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        else:
            self.opener = urllib.request.build_opener()

    @property
    def cookie_header(self) -> str:
        return "; ".join(f"{k}={v}" for k, v in self.cookies.items())

    def _absorb_cookies(self, headers) -> None:
        set_cookies = headers.get_all("Set-Cookie") if hasattr(headers, "get_all") else []
        for sc in set_cookies or []:
            pair = sc.split(";", 1)[0].strip()
            if "=" in pair:
                k, v = pair.split("=", 1)
                k, v = k.strip(), v.strip()
                if k and v:
                    self.cookies[k] = v

    def request(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
        referer: str | None = None,
        timeout: int = 45,
    ) -> tuple[int, str, bytes]:
        url = path if path.startswith("http") else self.base_url + path
        req_headers = {
            "Cookie": self.cookie_header,
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
            "Referer": referer or (self.base_url + "/project"),
        }
        if headers:
            req_headers.update(headers)
        req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
        try:
            with self.opener.open(req, timeout=timeout) as r:
                final_url = r.geturl()
                ct = r.headers.get("Content-Type", "")
                if "/login" in final_url or "/signin" in final_url or "cas/login" in final_url:
                    raise AuthError("Session expired (redirected to login page). Refresh your platform Cookie.")
                self._absorb_cookies(r.headers)
                return r.status, ct, r.read()
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                raise AuthError(f"平台鉴权失败（HTTP {exc.code}），请检查或刷新该平台 Cookie") from exc
            return exc.code, exc.headers.get("Content-Type", ""), exc.read(1024)

    def fetch_csrf_and_entities(self, project_id: str) -> tuple[str, dict | None]:
        st, ct, raw = self.request(
            "GET",
            f"/project/{project_id}",
            headers={"Accept": "text/html,application/xhtml+xml,*/*"},
            referer=f"{self.base_url}/project",
            timeout=30,
        )
        if st != 200:
            raise RuntimeError(f"无法打开项目页面（HTTP {st}）")
        html = raw.decode("utf-8", errors="replace")
        csrf = ""
        for pat in (
            r'<meta\s+name=["\']ol-csrfToken["\']\s+content=["\']([^"\']+)["\']',
            r'<meta\s+content=["\']([^"\']+)["\']\s+name=["\']ol-csrfToken["\']',
            r'window\.csrfToken\s*=\s*["\']([^"\']+)["\']',
            r'"csrfToken"\s*:\s*"([^"]+)"',
            r'<input[^>]+name=["\']_csrf["\'][^>]+value=["\']([^"\']+)["\']',
        ):
            m = re.search(pat, html)
            if m:
                csrf = m.group(1)
                break
        if not csrf:
            raise AuthError("未能从项目页提取 CSRF Token，Cookie 可能已失效或无写权限")

        ent_st, ent_ct, ent_raw = self.request(
            "GET",
            f"/project/{project_id}/entities",
            headers={"Accept": "application/json"},
            referer=f"{self.base_url}/project/{project_id}",
            timeout=25,
        )
        entities = None
        if ent_st == 200 and "json" in ent_ct.lower():
            try:
                entities = json.loads(ent_raw.decode("utf-8"))
            except Exception:
                entities = None
        return csrf, entities

    def fetch_project_zip(self, project_id: str) -> bytes:
        st, ct, raw = self.request(
            "GET",
            f"/project/{project_id}/download/zip",
            headers={"Accept": "application/zip, */*"},
            referer=f"{self.base_url}/project/{project_id}",
            timeout=90,
        )
        if st != 200:
            raise RuntimeError(f"拉取线上项目 ZIP 失败（HTTP {st}）")
        if not raw.startswith(b"PK"):
            if b"<html" in raw[:300].lower():
                raise AuthError("拉取线上 ZIP 返回登录页 HTML，Cookie 可能已过期")
            raise RuntimeError(f"线上返回的不是有效 ZIP（Content-Type={ct}）")
        return raw

    def fetch_file_bytes(self, project_id: str, file_id: str) -> bytes:
        st, ct, raw = self.request(
            "GET",
            f"/project/{project_id}/file/{file_id}",
            headers={"Accept": "*/*"},
            referer=f"{self.base_url}/project/{project_id}",
            timeout=60,
        )
        if st != 200:
            raise RuntimeError(f"下载线上文件 {file_id} 失败（HTTP {st}）")
        if "text/html" in ct.lower() and b"<html" in raw[:300].lower():
            raise AuthError("下载线上文件返回登录页 HTML，Cookie 可能已过期")
        return raw

    def fetch_threads(self, project_id: str) -> dict | None:
        st, ct, raw = self.request(
            "GET",
            f"/project/{project_id}/threads",
            headers={"Accept": "application/json"},
            referer=f"{self.base_url}/project/{project_id}",
            timeout=25,
        )
        if st == 200 and "json" in ct.lower():
            try:
                data = json.loads(raw.decode("utf-8"))
                return data if isinstance(data, dict) else None
            except Exception:
                return None
        return None

    def create_folder(self, project_id: str, csrf: str, parent_folder_id: str, name: str) -> str:
        payload = json.dumps({"parent_folder_id": parent_folder_id, "name": name}).encode("utf-8")
        st, ct, raw = self.request(
            "POST",
            f"/project/{project_id}/folder",
            body=payload,
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "X-Csrf-Token": csrf,
            },
            referer=f"{self.base_url}/project/{project_id}",
            timeout=25,
        )
        if st not in (200, 201):
            raise RuntimeError(f"创建远程目录 {name} 失败（HTTP {st}）")
        data = json.loads(raw.decode("utf-8"))
        fid = data.get("_id") or data.get("id")
        if not fid:
            raise RuntimeError(f"创建远程目录 {name} 未返回目录 ID")
        return str(fid)

    def upload_file(
        self,
        project_id: str,
        csrf: str,
        folder_id: str,
        filename: str,
        file_bytes: bytes,
    ) -> dict:
        boundary = f"----LRSBoundary{uuid.uuid4().hex}"
        mime = mimetypes.guess_type(filename)[0] or "application/octet-stream"
        parts: list[bytes] = []

        def add_field(k: str, v: str) -> None:
            parts.append(
                (
                    f"--{boundary}\r\n"
                    f'Content-Disposition: form-data; name="{k}"\r\n\r\n'
                    f"{v}\r\n"
                ).encode("utf-8")
            )

        add_field("relativePath", "null")
        add_field("name", filename)
        add_field("type", mime)
        safe_fn = filename.replace('"', "_")
        parts.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="qqfile"; filename="{safe_fn}"\r\n'
                f"Content-Type: {mime}\r\n\r\n"
            ).encode("utf-8")
            + file_bytes
            + b"\r\n"
        )
        parts.append(f"--{boundary}--\r\n".encode("utf-8"))
        body = b"".join(parts)

        q = urllib.parse.urlencode({"folder_id": folder_id, "qqfilename": filename})
        st, _ct, raw = self.request(
            "POST",
            f"/project/{project_id}/upload?{q}",
            body=body,
            headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "Accept": "application/json",
                "X-Csrf-Token": csrf,
                "X-Requested-With": "XMLHttpRequest",
            },
            referer=f"{self.base_url}/project/{project_id}",
            timeout=60,
        )
        if st not in (200, 201):
            snippet = raw.decode("utf-8", errors="replace")[:200]
            raise RuntimeError(f"上传 {filename} 失败（HTTP {st}: {snippet}）")
        try:
            res = json.loads(raw.decode("utf-8"))
            if isinstance(res, dict) and res.get("success") is False:
                raise RuntimeError(f"上传 {filename} 被服务端拒绝：{res.get('error') or res}")
            return res if isinstance(res, dict) else {"success": True}
        except json.JSONDecodeError:
            return {"success": True}

    def delete_entity(self, project_id: str, csrf: str, entity_type: str, entity_id: str) -> None:
        seg = "doc" if entity_type == "doc" else "file"
        st, _ct, raw = self.request(
            "DELETE",
            f"/project/{project_id}/{seg}/{entity_id}",
            headers={"X-Csrf-Token": csrf, "Accept": "application/json"},
            referer=f"{self.base_url}/project/{project_id}",
            timeout=25,
        )
        if st not in (200, 204):
            snippet = raw.decode("utf-8", errors="replace")[:160]
            raise RuntimeError(f"删除远程 {seg}/{entity_id} 失败（HTTP {st}: {snippet}）")


def _extract_zip_safely(zip_bytes: bytes, target_dir: Path) -> list[str]:
    zf = zipfile.ZipFile(io.BytesIO(zip_bytes))
    names = [n for n in zf.namelist() if not n.endswith("/") and not n.startswith("__MACOSX/")]
    # Strip single shared top-level wrapper folder if present
    tops = {n.split("/", 1)[0] for n in names if "/" in n}
    strip_top = len(tops) == 1 and all("/" in n for n in names)

    if target_dir.exists():
        shutil.rmtree(target_dir)
    target_dir.mkdir(parents=True, exist_ok=True)

    written: list[str] = []
    for info in zf.infolist():
        if info.is_dir():
            continue
        raw_name = info.filename
        if raw_name.startswith("__MACOSX/") or raw_name.startswith("/") or ".." in Path(raw_name).parts:
            continue
        rel = raw_name.split("/", 1)[1] if strip_top and "/" in raw_name else raw_name
        if not rel or rel.endswith(".revise-review.json"):
            continue
        dest = target_dir / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(zf.read(info))
        written.append(rel)
    return written


def _run_git(
    cwd: str,
    args: list[str],
    check: bool = True,
    env_extra: dict[str, str] | None = None,
) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    for k in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"):
        env.pop(k, None)
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        ["git", "-C", cwd, *args],
        capture_output=True,
        text=True,
        check=check,
        timeout=30,
        env=env,
    )


def _detect_source_subdir(repo_root: Path) -> bool:
    return (repo_root / "source").is_dir()


REMOTE_MIRROR_REF = "refs/revise-studio/remote-sync"
MIRROR_MANIFEST_FILENAME = "revise-studio-mirror-manifest.json"


def _is_safe_rel_path(rel: str) -> bool:
    clean = rel.replace("\\", "/").lstrip("/")
    if not clean or "\x00" in clean:
        return False
    parts = [p for p in clean.split("/") if p]
    return bool(parts) and all(p not in (".", "..") for p in parts)


def _load_mirror_manifest(git_dir: str) -> dict | None:
    p = Path(git_dir) / MIRROR_MANIFEST_FILENAME
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _save_mirror_manifest(git_dir: str, manifest: dict) -> None:
    p = Path(git_dir) / MIRROR_MANIFEST_FILENAME
    try:
        tmp = p.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, p)
    except Exception:
        pass


def _collect_remote_file_revs(proj_meta: dict, indexed_files: dict[str, tuple[str, str]]) -> dict[str, str]:
    """Build {remote_rel_path: '<fileId>:<rev>'} for binary fileRefs matching `_index_entities`."""
    rev_by_id: dict[str, str] = {}

    def walk_revs(node: dict) -> None:
        for f in node.get("fileRefs") or []:
            fid = str(f.get("_id") or f.get("id") or "")
            if fid:
                rev = str(f.get("rev") if f.get("rev") is not None else "")
                rev_by_id[fid] = f"{fid}:{rev}"
        for sub in node.get("folders") or []:
            if isinstance(sub, dict):
                walk_revs(sub)

    rf = proj_meta.get("rootFolder")
    if isinstance(rf, list) and rf and isinstance(rf[0], dict):
        walk_revs(rf[0])
    elif isinstance(rf, dict):
        walk_revs(rf)

    out: dict[str, str] = {}
    for rel, (kind, eid) in indexed_files.items():
        if kind == "file":
            out[rel] = rev_by_id.get(eid, f"{eid}:")
    return out


def _list_repo_expected_paths(repo_root: Path, parent_sha: str, use_source_dir: bool) -> list[str]:
    prefix = "source/" if use_source_dir else ""
    args = ["ls-tree", "-r", "--name-only", parent_sha]
    if use_source_dir:
        args.append("source")
    res = _run_git(str(repo_root), args, check=False)
    if res.returncode != 0:
        return []
    out: list[str] = []
    for ln in res.stdout.splitlines():
        p = ln.strip()
        if not p:
            continue
        if prefix and p.startswith(prefix):
            out.append(p[len(prefix) :])
        elif not prefix and not p.startswith("review_history/") and p != ".gitignore":
            out.append(p)
    return out


def _probe_socketio_manifest(
    client: OverleafHttpClient,
    project_id: str,
    expected_paths: list[str],
    *,
    fetch_doc_contents: bool = False,
) -> tuple[dict[str, str], dict[str, list], dict[str, str]] | None:
    """Connect once over Socket.IO and gather remote fileRef signatures + doc versions (and optionally contents)."""
    sess = OverleafRealtimeSession(client, project_id, timeout=15)
    try:
        proj = sess.connect()
        if not proj:
            return None
        _, files_map, root_id = _index_entities(proj, expected_paths=expected_paths)
        if not root_id or not files_map:
            return None
        docs = [(p, eid) for p, (k, eid) in files_map.items() if k == "doc" and _is_safe_rel_path(p)]
        if len(docs) > 40:
            return None
        file_revs = {
            p: sig
            for p, sig in _collect_remote_file_revs(proj, files_map).items()
            if _is_safe_rel_path(p)
        }
        doc_meta: dict[str, list] = {}
        doc_contents: dict[str, str] = {}
        for p, did in docs:
            raw_lines, ver, _ = sess.join_doc(did)
            try:
                doc_meta[p] = [did, int(ver)]
                if fetch_doc_contents:
                    wire_l1 = _detect_overleaf_latin1_wire(raw_lines)
                    dec_lines = [_decode_overleaf_str(ln) for ln in raw_lines] if wire_l1 else raw_lines
                    doc_contents[p] = "\n".join(dec_lines)
            finally:
                sess.leave_doc(did)
        return file_revs, doc_meta, doc_contents
    except AuthError:
        raise
    except Exception:
        return None
    finally:
        sess.close()


def _try_fast_incremental_pull(
    *,
    client: OverleafHttpClient,
    project_id: str,
    repo_root: Path,
    git_dir: str,
    parent_sha: str,
    sync_live_branch: str | None,
    use_source_dir: bool,
) -> tuple[bool, str] | None:
    """Fast incremental mirror update via Socket.IO + per-file binary download.

    Returns (committed, mirror_sha) on success, or None to fall back to full ZIP download.
    """
    manifest = _load_mirror_manifest(git_dir)
    if (
        not manifest
        or manifest.get("projectId") != project_id
        or manifest.get("mirrorCommit") != parent_sha
        or bool(manifest.get("useSourceDir")) != use_source_dir
    ):
        return None

    prev_files = manifest.get("files") if isinstance(manifest.get("files"), dict) else {}
    prev_docs = manifest.get("docs") if isinstance(manifest.get("docs"), dict) else {}
    expected = list(prev_files.keys()) + list(prev_docs.keys())
    probed = _probe_socketio_manifest(client, project_id, expected, fetch_doc_contents=True)
    if probed is None:
        return None

    cur_files, cur_docs, doc_contents = probed
    changed_bins = [
        (rel, sig.split(":", 1)[0])
        for rel, sig in cur_files.items()
        if prev_files.get(rel) != sig
    ]
    changed_docs = [
        rel
        for rel, meta in cur_docs.items()
        if prev_docs.get(rel) != meta
    ]
    deleted_rels = [
        rel
        for rel in (set(prev_files.keys()) | set(prev_docs.keys()))
        if rel not in cur_files and rel not in cur_docs
    ]

    # If many binary files changed simultaneously, fall back to single ZIP download
    if len(changed_bins) > 8:
        return None

    if not changed_bins and not changed_docs and not deleted_rels:
        _run_git(str(repo_root), ["update-ref", REMOTE_MIRROR_REF, parent_sha])
        return False, parent_sha

    # Fetch only changed binary files (fall back to ZIP if any endpoint fails)
    bin_payloads: dict[str, bytes] = {}
    for rel, fid in changed_bins:
        try:
            bin_payloads[rel] = client.fetch_file_bytes(project_id, fid)
        except AuthError:
            raise
        except Exception:
            return None

    prefix = "source/" if use_source_dir else ""
    stage_root = Path(tempfile.mkdtemp(prefix="lrs-fast-mirror-"))
    idx_fd, idx_path = tempfile.mkstemp(prefix="lrs-fast-idx-")
    os.close(idx_fd)
    os.unlink(idx_path)
    try:
        plumb_env = {
            "GIT_DIR": git_dir,
            "GIT_WORK_TREE": str(stage_root),
            "GIT_INDEX_FILE": idx_path,
        }
        _run_git(str(repo_root), ["read-tree", parent_sha], env_extra=plumb_env)

        if deleted_rels:
            del_repo_paths = [f"{prefix}{r}" for r in deleted_rels]
            _run_git(
                str(repo_root),
                ["rm", "--cached", "--ignore-unmatch", "-q", "--", *del_repo_paths],
                env_extra=plumb_env,
                check=False,
            )

        written_repo_paths: list[str] = []
        for rel in changed_docs:
            repo_rel = f"{prefix}{rel}"
            dest = stage_root / repo_rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(doc_contents[rel], encoding="utf-8")
            written_repo_paths.append(repo_rel)
        for rel, raw_bytes in bin_payloads.items():
            repo_rel = f"{prefix}{rel}"
            dest = stage_root / repo_rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(raw_bytes)
            written_repo_paths.append(repo_rel)

        if written_repo_paths:
            _run_git(str(repo_root), ["add", "-f", "--", *written_repo_paths], env_extra=plumb_env)

        tree_sha = _run_git(str(repo_root), ["write-tree"], env_extra=plumb_env).stdout.strip()
        parent_tree = _run_git(str(repo_root), ["rev-parse", f"{parent_sha}^{{tree}}"], check=False).stdout.strip()

        committed = False
        mirror_sha = parent_sha
        if tree_sha != parent_tree:
            now_label = datetime.now().strftime("%Y-%m-%d %H:%M")
            commit_env = dict(plumb_env)
            commit_env.setdefault("GIT_AUTHOR_NAME", "Online Sync Mirror")
            commit_env.setdefault("GIT_AUTHOR_EMAIL", "online-sync@local")
            commit_env.setdefault("GIT_COMMITTER_NAME", "Online Sync Mirror")
            commit_env.setdefault("GIT_COMMITTER_EMAIL", "online-sync@local")
            mirror_sha = _run_git(
                str(repo_root),
                ["commit-tree", tree_sha, "-p", parent_sha, "-m", f"Online sync {now_label} ({project_id[:8]})"],
                env_extra=commit_env,
            ).stdout.strip()
            committed = True

        _run_git(str(repo_root), ["update-ref", REMOTE_MIRROR_REF, mirror_sha])
        if sync_live_branch and committed:
            _run_git(str(repo_root), ["update-ref", sync_live_branch, mirror_sha], check=False)

        _save_mirror_manifest(
            git_dir,
            {
                "projectId": project_id,
                "mirrorCommit": mirror_sha,
                "useSourceDir": use_source_dir,
                "files": cur_files,
                "docs": cur_docs,
                "updatedAt": int(time.time()),
            },
        )
        return committed, mirror_sha
    finally:
        shutil.rmtree(stage_root, ignore_errors=True)
        if os.path.exists(idx_path):
            os.unlink(idx_path)


def _write_threads_cache(repo_root: Path, threads: dict | None, comments_cache: str) -> None:
    if threads is None:
        return
    if comments_cache:
        existing_path = Path(comments_cache)
        existing_path.parent.mkdir(parents=True, exist_ok=True)
    else:
        rh = repo_root / "review_history"
        rh.mkdir(parents=True, exist_ok=True)
        existing_path = rh / "comments.json"
    existing_obj = {}
    if existing_path.is_file():
        try:
            existing_obj = json.loads(existing_path.read_text(encoding="utf-8"))
        except Exception:
            existing_obj = {}
    merged = {}
    for tid, th in threads.items():
        if isinstance(th, dict):
            prev = existing_obj.get(tid) if isinstance(existing_obj, dict) else None
            entry = dict(th)
            if isinstance(prev, dict) and "anchor" in prev and "anchor" not in entry:
                entry["anchor"] = prev["anchor"]
            merged[tid] = entry
    existing_path.write_text(json.dumps(merged, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _resolve_mirror_parent(repo_root: Path, default_branch: str) -> tuple[str | None, str | None]:
    """Return (parent_sha, mirror_branch_ref_to_keep_in_sync) without touching `main`."""
    candidates: list[tuple[int, str, str]] = []
    for ref in (REMOTE_MIRROR_REF, "refs/heads/overleaf/live"):
        res = _run_git(str(repo_root), ["log", "-1", "--format=%ct %H", ref], check=False)
        if res.returncode == 0 and res.stdout.strip():
            parts = res.stdout.strip().split()
            if len(parts) == 2 and parts[0].isdigit():
                candidates.append((int(parts[0]), ref, parts[1]))
    if candidates:
        candidates.sort(key=lambda x: (x[0], 1 if x[1] == REMOTE_MIRROR_REF else 0), reverse=True)
        _, best_ref, best_sha = candidates[0]
        live_branch_sync = "refs/heads/overleaf/live" if best_ref == "refs/heads/overleaf/live" else None
        return best_sha, live_branch_sync

    def_res = _run_git(str(repo_root), ["rev-parse", "--verify", f"refs/heads/{default_branch}^{{commit}}"], check=False)
    if def_res.returncode == 0 and def_res.stdout.strip():
        return def_res.stdout.strip(), None
    return None, None


def cmd_pull_check(req: dict) -> dict:
    """Pull remote snapshot + threads into read-only `refs/revise-studio/remote-sync` via Git plumbing.

    Uses fast incremental Socket.IO + single-file delta sync when a prior mirror manifest exists,
    falling back transparently to full `/download/zip` whenever needed.
    Never modifies `main` or its checked-out working tree.
    """
    base_url = str(req["baseUrl"])
    project_id = str(req["projectId"])
    cookie = str(req["cookie"])
    repo_root = Path(req["repoRoot"])
    default_branch = str(req.get("defaultBranch") or "main")
    comments_cache = str(req.get("commentsCachePath") or "").strip()

    client = OverleafHttpClient(base_url, cookie)
    parent_sha, sync_live_branch = _resolve_mirror_parent(repo_root, default_branch)
    git_dir_res = _run_git(str(repo_root), ["rev-parse", "--absolute-git-dir"], check=True)
    git_dir = git_dir_res.stdout.strip()
    use_source_dir = _detect_source_subdir(repo_root)

    # Fast incremental path: avoids re-downloading unchanged PDF figures (~15x faster on slow ZIP hosts)
    if parent_sha:
        fast_res = _try_fast_incremental_pull(
            client=client,
            project_id=project_id,
            repo_root=repo_root,
            git_dir=git_dir,
            parent_sha=parent_sha,
            sync_live_branch=sync_live_branch,
            use_source_dir=use_source_dir,
        )
        if fast_res is not None:
            committed, mirror_sha = fast_res
            threads = client.fetch_threads(project_id)
            _write_threads_cache(repo_root, threads, comments_cache)
            return {
                "ok": True,
                "committed": committed,
                "mirrorCommit": mirror_sha,
                "mirrorRef": REMOTE_MIRROR_REF,
                "fastPath": True,
            }

    zip_bytes = client.fetch_project_zip(project_id)
    threads = client.fetch_threads(project_id)

    stage_root = Path(tempfile.mkdtemp(prefix="lrs-remote-mirror-"))
    idx_fd, idx_path = tempfile.mkstemp(prefix="lrs-remote-idx-")
    os.close(idx_fd)
    os.unlink(idx_path)

    committed = False
    mirror_sha = parent_sha or ""
    try:
        # Preserve non-manuscript repo metadata (.gitignore, review_history) from parent mirror commit
        # so diffs against local branches stay clean and never show spurious deletions.
        if parent_sha:
            for keep_name in (".gitignore",):
                blob = _run_git(str(repo_root), ["show", f"{parent_sha}:{keep_name}"], check=False)
                if blob.returncode == 0:
                    (stage_root / keep_name).write_text(blob.stdout, encoding="utf-8")
            rh_list = _run_git(str(repo_root), ["ls-tree", "-r", "--name-only", parent_sha, "review_history"], check=False)
            if rh_list.returncode == 0:
                for rel_rh in (ln.strip() for ln in rh_list.stdout.splitlines() if ln.strip()):
                    raw_blob = subprocess.run(
                        ["git", "-C", str(repo_root), "show", f"{parent_sha}:{rel_rh}"],
                        capture_output=True,
                        check=False,
                        timeout=15,
                    )
                    if raw_blob.returncode == 0:
                        dest = stage_root / rel_rh
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        dest.write_bytes(raw_blob.stdout)

        if use_source_dir:
            _extract_zip_safely(zip_bytes, stage_root / "source")
        else:
            _extract_zip_safely(zip_bytes, stage_root)

        plumb_env = {
            "GIT_DIR": git_dir,
            "GIT_WORK_TREE": str(stage_root),
            "GIT_INDEX_FILE": idx_path,
        }
        _run_git(str(repo_root), ["add", "-A"], env_extra=plumb_env)
        tree_sha = _run_git(str(repo_root), ["write-tree"], env_extra=plumb_env).stdout.strip()

        parent_tree = ""
        if parent_sha:
            pt_res = _run_git(str(repo_root), ["rev-parse", f"{parent_sha}^{{tree}}"], check=False)
            if pt_res.returncode == 0:
                parent_tree = pt_res.stdout.strip()

        if tree_sha != parent_tree or not parent_sha:
            now_label = datetime.now().strftime("%Y-%m-%d %H:%M")
            commit_args = ["commit-tree", tree_sha, "-m", f"Online sync {now_label} ({project_id[:8]})"]
            if parent_sha:
                commit_args.extend(["-p", parent_sha])
            commit_env = dict(plumb_env)
            commit_env.setdefault("GIT_AUTHOR_NAME", "Online Sync Mirror")
            commit_env.setdefault("GIT_AUTHOR_EMAIL", "online-sync@local")
            commit_env.setdefault("GIT_COMMITTER_NAME", "Online Sync Mirror")
            commit_env.setdefault("GIT_COMMITTER_EMAIL", "online-sync@local")
            mirror_sha = _run_git(str(repo_root), commit_args, env_extra=commit_env).stdout.strip()
            committed = True
        else:
            mirror_sha = parent_sha

        if mirror_sha:
            _run_git(str(repo_root), ["update-ref", REMOTE_MIRROR_REF, mirror_sha])
            if sync_live_branch and committed:
                _run_git(str(repo_root), ["update-ref", sync_live_branch, mirror_sha], check=False)
    finally:
        shutil.rmtree(stage_root, ignore_errors=True)
        if os.path.exists(idx_path):
            os.unlink(idx_path)

    _write_threads_cache(repo_root, threads, comments_cache)

    # Best-effort seed of incremental manifest so subsequent pulls skip full ZIP download
    if mirror_sha:
        try:
            expected_after = _list_repo_expected_paths(repo_root, mirror_sha, use_source_dir)
            seeded = _probe_socketio_manifest(client, project_id, expected_after, fetch_doc_contents=False)
            if seeded is not None:
                cur_files, cur_docs, _ = seeded
                _save_mirror_manifest(
                    git_dir,
                    {
                        "projectId": project_id,
                        "mirrorCommit": mirror_sha,
                        "useSourceDir": use_source_dir,
                        "files": cur_files,
                        "docs": cur_docs,
                        "updatedAt": int(time.time()),
                    },
                )
        except Exception:
            pass

    return {
        "ok": True,
        "committed": committed,
        "mirrorCommit": mirror_sha,
        "mirrorRef": REMOTE_MIRROR_REF,
    }


def _walk_root_folder(folder: dict) -> tuple[dict[str, str], dict[str, tuple[str, str]], str]:
    """Index folders and files relative to a given Overleaf folder node."""
    folders: dict[str, str] = {}
    files: dict[str, tuple[str, str]] = {}
    root_id = str(folder.get("_id") or folder.get("id") or "")
    folders[""] = root_id

    def walk(cur: dict, prefix: str) -> None:
        for d in cur.get("docs") or []:
            name = d.get("name")
            did = d.get("_id") or d.get("id")
            if name and did:
                p = f"{prefix}/{name}" if prefix else str(name)
                files[p] = ("doc", str(did))
        for f in cur.get("fileRefs") or []:
            name = f.get("name")
            fid = f.get("_id") or f.get("id")
            if name and fid:
                p = f"{prefix}/{name}" if prefix else str(name)
                files[p] = ("file", str(fid))
        for sub in cur.get("folders") or []:
            sname = sub.get("name")
            sid = sub.get("_id") or sub.get("id")
            if sname and sid:
                sub_p = f"{prefix}/{sname}" if prefix else str(sname)
                folders[sub_p] = str(sid)
                walk(sub, sub_p)

    walk(folder, "")
    return folders, files, root_id


def _index_entities(
    entities_json: dict | None,
    expected_paths: list[str] | None = None,
) -> tuple[dict[str, str], dict[str, tuple[str, str]], str]:
    """Build folder path -> id and file path -> (type, id) lookup from /project/<id>/entities or joinProject."""
    folders: dict[str, str] = {}
    files: dict[str, tuple[str, str]] = {}
    root_id = ""
    if not isinstance(entities_json, dict):
        return folders, files, root_id

    # Format A: `/entities` returns { project_id, entities: [{ path, type, ... }] } (modern Overleaf)
    ent_list = entities_json.get("entities")
    if isinstance(ent_list, list):
        for e in ent_list:
            if not isinstance(e, dict):
                continue
            p = str(e.get("path") or "").lstrip("/")
            t = str(e.get("type") or "")
            eid = str(e.get("id") or e.get("_id") or "")
            if p and eid:
                files[p] = (t, eid)
        return folders, files, root_id

    # Format B: rootFolder tree
    rf = entities_json.get("rootFolder")
    if isinstance(rf, list) and rf:
        rf = rf[0]
    if isinstance(rf, dict):
        def _folder_has_entries(fld: dict) -> bool:
            if fld.get("docs") or fld.get("fileRefs"):
                return True
            return any(isinstance(c, dict) and _folder_has_entries(c) for c in (fld.get("folders") or []))

        def _folder_has_docs(fld: dict) -> bool:
            if fld.get("docs"):
                return True
            return any(isinstance(c, dict) and _folder_has_docs(c) for c in (fld.get("folders") or []))

        def _score_candidate(
            cand_folders: dict[str, str], cand_files: dict[str, tuple[str, str]]
        ) -> tuple[int, int, int]:
            if not expected_paths:
                return (0, 0, 0)
            doc_hits = 0
            file_hits = 0
            dir_hits = 0
            for raw_p in expected_paths:
                rp = raw_p.lstrip("/")
                ent = cand_files.get(rp)
                if ent is not None:
                    if ent[0] == "doc":
                        doc_hits += 1
                    else:
                        file_hits += 1
                parent = str(Path(rp).parent).replace("\\", "/")
                if parent and parent != "." and parent in cand_folders:
                    dir_hits += 1
            return (doc_hits, file_hits, dir_hits)

        base_indexed = _walk_root_folder(rf)
        top_docs = rf.get("docs") or []
        top_file_refs = rf.get("fileRefs") or []
        top_folders = [
            c for c in (rf.get("folders") or []) if isinstance(c, dict) and str(c.get("name") or "") != "__MACOSX"
        ]
        if top_docs:
            return base_indexed

        populated_top_folders = [c for c in top_folders if _folder_has_entries(c)]
        base_score = _score_candidate(base_indexed[0], base_indexed[1])

        # Case 1: Clean single wrapper folder (mirrors `_extract_zip_safely`)
        if not top_file_refs and len(populated_top_folders) == 1:
            cand_indexed = _walk_root_folder(populated_top_folders[0])
            cand_score = _score_candidate(cand_indexed[0], cand_indexed[1])
            # Respect explicit wrapper-prefixed local repos if base matches better
            if expected_paths and base_score > cand_score:
                return base_indexed
            return cand_indexed

        # Case 2: Wrapper folder alongside a stray non-doc folder at root (e.g. prior upload)
        doc_folders = [c for c in top_folders if _folder_has_docs(c)]
        if len(doc_folders) == 1 and expected_paths:
            cand_indexed = _walk_root_folder(doc_folders[0])
            cand_score = _score_candidate(cand_indexed[0], cand_indexed[1])
            # Unwrap only when the unique doc folder matches at least as well as root
            # and actually matches at least one expected file or parent directory.
            if cand_score >= base_score and any(cand_score):
                return cand_indexed

        return base_indexed
    return folders, files, root_id


class _SimpleWebSocket:
    """Minimal zero-dependency RFC 6455 WebSocket client over Python stdlib."""

    _WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    _MAX_MSG_BYTES = 32 * 1024 * 1024

    def __init__(self, base_url: str, ws_path: str, headers: dict[str, str] | None = None, timeout: int = 20):
        parsed = urllib.parse.urlparse(base_url)
        use_tls = parsed.scheme == "https"
        host = parsed.hostname or ""
        port = parsed.port or (443 if use_tls else 80)
        raw_sock = socket.create_connection((host, port), timeout=timeout)
        if use_tls:
            ctx = ssl.create_default_context()
            self.sock: socket.socket = ctx.wrap_socket(raw_sock, server_hostname=host)
        else:
            self.sock = raw_sock
        self.sock.settimeout(timeout)

        ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
        host_header = f"{host}:{port}" if parsed.port else host
        req_lines = [
            f"GET {ws_path} HTTP/1.1",
            f"Host: {host_header}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {ws_key}",
            "Sec-WebSocket-Version: 13",
        ]
        for k, v in (headers or {}).items():
            req_lines.append(f"{k}: {v}")
        req_lines.append("")
        req_lines.append("")
        self.sock.sendall("\r\n".join(req_lines).encode("utf-8"))

        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("WebSocket handshake closed prematurely")
            buf += chunk
            if len(buf) > 65536:
                raise RuntimeError("WebSocket handshake response headers too large")
        head, self._leftover = buf.split(b"\r\n\r\n", 1)
        head_lines = head.decode("latin1", errors="replace").split("\r\n")
        status_line = head_lines[0] if head_lines else ""
        if " 401 " in status_line or " 403 " in status_line:
            raise AuthError(f"WebSocket 鉴权失败（{status_line}），请刷新平台 Cookie")
        if " 101 " not in status_line:
            raise RuntimeError(f"WebSocket upgrade rejected: {status_line}")

        resp_headers: dict[str, str] = {}
        for hline in head_lines[1:]:
            if ":" in hline:
                hk, hv = hline.split(":", 1)
                resp_headers[hk.strip().lower()] = hv.strip()
        expected_accept = base64.b64encode(
            hashlib.sha1((ws_key + self._WS_GUID).encode("ascii")).digest()
        ).decode("ascii")
        if resp_headers.get("sec-websocket-accept") != expected_accept:
            raise RuntimeError("WebSocket Sec-WebSocket-Accept mismatch")

    def _read_exact(self, n: int) -> bytes:
        out = bytearray()
        if self._leftover:
            take = min(n, len(self._leftover))
            out.extend(self._leftover[:take])
            self._leftover = self._leftover[take:]
        while len(out) < n:
            chunk = self.sock.recv(n - len(out))
            if not chunk:
                raise EOFError("WebSocket connection closed")
            out.extend(chunk)
        return bytes(out)

    def send_text(self, text: str) -> None:
        payload = text.encode("utf-8")
        mask = os.urandom(4)
        header = bytearray([0x81])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def recv_text(self) -> str:
        fragments: list[bytes] = []
        total_len = 0
        while True:
            b1, b2 = self._read_exact(2)
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read_exact(8))[0]
            if length > self._MAX_MSG_BYTES:
                raise RuntimeError(f"WebSocket frame too large ({length} B)")
            mask = self._read_exact(4) if masked else b""
            data = self._read_exact(length) if length else b""
            if masked:
                data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
            if opcode == 0x8:  # close
                raise EOFError("WebSocket closed by peer")
            if opcode == 0x9:  # ping -> pong (may arrive mid-fragmented message)
                self._send_pong(data)
                continue
            if opcode == 0xA:  # pong
                continue
            if opcode in (0x1, 0x2, 0x0):
                fragments.append(data)
                total_len += len(data)
                if total_len > self._MAX_MSG_BYTES:
                    raise RuntimeError(f"WebSocket message too large ({total_len} B)")
                if fin:
                    return b"".join(fragments).decode("utf-8", errors="replace")

    def _send_pong(self, payload: bytes) -> None:
        mask = os.urandom(4)
        header = bytearray([0x8A, 0x80 | len(payload)]) + bytearray(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def close(self) -> None:
        try:
            self.sock.close()
        except Exception:
            pass


_OT_TOKEN_RE = re.compile(r"\\[A-Za-z@]+\*?|[^\W_]+|\s+|.", re.DOTALL)


def _decode_overleaf_str(s: str) -> str:
    """Decode Overleaf Socket.IO 0.9 latin1-wrapped UTF-8 wire strings into real Unicode."""
    try:
        return s.encode("latin-1").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return s


def _encode_overleaf_str(s: str) -> str:
    """Encode real Unicode into Overleaf Socket.IO 0.9 latin1-wrapped UTF-8 wire strings."""
    return s.encode("utf-8").decode("latin-1")


def _detect_overleaf_latin1_wire(lines: list[str]) -> bool:
    """Detect whether joinDoc returned Overleaf 0.9 latin1-wrapped UTF-8 strings."""
    saw_wrapped = False
    for ln in lines:
        if ln.isascii():
            continue
        # Latin1-wrapped UTF-8 can only ever contain codepoints <= 0xFF;
        # any codepoint > 0xFF proves the server is already sending real Unicode.
        if any(ord(ch) > 0xFF for ch in ln):
            return False
        try:
            decoded = ln.encode("latin-1").decode("utf-8")
        except (UnicodeEncodeError, UnicodeDecodeError):
            # Real Unicode Latin-1 text (e.g. 'ü', '±', '°') fails raw UTF-8 decode
            return False
        if decoded != ln:
            saw_wrapped = True
    return saw_wrapped


def _utf16_len(text: str) -> int:
    if text.isascii():
        return len(text)
    return len(text.encode("utf-16-le")) // 2


def _build_utf16_offsets(text: str) -> list[int]:
    if text.isascii():
        return list(range(len(text) + 1))
    offsets = [0] * (len(text) + 1)
    pos = 0
    for i, ch in enumerate(text):
        pos += 2 if ord(ch) > 0xFFFF else 1
        offsets[i + 1] = pos
    return offsets


def apply_ot_ops_locally(text: str, ops: list[dict]) -> str:
    """Apply ShareJS text OT operations in exact JS UTF-16 code-unit space."""
    buf = bytearray(text.encode("utf-16-le"))
    for comp in ops:
        p = int(comp["p"])
        byte_p = p * 2
        if "d" in comp:
            del_bytes = str(comp["d"]).encode("utf-16-le")
            end = byte_p + len(del_bytes)
            actual = bytes(buf[byte_p:end])
            if actual != del_bytes:
                raise ValueError(
                    f"OT delete mismatch at UTF-16 offset {p}: expected {comp['d']!r}, got {actual.decode('utf-16-le', errors='replace')!r}"
                )
            del buf[byte_p:end]
        if "i" in comp:
            ins_bytes = str(comp["i"]).encode("utf-16-le")
            buf[byte_p:byte_p] = ins_bytes
    return buf.decode("utf-16-le")


def _refine_block_edits(
    old_blk: str, new_blk: str, base_offset: int
) -> list[tuple[int, int, str]]:
    """Refine a replaced line block into minimal token-level surgical edits."""
    old_toks = _OT_TOKEN_RE.findall(old_blk)
    new_toks = _OT_TOKEN_RE.findall(new_blk)

    # Guard performance on huge rewrites by falling back to sentence/chunk tokens first
    if len(old_toks) + len(new_toks) > 12000:
        sent_re = re.compile(r"[^.\n!?]+[.\n!?]*", re.DOTALL)
        old_toks = sent_re.findall(old_blk)
        new_toks = sent_re.findall(new_blk)

    tok_offsets = [0] * (len(old_toks) + 1)
    cur = 0
    for idx, tok in enumerate(old_toks):
        cur += len(tok)
        tok_offsets[idx + 1] = cur

    edits: list[tuple[int, int, str]] = []
    sm = difflib.SequenceMatcher(None, old_toks, new_toks, autojunk=False)
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            continue
        s = base_offset + tok_offsets[i1]
        e = base_offset + tok_offsets[i2]
        ins = "".join(new_toks[j1:j2])
        if s == e and not ins:
            continue
        edits.append((s, e, ins))
    return edits


def compute_surgical_ot_ops(old_text: str, new_text: str) -> list[dict]:
    """Compute minimal right-to-left ShareJS OT ops that preserve untouched comment anchors."""
    old_norm = old_text
    new_norm = new_text.replace("\r\n", "\n").replace("\r", "\n") if "\r" not in old_text else new_text
    if old_norm == new_norm:
        return []

    old_lines = old_norm.splitlines(keepends=True)
    new_lines = new_norm.splitlines(keepends=True)
    line_offsets = [0] * (len(old_lines) + 1)
    cur = 0
    for idx, ln in enumerate(old_lines):
        cur += len(ln)
        line_offsets[idx + 1] = cur

    raw_edits: list[tuple[int, int, str]] = []
    sm = difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False)
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            continue
        s = line_offsets[i1]
        e = line_offsets[i2]
        if tag == "delete":
            raw_edits.append((s, e, ""))
        elif tag == "insert":
            raw_edits.append((s, s, "".join(new_lines[j1:j2])))
        elif tag == "replace":
            old_blk = "".join(old_lines[i1:i2])
            new_blk = "".join(new_lines[j1:j2])
            raw_edits.extend(_refine_block_edits(old_blk, new_blk, s))

    if not raw_edits:
        return []

    # Sort strictly right-to-left (highest offset first) so earlier ops never shift later offsets
    raw_edits.sort(key=lambda item: (item[0], item[1]), reverse=True)
    for k in range(len(raw_edits) - 1):
        higher_s = raw_edits[k][0]
        lower_e = raw_edits[k + 1][1]
        if higher_s < lower_e:
            raise RuntimeError("Overlapping OT edit ranges detected; aborted safely")

    utf16_offsets = _build_utf16_offsets(old_norm)
    ops: list[dict] = []
    for s, e, ins in raw_edits:
        p = utf16_offsets[s]
        if e > s:
            ops.append({"p": p, "d": old_norm[s:e]})
        if ins:
            ops.append({"p": p, "i": ins})

    # Mandatory end-to-end local simulation check before any remote write
    simulated = apply_ot_ops_locally(old_norm, ops)
    if simulated != new_norm:
        raise RuntimeError("OT diff local verification failed; aborted with zero remote writes")
    return ops


def chunk_ot_ops(ops: list[dict], max_ops: int = 120, max_bytes: int = 28000) -> list[list[dict]]:
    """Split right-to-left OT ops into bounded packets while keeping same-offset d/i pairs atomic."""
    if not ops:
        return []
    groups: list[list[dict]] = []
    i = 0
    while i < len(ops):
        if i + 1 < len(ops) and ops[i].get("p") == ops[i + 1].get("p") and "d" in ops[i] and "i" in ops[i + 1]:
            groups.append([ops[i], ops[i + 1]])
            i += 2
        else:
            groups.append([ops[i]])
            i += 1

    chunks: list[list[dict]] = []
    cur_chunk: list[dict] = []
    cur_bytes = 2  # []
    for grp in groups:
        grp_bytes = len(json.dumps(grp, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        if cur_chunk and (len(cur_chunk) + len(grp) > max_ops or cur_bytes + grp_bytes > max_bytes):
            chunks.append(cur_chunk)
            cur_chunk = []
            cur_bytes = 2
        cur_chunk.extend(grp)
        cur_bytes += grp_bytes
    if cur_chunk:
        chunks.append(cur_chunk)
    return chunks


class OverleafRealtimeSession:
    """Dual-dialect Overleaf / Overleaf CE Socket.IO 0.9 real-time OT session."""

    def __init__(self, client: OverleafHttpClient, project_id: str, timeout: int = 25):
        self.client = client
        self.project_id = project_id
        self.timeout = timeout
        self.ws: _SimpleWebSocket | None = None
        self.project: dict | None = None
        self._ack_id = 1

    def connect(self) -> dict:
        ts_ms = int(time.time() * 1000)
        st, _, raw = self.client.request(
            "GET", f"/socket.io/1/?projectId={self.project_id}&t={ts_ms}", timeout=self.timeout
        )
        if st != 200:
            raise RuntimeError(f"Socket.IO handshake failed (HTTP {st})")
        sid = raw.decode("utf-8", errors="replace").split(":", 1)[0].strip()
        if not sid:
            raise RuntimeError("Socket.IO handshake returned empty session ID")

        self.ws = _SimpleWebSocket(
            self.client.base_url,
            f"/socket.io/1/websocket/{sid}?projectId={self.project_id}",
            headers={
                "Cookie": self.client.cookie_header,
                "Origin": self.client.base_url,
                "Referer": f"{self.client.base_url}/project/{self.project_id}",
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
            },
            timeout=self.timeout,
        )

        join_ack_prefix: str | None = None
        for _ in range(40):
            msg = self._recv_non_heartbeat()
            if msg.startswith("0::"):
                raise RuntimeError("Socket.IO session disconnected by server during connect")
            if msg.startswith("7::"):
                raise RuntimeError(f"Socket.IO server error: {msg[:200]}")
            if join_ack_prefix and msg.startswith(join_ack_prefix):
                args = json.loads(msg[len(join_ack_prefix) :])
                if isinstance(args, list) and len(args) >= 2:
                    if args[0]:
                        raise RuntimeError(f"joinProject rejected: {args[0]}")
                    if isinstance(args[1], dict):
                        self.project = args[1]
                        return self.project
            if msg.startswith("5:::"):
                ev = json.loads(msg[4:])
                ev_name = ev.get("name")
                ev_args = ev.get("args") or []
                # Dialect A: classic ShareLaTeX / self-hosted Overleaf CE pushes joinProjectResponse immediately
                if ev_name == "joinProjectResponse" and ev_args and isinstance(ev_args[0], dict):
                    proj = (
                        ev_args[0].get("project")
                        if isinstance(ev_args[0].get("project"), dict)
                        else (ev_args[0] if "rootFolder" in ev_args[0] else None)
                    )
                    if isinstance(proj, dict):
                        self.project = proj
                        return self.project
                # Dialect B: modern Overleaf / CE emits connectionAccepted and awaits joinProject
                if ev_name == "connectionAccepted" and not join_ack_prefix:
                    aid = self._next_ack()
                    join_ack_prefix = f"6:::{aid}+"
                    self.ws.send_text(
                        f"5:{aid}+::"
                        + json.dumps(
                            {"name": "joinProject", "args": [{"project_id": self.project_id}]},
                            separators=(",", ":"),
                        )
                    )
        raise RuntimeError("Timed out waiting for Overleaf project join response")

    def _next_ack(self) -> int:
        aid = self._ack_id
        self._ack_id += 1
        return aid

    def _recv_non_heartbeat(self) -> str:
        assert self.ws is not None
        for _ in range(40):
            msg = self.ws.recv_text()
            if msg.startswith("2::"):
                self.ws.send_text("2::")
                continue
            return msg
        raise RuntimeError("Too many Socket.IO heartbeats without response")

    def join_doc(self, doc_id: str) -> tuple[list[str], int, dict]:
        assert self.ws is not None
        aid = self._next_ack()
        ack_prefix = f"6:::{aid}+"
        self.ws.send_text(
            f"5:{aid}+::"
            + json.dumps(
                {"name": "joinDoc", "args": [doc_id, {"encodeRanges": True}]},
                separators=(",", ":"),
            )
        )
        for _ in range(40):
            msg = self._recv_non_heartbeat()
            if msg.startswith("0::"):
                raise RuntimeError("Socket.IO session disconnected by server during joinDoc")
            if msg.startswith("7::"):
                raise RuntimeError(f"Socket.IO error during joinDoc: {msg[:200]}")
            if msg.startswith(ack_prefix):
                dack = json.loads(msg[len(ack_prefix) :])
                if not isinstance(dack, list) or len(dack) < 3:
                    raise RuntimeError(f"Unexpected joinDoc reply: {dack!r}")
                if dack[0]:
                    raise RuntimeError(f"joinDoc rejected: {dack[0]}")
                lines = dack[1] if isinstance(dack[1], list) else []
                version = int(dack[2])
                ranges = dack[4] if len(dack) >= 5 and isinstance(dack[4], dict) else {}
                return lines, version, ranges
        raise RuntimeError(f"Timed out waiting for joinDoc({doc_id})")

    def apply_ot_chunks(
        self,
        doc_id: str,
        start_version: int,
        chunks: list[list[dict]],
        wire_latin1: bool = False,
    ) -> int:
        assert self.ws is not None
        cur_v = start_version
        for idx, chunk in enumerate(chunks):
            aid = self._next_ack()
            ack_prefix = f"6:::{aid}+"
            wire_chunk = (
                [
                    {
                        k: (_encode_overleaf_str(v) if k in ("d", "i") and isinstance(v, str) else v)
                        for k, v in op.items()
                    }
                    for op in chunk
                ]
                if wire_latin1
                else chunk
            )
            payload = {"doc": doc_id, "op": wire_chunk, "v": cur_v}
            self.ws.send_text(
                f"5:{aid}+::"
                + json.dumps(
                    {"name": "applyOtUpdate", "args": [doc_id, payload]},
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
            )

            applied_v: int | None = None
            for _ in range(80):
                msg = self._recv_non_heartbeat()
                if msg.startswith("0::"):
                    raise RuntimeError("Socket.IO session disconnected by server during applyOtUpdate")
                if msg.startswith("7::"):
                    raise RuntimeError(f"Socket.IO error during applyOtUpdate: {msg[:200]}")
                if msg.startswith(ack_prefix):
                    # Classic Overleaf Socket.IO 0.9 confirms via `otUpdateApplied` without
                    # requiring a `6:::` ack, but still surface explicit rejection acks immediately.
                    raw_ack = msg[len(ack_prefix) :]
                    ack_args = json.loads(raw_ack) if raw_ack else []
                    if isinstance(ack_args, list) and ack_args and ack_args[0]:
                        raise RuntimeError(f"applyOtUpdate rejected (chunk {idx + 1}/{len(chunks)}): {ack_args[0]}")
                elif msg.startswith("5:::"):
                    ev = json.loads(msg[4:])
                    ev_name = ev.get("name")
                    ev_args = ev.get("args") or []
                    if ev_name == "otUpdateError":
                        raise RuntimeError(f"Server otUpdateError (chunk {idx + 1}/{len(chunks)}): {ev_args}")
                    if ev_name == "otUpdateApplied" and ev_args and isinstance(ev_args[0], dict):
                        applied = ev_args[0]
                        ev_doc = applied.get("doc")
                        if ev_doc and ev_doc != doc_id:
                            continue
                        # An op-ful broadcast means a collaborator edited this doc concurrently!
                        if applied.get("op"):
                            raise RuntimeError(
                                "检测到合作者正在同时在线编辑该文档，已安全中止 OT 推送以防冲突，请先重新拉取检查。"
                            )
                        applied_v = int(applied.get("v", cur_v))
                if applied_v is not None:
                    break

            if applied_v is None:
                raise RuntimeError(
                    f"Timed out waiting for otUpdateApplied confirmation (chunk {idx + 1}/{len(chunks)})"
                )
            cur_v = applied_v + 1
        return cur_v

    def leave_doc(self, doc_id: str) -> None:
        if not self.ws:
            return
        try:
            self.ws.send_text(
                "5:::" + json.dumps({"name": "leaveDoc", "args": [doc_id]}, separators=(",", ":"))
            )
        except Exception:
            pass

    def close(self) -> None:
        if not self.ws:
            return
        try:
            self.ws.send_text("0::")
        except Exception:
            pass
        self.ws.close()
        self.ws = None


def _fetch_root_folder_via_socketio(client: OverleafHttpClient, project_id: str) -> dict | None:
    """Fallback to fetch rootFolder IDs via Overleaf Socket.IO when /entities lacks folder IDs."""
    sess = OverleafRealtimeSession(client, project_id, timeout=15)
    try:
        return sess.connect()
    except Exception:
        return None
    finally:
        sess.close()


def cmd_push(req: dict) -> dict:
    base_url = str(req["baseUrl"])
    project_id = str(req["projectId"])
    cookie = str(req["cookie"])
    worktree_path = Path(req["worktreePath"])
    actions = req.get("actions") or []
    allow_delete = bool(req.get("allowDelete"))

    expected_remote_paths = [
        str(a.get("remotePath") or a.get("file") or "").lstrip("/")
        for a in actions
        if str(a.get("remotePath") or a.get("file") or "").strip()
    ]

    client = OverleafHttpClient(base_url, cookie)
    csrf, entities = client.fetch_csrf_and_entities(project_id)
    folders, files_map, root_folder_id = _index_entities(entities, expected_paths=expected_remote_paths)

    has_text_updates = any(
        str(a.get("action") or "update") == "update" and str(a.get("kind") or "") == "text"
        for a in actions
    )

    # Open one live Socket.IO session up front whenever updating text docs (or needing rootFolder IDs)
    # so existing .tex/.bib documents use surgical comment-preserving OT instead of destructive /upload.
    rt_session: OverleafRealtimeSession | None = None
    rt_connect_error: str | None = None
    if has_text_updates or not root_folder_id:
        candidate = OverleafRealtimeSession(client, project_id, timeout=25)
        try:
            proj_meta = candidate.connect()
            rt_session = candidate
            if proj_meta:
                sf, sfiles, sroot = _index_entities(proj_meta, expected_paths=expected_remote_paths)
                if sroot:
                    folders, files_map, root_folder_id = sf, sfiles, sroot
        except AuthError:
            candidate.close()
            raise
        except Exception as exc:
            candidate.close()
            rt_connect_error = str(exc)

    try:
        if not root_folder_id:
            # Try extracting root_folder_id directly from project HTML bootstrap JSON
            st, _, raw = client.request(
                "GET",
                f"/project/{project_id}",
                headers={"Accept": "text/html,*/*"},
                timeout=25,
            )
            if st == 200:
                html = raw.decode("utf-8", errors="replace")
                m = re.search(r'"rootFolder"\s*:\s*\[\s*\{\s*"_id"\s*:\s*"([a-f0-9]{24})"', html)
                if m:
                    root_folder_id = m.group(1)
                    folders[""] = root_folder_id

        if not root_folder_id:
            return {
                "ok": False,
                "pushedCount": 0,
                "deletedCount": 0,
                "otDocsCount": 0,
                "otOpsCount": 0,
                "preservedCommentsCount": 0,
                "uploadedCount": 0,
                "failedFiles": [],
                "summary": "无法获取线上项目根目录 ID",
                "error": "未能从目标 LaTeX 平台获取项目 rootFolder ID（请确认 Cookie 有效且对该项目具有编辑权限）。",
            }

        def ensure_folder_id(rel_dir: str) -> str:
            clean = rel_dir.strip("/")
            if not clean or clean == ".":
                return root_folder_id
            if clean in folders:
                return folders[clean]
            parts = clean.split("/")
            parent_path = ""
            parent_id = root_folder_id
            for p in parts:
                cur_path = f"{parent_path}/{p}" if parent_path else p
                if cur_path in folders:
                    parent_id = folders[cur_path]
                else:
                    parent_id = client.create_folder(project_id, csrf, parent_id, p)
                    folders[cur_path] = parent_id
                parent_path = cur_path
            return parent_id

        pushed_count = 0
        deleted_count = 0
        ot_docs_count = 0
        ot_ops_total = 0
        preserved_comments_total = 0
        uploaded_count = 0
        failed: list[dict[str, str]] = []

        for act in actions:
            local_rel = str(act.get("file") or "")
            remote_rel = str(act.get("remotePath") or local_rel).lstrip("/")
            op = str(act.get("action") or "update")
            kind = str(act.get("kind") or "binary")
            if not local_rel or not remote_rel:
                continue

            try:
                if op == "delete":
                    if not allow_delete:
                        continue
                    target_ent = files_map.get(remote_rel)
                    if not target_ent:
                        continue
                    client.delete_entity(project_id, csrf, target_ent[0], target_ent[1])
                    deleted_count += 1
                else:
                    abs_local = worktree_path / local_rel
                    if not abs_local.is_file():
                        failed.append({"file": local_rel, "error": "本地文件不存在"})
                        continue

                    target_ent = files_map.get(remote_rel)
                    if target_ent is None and op == "update" and kind == "text":
                        # Unambiguous suffix fallback (e.g. remote project wrapped in a top-level folder)
                        suffix = f"/{remote_rel}"
                        doc_hits = [
                            (k, v)
                            for k, v in files_map.items()
                            if v[0] == "doc" and (k == remote_rel or k.endswith(suffix))
                        ]
                        if len(doc_hits) == 1:
                            target_ent = doc_hits[0][1]

                    is_text_update = op == "update" and kind == "text" and not (
                        target_ent is not None and target_ent[0] == "file"
                    )

                    if is_text_update:
                        # Fail closed for existing text docs: NEVER silently overwrite via /upload
                        # because whole-file replacement destroys inline comment anchors.
                        if rt_session is None:
                            reason = rt_connect_error or "无法建立 Socket.IO 实时通道"
                            failed.append(
                                {
                                    "file": local_rel,
                                    "error": f"为保护线上批注锚点已拒绝整文件覆盖上传（实时 OT 连接失败：{reason}）",
                                }
                            )
                            continue
                        if target_ent is None or target_ent[0] != "doc":
                            known_docs = sorted(k for k, v in files_map.items() if v[0] == "doc")[:8]
                            hint = f"；已索引文档：{', '.join(known_docs)}" if known_docs else "（目录树未索引到任何 doc）"
                            failed.append(
                                {
                                    "file": local_rel,
                                    "error": f"未在线上项目目录树中找到文本文档 {remote_rel}{hint}（已安全中止以防覆盖异常）",
                                }
                            )
                            continue
                        doc_id = target_ent[1]
                        doc_lines, version, ranges = rt_session.join_doc(doc_id)
                        try:
                            wire_latin1 = _detect_overleaf_latin1_wire(doc_lines)
                            decoded_lines = [_decode_overleaf_str(ln) for ln in doc_lines] if wire_latin1 else doc_lines
                            remote_text = "\n".join(decoded_lines)
                            local_text = abs_local.read_text(encoding="utf-8")
                            ops = compute_surgical_ot_ops(remote_text, local_text)
                            if ops:
                                chunks = chunk_ot_ops(ops)
                                # Verify chunk-by-chunk replay locally before sending any packet
                                sim_chunked = remote_text
                                for ch in chunks:
                                    sim_chunked = apply_ot_ops_locally(sim_chunked, ch)
                                expected_local = local_text.replace("\r\n", "\n").replace("\r", "\n") if "\r" not in remote_text else local_text
                                if sim_chunked != expected_local:
                                    raise RuntimeError("OT chunked replay verification failed; aborted with zero remote writes")
                                # Overleaf 0.9 wraps inbound `joinDoc` lines in latin1-UTF8,
                                # but outbound `applyOtUpdate` parses standard UTF-8 JSON directly.
                                rt_session.apply_ot_chunks(doc_id, version, chunks, wire_latin1=False)
                                ot_ops_total += len(ops)
                            ot_docs_count += 1
                            preserved_comments_total += len((ranges or {}).get("comments") or [])
                            pushed_count += 1
                        finally:
                            rt_session.leave_doc(doc_id)
                    else:
                        parent_dir = str(Path(remote_rel).parent).replace("\\", "/")
                        if parent_dir == ".":
                            parent_dir = ""
                        fname = Path(remote_rel).name
                        folder_id = ensure_folder_id(parent_dir)
                        client.upload_file(project_id, csrf, folder_id, fname, abs_local.read_bytes())
                        uploaded_count += 1
                        pushed_count += 1
            except Exception as exc:
                failed.append({"file": local_rel, "error": str(exc)})

        ok = len(failed) == 0
        summary_parts: list[str] = []
        if ot_docs_count > 0:
            ot_desc = f"{ot_docs_count} 个文本已无损 OT 同步（{ot_ops_total} 处差分"
            if preserved_comments_total > 0:
                ot_desc += f" · 保留 {preserved_comments_total} 条线上批注"
            ot_desc += "）"
            summary_parts.append(ot_desc)
        if uploaded_count > 0:
            summary_parts.append(f"{uploaded_count} 个图片/新文件已上传")
        if deleted_count > 0:
            summary_parts.append(f"删除 {deleted_count} 个")
        summary = "；".join(summary_parts) if summary_parts else f"已同步 {pushed_count} 个文件"
        if failed:
            summary += f"（{len(failed)} 个失败）"
        return {
            "ok": ok,
            "pushedCount": pushed_count,
            "deletedCount": deleted_count,
            "otDocsCount": ot_docs_count,
            "otOpsCount": ot_ops_total,
            "preservedCommentsCount": preserved_comments_total,
            "uploadedCount": uploaded_count,
            "failedFiles": failed,
            "summary": summary,
            **({"error": failed[0]["error"]} if failed else {}),
        }
    finally:
        if rt_session is not None:
            rt_session.close()


def main() -> int:
    try:
        raw_in = sys.stdin.read()
        req = json.loads(raw_in)
        cmd = req.get("cmd")
        if cmd == "pull_check":
            res = cmd_pull_check(req)
        elif cmd == "push":
            res = cmd_push(req)
        else:
            res = {"ok": False, "error": f"未知命令：{cmd}"}
        print(json.dumps(res, ensure_ascii=False))
        return 0
    except AuthError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 0


if __name__ == "__main__":
    sys.exit(main())
