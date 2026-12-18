#!/usr/bin/env python3
"""Self-contained Overleaf & self-hosted Overleaf CE / ShareLaTeX sync bridge.

Uses Python standard library only (zero external packages or scripts).
Reads all configuration and credentials strictly from stdin JSON (never CLI args)
so cookies never appear in process listings, logs, or repository files.

Commands (via stdin JSON `cmd`):
  - `pull_check`: Read-only pull of remote ZIP + threads into local main repo
    (writing threads to the plugin's OS cache path when provided) to detect
    concurrent collaborator edits or new review comments before pushing.
  - `push`: Incremental upload (and optional delete) of explicitly confirmed
    changed text and binary/image files using Overleaf/ShareLaTeX HTTP + CSRF APIs.
"""

from __future__ import annotations

import base64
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
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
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


def _run_git(cwd: str, args: list[str], check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", "-C", cwd, *args],
        capture_output=True,
        text=True,
        check=check,
        timeout=30,
    )


def _detect_source_subdir(repo_root: Path) -> bool:
    return (repo_root / "source").is_dir()


def cmd_pull_check(req: dict) -> dict:
    base_url = str(req["baseUrl"])
    project_id = str(req["projectId"])
    cookie = str(req["cookie"])
    repo_root = Path(req["repoRoot"])
    default_branch = str(req.get("defaultBranch") or "main")

    # Refuse to touch main checkout if it has uncommitted edits
    dirty = _run_git(str(repo_root), ["status", "--porcelain"]).stdout.strip()
    if dirty:
        return {
            "ok": False,
            "error": "本地主仓存在未提交修改，无法安全执行线上只读拉取，请先清理或提交主仓改动。",
        }
    cur_branch = _run_git(str(repo_root), ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()
    if cur_branch != default_branch:
        return {
            "ok": False,
            "error": f"主仓当前检出在 {cur_branch} 而非 {default_branch}，请切回 {default_branch} 后再同步。",
        }

    client = OverleafHttpClient(base_url, cookie)
    zip_bytes = client.fetch_project_zip(project_id)
    threads = client.fetch_threads(project_id)

    use_source_dir = _detect_source_subdir(repo_root)
    if use_source_dir:
        _extract_zip_safely(zip_bytes, repo_root / "source")
    else:
        # Preserve .git and review_history when flat layout
        tmp_extract = repo_root / ".lrs_pull_tmp"
        try:
            rels = _extract_zip_safely(zip_bytes, tmp_extract)
            for item in list(repo_root.iterdir()):
                if item.name in (".git", "review_history", ".lrs_pull_tmp") or item.name.endswith(".revise-review.json"):
                    continue
                if item.is_dir():
                    shutil.rmtree(item)
                else:
                    item.unlink()
            for rel in rels:
                src = tmp_extract / rel
                dst = repo_root / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(src), str(dst))
        finally:
            if tmp_extract.exists():
                shutil.rmtree(tmp_extract, ignore_errors=True)

    if threads is not None:
        comments_cache = str(req.get("commentsCachePath") or "").strip()
        if comments_cache:
            existing_path = Path(comments_cache)
            existing_path.parent.mkdir(parents=True, exist_ok=True)
        else:
            rh = repo_root / "review_history"
            rh.mkdir(parents=True, exist_ok=True)
            existing_path = rh / "comments.json"
        # Preserve existing anchors when pulling generic thread JSON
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

    _run_git(str(repo_root), ["add", "-A"])
    # Never commit studio session files
    _run_git(str(repo_root), ["reset", "-q", "--", "*.revise-review.json"], check=False)
    diff_rc = _run_git(str(repo_root), ["diff", "--cached", "--quiet"], check=False).returncode
    committed = False
    if diff_rc != 0:
        _run_git(str(repo_root), ["commit", "-q", "-m", f"Overleaf pre-push pull sync ({project_id[:8]})"])
        committed = True
    return {"ok": True, "committed": committed}


def _index_entities(entities_json: dict | None) -> tuple[dict[str, str], dict[str, tuple[str, str]], str]:
    """Build folder path -> id and file path -> (type, id) lookup from /project/<id>/entities."""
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
        root_id = str(rf.get("_id") or "")
        folders[""] = root_id

        def walk(folder: dict, prefix: str) -> None:
            for d in folder.get("docs") or []:
                name, did = d.get("name"), d.get("_id")
                if name and did:
                    p = f"{prefix}/{name}" if prefix else str(name)
                    files[p] = ("doc", str(did))
            for f in folder.get("fileRefs") or []:
                name, fid = f.get("name"), f.get("_id")
                if name and fid:
                    p = f"{prefix}/{name}" if prefix else str(name)
                    files[p] = ("file", str(fid))
            for sub in folder.get("folders") or []:
                sname, sid = sub.get("name"), sub.get("_id")
                if sname and sid:
                    sub_p = f"{prefix}/{sname}" if prefix else str(sname)
                    folders[sub_p] = str(sid)
                    walk(sub, sub_p)

        walk(rf, "")
    return folders, files, root_id


