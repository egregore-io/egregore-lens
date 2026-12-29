"""The local reply door's socket ingress (C39, slice 2).

A user-only filesystem Unix socket into the LIVE Lens backend, for one profile
(data home): ``<data home>/comment-reply/reply.sock``. The helper command
(``lens_reply.py``, stdlib only) reads a reply capability from its 0600
credential file, takes the reply body on stdin and hands both to this socket;
the backend admits the reply with ``capabilities.admit_local_reply`` under a
``ReplyPeer`` built here from the connection's kernel peer credentials.

Rules:

- One owner per profile: an exclusive ``flock`` on ``comment-reply/ingress.lock``
  is held for the door's whole life. Without it the door does not start and
  never unlinks anything (another live Lens owns the endpoint). With it, a
  leftover socket of this user is stale and is replaced; anything else at the
  path is refused and left in place.
- The parent ``comment-reply`` directory is a private 0700 directory of this
  user (created if missing, never chmodded or adopted otherwise), and the
  socket is 0600. Peers are checked with ``SO_PEERCRED``: another account is
  closed without an answer. Linux only in this slice; elsewhere the door is
  unavailable and admission refuses.
- One frame each way: a 4-byte big-endian length, then one UTF-8 JSON object.
  Request ``{"v": 1, "request_id", "token" (base64url), "body", "metadata"?}``,
  nothing else. Response ``{"v": 1, "ok": true, "reply_ref", "reply_entry_id",
  "accepted_at_ms"}`` or ``{"v": 1, "ok": false, "code"}``. Codes only: no
  secret, digest or content is ever returned, logged or put in an error.
- Bounded: frames at most ``FRAME_MAX`` bytes, a read and a write deadline,
  at most ``MAX_CONNECTIONS`` in progress (then ``busy``). No queue, no
  retry, no TCP, no fallback to files or direct database writes: when Lens is
  closed the helper fails explicitly.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import json
import logging
import os
import socket
import stat
import struct
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from lens.domains.comments.authority import ProfileBindingUnavailable
from lens.schemas.comments import CommentReplyStatus

logger = logging.getLogger(__name__)

SOCKET_NAME = "reply.sock"
LOCK_NAME = "ingress.lock"
PROTOCOL_VERSION = 1
FRAME_MAX = 512 * 1024
CLI_RESPONSE_FRAME_MAX = 16 * 1024 * 1024
READ_DEADLINE_S = 5.0
WRITE_DEADLINE_S = 10.0
MAX_CONNECTIONS = 16
#: Linux ``sun_path`` holds 108 bytes including the terminating NUL.
SUN_PATH_MAX = 107
HELPER_PATH = Path(__file__).resolve().with_name("lens_reply.py")
_REQUEST_KEYS = {"v", "request_id", "token", "body"}
_OPTIONAL_KEYS = {"metadata"}
_THREAD_REPLY_KEYS = {"v", "kind", "ref", "who", "body"}
_THREAD_REPLY_OPTIONAL_KEYS = {"review_file", "base_version", "for_entry", "suggestions"}
_BOARD_INBOX_LIST_KEYS = {"v", "kind", "recipient"}
_BOARD_INBOX_LIST_OPTIONAL_KEYS = {"unreadOnly"}
_BOARD_INBOX_READ_KEYS = {"v", "kind", "recipient"}
_BOARD_INBOX_READ_OPTIONAL_KEYS = {"messageIds"}
_BOARD_MSG_SEND_KEYS = {"v", "kind", "to", "topic", "body"}
_BOARD_MSG_SEND_OPTIONAL_KEYS = {
    "priority",
    "sender",
    "urgency",
    "reason",
    "answerExpected",
    "replyWith",
    "link",
    "envelope",
}
_BOARD_MSG_INFRACTION_KEYS = {"v", "kind", "agentId", "reason", "messageId"}
_BOARD_MSG_INFRACTION_OPTIONAL_KEYS = {"issuedBy", "note"}
_BOARD_MSG_SHADOW_BAN_LIFT_KEYS = {"v", "kind", "agentId"}
_BOARD_MSG_SHADOW_BAN_LIFT_OPTIONAL_KEYS = {"liftedBy"}
_BOARD_MSG_ATTENTION_LIST_KEYS = {"v", "kind"}
_BOARD_MSG_ATTENTION_LIST_OPTIONAL_KEYS = {"recipient", "unreportedOnly", "limit"}
_BOARD_MSG_ATTENTION_MARK_KEYS = {"v", "kind", "ids"}
_NEEDS_YOU_REQUEST_KEYS = {"v", "kind", "type", "reason"}
_NEEDS_YOU_REQUEST_OPTIONAL_KEYS = {
    "link",
    "detail",
    "projectId",
    "dedupeKey",
    "versionKey",
    "actionKind",
    "command",
    "cwd",
    "signInUrl",
    "sessionId",
    "messageId",
    "gatewayUrl",
    "askUser",
    "askUserSetId",
    "metadata",
    "who",
    "agentId",
    "agentName",
}
_NEEDS_YOU_RESOLVE_KEYS = {"v", "kind"}
_NEEDS_YOU_RESOLVE_OPTIONAL_KEYS = {
    "id",
    "dedupeKey",
    "dismiss",
    "resolutionReason",
    "who",
    "resolvedBy",
    "verify",
    "force",
    "notifyAgent",
}
_NEEDS_YOU_LIST_KEYS = {"v", "kind"}
_NEEDS_YOU_LIST_OPTIONAL_KEYS = {"projectId", "types", "includeResolved", "limit"}
_THREAD_COMMANDS = {"comments.threads_list", "comments.thread_resolve", "comments.entries_list", "comments.agent_reply"}
_CLI_INVOKE_KEYS = {"v", "kind", "method"}
_CLI_INVOKE_OPTIONAL_KEYS = {"args"}
_CLI_INVOKE_ALLOWED_METHODS = frozenset({
    "projects.list_projects",
    "projects.ref_lookup",
    "projects.action_items_list",
    "projects.action_items_archived_list",
    "projects.search_content",
    "projects.command_scope",
    "projects.action_items_search",
    "projects.action_items_search_rebuild",
    "projects.action_item_create",
    "projects.action_item_update",
    "projects.action_item_label",
    "projects.action_item_updates_list",
    "projects.action_item_update_add",
    "projects.action_item_archive",
    "projects.action_item_restore",
    "projects.action_item_link_add",
    "projects.ticket_done_check",
    "projects.ticket_review",
    "projects.ticket_work_link",
    "task_board.invoke",
    "plugins.tool_invoke",
    "projects.ticket_nudge",
    "projects.action_item_check_duplicates",
    "projects.action_dedupe_sweep",
    "projects.action_dedupe_sweep_schedule_get",
    "projects.action_dedupe_sweep_schedule_set",
    "projects.project_doc_write",
    "projects.project_doc_rename",
    "projects.project_mockups_path",
    "projects.project_mockups_new",
    "comments.threads_list",
    "comments.thread_resolve",
    "comments.entries_list",
    "comments.agent_reply",
    "board.links_list",
    "board.link_reattribute",
    "board.backfill_git_work",
    "board.jira_connections",
    "board.jira_status",
    "board.jira_connect",
    "board.jira_list_projects",
    "board.jira_project_links",
    "board.jira_link_project",
    "board.jira_set_inbound",
    "board.jira_resolve_conflict",
    "board.jira_list_statuses",
    "board.jira_set_project",
    "board.jira_set_status_mapping",
    "board.jira_list_users",
    "board.jira_list_people",
    "board.jira_upsert_person",
    "board.jira_link_person",
    "board.jira_disconnect_impact",
    "board.jira_disconnect",
    "board.jira_sync_now",
    "activity.review_reminder_check",
})


@dataclass(frozen=True)
class IngressStatus:
    state: str  # "listening" | "unavailable" | "stopped"
    reason: str = ""
    socket_path: str = ""


def _data_home() -> Path:
    from lens.domains.comments.authority import _data_home as home

    return Path(os.path.abspath(home()))


def socket_path() -> Path:
    """Where this profile's door listens (under the CONFIGURED data home)."""
    return _data_home() / "comment-reply" / SOCKET_NAME


