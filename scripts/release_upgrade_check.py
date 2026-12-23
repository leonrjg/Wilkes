"""Open the previous release's data with a new version and report what changed.

    python3 scripts/release_upgrade_check.py            # last release -> HEAD
    python3 scripts/release_upgrade_check.py --state DIR  # a copy of a real data folder

The previous version writes the data and is read out through its API; the new one
opens the same folder and is read out the same way. A finding is reported, never
enforced: the exit status is 0 whenever the check ran. See docs/releasing.md.
"""

import argparse
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
import json
import os
from pathlib import Path
import platform
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
import tomllib
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen
import uuid

ROOT = Path(__file__).resolve().parents[1]
WINDOWS, MACOS = platform.system() == "Windows", platform.system() == "Darwin"
BINARIES = ["wilkes-server", "wilkes-rust-worker"]
# Differs with any write to the database.
IGNORED = {"db_size_bytes"}
# As the container image sets them (Dockerfile). The desktop app sets none, so a
# version that minds them would break in the container alone.
CONTAINER_FOLDERS = {"HF_HOME": "huggingface", "HF_HUB_CACHE": "huggingface/hub"}
MODEL_FOLDERS = ("models", "huggingface")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
RELEASE_TAG = re.compile(r"(?:docker-)?v(\d+)\.(\d+)\.(\d+)")
VERDICTS = ("expected", "document", "fix")
SEVERITIES = {
    "breaking": "Likely breaking",
    "failing": "Failing before and after",
    "changed": "Changed",
    "rollback": "Going back to the previous version",
    "added": "Added",
}


class CheckFailed(Exception):
    """The check could not run, so it says nothing about the new version."""


# --- Versions and builds ---------------------------------------------------


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def version_at(sha: str) -> str:
    return tomllib.loads(git("show", f"{sha}:Cargo.toml"))["workspace"]["package"]["version"]


def previous_release(tags: list[str], is_candidate) -> str:
    """The highest stable release tag for which `is_candidate(tag)` holds."""
    versions = [(tuple(map(int, m.groups())), tag) for tag in tags if (m := RELEASE_TAG.fullmatch(tag))]
    for _, tag in sorted(versions, reverse=True):
        if is_candidate(tag):
            return tag
    raise CheckFailed("No earlier release tag found; name one with --old")


def build(sha: str, cache: Path) -> Path:
    """The server and worker of a commit, built once and kept."""
    out = cache / "bin" / sha
    names = [name + (".exe" if WINDOWS else "") for name in BINARIES]
    if all((out / name).exists() for name in names):
        return out
    source, target = cache / "src" / sha, cache / "target"
    shutil.rmtree(source, ignore_errors=True)
    source.mkdir(parents=True)
    print(f"Building {version_at(sha)} ({sha[:7]}); this is done once per version", flush=True)
    # Extracted with fresh times (-m): cargo would otherwise take one version's
    # crates for another's in the shared target folder.
    archive = cache / f"{sha}.tar"
    subprocess.run(["git", "archive", "-o", str(archive), sha], cwd=ROOT, check=True)
    subprocess.run(["tar", "-xmf", str(archive), "-C", str(source)], check=True)
    archive.unlink()
    command = ["cargo", "build", "--release", "--locked"] + [arg for name in BINARIES for arg in ("--bin", name)]
    env = {**os.environ, "CARGO_TARGET_DIR": str(target)}
    if WINDOWS:  # The C runtime the release is built with (.github/workflows/build.yml).
        env.update(CFLAGS="/MD", CXXFLAGS="/MD")
    if subprocess.run(command, cwd=source, env=env).returncode:
        raise CheckFailed(f"{sha[:7]} did not build")
    out.mkdir(parents=True, exist_ok=True)
    for name in names:
        shutil.copy2(target / "release" / name, out / name)
    shutil.rmtree(source)
    return out


# --- Running a version -----------------------------------------------------


def copy_tree(source: Path, destination: Path) -> None:
    if MACOS:  # An APFS clone: instant, and takes no space until it is written to.
        subprocess.run(["cp", "-Rc", str(source), str(destination)], check=True)
    else:
        shutil.copytree(source, destination, symlinks=True)


