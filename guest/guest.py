#!/usr/bin/env python3
"""boxd guest helper, protocol 1.

One JSON object on stdin, one JSON line on stdout: {"ok": true, "protocol": 1, ...} or
{"ok": false, "protocol": 1, "error": "<CODE>", "detail": "..."}. It lives at the stable path
~/.boxd-plugin/guest.py, talks only to the guest's own OpenCode server on localhost, and uses the standard
library only.

Read actions (serve, phase, read, health, describe, slots) never start, write or upload anything. Change actions
(setup, prompt, interrupt, upgrade, export, import, git, warm, scrub, release, stop, legacy) first check that this file is the copy
the laptop expects (its sha256): an older copy answers HELPER_OUTDATED and does nothing, and the laptop uploads the new
one. An upload runs once with --install, which moves it to the stable path before it acts. Every action takes an
optional `slot` (a work id) and keeps that work's state in its own folder; without one it uses the machine's one home.

`warm` keeps a repository's checkout under ~/.boxd-plugin/warm for a golden image, and `setup` starts a work from it
when the machine has one.
"""

import base64
import datetime
import hashlib
import json
import os
import re
import secrets
import shlex
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

PROTOCOL = 1
PORT = 4096
DEFAULT_BASE = f"http://127.0.0.1:{PORT}"
SLOT_PORTS = range(4100, 4200)

# The tests run this helper against a folder that stands in for the machine's disk; on a machine it is empty.
ROOT = os.environ.get("BOXD_FAKE_ROOT", "")


def local(path):
    """A guest path as this process opens it."""
    return ROOT + path if ROOT else path


def guest(path):
    """A path this process opened, as the laptop names it on the guest."""
    return path[len(ROOT):] if ROOT and path.startswith(ROOT) else path


HOME = "/home/boxd"
WORK_ROOT = HOME + "/work"
SESSION_DB = HOME + "/.local/share/opencode/opencode.db"
HELPER_HOME = local(HOME + "/.boxd-plugin")
SLOTS = HELPER_HOME + "/slots"
HELPER_PATH = HELPER_HOME + "/guest.py"
PASSWORD_PATH = HELPER_HOME + "/password"
SERVER_LOG = HELPER_HOME + "/server.log"
SETUP_LOG = HELPER_HOME + "/setup.log"
ENV_NAMES = HELPER_HOME + "/env.json"
SECRETS = HELPER_HOME + "/secrets"
CLONES = HELPER_HOME + "/clones"
WARM = HELPER_HOME + "/warm"
EXPORTS = HELPER_HOME + "/exports"
HARVEST = HELPER_HOME + "/harvest"
STAGING = HELPER_HOME + "/staging"
IMPORTS = HELPER_HOME + "/imports"
# The work's OpenCode reads global plugins from ~/.config/opencode/plugins; setup puts the completion tool there.
PLUGIN_HOME = local(HOME + "/.config/opencode/plugins")
PLUGIN_PATH = PLUGIN_HOME + "/boxd-done.js"
CLONE_SECONDS = 300
TEXT_LIMIT = 2000
# `phase` with `full`: the whole last assistant message, up to this many characters (line breaks kept).
FULL_TEXT_LIMIT = 64000
TAIL_LIMIT = 20
LIST_LIMIT = 1000
# The server pages /api/session (50 a page by default). A work's whole tree is every page; this is the sane cap.
SESSION_PAGES = 100
# The guest's completion declaration (#77) and the report it carries: the newest completed call after the root's latest
# prompt, with at most this many pull request references.
DONE_TOOL = "boxd_done"
DONE_PR_LIMIT = 20
DONE_MESSAGES = 200

# The completion tool, written into the guest OpenCode's global plugins folder by setup. Its arguments are the work's
# claim of completion and the pull requests it opened; they stay in the transcript, which is where the laptop reads
# them. It uses only the public @opencode/plugin 2.6.7 API.
DONE_PLUGIN = r'''// boxd_done: the work's completion tool, written by the guest helper.
import { Plugin } from "@opencode/plugin"

const SUMMARY_LIMIT = 500
const PR_LIMIT = 20
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/
const PR_SHORT = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/

function refuse(message) {
  throw new Error("boxd_done refused: " + message)
}

export default Plugin.define({
  id: "boxd.done",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.namespace({ name: "boxd", description: "Declare this work complete for the laptop." })
      editor.add({
        name: "done",
        description:
          "Call this once, as your last act, when the whole task is finished, including every subagent. " +
          "Give a short summary of what changed and the pull requests you opened. Do not call it while work remains.",
        input: {
          type: "object",
          properties: {
            summary: { type: "string", description: "A short summary of the work, in one or two sentences." },
            prs: {
              type: "array",
              items: { type: "string" },
              description: "The pull requests this work opened, as https://github.com/owner/repo/pull/123 or owner/repo#123.",
            },
          },
          required: ["summary"],
          additionalProperties: false,
        },
        options: { namespace: "boxd", codemode: false },
        execute: async (input) => {
          const summary = typeof input?.summary === "string" ? input.summary.trim() : ""
          if (summary === "") refuse("summary must be a non-empty string")
          if (Array.from(summary).length > SUMMARY_LIMIT) refuse("summary must be at most " + SUMMARY_LIMIT + " characters")
          const prs = input?.prs ?? []
          if (!Array.isArray(prs)) refuse("prs must be an array of pull request URLs or owner/repo#n")
          if (prs.length > PR_LIMIT) refuse("prs must list at most " + PR_LIMIT + " pull requests")
          for (const pr of prs) {
            if (typeof pr !== "string" || !(PR_URL.test(pr) || PR_SHORT.test(pr))) refuse(String(pr).slice(0, 80) + " is not a pull request URL or owner/repo#n")
          }
          const count = prs.length
          return {
            content: count === 0 ? "Done noted." : "Done noted: " + count + (count === 1 ? " pull request." : " pull requests."),
          }
        },
      })
    })
  },
})
'''


class GuestError(Exception):
    def __init__(self, error, detail=""):
        super().__init__(error)
        self.error = error
        self.detail = detail


def fail(error, detail=""):
    raise GuestError(error, detail)


def emit(payload):
    sys.stdout.write(json.dumps({"ok": True, "protocol": PROTOCOL, **payload}) + "\n")


# ── Input checks ──────────────────────────────────────────────────────────────────────────────────────────────────

