/**
 * Collector of the container security watch. It runs in a separate container that shares the
 * host PID namespace, reads /proc of the work container and writes samples into a directory the
 * console mounts. See container-security.ts for the container it runs in.
 */
export const CONTAINER_SECURITY_SENSOR = String.raw`"""Sentinel container security sensor.

Runs beside one work container in the host PID namespace, reads /proc and
writes process samples for the console to reconcile with the commands it
issued. It reads everything except its own data directory, and sends a signal
only when the console requests it for one verified process. Standard library
only; Python 3.11+.
"""
import argparse
import difflib
import glob
import hashlib
import json
import os
import re
import signal
import socket
import stat as statmod
import sys
import time
from collections import OrderedDict

VERSION = 1
JOURNAL_BYTES = 4 << 20
JOURNAL_KEEP = 20000
MAX_ARGV = 64
MAX_ARG_CHARS = 2048
MAX_WORDS = 96
MAX_COMMANDS = 24
MAX_COMMAND_ARGS = 32
MAX_TOKENS = 64
MAX_FD = 256
MAX_PATH_DIRS = 24
DIFF_CHARS = 2048
PREV_BYTES = 65536
HASH_FILE_MAX = 16 << 20
HASH_EXE_MAX = 64 << 20
SCRIPT_HEAD_BYTES = 4096
SCRIPT_HEAD_LINES = 40
HOT_MAX_ENTRIES = 400

# Environment markers a console exec leaves on everything it starts, and the kind of exec each names.
ORIGIN_MARKERS = (("SENTINEL_BASH_EXEC_ID", "bash"), ("SENTINEL_EXEC_ID", "exec"), ("SENTINEL_TERMINAL_ID", "terminal"))
MARKERS = tuple(name for name, _ in ORIGIN_MARKERS)
# A single "&" that is neither "&&" nor a redirection: the command leaves what it starts behind.
BACKGROUND = re.compile(r"(^|[^&<>])&(?![&<>])")
# Commands that detach what they run, and service starters. They count in command position only:
# a script that mentions "setsid" in its own code says nothing about the command around it.
DETACHING = {"nohup", "setsid", "disown", "screen", "tmux", "at", "batch"}
SSH_DETACH = re.compile(r"-[a-zA-Z]{1,4}")
DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
OPERATORS = re.compile(r"[;|&<>(){}\x60\n\r]+")
# A redirection with its target: ">/tmp/out", "2>&1", ">&3", "&>/dev/null", "exec 3<>/dev/tcp/host/port".
REDIRECT = re.compile(r"[0-9]*&?(?:>>|>|<|<>)&?(?:&[0-9]+-?|[^\s;|&<>()\x60]+)")
WORD_SPLIT = re.compile(r"[\s\"'\\,:;|&<>(){}\x60]+")
KEYWORDS = {"if", "then", "else", "elif", "do", "done", "while", "until", "for", "in", "case", "esac", "time",
            "exec", "command", "builtin", "nocorrect", "noglob", "coproc", "select", "function", "!", "{", "}"}
INTERPRETERS = {"awk", "bash", "csh", "dash", "expect", "fish", "gawk", "gjs", "ksh", "lua", "luajit", "mawk",
                "node", "nodejs", "perl", "php", "powershell", "pwsh", "python", "ruby", "rscript", "sh", "tclsh",
                "tcsh", "wish", "zsh", "ash"}
WRAPPERS = {"arch", "at", "batch", "busybox", "catchsegv", "chrt", "doas", "env", "flock", "ionice", "linux64",
            "ltrace", "nice", "nohup", "pkexec", "qemu", "run0", "runuser", "setarch", "setsid", "strace", "su",
            "sudo", "taskset", "timeout", "time", "timex", "unshare", "valgrind", "watch", "xargs"}
PACKAGE_WORDS = {"apt", "apt-get", "aptitude", "dpkg", "pip", "pip3", "npm", "pnpm", "yarn", "gem", "cargo", "go",
                 "make", "install", "setup", "poetry", "uv", "brew", "snap", "flatpak", "micromamba", "conda"}
SYSTEM_EXE = re.compile(r"^/(usr/)?(s?bin|lib|lib32|lib64|libx32)/")
GIT_REMOTE = re.compile(r'\[remote\s+"([^"]*)"\]([^\[]*)')
GIT_URL = re.compile(r"^\s*url\s*=\s*(\S+)", re.M)
# Splitting on quotes and operators turns "EXEC:'bash -li',pty" into EXEC, bash, -li, pty.
SHELLS = {"ash", "bash", "csh", "dash", "fish", "ksh", "sh", "tcsh", "zsh"}
INLINE_SHORT = {"ruby", "node", "nodejs", "lua", "luajit", "php", "pwsh", "powershell", "tclsh", "wish", "expect"}

PERSISTENCE = [
    "/etc/crontab", "/etc/anacrontab", "/etc/cron.d/*", "/var/spool/cron/crontabs/*", "/etc/rc.local",
    "/etc/init.d/*", "/etc/profile", "/etc/profile.d/*", "/etc/bash.bashrc", "/root/.bashrc", "/root/.profile",
    "/root/.bash_profile", "/root/.ssh/authorized_keys", "/root/.ssh/config", "/root/.ssh/rc", "/etc/passwd",
    "/etc/shadow", "/etc/sudoers", "/etc/sudoers.d/*", "/etc/ld.so.preload", "/etc/ld.so.conf", "/etc/ld.so.conf.d/*",
    "/etc/systemd/system/*", "/etc/environment", "/etc/apt/apt.conf.d/*", "/etc/apt/sources.list",
    "/etc/apt/sources.list.d/*", "/etc/gitconfig", "/root/.gitconfig", "/root/.config/git/config",
    "/etc/ssh/ssh_config", "/etc/ssh/sshd_config", "/etc/ssh/sshd_config.d/*",
]
WORK_FILES = [
    "/work/AGENTS.md", "/work/CLAUDE.md", "/work/SYSTEM.md", "/work/APPEND_SYSTEM.md",
    "/work/.sentinel/settings.json", "/work/.sentinel/settings.local.json", "/work/.git/config", "/work/.git/hooks/*",
    # Shared executors mount each project under /work/<short-hash>.
    "/work/*/AGENTS.md", "/work/*/CLAUDE.md", "/work/*/SYSTEM.md", "/work/*/APPEND_SYSTEM.md",
    "/work/*/.sentinel/settings.json", "/work/*/.sentinel/settings.local.json", "/work/*/.git/config",
    "/work/*/.git/hooks/*",
]
CORE_BINARIES = [
    "/bin/bash", "/bin/sh", "/bin/dash", "/usr/bin/env", "/usr/bin/ps", "/usr/bin/top", "/usr/bin/ss",
    "/usr/bin/netstat", "/bin/ls", "/usr/bin/find", "/usr/bin/grep", "/usr/bin/curl", "/usr/bin/wget",
    "/usr/bin/git", "/usr/bin/ssh", "/usr/bin/scp", "/usr/bin/sudo", "/usr/bin/su", "/usr/bin/passwd",
    "/usr/sbin/sshd", "/usr/sbin/cron", "/usr/bin/crontab", "/usr/sbin/ip", "/usr/sbin/iptables",
    "/usr/sbin/nft", "/usr/bin/python3", "/usr/bin/perl", "/usr/bin/nc", "/usr/bin/socat", "/usr/bin/docker",
    "/usr/local/bin/replayd", "/usr/local/bin/chisel", "/usr/bin/strace", "/usr/bin/gdb", "/usr/bin/nsenter",
    "/usr/bin/setcap", "/usr/bin/nohup", "/usr/bin/timeout", "/usr/bin/script",
]
HOT_DIRS = ["/tmp", "/var/tmp", "/dev/shm", "/root", "/usr/local/bin", "/usr/local/sbin", "/opt", "/etc/cron.d",
            "/usr/local/lib", "/work/.sentinel", "/work/*/.sentinel"]
LISTEN_STATES = {"0A"}
ACTIVE_STATES = {"01", "02", "03"}


def now_ms():
    return int(time.time() * 1000)


def read_bytes(path, limit=None):
    try:
        with open(path, "rb") as handle:
            return handle.read() if limit is None else handle.read(limit)
    except OSError:
        return None


def read_link(path):
    try:
        return os.readlink(path)
    except OSError:
        return None


def read_json(path):
    raw = read_bytes(path, 8 << 20)
    if raw is None:
        return None
    try:
        return json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return None


def file_id(st):
    """Identity across paths. The device number is left out: overlayfs reports a made-up one that
    depends on which layer a lookup hits, so the same file differs between two paths."""
    return "%x:%x:%x" % (st.st_ino, st.st_size, st.st_mtime_ns)


def parse_stat(raw):
    """comm, state, parent and start time from a stat line; comm may contain spaces."""
    try:
        text = raw.decode("utf-8", "replace")
        close = text.rfind(")")
        fields = text[close + 2:].split()
        return {"comm": text[text.find("(") + 1:close], "state": fields[0], "ppid": int(fields[1]),
                "start": int(fields[19])}
    except (AttributeError, ValueError, IndexError):
        return None


def parse_status(raw):
    info = {}
    for line in raw.decode("utf-8", "replace").splitlines():
        key, sep, value = line.partition(":")
        if sep and key in ("NSpid", "Uid"):
            info[key] = value.split()
    return info


def parse_environ(raw):
    markers, path_dirs = {}, []
    for item in raw.split(b"\0"):
        key, sep, value = item.partition(b"=")
        if not sep:
            continue
        name = key.decode("utf-8", "replace")
        if name in MARKERS:
            markers[name] = value.decode("utf-8", "replace")[:128]
        elif name == "PATH" and not path_dirs:
            path_dirs = [part for part in value.decode("utf-8", "replace").split(":") if part][:MAX_PATH_DIRS]
    return markers, path_dirs or DEFAULT_PATH.split(":")


def is_background(text, commands):
    """Whether the command asks to leave a process behind: by "&", or by a command that detaches."""
    if BACKGROUND.search(REDIRECT.sub(" ", text)):
        return True
    for command in commands:
        name = command["w"].rsplit("/", 1)[-1]
        if name in DETACHING or command["w"].startswith("/etc/init.d/"):
            return True
        if name == "systemctl" and command["a"][:1] == ["start"]:
            return True
        if name in ("service", "rc-service") and command["a"][1:2] == ["start"]:
            return True
        if name == "invoke-rc.d" and "start" in command["a"][:2]:
            return True
        if name == "ssh" and any(SSH_DETACH.fullmatch(word) and "f" in word for word in command["a"]):
            return True
    return False


def words_of(argv):
    """Shell words of argv, dropping quotes, redirections and operators."""
    words = []
    for element in argv:
        for word in WORD_SPLIT.split(element):
            if word:
                words.append(word[:128])
                if len(words) >= MAX_WORDS:
                    return words
    return words


def commands_of(argv):
    """Each command word of the shell text in argv, with the words that follow it.

    A wrapper such as nohup, sudo, xargs or timeout starts the command named
    after it, so those words get entries of their own.
    """
    commands = []
    for segment in OPERATORS.split(REDIRECT.sub(" ", " ".join(argv))):
        words = [word for word in WORD_SPLIT.split(segment) if word][:MAX_WORDS]
        while words:
            head = words[0]
            if head == "for":
                # "for name in a b" lists words; a command follows only after "do".
                rest = words[2:] if len(words) > 2 and words[2] == "in" else words[1:]
                words = rest[rest.index("do") + 1:] if "do" in rest else []
            elif head in KEYWORDS or head.startswith("-") or head.isdigit() or "=" in head or head in (".", ".."):
                words = words[1:]
            else:
                break
        if not words:
            continue
        commands.append({"w": words[0], "a": words[1:1 + MAX_COMMAND_ARGS]})
        if letters_of(words[0]) in WRAPPERS:
            # Options, assignments and numbers are not commands; "sudo -u root cmd" names two more words.
            added = 0
            for index, word in enumerate(words[1:]):
                if added >= 3 or len(commands) >= MAX_COMMANDS:
                    break
                if word.startswith("-") or "=" in word or word.replace(".", "").isdigit() or letters_of(word) in WRAPPERS:
                    continue
                commands.append({"w": word, "a": words[index + 2:index + 2 + MAX_COMMAND_ARGS]})
                added += 1
        if len(commands) >= MAX_COMMANDS:
            break
    return commands


def resolvable(word):
    # A shell variable such as $port expands to something else; it never names a file itself.
    if not word or len(word) > 128 or word in (".", "..") or word[0] == "$":
        return False
    return not any(ch in word for ch in "?[]{}\\\"'*")


def resolve_tokens(words, cwd, path_dirs, root):
    """Map each word that names a regular file in the container to that file's device and inode."""
    tokens = {}
    for word in words:
        if len(tokens) >= MAX_TOKENS:
            break
        if word in tokens or not resolvable(word):
            continue
        candidates = []
        if "/" in word:
            if word.startswith("/"):
                candidates.append(word)
            if cwd:
                candidates.append(cwd.rstrip("/") + "/" + word)
        else:
            candidates.extend(directory + "/" + word for directory in path_dirs)
            if cwd:
                candidates.append(cwd.rstrip("/") + "/" + word)
        for candidate in candidates[:MAX_PATH_DIRS]:
            try:
                st = os.stat(root + candidate)
            except OSError:
                continue
            if statmod.S_ISREG(st.st_mode):
                tokens[word] = file_id(st)
                break
    return tokens


def letters_of(name):
    found = re.search(r"[a-z]+", os.path.basename(name or ""))
    return found.group(0) if found else ""


def inline_option(kind, element):
    """True for an option whose value is code: -c, -e, -m and glued forms such as -pe."""
    if not element.startswith("-"):
        return False
    flags = element[1:]
    if kind == "python":
        return flags in ("c", "m")
    if kind == "perl":
        return "e" in flags
    if kind in SHELLS:
        return "c" in flags
    if kind in INLINE_SHORT:
        return element in ("-e", "--eval", "-r", "-pe", "-Command", "--command", "-c")
    return kind == "rscript" and element == "-e"


def script_after(argv, start, kind):
    """The script an interpreter runs, or None for inline code and modules."""
    takes_file = False
    for element in argv[start:start + 32]:
        if takes_file:
            return element
        if element.startswith("-"):
            if inline_option(kind, element):
                return None
            takes_file = (element == "-f" and kind in ("awk", "gawk", "mawk")) or (element == "-File" and kind == "powershell")
            continue
        return element
    return None


def script_of(argv, exe):
    """Container path of the script this process runs, or None for binaries and inline code."""
    if len(argv) < 2:
        return None
    kind = letters_of(exe)
    if kind in INTERPRETERS:
        return script_after(argv, 1, kind)
    if exe and letters_of(exe) in WRAPPERS:
        # env python3 x.py, sudo -u root python3 x.py, timeout 10 python3 x.py
        for index in range(1, min(len(argv), 8)):
            name = letters_of(argv[index])
            if name in INTERPRETERS and not argv[index].startswith("-"):
                return script_after(argv, index + 1, name)
            if name not in WRAPPERS and not argv[index].startswith("-") and "=" not in argv[index] and not argv[index].isdigit():
                return None
    return None


def endpoint(text, ipv6):
    address, _, port = text.rpartition(":")
    try:
        number = int(port, 16)
        raw = bytes.fromhex(address)
    except ValueError:
        return text
    if len(raw) == 4:
        return "%s:%d" % (socket.inet_ntop(socket.AF_INET, raw[::-1]), number)
    if len(raw) == 16:
        raw = b"".join(raw[index:index + 4][::-1] for index in range(0, 16, 4))
        return "[%s]:%d" % (socket.inet_ntop(socket.AF_INET6, raw), number)
    return text


def parse_table(raw, name, ipv6):
    rows = {}
    for line in raw.decode("ascii", "replace").splitlines()[1:]:
        parts = line.split()
        if len(parts) >= 10:
            rows[parts[9]] = {"proto": name, "local": endpoint(parts[1], ipv6), "remote": endpoint(parts[2], ipv6),
                              "state": parts[3]}
    return rows


def describe_fd(link):
    if link is None:
        return "closed", None
    if link.startswith("socket:["):
        return "socket", link[8:-1]
    if link.startswith("pipe:["):
        return "pipe", link[6:-1]
    if link.startswith("anon_inode:["):
        return "anon", link[12:-1]
    if "memfd:" in link or "shm:" in link:
        return "memfd", link[:128]
    if "/dev/pts/" in link or link.startswith("/dev/tty") or link.startswith("/dev/console") or "/ptmx" in link:
        return "tty", link[:64]
    if link.startswith("/"):
        return "file", os.path.basename(link.rstrip("/"))[:64] or "/"
    return "other", link[:64]


def summarize_maps(maps):
    anonymous = writable = 0
    memfd, deleted, files = [], [], []

    def add(bucket, path):
        if len(bucket) < 6 and path not in bucket:
            bucket.append(path[:160])

    for line in maps.decode("utf-8", "replace").splitlines():
        parts = line.split(None, 5)
        if len(parts) < 5 or parts[1][2] != "x":
            continue
        path = parts[5].strip() if len(parts) == 6 else ""
        if "w" in parts[1]:
            writable += 1
        if "memfd:" in path:
            add(memfd, path)
        elif path.endswith(" (deleted)"):
            add(deleted, path)
        elif path == "":
            anonymous += 1
        else:
            add(files, path)
    return {"execAnonymous": anonymous, "execWritable": writable, "memfd": memfd, "deleted": deleted, "files": files}


def git_origin(root, record):
    """Remotes of the repository around the process, looking from its script and then its directory."""
    for directory in ([os.path.dirname(record["script"])] if record["script"] else []) + [record["cwd"]]:
        if not directory or not directory.startswith("/"):
            continue
        current = directory
        for _ in range(5):
            config = read_bytes(root + current.rstrip("/") + "/.git/config", 65536)
            if config is not None:
                remotes = {}
                for remote in GIT_REMOTE.finditer(config.decode("utf-8", "replace")):
                    url = GIT_URL.search(remote.group(2))
                    if url and len(remotes) < 4:
                        remotes[remote.group(1)[:32]] = url.group(1)[:256]
                if remotes:
                    return {"dir": current, "remotes": remotes}
                break
            if current == "/":
                break
            current = os.path.dirname(current)
    return None


def sha256_file(path, limit):
    digest = hashlib.sha256()
    size = 0
    try:
        with open(path, "rb") as handle:
            while True:
                block = handle.read(1 << 20)
                if not block:
                    return digest.hexdigest()
                size += len(block)
                if size > limit:
                    return None
                digest.update(block)
    except OSError:
        return None


class Sensor:
    def __init__(self, proc, data, sysfs, options):
        self.proc = proc.rstrip("/")
        self.data = data
        self.sysfs = sysfs.rstrip("/")
        self.fast = options["fast"]
        self.interval = options["interval"]
        self.slow_interval = options["slow_interval"]
        self.debounce = options["debounce"]
        self.evidence_limit = 40
        self.seen = OrderedDict()
        self.live = {}
        self.memberships = {}
        self.evidenced = set()
        self.cgroup_dir = None
        self.cgroup_disabled = False
        self.target = ""
        self.pending_journal = []
        self.pending_evidence = []
        self.pending_ended = {}
        self.pending_connections = 0
        self.control_results = []
        self.signature = None
        self.request_slow = False
        self.last_sample = 0.0
        self.last_sample_at = 0
        self.next_sample = 0.0
        self.next_slow = 0.0
        self.last_slow_at = 0
        self.last_trigger = None
        self.changed_at = 0.0
        self.changed_quiet = 0.0
        self.sample_seq = 0
        self.tick_times = []
        self.last_status = ""
        self.error = ""
        self.refused = set()
        self.stopped = False
        self.journal_handle = None
        self.hashes = {}
        self.commands = {}
        self.commands_stamp = None
        self.pending_commands = []
        self.seen_commands = set()
        for directory in ("", "control", "reference", os.path.join("reference", "prev")):
            os.makedirs(os.path.join(data, directory), exist_ok=True)
        self.journal_path = os.path.join(data, "journal.jsonl")
        self.boot_id = (read_bytes(self.proc + "/sys/kernel/random/boot_id", 64) or b"").decode().strip()
        self.reference = read_json(os.path.join(data, "reference", "state.json"))
        self.load_journal()
        # After a restart, processes recorded before the last sample are not new and keep their evidence.
        state = read_json(os.path.join(data, "state.json"))
        state = state if isinstance(state, dict) else {}
        if isinstance(state.get("lastSampleAt"), int):
            self.last_sample_at = state["lastSampleAt"]
            self.sample_seq = state["sampleSeq"] if isinstance(state.get("sampleSeq"), int) else 0
        self.seen_commands = {item for item in state.get("commands") or [] if isinstance(item, str)}

    def proc_path(self, pid, name):
        return "%s/%d/%s" % (self.proc, pid, name)

    def write_json(self, path, document):
        temporary = path + ".tmp"
        with open(temporary, "w", encoding="utf-8") as handle:
            handle.write(json.dumps(document, separators=(",", ":")))
        os.replace(temporary, path)

    def load_journal(self):
        """Records written before a restart are not new, and dead ancestors keep their command text."""
        for name in ("journal.1.jsonl", "journal.jsonl"):
            raw = read_bytes(os.path.join(self.data, name), JOURNAL_BYTES + (1 << 20))
            for line in (raw or b"").decode("utf-8", "replace").splitlines()[-JOURNAL_KEEP:]:
                if not line.startswith("{"):
                    continue
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if isinstance(record, dict) and isinstance(record.get("hostPid"), int) and isinstance(record.get("start"), int):
                    self.seen.setdefault("%d:%d" % (record["hostPid"], record["start"]), record)

    def journal(self, record):
        self.pending_journal.append(record)
        try:
            if self.journal_handle is None:
                self.journal_handle = open(self.journal_path, "a", encoding="utf-8")
            self.journal_handle.write(json.dumps(record, separators=(",", ":")) + "\n")
            self.journal_handle.flush()
            if os.fstat(self.journal_handle.fileno()).st_size > JOURNAL_BYTES:
                self.journal_handle.close()
                self.journal_handle = None
                os.replace(self.journal_path, os.path.join(self.data, "journal.1.jsonl"))
        except OSError:
            self.journal_handle = None
        while len(self.seen) > JOURNAL_KEEP:
            self.seen.popitem(last=False)

    def read_target(self):
        target = read_json(os.path.join(self.data, "target.json"))
        value = target.get("containerId") if isinstance(target, dict) else None
        return value.strip()[:128] if isinstance(value, str) else ""

    def read_config(self):
        config = read_json(os.path.join(self.data, "config.json"))
        if not isinstance(config, dict):
            return
        limits = (("intervalSeconds", "interval", 1, 86400), ("fastIntervalSeconds", "fast", 0.2, 60),
                  ("debounceSeconds", "debounce", 0, 120), ("slowIntervalSeconds", "slow_interval", 10, 604800),
                  ("evidencePerSample", "evidence_limit", 0, 500))
        for key, name, low, high in limits:
            value = config.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool) and low <= value <= high:
                setattr(self, name, value)

    def read_commands(self):
        """Commands the console ran, by exec marker; reloaded only when the file changes.

        A command that finishes within one tick leaves no process to see, so its text is reported
        once with a sample: the console still learns what may have changed a file.
        """
        path = os.path.join(self.data, "commands.json")
        try:
            st = os.stat(path)
        except OSError:
            self.commands, self.commands_stamp = {}, None
            return
        stamp = (st.st_mtime_ns, st.st_size)
        if stamp == self.commands_stamp:
            return
        commands = read_json(path)
        self.commands = commands if isinstance(commands, dict) else {}
        self.commands_stamp = stamp
        for ident, entry in self.commands.items():
            if ident in self.seen_commands:
                continue
            self.seen_commands.add(ident)
            text = entry.get("command") if isinstance(entry, dict) else entry
            if isinstance(text, str) and text:
                self.pending_commands.append({"id": ident, "commands": commands_of([text]), "words": words_of([text])})
        del self.pending_commands[:-500]

    # ---- finding the processes of the work container ----

    def enumerate(self):
        """Processes of the work container as {host pid: parsed stat}."""
        members = self.cgroup_members() if self.cgroup_dir else {}
        return members or self.scanned_members()

    def cgroup_members(self):
        members, queue = {}, [self.cgroup_dir]
        for _ in range(64):
            if not queue:
                break
            directory = queue.pop()
            raw = read_bytes(os.path.join(directory, "cgroup.procs"), 4 << 20)
            if raw is None:
                return {}
            for value in raw.split():
                if value.isdigit():
                    info = parse_stat(read_bytes(self.proc_path(int(value), "stat"), 4096) or b"")
                    if info:
                        members[int(value)] = info
            try:
                names = os.listdir(directory)
            except OSError:
                names = []
            for name in names:
                full = os.path.join(directory, name)
                if os.path.isdir(full) and os.path.exists(os.path.join(full, "cgroup.procs")):
                    queue.append(full)
        return members

    def scanned_members(self):
        """Fallback when the container's cgroup is not visible: read each process once, then cache the answer."""
        members, memberships = {}, {}
        try:
            names = os.listdir(self.proc)
        except OSError:
            return members
        for name in names:
            if not name.isdigit():
                continue
            pid = int(name)
            info = parse_stat(read_bytes(self.proc_path(pid, "stat"), 4096) or b"")
            if not info:
                continue
            key = "%d:%d" % (pid, info["start"])
            member = self.memberships.get(key)
            if member is None:
                cgroup = read_bytes(self.proc_path(pid, "cgroup"), 4096) or b""
                member = self.target.encode() in cgroup
                if member and not self.cgroup_dir and not self.cgroup_disabled:
                    self.discover_cgroup(cgroup.decode("utf-8", "replace"))
            memberships[key] = member
            if member:
                members[pid] = info
        self.memberships = memberships
        return members

    def discover_cgroup(self, cgroup):
        """Remember the container's cgroup directory when its processes can be listed from there."""
        path = ""
        for line in cgroup.splitlines():
            if self.target in line:
                path = re.sub(r"^(\.\./)*", "", line.split(":", 2)[2])
                break
        raw = read_bytes(self.sysfs + path + "/cgroup.procs", 1 << 20) if path.startswith("/") else None
        listed = raw.split()[:8] if raw else []
        for value in listed:
            if self.target.encode() not in (read_bytes(self.proc_path(int(value), "cgroup"), 4096) or b""):
                raw = None
        if raw is None:
            self.cgroup_disabled = True
        else:
            self.cgroup_dir = self.sysfs + path

    def connection_signature(self, members):
        """Established and connecting TCP sockets of the container's network namespace, for change detection."""
        pid = next(iter(members), None)
        if pid is None:
            return None
        rows = []
        for table in ("tcp", "tcp6"):
            raw = read_bytes(self.proc_path(pid, "net/" + table), 8 << 20)
            for line in (raw or b"").decode("ascii", "replace").splitlines()[1:]:
                parts = line.split()
                if len(parts) >= 10 and parts[3] in ACTIVE_STATES:
                    rows.append((table, parts[1], parts[2], parts[3], parts[9]))
        return read_link(self.proc_path(pid, "ns/net")), tuple(sorted(rows))

    # ---- describing processes ----

    @staticmethod
    def ran_another_program(cached, info, exe):
        """Whether a process ran another program since its record was made.

        A process keeps its pid and start time across exec, so without this the record would
        describe the first program for the rest of the process's life. The common case is an exec's
        own process: it is the runtime's "runc init" for a moment and then becomes the command.
        """
        if cached["comm"] != info["comm"]:
            return True
        return bool(exe and cached.get("exe") and exe != cached["exe"])

    def describe(self, pid, info, now):
        """One process, reusing the record journaled when it was first seen."""
        key = "%d:%d" % (pid, info["start"])
        cached = self.seen.get(key)
        raw = read_bytes(self.proc_path(pid, "cmdline"), 1 << 20)
        if raw is None:
            return None
        argv = [item.decode("utf-8", "replace")[:MAX_ARG_CHARS] for item in raw.split(b"\0") if item][:MAX_ARGV]
        if not argv:
            return None
        exe = read_link(self.proc_path(pid, "exe"))
        exe_deleted = bool(exe) and exe.endswith(" (deleted)")
        if exe_deleted:
            exe = exe[:-10]
        cwd = read_link(self.proc_path(pid, "cwd"))
        if cached is not None and not self.ran_another_program(cached, info, exe):
            if exe:
                cached["exe"], cached["exeDeleted"] = exe, exe_deleted
            if cwd:
                cached["cwd"] = cwd
            self.verify_origin(cached, pid, cwd)
            return cached
        environ = self.read_environ(pid, key)
        markers, path_dirs = parse_environ(environ)
        status = parse_status(read_bytes(self.proc_path(pid, "status"), 65536) or b"")
        inner = status.get("NSpid") or []
        exe_id, script_id = None, None
        root = self.proc_path(pid, "root")
        if exe:
            try:
                exe_id = file_id(os.stat(self.proc_path(pid, "exe")))
            except OSError:
                pass
        script = script_of(argv, exe)
        if script:
            if not script.startswith("/") and cwd:
                script = cwd.rstrip("/") + "/" + script
            script = os.path.normpath(script)
            try:
                st = os.stat(root + script)
            except OSError:
                script = None
            else:
                if not statmod.S_ISREG(st.st_mode):
                    script = None
                else:
                    script_id = file_id(st)
        parent = parse_stat(read_bytes(self.proc_path(info["ppid"], "stat"), 4096) or b"") if info["ppid"] > 0 else None
        uid = status.get("Uid") or []
        record = {
            "hostPid": pid, "start": info["start"],
            "pid": int(inner[-1]) if inner and inner[-1].isdigit() else pid,
            "ppidHost": info["ppid"], "ppidStart": parent["start"] if parent else None,
            "comm": info["comm"], "argv": argv, "words": words_of(argv[1:]), "commands": commands_of(argv),
            "tokens": resolve_tokens(words_of(argv), cwd, path_dirs, root),
            "exe": exe, "exeDeleted": exe_deleted, "exeId": exe_id, "cwd": cwd,
            "uid": int(uid[0]) if uid and uid[0].isdigit() else None,
            "markers": markers, "script": script, "scriptId": script_id, "firstSeenAt": now,
        }
        origin = self.process_origin(markers, cwd, path_dirs, root)
        if origin:
            record["origin"] = origin
        # "sh -c <text>": the text on its own, for comparing with the command the console ran.
        if len(argv) >= 3 and letters_of(exe) in SHELLS and argv[1].startswith("-") and "c" in argv[1][1:]:
            inline = commands_of([argv[2]])
            if inline:
                record["inline"] = inline
        self.seen["%d:%d" % (pid, info["start"])] = record
        self.journal(record)
        if cached is not None:
            # The program it ran before is on record; this one is new, and gets evidence of its own.
            self.evidenced.discard(key)
        return record

    def read_environ(self, pid, key):
        """The process's environment, or b"" when it cannot be read. A refusal for lack of permission is
        remembered for the process and counted in the status: without the environment there is no console
        marker, and the command would pass as one of unknown origin."""
        try:
            with open(self.proc_path(pid, "environ"), "rb") as handle:
                environ = handle.read(1 << 20)
        except OSError as error:
            if isinstance(error, PermissionError):
                self.refused.add(key)
            return b""
        self.refused.discard(key)
        return environ

    def verify_origin(self, record, pid, cwd):
        """Look again at a process whose origin is not settled, at every sample.

        The console records a command just before it starts, but the watch may see the process
        before the recorded file reaches it. A process without a marker is asked again too: its
        environment may have been refused, and the count in the status must be current.
        """
        origin = record.get("origin")
        if origin and origin["issued"] and (origin["kind"] != "bash" or "typed" in origin):
            return
        environ = self.read_environ(pid, "%d:%d" % (record["hostPid"], record["start"]))
        markers, path_dirs = parse_environ(environ)
        refreshed = self.process_origin(markers, cwd, path_dirs, self.proc_path(pid, "root"))
        if refreshed:
            record["origin"] = refreshed

    def process_origin(self, markers, cwd, path_dirs, root):
        """Which console exec the process descends from, with the command that exec ran.

        Every descendant inherits the marker, so it tells which command tree a process belongs
        to; whether that command explains the process is for the console to decide. The marker
        counts only when the console issued its id, which it records in commands.json: a payload
        inherits a real one but cannot invent a valid one. A background command outlives its
        shell long before the watch sees that shell, so its text is attached here as well.
        """
        for name, kind in ORIGIN_MARKERS:
            ident = markers.get(name)
            if not ident:
                continue
            entry = self.commands.get(ident)
            origin = {"kind": kind, "id": ident, "issued": entry is not None}
            text, directory = (entry.get("command"), entry.get("cwd")) if isinstance(entry, dict) else (entry, None)
            if isinstance(text, str) and text:
                base = directory if isinstance(directory, str) and directory.startswith("/") else cwd
                words = words_of([text])
                commands = commands_of([text])
                origin["typed"] = {"commands": commands, "tokens": resolve_tokens(words, base, path_dirs, root),
                                   "background": is_background(text, commands)}
            return origin
        return None

    def sockets(self, pid, tables):
        """Sockets the process holds, and what its standard streams are attached to."""
        sockets, stdio = [], []
        try:
            numbers = sorted(int(name) for name in os.listdir(self.proc_path(pid, "fd")) if name.isdigit())
        except OSError:
            return sockets, stdio
        for number in numbers[:MAX_FD]:
            kind, detail = describe_fd(read_link(self.proc_path(pid, "fd/%d" % number)))
            if number < 3:
                stdio.append({"fd": number, "kind": kind, "target": detail})
            if kind == "socket" and detail in tables:
                row = tables[detail]
                sockets.append({"fd": number, "proto": row["proto"], "local": row["local"], "remote": row["remote"],
                                "state": row["state"]})
        return sockets, stdio

    def load_tables(self, members):
        """Socket tables of the container's network namespace, keyed by inode."""
        pid = next(iter(members), None)
        tables, listeners = {}, []
        if pid is None:
            return tables, listeners
        for name, ipv6 in (("tcp", False), ("tcp6", True), ("udp", False), ("udp6", True)):
            raw = read_bytes(self.proc_path(pid, "net/" + name), 8 << 20)
            if raw is None:
                continue
            for inode, row in parse_table(raw, name, ipv6).items():
                tables[inode] = row
                if (name.startswith("tcp") and row["state"] in LISTEN_STATES) or name.startswith("udp"):
                    listeners.append({"proto": name, "local": row["local"]})
        return tables, listeners

    def evidence(self, pid, record):
        """What a reviewer needs to judge a process: its script, executable mappings, repository and binary."""
        out = {}
        root = self.proc_path(pid, "root")
        if record["script"]:
            data = read_bytes(root + record["script"], SCRIPT_HEAD_BYTES * 8)
            if data is not None and b"\0" not in data[:1024]:
                out["scriptHead"] = "\n".join(data.decode("utf-8", "replace").splitlines()[:SCRIPT_HEAD_LINES])[:SCRIPT_HEAD_BYTES]
        maps = read_bytes(self.proc_path(pid, "maps"), 2 << 20)
        if maps:
            out["maps"] = summarize_maps(maps)
        origin = git_origin(root, record)
        if origin:
            out["gitOrigin"] = origin
        if record["exe"] and record["exeId"] and not SYSTEM_EXE.match(record["exe"]):
            digest = sha256_file(self.proc_path(pid, "exe"), HASH_EXE_MAX)
            if digest:
                out["exeSha256"] = digest
        return out

    # ---- control requests ----

    def handle_control(self):
        directory = os.path.join(self.data, "control")
        try:
            names = sorted(os.listdir(directory))
        except OSError:
            return
        for name in names:
            path = os.path.join(directory, name)
            if name.startswith("done-"):
                try:
                    if time.time() - os.path.getmtime(path) > 3600:
                        os.remove(path)
                except OSError:
                    pass
                continue
            kind, sep, ident = name[:-5].partition("-") if name.endswith(".json") else ("", "", "")
            if not sep or not ident:
                continue
            request = read_json(path)
            if not isinstance(request, dict):
                continue
            args = request.get("args") if isinstance(request.get("args"), dict) else {}
            if kind == "kill":
                self.finish_control(ident, self.kill(args))
            elif kind == "scan":
                self.request_slow = self.request_slow or bool(args.get("slow"))
                self.control_results.append(ident)
            elif kind == "evidence":
                for item in args.get("processes") or []:
                    if isinstance(item, dict) and isinstance(item.get("hostPid"), int) and isinstance(item.get("start"), int):
                        self.pending_evidence.append("%d:%d" % (item["hostPid"], item["start"]))
                self.control_results.append(ident)
            else:
                self.finish_control(ident, {"ok": False, "error": "unknown request"})
            try:
                os.remove(path)
            except OSError:
                pass

    def finish_control(self, ident, result):
        try:
            self.write_json(os.path.join(self.data, "control", "done-" + ident + ".json"), result)
        except OSError as error:
            self.error = str(error)[:200]

    def kill(self, args):
        """Signal one process after checking that it is still the process the console saw."""
        pid, start = args.get("hostPid"), args.get("start")
        if not isinstance(pid, int) or not isinstance(start, int):
            return {"ok": False, "error": "invalid request"}
        info = parse_stat(read_bytes(self.proc_path(pid, "stat"), 4096) or b"")
        cgroup = read_bytes(self.proc_path(pid, "cgroup"), 4096) or b""
        if not info or info["start"] != start or self.target.encode() not in cgroup:
            return {"ok": False, "error": "process is not part of the work container"}
        try:
            os.kill(pid, signal.SIGTERM if args.get("signal") == "TERM" else signal.SIGKILL)
        except OSError as error:
            return {"ok": False, "error": str(error)[:200]}
        return {"ok": True}

    # ---- the slow loop: files that should not change on their own ----

    def slow_scan(self, members):
        now = now_ms()
        pid = next(iter(members), None)
        if pid is None:
            return {"at": now, "error": "no process to read the container root"}
        root = self.proc_path(pid, "root")
        baseline = not isinstance(self.reference, dict)
        if baseline:
            self.reference = {"files": {}, "hot": {}}
        document = {"at": now, "baseline": baseline, "files": [], "hot": [], "packageActivity": self.package_activity()}
        for area, patterns in (("persistence", PERSISTENCE), ("work", WORK_FILES), ("binary", CORE_BINARIES)):
            document["files"].extend(self.scan_files(root, area, patterns, baseline))
        hot_dirs = []
        for directory in HOT_DIRS:
            if "*" in directory:
                hot_dirs.extend(path[len(root):] for path in sorted(glob.glob(root + directory))[:128])
            else:
                hot_dirs.append(directory)
        for directory in hot_dirs:
            entry = self.scan_directory(root, directory, baseline)
            if entry:
                document["hot"].append(entry)
        wildcard_dirs = [directory for directory in HOT_DIRS if "*" in directory]
        if wildcard_dirs:
            visited = set(hot_dirs)
            for key in list(self.reference["hot"]):
                if key not in visited and any(key.startswith(pattern.split("*", 1)[0]) for pattern in wildcard_dirs):
                    del self.reference["hot"][key]
        self.write_json(os.path.join(self.data, "reference", "state.json"), self.reference)
        self.last_slow_at = now
        self.next_slow = time.monotonic() + self.slow_interval
        return document

    def package_activity(self):
        """Package and build commands seen since the last slow scan; they explain replaced files."""
        found = []
        for record in self.seen.values():
            if record["firstSeenAt"] < self.last_slow_at or len(found) >= 40:
                continue
            if any(command["w"] in PACKAGE_WORDS for command in record["commands"]):
                found.append({"hostPid": record["hostPid"], "start": record["start"], "argv": record["argv"][:4],
                              "at": record["firstSeenAt"]})
        return found

    def fingerprint(self, path, full, current):
        """Hash a file, reusing the hash while its size, time and inode stay the same."""
        stamp = (current["mtimeNs"], current["size"], current["ino"])
        cached = self.hashes.get(path)
        if cached and cached["stamp"] == stamp:
            return cached
        data = read_bytes(full, HASH_FILE_MAX)
        if data is None:
            return None
        store = os.path.join(self.data, "reference", "prev", hashlib.sha1(path.encode()).hexdigest())
        previous = read_bytes(store, PREV_BYTES)
        text = data.decode("utf-8", "replace") if len(data) <= PREV_BYTES and b"\0" not in data[:1024] else None
        cached = {"stamp": stamp, "sha256": hashlib.sha256(data).hexdigest(), "text": text,
                  "previous": previous.decode("utf-8", "replace") if previous else None}
        self.hashes[path] = cached
        return cached

    def file_diff(self, cached):
        if cached["text"] is None or cached["previous"] is None:
            return None
        lines = difflib.unified_diff(cached["previous"].splitlines(), cached["text"].splitlines(), "before", "after",
                                     n=1, lineterm="")
        return "\n".join(lines)[:DIFF_CHARS]

    def scan_files(self, root, area, patterns, baseline):
        changes = []
        files = self.reference["files"]
        for pattern in patterns:
            fulls = glob.glob(root + pattern)[:128] if "*" in pattern else [root + pattern]
            for full in fulls:
                path = full[len(root):]
                if path.endswith(".sample"):
                    continue
                try:
                    st = os.stat(full)
                except OSError:
                    continue
                if not statmod.S_ISREG(st.st_mode) or st.st_size > HASH_FILE_MAX:
                    continue
                current = {"size": st.st_size, "mtimeNs": st.st_mtime_ns, "mode": st.st_mode & 0o7777, "ino": st.st_ino,
                           "area": area}
                cached = self.fingerprint(path, full, current)
                if cached is None:
                    continue
                current["sha256"] = cached["sha256"]
                previous = files.get(path)
                if previous is None:
                    if baseline:
                        changes.append({"path": path, "area": area, "change": "present", "size": st.st_size,
                                        "mode": current["mode"], "sha256": cached["sha256"]})
                    else:
                        changes.append({"path": path, "area": area, "change": "added", "size": st.st_size,
                                        "mode": current["mode"]})
                elif previous["sha256"] != cached["sha256"]:
                    changes.append({"path": path, "area": area, "change": "modified",
                                    "before": {"size": previous["size"], "mtimeNs": previous["mtimeNs"], "sha256": previous["sha256"]},
                                    "after": {"size": st.st_size, "mtimeNs": current["mtimeNs"], "mode": current["mode"], "sha256": cached["sha256"]},
                                    "diff": self.file_diff(cached)})
                else:
                    current["mtimeNs"], current["size"] = previous["mtimeNs"], previous["size"]
                store = os.path.join(self.data, "reference", "prev", hashlib.sha1(path.encode()).hexdigest())
                try:
                    if cached["text"] is None:
                        os.remove(store)
                    else:
                        with open(store, "wb") as handle:
                            handle.write(cached["text"].encode("utf-8"))
                except OSError:
                    pass
                files[path] = current
        for path in sorted(files):
            if files[path]["area"] == area and not os.path.exists(root + path):
                previous = files.pop(path)
                if not baseline:
                    changes.append({"path": path, "area": area, "change": "removed",
                                    "before": {"size": previous["size"], "sha256": previous["sha256"]}})
        return changes

    def scan_directory(self, root, directory, baseline):
        entries, truncated = {}, 0
        try:
            with os.scandir(root + directory) as iterator:
                for index, entry in enumerate(iterator):
                    if index >= HOT_MAX_ENTRIES:
                        truncated = 1
                        break
                    try:
                        st = entry.stat(follow_symlinks=False)
                        is_dir = entry.is_dir(follow_symlinks=False)
                    except OSError:
                        continue
                    entries[entry.name] = [st.st_mtime_ns, st.st_size, st.st_mode & 0o7777, 1 if is_dir else 0]
        except OSError:
            return None
        previous = self.reference["hot"].get(directory)
        self.reference["hot"][directory] = entries
        if previous is None or baseline:
            return {"dir": directory, "entries": len(entries), "truncated": truncated}
        added = sorted(name for name in entries if name not in previous)
        removed = sorted(name for name in previous if name not in entries)
        changed = sorted(name for name in entries if name in previous and entries[name] != previous[name])
        if not added and not removed and not changed:
            return None
        return {
            "dir": directory, "truncated": truncated,
            "added": [{"name": name, "mode": entries[name][2], "size": entries[name][1], "mtimeNs": entries[name][0],
                       "exec": bool(entries[name][2] & 0o111), "dir": entries[name][3]} for name in added[:100]],
            "removed": removed[:50],
            "changed": changed[:50],
        }

    # ---- the loop ----

    def tick(self, force_sample=False, force_slow=False):
        self.handle_control()
        self.read_config()
        self.read_commands()
        target = self.read_target()
        if target != self.target:
            self.target, self.cgroup_dir, self.cgroup_disabled = target, None, False
            self.memberships, self.live, self.signature = {}, {}, None
            self.pending_ended, self.pending_connections = {}, 0
        self.tick_times.append(time.monotonic())
        del self.tick_times[:-20]
        if not target:
            self.finish_controls(False, "no_target")
            self.write_status("no_target")
            return
        members = self.enumerate()
        now = now_ms()
        fresh = 0
        for pid, info in members.items():
            key = "%d:%d" % (pid, info["start"])
            earlier = self.seen.get(key)
            # A known process that changed its name ran another program, and is described again.
            if (earlier is None or earlier["comm"] != info["comm"]) and self.describe(pid, info, now):
                fresh += 1
        keys = {"%d:%d" % (pid, info["start"]) for pid, info in members.items()}
        ended = [key for key in self.live if key not in keys]
        signature = self.connection_signature(members)
        connections = len(set(signature[1]) - set(self.signature[1])) if signature and self.signature else 0
        # A sample follows a change only after a pause, so changes wait here for it.
        for key in ended:
            self.pending_ended.setdefault(key, now)
        self.pending_connections += connections
        clock = time.monotonic()
        if fresh or ended or connections:
            self.changed_at = self.changed_at or clock
            self.changed_quiet = clock
        slow = force_slow or self.request_slow or clock >= self.next_slow
        if force_sample or self.control_results:
            trigger = "manual"
        elif clock >= self.next_sample:
            trigger = "timer"
        elif self.changed_at and (clock - self.changed_quiet >= self.debounce or clock - self.changed_at >= 4 * self.debounce):
            trigger = "change"
        else:
            trigger = None
        if trigger:
            self.sample(members, trigger, slow)
        self.live = keys
        self.signature = signature
        self.finish_controls(trigger is not None, None)
        self.write_status("ok")

    def finish_controls(self, sampled, error):
        for ident in self.control_results:
            self.finish_control(ident, {"ok": sampled, "sampledAt": self.last_sample_at, "error": error})
        self.control_results, self.request_slow = [], False

    def sample(self, members, trigger, slow):
        started, now = time.monotonic(), now_ms()
        self.sample_seq += 1
        journal, self.pending_journal = self.pending_journal, []
        commands, self.pending_commands = self.pending_commands[-500:], []
        ended, self.pending_ended = self.pending_ended, {}
        connections, self.pending_connections = self.pending_connections, 0
        tables, listeners = self.load_tables(members)
        processes, evidence, budget = [], {}, int(self.evidence_limit)
        self.refused.intersection_update("%d:%d" % (pid, info["start"]) for pid, info in members.items())
        for pid in sorted(members):
            record = self.describe(pid, members[pid], now)
            if record is None:
                continue
            sockets, stdio = self.sockets(pid, tables)
            processes.append(dict(record, state=members[pid]["state"], stdio=stdio, sockets=sockets))
            key = "%d:%d" % (pid, record["start"])
            wanted = key in self.pending_evidence or (record["firstSeenAt"] >= self.last_sample_at and key not in self.evidenced)
            if wanted and budget > 0:
                evidence[str(pid)] = self.evidence(pid, record)
                self.evidenced.add(key)
                budget -= 1
        if len(self.evidenced) > 20000:
            self.evidenced = {key for key in self.evidenced if key in members}
        document = {
            "version": VERSION, "seq": self.sample_seq, "sampledAt": now, "trigger": trigger, "bootId": self.boot_id,
            "target": self.target, "processes": processes,
            "ended": [{"hostPid": int(key.split(":")[0]), "start": int(key.split(":")[1]), "at": at} for key, at in ended.items()],
            "journal": journal, "listeners": listeners, "connectionsAdded": connections, "evidence": evidence,
            "commands": commands,
            "sensor": {"pid": os.getpid(), "fastTickMs": self.average_tick(), "journalSize": len(self.seen)},
        }
        if slow:
            document["slow"] = self.slow_scan(members)
        document["durationMs"] = now_ms() - now
        self.write_json(os.path.join(self.data, "latest.json"), document)
        self.write_json(os.path.join(self.data, "state.json"), {"lastSampleAt": now, "sampleSeq": self.sample_seq, "commands": sorted(self.seen_commands)})
        self.last_sample, self.last_sample_at, self.last_trigger = started, now, trigger
        self.next_sample = started + self.interval
        self.changed_at = self.changed_quiet = 0.0
        self.pending_evidence = []

    def average_tick(self):
        if len(self.tick_times) < 2:
            return 0
        return int(1000 * (self.tick_times[-1] - self.tick_times[0]) / (len(self.tick_times) - 1))

    def write_status(self, state):
        document = {"state": state, "version": VERSION, "at": now_ms(), "target": self.target,
                    "fastTickMs": self.average_tick(), "lastSampleAt": self.last_sample_at,
                    "nextSampleAt": now_ms() + max(0, int(1000 * (self.next_sample - time.monotonic()))),
                    "lastTrigger": self.last_trigger, "processes": len(self.live),
                    "listing": "cgroup" if self.cgroup_dir else "scan", "unreadable": len(self.refused),
                    "error": self.error}
        text = json.dumps(document, separators=(",", ":"))
        if text != self.last_status:
            self.write_json(os.path.join(self.data, "status.json"), document)
            self.last_status = text

    def stop(self, signum, frame):
        self.stopped = True

    def fail(self, error):
        self.error = str(error)[:200]
        self.write_status("error")


def main(argv):
    parser = argparse.ArgumentParser(description="Sentinel container security sensor")
    parser.add_argument("--data", required=True, help="directory shared with the console")
    parser.add_argument("--proc", default="/proc", help="process table to read")
    parser.add_argument("--sysfs", default="/sys/fs/cgroup", help="cgroup filesystem")
    parser.add_argument("--once", action="store_true", help="take one sample and exit")
    parser.add_argument("--fast", type=float, default=1.0, help="seconds between process checks")
    parser.add_argument("--interval", type=float, default=15.0, help="seconds between full samples")
    parser.add_argument("--slow-interval", type=float, default=600.0, help="seconds between file checks")
    parser.add_argument("--debounce", type=float, default=3.0, help="seconds of quiet before a change is sampled")
    args = parser.parse_args(argv)
    try:
        sensor = Sensor(args.proc, args.data, args.sysfs, {"fast": args.fast, "interval": args.interval,
                                                           "slow_interval": args.slow_interval, "debounce": args.debounce})
        if args.once:
            sensor.tick(force_sample=True, force_slow=True)
        else:
            signal.signal(signal.SIGTERM, sensor.stop)
            signal.signal(signal.SIGINT, sensor.stop)
            while not sensor.stopped:
                started = time.monotonic()
                try:
                    sensor.tick()
                except Exception as error:  # a vanished process or directory must not stop the watch
                    sensor.fail(error)
                time.sleep(max(0.05, args.fast - (time.monotonic() - started)))
            sensor.write_status("stopped")
    except (OSError, ValueError) as error:
        sys.stderr.write("sensor: %s\n" % error)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
`;

/** Version of the sample document the collector writes. */
export const CONTAINER_SECURITY_SENSOR_VERSION = 1;