def sandboxed(command: list[str], run: Path, network: bool) -> list[str]:
    """On macOS, keep a server from writing outside the run folder, and offline."""
    if not MACOS:
        return command
    profile = ["(version 1)(allow default)", "(deny file-write*)",
               f'(allow file-write* (subpath "{run}") (subpath "/dev"))']
    if not network:
        profile.append('(deny network-outbound)(allow network-outbound (remote ip "localhost:*") (remote unix-socket))')
    return ["/usr/bin/sandbox-exec", "-p", "".join(profile), *command]


class Server:
    def __init__(self, base: str, data: Path, log: Path):
        self.base, self.data, self.log, self.seconds = base, data, log, 0.0

    def call(self, method: str, path: str, body=None, headers=None, timeout: float = 60) -> tuple[int, object]:
        data = body if isinstance(body, bytes) or body is None else json.dumps(body).encode()
        request = Request(self.base + path, data=data, method=method,
                          headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urlopen(request, timeout=timeout) as response:
                status, text = response.status, response.read().decode()
        except HTTPError as error:
            status, text = error.code, error.read().decode()
        try:
            return status, json.loads(text) if text else None
        except json.JSONDecodeError:
            return status, text

    def must(self, method: str, path: str, body=None, headers=None) -> object:
        status, result = self.call(method, path, body, headers)
        if not 200 <= status < 300:
            raise CheckFailed(f"{method} {path} answered {status}: {str(result)[:300]}")
        return result

    def search(self, root: str, pattern: str, mode: str) -> tuple[int, object]:
        status, text = self.call("POST", "/api/search", {
            "pattern": pattern, "root": root, "is_regex": False, "case_sensitive": False,
            "max_results": 20, "mode": mode})
        if status != 200:
            return status, text
        events = re.findall(r"event: ?(\w+)\ndata: ?(.*)", str(text).replace("\r\n", "\n"))
        errors = [data for name, data in events if name == "error"]
        return (500, errors) if errors else (200, [json.loads(data) for name, data in events if name == "result"])


@contextmanager
def serve(binaries: Path, data: Path, run: Path, label: str, network: bool = False):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    for name in ("home", "tmp"):
        (run / name).mkdir(exist_ok=True)
    env = {**os.environ, "RUST_LOG": "info,hf_hub=warn", "HOME": str(run / "home"),
           "TMPDIR": str(run / "tmp"), **{name: str(data / folder) for name, folder in CONTAINER_FOLDERS.items()}}
    env.pop("WILKES_API_TOKEN", None)
    if uv := shutil.which("uv"):
        env.setdefault("WILKES_UV", uv)
    command = [str(binaries / ("wilkes-server.exe" if WINDOWS else "wilkes-server")), "--host", "127.0.0.1",
               "--port", str(port), "--data-dir", str(data), "--dist-dir", str(run)]
    log = run / f"{label}.log"
    with log.open("w") as output:
        started = time.monotonic()
        process = subprocess.Popen(sandboxed(command, run, network), env=env, stdout=output,
                                   stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        server = Server(f"http://127.0.0.1:{port}", data, log)
        try:
            while True:
                try:
                    if server.call("GET", "/health", timeout=3)[0] < 300:
                        break
                except (URLError, OSError):
                    pass
                if process.poll() is not None or time.monotonic() - started > 180:
                    raise StartFailed(label, log)
                time.sleep(0.1)
            server.seconds = time.monotonic() - started
            yield server
        finally:
            process.terminate()
            try:
                process.wait(30)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


class StartFailed(CheckFailed):
    def __init__(self, label: str, log: Path):
        self.tail = plain_log(log)[-8:]
        super().__init__(f"{label} did not start; see {log}")


# --- Creating data with the previous version --------------------------------


def sample_pdf(text: str) -> bytes:
    stream = f"BT /F1 18 Tf 72 720 Td ({text}) Tj ET".encode()
    objects = [b"<</Type/Catalog/Pages 2 0 R>>", b"<</Type/Pages/Kids[3 0 R]/Count 1>>",
               b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
               b"<</Length %d>>stream\n%s\nendstream" % (len(stream), stream),
               b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"]
    out, offsets = b"%PDF-1.4\n", []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += b"%d 0 obj%s\nendobj\n" % (number, body)
    table = b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    return out + b"xref\n0 6\n0000000000 65535 f \n" + table + b"trailer<</Size 6/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF" % len(out)


DOCUMENTS = {
    "ferries.txt": b"The winter ferry timetable\nhas a needle in it.\n",
    "notes/libraries.md": "# Libraries\n\nPublic libraries lend books, and stay open in winter.\n".encode(),
    "notes/caf\u00e9 \u6f22\u5b57.txt": "A caf\u00e9 roasts coffee beans near the harbour.\n".encode(),
    "paper.pdf": sample_pdf("Glaciers grind rock into fine flour as they move."),
}


def variants(message: str) -> list[str]:
    """The values an enum accepts, from the error an invalid one is refused with."""
    found = re.search(r"unknown variant `[^`]*`, expected (.*)", message)
    return re.findall(r"`([^`]+)`", found[1]) if found else []


def seed_settings(server: Server) -> list[str]:
    """Give every setting a value that is not its default, so that losing it shows.

    The settings are read from the version itself rather than listed here. Returns
    the ones left at their default.
    """
    left = []

    def leaves(value, path=()):
        if isinstance(value, dict) and value:
            for key, child in value.items():
                yield from leaves(child, (*path, key))
        else:
            yield path, value

    def assign(path, value) -> tuple[int, object]:
        patch = server.must("GET", "/api/settings")[path[0]] if len(path) > 1 else None
        node = patch
        for key in path[1:-1]:
            node = node[key]
        if len(path) > 1:
            node[path[-1]] = value
        return server.call("PATCH", "/api/settings", {path[0]: patch if len(path) > 1 else value})

    for path, value in list(leaves(server.must("GET", "/api/settings"))):
        name = ".".join(path)
        # Turning a feature on starts its work (downloads, servers), and a `null`
        # does not say what it would hold.
        if path[-1] == "enabled" or value is None:
            left.append(name)
            continue
        if isinstance(value, bool):
            choices = [not value]
        elif isinstance(value, (int, float)):
            choices = [value + 1 if value else 1_000_000]
        elif isinstance(value, str):
            accepted = variants(str(assign(path, "upgrade-check")[1]))
            choices = [choice for choice in accepted if choice != value] or ["upgrade-check"]
        elif isinstance(value, list) and value and all(isinstance(item, str) for item in value):
            choices = [[*value, "upgradecheck"], value[:-1]]
        else:
            left.append(name)
            continue
        if not any(assign(path, choice)[0] < 300 for choice in choices):
            assign(path, value)
            left.append(name)
    return left


def upload(server: Server, documents: dict[str, bytes]) -> str:
    boundary = uuid.uuid4().hex
    body = b"".join(
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
        "Content-Type: application/octet-stream\r\n\r\n".encode() + content + b"\r\n"
        for name, content in documents.items()) + f"--{boundary}--\r\n".encode()
    answer = server.must("POST", "/api/upload", body, {"Content-Type": f"multipart/form-data; boundary={boundary}"})
    if answer["file_count"] != len(documents):
        raise CheckFailed(f"Only {answer['file_count']} of {len(documents)} documents were stored")
    return answer["root"]


def build_index(server: Server, root: str, documents: int) -> None:
    models = [m for m in server.must("GET", "/api/embed/capabilities")["models"] if m["engine"] == "Fastembed"]
    if not models:
        raise CheckFailed("The previous version offers no Fastembed model to index with")
    model = min(models, key=lambda m: (m["model_id"] != "AllMiniLML6V2", m["model_id"]))
    selected = {"engine": model["engine"], "model": model["model_id"], "dimension": model["dimension"]}
    server.must("POST", "/api/embed/build", {"root": root, "selected": selected})
    deadline, status = time.monotonic() + 600, None
    while time.monotonic() < deadline:
        code, status = server.call("GET", f"/api/embed/status?root={quote(root)}")
        if code == 200 and isinstance(status, dict) and status.get("indexed_files", 0) >= documents \
                and status.get("built_at"):
            return
        time.sleep(1)
    raise CheckFailed(f"The previous version did not finish its index: {status}")


def seed(server: Server) -> list[str]:
    left = seed_settings(server)
    active = server.must("GET", "/api/workspaces")["active_workspace_id"]
    second = server.must("POST", "/api/workspaces", {"name": "Second caf\u00e9"})["id"]
    for workspace, documents in ((second, {"ferries.txt": DOCUMENTS["ferries.txt"]}), (active, DOCUMENTS)):
        server.must("POST", f"/api/workspaces/{workspace}/activate")
        root = upload(server, documents)
        path = str(Path(root) / "ferries.txt")
        tag = server.must("POST", "/api/tags", {"name": "To read", "color": "#336699"})
        server.must("PATCH", "/api/documents/tags", {"paths": [path], "add_tag_ids": [tag["id"]]})
        server.must("POST", "/api/smart-collections", {"name": "Tagged", "expression": f"'{tag['id']}' in tags"})
        server.must("POST", "/api/bookmarks", {
            "path": path, "origin": {"TextFile": {"line": 2, "col": 7}}, "text_range": {"start": 33, "end": 39},
            "quote": "needle", "note": "A note, with \u6f22\u5b57"})
        if workspace == active:
            build_index(server, root, len(documents))
        server.search(root, "needle", "Grep")
    return left


# --- Reading a version out -------------------------------------------------


def snapshot(server: Server, searches_first: bool) -> dict[str, object]:
    """What the API says about the stored data, each answer under a readable name.

    A search is itself logged, so the version that hands the data over searches
    before its log is read, and the one that takes it over after.
    """
    result: dict[str, object] = {}

    def record(name: str, answer: tuple[int, object]) -> None:
        status, body = answer
        if status >= 300:  # The message alone: a search wraps it otherwise than a route does.
            body = body.get("error", body) if isinstance(body, dict) else body[0] if isinstance(body, list) and body else body
            body = str(body)[:300]
        result[name] = {"status": status, "body": body}

    def get(name: str, path: str) -> None:
        record(name, server.call("GET", path))

    for name in ("settings", "workspaces", "literature/providers"):
        get(name, f"/api/{name}")
    state = server.must("GET", "/api/workspaces")
    ids = [workspace["id"] for workspace in state["workspaces"]]
    # The one a user finds open comes first, before a switch can unload anything.
    active = state["active_workspace_id"]
    for number, workspace in enumerate(sorted(ids, key=lambda i: (i != active, i))):
        status, body = (200, None) if workspace == active else server.call("POST", f"/api/workspaces/{workspace}/activate")
        prefix = f"workspace {number + 1}: "
        if status >= 300:
            record(prefix + "open", (status, body))
            continue
        uploads = server.data / "workspaces" / workspace / "uploads"
        root = quote(str(uploads))
        for name in ("tags", "smart-collections", "bookmarks", "catalogue/status", "embed/status"):
            get(prefix + name, f"/api/{name}")
        # Only an index can be asked by meaning: without one, being refused is the right answer.
        status = result[prefix + "embed/status"]
        indexed = status["status"] < 300 and status["body"] is not None
        for name in ("files", "embed/activity"):
            get(prefix + name, f"/api/{name}?root={root}")

        def search() -> None:
            for mode, pattern in (("Grep", "needle"), ("Semantic", "ice and stone"))[:2 if indexed else 1]:
                answer = server.search(str(uploads), pattern, mode)
                # An index is loaded after its workspace opens.
                deadline = time.monotonic() + 20
                while mode == "Semantic" and answer[0] >= 300 and time.monotonic() < deadline:
                    time.sleep(0.5)
                    answer = server.search(str(uploads), pattern, mode)
                record(f"{prefix}{mode.lower()} search", answer)
        if searches_first:
            search()
        get(prefix + "search-log", "/api/search-log")
        if not searches_first:
            search()
    server.must("POST", f"/api/workspaces/{active}/activate")
    return result


def inventory(data: Path) -> dict[str, object]:
    """The databases and files of a stopped version, without their contents."""
    databases, folders = {}, {}
    for path in sorted(p for p in data.rglob("*") if p.is_file() and not p.is_symlink()):
        relative = path.relative_to(data)
        if relative.parts[0] in (*MODEL_FOLDERS, "python"):
            continue
        if path.suffix in (".db-wal", ".db-shm", ".lock"):
            continue
        folders.setdefault(relative.parent.as_posix(), {})[relative.name] = "present"
        if path.suffix != ".db":
            continue
        connection = sqlite3.connect(path)
        try:
            tables = {}
            for name, sql in connection.execute("SELECT name, sql FROM sqlite_master WHERE type='table'").fetchall():
                if sql and sql.upper().startswith("CREATE VIRTUAL"):
                    tables[name] = {"virtual": True}  # Counting needs its extension; its own tables are counted.
                    continue
                columns = [row[1] for row in connection.execute(f'PRAGMA table_info("{name}")')]
                rows = connection.execute(f'SELECT COUNT(*) FROM "{name}"').fetchone()[0]
                tables[name] = {"rows": rows, "columns": dict.fromkeys(columns, "present")}
            entry: dict[str, object] = {"tables": tables}
            if "meta" in tables:
                entry["meta"] = {k: v for k, v in connection.execute("SELECT key, value FROM meta") if "version" in k}
            databases[relative.as_posix()] = entry
        finally:
            connection.close()
    return {"databases": databases, "files": folders}


def plain_log(log: Path) -> list[str]:
    text = re.sub(r"\x1b\[[0-9;]*m", "", log.read_text(errors="replace"))
    return [line for line in text.splitlines() if line.strip()]


def complaints(log: Path) -> set[str]:
    """Warnings and errors, with what differs between two runs taken out."""
    lines = set()
    for line in plain_log(log):
        if found := re.search(r"\b(WARN|ERROR)\b\s*(.*)", line):
            message = re.sub(rf"{UUID.pattern}|0x[0-9a-f]+|\d+(\.\d+)?", "#", found[2])
            lines.add(f"{found[1]} {message}"[:400])
        elif "panicked at" in line:
            lines.add(line[:400])
    return lines


# --- Comparing -------------------------------------------------------------


@dataclass
class Finding:
    id: str
    severity: str
    summary: str
    examples: list[str] = field(default_factory=list)
    count: int = 0


def identity(items: list) -> str | None:
    """The field that tells a list's items apart, if they have one."""
    for key in ("id", "path", "name", "key"):
        if all(isinstance(item, dict) and isinstance(item.get(key), str) for item in items):
            if len({item[key] for item in items}) == len(items):
                return key
    return None


def differences(old, new, general: str = "", exact: str = ""):
    """Every (kind, general path, exact path, old, new) between two answers."""
    if isinstance(old, dict) and isinstance(new, dict):
        for key in old.keys() | new.keys():
            paths = (f"{general}.{UUID.sub('*', key)}".lstrip("."), f"{exact}.{key}".lstrip("."))
            if key in IGNORED:
                continue
            if key not in new:
                yield "removed", *paths, old[key], None
            elif key not in old:
                yield "added", *paths, None, new[key]
            else:
                yield from differences(old[key], new[key], *paths)
    elif isinstance(old, list) and isinstance(new, list) and (key := identity(old)) and identity(new) == key:
        before, after = ({item[key]: item for item in items} for items in (old, new))
        for name in before.keys() | after.keys():
            paths = (f"{general}[*]", f"{exact}[{name}]")
            if name not in after:
                yield "removed", *paths, before[name], None
            elif name not in before:
                yield "added", *paths, None, after[name]
            else:
                yield from differences(before[name], after[name], *paths)
    elif isinstance(old, float) and isinstance(new, (int, float)) and abs(old - new) < 1e-3:
        return
    elif old != new:
        yield "added" if old is None else "removed" if new is None else "changed", general, exact, old, new


def shown(value, private: bool) -> str:
    if private:
        return f"<{type(value).__name__}>"
    text = json.dumps(value, ensure_ascii=False)
    return text if len(text) <= 120 else text[:120] + "…"


def compare(old: dict, new: dict, control: set[tuple[str, str]], private: bool = False, rollback: bool = False) -> list[Finding]:
    """Findings between two readings, leaving out what a plain restart also changes."""
    found: dict[str, Finding] = {}
    prefix = "rollback: " if rollback else ""
    for source in sorted(old.keys() | new.keys()):
        # The same for every workspace, and from one run to the next: verdicts go by it.
        place = re.sub(r"^workspace \d+: ", "", source)
        statuses = [side.get(source, {}).get("status", 200) for side in (old, new)]
        if statuses[1] >= 300:
            if rollback and statuses[0] >= 300:
                continue  # Reported once, by the upgrade itself.
            # One cause often fails many answers, and is one thing to evaluate.
            error = "text left out" if private else re.sub(rf"{UUID.pattern}|\d+", "#", str(new[source]["body"]))
            name = f"{prefix}fails: {error}"
            # An old failure is still one: that it was there before is no reason not to look.
            severity, what = ("failing", "Not answered by either version") if statuses[0] >= 300 else (
                "rollback" if rollback else "breaking", "No longer answered")
            finding = found.setdefault(name, Finding(name, severity, f"{what}, with the error `{error}`"))
            if severity != "failing":
                finding.severity, finding.summary = severity, f"{what}, with the error `{error}`"
            finding.count += 1
            if place not in finding.examples:
                finding.examples.append(place)
            continue
        if statuses[0] >= 300:
            if not rollback:
                name = f"{place}: now answered"
                found.setdefault(name, Finding(name, "added", f"{place} is answered, and was not before")).count += 1
            continue
        for kind, general, exact, before, after in differences(old.get(source), new.get(source)):
            if (source, general) in control:
                continue
            severity = {"removed": "breaking", "added": "added", "changed": "changed"}[kind]
            if general.endswith(".rows"):
                severity = "breaking" if after < before else "added"
            if rollback:
                if kind == "added":
                    continue
                severity = "rollback"
            name = f"{prefix}{place}: {general or 'answer'} {kind}"
            finding = found.setdefault(name, Finding(name, severity, f"`{general or 'the answer'}` {kind} in {place}"))
            finding.count += 1
            if len(finding.examples) < 3:
                where = "" if private else f"`{exact}`: "
                finding.examples.append({
                    "removed": f"{where}was {shown(before, private)}",
                    "added": f"{where}is {shown(after, private)}",
                    "changed": f"{where}{shown(before, private)} → {shown(after, private)}"}[kind])
    return list(found.values())


def changed_paths(old: dict, new: dict) -> set[tuple[str, str]]:
    return {(source, difference[1]) for source in old.keys() | new.keys()
            for difference in differences(old.get(source), new.get(source))}


# --- Reporting -------------------------------------------------------------


def load_verdicts(path: Path) -> dict[str, dict]:
    if not path.exists():
        return {}
    verdicts = {}
    for entry in tomllib.loads(path.read_text(encoding="utf-8")).get("finding", []):
        if entry.get("verdict") not in VERDICTS or not entry.get("id") or not entry.get("reason"):
            raise CheckFailed(f"{path}: a finding needs an id, a reason and a verdict of {', '.join(VERDICTS)}: {entry}")
        verdicts[entry["id"]] = entry
    return verdicts


def render(title: str, facts: list[str], findings: list[Finding], verdicts: dict[str, dict]) -> str:
    open_findings = [f for f in findings if f.id not in verdicts and f.severity != "added"]
    lines = [f"# {title}", "", *(f"- {fact}" for fact in facts), ""]
    lines += [f"**{len(open_findings)} to evaluate**, {sum(f.id in verdicts for f in findings)} evaluated, "
              f"{sum(f.severity == 'added' for f in findings)} additions.", ""]
    for severity, heading in SEVERITIES.items():
        group = sorted((f for f in findings if f.severity == severity), key=lambda f: (f.id in verdicts, f.id))
        if not group:
            continue
        lines += [f"## {heading}", ""]
        for finding in group:
            times = f" ({finding.count} times)" if finding.count > 1 else ""
            lines.append(f"- {finding.summary}{times}")
            lines += [f"  - {example}" for example in finding.examples]
            if verdict := verdicts.get(finding.id):
                lines.append(f"  - **{verdict['verdict']}**: {verdict['reason']}")
            elif severity != "added":
                lines.append(f"  - not evaluated: id `{finding.id}`")
        lines.append("")
    if stale := sorted(set(verdicts) - {f.id for f in findings}):
        lines += ["## Evaluated, but no longer found", "", *(f"- `{name}`" for name in stale), ""]
    return "\n".join(lines)


# --- The check -------------------------------------------------------------


def upgrade(old_bin: Path, new_bin: Path, run: Path, cache: Path, state: Path | None) -> tuple[list[Finding], list[str]]:
    data, facts = run / "data", []
    if state:
        copy_tree(state, data)
        facts.append("Data: a copy of a real data folder; values are left out of this report.")
    else:
        data.mkdir()
        # Downloaded once for each previous version, to wherever it keeps models.
        models = cache / "seed-models" / old_bin.name
        for folder in MODEL_FOLDERS:
            if (models / folder).exists():
                copy_tree(models / folder, data / folder)
        with serve(old_bin, data, run, "previous-seed", network=True) as server:
            left = seed(server)
        if not models.exists():
            models.mkdir(parents=True)
            for folder in MODEL_FOLDERS:
                if (data / folder).exists():
                    copy_tree(data / folder, models / folder)
        facts.append(f"Data: made by the previous version. Settings left at their default: {', '.join(left) or 'none'}.")

    def read(binaries: Path, label: str, searches_first: bool = True) -> tuple[dict, dict, set[str], float]:
        with serve(binaries, data, run, label) as server:
            answers = snapshot(server, searches_first)
        return answers, inventory(data), complaints(server.log), server.seconds

    # Twice: what differs between the two is the previous version's own doing.
    first = read(old_bin, "previous")
    before = read(old_bin, "previous-restarted")
    noise = changed_paths(first[0], before[0]), changed_paths(first[1], before[1])
    facts.append(f"Left out, because a plain restart changes them too: {sum(map(len, noise))} fields.")
    try:
        after = read(new_bin, "new", searches_first=False)
    except StartFailed as error:
        return [Finding("start: the new version does not start", "breaking",
                        "The new version does not start on the previous version's data", error.tail, 1)], facts
    findings = compare(before[0], after[0], noise[0], bool(state)) + compare(before[1], after[1], noise[1], bool(state))
    for line in sorted(after[2] - before[2] - first[2]):
        text = line.split(" ", 1)[0] + " <text left out>" if state else line
        findings.append(Finding(f"log: {text}", "changed", f"New in the log: `{text}`", [], 1))
    facts.append(f"Start: {before[3]:.1f} s before, {after[3]:.1f} s on the first start after the upgrade.")
    try:
        back = read(old_bin, "previous-again", searches_first=False)
        findings += compare(before[0], back[0], noise[0], bool(state), rollback=True)
    except StartFailed as error:
        findings.append(Finding("rollback: the previous version does not start", "rollback",
                                "The previous version does not start on the upgraded data", error.tail, 1))
    return list({finding.id: finding for finding in findings}.values()), facts


def default_cache() -> Path:
    if WINDOWS:
        return Path(os.environ["LOCALAPPDATA"]) / "wilkes-upgrade-check"
    return Path.home() / ("Library/Caches" if MACOS else ".cache") / "wilkes-upgrade-check"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--old", help="previous version (default: the last release before --new)")
    parser.add_argument("--new", default="HEAD", help="version to check (default: HEAD; uncommitted changes are not seen)")
    parser.add_argument("--state", type=Path, help="start from a copy of this data folder (macOS only)")
    parser.add_argument("--cache", type=Path, default=default_cache(), help="where builds and reports are kept")
    parser.add_argument("--keep", action="store_true", help="keep the data folder of the run")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")  # A Windows console's own encoding lacks some of the report.
    try:
        if args.state and not MACOS:
            raise CheckFailed("--state needs macOS, where the servers can be kept from writing to the real library")
        new = git("rev-parse", f"{args.new}^{{commit}}")
        new_version = version_at(new)

        def candidate(tag: str) -> bool:
            sha = git("rev-parse", f"{tag}^{{commit}}")
            return sha != new and git("merge-base", sha, new) == sha
        old_ref = args.old or previous_release(git("tag").splitlines(), candidate)
        old = git("rev-parse", f"{old_ref}^{{commit}}")
        verdicts = load_verdicts(ROOT / "docs" / "upgrades" / f"{new_version}.toml")
        cache = args.cache.resolve()
        old_bin, new_bin = build(old, cache), build(new, cache)
        shutil.rmtree(cache / "target", ignore_errors=True)
        run = cache / "runs" / datetime.now().strftime("%Y%m%d-%H%M%S")
        run.mkdir(parents=True)
        try:
            findings, facts = upgrade(old_bin, new_bin, run, cache, args.state and args.state.resolve())
        finally:
            if not args.keep:
                shutil.rmtree(run / "data", ignore_errors=True)
    except CheckFailed as error:
        print(f"The upgrade check could not run: {error}", file=sys.stderr)
        return 2
    title = f"Upgrading Wilkes {version_at(old)} to {new_version}"
    facts = [f"From `{old_ref}` ({old[:7]}) to `{args.new}` ({new[:7]}), on {platform.system()} {platform.machine()}.", *facts]
    report = render(title, facts, findings, verdicts)
    (run / "report.md").write_text(report, encoding="utf-8")
    (run / "findings.json").write_text(json.dumps([vars(f) for f in findings], indent=2, ensure_ascii=False), encoding="utf-8")
    print(report)
    print(f"Report: {run / 'report.md'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
