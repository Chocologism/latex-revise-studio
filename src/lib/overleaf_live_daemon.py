#!/usr/bin/env python3
"""Persistent zero-dependency Overleaf / Overleaf CE real-time Socket.IO daemon.

Maintains a live Socket.IO session for an active paper in LaTeX Revise Studio v1.0:
- Tracks online collaborators & real-time cursor positions (`clientTracking.*`)
- Streams incoming collaborator edits (`otUpdateApplied`) into an in-memory cloud buffer
- Executes per-hunk surgical OT pushes (`push_hunk`) in ~200 ms without touching unreviewed local edits
- Auto-reconnects on transient disconnects and exits immediately when stdin closes (zero orphans)
"""

from __future__ import annotations

import json
import os
import queue
import select
import ssl
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

import overleaf_sync_bridge as bridge  # noqa: E402

PALETTE = [
    "#8b5cf6",  # violet
    "#ec4899",  # pink
    "#f59e0b",  # amber
    "#06b6d4",  # cyan
    "#10b981",  # emerald
    "#f97316",  # orange
    "#3b82f6",  # blue
]


def _emit(obj: dict) -> None:
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def _ws_has_data(ws: bridge._SimpleWebSocket, wait_sec: float = 0.12) -> bool:
    if getattr(ws, "_leftover", b""):
        return True
    sock = ws.sock
    if isinstance(sock, ssl.SSLSocket) and sock.pending() > 0:
        return True
    r, _, _ = select.select([sock], [], [], wait_sec)
    return bool(r)


def _utf16_offset_to_py_index(text: str, utf16_pos: int) -> int:
    if utf16_pos <= 0 or not text:
        return 0
    if text.isascii():
        return min(len(text), utf16_pos)
    cur = 0
    for idx, ch in enumerate(text):
        if cur >= utf16_pos:
            return idx
        cur += 2 if ord(ch) > 0xFFFF else 1
    return len(text)


def _maybe_decode_wire_str(s: str) -> str:
    if not s or s.isascii():
        return s
    if bridge._detect_overleaf_latin1_wire([s]):
        return bridge._decode_overleaf_str(s)
    return s