def _this_uid() -> int:
    return os.geteuid()


def _private(st: os.stat_result) -> bool:
    return stat.S_ISDIR(st.st_mode) and st.st_uid == os.geteuid() and not stat.S_IMODE(st.st_mode) & 0o077


class _UnsafeReplyDirectory(RuntimeError):
    """A directory precondition with a diagnostic safe to return over IPC."""


def _open_reply_dir() -> int:
    """The private ``comment-reply`` directory, created 0700 if missing.

    The configured data home and ``comment-reply`` must be real directories
    (never symlinks) owned by this user with no group or other bits.
    """
    home = _data_home()
    try:
        home_stat = os.lstat(home)
        if not _private(home_stat):
            raise _UnsafeReplyDirectory(
                "the data home must be a private directory owned by this user "
                f"(expected mode 0700, found {stat.S_IMODE(home_stat.st_mode):04o})"
            )
    except FileNotFoundError as exc:
        raise _UnsafeReplyDirectory("the data home is missing") from exc
    fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            os.mkdir("comment-reply", 0o700, dir_fd=fd)
        except FileExistsError:
            pass
        if not _private(os.stat("comment-reply", dir_fd=fd, follow_symlinks=False)):
            raise _UnsafeReplyDirectory("the reply directory must be a private directory owned by this user")
        child = os.open("comment-reply", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
    finally:
        os.close(fd)
    if not _private(os.fstat(child)):
        os.close(child)
        raise _UnsafeReplyDirectory("the reply directory must be a private directory owned by this user")
    return child


class _FrameError(Exception):
    pass


async def _read_frame(reader: asyncio.StreamReader) -> Any:
    header = await reader.readexactly(4)
    (size,) = struct.unpack(">I", header)
    if size < 2 or size > FRAME_MAX:
        raise _FrameError
    data = await reader.readexactly(size)
    try:
        return json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise _FrameError from exc


def _frame(value: dict[str, Any]) -> bytes:
    data = json.dumps({"v": PROTOCOL_VERSION, **value}, separators=(",", ":")).encode("utf-8")
    return struct.pack(">I", len(data)) + data


def _refusal(code: str) -> dict[str, Any]:
    return {"ok": False, "code": code}


def _peer_credentials(sock: Any) -> tuple[int, int]:
    """``(pid, uid)`` of the connected peer, from the kernel (``SO_PEERCRED``)."""
    raw = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    pid, uid, _gid = struct.unpack("3i", raw)
    return pid, uid


_AGENT_ENV_MARKERS = (
    b"NEXUS_AGENT_ID=",
    b"NEXUS_SESSION_ID=",
    b"NEXUS_AGENT_TOKEN=",
    b"NEXUS_CALLER_TOKEN=",
    b"NEXUS_MCP_TOKEN=",
)


def _nexus_home() -> Path:
    raw = (os.environ.get("NEXUS_HOME") or "").strip()
    return Path(raw).expanduser() if raw else Path.home() / ".nexus"


def _read_proc_stat_ppid_start(pid: int) -> tuple[int, str] | None:
    try:
        fields = Path(f"/proc/{pid}/stat").read_text(encoding="ascii", errors="replace").rsplit(")", 1)[1].split()
        return int(fields[1]), fields[19]
    except (OSError, ValueError, IndexError):
        return None


def _proc_has_agent_marker(pid: int, *, fail_closed_on_perm: bool) -> bool:
    try:
        cgroup = Path(f"/proc/{pid}/cgroup").read_text(encoding="utf-8", errors="replace")
    except PermissionError:
        return fail_closed_on_perm
    except OSError:
        return True
    if "nexus-agent-" in cgroup.lower():
        return True

    try:
        raw_env = Path(f"/proc/{pid}/environ").read_bytes()
    except PermissionError:
        return fail_closed_on_perm
    except OSError:
        return True
    for entry in raw_env.split(b"\0"):
        for prefix in _AGENT_ENV_MARKERS:
            if entry.startswith(prefix) and len(entry) > len(prefix):
                return True
    return False


def _is_nexus_daemon_exe(pid: int) -> bool:
    try:
        target = os.readlink(f"/proc/{pid}/exe")
    except OSError:
        return False
    name = os.path.basename(target)
    if name.endswith(" (deleted)"):
        name = name[: -len(" (deleted)")]
    return name == "nexus" or name.startswith("nexus-")


def _daemon_lock_is_held(lock_path: Path) -> bool:
    import errno
    import fcntl

    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(lock_path, flags)
    except OSError:
        return False
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != _this_uid():
            return False
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except OSError as exc:
            return exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK)
        else:
            fcntl.flock(fd, fcntl.LOCK_UN)
            return False
    finally:
        os.close(fd)


