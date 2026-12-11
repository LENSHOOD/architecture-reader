"""Resolve direct intra-repository imports against regular files at one revision."""

import ast
import gzip
import io
import json
import os
import re
import subprocess
import tokenize
from collections import defaultdict
from pathlib import Path, PurePosixPath

from .go_index import go_index
from .languages import language
from .smell_signals import python_shapes
from .store import ReaderError, json_bytes

ROOT = Path(__file__).resolve().parents[1]
PROFILES = ROOT / "profiles"
STATE = ROOT / ".reader"
TS = {".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"}
LANG = TS | {".py"}
# Directory names left out wherever they appear. They hold dependencies, build output or
# tests in almost every repository, so a package that legitimately carries one of these
# names is the exception: ARCHREADER_KEEP_DIRS lists names to keep, for example "build,test".
DEFAULT_SKIP = frozenset(
    {
        "node_modules",
        "vendor",
        "dist",
        "build",
        ".venv",
        "venv",
        "__pycache__",
        "__tests__",
        "tests",
        "test",
        "mocks",
        "migrations",
    }
)
NAMED = (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)


def skip_dirs():
    """Names of directories excluded anywhere in a path, minus those the reader keeps."""
    keep = {
        name.strip()
        for name in os.environ.get("ARCHREADER_KEEP_DIRS", "").split(",")
        if name.strip()
    }
    return DEFAULT_SKIP - keep


SKIP = skip_dirs()


def profile():
    """Return the directory of the active curated baseline, or None.

    A baseline is local data, never part of the source tree: it keeps a reviewed
    ``analysis.json`` for one commit, optional metrics and a ``layout.json``.
    ``ARCHREADER_PROFILE`` names its directory (set it to an empty value to disable
    every baseline); otherwise the single directory under ``profiles/`` that has an
    ``analysis.json`` is used.
    """
    if "ARCHREADER_PROFILE" in os.environ:
        named = os.environ["ARCHREADER_PROFILE"].strip()
        return Path(named).expanduser() if named else None
    found = sorted(
        p for p in PROFILES.glob("*") if p.is_dir() and (p / "analysis.json").is_file()
    )
    return found[0] if len(found) == 1 else None


def projects_root():
    """Managed clones, jobs and snapshots. Override with ``ARCHREADER_PROJECTS_DIR``."""
    return Path(os.environ.get("ARCHREADER_PROJECTS_DIR") or STATE / "projects")


def layout_for(tree, baseline=None):
    """Return the baseline's layered layout when a tree carries every marker file.

    ``layout.json`` describes one repository family: the backend root and its layers,
    the frontend source root, the entry file and the marker files that identify it.
    Trees without the markers, and readers without a baseline, use the generic layout.
    """
    baseline = profile() if baseline is None else baseline
    spec = baseline / "layout.json" if baseline else None
    if spec is None or not spec.is_file():
        return None
    layout = json.loads(spec.read_text(encoding="utf8"))
    missing = [
        key
        for key in ("id", "markers", "backend", "entry", "layers", "frontend")
        if key not in layout
    ]
    if missing:
        raise ReaderError(f"layout.json 缺少字段：{', '.join(missing)}")
    return layout if all(p in tree for p in layout["markers"]) else None


def sources(tree, layout, *, include_other=True, skipped=None):
    """Yield the source files of one layout; ``skipped`` collects files dropped per directory name."""
    for path in sorted(tree):
        parts = PurePosixPath(path).parts
        suffix = PurePosixPath(path).suffix
        if layout and (suffix in LANG or not include_other):
            # Keep the curated snapshot's source scope: the backend layers and the frontend root.
            if suffix == ".py":
                if not (
                    path == layout["entry"]
                    or len(parts) >= 3
                    and parts[0] == layout["backend"]
                    and parts[1] in layout["layers"]
                ):
                    continue
                if {"tests", "migrations"}.intersection(parts):
                    continue
            elif suffix in TS and path.startswith(layout["frontend"] + "/"):
                if re.search(
                    r"/(?:__tests__|test|tests|mocks)/|\.(?:d|spec|test)\.[cm]?[jt]sx?$",
                    path,
                ):
                    continue
            else:
                continue
        else:
            if (
                not language(path)
                or SKIP.intersection(parts[:-1])
                or any(p.startswith(".") for p in parts)
                or {
                    "target",
                    "third_party",
                    "third-party",
                    "generated",
                    "coverage",
                }.intersection(parts[:-1])
            ):
                if skipped is not None and language(path):
                    name = next((p for p in parts[:-1] if p in SKIP), None)
                    if name:
                        skipped[name] = skipped.get(name, 0) + 1
                continue
            if re.search(
                r"(?:\.(?:d|spec|test)\.[cm]?[jt]sx?$|\.min\.js$|(?:^|/)test_[^/]*\.py$|_test\.py$)",
                path,
            ):
                continue
        yield path


