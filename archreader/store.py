import json
import os
import subprocess
import tempfile
from functools import lru_cache
from pathlib import Path


class ReaderError(ValueError):
    pass


def atomic(path, content):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        name = tmp.name
        try:
            tmp.write(content)
            tmp.flush()
            os.fsync(tmp.fileno())
            tmp.close()
            os.replace(name, path)
        finally:
            Path(name).unlink(missing_ok=True)


def json_bytes(value):
    return json.dumps(
        value, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    ).encode("utf8", errors="backslashreplace")


def saved(path):
    return json.loads(Path(path).read_text(encoding="utf8"))


def explain(exc):
    """A one-line reason its reader can act on, also for errors raised by malformed data.

    ``KeyError`` and ``TypeError`` otherwise surface as a bare field name or an
    implementation detail when a hand-edited interpretation does not match the schema.
    """
    if isinstance(exc, KeyError):
        return f"数据缺少必需的字段 {exc}。请检查解读文件（analysis.json）的结构。"
    if isinstance(exc, (TypeError, AttributeError)):
        return f"数据结构与预期不符（{exc}）。请检查解读文件中的字段类型。"
    return str(exc)


class Snapshot:
    def __init__(self, repo, revision):
        self.repo = Path(repo).resolve()
        self.lines = lru_cache(maxsize=96)(self._lines)
        self.commit = (
            self.git(
                "rev-parse", "--verify", "--end-of-options", revision + "^{commit}"
            )
            .decode()
            .strip()
        )
        self.tree = {}
        for row in self.git("ls-tree", "-rlz", self.commit).split(b"\0"):
            if row:
                entry, raw_path = row.split(b"\t", 1)
                mode, typ, oid, size = entry.split()
                if mode in (b"100644", b"100755") and typ == b"blob":
                    self.tree[raw_path.decode("utf8", "surrogateescape")] = (
                        oid.decode(),
                        int(size),
                    )

    def git(self, *args, stdin=None):
        proc = subprocess.run(
            ["git", "-C", self.repo, *args],
            input=stdin,
            capture_output=True,
            check=False,
        )
        if proc.returncode:
            raise ReaderError(proc.stderr.decode(errors="replace").strip())
        return proc.stdout

    def contents(self, paths):
        for start in range(0, len(paths), 128):
            batch = paths[start : start + 128]
            raw = self.git(
                "cat-file",
                "--batch",
                stdin=b"".join(self.tree[p][0].encode() + b"\n" for p in batch),
            )
            offset = 0
            for path in batch:
                end = raw.index(b"\n", offset)
                oid, kind, length = raw[offset:end].split()
                size = int(length)
                if kind != b"blob" or oid.decode() != self.tree[path][0]:
                    raise ReaderError("Git blob mismatch: " + path)
                yield path, raw[end + 1 : end + 1 + size]
                offset = end + size + 2

    def _lines(self, path):
        if path not in self.tree:
            raise ReaderError("源码路径不存在：" + path)
        return (
            self.git("cat-file", "blob", self.tree[path][0])
            .decode("utf-8-sig", errors="replace")
            .splitlines()
        )