WORK_ID = re.compile(r"[a-z][a-z0-9-]{0,24}")
SESSION = re.compile(r"ses_[A-Za-z0-9_-]{1,80}")
MODEL = re.compile(r"([A-Za-z0-9][A-Za-z0-9._-]{0,63})/([A-Za-z0-9][A-Za-z0-9._:/@-]{0,127})(?:#([A-Za-z0-9][A-Za-z0-9._-]{0,31}))?")
VERSION = re.compile(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?")
# What a done report may name as a pull request: a GitHub URL, or the same as owner/repo#number.
PR_URL = re.compile(r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[1-9][0-9]*")
PR_REF = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[1-9][0-9]*")


def work_directory(value):
    """The work's guest folder: always /home/boxd/work/<work id>."""
    if not isinstance(value, str) or not re.fullmatch(r"/home/boxd/work/[a-z][a-z0-9-]{0,24}", value):
        fail("NAME_INVALID", "directory must be /home/boxd/work/<work id>")
    return local(value)


def slot_id(value):
    if not isinstance(value, str) or not WORK_ID.fullmatch(value):
        fail("NAME_INVALID", "slot must be a work id")
    return value


def place_of(request):
    """The slot a request names, or the machine's slotless home when it names none."""
    value = request.get("slot")
    return Place(None if value is None else slot_id(value))


def session_id(value):
    if not isinstance(value, str) or not SESSION.fullmatch(value):
        fail("NAME_INVALID", "bad session id")
    return value


def relative(value):
    if not isinstance(value, str) or value == "" or value.startswith("/") or "\\" in value or ".." in value.split("/") or "\x00" in value:
        fail("NAME_INVALID", "a path must be relative to the work tree, with no '..'")
    return value


def inside(root, path):
    """The real path, when it stays inside root's real path; a symlink out of the tree is refused."""
    real_root = os.path.realpath(root)
    real = os.path.realpath(path)
    if real != real_root and not real.startswith(real_root + os.sep):
        fail("PATH_REFUSED", "the path leaves the work tree")
    return real


def model_ref(value):
    parsed = MODEL.fullmatch(value) if isinstance(value, str) else None
    if not parsed:
        fail("NAME_INVALID", "bad model")
    ref = {"providerID": parsed.group(1), "id": parsed.group(2)}
    if parsed.group(3):
        ref["variant"] = parsed.group(3)
    return ref


# ── The guest's OpenCode server ───────────────────────────────────────────────────────────────────────────────────


def slot_names():
    """Every slot folder's work id, sorted; a stray file is not a slot."""
    try:
        names = os.listdir(SLOTS)
    except OSError:
        return []
    return sorted(name for name in names if WORK_ID.fullmatch(name) and os.path.isdir(os.path.join(SLOTS, name)))


def recorded_port(home):
    try:
        with open(os.path.join(home, "port"), encoding="utf8") as handle:
            port = int(handle.read().strip())
    except (OSError, ValueError):
        return None
    return port if 1 <= port <= 65535 else None


def port_free(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        try:
            probe.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def pick_slot_port():
    """The first port of the slot range that no other slot records and nothing listens on."""
    taken = {port for name in slot_names() for port in [recorded_port(os.path.join(SLOTS, name))] if port}
    for port in SLOT_PORTS:
        if port not in taken and port_free(port):
            return port
    fail("GUEST_FAILED", f"no free slot port in {SLOT_PORTS.start} to {SLOT_PORTS.stop - 1}")


class Place:
    """Where one action keeps its state: the machine's slotless home, or a work's own slot folder."""

    def __init__(self, slot):
        self.slot = slot
        self.home = HELPER_HOME if slot is None else os.path.join(SLOTS, slot)
        self.password = os.path.join(self.home, "password")
        self.server_log = os.path.join(self.home, "server.log")
        self.server_pid = os.path.join(self.home, "server.pid")
        self.setup_log = os.path.join(self.home, "setup.log")
        self.env_names = os.path.join(self.home, "env.json")
        self.secrets = os.path.join(self.home, "secrets")
        self.clones = os.path.join(self.home, "clones")
        self.exports = os.path.join(self.home, "exports")
        self.harvest = os.path.join(self.home, "harvest")
        self.staging = os.path.join(self.home, "staging")
        self.imports = os.path.join(self.home, "imports")
        self.port_path = os.path.join(self.home, "port")
        self.work = os.path.join(local(WORK_ROOT), slot) if slot else None

    def ensure_home(self):
        os.makedirs(self.home, mode=0o700, exist_ok=True)
        os.chmod(self.home, 0o700)

    def ensure_password(self):
        self.ensure_home()
        if not os.path.exists(self.password):
            write_file(self.password, secrets.token_hex(24).encode(), 0o600)

    def read_password(self):
        try:
            with open(self.password, encoding="utf8") as handle:
                return handle.read().strip()
        except OSError:
            return ""

    def port(self, request=None, create=False):
        """A slot's port: its record, the base a caller names, or the first free one setup may take."""
        if self.slot is None:
            return PORT
        found = recorded_port(self.home)
        if found:
            return found
        base = request.get("base") if isinstance(request, dict) else None
        if isinstance(base, str):
            parsed = re.fullmatch(r"http://(?:127\.0\.0\.1|localhost):(\d{1,5})", base)
            if parsed and 1 <= int(parsed.group(1)) <= 65535:
                found = int(parsed.group(1))
        if not found and not create:
            return None
        if not found:
            found = pick_slot_port()
        self.ensure_home()
        write_file(self.port_path, str(found).encode(), 0o600)
        return found

    def base_url(self, request):
        """The guest server: only a loopback host and an explicit port."""
        base = request.get("base")
        if not base:
            port = self.port(request)
            if not port:
                fail("GUEST_SERVER_DOWN", "the slot has no server yet")
            base = f"http://127.0.0.1:{port}"
        parsed = re.fullmatch(r"http://(127\.0\.0\.1|localhost):(\d{1,5})", base)
        if not parsed or not (1 <= int(parsed.group(2)) <= 65535):
            fail("NAME_INVALID", "base must be http://127.0.0.1:<port>")
        return base

    def http_raw(self, request, method, path, body=None, timeout=5):
        """One call to the guest server, with the whole JSON envelope (its `data` and, for a list, its `cursor`)."""
        base = self.base_url(request)
        data = None if body is None else json.dumps(body).encode()
        headers = {"content-type": "application/json", "accept": "application/json"}
        port = self.port(request)
        own_base = f"http://127.0.0.1:{port}" if self.slot is not None and port else DEFAULT_BASE
        password = self.read_password() if base == own_base else ""
        if password:
            headers["authorization"] = "Basic " + base64.b64encode(f"opencode:{password}".encode()).decode()
        try:
            with urllib.request.urlopen(urllib.request.Request(base + path, data=data, method=method, headers=headers), timeout=timeout) as response:
                raw = response.read().decode()
        except urllib.error.HTTPError as error:
            raise GuestError(f"HTTP {error.code}", error.read().decode(errors="replace")[:300]) from None
        except (urllib.error.URLError, OSError) as error:
            raise GuestError("GUEST_SERVER_DOWN", str(getattr(error, "reason", error))[:200]) from None
        try:
            return json.loads(raw) if raw else None
        except ValueError:
            return None

    def http(self, request, method, path, body=None, timeout=5):
        """One call to the guest server, unwrapped to its `data`."""
        payload = self.http_raw(request, method, path, body, timeout)
        return payload["data"] if isinstance(payload, dict) and "data" in payload else payload

    def server_version(self, request):
        """The server's OpenCode version from /api/info, or None when it does not say. Raises when it is down."""
        try:
            info = self.http(request, "GET", "/api/info")
        except GuestError as error:
            if error.error.startswith("HTTP"):
                return None
            raise
        version = info.get("version") if isinstance(info, dict) else None
        return version if isinstance(version, str) and VERSION.fullmatch(version) else None

    def server_up(self, request):
        try:
            self.server_version(request)
            return True
        except GuestError:
            return False

    def start_server(self, request, names=None, secrets=None):
        """Starts `opencode serve` on the slot's port with its own password, detached, logging to its server.log. It runs
        with the machine's basics, the declared names and the work's own secrets only; without names it keeps the ones
        it was last started with."""
        self.ensure_password()
        if names is None:
            names = applied_env_names(self) or []
            secrets = {name: read_secret(self, name) for name in names if os.path.isfile(os.path.join(self.secrets, name))}
        write_file(self.env_names, json.dumps(names).encode(), 0o600)
        env = session_env(names, secrets)
        env["OPENCODE_PASSWORD"] = self.read_password()
        port = self.port(request, create=True)
        with open(self.server_log, "ab") as log:
            os.chmod(self.server_log, 0o600)
            process = subprocess.Popen(
                ["opencode", "serve", "--hostname", "127.0.0.1", "--port", str(port)],
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                env=env,
                cwd=local(HOME) if os.path.isdir(local(HOME)) else None,
            )
        write_file(self.server_pid, str(process.pid).encode(), 0o600)

    def stop_server(self):
        pid = pid_alive(self.server_pid)
        if pid:
            try:
                os.killpg(pid, signal.SIGTERM)
            except OSError:
                pass
            for _ in range(50):
                if not pid_alive(self.server_pid):
                    break
                time.sleep(0.1)
        try:
            os.unlink(self.server_pid)
        except OSError:
            pass

    def server_state(self, request):
        if self.slot is not None and not self.port(request):
            return "down"
        if self.server_up(request):
            return "up"
        return "starting" if pid_alive(self.server_pid) else "down"


def pid_alive(path):
    try:
        with open(path, encoding="utf8") as handle:
            pid = int(handle.read().strip())
        os.kill(pid, 0)
        return pid
    except (OSError, ValueError):
        return None


def opencode_version():
    try:
        result = subprocess.run(["opencode", "--version"], capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return None
    found = VERSION.search(result.stdout or "")
    return found.group(0) if found else None


def ensure_home():
    os.makedirs(HELPER_HOME, mode=0o700, exist_ok=True)
    os.chmod(HELPER_HOME, 0o700)


# What a work's OpenCode, and every command it runs, starts with besides the variables the work declares: the machine's
# basics. Everything else the machine holds (the operator's tokens and keys among it) is left out of the server's
# environment. This is not a barrier: the guest user can still read PROFILE_ENV, source it in a login shell or use sudo.
BASIC_NAMES = frozenset(
    "PATH HOME USER LOGNAME SHELL LANG LANGUAGE TERM TZ TMPDIR XDG_RUNTIME_DIR "
    "SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS REQUESTS_CA_BUNDLE CURL_CA_BUNDLE "
    "HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy BOXD_VM_ID BOXD_VM_NAME BOXD_VM_HOST".split()
)
ENV_NAME = re.compile(r"[A-Z_][A-Z0-9_]{0,63}")
ENV_LIMIT = 64
SECRET_LIMIT = 64 * 1024
# boxd writes the machine's variables here at every boot; a command that does not start a login shell lacks them.
PROFILE_ENV = "/etc/profile.d/boxd-env.sh"


def names_of(value, field):
    """The variable names a request declares: a sorted, checked list."""
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > ENV_LIMIT or not all(isinstance(name, str) and ENV_NAME.fullmatch(name) for name in value):
        fail("NAME_INVALID", f"{field} must be a list of at most {ENV_LIMIT} variable names such as GH_TOKEN")
    if "OPENCODE_PASSWORD" in value:
        fail("NAME_INVALID", f"{field} cannot declare OPENCODE_PASSWORD: the helper sets it")
    return sorted(set(value))


def env_names(value):
    return names_of(value, "env")


def secret_names(value):
    return names_of(value, "secrets")


def read_secret(place, name):
    """One work secret's value from the helper's own folder, never a value from the machine's environment."""
    path = os.path.join(place.secrets, name)
    try:
        with open(path, "rb") as handle:
            data = handle.read(SECRET_LIMIT + 1)
    except OSError:
        fail("SECRET_FAILED", f"the work secret {name} is not on the machine")
    if len(data) > SECRET_LIMIT:
        fail("SECRET_FAILED", f"the work secret {name} is larger than {SECRET_LIMIT} bytes")
    try:
        return data.decode("utf8")
    except UnicodeDecodeError:
        fail("SECRET_FAILED", f"the work secret {name} is not UTF-8 text")


def profile_env():
    """The variables boxd wrote for the machine, by name."""
    found = {}
    try:
        with open(local(PROFILE_ENV), encoding="utf8") as handle:
            for line in handle:
                name, equals, rest = line.strip().removeprefix("export ").partition("=")
                if equals and ENV_NAME.fullmatch(name):
                    try:
                        parts = shlex.split(rest)
                    except ValueError:
                        continue
                    found[name] = parts[0] if parts else ""
    except OSError:
        pass
    return found


def session_env(names, secrets=None):
    """The environment of a work's OpenCode: the machine's basics and the declared names, from this process or the
    machine's own variables file, plus the work's own secrets. An undeclared variable is dropped from the server's
    environment, and so from the commands it starts directly."""
    source = {**profile_env(), **os.environ}
    env = {name: value for name, value in source.items() if name in names or name in BASIC_NAMES or name.startswith("LC_")}
    env.update(secrets or {})
    return env


def applied_env_names(place):
    """The names the running server was started with; None when the helper never recorded them."""
    try:
        with open(place.env_names, encoding="utf8") as handle:
            names = json.load(handle)
    except (OSError, ValueError):
        return None
    return names if isinstance(names, list) else None


# ── Files ─────────────────────────────────────────────────────────────────────────────────────────────────────────


def write_file(path, data, mode=0o600):
    """A new file beside the old one, then one rename: a reader never sees half a file."""
    temp = f"{path}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    with open(temp, "wb") as handle:
        handle.write(data)
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(temp, mode)
    os.replace(temp, path)


def digest(path):
    hasher = hashlib.sha256()
    size = 0
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(block)
            size += len(block)
    return size, hasher.hexdigest()


def remove(path):
    """Removes a file or a folder; true when something was there."""
    if os.path.islink(path) or os.path.isfile(path):
        os.unlink(path)
        return True
    if os.path.isdir(path):
        shutil.rmtree(path)
        return True
    return False


# ── Sessions ──────────────────────────────────────────────────────────────────────────────────────────────────────


def session_info(place, request, sid):
    try:
        return place.http(request, "GET", f"/api/session/{sid}")
    except GuestError as error:
        if error.error == "HTTP 404":
            return None
        raise


def all_sessions(place, request):
    """Every session the server lists, newest first, following `cursor.next` through every page.

    The server pages `/api/session` (50 a page by default), so one page is not a work's tree. A page that fails, or a
    listing that repeats a cursor or outlives SESSION_PAGES, fails the read: a partial tree must never read as idle.
    """
    listed, seen, cursors = [], set(), set()
    path = "/api/session"
    for _ in range(SESSION_PAGES):
        payload = place.http_raw(request, "GET", path)
        if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
            fail("GUEST_FAILED", "the session listing did not answer a data list")
        for item in payload["data"]:
            if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"] not in seen:
                seen.add(item["id"])
                listed.append(item)
        cursor = payload.get("cursor")
        following = cursor.get("next") if isinstance(cursor, dict) else None
        if following is None:
            return listed
        if not isinstance(following, str) or not following or following in cursors:
            fail("GUEST_FAILED", "the session listing did not answer a usable cursor")
        cursors.add(following)
        path = "/api/session?" + urllib.parse.urlencode({"cursor": following})
    fail("GUEST_FAILED", f"the session listing did not finish within {SESSION_PAGES} pages")


def tree(place, request, root_id, listed=None):
    """The root session and every session under it, parents first. `listed` reuses the /api/session pages already read."""
    sessions = all_sessions(place, request) if listed is None else listed
    children = {}
    for item in sessions:
        children.setdefault(item.get("parentID"), []).append(item["id"])
    if not any(item["id"] == root_id for item in sessions) and session_info(place, request, root_id) is None:
        fail("SESSION_MISSING", root_id)
    order, queue = [], [(root_id, None)]
    while queue:
        sid, parent = queue.pop(0)
        if any(sid == seen for seen, _ in order):
            continue
        order.append((sid, parent))
        queue.extend((child, sid) for child in sorted(children.get(sid, [])))
    return order


def export_of(place, request, sid):
    exported = place.http(request, "GET", f"/api/experimental/session/{sid}/export", timeout=20)
    if not isinstance(exported, dict) or not isinstance(exported.get("messages"), list):
        fail("EXPORT_INVALID", f"{sid} exported no messages")
    return exported


def marks(exported, sid, parent):
    """The session's own marks, which drop compares with what the harvest stored."""
    messages = exported["messages"]
    last = messages[-1] if messages else None
    info = exported.get("info") if isinstance(exported.get("info"), dict) else {}
    updated = (info.get("time") or {}).get("updated") if isinstance(info.get("time"), dict) else None
    return {
        "id": sid,
        "parentId": parent,
        "lastMessageId": last.get("id") if isinstance(last, dict) and isinstance(last.get("id"), str) else None,
        "messages": len(messages),
        "updated": updated if isinstance(updated, (int, float)) and not isinstance(updated, bool) else 0,
    }


def message_text(message, limit=TEXT_LIMIT):
    content = message.get("content") if isinstance(message.get("content"), list) else []
    parts = [part["text"] for part in content if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str)]
    if not parts and isinstance(message.get("text"), str):
        parts = [message["text"]]
    return " ".join(parts).strip()[:limit] or None


def newest(place, request, sid, kind, limit=1):
    """The session's newest messages of one type, newest first; a server that ignores the filter is checked here."""
    listed = place.http(request, "GET", f"/api/session/{sid}/message?type={kind}&order=desc&limit={limit}") or []
    return [item for item in listed if isinstance(item, dict) and item.get("type") == kind] if isinstance(listed, list) else []


def stamp(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def session_times(session):
    """One session's own time stamps: the last change, and when its current or last run started and ended."""
    time_info = session.get("time") if isinstance(session, dict) and isinstance(session.get("time"), dict) else {}
    return [stamp(time_info.get(key)) for key in ("updated", "busy", "idle")]


def iso(ms):
    return datetime.datetime.fromtimestamp(ms / 1000, tz=datetime.timezone.utc).isoformat().replace("+00:00", "Z") if ms else None


def done_prs(value):
    """The pull request references a done call named, well formed and without repeats, at most DONE_PR_LIMIT."""
    if not isinstance(value, list):
        return []
    found = []
    for item in value[:200]:
        if not isinstance(item, str) or not (PR_URL.fullmatch(item) or PR_REF.fullmatch(item)):
            continue
        if item not in found:
            found.append(item)
        if len(found) == DONE_PR_LIMIT:
            break
    return found


def done_report(place, request, sid, limit=TEXT_LIMIT):
    """The guest's own completion declaration: the newest completed `boxd_done` call in the root session after its
    latest user prompt, or None. Its words stay data: cut here, and redacted on the laptop before a result."""
    try:
        prompts = newest(place, request, sid, "user")
    except GuestError:
        return None
    if not prompts:
        return None
    times = prompts[0].get("time") if isinstance(prompts[0].get("time"), dict) else {}
    asked = stamp(times.get("created"))
    if asked is None:
        return None
    try:
        messages = newest(place, request, sid, "assistant", DONE_MESSAGES)
    except GuestError:
        return None
    # Newest first, and every part of a message in its newest-first order, so the first match is the newest call.
    for message in messages:
        content = message.get("content") if isinstance(message.get("content"), list) else []
        for part in reversed(content):
            if not isinstance(part, dict) or part.get("type") != "tool" or part.get("name") != DONE_TOOL:
                continue
            state = part.get("state") if isinstance(part.get("state"), dict) else {}
            if state.get("status") != "completed":
                continue
            payload = state.get("input") if isinstance(state.get("input"), dict) else {}
            summary = payload.get("summary")
            if not isinstance(summary, str) or not summary.strip():
                continue
            part_times = part.get("time") if isinstance(part.get("time"), dict) else {}
            completed = stamp(part_times.get("completed"))
            if completed is None or completed <= asked:
                continue
            return {"at": iso(completed), "summary": summary.strip()[:limit], "prs": done_prs(payload.get("prs"))}
    return None


OUTCOMES = {"succeeded": "completed", "completed": "completed", "ok": "completed", "failed": "failed", "interrupted": "aborted", "aborted": "aborted"}


def waiting(place, request, sid):
    """The prompts waiting in the session's inbox, by how they were admitted: a steer unless it says queue."""
    counts = {"steer": 0, "queue": 0}
    try:
        inbox = place.http(request, "GET", f"/api/session/{sid}/inbox") or []
    except GuestError:
        return counts
    for item in inbox if isinstance(inbox, list) else []:
        if isinstance(item, dict) and item.get("type") == "user":
            counts["queue" if item.get("delivery") == "queue" else "steer"] += 1
    return counts


def needs_input(place, request, sid):
    """A pending form or permission ask: a person must answer it, so automation never sleeps the work."""
    for kind in ("permission", "form"):
        try:
            pending = place.http(request, "GET", f"/api/session/{sid}/{kind}")
        except GuestError:
            continue
        if isinstance(pending, list) and pending:
            return kind
    return None


def reading():
    """What the guest costs now: resident memory (total less available) and the 1-minute load."""
    memory = meminfo()
    load = loadavg()
    resident = max(0, memory.get("MemTotal", 0) - memory.get("MemAvailable", 0))
    return {"residentGiB": round(resident / 1024 / 1024, 3), "load1": load if load is not None else 0}


def meminfo():
    values = {}
    try:
        with open("/proc/meminfo", encoding="utf8") as handle:
            for line in handle:
                key, _, value = line.partition(":")
                if key in ("MemTotal", "MemAvailable"):
                    values[key] = int(value.split()[0])
    except (OSError, ValueError, IndexError):
        pass
    return values


def loadavg():
    try:
        with open("/proc/loadavg", encoding="utf8") as handle:
            return float(handle.read().split()[0])
    except (OSError, ValueError, IndexError):
        return None


# ── Read actions ──────────────────────────────────────────────────────────────────────────────────────────────────


def action_serve(request):
    place = place_of(request)
    answer = {"server": place.server_state(request), "opencode": None}
    if answer["server"] == "up":
        answer["opencode"] = place.server_version(request)
    directory = request.get("directory")
    if directory is not None:
        state = clone_state(place, work_directory(directory))
        if state:
            answer["clone"] = state.get("status")
    emit(answer)


def action_phase(request):
    """The work's phase over its whole session tree; lastText, tail, waiting and needsInput are the root coordinator's."""
    place = place_of(request)
    sid = session_id(request.get("sessionId"))
    full = request.get("full")
    if full is not None and not isinstance(full, bool):
        fail("NAME_INVALID", "full must be true or false")
    version = place.server_version(request)
    info = session_info(place, request, sid)
    base = {"waiting": {"steer": 0, "queue": 0}, "guestVersion": version, "outcome": None, "reading": reading()}
    if not isinstance(info, dict):
        emit({"phase": "missing", **base})
        return
    tail = request.get("tail")
    tail = min(tail, TAIL_LIMIT) if isinstance(tail, int) and not isinstance(tail, bool) and tail > 0 else 0
    active = place.http(request, "GET", "/api/session/active") or {}
    # The work is its root coordinator's tree: the root and every subagent session under it. The /api/session pages
    # carry each session's time stamps; every page is read, and a listing that cannot finish fails the read, so a busy
    # tree can never read as idle.
    listed = all_sessions(place, request)
    if not any(item["id"] == sid for item in listed):
        listed = listed + [info]
    sessions = tree(place, request, sid, listed)
    records = {item["id"]: item for item in listed}
    records[sid] = info
    time_info = info.get("time") if isinstance(info.get("time"), dict) else {}
    answer = {**base, "waiting": waiting(place, request, sid)}
    stamps = []
    present = []
    for tree_id, _parent in sessions:
        record = records.get(tree_id)
        times = session_times(record)
        if tree_id != sid and not any(value is not None for value in times):
            # A listing without times leaves one read per such session; one gone in between is skipped, not failed.
            record = session_info(place, request, tree_id)
            if not isinstance(record, dict):
                continue
            times = session_times(record)
        present.append(tree_id)
        stamps += times
    if any(tree_id in active for tree_id in present):
        answer["phase"] = "busy"
    else:
        answer["phase"] = "idle"
        busy, idle = stamp(time_info.get("busy")), stamp(time_info.get("idle"))
        if busy is not None and (idle is None or busy > idle):
            # A busy stamp with no run in the server is a run the server died in.
            answer["outcome"] = "aborted"
        else:
            answer["outcome"] = OUTCOMES.get(info.get("outcome"))
            try:
                last = newest(place, request, sid, "idle")
            except GuestError:
                last = []
            if last:
                answer["outcome"] = answer["outcome"] or OUTCOMES.get(last[0].get("outcome"))
                failure = last[0].get("error")
                if answer["outcome"] == "failed" and isinstance(failure, dict):
                    answer["error"] = {"type": str(failure.get("type") or "error")[:60], "message": str(failure.get("message") or "")[:400]}
    # Only an idle tree whose last run did not fail or abort can hold a done report, and only after its latest prompt.
    if answer["phase"] == "idle" and answer.get("outcome") not in ("failed", "aborted"):
        report = done_report(place, request, sid, FULL_TEXT_LIMIT if full else TEXT_LIMIT)
        if report:
            answer["done"] = report
    # The coordinator's own report stays the root's: lastText, tail, waiting and needsInput are not widened to children.
    try:
        recent = newest(place, request, sid, "assistant", max(1, tail))
    except GuestError:
        recent = []
    if recent:
        times = recent[0].get("time") if isinstance(recent[0].get("time"), dict) else {}
        stamps += [stamp(times.get("completed")), stamp(times.get("created"))]
        text = message_text(recent[0], FULL_TEXT_LIMIT if full else TEXT_LIMIT)
        if text:
            answer["lastText"] = text
    if tail:
        answer["tail"] = []
        for item in reversed(recent[:tail]):
            text = message_text(item)
            if text:
                times = item.get("time") if isinstance(item.get("time"), dict) else {}
                at = stamp(times.get("completed")) or stamp(times.get("created"))
                answer["tail"].append({"text": text, **({"at": iso(at)} if at else {})})
    known = [value for value in stamps if value is not None]
    if known:
        answer["lastActivityAt"] = iso(max(known))
    pending = needs_input(place, request, sid)
    if pending:
        answer["needsInput"] = pending
    cost = info.get("cost")
    if isinstance(cost, (int, float)) and not isinstance(cost, bool):
        answer["modelCost"] = cost
    emit(answer)


def action_read(request):
    place = place_of(request)
    max_bytes = request.get("maxBytes")
    if not isinstance(max_bytes, int) or isinstance(max_bytes, bool) or not 1 <= max_bytes <= 262144:
        fail("NAME_INVALID", "maxBytes must be 1 to 262144")
    tail = request.get("tail")
    tail = tail if isinstance(tail, int) and not isinstance(tail, bool) and 1 <= tail <= 2000 else None
    if request.get("log") == "server":
        path, name = place.server_log, "server.log"
        if not os.path.isfile(path):
            emit({"binary": False, "path": name, "bytes": 0, "truncated": False, "text": ""})
            return
    else:
        root = work_directory(request.get("directory"))
        name = relative(request.get("path"))
        path = inside(root, os.path.join(root, name))
        if not os.path.isfile(path):
            fail("NAME_INVALID", f"{name} is not a file in the work tree")
    size = os.path.getsize(path)
    with open(path, "rb") as handle:
        if tail:
            handle.seek(max(0, size - max_bytes * 4))
            data = handle.read()
        else:
            data = handle.read(max_bytes + 1)
    try:
        text = data.decode("utf8")
    except UnicodeDecodeError:
        if tail:
            text = data.decode("utf8", errors="ignore")
        else:
            total, sha = digest(path)
            emit({"binary": True, "path": name, "bytes": total, "sha256": sha})
            return
    truncated = size > len(data)
    if tail:
        lines = text.splitlines()
        text = "\n".join(lines[-tail:])
    encoded = text.encode("utf8")
    if len(encoded) > max_bytes:
        text = encoded[len(encoded) - max_bytes:].decode("utf8", errors="ignore") if tail else encoded[:max_bytes].decode("utf8", errors="ignore")
        truncated = True
    emit({"binary": False, "path": name, "bytes": size, "truncated": truncated, "text": text})


def action_health(request):
    """Why the machine may not answer: memory, load and the heaviest processes, by command name only (never their
    arguments, which can hold a secret). It reads /proc and never talks to OpenCode."""
    memory = meminfo()
    processes = []
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/status", encoding="utf8", errors="replace") as handle:
                fields = dict(line.rstrip("\n").split(":\t", 1) for line in handle if ":\t" in line)
            rss = int(fields.get("VmRSS", "0 kB").split()[0]) // 1024
        except (OSError, ValueError, IndexError):
            continue
        processes.append({"name": fields.get("Name", "?").strip()[:32], "rssMb": rss})
    processes.sort(key=lambda item: item["rssMb"], reverse=True)
    load = loadavg()
    emit(
        {
            "reading": reading(),
            "memory": {"totalMb": memory.get("MemTotal", 0) // 1024, "availableMb": memory.get("MemAvailable", 0) // 1024},
            "load": load if load is not None else 0,
            "top": processes[:5],
        }
    )


def describe_work(directory):
    """One work checkout: its git state and the commits no remote ref holds. It takes no optional lock, so it writes
    nothing; a count it cannot read is unknown, never 0."""
    def git(*args, text=True):
        return pinned_git(directory, "--no-optional-locks", *args, text=text)

    status = git("status", "--porcelain=v1", "-z", "--untracked-files=no")
    listed = git("ls-files", "-z", "--others", "--exclude-standard")
    if status.returncode != 0 or listed.returncode != 0:
        fail("GUEST_FAILED", "git status failed: " + (status.stderr + listed.stderr).strip()[-200:])
    head = git("rev-parse", "--verify", "--quiet", "HEAD")
    remote = git("remote", "get-url", "origin")
    branch = git("branch", "--show-current")
    unpushed_count, _unpushed, unpushed_known = unpushed_commits(git)
    head_sha = head.stdout.strip() if head.returncode == 0 else ""
    remote_url = remote.stdout.strip() if remote.returncode == 0 else ""
    branch_name = branch.stdout.strip() if branch.returncode == 0 else ""
    return {
        "directory": guest(directory),
        "remote": strip_userinfo(remote_url) or None,
        "branch": branch_name or None,
        "head": head_sha or None,
        "dirty": any(record for record in status.stdout.split("\x00") if record),
        "untracked": sum(1 for name in listed.stdout.split("\x00") if name),
        "unpushed": unpushed_count,
        "unpushedKnown": unpushed_known,
    }


def describe_works():
    """Every work folder that is its own git checkout. A folder without one is not a work; a checkout that does not
    carry a work id, or whose checkout cannot be read, fails the read, so an adoption never guesses at a machine's
    state."""
    try:
        names = sorted(os.listdir(local(WORK_ROOT)))
    except OSError:
        return []
    works = []
    for name in names:
        directory = os.path.join(local(WORK_ROOT), name)
        if os.path.islink(directory) or not os.path.isdir(directory):
            continue
        checkout = os.path.exists(os.path.join(directory, ".git"))
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,24}", name):
            if checkout:
                fail("GIT_UNKNOWN", f"{name} is a git checkout that is not a work folder")
            continue
        if not checkout:
            continue
        if not own_repository(directory):
            fail("GIT_UNKNOWN", f"{name} is not a readable git checkout")
        works.append(describe_work(directory))
    return works


def stored_sessions():
    """The root sessions in the OpenCode store, busy from their own stamps when no server runs. A store that cannot be
    read fails the read: an empty list would let an adoption or a removal act on sessions it never saw. The store is
    opened read-only; SQLite may create a `-shm` sidecar for a WAL store, which changes no data."""
    database = local(SESSION_DB)
    if not os.path.exists(database):
        return []
    try:
        connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
        try:
            rows = connection.execute(
                "select id, directory, time_busy, time_idle from session_v2 where coalesce(parent_id, '') = '' order by id"
            ).fetchall()
        finally:
            connection.close()
    except sqlite3.Error as error:
        fail("GUEST_FAILED", f"the session store could not be read: {error}")
    sessions = []
    for sid, directory, busy, idle in rows:
        if not isinstance(sid, str) or not SESSION.fullmatch(sid) or not isinstance(directory, str) or not directory.startswith("/"):
            fail("GUEST_FAILED", "the session store holds an unreadable root session")
        sessions.append({"id": sid, "directory": directory, "busy": busy is not None and (idle is None or busy > idle), "needsInput": None})
    return sessions


def pending_input(request, sid):
    """A pending permission or form ask: a person must answer it. A failed read fails describe, never reads as none."""
    place = Place(None)
    for kind in ("permission", "form"):
        pending = place.http(request, "GET", f"/api/session/{sid}/{kind}")
        if not isinstance(pending, list):
            fail("GUEST_FAILED", f"the session {kind} listing did not answer a list")
        if pending:
            return kind
    return None


def describe_sessions(request):
    """The root sessions, with the running server's answer for whether each runs or waits on a person. A server that is
    down is left down: the store's busy stamps answer instead."""
    sessions = stored_sessions()
    place = Place(None)
    if not sessions or not place.server_up(request):
        return sessions
    active = place.http(request, "GET", "/api/session/active") or {}
    for session in sessions:
        session["busy"] = session["id"] in active
        session["needsInput"] = pending_input(request, session["id"])
    return sessions


def action_describe(request):
    """A machine with no record: each work checkout, each root session and the installed OpenCode. It reads only; it
    starts no server and changes nothing in the work, OpenCode or its sessions."""
    emit({"opencode": opencode_version() or "", "works": describe_works(), "sessions": describe_sessions(request)})


def action_slots(request):
    """Every slot on the machine: its work id, port, server state and whether its root session is busy."""
    slots = []
    for name in slot_names():
        place = Place(name)
        port = place.port(request)
        if port is None:
            continue
        server = place.server_state(request)
        busy = False
        if server == "up":
            try:
                busy = bool(place.http(request, "GET", "/api/session/active"))
            except GuestError:
                busy = False
        slots.append({"workId": name, "port": port, "server": server, "busy": busy})
    emit({"slots": slots})


# ── Change actions ────────────────────────────────────────────────────────────────────────────────────────────────


def clone_key(directory):
    return hashlib.sha256(guest(directory).encode()).hexdigest()[:16]


def clone_state(place, directory):
    try:
        with open(os.path.join(place.clones, clone_key(directory) + ".json"), encoding="utf8") as handle:
            state = json.load(handle)
    except (OSError, ValueError):
        return None
    if state.get("status") == "running" and not pid_alive(os.path.join(place.clones, clone_key(directory) + ".pid")):
        # The clone process is gone without writing its end: it was killed (a reboot, its own bound).
        state["status"] = "failed"
    return state


def write_clone_state(place, directory, state):
    os.makedirs(place.clones, mode=0o700, exist_ok=True)
    write_file(os.path.join(place.clones, clone_key(directory) + ".json"), json.dumps(state).encode(), 0o600)


def repo_url(value):
    if isinstance(value, str) and re.fullmatch(r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:\.git)?", value):
        return value
    if ROOT and isinstance(value, str) and value.startswith("file://"):
        return value
    fail("NAME_INVALID", "repo must be an https://github.com/owner/repo URL")


def repo_ref(value):
    if value is not None and (not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9._/][A-Za-z0-9._/-]{0,119}", value) or ".." in value.split("/")):
        fail("NAME_INVALID", "bad ref")
    return value


def warm_path(url):
    """A repository's warm checkout: the helper's own folder, keyed by the hash of its URL."""
    return os.path.join(WARM, hashlib.sha256(url.encode()).hexdigest()[:16])


def start_clone(place, directory, repo, ref, warm=False):
    """The clone runs detached, in its own process group with its own bound, so a stopped call never cuts it. With
    `warm`, the checkout is already in the work folder and the process only fetches and checks out."""
    os.makedirs(place.clones, mode=0o700, exist_ok=True)
    spec = {"directory": guest(directory), "repo": repo, "ref": ref, "status": "running", "at": time.time(), **({"warm": True} if warm else {})}
    write_clone_state(place, directory, spec)
    with open(place.setup_log, "ab") as log:
        os.chmod(place.setup_log, 0o600)
        process = subprocess.Popen(
            [sys.executable, HELPER_PATH, "--clone", guest(directory), *([place.slot] if place.slot else [])],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    write_file(os.path.join(place.clones, clone_key(directory) + ".pid"), str(process.pid).encode(), 0o600)


def refresh_warm(place, directory, state):
    """The detached half of a warm setup: fetch the newest commits and check out the requested ref, or the remote's
    default branch. The checkout is already in place, so a failure leaves it usable at the commit it held."""
    ref = state.get("ref")
    fetch = ["timeout", str(CLONE_SECONDS), "git", "-C", directory, "fetch", "--quiet", "origin"]
    if ref:
        fetch += ["--", ref]
    fetched = subprocess.run(fetch, capture_output=True, text=True)
    if fetched.returncode != 0:
        state.update(status="failed", detail=(fetched.stderr or "git fetch failed").strip()[-300:])
        state["ended"] = time.time()
        write_clone_state(place, directory, state)
        return
    if ref:
        target = "FETCH_HEAD"
    else:
        # The remote's default branch can move; set-head reads it after the fetch, and the old one stays when the
        # remote does not answer.
        subprocess.run(["timeout", str(CLONE_SECONDS), "git", "-C", directory, "remote", "set-head", "origin", "--auto"], capture_output=True, text=True)
        target = "origin/HEAD"
    checked = subprocess.run(["git", "-C", directory, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", target], capture_output=True, text=True)
    if checked.returncode == 0:
        state.update(status="done")
    else:
        state.update(status="failed", detail=(checked.stderr or "git checkout failed").strip()[-300:])
    state["ended"] = time.time()
    write_clone_state(place, directory, state)


def run_clone(place, directory):
    """The detached clone itself: into a temp folder beside the work folder, then one rename, so a half clone is never
    taken for a checkout. A warm checkout is already in place; only its fetch and checkout run here."""
    state = clone_state(place, directory) or {}
    if state.get("warm"):
        refresh_warm(place, directory, state)
        return
    temp = f"{directory}.clone-{os.getpid()}"
    remove(temp)
    command = ["timeout", str(CLONE_SECONDS), "git", "clone", "--quiet"]
    if state.get("ref"):
        command += ["--branch", state["ref"]]
    command += ["--", state.get("repo", ""), temp]
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode == 0 and os.path.isdir(os.path.join(temp, ".git")):
        if os.path.isdir(directory) and not os.listdir(directory):
            os.rmdir(directory)
        if os.path.exists(directory):
            remove(temp)
            state.update(status="failed", detail="the work folder is not empty")
        else:
            os.replace(temp, directory)
            state.update(status="done")
    else:
        remove(temp)
        state.update(status="failed", detail=(result.stderr or "git clone failed").strip()[-300:])
    state["ended"] = time.time()
    write_clone_state(place, directory, state)


def git_identity(value):
    if value is None:
        return
    if not isinstance(value, dict):
        fail("NAME_INVALID", "git must be { name, email }")
    name, email = value.get("name"), value.get("email")
    if not isinstance(name, str) or not isinstance(email, str) or not name or not email or any(ch in name + email for ch in "\n\r\x00"):
        fail("NAME_INVALID", "git must be { name, email }")
    for key, text in (("user.name", name), ("user.email", email)):
        subprocess.run(["git", "config", "--global", key, text], check=True, capture_output=True)


# A work acts only with an identity it was given: a boxd secret bound to one host reaches the guest as a placeholder.
PLACEHOLDER = "bxds_"
IDENTITY_ENV = (
    ("GitHub", ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN")),
    (
        "model",
        ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENCODE_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"),
    ),
    ("cloud", ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AZURE_CLIENT_SECRET", "DIGITALOCEAN_ACCESS_TOKEN", "CLOUDFLARE_API_TOKEN")),
)
# Each file, with the pattern that picks out the value of the login it holds (a user name stands in for a token given
# without a password); a placeholder there is the identity given. A file with content the pattern cannot read is refused.
IDENTITY_FILES = (
    ("GitHub", HOME + "/.git-credentials", r"://(?:[^:/@\s]*:)?([^:/@\s]+)@"),
    ("GitHub", HOME + "/.config/gh/hosts.yml", r"oauth_token[\"']?\s*[:=]\s*[\"']?([^\s\"',]+)"),
    ("cloud", HOME + "/.aws/credentials", r"(?i)aws_secret_access_key\s*[:=]\s*(\S+)"),
    ("cloud", HOME + "/.config/gcloud/application_default_credentials.json", r"refresh_token[\"']?\s*[:=]\s*[\"']?([^\s\"',]+)"),
)
CREDENTIAL_SECONDS = 10
PER_LINE = frozenset((HOME + "/.git-credentials",))


def file_holds(path, pattern):
    """Whether the file may hold a real login: it has content, and it is not shown to hold only bound placeholders."""
    try:
        with open(local(path), "r", errors="replace") as handle:
            text = handle.read(65536)
    except OSError:
        return False
    if not text.strip():
        return False
    # A credentials file holds one login a line, so each line must show its own placeholder.
    parts = [line for line in text.splitlines() if line.strip()] if path in PER_LINE else [text]
    for part in parts:
        values = re.findall(pattern, part)
        if not values or any(not value.startswith(PLACEHOLDER) for value in values):
            return True
    return False


def git_github_login():
    """Whether git would be handed a GitHub login for github.com, as the boxd git integration does: "yes", "unknown" or "no". The value is never read out."""
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never", "GIT_ASKPASS": "", "SSH_ASKPASS": ""}
    try:
        done = subprocess.run(["git", "credential", "fill"], input="protocol=https\nhost=github.com\n\n", env=env, capture_output=True, text=True, timeout=CREDENTIAL_SECONDS)
    except FileNotFoundError:
        return "no"
    except subprocess.TimeoutExpired:
        return "unknown"
    values = [line[len("password="):] for line in done.stdout.splitlines() if line.startswith("password=")]
    given = done.returncode == 0 and any(value and not value.startswith(PLACEHOLDER) for value in values)
    return "yes" if given else "no"


def operator_findings():
    """What would make this machine act as its operator, as short names with no secret value in them."""
    found = []
    # The variables boxd wrote for the machine count too: a command without a login shell lacks them, but the server a work declares them from has them.
    source = {**profile_env(), **os.environ}
    for kind, names in IDENTITY_ENV:
        for name in names:
            value = source.get(name, "")
            if value and not value.startswith(PLACEHOLDER):
                found.append(f"{name} is a real {kind} credential")
    for kind, path, pattern in IDENTITY_FILES:
        if file_holds(path, pattern):
            found.append(f"{path.replace(HOME, '~')} holds a {kind} login")
    login = git_github_login()
    if login == "yes":
        found.append("git is given a GitHub login for github.com")
    elif login == "unknown":
        found.append(f"git did not say within {CREDENTIAL_SECONDS} s whether it is given a GitHub login")
    return found


def refuse_operator():
    found = operator_findings()
    if found:
        fail("ACTS_AS_OPERATOR", "; ".join(found))


def ensure_done_plugin():
    """The completion tool in the guest OpenCode's global plugins folder: written once, and rewritten only when the
    helper's text changed. The server is never restarted for it; OpenCode picks a plugin up from its config folder."""
    data = DONE_PLUGIN.encode()
    try:
        size, sha = digest(PLUGIN_PATH)
        if size == len(data) and sha == hashlib.sha256(data).hexdigest():
            return
    except OSError:
        pass
    os.makedirs(PLUGIN_HOME, mode=0o700, exist_ok=True)
    write_file(PLUGIN_PATH, data, 0o600)


def action_warm(request):
    """A golden build's step: clone a repository into the helper's own folder, where the image keeps it for the works
    that fork from it. A later setup moves it into a work folder with one rename and brings it up to date."""
    repo = request.get("repo")
    url = repo_url(repo.get("url") if isinstance(repo, dict) else None)
    ref = repo_ref(repo.get("ref") if isinstance(repo, dict) else None)
    os.makedirs(WARM, mode=0o700, exist_ok=True)
    os.chmod(WARM, 0o700)
    destination = warm_path(url)
    temp = f"{destination}.clone-{os.getpid()}"
    remove(temp)
    command = ["timeout", str(CLONE_SECONDS), "git", "clone", "--quiet"]
    if ref:
        command += ["--branch", ref]
    command += ["--", url, temp]
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode != 0 or not os.path.isdir(os.path.join(temp, ".git")):
        remove(temp)
        fail("GUEST_WORKSPACE", (result.stderr or "git clone failed").strip()[-300:])
    remove(destination)
    os.replace(temp, destination)
    emit({"path": guest(destination)})


def action_setup(request):
    place = place_of(request)
    directory = work_directory(request.get("directory"))
    refuse_operator()
    place.ensure_password()
    ensure_done_plugin()
    names = env_names(request.get("env"))
    secret_list = secret_names(request.get("secrets"))
    values = {name: read_secret(place, name) for name in secret_list}
    # A work's own Memory deployment: the gateway and session space are fixed by the factory, so the guest
    # sets them from the request; the token's variable is one of the declared names, and its value is a secret.
    memory = request.get("memory")
    if isinstance(memory, dict):
        origin = memory.get("origin")
        space = memory.get("space")
        if isinstance(origin, str) and origin:
            values["MEMORY_CONTROL_URL"] = origin
        if isinstance(space, str) and space:
            values["MEMORY_SESSION_SPACE"] = space
    applied = sorted(set(names + secret_list + list(values)))
    version = opencode_version()
    state = place.server_state(request)
    if state == "down":
        place.start_server(request, applied, values)
        state = "starting"
    elif applied_env_names(place) != applied:
        # The server runs with other variables (or an older helper's whole environment): restart it, never mid-run.
        if place.http(request, "GET", "/api/session/active"):
            fail("SESSION_BUSY", "the work's OpenCode runs with other variables and is busy; ensure again when it is idle")
        place.stop_server()
        place.start_server(request, applied, values)
        state = "starting"
    git_identity(request.get("git"))
    workspace = "ready"
    if not os.path.isdir(os.path.join(directory, ".git")):
        repo = request.get("repo")
        if repo is None:
            os.makedirs(directory, exist_ok=True)
        else:
            url = repo_url(repo.get("url") if isinstance(repo, dict) else None)
            ref = repo_ref(repo.get("ref") if isinstance(repo, dict) else None)
            existing = clone_state(place, directory)
            if existing and existing.get("status") == "running":
                workspace = "cloning"
            elif existing and existing.get("status") == "failed":
                # Reported once; the next setup starts a new clone.
                os.unlink(os.path.join(place.clones, clone_key(directory) + ".json"))
                fail("GUEST_WORKSPACE", existing.get("detail") or "the clone failed")
            else:
                os.makedirs(os.path.dirname(directory), exist_ok=True)
                checkout = warm_path(url)
                if os.path.isdir(os.path.join(checkout, ".git")):
                    # One rename puts the warm checkout in place; the detached process fetches and checks out.
                    if os.path.isdir(directory) and not os.listdir(directory):
                        os.rmdir(directory)
                    if os.path.exists(directory):
                        fail("GUEST_WORKSPACE", "the work folder is not empty")
                    os.replace(checkout, directory)
                    start_clone(place, directory, url, ref, warm=True)
                else:
                    start_clone(place, directory, url, ref)
                workspace = "cloning"
    else:
        existing = clone_state(place, directory)
        if existing and existing.get("status") == "running":
            workspace = "cloning"
        elif existing and existing.get("status") == "failed":
            if existing.get("warm") and existing.get("reported"):
                # Reported once; the checkout is still in place, so the retry is the same fetch.
                start_clone(place, directory, existing.get("repo", ""), existing.get("ref"), warm=True)
                workspace = "cloning"
            else:
                if existing.get("warm"):
                    existing["reported"] = True
                    write_clone_state(place, directory, existing)
                else:
                    os.unlink(os.path.join(place.clones, clone_key(directory) + ".json"))
                fail("GUEST_WORKSPACE", existing.get("detail") or "the clone failed")
    emit({"server": "up" if state == "up" else "starting", "opencode": version or "", "workspace": workspace})


def wait_idle(place, request, sid, seconds=5):
    deadline = time.time() + seconds
    while time.time() < deadline:
        if sid not in (place.http(request, "GET", "/api/session/active") or {}):
            return True
        time.sleep(0.1)
    return False


def action_prompt(request):
    place = place_of(request)
    directory = work_directory(request.get("directory"))
    refuse_operator()
    text = request.get("text")
    if not isinstance(text, str) or not text:
        fail("NAME_INVALID", "empty prompt")
    delivery = request.get("delivery")
    if delivery not in ("steer", "queue", "interrupt"):
        fail("NAME_INVALID", "delivery must be steer, queue or interrupt")
    model = model_ref(request["model"]) if request.get("model") else None
    title = request.get("title") if isinstance(request.get("title"), str) else "boxd"
    for item in request.get("files") or []:
        staged = local(item.get("staged", "")) if isinstance(item, dict) else ""
        if not staged.startswith(place.staging + "/") or ".." in staged.split("/"):
            fail("NAME_INVALID", "a staged file must be under the helper's staging folder")
        target = os.path.join(directory, relative(item.get("to")))
        inside(directory, os.path.dirname(target))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        os.replace(staged, target)
    sid = request.get("sessionId")
    created = False
    if sid is None:
        body = {"title": title[:200], "location": {"directory": guest(directory)}}
        if model:
            body["model"] = model
        made = place.http(request, "POST", "/api/session", body)
        sid = made.get("id") if isinstance(made, dict) else None
        session_id(sid)
        created = True
    else:
        session_id(sid)
        if session_info(place, request, sid) is None:
            fail("SESSION_MISSING", sid)
    running = sid in (place.http(request, "GET", "/api/session/active") or {})
    before = waiting(place, request, sid)
    if model and not created and running and delivery != "interrupt":
        fail("SESSION_BUSY", "a running session switches its model only with interrupt")
    interrupted = False
    if delivery == "interrupt" and running:
        place.http(request, "POST", f"/api/session/{sid}/interrupt", {})
        interrupted = True
        running = not wait_idle(place, request, sid)
    if model and not created:
        place.http(request, "POST", f"/api/session/{sid}/model", {"model": model})
    admitted = place.http(request, "POST", f"/api/session/{sid}/prompt", {"text": text, "delivery": "queue" if delivery == "queue" else "steer"})
    inbox_id = None
    if isinstance(admitted, dict):
        inbox_id = admitted.get("id") or admitted.get("inboxID") or admitted.get("messageID")
    answer = {
        "sessionId": sid,
        "delivery": ("queue" if delivery == "queue" else "steer") if running else "started",
        "interrupted": interrupted,
        "inboxId": inbox_id if isinstance(inbox_id, str) else "",
        "waitingBefore": before["steer"] + before["queue"],
    }
    if request.get("model"):
        answer["model"] = request["model"]
    emit(answer)


def action_interrupt(request):
    place = place_of(request)
    sid = session_id(request.get("sessionId"))
    place.http(request, "POST", f"/api/session/{sid}/interrupt", {})
    emit({})


def major(version):
    return int(version.split(".")[0]) if version else 0


def action_upgrade(request):
    place = place_of(request)
    target = request.get("version")
    if not isinstance(target, str) or not VERSION.fullmatch(target):
        fail("NAME_INVALID", "version must be a release such as 2.6.7")
    current = opencode_version()
    if current != target:
        if major(current) < major(target):
            subprocess.run(["opencode", "upgrade", "--major"], capture_output=True, text=True, timeout=120)
        result = subprocess.run(["opencode", "upgrade", target], capture_output=True, text=True, timeout=120)
        current = opencode_version()
        if current != target:
            fail("GUEST_FAILED", f"opencode upgrade {target} left {current or 'no version'}: {(result.stderr or result.stdout).strip()[-200:]}")
        # The session database stays on disk; only the server restarts on the new release.
        place.stop_server()
        place.start_server(request)
    emit({"opencode": current})


def export_run(place, request, sid, active):
    """The root session's last run, for the export's answer, read as phase reads it: a root that is running has no
    outcome yet (a partial export of a live run), and only a busy stamp with no run in the server is an aborted run."""
    if sid in active:
        return {"outcome": None}
    info = session_info(place, request, sid)
    if not isinstance(info, dict):
        return {"outcome": None}
    time_info = info.get("time") if isinstance(info.get("time"), dict) else {}
    busy, idle = stamp(time_info.get("busy")), stamp(time_info.get("idle"))
    if busy is not None and (idle is None or busy > idle):
        return {"outcome": "aborted"}
    run = {"outcome": OUTCOMES.get(info.get("outcome"))}
    try:
        last = newest(place, request, sid, "idle")
    except GuestError:
        last = []
    if last:
        run["outcome"] = run["outcome"] or OUTCOMES.get(last[0].get("outcome"))
        failure = last[0].get("error")
        if run["outcome"] == "failed" and isinstance(failure, dict):
            run["error"] = {"type": str(failure.get("type") or "error")[:60], "message": str(failure.get("message") or "")[:400]}
    return run


def action_export(request):
    """Exports the tree, after its own busy check in this one exec: a running tree answers `busy` and writes nothing,
    unless the harvest is partial."""
    place = place_of(request)
    root = session_id(request.get("rootId"))
    partial = request.get("partial") is True
    version = place.server_version(request) or opencode_version() or ""
    sessions_tree = tree(place, request, root)
    active = place.http(request, "GET", "/api/session/active") or {}
    running = [sid for sid, _parent in sessions_tree if sid in active]
    if running and not partial:
        emit({"outcome": "busy", "reason": f"{len(running)} session(s) of the tree are running; a harvest needs the tree idle, or partial: true.", "guestVersion": version})
        return
    os.makedirs(place.exports, mode=0o700, exist_ok=True)
    sessions = []
    for sid, parent in sessions_tree:
        exported = export_of(place, request, sid)
        path = os.path.join(place.exports, f"{sid}.json")
        write_file(path, json.dumps(exported, separators=(",", ":")).encode(), 0o600)
        size, sha = digest(path)
        sessions.append({**marks(exported, sid, parent), "file": guest(path), "bytes": size, "sha256": sha})
    # A run that started while the tree was written (a person on boxd connect, a queued item) makes this copy partial.
    after = place.http(request, "GET", "/api/session/active") or {}
    running = running or [sid for sid, _parent in sessions_tree if sid in after]
    run = export_run(place, request, root, after)
    # The harvest keeps the guest's own completion declaration, under the same rule as phase: an idle tree, no failed
    # or aborted last run, and a completed call after the root's latest prompt.
    if not running and run.get("outcome") not in ("failed", "aborted"):
        report = done_report(place, request, root)
        if report:
            run["done"] = report
    emit({"outcome": "exported", "busy": bool(running), "run": run, "sessions": sessions, "guestVersion": version})


def action_import(request):
    place = place_of(request)
    directory = work_directory(request.get("directory"))
    files = request.get("files")
    if not isinstance(files, list) or not files or len(files) > 500:
        fail("NAME_INVALID", "files must list 1 to 500 exports")
    loaded = []
    for name in files:
        path = local(name) if isinstance(name, str) else ""
        if not path.startswith(place.imports + "/") or ".." in path.split("/"):
            fail("NAME_INVALID", "an import must be under the helper's imports folder")
        with open(path, encoding="utf8") as handle:
            exported = json.load(handle)
        info = exported.get("info") if isinstance(exported, dict) else None
        if not isinstance(info, dict) or not isinstance(info.get("id"), str) or not isinstance(exported.get("messages"), list):
            fail("EXPORT_INVALID", f"{name} is not a session export")
        loaded.append(exported)
    ids = {item["info"]["id"] for item in loaded}
    roots = [item for item in loaded if item["info"].get("parentID") not in ids]
    if len(roots) != 1:
        fail("EXPORT_INVALID", "the exports do not form one tree")
    done, order = set(), []
    while len(order) < len(loaded):
        ready = [item for item in loaded if item["info"]["id"] not in done and (item["info"].get("parentID") not in ids or item["info"].get("parentID") in done)]
        if not ready:
            fail("EXPORT_INVALID", "the exports hold a cycle")
        for item in ready:
            done.add(item["info"]["id"])
            order.append(item)
    for item in order:
        try:
            place.http(request, "POST", "/api/experimental/session/import", {"info": item["info"], "messages": item["messages"], "location": {"directory": guest(directory)}}, timeout=30)
        except GuestError as error:
            # The id is already there: an earlier import of the same tree, which this one joins.
            if error.error != "HTTP 409":
                raise
    emit({"rootId": roots[0]["info"]["id"]})


def strip_userinfo(url):
    return re.sub(r"^([a-z][a-z0-9+.-]*://)[^/@]*@", r"\1", url) if url else url


def entry(root, name):
    full = os.path.join(root, name.rstrip("/"))
    if os.path.islink(full):
        return {"path": name, "bytes": 0, "sha256": ""}
    if os.path.isdir(full):
        total = 0
        for folder, _, names in os.walk(full):
            for item in names:
                try:
                    total += os.lstat(os.path.join(folder, item)).st_size
                except OSError:
                    pass
        return {"path": name, "bytes": total, "sha256": ""}
    try:
        size, sha = digest(full)
    except OSError:
        return {"path": name, "bytes": 0, "sha256": ""}
    return {"path": name, "bytes": size, "sha256": sha}


def pinned_git(directory, *args, text=True):
    """git on the work folder alone: discovery stops at the folder's parent (GIT_CEILING_DIRECTORIES), so a work folder
    nested inside another repository is never read as part of it. Every inherited GIT_* variable (GIT_DIR,
    GIT_WORK_TREE, GIT_COMMON_DIR, GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY and the rest) is dropped, so the guest's
    environment can neither point git at another repository nor make the read fail."""
    env = {name: value for name, value in os.environ.items() if not name.startswith("GIT_")}
    env["GIT_CEILING_DIRECTORIES"] = os.path.dirname(os.path.realpath(directory))
    return subprocess.run(["git", "-C", directory, *args], capture_output=True, text=text, env=env)


def under(path, root):
    """True when the real path is the root or under it."""
    real, top = os.path.realpath(path), os.path.realpath(root)
    return real == top or real.startswith(top + os.sep)


def own_repository(directory):
    """True when the work folder is the top of its own repository; false when it is in none. A repository whose top is
    elsewhere is refused, and so is one whose git data lies outside the work folder (a `.git` file or symlink linking
    to another repository's gitdir, or a linked worktree): works are plain clones, and another repository's history is
    not the work's."""
    top = pinned_git(directory, "rev-parse", "--show-toplevel")
    if top.returncode != 0:
        return False
    if os.path.realpath(top.stdout.strip()) != os.path.realpath(directory):
        fail("GIT_UNKNOWN", "the work folder is not the top of its own git repository")
    dirs = pinned_git(directory, "rev-parse", "--absolute-git-dir", "--git-common-dir")
    lines = dirs.stdout.strip().split("\n") if dirs.returncode == 0 else []
    if len(lines) != 2:
        fail("GUEST_FAILED", "git rev-parse failed: " + dirs.stderr.strip()[-200:])
    git_dir = lines[0]
    common = lines[1] if os.path.isabs(lines[1]) else os.path.join(directory, lines[1])
    if not under(git_dir, directory) or not under(common, directory):
        fail("GIT_UNKNOWN", "the work folder's git data lies outside it (a .git link to another repository); works are plain clones")
    return True


def unpushed_commits(git):
    """(count, the first commits, known) for local refs and HEAD against every remote ref.

    An empty repository has nothing to lose and is a known 0. A repository whose refs cannot be walked (a ref to a
    missing object, a corrupt object) is unknown: the caller must refuse a destructive action, not guess."""
    head = git("rev-parse", "--verify", "--quiet", "HEAD")
    if head.returncode != 0:
        # No commit at HEAD: either an empty repository or an unborn branch with commits elsewhere.
        counted = git("rev-list", "--count", "--all", "--not", "--remotes")
        text = counted.stdout.strip()
        if counted.returncode != 0 or not text.isdigit():
            return -1, [], False
        count = int(text)
        if count == 0:
            return 0, [], True
        named = git("log", "--all", "--not", "--remotes", "--format=%h %s", "-n", "20")
        commits = [line.strip()[:200] for line in named.stdout.splitlines() if line.strip()] if named.returncode == 0 else []
        return count, commits, True
    counted = git("rev-list", "--count", "--all", "HEAD", "--not", "--remotes")
    text = counted.stdout.strip()
    if counted.returncode != 0 or not text.isdigit():
        return -1, [], False
    count = int(text)
    if count == 0:
        return 0, [], True
    named = git("log", "--all", "HEAD", "--not", "--remotes", "--format=%h %s", "-n", "20")
    commits = [line.strip()[:200] for line in named.stdout.splitlines() if line.strip()] if named.returncode == 0 else []
    return count, commits, True


def action_git(request):
    place = place_of(request)
    directory = work_directory(request.get("directory"))
    answer = {"known": False, "remote": None, "branch": None, "sha": None, "dirty": False, "untracked": [], "ignored": [], "unpushed": [], "unpushedCount": 0, "unpushedKnown": True}

    def git(*args, text=True):
        return pinned_git(directory, *args, text=text)

    if own_repository(directory):
        status = git("status", "--porcelain=v1", "-z", "--untracked-files=all")
        # Ignored paths, an ignored folder as one entry ("build/"), so a dependency tree is one path, not thousands.
        listed = git("ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory")
        if status.returncode != 0 or listed.returncode != 0:
            fail("GUEST_FAILED", "git status failed: " + (status.stderr + listed.stderr).strip()[-200:])
        untracked, dirty = [], False
        ignored = [name for name in listed.stdout.split("\x00") if name]
        records = status.stdout.split("\x00")
        index = 0
        while index < len(records):
            line = records[index]
            index += 1
            if len(line) < 4:
                continue
            code, name = line[:2], line[3:]
            if code[0] in "RC":
                index += 1  # A rename's source path follows it.
            if code == "??":
                untracked.append(name)
            else:
                dirty = True
        sha = git("rev-parse", "HEAD")
        remote = git("remote", "get-url", "origin")
        branch = git("branch", "--show-current")
        # Commits a local branch, tag, stash or detached HEAD holds that no remote ref contains (#39): with no remote,
        # every commit is local, so dropping the machine would lose them. The check must fail closed: a count that cannot
        # be read is unknown, never 0, because dropping is destructive.
        unpushed_count, unpushed, unpushed_known = unpushed_commits(git)
        answer.update(
            known=True,
            remote=strip_userinfo(remote.stdout.strip()) or None,
            branch=branch.stdout.strip() or None,
            sha=sha.stdout.strip() or None,
            dirty=dirty,
            untracked=[entry(directory, name) for name in untracked[:LIST_LIMIT]],
            ignored=[entry(directory, name) for name in ignored[:LIST_LIMIT]],
            unpushed=unpushed,
            unpushedCount=unpushed_count,
            unpushedKnown=unpushed_known,
        )
        if dirty:
            # Tracked changes, staged and unstaged together: `git diff` alone misses a staged file.
            patch = git("diff", "--binary", "HEAD", text=False)
            os.makedirs(place.harvest, mode=0o700, exist_ok=True)
            path = os.path.join(place.harvest, "patch.diff")
            write_file(path, patch.stdout, 0o600)
            size, sha256 = digest(path)
            answer["patch"] = {"file": guest(path), "bytes": size, "sha256": sha256}
    root = request.get("rootId")
    if root is not None:
        answer["sessions"] = [marks(export_of(place, request, sid), sid, parent) for sid, parent in tree(place, request, session_id(root))]
    emit(answer)


def has_sessions(place, request):
    """Whether the base's OpenCode database holds any session: the server's list when it runs, else the database."""
    if place.server_up(request):
        return bool(all_sessions(place, request))
    database = local(SESSION_DB)
    if not os.path.exists(database):
        return False
    try:
        connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
        try:
            tables = [row[0] for row in connection.execute("select name from sqlite_master where type = 'table' and name like 'session%'")]
            return any(connection.execute(f'select 1 from "{table}" limit 1').fetchone() for table in tables if re.fullmatch(r"[A-Za-z_]+", table))
        finally:
            connection.close()
    except sqlite3.Error as error:
        fail("GUEST_FAILED", f"the session database could not be read: {error}")


def warm_checkout_has_credential(path):
    """True when a checkout's git configuration carries a token or a credential helper."""
    try:
        with open(os.path.join(path, ".git", "config"), encoding="utf8", errors="replace") as handle:
            text = handle.read()
    except OSError:
        return False
    return bool(
        re.search(r"[a-z][a-z0-9+.-]*://[^/\s@]+@", text, re.IGNORECASE)
        or re.search(r"(?im)^\s*(?:helper|extraheader)\s*=", text)
    )


def has_git_credential():
    """True when the machine or one of its warm checkouts holds a git credential that must never reach an image."""
    if os.path.exists(local(HOME + "/.git-credentials")) or os.path.exists(local(HOME + "/.config/gh/hosts.yml")):
        return True
    try:
        names = os.listdir(WARM)
    except OSError:
        return False
    return any(warm_checkout_has_credential(os.path.join(WARM, name)) for name in names)


def action_scrub(request):
    """The golden build's last step: nothing of a person, a key or a session stays in the image."""
    if os.path.exists(local(HOME + "/.local/share/opencode/auth.json")) or has_git_credential():
        emit({"removed": [], "refused": "has-credential"})
        return
    if slot_names():
        emit({"removed": [], "refused": "has-slot"})
        return
    if has_sessions(Place(None), request):
        emit({"removed": [], "refused": "has-session"})
        return
    Place(None).stop_server()
    removed = []
    env_file = "/etc/profile.d/boxd-env.sh"
    if os.path.exists(local(env_file)):
        if ROOT:
            os.unlink(local(env_file))
        else:
            # boxd writes it as root at every boot; the helper runs as boxd, which has passwordless sudo.
            subprocess.run(["sudo", "-n", "rm", "-f", env_file], check=True, capture_output=True)
        removed.append(env_file)
    # WARM stays: a warm image carries its repositories' checkouts for the works that fork from it.
    for path in (PASSWORD_PATH, ENV_NAMES, SECRETS, EXPORTS, HARVEST, STAGING, IMPORTS, CLONES, SERVER_LOG, SETUP_LOG, SLOTS, local(WORK_ROOT)):
        if remove(path):
            removed.append(guest(path))
    emit({"removed": removed})


# A work the build before the 0.0.0 rebuild started keeps its helper, its server's password and pid under
# ~/.opencode-boxd, and its OpenCode server on PORT, with its sessions in the one OpenCode store. Taking it over moves
# that password and pid here, so this helper speaks to the same server and the same session continues; the fence then
# puts a stub at the old helper's path, so the old build's laptop can neither prompt, harvest nor drop the work again.
LEGACY_HOME = local(HOME + "/.opencode-boxd")
LEGACY_HELPER = LEGACY_HOME + "/guest.py"
LEGACY_KEPT = LEGACY_HOME + "/guest.py.moved"
LEGACY_STUB = '''#!/usr/bin/env python3
"""The boxd plugin took this work over; the old build's helper is kept beside this file as guest.py.moved."""
import json
import sys

sys.stdout.write(json.dumps({"ok": False, "protocol": 1, "error": "WORK_MOVED", "detail": "this work moved to the boxd plugin's ledger; drive it from there"}) + "\\n")
raise SystemExit(1)
'''


def legacy_fenced():
    return os.path.isfile(LEGACY_KEPT)


def action_legacy(request):
    """Takes over the machine's one home from the old build: `adopt` copies its server's password and pid here when
    this helper has none, and `fence` puts the stub in front of the old helper, which it keeps as guest.py.moved (moving
    that back is the rollback). It never starts, stops or prompts a server, and never touches a session."""
    step = request.get("step")
    if step not in ("adopt", "fence"):
        fail("NAME_INVALID", "step must be adopt or fence")
    if not os.path.isdir(LEGACY_HOME):
        emit({"legacy": False, "takeover": "none", "fenced": False})
        return
    place = Place(None)
    takeover = "none"
    if step == "adopt":
        place.ensure_home()
        for source, target in ((LEGACY_HOME + "/password", place.password), (LEGACY_HOME + "/server.pid", place.server_pid)):
            if os.path.isfile(target) or not os.path.isfile(source):
                continue
            with open(source, "rb") as handle:
                write_file(target, handle.read(), 0o600)
            if target == place.password:
                takeover = "adopted"
        if takeover == "none" and os.path.isfile(place.password):
            takeover = "kept"
    else:
        if not legacy_fenced():
            if os.path.isfile(LEGACY_HELPER):
                os.replace(LEGACY_HELPER, LEGACY_KEPT)
            else:
                write_file(LEGACY_KEPT, b"", 0o600)
        write_file(LEGACY_HELPER, LEGACY_STUB.encode(), 0o700)
    emit({"legacy": True, "takeover": takeover, "fenced": legacy_fenced()})


def action_release(request):
    """Stops one slot's server and removes its slot folder and work folder, touching nothing else."""
    place = Place(slot_id(request.get("slot")))
    removed = []
    place.stop_server()
    if remove(place.home):
        removed.append(guest(place.home))
    if place.work and remove(place.work):
        removed.append(guest(place.work))
    emit({"slot": place.slot, "removed": removed})


def action_stop(request):
    """Stops one slot's server and keeps its slot folder and work folder: the work is asleep, not dropped."""
    if request.get("slot") is None:
        fail("NAME_INVALID", "stop needs a slot")
    place = Place(slot_id(request.get("slot")))
    place.stop_server()
    emit({"slot": place.slot})


# ── Dispatch ──────────────────────────────────────────────────────────────────────────────────────────────────────

READS = {"serve": action_serve, "phase": action_phase, "read": action_read, "health": action_health, "describe": action_describe, "slots": action_slots}
CHANGES = {
    "setup": action_setup,
    "prompt": action_prompt,
    "interrupt": action_interrupt,
    "upgrade": action_upgrade,
    "export": action_export,
    "import": action_import,
    "git": action_git,
    "warm": action_warm,
    "scrub": action_scrub,
    "release": action_release,
    "stop": action_stop,
    "legacy": action_legacy,
}


def own_digest():
    return digest(os.path.abspath(__file__))[1]


def install(expected):
    """An uploaded copy checks that it is the copy the laptop sent (its sha256), moves itself to the stable path, then
    acts on its request from there. A copy that does not match is deleted and changes nothing."""
    source = os.path.abspath(__file__)
    if expected != own_digest():
        try:
            os.unlink(source)
        except OSError:
            pass
        fail("HELPER_OUTDATED", "the uploaded helper is not the copy the plugin sent")
    ensure_home()
    if source != HELPER_PATH:
        with open(source, "rb") as handle:
            write_file(HELPER_PATH, handle.read(), 0o700)
        os.unlink(source)


def main():
    if len(sys.argv) in (3, 4) and sys.argv[1] == "--clone":
        run_clone(Place(slot_id(sys.argv[3]) if len(sys.argv) == 4 else None), work_directory(sys.argv[2]))
        return
    installing = sys.argv[1:] == ["--install"]
    try:
        request = json.load(sys.stdin)
        if not isinstance(request, dict):
            fail("NAME_INVALID", "the request must be a JSON object")
        action = request.get("action")
        if action in CHANGES:
            expected = request.get("helper")
            if installing:
                install(expected)
            elif expected != own_digest():
                # An older or newer copy changes nothing: the laptop uploads the one it expects, then calls again.
                fail("HELPER_OUTDATED", "this helper is not the copy the plugin expects")
            CHANGES[action](request)
        elif action in READS:
            READS[action](request)
        else:
            fail("NAME_INVALID", "unknown action")
    except GuestError as error:
        sys.stdout.write(json.dumps({"ok": False, "protocol": PROTOCOL, "error": error.error, "detail": str(error.detail)[:400]}) + "\n")
        raise SystemExit(1) from None
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        sys.stdout.write(json.dumps({"ok": False, "protocol": PROTOCOL, "error": "GUEST_FAILED", "detail": f"{type(error).__name__}: {error}"[:400]}) + "\n")
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