def package(path, layout):
    parts = path.split("/")
    if not layout or PurePosixPath(path).suffix not in LANG:
        parent = "/".join(parts[:-1])
        return parent or "(root)", parent
    front, back = layout["frontend"].split("/"), layout["backend"].split("/")
    if parts[: len(front)] == front:
        # frontend/src/<area>/<feature>: the feature is the package, the area groups packages.
        area = parts[len(front) + 1] if len(parts) > len(front) + 2 else ""
        layer = parts[len(front)] if len(parts) > len(front) + 1 else "app"
        return ".".join([front[0], *filter(None, (layer, area))]), "/".join(
            filter(None, (*front, layer, area))
        )
    if path == layout["entry"]:
        return PurePosixPath(path).stem, path
    depth = len(back) + 2 if len(parts) >= len(back) + 3 else len(back) + 1
    return ".".join(parts[len(back) : depth]), "/".join(parts[:depth])


def declarations(tree, lines, samples=()):
    rows = []

    def add(node, name):
        last = node.lineno
        if name in samples:
            last = node.end_lineno
            if isinstance(node, ast.ClassDef):
                last = next(
                    (n.lineno - 1 for n in node.body if isinstance(n, NAMED)), last
                )
        rows.append(
            [
                name,
                node.lineno,
                "\n".join(lines[node.lineno - 1 : last]),
                node.end_lineno,
            ]
        )

    for item in tree.body:
        if not isinstance(item, NAMED):
            continue
        add(item, item.name)
        if isinstance(item, ast.ClassDef):
            for method in item.body:
                if isinstance(method, NAMED):
                    add(method, f"{item.name}.{method.name}")
    return rows


def python_index(snapshot, paths, layout, problems, shapes=None):
    modules, canonical = defaultdict(set), {}
    for path in paths:
        parts = list(PurePosixPath(path).with_suffix("").parts)
        if parts[0] == "src" or (layout and parts[0] == layout["backend"]):
            parts = parts[1:]
        canonical[path] = parts
        key = tuple(parts[:-1] if parts[-1] == "__init__" else parts)
        modules[key].add(path)
        modules[
            tuple(PurePosixPath(path).parent.parts)
            if path.endswith("/__init__.py")
            else PurePosixPath(path).with_suffix("").parts
        ].add(path)

    def lookup(parts):
        hits = modules.get(tuple(parts), set())
        return next(iter(hits)) if len(hits) == 1 else None

    def resolve(node, parts):
        if isinstance(node, ast.Import):
            return {lookup(alias.name.split(".")) for alias in node.names} - {None}
        if node.level and node.level >= len(parts):
            return set()
        base = (parts[: -node.level] if node.level else []) + (
            node.module.split(".") if node.module else []
        )
        return {lookup(base + [a.name]) or lookup(base) for a in node.names} - {None}

    declarations_at, counts, sites = {}, {}, []
    samples = frozenset((layout or {}).get("sampleSymbols", ()))
    for path, data in snapshot.contents(paths):
        try:
            encoding, _ = tokenize.detect_encoding(io.BytesIO(data).readline)
            text = data.decode(encoding)
            parsed = ast.parse(text, path)
        except (UnicodeError, SyntaxError, LookupError, ValueError) as exc:
            problems[path] = str(exc).split("\n", 1)[0]
            continue
        if shapes is not None:
            shapes.extend(python_shapes(parsed, path))
        lines = text.splitlines(keepends=True)
        counts[path] = sum(bool(line.strip()) for line in lines)
        declarations_at[path] = declarations(parsed, text.splitlines(), samples)
        # AST column offsets count bytes in UTF-8, independent of the blob encoding.
        utf8 = text.encode()
        offsets = [0]
        for ln in lines:
            offsets.append(offsets[-1] + len(ln.encode()))
        for node in ast.walk(parsed):
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                targets = resolve(node, canonical[path])
                if targets:
                    start = offsets[node.lineno - 1] + node.col_offset
                    end = offsets[node.end_lineno - 1] + node.end_col_offset
                    sites.append(
                        [
                            path,
                            node.lineno,
                            node.col_offset,
                            utf8[start:end].decode(),
                            sorted(targets),
                        ]
                    )
    return declarations_at, counts, sites