class _SimpleWebSocket:
    """Minimal zero-dependency RFC 6455 WebSocket client over Python stdlib."""

    def __init__(self, base_url: str, ws_path: str, headers: dict[str, str] | None = None, timeout: int = 15):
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
        head, self._leftover = buf.split(b"\r\n\r\n", 1)
        status_line = head.split(b"\r\n", 1)[0].decode("latin1", errors="replace")
        if " 101 " not in status_line:
            raise RuntimeError(f"WebSocket upgrade rejected: {status_line}")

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
        while True:
            b1, b2 = self._read_exact(2)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else b""
            data = self._read_exact(length) if length else b""
            if masked:
                data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
            if opcode == 0x8:  # close
                raise EOFError("WebSocket closed by peer")
            if opcode == 0x9:  # ping -> pong
                self._send_pong(data)
                continue
            if opcode in (0x1, 0x2, 0x0):
                return data.decode("utf-8", errors="replace")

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


def _fetch_root_folder_via_socketio(client: OverleafHttpClient, project_id: str) -> dict | None:
    """Fallback to fetch rootFolder IDs via Overleaf Socket.IO when /entities lacks folder IDs."""
    try:
        ts_ms = int(time.time() * 1000)
        st, _, raw = client.request("GET", f"/socket.io/1/?projectId={project_id}&t={ts_ms}", timeout=15)
        if st != 200:
            return None
        sid = raw.decode("utf-8", errors="replace").split(":", 1)[0].strip()
        if not sid:
            return None
        ws = _SimpleWebSocket(
            client.base_url,
            f"/socket.io/1/websocket/{sid}?projectId={project_id}",
            headers={
                "Cookie": client.cookie_header,
                "Origin": client.base_url,
                "Referer": f"{client.base_url}/project/{project_id}",
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
            },
            timeout=15,
        )
        try:
            for _ in range(25):
                msg = ws.recv_text()
                if msg.startswith("2::"):
                    ws.send_text("2::")
                    continue
                if msg.startswith("5:::"):
                    ev = json.loads(msg[4:])
                    if ev.get("name") == "connectionAccepted":
                        ws.send_text(
                            "5:1+::"
                            + json.dumps({"name": "joinProject", "args": [{"project_id": project_id}]})
                        )
                elif msg.startswith("6:::1+"):
                    args = json.loads(msg[6:])
                    if isinstance(args, list) and len(args) >= 2 and isinstance(args[1], dict):
                        return args[1]
                    break
        finally:
            ws.close()
    except Exception:
        return None
    return None


def cmd_push(req: dict) -> dict:
    base_url = str(req["baseUrl"])
    project_id = str(req["projectId"])
    cookie = str(req["cookie"])
    worktree_path = Path(req["worktreePath"])
    actions = req.get("actions") or []
    allow_delete = bool(req.get("allowDelete"))

    client = OverleafHttpClient(base_url, cookie)
    csrf, entities = client.fetch_csrf_and_entities(project_id)
    folders, files_map, root_folder_id = _index_entities(entities)

    if not root_folder_id:
        proj_meta = _fetch_root_folder_via_socketio(client, project_id)
        if proj_meta:
            folders, files_map, root_folder_id = _index_entities(proj_meta)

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
    failed: list[dict[str, str]] = []

    for act in actions:
        local_rel = str(act.get("file") or "")
        remote_rel = str(act.get("remotePath") or local_rel).lstrip("/")
        op = str(act.get("action") or "update")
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
                parent_dir = str(Path(remote_rel).parent).replace("\\", "/")
                if parent_dir == ".":
                    parent_dir = ""
                fname = Path(remote_rel).name
                folder_id = ensure_folder_id(parent_dir)
                client.upload_file(project_id, csrf, folder_id, fname, abs_local.read_bytes())
                pushed_count += 1
        except Exception as exc:
            failed.append({"file": local_rel, "error": str(exc)})

    ok = len(failed) == 0
    summary = f"已同步 {pushed_count} 个文件" + (f"，删除 {deleted_count} 个" if deleted_count else "")
    if failed:
        summary += f"，{len(failed)} 个失败"
    return {
        "ok": ok,
        "pushedCount": pushed_count,
        "deletedCount": deleted_count,
        "failedFiles": failed,
        "summary": summary,
        **({"error": failed[0]["error"]} if failed else {}),
    }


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