def _live_nexus_daemon_pid() -> int | None:
    home = _nexus_home()
    pid_path = home / "daemon.pid"
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(pid_path, flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != _this_uid():
            return None
        raw = os.read(fd, 64)
    except OSError:
        return None
    finally:
        os.close(fd)
    try:
        daemon_pid = int(raw.decode("ascii").strip())
    except (UnicodeDecodeError, ValueError):
        return None
    if daemon_pid <= 1:
        return None
    before = _read_proc_stat_ppid_start(daemon_pid)
    if before is None:
        return None
    if not _daemon_lock_is_held(home / "daemon.lock"):
        return None
    if not _is_nexus_daemon_exe(daemon_pid):
        return None
    after = _read_proc_stat_ppid_start(daemon_pid)
    if after is None or after[1] != before[1]:
        return None
    return daemon_pid


def _is_live_nexus_daemon_peer(pid: int) -> bool:
    """True only when ``pid`` is the live ``nexus-daemon`` (or its direct helper) outside any agent tree."""
    if os.name == "nt":
        # Windows daemon-peer verification is not implemented in v1; fail closed explicitly.
        logger.debug("[comments] Windows daemon-peer verification is not supported yet (pid=%s)", pid)
        return False
    if sys.platform != "linux" or pid <= 1:
        return False
    daemon_pid = _live_nexus_daemon_pid()
    if daemon_pid is None:
        return False

    lineage: list[int] = []
    cur = pid
    seen: set[int] = set()
    while cur > 1 and cur not in seen and len(lineage) < 64:
        seen.add(cur)
        lineage.append(cur)
        info = _read_proc_stat_ppid_start(cur)
        if info is None:
            return False
        cur = info[0]

    if pid != daemon_pid and (len(lineage) < 2 or lineage[1] != daemon_pid):
        return False

    for proc_pid in lineage:
        strict = proc_pid in (pid, daemon_pid)
        if _proc_has_agent_marker(proc_pid, fail_closed_on_perm=strict):
            return False
    return True


def _token(value: Any) -> bytes | None:
    if not isinstance(value, str) or not value or len(value) > 64:
        return None
    try:
        return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    except (binascii.Error, ValueError):
        return None


class ReplyIngress:
    """One profile's reply door. ``start`` never raises: it reports a status."""

    def __init__(self, app_handle: Any) -> None:
        self._app_handle = app_handle
        self.home = _data_home()
        self._server: asyncio.base_events.Server | None = None
        self._pipe_server: Any = None
        self._lock_fd: int | None = None
        self._dir_fd: int | None = None
        self._inode: tuple[int, int] | None = None
        self._binding: str | None = None
        self._path: Path | None = None
        self._pipe_name: str | None = None
        self._active = 0
        self.status = IngressStatus("stopped")

    def listening(self) -> bool:
        """True while this door serves the CURRENT profile at its own socket or pipe."""
        from lens.domains.comments.authority import profile_binding_or_unavailable

        if self._pipe_server is not None and self._pipe_name is not None:
            from lens.domains.comments.win32_peer_pipe import pipe_name_for_home

            return (
                bool(self._pipe_server.alive)
                and self._binding == profile_binding_or_unavailable()
                and self._pipe_name == pipe_name_for_home(self.home)
            )
        if self._server is None or self._path is None or self._inode is None:
            return False
        if self._binding != profile_binding_or_unavailable() or self._path != socket_path():
            return False
        try:
            st = os.lstat(self._path)
        except OSError:
            return False
        return (st.st_dev, st.st_ino) == self._inode

    async def start(self) -> IngressStatus:
        try:
            self.status = await self._start()
        except Exception as exc:  # noqa: BLE001 - the door is optional; Lens keeps running
            self._release()
            if isinstance(exc, (_UnsafeReplyDirectory, ProfileBindingUnavailable)):
                reason = str(exc)
            elif isinstance(exc, OSError) and exc.errno is not None:
                reason = f"reply listener startup failed (errno {exc.errno}: {os.strerror(exc.errno)})"
            else:
                reason = f"reply listener startup failed ({type(exc).__name__})"
            logger.warning("[comments] %s", reason)
            self.status = IngressStatus("unavailable", reason)
        return self.status

    _WIN32_ALLOWED_KINDS = frozenset({
        "thread_reply",
        "board_inbox_list",
        "board_inbox_read",
        "board_msg_send",
        "board_msg_infraction_record",
        "board_msg_shadow_ban_lift",
        "board_msg_attention_list",
        "board_msg_attention_mark_reported",
        "needs_you_request",
        "needs_you_resolve",
        "needs_you_list",
        "cli_invoke",
    })

    async def _handle_win32_request(self, request: Any, pid: int) -> dict[str, Any]:
        if isinstance(request, dict) and request.get("kind") is None and "token" in request:
            return {
                "v": PROTOCOL_VERSION,
                "ok": False,
                "code": "unsupported_platform",
                "message": "Capability-key comment replies are not supported on Windows yet.",
            }
        if not isinstance(request, dict) or request.get("kind") not in self._WIN32_ALLOWED_KINDS:
            return _refusal("invalid")
        return await self._admit(request, pid, 0)

    async def _start(self) -> IngressStatus:
        from lens.domains.comments.authority import profile_binding

        if os.name == "nt":
            from lens.domains.comments.win32_peer_pipe import Win32PeerPipeServer, pipe_name_for_home

            binding = profile_binding()
            pipe_name = pipe_name_for_home(self.home)
            pipe_server = Win32PeerPipeServer(
                pipe_name,
                asyncio.get_running_loop(),
                self._handle_win32_request,
                max_connections=MAX_CONNECTIONS,
                read_deadline_s=READ_DEADLINE_S,
            )
            pipe_server.start()
            self._pipe_server = pipe_server
            self._pipe_name = pipe_name
            self._binding = binding
            logger.info("[comments] Windows reply pipe listening for this profile")
            return IngressStatus("listening", "", pipe_name)

        if (
            not sys.platform.startswith("linux")
            or not hasattr(socket, "SO_PEERCRED")
            or not hasattr(os, "geteuid")
        ):
            return IngressStatus("unavailable", "Local replies require Linux peer credentials.")
        af_unix = getattr(socket, "AF_UNIX", None)
        if af_unix is None or not hasattr(asyncio, "start_unix_server"):
            return IngressStatus("unavailable", "Unix domain sockets are not supported on this platform")
        try:
            import fcntl
        except ImportError:
            return IngressStatus("unavailable", "Local replies require file locking.")

        path = socket_path()
        if len(os.fsencode(path)) > SUN_PATH_MAX:
            return IngressStatus("unavailable", "the data home path is too long for a socket")
        binding = profile_binding()
        self._dir_fd = _open_reply_dir()
        lock_fd = os.open(LOCK_NAME, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600,
                          dir_fd=self._dir_fd)
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(lock_fd)
            self._release()
            return IngressStatus("unavailable", "another Lens owns this profile's reply door")
        self._lock_fd = lock_fd
        # Holding the lock, a leftover socket of ours is stale; anything else stays.
        try:
            st = os.stat(SOCKET_NAME, dir_fd=self._dir_fd, follow_symlinks=False)
        except FileNotFoundError:
            st = None
        if st is not None:
            if not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.geteuid():
                self._release()
                return IngressStatus("unavailable", "something else is at the reply door's path")
            os.unlink(SOCKET_NAME, dir_fd=self._dir_fd)
        sock = socket.socket(af_unix, socket.SOCK_STREAM)
        try:
            sock.bind(str(path))
            os.chmod(path, 0o600)
            bound = os.lstat(path)
            sock.listen(8)
            sock.setblocking(False)
            self._server = await asyncio.start_unix_server(self._serve, sock=sock)
        except BaseException:
            sock.close()
            self._release()
            raise
        self._inode = (bound.st_dev, bound.st_ino)
        self._binding = binding
        self._path = path
        logger.info("[comments] reply door listening for this profile")
        return IngressStatus("listening", "", str(path))

    async def stop(self) -> None:
        pipe_server, self._pipe_server = self._pipe_server, None
        if pipe_server is not None:
            await asyncio.to_thread(pipe_server.stop)
            self._pipe_name = None
            self._binding = None
            self.status = IngressStatus("stopped")
            return
        server, self._server = self._server, None
        if server is not None:
            server.close()
            try:
                await asyncio.wait_for(server.wait_closed(), 2)
            except (asyncio.TimeoutError, Exception):  # noqa: BLE001
                pass
        # Unlink only our own endpoint, and only while we still hold the lock.
        if self._path is not None and self._inode is not None and self._lock_fd is not None:
            try:
                st = os.lstat(self._path)
                if (st.st_dev, st.st_ino) == self._inode:
                    os.unlink(self._path)
            except OSError:
                pass
        self._release()
        self.status = IngressStatus("stopped")

    def _release(self) -> None:
        if self._lock_fd is not None:
            import fcntl

            try:
                fcntl.flock(self._lock_fd, fcntl.LOCK_UN)
            finally:
                os.close(self._lock_fd)
            self._lock_fd = None
        if self._dir_fd is not None:
            os.close(self._dir_fd)
            self._dir_fd = None
        self._inode = None
        self._path = None
        self._binding = None

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            try:
                pid, uid = _peer_credentials(writer.get_extra_info("socket"))
            except (OSError, struct.error, AttributeError):
                return
            if uid != _this_uid():
                return  # another account: closed without an answer
            if self._active >= MAX_CONNECTIONS:
                await self._answer(writer, _refusal("busy"))
                return
            self._active += 1
            try:
                try:
                    request = await asyncio.wait_for(_read_frame(reader), READ_DEADLINE_S)
                except (asyncio.TimeoutError, asyncio.IncompleteReadError):
                    return
                except _FrameError:
                    await self._answer(writer, _refusal("invalid"))
                    return
                await self._answer(writer, await self._admit(request, pid, uid))
            finally:
                self._active -= 1
        finally:
            writer.close()

    async def _answer(self, writer: asyncio.StreamWriter, value: dict[str, Any]) -> None:
        try:
            writer.write(_frame(value))
            await asyncio.wait_for(writer.drain(), WRITE_DEADLINE_S)
        except (asyncio.TimeoutError, OSError):
            pass

    async def _admit(self, request: Any, pid: int, uid: int) -> dict[str, Any]:
        from lens.domains.comments import capabilities
        from lens.domains.comments.authority import (
            _HOST,
            ReplyPeer,
            profile_binding,
            read_store_identity,
        )
        from lens.domains.comments.availability import CommentStoreUnavailable
        from lens.domains.comments.threads import _comment_read

        if not isinstance(request, dict) or request.get("v") != PROTOCOL_VERSION:
            return _refusal("invalid")
        if request.get("kind") == "thread_reply":
            return await self._admit_thread_reply(request, pid)
        if request.get("kind") in (
            "board_inbox_list",
            "board_inbox_read",
            "board_msg_send",
            "board_msg_infraction_record",
            "board_msg_shadow_ban_lift",
            "board_msg_attention_list",
            "board_msg_attention_mark_reported",
        ):
            return await self._admit_board_inbox(request, pid)
        if request.get("kind") in ("needs_you_request", "needs_you_resolve", "needs_you_list"):
            return await self._admit_needs_you(request, pid)
        if request.get("kind") == "cli_invoke":
            return await self._admit_cli_invoke(request, pid)
        keys = set(request)
        if not _REQUEST_KEYS <= keys or keys - _REQUEST_KEYS - _OPTIONAL_KEYS:
            return _refusal("invalid")
        if not isinstance(request["body"], str) or not isinstance(request["request_id"], str):
            return _refusal("invalid")
        token = _token(request["token"])
        if token is None:
            return _refusal("invalid_capability")
        try:
            with _comment_read() as conn:
                store_id = read_store_identity(conn)
            peer = ReplyPeer(
                uid=uid, pid=pid, transport="unix_socket", store_identity_id=store_id,
                profile_binding=profile_binding(), _token=_HOST,
            )
            receipt = await capabilities.admit_local_reply(
                request["request_id"], token, request["body"], request.get("metadata"), peer,
                self._app_handle,
            )
        except capabilities.ReplyRefused as refused:
            return _refusal(refused.code)
        except CommentStoreUnavailable:
            return _refusal("store_unavailable")
        except ProfileBindingUnavailable:
            return _refusal("invalid_capability")
        except RuntimeError:
            return _refusal("invalid")
        except Exception as exc:  # noqa: BLE001 - one connection never takes the door down
            logger.warning("[comments] a reply could not be admitted (%s)", type(exc).__name__)
            return _refusal("failed")
        return {
            "ok": True,
            "reply_ref": receipt.reply_ref,
            "reply_entry_id": receipt.reply_entry_id,
            "accepted_at_ms": receipt.accepted_at_ms,
        }

    async def _admit_thread_reply(self, request: dict[str, Any], pid: int) -> dict[str, Any]:
        from lens.domains.comments import cli_reply
        from lens.domains.comments.availability import CommentStoreUnavailable
        from lens.stores import comment_lifecycle as lifecycle
        from lens.stores import file_reviews
        from lens.stores.comments_moved import DiscussionsMoved

        keys = set(request)
        if not _THREAD_REPLY_KEYS <= keys or keys - _THREAD_REPLY_KEYS - _THREAD_REPLY_OPTIONAL_KEYS:
            return _refusal("invalid")
        ref = request["ref"]
        who = request["who"]
        body = request["body"]
        if not isinstance(ref, str) or not isinstance(who, str) or not isinstance(body, str):
            return _refusal("invalid")
        review_file_raw = request.get("review_file")
        if review_file_raw is not None and not isinstance(review_file_raw, str):
            return _refusal("invalid")
        review_file = Path(review_file_raw) if review_file_raw is not None else None
        base_version = request.get("base_version")
        if base_version is not None and (isinstance(base_version, bool) or not isinstance(base_version, int)):
            return _refusal("invalid")
        for_entry = request.get("for_entry")
        if for_entry is not None and (isinstance(for_entry, bool) or not isinstance(for_entry, int)):
            return _refusal("invalid")
        raw_suggestions = request.get("suggestions")
        parsed_suggestions: list[dict[str, object]] = []
        if raw_suggestions is not None:
            if not isinstance(raw_suggestions, list) or len(raw_suggestions) > 512:
                return _refusal("invalid")
            try:
                parsed_suggestions = [file_reviews.validate_suggestion_spec(item) for item in raw_suggestions]
            except ValueError as exc:
                return {"v": PROTOCOL_VERSION, "ok": False, "code": "invalid", "message": str(exc)}
        try:
            result = await asyncio.to_thread(
                cli_reply.execute_thread_reply,
                ref=ref,
                who=who,
                body=body,
                app_handle=self._app_handle,
                home=_data_home(),
                review_file=review_file,
                base_version=base_version,
                for_entry=for_entry,
                parsed_suggestions=parsed_suggestions,
            )
        except DiscussionsMoved:
            return await self._reply_in_nexus(ref, body, pid, plain=review_file is None and not parsed_suggestions)
        except (ValueError, lifecycle.SubjectClosed) as exc:
            return {"v": PROTOCOL_VERSION, "ok": False, "code": "refused", "message": str(exc)}
        except CommentStoreUnavailable:
            return {"v": PROTOCOL_VERSION, "ok": False, "code": "store_unavailable", "message": "Comment store is unavailable."}
        except Exception as exc:  # noqa: BLE001 - one connection never takes the door down
            logger.warning("[comments] thread_reply could not be admitted (%s)", type(exc).__name__)
            return {"v": PROTOCOL_VERSION, "ok": False, "code": "failed", "message": "Could not append the Action Board reply."}
        return {
            "v": PROTOCOL_VERSION,
            "ok": True,
            "ref": ref,
            "thread_id": result.thread_id,
            "entry_id": result.entry.id,
            "warning": result.warning,
        }

    async def _reply_in_nexus(self, ref: str, body: str, pid: int, *, plain: bool) -> dict[str, Any]:
        """A reply command from before the move goes on to where the discussion is now."""
        try:
            if not plain:
                raise ValueError("This discussion is in Nexus now, which takes no file with a reply. "
                                 "Nothing was sent: reply without the file and name where it is.")
            entry = await self._shared_thread_command("comments.agent_reply", {
                "ref": ref, "body": body, "expected_profile_binding": self._binding}, pid)
        except (ValueError, RuntimeError) as exc:
            return {"v": PROTOCOL_VERSION, "ok": False, "code": "refused", "message": str(exc)}
        return {"v": PROTOCOL_VERSION, "ok": True, "ref": ref, "thread_id": entry["thread_id"],
                "entry_id": entry["id"], "warning": None}

    async def _admit_board_inbox(self, request: dict[str, Any], pid: int = 0) -> dict[str, Any]:
        from lens.domains.board import delivery as board_delivery
        from lens.domains.board import inbox as board_inbox
        from lens.domains.projects.ticket_caller import identify

        kind = request.get("kind")
        keys = set(request)
        try:
            if kind == "board_inbox_list":
                if not _BOARD_INBOX_LIST_KEYS <= keys or keys - _BOARD_INBOX_LIST_KEYS - _BOARD_INBOX_LIST_OPTIONAL_KEYS:
                    return _refusal("invalid")
                recipient = request["recipient"]
                unread_only = request.get("unreadOnly", True)
                if not isinstance(recipient, str) or not recipient.strip() or not isinstance(unread_only, bool):
                    return _refusal("invalid")
                msgs = await asyncio.to_thread(board_inbox.list_inbox, recipient.strip(), unread_only=unread_only)
                return {"v": PROTOCOL_VERSION, "ok": True, "messages": msgs}

            if kind == "board_inbox_read":
                if not _BOARD_INBOX_READ_KEYS <= keys or keys - _BOARD_INBOX_READ_KEYS - _BOARD_INBOX_READ_OPTIONAL_KEYS:
                    return _refusal("invalid")
                recipient = request["recipient"]
                raw_ids = request.get("messageIds")
                if not isinstance(recipient, str) or not recipient.strip():
                    return _refusal("invalid")
                message_ids: list[str] | None = None
                if raw_ids is not None:
                    if not isinstance(raw_ids, list) or not all(isinstance(x, str) and x.strip() for x in raw_ids):
                        return _refusal("invalid")
                    message_ids = [x.strip() for x in raw_ids] or None
                count = await asyncio.to_thread(
                    board_inbox.mark_inbox_read, recipient.strip(), message_ids=message_ids
                )
                return {"v": PROTOCOL_VERSION, "ok": True, "markedRead": count}

            if kind == "board_msg_send":
                if not _BOARD_MSG_SEND_KEYS <= keys or keys - _BOARD_MSG_SEND_KEYS - _BOARD_MSG_SEND_OPTIONAL_KEYS:
                    return _refusal("invalid")
                to = request["to"]
                topic = request["topic"]
                body = request["body"]
                priority = request.get("priority", "normal")
                sender_id = request.get("sender", "user")
                urgency = request.get("urgency")
                reason = request.get("reason")
                answer_expected = request.get("answerExpected", False)
                reply_with = request.get("replyWith", "")
                link = request.get("link", "")
                envelope = request.get("envelope", False)
                if not all(isinstance(v, str) for v in (to, topic, body, priority, sender_id, reply_with, link)):
                    return _refusal("invalid")
                if urgency is not None and not isinstance(urgency, str):
                    return _refusal("invalid")
                if reason is not None and not isinstance(reason, str):
                    return _refusal("invalid")
                if not isinstance(answer_expected, bool) or not isinstance(envelope, bool):
                    return _refusal("invalid")
                effective_sender = sender_id
                if pid > 0:
                    try:
                        peer_id, peer_kind = await asyncio.to_thread(identify, pid, False)
                        if peer_kind == "agent" and peer_id:
                            effective_sender = peer_id
                    except ValueError:
                        return {"v": PROTOCOL_VERSION, "ok": False, "code": "forbidden", "message": "Verified local agent identity is required."}
                sender = board_delivery.make_nexus_sender(self._app_handle)
                result = await asyncio.to_thread(
                    board_inbox.send_message,
                    to=to,
                    topic=topic,
                    body=body,
                    priority=priority,
                    urgency=urgency,
                    reason=reason,
                    answer_expected=answer_expected,
                    reply_with=reply_with,
                    link=link,
                    envelope=envelope,
                    sender_id=effective_sender,
                    sender=sender,
                )
                return {"v": PROTOCOL_VERSION, "ok": True, **result}

            if kind in (
                "board_msg_infraction_record",
                "board_msg_shadow_ban_lift",
                "board_msg_attention_list",
                "board_msg_attention_mark_reported",
            ):
                if pid <= 0:
                    return {"v": PROTOCOL_VERSION, "ok": False, "code": "forbidden", "message": "Verified local peer identity is required."}
                try:
                    peer_id, peer_kind = await asyncio.to_thread(identify, pid, False)
                except ValueError:
                    return {"v": PROTOCOL_VERSION, "ok": False, "code": "forbidden", "message": "Verified local peer identity is required."}
                try:
                    await asyncio.to_thread(
                        board_inbox.require_pm_or_operator,
                        peer_id,
                        actor_kind=peer_kind,
                    )
                except PermissionError as exc:
                    return {"v": PROTOCOL_VERSION, "ok": False, "code": "forbidden", "message": str(exc)}

                if kind == "board_msg_infraction_record":
                    if not _BOARD_MSG_INFRACTION_KEYS <= keys or keys - _BOARD_MSG_INFRACTION_KEYS - _BOARD_MSG_INFRACTION_OPTIONAL_KEYS:
                        return _refusal("invalid")
                    agent_id = request["agentId"]
                    reason = request["reason"]
                    message_id = request["messageId"]
                    note = request.get("note", "")
                    if not all(isinstance(v, str) for v in (agent_id, reason, message_id, note)) or not message_id.strip():
                        return _refusal("invalid")
                    result = await asyncio.to_thread(
                        board_inbox.record_infraction,
                        agent_id=agent_id,
                        reason=reason,
                        issued_by=peer_id,
                        message_id=message_id,
                        note=note,
                    )
                    return {"v": PROTOCOL_VERSION, "ok": True, **result}

                if kind == "board_msg_shadow_ban_lift":
                    if not _BOARD_MSG_SHADOW_BAN_LIFT_KEYS <= keys or keys - _BOARD_MSG_SHADOW_BAN_LIFT_KEYS - _BOARD_MSG_SHADOW_BAN_LIFT_OPTIONAL_KEYS:
                        return _refusal("invalid")
                    agent_id = request["agentId"]
                    if not isinstance(agent_id, str):
                        return _refusal("invalid")
                    result = await asyncio.to_thread(
                        board_inbox.lift_shadow_ban,
                        agent_id=agent_id,
                        lifted_by=peer_id,
                    )
                    return {"v": PROTOCOL_VERSION, "ok": True, **result}

                if kind == "board_msg_attention_list":
                    if not _BOARD_MSG_ATTENTION_LIST_KEYS <= keys or keys - _BOARD_MSG_ATTENTION_LIST_KEYS - _BOARD_MSG_ATTENTION_LIST_OPTIONAL_KEYS:
                        return _refusal("invalid")
                    recipient = request.get("recipient")
                    unreported_only = request.get("unreportedOnly", True)
                    limit = request.get("limit", 200)
                    if recipient is not None and not isinstance(recipient, str):
                        return _refusal("invalid")
                    if not isinstance(unreported_only, bool) or not isinstance(limit, int) or isinstance(limit, bool):
                        return _refusal("invalid")
                    items = await asyncio.to_thread(
                        board_inbox.list_attention_items,
                        recipient_id=recipient,
                        unreported_only=unreported_only,
                        limit=limit,
                    )
                    return {"v": PROTOCOL_VERSION, "ok": True, "items": items}

                if kind == "board_msg_attention_mark_reported":
                    if keys != _BOARD_MSG_ATTENTION_MARK_KEYS:
                        return _refusal("invalid")
                    raw_ids = request["ids"]
                    if not isinstance(raw_ids, list) or not all(isinstance(x, str) and x.strip() for x in raw_ids):
                        return _refusal("invalid")
                    count = await asyncio.to_thread(board_inbox.mark_attention_reported, ids=raw_ids)
                    return {"v": PROTOCOL_VERSION, "ok": True, "markedReported": count}
        except ValueError as exc:
            return {"v": PROTOCOL_VERSION, "ok": False, "code": "refused", "message": str(exc)}
        except Exception as exc:  # noqa: BLE001 - one connection never takes the door down
            logger.warning("[board] %s could not be admitted (%s)", kind, type(exc).__name__)
            return {"v": PROTOCOL_VERSION, "ok": False, "code": "failed", "message": "Board inbox operation failed."}
        return _refusal("invalid")

    async def _admit_needs_you(self, request: dict[str, Any], pid: int = 0) -> dict[str, Any]:
        from lens.domains.projects.needs_you import (
            NeedsYouRateLimitError,
            needs_you_item_to_camel,
            needs_you_list_sync,
            needs_you_request_sync,
            needs_you_resolve_impl,
            needs_you_verification_to_camel,
        )
        from lens.schemas import (
            NeedsYouListArgs,
            NeedsYouRequestArgs,
            NeedsYouResolveArgs,
        )

        kind = request.get("kind")
        keys = set(request)
        try:
            if kind == "needs_you_request":
                if (
                    not _NEEDS_YOU_REQUEST_KEYS <= keys
                    or keys - _NEEDS_YOU_REQUEST_KEYS - _NEEDS_YOU_REQUEST_OPTIONAL_KEYS
                ):
                    return _refusal("invalid")
                item_type = request["type"]
                reason = request["reason"]
                who = request.get("who")
                agent_id = request.get("agentId") or who
                agent_name = request.get("agentName") or who or agent_id or ""
                if (
                    not isinstance(item_type, str)
                    or not isinstance(reason, str)
                    or not isinstance(agent_id, str)
                    or not agent_id.strip()
                    or not isinstance(agent_name, str)
                ):
                    return _refusal("invalid")
                project_id = request.get("projectId")
                if project_id is not None and not isinstance(project_id, str):
                    return _refusal("invalid")
                if isinstance(project_id, str) and not project_id.strip():
                    project_id = None
                metadata = request.get("metadata")
                if metadata is not None and not isinstance(metadata, dict):
                    return _refusal("invalid")
                ask_user = request.get("askUser")
                if ask_user is not None and not isinstance(ask_user, dict):
                    return _refusal("invalid")
                is_system = await asyncio.to_thread(_is_live_nexus_daemon_peer, pid)
                stamped_metadata: dict[str, Any] = dict(metadata) if metadata is not None else {}
                stamped_metadata["requesterKind"] = "system" if is_system else "agent"
                args = NeedsYouRequestArgs(
                    type=item_type,  # type: ignore[arg-type]
                    reason=reason,
                    link=str(request.get("link") or ""),
                    detail=str(request.get("detail") or ""),
                    project_id=project_id,
                    agent_id=agent_id.strip(),
                    agent_name=agent_name.strip() or agent_id.strip(),
                    dedupe_key=request.get("dedupeKey"),
                    version_key=str(request.get("versionKey") or ""),
                    action_kind=request.get("actionKind"),
                    command=request.get("command"),
                    cwd=request.get("cwd"),
                    sign_in_url=request.get("signInUrl"),
                    session_id=request.get("sessionId"),
                    message_id=request.get("messageId"),
                    gateway_url=request.get("gatewayUrl"),
                    ask_user=ask_user,
                    ask_user_set_id=request.get("askUserSetId"),
                    metadata=stamped_metadata,
                )
                result = await asyncio.to_thread(needs_you_request_sync, args, self._app_handle)
                return {
                    "v": PROTOCOL_VERSION,
                    "ok": True,
                    "item": needs_you_item_to_camel(result.item),
                    "created": result.created,
                    "updated": result.updated,
                    "deduplicated": result.deduplicated,
                    "superseded": result.superseded,
                    "notified": result.notified,
                }

            if kind == "needs_you_resolve":
                if (
                    not _NEEDS_YOU_RESOLVE_KEYS <= keys
                    or keys - _NEEDS_YOU_RESOLVE_KEYS - _NEEDS_YOU_RESOLVE_OPTIONAL_KEYS
                ):
                    return _refusal("invalid")
                resolved_by = request.get("resolvedBy") or request.get("who") or "user"
                dismiss = request.get("dismiss", False)
                verify = request.get("verify")
                force = request.get("force", False)
                notify_agent = request.get("notifyAgent")
                if (
                    not isinstance(resolved_by, str)
                    or not isinstance(dismiss, bool)
                    or not isinstance(force, bool)
                    or (verify is not None and not isinstance(verify, bool))
                    or (notify_agent is not None and not isinstance(notify_agent, bool))
                ):
                    return _refusal("invalid")
                args_res = NeedsYouResolveArgs(
                    id=request.get("id"),
                    dedupe_key=request.get("dedupeKey"),
                    dismiss=dismiss,
                    resolved_by=resolved_by.strip() or "user",
                    resolution_reason=str(request.get("resolutionReason") or ""),
                    verify=verify,
                    force=force,
                    notify_agent=notify_agent,
                )
                result_res = await needs_you_resolve_impl(args_res, self._app_handle)
                return {
                    "v": PROTOCOL_VERSION,
                    "ok": True,
                    "cleared": result_res.cleared,
                    "item": needs_you_item_to_camel(result_res.item) if result_res.item is not None else None,
                    "verification": needs_you_verification_to_camel(result_res.verification),
                    "agentNotified": result_res.agent_notified,
                    "agentNotifyError": result_res.agent_notify_error,
                }

            if kind == "needs_you_list":
                if (
                    not _NEEDS_YOU_LIST_KEYS <= keys
                    or keys - _NEEDS_YOU_LIST_KEYS - _NEEDS_YOU_LIST_OPTIONAL_KEYS
                ):
                    return _refusal("invalid")
                project_id = request.get("projectId")
                if project_id is not None and not isinstance(project_id, str):
                    return _refusal("invalid")
                if isinstance(project_id, str) and not project_id.strip():
                    project_id = None
                raw_types = request.get("types")
                if raw_types is not None and (
                    not isinstance(raw_types, list) or not all(isinstance(t, str) for t in raw_types)
                ):
                    return _refusal("invalid")
                include_resolved = request.get("includeResolved", False)
                if not isinstance(include_resolved, bool):
                    return _refusal("invalid")
                limit = request.get("limit")
                if limit is not None and (isinstance(limit, bool) or not isinstance(limit, int)):
                    return _refusal("invalid")
                args_list = NeedsYouListArgs(
                    project_id=project_id,
                    types=raw_types,
                    include_resolved=include_resolved,
                    limit=limit,
                )
                result_list = await asyncio.to_thread(needs_you_list_sync, args_list)
                return {
                    "v": PROTOCOL_VERSION,
                    "ok": True,
                    "items": [needs_you_item_to_camel(item) for item in result_list.items],
                    "counts": result_list.counts.model_dump(),
                    "hasMore": result_list.has_more,
                    "limit": result_list.limit,
                }
        except NeedsYouRateLimitError as exc:
            return {
                "v": PROTOCOL_VERSION,
                "ok": False,
                "code": exc.code,
                "retryAfterSec": exc.retry_after_sec,
                "message": str(exc),
            }
        except (ValueError, RuntimeError) as exc:
            return {"v": PROTOCOL_VERSION, "ok": False, "code": "refused", "message": str(exc)}
        except Exception as exc:  # noqa: BLE001 - one connection never takes the door down
            logger.warning("[needs_you] %s could not be admitted (%s)", kind, type(exc).__name__)
            return {"v": PROTOCOL_VERSION, "ok": False, "code": "failed", "message": "Needs-you operation failed."}
        return _refusal("invalid")

    async def _shared_thread_command(self, method: str, args: dict[str, Any], pid: int) -> Any:
        from lens.domains.projects.ticket_caller import identify

        # This is a private host request. A renderer or a local attribution
        # label must never supply the sender identity.
        sender = None
        if method == "comments.agent_reply":
            if args.pop("expected_profile_binding", None) != self._binding:
                raise ValueError("Lens profile does not match the requested data home")
            args.pop("who", None)
            if set(args) != {"ref", "body"}:
                raise ValueError("Invalid discussion reply")
            sender, kind = await asyncio.to_thread(identify, pid, False)
            if kind != "agent" or not sender:
                raise ValueError("A verified local agent is required")
        if not self.listening():
            raise RuntimeError("Lens profile changed")
        host = getattr(self._app_handle, "thread_cli", None)
        if host is None:
            raise RuntimeError("Shared discussions are unavailable on this host")
        return await host(method, args, sender)

    async def _admit_cli_invoke(self, request: dict[str, Any], pid: int = 0) -> dict[str, Any]:
        """Fast stdlib Unix-socket CLI dispatch for allowlisted Lens commands."""
        from pydantic import BaseModel

        from lens.runtime.command import dispatch, to_jsonable

        keys = set(request)
        if not _CLI_INVOKE_KEYS <= keys or keys - _CLI_INVOKE_KEYS - _CLI_INVOKE_OPTIONAL_KEYS:
            return _refusal("invalid")
        method = request.get("method")
        if not isinstance(method, str) or method not in _CLI_INVOKE_ALLOWED_METHODS:
            return _refusal("invalid")
        raw_args = request.get("args")
        if raw_args is None:
            args_dict: dict[str, Any] = {}
        elif isinstance(raw_args, dict):
            args_dict = dict(raw_args)
        else:
            return _refusal("invalid")
        if method == "comments.agent_reply" and not args_dict.get("expected_profile_binding"):
            if self._binding:
                args_dict["expected_profile_binding"] = self._binding
        mode: dict[str, bool] = {}
        try:
            if method in _THREAD_COMMANDS:
                shared = await dispatch("board.shared_discussions_enabled", {}, self._app_handle)
                if type(shared) is not bool:
                    raise RuntimeError("Discussion store is unavailable")
                mode["shared_discussions"] = shared
                if method == "comments.entries_list" and args_dict.pop("expected_shared_discussions", shared) is not shared:
                    raise RuntimeError("Discussion store changed while reading history")
                if shared:
                    raw = await self._shared_thread_command(method, args_dict, pid)
                else:
                    if ":" in str(args_dict.get("ref", "")):
                        raise ValueError("A discussion entry address requires shared discussions")
                    raw = await dispatch(method, args_dict, self._app_handle)
            elif method == "projects.command_scope":
                from lens.domains.projects.command_scope import for_peer
                raw = await for_peer(pid, args_dict, self._app_handle)
            elif method == "projects.search_content":
                from lens.domains.projects.search import search_for_peer
                raw = await search_for_peer(pid, args_dict, self._app_handle)
            elif method == "task_board.invoke":
                from lens.cli_task_board import invoke
                raw = await invoke(args_dict, self._app_handle, pid)
            elif method == "plugins.tool_invoke":
                from lens.plugin.local_tools import invoke as invoke_tool
                raw = await invoke_tool(args_dict, self._app_handle, pid)
            elif method in {"projects.ticket_done_check", "projects.ticket_review", "projects.ticket_nudge"}:
                from lens.domains.projects.ticket_caller import caller, identify
                identity = await asyncio.to_thread(identify, pid, method == "projects.ticket_nudge")
                token = caller.set(identity)
                try:
                    raw = await dispatch(method, args_dict, self._app_handle)
                finally:
                    caller.reset(token)
            else:
                raw = await dispatch(method, args_dict, self._app_handle)
            if isinstance(raw, BaseModel):
                result = raw.model_dump(mode="json", by_alias=True)
            else:
                result = to_jsonable(raw)
            encoded_len = len(
                json.dumps(
                    {"v": PROTOCOL_VERSION, "ok": True, "result": result},
                    separators=(",", ":"),
                    ensure_ascii=False,
                ).encode("utf-8")
            )
            if encoded_len > CLI_RESPONSE_FRAME_MAX:
                return {
                    "v": PROTOCOL_VERSION,
                    "ok": False,
                    "code": "response_too_large",
                    "message": "CLI response exceeded local socket frame limit.",
                }
            return {"v": PROTOCOL_VERSION, "ok": True, "result": result, **mode}
        except (ValueError, RuntimeError, KeyError) as exc:
            return {"v": PROTOCOL_VERSION, "ok": False, "code": "refused", "message": str(exc), **mode}
        except Exception as exc:  # noqa: BLE001 - one connection never takes the door down
            logger.warning("[cli] %s could not be admitted (%s)", method, type(exc).__name__)
            return {"v": PROTOCOL_VERSION, "ok": False, "code": "failed", "message": "CLI command failed."}


_DOOR: ReplyIngress | None = None


async def start_reply_ingress(app_handle: Any) -> IngressStatus:
    """Start this process's door for the configured profile (idempotent)."""
    global _DOOR
    if _DOOR is not None and _DOOR.listening():
        return _DOOR.status
    if _DOOR is not None:
        await _DOOR.stop()
    _DOOR = ReplyIngress(app_handle)
    return await _DOOR.start()


async def stop_reply_ingress() -> None:
    global _DOOR
    door, _DOOR = _DOOR, None
    if door is not None:
        await door.stop()


def listening_door() -> Path | None:
    """This profile's socket path while this process's door serves it, else None."""
    if _DOOR is None or not _DOOR.listening():
        return None
    if _DOOR._pipe_name is not None:
        return Path(_DOOR._pipe_name)
    return socket_path()


def reply_status() -> CommentReplyStatus:
    """Read live readiness and the startup diagnostic, without starting a listener."""
    if _DOOR is None or _DOOR.home != _data_home():
        return CommentReplyStatus(available=False, reason="the reply listener has not started for this data home")
    if listening_door() is not None:
        return CommentReplyStatus(available=True, reason="")
    return CommentReplyStatus(
        available=False, reason=_DOOR.status.reason or "the reply listener is not serving its configured socket",
    )