def compiler(snapshot, baseline, *, shapes=None):
    baseline_dir = profile()
    layout = layout_for(snapshot.tree, baseline_dir)
    skipped = {}
    paths = list(
        sources(snapshot.tree, layout, include_other=not baseline, skipped=skipped)
    )
    problems = {
        p: "超过单文件 AST 上限 3 MiB"
        for p in paths
        if snapshot.tree[p][1] > 3 * 1024**2
    }
    paths = [p for p in paths if p not in problems]
    symbols, metrics, sites = python_index(
        snapshot, [p for p in paths if p.endswith(".py")], layout, problems, shapes
    )
    ts_paths = [p for p in paths if PurePosixPath(p).suffix in TS]
    workspace = {}
    if ts_paths:
        entries = []
        for p, raw in snapshot.contents(ts_paths):
            try:
                text = raw.decode("utf-8-sig")
            except UnicodeError:
                problems[p] = "源文件不是 UTF-8"
                continue
            entries.append((p, text))
            metrics[p] = sum(bool(ln.strip()) for ln in text.splitlines())
        config_paths = (
            [
                p
                for p, (_, size) in snapshot.tree.items()
                if PurePosixPath(p).name
                in {"package.json", "pnpm-workspace.yaml", "tsconfig.json"}
                and not SKIP.intersection(PurePosixPath(p).parts[:-1])
                and size <= 512_000
            ]
            if not baseline
            else []
        )
        configs = [
            (p, raw.decode("utf-8-sig", errors="replace"))
            for p, raw in snapshot.contents(config_paths)
        ]
        proc = subprocess.run(
            ["node", str(ROOT / "archreader/frontend.cjs")],
            input=json_bytes(
                {
                    "root": layout["frontend"] if layout else "src",
                    "entries": entries,
                    "configs": configs,
                    "legacy": baseline,
                    "reviewShapes": shapes is not None,
                }
            ),
            capture_output=True,
            check=False,
        )
        if proc.returncode:
            raise ReaderError(
                "TypeScript 分析失败。请先在阅读器目录运行 npm ci。\n"
                + proc.stderr.decode(errors="replace")[:750]
            )
        front = json.loads(proc.stdout)
        if shapes is not None:
            shapes.extend(front["shapes"])
        workspace = front["workspacePackages"]
        symbols.update(front["symbols"])
        sites.extend(front["sites"])
        problems.update(front["problems"])
    go_paths = [p for p in paths if p.endswith(".go")]
    if go_paths:
        go_symbols, go_counts, go_sites = go_index(snapshot, go_paths, problems)
        symbols.update(go_symbols)
        metrics.update(go_counts)
        sites.extend(go_sites)
    ast_counts = (
        sum(p.endswith(".py") for p in symbols),
        sum(PurePosixPath(p).suffix in TS for p in symbols),
        sum(p.endswith(".go") for p in symbols),
    )
    other = [
        p
        for p in paths
        if PurePosixPath(p).suffix not in LANG and not p.endswith(".go")
    ]
    for path, raw in snapshot.contents(other):
        try:
            source = raw.decode("utf-8-sig")
            if "\x00" in source:
                raise ValueError
        except ValueError:
            problems[path] = "源码不是 UTF-8 文本"
            continue
        symbols[path] = []  # Physical file, no AST import coverage for this language.
        metrics[path] = sum(bool(line.strip()) for line in source.splitlines())
    if not symbols:
        raise ReaderError("所选提交中没有可读取的受支持语言实现文件")
    metric = "NLOC"
    if baseline and baseline_dir and (baseline_dir / "metrics.json.gz").is_file():
        metrics = json.loads(
            gzip.decompress((baseline_dir / "metrics.json.gz").read_bytes())
        )
        metric = "RLOC"
    packages = {p: package(p, layout) for p in symbols}
    files = [
        [p, metrics.get(p), packages[p][0] if p in packages else "", symbols.get(p, [])]
        for p in sorted(symbols.keys() | metrics.keys())
    ]
    fids = {f[0]: i for i, f in enumerate(files)}
    locations = {name: room for name, room in packages.values()}
    texts, statements, by_pkg = {}, [], defaultdict(list)
    for path, line, _, text, targets in sorted(sites):
        targets = [p for p in targets if p in symbols]
        if not targets:
            continue
        site = len(statements)
        statements.append(
            [
                fids[path],
                line,
                texts.setdefault(text, len(texts)),
                [fids[t] for t in targets],
            ]
        )
        own = packages[path][0]
        for to in {packages[t][0] for t in targets} - {own}:
            by_pkg[own, to].append(site)
    return {
        "files": files,
        "locations": locations,
        "workspacePackages": workspace,
        "texts": list(texts),
        "statements": statements,
        "imports": [[a, b, v] for (a, b), v in sorted(by_pkg.items())],
        "indexed": ast_counts[0],
        "frontendIndexed": ast_counts[1],
        "goIndexed": ast_counts[2],
        "sourceOnly": len(symbols) - sum(ast_counts),
        "metric": metric,
        "issues": problems,
        # Source files dropped because a directory carries an excluded name, largest first.
        "skippedDirs": dict(sorted(skipped.items(), key=lambda item: -item[1])),
        "layout": layout["id"] if layout else "generic",
    }