def locate_unique_hunk_span(
    cloud_text: str,
    old_text: str,
    context_before: str,
    context_after: str,
    old_start_line: int,
) -> tuple[int, int] | None:
    """Locate exact `[start, end)` character span of `old_text` inside `cloud_text`.

    Fails closed (returns None) whenever `old_text` moved ambiguously or was concurrently
    modified in the cloud, guaranteeing per-hunk push never patches the wrong paragraph.
    """
    norm_cloud = cloud_text
    norm_old = old_text.replace("\r\n", "\n").replace("\r", "\n") if "\r" not in norm_cloud else old_text
    ctx_b = context_before.replace("\r\n", "\n").replace("\r", "\n") if "\r" not in norm_cloud else context_before
    ctx_a = context_after.replace("\r\n", "\n").replace("\r", "\n") if "\r" not in norm_cloud else context_after

    # Build line start offset lookup for proximity tie-breaking
    lines = norm_cloud.splitlines(keepends=True)
    line_starts = [0]
    acc = 0
    for ln in lines:
        acc += len(ln)
        line_starts.append(acc)

    approx_offset = line_starts[min(max(0, old_start_line - 1), len(line_starts) - 1)]

    if norm_old:
        # 1. Exact full context anchor: contextBefore + '\n' + oldText + '\n' + contextAfter
        patterns: list[tuple[str, int, int]] = []
        b_join = f"{ctx_b}\n" if ctx_b else ""
        a_join = f"\n{ctx_a}" if ctx_a else ""
        if b_join and a_join:
            patterns.append((f"{b_join}{norm_old}{a_join}", len(b_join), len(norm_old)))
        if b_join:
            patterns.append((f"{b_join}{norm_old}", len(b_join), len(norm_old)))
        if a_join:
            patterns.append((f"{norm_old}{a_join}", 0, len(norm_old)))
        patterns.append((norm_old, 0, len(norm_old)))

        for pat, lead, span_len in patterns:
            hits: list[int] = []
            pos = 0
            while True:
                idx = norm_cloud.find(pat, pos)
                if idx < 0:
                    break
                hits.append(idx + lead)
                pos = idx + 1
            if len(hits) == 1:
                s = hits[0]
                return (s, s + span_len)
            if len(hits) > 1 and lead + len(a_join) > 0:
                # Context matched multiple identical blocks; pick closest if within 15 lines
                best = min(hits, key=lambda h: abs(h - approx_offset))
                if abs(best - approx_offset) < 1200:
                    return (best, best + span_len)
        return None

    # Pure insertion (`old_text == ""`): anchor between context_before and context_after,
    # using line-offset proximity (`approx_offset`) to disambiguate repeated context (e.g. `.bib` entry closings `}`)
    def _pick_closest_ins(candidates: list[int], max_dist: int = 1600) -> tuple[int, int] | None:
        if not candidates:
            return None
        if len(candidates) == 1:
            return (candidates[0], candidates[0])
        best = min(candidates, key=lambda c: abs(c - approx_offset))
        if abs(best - approx_offset) <= max_dist:
            return (best, best)
        return None

    def _find_ctx_b_hits(require_line_start: bool = True) -> list[int]:
        out: list[int] = []
        pos = 0
        while True:
            idx = norm_cloud.find(ctx_b, pos)
            if idx < 0:
                break
            pos = idx + 1
            if require_line_start and idx > 0 and norm_cloud[idx - 1] != "\n":
                continue
            ins_at = idx + len(ctx_b)
            if ins_at < len(norm_cloud) and norm_cloud[ins_at] == "\r":
                ins_at += 1
            if ins_at < len(norm_cloud) and norm_cloud[ins_at] == "\n":
                ins_at += 1
            out.append(ins_at)
        return out

    if ctx_b and ctx_a:
        for seam in (f"{ctx_b}\n{ctx_a}", f"{ctx_b}\r\n{ctx_a}", f"{ctx_b}\n\n{ctx_a}"):
            hits: list[int] = []
            pos = 0
            while True:
                idx = norm_cloud.find(seam, pos)
                if idx < 0:
                    break
                pos = idx + 1
                ins_at = idx + len(ctx_b)
                if ins_at < len(norm_cloud) and norm_cloud[ins_at] == "\r":
                    ins_at += 1
                if ins_at < len(norm_cloud) and norm_cloud[ins_at] == "\n":
                    ins_at += 1
                hits.append(ins_at)
            picked = _pick_closest_ins(hits)
            if picked is not None:
                return picked
        picked_b = _pick_closest_ins(_find_ctx_b_hits(True) or _find_ctx_b_hits(False))
        if picked_b is not None:
            return picked_b
    elif ctx_b:
        # Fast exact EOF anchor when inserting new lines at the end of a file
        stripped_cloud = norm_cloud.rstrip("\r\n")
        if old_start_line >= max(1, len(lines)) and stripped_cloud.endswith(ctx_b):
            return (len(norm_cloud), len(norm_cloud))
        picked_b = _pick_closest_ins(_find_ctx_b_hits(True) or _find_ctx_b_hits(False))
        if picked_b is not None:
            return picked_b
    elif ctx_a:
        if old_start_line <= 2 and norm_cloud.startswith(ctx_a):
            return (0, 0)
        hits_a: list[int] = []
        pos = 0
        while True:
            idx = norm_cloud.find(ctx_a, pos)
            if idx < 0:
                break
            pos = idx + 1
            if idx > 0 and norm_cloud[idx - 1] != "\n":
                continue
            hits_a.append(idx)
        picked_a = _pick_closest_ins(hits_a)
        if picked_a is not None:
            return picked_a
    elif not norm_cloud.strip():
        return (0, 0)

    return None


@dataclass
class LiveDocBuffer:
    doc_id: str
    remote_path: str
    local_file: str
    version: int
    text: str
    wire_latin1: bool = False
    comments_count: int = 0
    last_edited_by: str | None = None
    last_edited_color: str | None = None
    last_edited_at: int | None = None


@dataclass
class CollaboratorPresence:
    client_id: str
    user_id: str
    name: str
    email: str
    color: str
    doc_id: str | None = None
    file: str | None = None
    row: int | None = None  # 1-based
    column: int | None = None  # 0-based
    connected: bool = True
    last_active_at: int = field(default_factory=lambda: int(time.time() * 1000))
    is_self: bool = False

    def to_json(self) -> dict:
        out = {
            "clientId": self.client_id,
            "userId": self.user_id,
            "name": self.name,
            "color": self.color,
            "connected": self.connected,
            "lastActiveAt": self.last_active_at,
            "isSelf": self.is_self,
        }
        if self.email:
            out["email"] = self.email
        if self.doc_id:
            out["docId"] = self.doc_id
        if self.file:
            out["file"] = self.file
        if self.row is not None:
            out["row"] = self.row
        if self.column is not None:
            out["column"] = self.column
        return out


class OverleafLiveDaemon:
    def __init__(self, cfg: dict):
        self.base_url = str(cfg["baseUrl"]).rstrip("/")
        self.project_id = str(cfg["projectId"])
        self.cookie = str(cfg["cookie"])
        self.has_source_subdir = bool(cfg.get("hasSourceSubdir", False))
        self.expected_paths: list[str] = list(cfg.get("expectedPaths") or [])
        self.self_user_id: str = ""
        self.self_client_id: str = ""

        self.roster: dict[str, tuple[str, str, str]] = {}  # user_id -> (name, email, color)
        self.color_by_key: dict[str, str] = {}
        self.docs_by_id: dict[str, LiveDocBuffer] = {}
        self.docs_by_file: dict[str, LiveDocBuffer] = {}
        self.presences: dict[str, CollaboratorPresence] = {}  # client_id -> presence

        self.cmd_queue: queue.Queue[dict | None] = queue.Queue()
        self.stop_requested = False
        self.sess: bridge.OverleafRealtimeSession | None = None

    def _assign_color(self, key: str) -> str:
        if key not in self.color_by_key:
            self.color_by_key[key] = PALETTE[len(self.color_by_key) % len(PALETTE)]
        return self.color_by_key[key]

    def _remote_to_local_path(self, remote_rel: str) -> str:
        clean = remote_rel.lstrip("/")
        if self.has_source_subdir and not clean.startswith("source/"):
            return f"source/{clean}"
        return clean

    def _index_roster(self, proj: dict) -> None:
        members: list[dict] = []
        if isinstance(proj.get("owner"), dict):
            members.append(proj["owner"])
        for m in proj.get("members") or []:
            if isinstance(m, dict):
                members.append(m)
        for m in members:
            uid = str(m.get("_id") or m.get("id") or "")
            if not uid:
                continue
            first = str(m.get("first_name") or "").strip()
            last = str(m.get("last_name") or "").strip()
            email = str(m.get("email") or "").strip()
            name = f"{first} {last}".strip() or (email.split("@")[0] if email else f"User-{uid[:6]}")
            color = self._assign_color(uid)
            self.roster[uid] = (name, email, color)

    def _resolve_user_identity(self, user_id: str, first_name: str = "", last_name: str = "", email: str = "") -> tuple[str, str, str]:
        if user_id and user_id in self.roster:
            return self.roster[user_id]
        full = f"{first_name.strip()} {last_name.strip()}".strip()
        em = email.strip()
        name = full or (em.split("@")[0] if em else (f"User-{user_id[:6]}" if user_id else "线上协作者"))
        color = self._assign_color(user_id or name)
        if user_id:
            self.roster[user_id] = (name, em, color)
        return name, em, color

    def _connect_and_join_all(self) -> None:
        client = bridge.OverleafHttpClient(self.base_url, self.cookie)
        sess = bridge.OverleafRealtimeSession(client, self.project_id, timeout=20)
        proj = sess.connect()
        self.sess = sess
        self._index_roster(proj)

        _, files_map, _ = bridge._index_entities(proj, expected_paths=self.expected_paths or None)
        self.docs_by_id.clear()
        self.docs_by_file.clear()

        text_exts = (".tex", ".bib", ".sty", ".cls", ".bst", ".txt")
        doc_entries = [
            (remote_rel, eid)
            for remote_rel, (kind, eid) in sorted(files_map.items())
            if kind == "doc" and remote_rel.lower().endswith(text_exts)
        ][:30]

        for remote_rel, doc_id in doc_entries:
            raw_lines, ver, ranges = sess.join_doc(doc_id)
            wire_l1 = bridge._detect_overleaf_latin1_wire(raw_lines)
            dec_lines = [bridge._decode_overleaf_str(ln) for ln in raw_lines] if wire_l1 else raw_lines
            local_file = self._remote_to_local_path(remote_rel)
            buf = LiveDocBuffer(
                doc_id=doc_id,
                remote_path=remote_rel,
                local_file=local_file,
                version=ver,
                text="\n".join(dec_lines),
                wire_latin1=wire_l1,
                comments_count=len((ranges or {}).get("comments") or []),
            )
            self.docs_by_id[doc_id] = buf
            self.docs_by_file[local_file] = buf

        self._fetch_initial_connected_users()
        _emit(self._build_snapshot_event("connected"))

    def _fetch_initial_connected_users(self) -> None:
        if not self.sess or not self.sess.ws:
            return
        aid = self.sess._next_ack()
        prefix = f"6:::{aid}+"
        self.sess.ws.send_text(
            f"5:{aid}+::" + json.dumps({"name": "clientTracking.getConnectedUsers", "args": []}, separators=(",", ":"))
        )
        self.presences.clear()
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if not _ws_has_data(self.sess.ws, 0.25):
                continue
            self.sess.ws.sock.settimeout(10)
            msg = self.sess.ws.recv_text()
            if msg == "2::":
                self.sess.ws.send_text("2::")
                continue
            if msg.startswith(prefix):
                try:
                    ack = json.loads(msg[len(prefix) :])
                    users = ack[1] if isinstance(ack, list) and len(ack) >= 2 and isinstance(ack[1], list) else []
                    self._ingest_connected_users(users)
                except Exception:
                    pass
                return
            if msg.startswith("5:::"):
                self._handle_sio_event_raw(msg[4:])

    def _ingest_connected_users(self, users: list[dict]) -> None:
        now_ms = int(time.time() * 1000)
        # Our own fresh Socket.IO connection appears with smallest client_age (~0-2s)
        youngest_self_cid: str | None = None
        youngest_self_uid: str = ""
        youngest_age = 999999.0
        for u in users:
            if not isinstance(u, dict) or not u.get("connected", True):
                continue
            age = float(u.get("client_age") or 999999.0)
            cid = str(u.get("client_id") or "")
            if cid and age < youngest_age and u.get("cursorData") is None and u.get("row") is None:
                youngest_age = age
                youngest_self_cid = cid
                youngest_self_uid = str(u.get("user_id") or "")

        if youngest_self_cid and youngest_age < 60.0:
            self.self_client_id = youngest_self_cid
            if youngest_self_uid:
                self.self_user_id = youngest_self_uid

        for u in users:
            if not isinstance(u, dict) or not u.get("connected", True):
                continue
            cid = str(u.get("client_id") or u.get("id") or "")
            if not cid:
                continue
            uid = str(u.get("user_id") or "")
            name, email, color = self._resolve_user_identity(
                uid,
                str(u.get("first_name") or ""),
                str(u.get("last_name") or ""),
                str(u.get("email") or ""),
            )
            cursor = u.get("cursorData") if isinstance(u.get("cursorData"), dict) else u
            doc_id = str(cursor.get("doc_id") or u.get("doc_id") or "") or None
            row_raw = cursor.get("row") if cursor.get("row") is not None else u.get("row")
            col_raw = cursor.get("column") if cursor.get("column") is not None else u.get("column")
            row = int(row_raw) + 1 if isinstance(row_raw, int) and row_raw >= 0 else None
            col = int(col_raw) if isinstance(col_raw, int) and col_raw >= 0 else None
            doc_buf = self.docs_by_id.get(doc_id) if doc_id else None
            is_self = cid == youngest_self_cid and youngest_age < 60.0
            if is_self:
                self.self_client_id = cid
                if uid:
                    self.self_user_id = uid
            display_name = (
                f"{name} (网页端)"
                if (not is_self and uid and self.self_user_id and uid == self.self_user_id and "(网页端)" not in name)
                else name
            )
            ts_raw = u.get("last_updated_at")
            try:
                last_ts = int(ts_raw) if ts_raw is not None else now_ms
            except Exception:
                last_ts = now_ms
            self.presences[cid] = CollaboratorPresence(
                client_id=cid,
                user_id=uid,
                name=display_name,
                email=email,
                color=color,
                doc_id=doc_id,
                file=doc_buf.local_file if doc_buf else None,
                row=row,
                column=col,
                connected=True,
                last_active_at=last_ts,
                is_self=is_self,
            )

    def _build_snapshot_event(self, event_type: str) -> dict:
        return {
            "type": event_type,
            "timestamp": int(time.time() * 1000),
            "collaborators": [p.to_json() for p in self.presences.values() if p.connected and not p.is_self],
            "docs": [
                {
                    "file": d.local_file,
                    "remotePath": d.remote_path,
                    "docId": d.doc_id,
                    "version": d.version,
                    "lineCount": d.text.count("\n") + 1,
                    "text": d.text,
                    **({"lastEditedBy": d.last_edited_by} if d.last_edited_by else {}),
                    **({"lastEditedColor": d.last_edited_color} if d.last_edited_color else {}),
                    **({"lastEditedAt": d.last_edited_at} if d.last_edited_at else {}),
                }
                for d in sorted(self.docs_by_file.values(), key=lambda x: x.local_file)
            ],
        }

    def _attribute_edit_author(self, doc_id: str, line_hint: int, meta: dict | None) -> tuple[str, str, str]:
        if isinstance(meta, dict):
            uid = str(meta.get("user_id") or meta.get("userId") or "")
            if uid:
                name, _, color = self._resolve_user_identity(uid)
                if self.self_user_id and uid == self.self_user_id and "(网页端)" not in name:
                    name = f"{name} (网页端)"
                return uid, name, color

        now_ms = int(time.time() * 1000)
        best: CollaboratorPresence | None = None
        best_dist = 999999
        for p in self.presences.values():
            if not p.connected or p.is_self:
                continue
            if p.doc_id == doc_id and (now_ms - p.last_active_at) < 30_000:
                dist = abs((p.row or line_hint) - line_hint)
                if dist < best_dist:
                    best_dist = dist
                    best = p
        if best is not None:
            return best.user_id, best.name, best.color

        # Any recently active non-self collaborator in the project
        active_any = [p for p in self.presences.values() if p.connected and not p.is_self and (now_ms - p.last_active_at) < 20_000]
        if len(active_any) == 1:
            p = active_any[0]
            return p.user_id, p.name, p.color

        return "", "线上协作者", "#8b5cf6"

    def _resync_single_doc(self, doc_id: str) -> LiveDocBuffer | None:
        if not self.sess:
            return None
        old_buf = self.docs_by_id.get(doc_id)
        if not old_buf:
            return None
        self.sess.leave_doc(doc_id)
        raw_lines, ver, ranges = self.sess.join_doc(doc_id)
        wire_l1 = bridge._detect_overleaf_latin1_wire(raw_lines)
        dec_lines = [bridge._decode_overleaf_str(ln) for ln in raw_lines] if wire_l1 else raw_lines
        old_buf.version = ver
        old_buf.wire_latin1 = wire_l1
        old_buf.text = "\n".join(dec_lines)
        old_buf.comments_count = len((ranges or {}).get("comments") or [])
        return old_buf

    def _handle_sio_event_raw(self, payload_json: str) -> None:
        try:
            ev = json.loads(payload_json)
        except Exception:
            return
        name = str(ev.get("name") or "")
        args = ev.get("args") or []
        now_ms = int(time.time() * 1000)

        if name == "clientTracking.clientUpdated" and args and isinstance(args[0], dict):
            u = args[0]
            cid = str(u.get("id") or u.get("client_id") or "")
            if not cid:
                return
            existing = self.presences.get(cid)
            if cid == self.self_client_id or (existing and existing.is_self):
                return
            uid = str(u.get("user_id") or (existing.user_id if existing else ""))
            uname, email, color = self._resolve_user_identity(
                uid,
                str(u.get("first_name") or ""),
                str(u.get("last_name") or ""),
                str(u.get("email") or ""),
            )
            if uid and self.self_user_id and uid == self.self_user_id and "(网页端)" not in uname:
                uname = f"{uname} (网页端)"
            doc_id = str(u.get("doc_id") or (existing.doc_id if existing else "") or "") or None
            doc_buf = self.docs_by_id.get(doc_id) if doc_id else None
            row_raw = u.get("row")
            col_raw = u.get("column")
            row = (int(row_raw) + 1) if isinstance(row_raw, int) and row_raw >= 0 else (existing.row if existing else None)
            col = int(col_raw) if isinstance(col_raw, int) and col_raw >= 0 else (existing.column if existing else None)
            pres = CollaboratorPresence(
                client_id=cid,
                user_id=uid,
                name=uname,
                email=email or (existing.email if existing else ""),
                color=color,
                doc_id=doc_id,
                file=doc_buf.local_file if doc_buf else (existing.file if existing else None),
                row=row,
                column=col,
                connected=True,
                last_active_at=now_ms,
                is_self=False,
            )
            self.presences[cid] = pres
            _emit(
                {
                    "type": "presence_updated",
                    "timestamp": now_ms,
                    "collaborators": [p.to_json() for p in self.presences.values() if p.connected and not p.is_self],
                }
            )
            return

        if name == "clientTracking.clientDisconnected" and args:
            cid = str(args[0] or "")
            if cid in self.presences:
                del self.presences[cid]
                _emit(
                    {
                        "type": "presence_updated",
                        "timestamp": now_ms,
                        "collaborators": [p.to_json() for p in self.presences.values() if p.connected and not p.is_self],
                    }
                )
            return

        if name == "otUpdateApplied" and args and isinstance(args[0], dict):
            upd = args[0]
            doc_id = str(upd.get("doc") or "")
            raw_ops = upd.get("op")
            if not doc_id or not isinstance(raw_ops, list) or not raw_ops:
                return
            doc_buf = self.docs_by_id.get(doc_id)
            if not doc_buf:
                return
            v = upd.get("v")
            decoded_ops: list[dict] = []
            first_p = 0
            del_parts: list[str] = []
            ins_parts: list[str] = []
            for idx, op in enumerate(raw_ops):
                if not isinstance(op, dict) or "p" not in op:
                    continue
                p_val = int(op["p"])
                if idx == 0:
                    first_p = p_val
                clean_op: dict = {"p": p_val}
                if "d" in op and isinstance(op["d"], str):
                    ds = _maybe_decode_wire_str(op["d"])
                    clean_op["d"] = ds
                    del_parts.append(ds)
                if "i" in op and isinstance(op["i"], str):
                    ins = _maybe_decode_wire_str(op["i"])
                    clean_op["i"] = ins
                    ins_parts.append(ins)
                decoded_ops.append(clean_op)

            py_idx = _utf16_offset_to_py_index(doc_buf.text, first_p)
            line_hint = 1 + doc_buf.text[:py_idx].count("\n")

            if isinstance(v, int) and v != doc_buf.version:
                resynced = self._resync_single_doc(doc_id)
                if not resynced:
                    return
                doc_buf = resynced
            else:
                try:
                    doc_buf.text = bridge.apply_ot_ops_locally(doc_buf.text, decoded_ops)
                    doc_buf.version = (int(v) + 1) if isinstance(v, int) else (doc_buf.version + 1)
                except Exception:
                    resynced = self._resync_single_doc(doc_id)
                    if not resynced:
                        return
                    doc_buf = resynced

            uid, actor_name, actor_color = self._attribute_edit_author(
                doc_id,
                line_hint,
                upd.get("meta") if isinstance(upd.get("meta"), dict) else None,
            )
            doc_buf.last_edited_by = actor_name
            doc_buf.last_edited_color = actor_color
            doc_buf.last_edited_at = now_ms

            _emit(
                {
                    "type": "cloud_doc_updated",
                    "timestamp": now_ms,
                    "file": doc_buf.local_file,
                    "remotePath": doc_buf.remote_path,
                    "docId": doc_buf.doc_id,
                    "version": doc_buf.version,
                    "text": doc_buf.text,
                    "actorUserId": uid,
                    "actorName": actor_name,
                    "actorColor": actor_color,
                    "lineHint": line_hint,
                    "oldSnippet": "".join(del_parts)[:240],
                    "newSnippet": "".join(ins_parts)[:240],
                }
            )
            return

        if name in ("reciveNewFile", "removeEntity"):
            _emit({"type": "cloud_entity_changed", "event": name, "timestamp": now_ms})

    def _handle_push_hunk(self, cmd: dict) -> dict:
        if not self.sess or not self.sess.ws:
            return {"ok": False, "error": "实时云端通道尚未就绪，请稍候重试"}
        local_file = str(cmd.get("file") or "")
        doc_buf = self.docs_by_file.get(local_file)
        if not doc_buf:
            return {"ok": False, "error": f"云端实时会话未找到文档 {local_file}"}

        old_text = str(cmd.get("oldText") or "")
        new_text = str(cmd.get("newText") or "")
        context_before = str(cmd.get("contextBefore") or "")
        context_after = str(cmd.get("contextAfter") or "")
        old_start = int(cmd.get("oldStart") or 1)

        span = locate_unique_hunk_span(
            doc_buf.text,
            old_text,
            context_before,
            context_after,
            old_start,
        )
        if span is None:
            return {
                "ok": False,
                "conflict": True,
                "error": "云端该段落刚刚已被其他协作者修改或位置变化，为防覆盖已中止单条推送。",
            }

        s, e = span
        eol = "\r\n" if "\r\n" in doc_buf.text else "\n"
        norm_new = new_text.replace("\r\n", "\n").replace("\r", "\n")
        if eol == "\r\n":
            norm_new = norm_new.replace("\n", "\r\n")

        old_lines_raw = cmd.get("oldLines")
        new_lines_raw = cmd.get("newLines")
        is_pure_insertion = (
            s == e
            and not old_text
            and (old_lines_raw is None or int(old_lines_raw) == 0)
        )
        is_pure_deletion = (
            s < e
            and not new_text
            and (new_lines_raw is None or int(new_lines_raw) == 0)
        )

        if is_pure_insertion:
            prefix_nl = eol if (s > 0 and not doc_buf.text[:s].endswith("\n")) else ""
            suffix_nl = eol if (e < len(doc_buf.text)) else ""
            patched_cloud = doc_buf.text[:s] + prefix_nl + norm_new + suffix_nl + doc_buf.text[e:]
        elif is_pure_deletion:
            del_s, del_e = s, e
            if del_e < len(doc_buf.text) and doc_buf.text[del_e : del_e + len(eol)] == eol:
                del_e += len(eol)
            elif (
                del_e == len(doc_buf.text)
                and del_s >= len(eol)
                and doc_buf.text[del_s - len(eol) : del_s] == eol
            ):
                del_s -= len(eol)
            patched_cloud = doc_buf.text[:del_s] + doc_buf.text[del_e:]
        else:
            patched_cloud = doc_buf.text[:s] + norm_new + doc_buf.text[e:]
        if patched_cloud == doc_buf.text:
            return {
                "ok": True,
                "alreadySynced": True,
                "version": doc_buf.version,
                "opsCount": 0,
                "cloudText": doc_buf.text,
            }

        ops = bridge.compute_surgical_ot_ops(doc_buf.text, patched_cloud)
        if not ops:
            return {"ok": True, "alreadySynced": True, "version": doc_buf.version, "opsCount": 0, "cloudText": doc_buf.text}

        chunks = bridge.chunk_ot_ops(ops)
        cur_v = doc_buf.version

        for idx, ch in enumerate(chunks):
            aid = self.sess._next_ack()
            ack_prefix = f"6:::{aid}+"
            payload = {"doc": doc_buf.doc_id, "op": ch, "v": cur_v}
            self.sess.ws.send_text(
                f"5:{aid}+::"
                + json.dumps(
                    {"name": "applyOtUpdate", "args": [doc_buf.doc_id, payload]},
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
            )
            applied_v: int | None = None
            deadline = time.monotonic() + 15.0
            while time.monotonic() < deadline:
                if not _ws_has_data(self.sess.ws, 0.2):
                    continue
                self.sess.ws.sock.settimeout(15)
                msg = self.sess.ws.recv_text()
                if msg == "2::":
                    self.sess.ws.send_text("2::")
                    continue
                if msg.startswith("0::"):
                    raise RuntimeError("Socket.IO disconnected during per-hunk push")
                if msg.startswith(ack_prefix):
                    raw_ack = msg[len(ack_prefix) :]
                    ack_args = json.loads(raw_ack) if raw_ack else []
                    if isinstance(ack_args, list) and ack_args and ack_args[0]:
                        return {"ok": False, "error": f"云端拒绝该条 OT 更新：{ack_args[0]}"}
                elif msg.startswith("5:::"):
                    ev = json.loads(msg[4:])
                    ev_name = ev.get("name")
                    ev_args = ev.get("args") or []
                    if ev_name == "otUpdateError":
                        return {"ok": False, "error": f"云端 OT 校验未通过：{ev_args}"}
                    if ev_name == "otUpdateApplied" and ev_args and isinstance(ev_args[0], dict):
                        app = ev_args[0]
                        if app.get("doc") and app.get("doc") != doc_buf.doc_id:
                            self._handle_sio_event_raw(msg[4:])
                            continue
                        if app.get("op"):
                            # Concurrent edit on same doc! Process it & abort remaining chunks safely
                            self._handle_sio_event_raw(msg[4:])
                            return {
                                "ok": False,
                                "conflict": True,
                                "error": "检测到协作者刚刚同时在线修改了此文档，已安全暂停推送。",
                            }
                        applied_v = int(app.get("v", cur_v))
                        break
                    else:
                        self._handle_sio_event_raw(msg[4:])
            if applied_v is None:
                return {"ok": False, "error": f"等待云端 OT 确认超时（chunk {idx + 1}/{len(chunks)}）"}
            cur_v = applied_v + 1

        doc_buf.text = patched_cloud
        doc_buf.version = cur_v
        return {
            "ok": True,
            "version": doc_buf.version,
            "opsCount": len(ops),
            "preservedCommentsCount": doc_buf.comments_count,
            "cloudText": doc_buf.text,
        }

    def _handle_command(self, cmd: dict) -> None:
        req_id = cmd.get("reqId")
        action = str(cmd.get("cmd") or "")
        if action == "stop":
            self.stop_requested = True
            if req_id:
                _emit({"type": "response", "reqId": req_id, "ok": True})
            return

        if action == "get_snapshot":
            snap = self._build_snapshot_event("snapshot")
            snap["type"] = "response"
            snap["reqId"] = req_id
            snap["ok"] = True
            _emit(snap)
            return

        if action == "push_hunk":
            try:
                res = self._handle_push_hunk(cmd)
            except Exception as exc:
                res = {"ok": False, "error": str(exc)}
            res["type"] = "response"
            res["reqId"] = req_id
            _emit(res)
            return

        if action == "update_cursor":
            # Fire-and-forget `5:::` WITHOUT ACK ID (avoids Overleaf-Workshop Issue #405 5s timeout!)
            local_file = str(cmd.get("file") or "")
            doc_buf = self.docs_by_file.get(local_file)
            if doc_buf and self.sess and self.sess.ws:
                row0 = max(0, int(cmd.get("row") or 1) - 1)
                col0 = max(0, int(cmd.get("column") or 0))
                try:
                    self.sess.ws.send_text(
                        "5:::"
                        + json.dumps(
                            {
                                "name": "clientTracking.updatePosition",
                                "args": [{"row": row0, "column": col0, "doc_id": doc_buf.doc_id}],
                            },
                            separators=(",", ":"),
                        )
                    )
                except Exception:
                    pass
            if req_id:
                _emit({"type": "response", "reqId": req_id, "ok": True})
            return

        if req_id:
            _emit({"type": "response", "reqId": req_id, "ok": False, "error": f"Unknown cmd: {action}"})

    def run_forever(self) -> int:
        def stdin_reader() -> None:
            try:
                for line in sys.stdin:
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        self.cmd_queue.put(json.loads(s))
                    except Exception:
                        pass
            except Exception:
                pass
            finally:
                self.cmd_queue.put(None)

        t = threading.Thread(target=stdin_reader, daemon=True)
        t.start()

        backoff = 2.0
        while not self.stop_requested:
            try:
                self._connect_and_join_all()
                backoff = 2.0
                last_ping = time.monotonic()

                while not self.stop_requested and self.sess and self.sess.ws:
                    # 1. Drain pending commands from Node worker immediately
                    while True:
                        try:
                            item = self.cmd_queue.get_nowait()
                        except queue.Empty:
                            break
                        if item is None:
                            self.stop_requested = True
                            break
                        self._handle_command(item)
                    if self.stop_requested:
                        break

                    # 2. Periodic Socket.IO keepalive heartbeat every 18s
                    if time.monotonic() - last_ping >= 18.0:
                        self.sess.ws.send_text("2::")
                        last_ping = time.monotonic()

                    # 3. Non-blocking poll for incoming Overleaf real-time frames
                    if not _ws_has_data(self.sess.ws, 0.05):
                        continue
                    self.sess.ws.sock.settimeout(15)
                    msg = self.sess.ws.recv_text()
                    if msg == "2::":
                        self.sess.ws.send_text("2::")
                        last_ping = time.monotonic()
                    elif msg.startswith("0::"):
                        raise EOFError("Server closed Socket.IO session")
                    elif msg.startswith("5:::"):
                        self._handle_sio_event_raw(msg[4:])
            except bridge.AuthError as exc:
                _emit({"type": "disconnected", "fatal": True, "error": str(exc)})
                return 0
            except Exception as exc:
                _emit({"type": "disconnected", "fatal": False, "error": str(exc)})
            finally:
                if self.sess is not None:
                    self.sess.close()
                    self.sess = None

            if self.stop_requested:
                break

            # Wait backoff while still honoring stdin EOF / stop commands
            deadline = time.monotonic() + backoff
            while time.monotonic() < deadline and not self.stop_requested:
                try:
                    item = self.cmd_queue.get(timeout=0.25)
                except queue.Empty:
                    continue
                if item is None:
                    self.stop_requested = True
                    break
                if str(item.get("cmd") or "") == "stop":
                    self._handle_command(item)
                    break
                req_id = item.get("reqId")
                if req_id:
                    _emit({"type": "response", "reqId": req_id, "ok": False, "error": "云端实时连接重连中，请稍候"})
            backoff = min(20.0, backoff * 1.8)

        return 0


def main() -> int:
    first_line = sys.stdin.readline()
    if not first_line.strip():
        return 0
    cfg = json.loads(first_line)
    daemon = OverleafLiveDaemon(cfg)
    return daemon.run_forever()


if __name__ == "__main__":
    sys.exit(main())
