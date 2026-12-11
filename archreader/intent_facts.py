"""Deterministic fact extractors for the design-intent layer (inventories, migrations, Git hotspots).

Reads only from Git blobs in ``Snapshot`` (and optional read-only ``git log`` history).
Never executes target repository code, installers, hooks or build commands.
"""

import json
import re
import subprocess
from collections import Counter, defaultdict
from pathlib import PurePosixPath

from .store import ReaderError

_SKIP_DIRS = frozenset(
    {
        "node_modules",
        "vendor",
        "dist",
        "build",
        ".venv",
        "venv",
        "__pycache__",
        "target",
        "third_party",
        "third-party",
        "generated",
        "coverage",
        ".git",
        ".next",
        ".nuxt",
        "out",
    }
)
_MAX_FILE_BYTES = 512_000

_DOC_DIR_NAMES = frozenset({"docs", "doc", "documentation", "guides", "guide"})
_PAGE_EXTS = frozenset({".tsx", ".jsx", ".ts", ".js", ".vue", ".svelte"})
_CODE_EXTS = frozenset(
    {".go", ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".rs", ".java"}
)
_MIGRATION_DIR_HINTS = frozenset({"migrations", "migration", "migrate", "db_migrations"})
_QUERY_DIR_HINTS = frozenset({"queries", "query", "sql", "sqlc"})
_SQL_KEYWORDS = frozenset(
    {
        "constraint",
        "primary",
        "foreign",
        "unique",
        "check",
        "exclude",
        "like",
        "index",
        "key",
        "fulltext",
        "spatial",
    }
)
_CENTRAL_TABLE_HINTS = (
    "queue",
    "task",
    "job",
    "run",
    "event",
    "order",
    "issue",
    "workflow",
    "message",
    "outbox",
    "dispatch",
    "execution",
)


def _is_skipped(path, *, allow_migrations=False, allow_tests=False):
    parts = PurePosixPath(path).parts
    if any(part.startswith(".") for part in parts[:-1]):
        return True
    dirs = set(parts[:-1])
    if _SKIP_DIRS.intersection(dirs):
        return True
    if not allow_migrations and _MIGRATION_DIR_HINTS.intersection(dirs):
        return True
    if not allow_tests and {"tests", "test", "__tests__", "mocks", "testdata"}.intersection(
        dirs
    ):
        return True
    return False


def _decode(raw):
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeError:
        return None
    if "\x00" in text:
        return None
    return text


def _first_nonblank_line(lines):
    for i, ln in enumerate(lines, 1):
        if ln.strip():
            return i
    return 1


def _markdown_title(lines, fallback):
    in_frontmatter = False
    for i, raw in enumerate(lines):
        s = raw.strip()
        if i == 0 and s == "---":
            in_frontmatter = True
            continue
        if in_frontmatter:
            if s == "---":
                in_frontmatter = False
                continue
            if m := re.match(r'^title\s*:\s*["\']?(.+?)["\']?\s*$', s):
                return m[1].strip(), i + 1
            continue
        if m := re.match(r"^#\s+(.+)$", s):
            return m[1].strip(), i + 1
    return fallback, _first_nonblank_line(lines)


# ---------------------------------------------------------------------------
# C1: Feature & entrypoint inventories
# ---------------------------------------------------------------------------


def _extract_docs(snapshot):
    """Extract documentation pages (``.md`` / ``.mdx``) and meta.json indexes."""
    doc_paths = []
    meta_paths = []
    for path, (_, size) in sorted(snapshot.tree.items()):
        if size > _MAX_FILE_BYTES or _is_skipped(path):
            continue
        p = PurePosixPath(path)
        parts_lower = [part.lower() for part in p.parts[:-1]]
        if p.name == "meta.json" and _DOC_DIR_NAMES.intersection(parts_lower):
            meta_paths.append(path)
        elif p.suffix.lower() in (".md", ".mdx"):
            if _DOC_DIR_NAMES.intersection(parts_lower):
                doc_paths.append(path)
    # Fallback to top-level / secondary markdown files if no dedicated docs/ tree exists.
    if not doc_paths:
        for path, (_, size) in sorted(snapshot.tree.items()):
            if size > _MAX_FILE_BYTES or _is_skipped(path):
                continue
            p = PurePosixPath(path)
            if p.suffix.lower() in (".md", ".mdx") and len(p.parts) <= 2:
                doc_paths.append(path)

    items = []
    for path, raw in snapshot.contents(doc_paths):
        text = _decode(raw)
        if text is None:
            continue
        lines = text.splitlines()
        stem = PurePosixPath(path).stem
        if stem.lower() in ("index", "readme") and len(PurePosixPath(path).parts) > 1:
            fallback = PurePosixPath(path).parent.name
        else:
            fallback = stem
        title, line = _markdown_title(lines, fallback)
        items.append({"name": title, "slug": fallback, "path": path, "line": line})

    # Record meta.json files as primary source path when present.
    source_file = meta_paths[0] if meta_paths else (
        str(PurePosixPath(doc_paths[0]).parent) + "/" if doc_paths else ""
    )
    return {"items": items, "file": source_file, "meta": meta_paths}


def _extract_nav(snapshot):
    """Extract sidebar / navigation config items."""
    candidates = []
    for path, (_, size) in sorted(snapshot.tree.items()):
        if size > _MAX_FILE_BYTES or _is_skipped(path):
            continue
        p = PurePosixPath(path)
        if p.suffix.lower() not in (".ts", ".tsx", ".js", ".jsx", ".json"):
            continue
        low = p.name.lower()
        if re.search(r"(?:^|[._-])(spaces|sidebar|nav|navigation|menu|tabs)(?:[._-]|$)", low):
            candidates.append(path)

    items = []
    seen = set()
    # Match structured entries like { id: 'issues', label: 'Issues' } or { path: '/tasks', title: '...' }
    obj_re = re.compile(
        r"""\{[^{}\n]{0,240}?\b(?:label|title|name|text)\s*:\s*['"]([^'"\n]{1,80})['"][^{}\n]{0,240}?\}"""
    )
    id_re = re.compile(r"""\b(?:id|key|path|href|to|slug)\s*:\s*['"]([^'"\n]{1,80})['"]""")
    path_entry_re = re.compile(
        r"""^\s*['"]?([a-zA-Z0-9_-]{2,40})['"]?\s*:\s*['"](/[a-zA-Z0-9_/:.-]{1,80})['"]"""
    )
    for path, raw in snapshot.contents(candidates):
        text = _decode(raw)
        if text is None:
            continue
        lines = text.splitlines()
        if path.endswith(".json"):
            try:
                data = json.loads(text)
            except ValueError:
                continue
            pages = data.get("pages") if isinstance(data, dict) else None
            if isinstance(pages, list):
                for entry in pages:
                    if isinstance(entry, str) and not entry.startswith("---"):
                        key = (path, entry)
                        if key not in seen:
                            seen.add(key)
                            items.append({"name": entry, "path": path, "line": 1})
            continue
        for lineno, line in enumerate(lines, 1):
            for m in obj_re.finditer(line):
                label = m[1].strip()
                if not label or label.startswith("http"):
                    continue
                id_m = id_re.search(m[0])
                slug = id_m[1] if id_m else label
                key = (path, label)
                if key not in seen:
                    seen.add(key)
                    items.append({"name": label, "slug": slug, "path": path, "line": lineno})
            if not obj_re.search(line):
                pm = path_entry_re.match(line)
                if pm:
                    key = (path, pm[1])
                    if key not in seen:
                        seen.add(key)
                        items.append(
                            {"name": pm[1], "slug": pm[2], "path": path, "line": lineno}
                        )
    source_file = candidates[0] if candidates else ""
    return {"items": items, "file": source_file}


def _extract_pages(snapshot):
    """Extract frontend pages / view modules."""
    items = []
    seen = set()
    roots = Counter()
    for path, (_, size) in sorted(snapshot.tree.items()):
        if size > _MAX_FILE_BYTES or _is_skipped(path):
            continue
        p = PurePosixPath(path)
        if p.suffix.lower() not in _PAGE_EXTS:
            continue
        if re.search(r"\.(?:test|spec|stories|d)\.[cm]?[jt]sx?$", p.name):
            continue
        parts = p.parts
        low_parts = [x.lower() for x in parts]
        name = None
        root = None
        # Next.js App Router: .../app/<route>/page.tsx
        if p.stem == "page" and "app" in low_parts[:-1]:
            idx = low_parts.index("app")
            route_parts = [
                seg for seg in parts[idx + 1 : -1] if not (seg.startswith("(") and seg.endswith(")"))
            ]
            name = "/" + "/".join(route_parts) if route_parts else "/"
            root = "/".join(parts[: idx + 1]) + "/"
        # views/ or pages/ directories (skip internal helper subdirs like components/hooks/utils)
        elif any(d in low_parts[:-1] for d in ("views", "pages")):
            idx = next(i for i, d in enumerate(low_parts[:-1]) if d in ("views", "pages"))
            rel = parts[idx + 1 :]
            low_rel = [x.lower() for x in rel[:-1]]
            if {"components", "component", "hooks", "utils", "lib", "types", "styles", "helpers", "constants", "store", "stores"}.intersection(low_rel):
                # Still register the top-level feature folder once if under views/<feature>/components/...
                if len(rel) >= 2:
                    name = rel[0]
                    root = "/".join(parts[: idx + 1]) + "/"
                else:
                    continue
            elif p.stem.lower() in ("index", "_app", "_document", "layout"):
                if len(rel) >= 2:
                    name = "/".join(rel[:-1])
                else:
                    continue
            elif len(rel) >= 2 and not p.stem.endswith(("Page", "View")):
                name = rel[0]
            else:
                name = "/".join((*rel[:-1], p.stem))
            root = "/".join(parts[: idx + 1]) + "/"
        # Single-page view modules like web/*-view.js
        elif p.stem.endswith("-view"):
            name = p.stem
            root = "/".join(parts[:-1]) + "/" if len(parts) > 1 else ""
        if name and name not in seen:
            seen.add(name)
            roots[root] += 1
            items.append({"name": name, "path": path, "line": 1})
    # Resolve first non-blank line for each matched page file.
    if items:
        by_path = {it["path"]: it for it in items}
        for path, raw in snapshot.contents(list(by_path)):
            text = _decode(raw)
            if text is not None:
                by_path[path]["line"] = _first_nonblank_line(text.splitlines())
    top_root = roots.most_common(1)[0][0] if roots else ""
    return {"items": items, "file": top_root}


def _extract_cli(snapshot):
    """Extract CLI subcommand registrations across Go, Python, TS/JS and Rust."""
    candidates = []
    for path, (_, size) in sorted(snapshot.tree.items()):
        if size > _MAX_FILE_BYTES or _is_skipped(path):
            continue
        p = PurePosixPath(path)
        if p.suffix.lower() not in (".go", ".py", ".ts", ".js", ".mjs", ".cjs", ".rs"):
            continue
        candidates.append(path)

    items = []
    seen = set()
    files_seen = Counter()
    # Patterns per language
    go_cobra_use = re.compile(r"""\bUse\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_-]*)""")
    go_urfave = re.compile(r'&(?:cli\.)?Command\s*\{[^}]*\bName\s*:\s*"([a-zA-Z0-9][a-zA-Z0-9_-]*)"')
    go_flagset = re.compile(r'flag\.NewFlagSet\(\s*"([a-zA-Z0-9][a-zA-Z0-9_-]*)"')
    py_parser = re.compile(r"""\badd_parser\(\s*['"]([a-zA-Z0-9][a-zA-Z0-9_-]*)['"]""")
    py_click = re.compile(
        r"""@\w+\.command\(\s*(?:name\s*=\s*)?['"]([a-zA-Z0-9][a-zA-Z0-9_-]*)['"]"""
    )
    py_sys_cmd = re.compile(r"""sys\.argv\[1:2\]\s*==\s*\[\s*['"]([a-zA-Z0-9][a-zA-Z0-9_-]*)['"]\s*\]""")
    py_tuple_cmd = re.compile(
        r"""\(\s*['"]([a-zA-Z0-9][a-zA-Z0-9_-]{1,30})['"]\s*,\s*['"][^'"]+['"]\s*\)"""
    )
    js_cmd = re.compile(r"""\.command\(\s*['"]([a-zA-Z0-9][a-zA-Z0-9_-]*)""")
    rs_cmd = re.compile(r"""Command::new\(\s*"([a-zA-Z0-9][a-zA-Z0-9_-]*)"\s*\)""")

    for path, raw in snapshot.contents(candidates):
        text = _decode(raw)
        if text is None:
            continue
        suffix = PurePosixPath(path).suffix.lower()
        # Fast pre-check so non-CLI source files skip per-line regex matching.
        if suffix == ".go":
            has_cobra = "cobra.Command" in text or "AddCommand" in text
            has_urfave = "cli.Command" in text
            has_flag = "NewFlagSet(" in text
            if not (has_cobra or has_urfave or has_flag):
                continue
        elif suffix == ".py":
            if "add_parser(" not in text and ".command(" not in text and "sys.argv" not in text:
                continue
        elif suffix in (".ts", ".js", ".mjs", ".cjs"):
            if ".command(" not in text or not any(
                k in text or k in path.lower()
                for k in ("commander", "yargs", "cac", "oclif", "program.command", "/cli", "/cmd", "/bin")
            ):
                continue
        elif suffix == ".rs":
            if "Command::new(" not in text:
                continue
        lines = text.splitlines()
        has_add_parser = "add_parser(" in text
        for lineno, line in enumerate(lines, 1):
            stripped = line.strip()
            if not stripped or stripped.startswith(("//", "#", "/*", "*")):
                continue
            found = []
            if suffix == ".go":
                if has_cobra:
                    for m in go_cobra_use.finditer(line):
                        found.append(m[1])
                if has_urfave:
                    for m in go_urfave.finditer(line):
                        found.append(m[1])
                if has_flag:
                    for m in go_flagset.finditer(line):
                        found.append(m[1])
            elif suffix == ".py":
                for m in py_parser.finditer(line):
                    found.append(m[1])
                for m in py_click.finditer(line):
                    found.append(m[1])
                for m in py_sys_cmd.finditer(line):
                    found.append(m[1])
                # Handle loops like: for name, help_text in [("build", ...), ("analyze", ...)]
                if has_add_parser and "for " not in line:
                    for m in py_tuple_cmd.finditer(line):
                        if any(
                            "add_parser(" in lines[k]
                            for k in range(max(0, lineno - 1), min(len(lines), lineno + 12))
                        ):
                            found.append(m[1])
            elif suffix in (".ts", ".js", ".mjs", ".cjs"):
                for m in js_cmd.finditer(line):
                    found.append(m[1])
            elif suffix == ".rs":
                for m in rs_cmd.finditer(line):
                    found.append(m[1])
            for name in found:
                key = (name, path)
                if key not in seen:
                    seen.add(key)
                    files_seen[path] += 1
                    items.append({"name": name, "path": path, "line": lineno})
    top_file = files_seen.most_common(1)[0][0] if files_seen else ""
    return {"items": items, "file": top_file}


def _route_group(pattern):
    parts = [
        seg
        for seg in pattern.split("/")
        if seg and not seg.startswith((":", "{", "<")) and seg not in ("api", "v1", "v2", "v3")
    ]
    return "/" + parts[0] if parts else "/"


def _extract_routes(snapshot):
    """Extract HTTP route registrations across Go, Python and TS/JS."""
    candidates = []
    for path, (_, size) in sorted(snapshot.tree.items()):
        if size > _MAX_FILE_BYTES or _is_skipped(path):
            continue
        p = PurePosixPath(path)
        if p.suffix.lower() in (".go", ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"):
            candidates.append(path)

    items = []
    seen = set()
    files_seen = Counter()

    go_method_re = re.compile(
        r'\b\w+\.(Get|Post|Put|Patch|Delete|Head|Options|Handle|HandleFunc|GET|POST|PUT|PATCH|DELETE|Any)\(\s*"(/[^"\n]*)"(?:\s*,\s*([A-Za-z0-9_.*]+))?'
    )
    go_route_re = re.compile(r'\b\w+\.(?:Route|Group)\(\s*"(/[^"\n]*)"')
    py_deco_re = re.compile(
        r"""@\w+\.(get|post|put|patch|delete|route|api_route)\(\s*['"](/[^'"\n]*)['"]"""
    )
    py_django_re = re.compile(
        r"""\b(?:re_)?path\(\s*r?['"]([^'"\n]+)['"]\s*,\s*([A-Za-z0-9_.]+)"""
    )
    py_http_match = re.compile(
        r"""(?:path\s*==|re\.fullmatch\()\s*(?:API|BASE)\s*\+\s*r?['"]([^'"\n]+)['"]"""
    )
    js_route_re = re.compile(
        r"""\b(?:app|router|server|fastify|hono)\.(get|post|put|patch|delete|all)\(\s*['"](/[^'"\n]*)['"]"""
    )

    for path, raw in snapshot.contents(candidates):
        text = _decode(raw)
        if text is None:
            continue
        p = PurePosixPath(path)
        suffix = p.suffix.lower()
        lines = text.splitlines()

        # Next.js App Router API routes: .../api/<...>/route.ts
        if p.stem == "route" and suffix in (".ts", ".js") and "api" in p.parts:
            idx = p.parts.index("api")
            pattern = "/" + "/".join(p.parts[idx:-1])
            methods = re.findall(
                r"""export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b""", text
            )
            for method in methods or ["ANY"]:
                key = (method, pattern, path)
                if key not in seen:
                    seen.add(key)
                    files_seen[path] += 1
                    lineno = next(
                        (i for i, ln in enumerate(lines, 1) if f"function {method}" in ln),
                        _first_nonblank_line(lines),
                    )
                    items.append(
                        {
                            "method": method,
                            "pattern": pattern,
                            "group": _route_group(pattern),
                            "handler": method,
                            "name": f"{method} {pattern}",
                            "path": path,
                            "line": lineno,
                        }
                    )

        if suffix == ".go":
            # Track nested r.Route("/prefix", func(...) { ... }) scopes via brace depth.
            prefix_stack = []
            depth = 0
            for lineno, line in enumerate(lines, 1):
                stripped = line.strip()
                if not stripped or stripped.startswith("//"):
                    continue
                if rm := go_route_re.search(line):
                    prefix_stack.append((depth, rm[1]))
                if mm := go_method_re.search(line):
                    method = mm[1].upper()
                    if method in ("HANDLE", "HANDLEFUNC", "ANY"):
                        method = "ANY"
                    sub = mm[2]
                    prefix = "".join(p_seg.rstrip("/") for _, p_seg in prefix_stack)
                    full = (prefix + ("/" + sub.lstrip("/") if sub != "/" else "")) or "/"
                    handler = mm[3] or ""
                    key = (method, full, path, lineno)
                    if key not in seen:
                        seen.add(key)
                        files_seen[path] += 1
                        items.append(
                            {
                                "method": method,
                                "pattern": full,
                                "group": _route_group(full),
                                "handler": handler,
                                "name": f"{method} {full}",
                                "path": path,
                                "line": lineno,
                            }
                        )
                depth += line.count("{") - line.count("}")
                while prefix_stack and depth <= prefix_stack[-1][0]:
                    prefix_stack.pop()
        elif suffix == ".py":
            for lineno, line in enumerate(lines, 1):
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if dm := py_deco_re.search(line):
                    method = dm[1].upper()
                    if method in ("ROUTE", "API_ROUTE"):
                        method = "ANY"
                    pattern = dm[2]
                    handler = ""
                    for look in range(lineno, min(len(lines), lineno + 4)):
                        if fn := re.match(r"^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)", lines[look]):
                            handler = fn[1]
                            break
                    key = (method, pattern, path, lineno)
                    if key not in seen:
                        seen.add(key)
                        files_seen[path] += 1
                        items.append(
                            {
                                "method": method,
                                "pattern": pattern,
                                "group": _route_group(pattern),
                                "handler": handler,
                                "name": f"{method} {pattern}",
                                "path": path,
                                "line": lineno,
                            }
                        )
                elif djm := py_django_re.search(line):
                    pattern = "/" + djm[1].lstrip("/")
                    key = ("ANY", pattern, path, lineno)
                    if key not in seen:
                        seen.add(key)
                        files_seen[path] += 1
                        items.append(
                            {
                                "method": "ANY",
                                "pattern": pattern,
                                "group": _route_group(pattern),
                                "handler": djm[2],
                                "name": f"ANY {pattern}",
                                "path": path,
                                "line": lineno,
                            }
                        )
                elif hm := py_http_match.search(line):
                    pattern = "/" + hm[1].lstrip("/")
                    key = ("HTTP", pattern, path, lineno)
                    if key not in seen:
                        seen.add(key)
                        files_seen[path] += 1
                        items.append(
                            {
                                "method": "HTTP",
                                "pattern": pattern,
                                "group": _route_group(pattern),
                                "handler": "",
                                "name": pattern,
                                "path": path,
                                "line": lineno,
                            }
                        )
        elif suffix in (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"):
            for lineno, line in enumerate(lines, 1):
                stripped = line.strip()
                if not stripped or stripped.startswith("//"):
                    continue
                if jm := js_route_re.search(line):
                    method = jm[1].upper()
                    pattern = jm[2]
                    key = (method, pattern, path, lineno)
                    if key not in seen:
                        seen.add(key)
                        files_seen[path] += 1
                        items.append(
                            {
                                "method": method,
                                "pattern": pattern,
                                "group": _route_group(pattern),
                                "handler": "",
                                "name": f"{method} {pattern}",
                                "path": path,
                                "line": lineno,
                            }
                        )

    groups = defaultdict(list)
    for it in items:
        groups[it["group"]].append(it)
    group_rows = [
        {
            "name": grp,
            "count": len(rows),
            "routes": [r["name"] for r in rows[:8]],
            "path": rows[0]["path"],
            "line": rows[0]["line"],
        }
        for grp, rows in sorted(groups.items(), key=lambda kv: (-len(kv[1]), kv[0]))
    ]
    top_file = files_seen.most_common(1)[0][0] if files_seen else ""
    return {"items": items, "groups": group_rows, "file": top_file}


def _clean_sql_ident(name):
    return name.strip().strip('"').strip("`").strip("[]").split(".")[-1].lower()


def _extract_sql_writes(snapshot):
    """Extract SQL query names and the tables they write (INSERT / UPDATE / DELETE)."""
    sql_files = []
    for path, (_, size) in sorted(snapshot.tree.items()):
        if size > _MAX_FILE_BYTES or _is_skipped(path, allow_migrations=False):
            continue
        p = PurePosixPath(path)
        if p.suffix.lower() == ".sql":
            sql_files.append(path)

    writes = []
    by_table = Counter()
    name_tag = re.compile(r"^\s*--\s*name\s*:\s*([A-Za-z0-9_]+)\s*(?::\w+)?")
    write_re = re.compile(
        r"""\b(INSERT\s+INTO|UPDATE(?:\s+ONLY)?|DELETE\s+FROM)\s+(?:ONLY\s+)?([A-Za-z0-9_."`\[\]]+)""",
        re.IGNORECASE,
    )

    for path, raw in snapshot.contents(sql_files):
        text = _decode(raw)
        if text is None:
            continue
        lines = text.splitlines()
        current_query = None
        current_query_line = None
        for lineno, line in enumerate(lines, 1):
            if nm := name_tag.match(line):
                current_query = nm[1]
                current_query_line = lineno
                continue
            code = line.split("--", 1)[0]
            if not code.strip():
                continue
            for wm in write_re.finditer(code):
                op = wm[1].split()[0].upper()
                table = _clean_sql_ident(wm[2])
                if not table or table in _SQL_KEYWORDS:
                    continue
                qname = current_query or f"{PurePosixPath(path).stem}:{lineno}"
                by_table[table] += 1
                writes.append(
                    {
                        "name": qname,
                        "query": qname,
                        "op": op,
                        "table": table,
                        "path": path,
                        "line": current_query_line or lineno,
                        "writeLine": lineno,
                    }
                )
            if ";" in code:
                current_query = None
                current_query_line = None

    # Identify central tables: prioritized by hint words & multi-write count.
    ranked_tables = sorted(
        by_table.items(),
        key=lambda kv: (
            not any(hint in kv[0] for hint in _CENTRAL_TABLE_HINTS),
            -kv[1],
            kv[0],
        ),
    )
    central_table = ranked_tables[0][0] if ranked_tables else None
    source_file = (
        str(PurePosixPath(sql_files[0]).parent) + "/*.sql" if sql_files else ""
    )
    return {
        "items": writes,
        "byTable": dict(ranked_tables),
        "centralTable": central_table,
        "file": source_file,
    }


def _extract_background(snapshot):
    """Extract timers, cron jobs, schedulers and event subscriptions."""
    candidates = []
    for path, (_, size) in sorted(snapshot.tree.items()):
        if size > _MAX_FILE_BYTES or _is_skipped(path):
            continue
        if PurePosixPath(path).suffix.lower() in (".go", ".py", ".ts", ".js", ".rs"):
            candidates.append(path)

    pat = re.compile(
        r"""\b(time\.NewTicker|time\.AfterFunc|cron\.New|AddFunc|setInterval|schedule\.every|Subscribe|RegisterListener|ListenAndServe|OnEvent)\s*\("""
    )
    items = []
    seen = set()
    files_seen = Counter()
    for path, raw in snapshot.contents(candidates):
        text = _decode(raw)
        if text is None:
            continue
        for lineno, line in enumerate(text.splitlines(), 1):
            s = line.strip()
            if not s or s.startswith(("//", "#", "/*", "*")):
                continue
            if m := pat.search(line):
                key = (path, lineno)
                if key not in seen:
                    seen.add(key)
                    files_seen[path] += 1
                    items.append(
                        {
                            "name": f"{m[1]} ({PurePosixPath(path).name}:L{lineno})",
                            "kind": m[1],
                            "path": path,
                            "line": lineno,
                        }
                    )
    top_file = files_seen.most_common(1)[0][0] if files_seen else ""
    return {"items": items[:120], "file": top_file}


def _extract_test_specs(snapshot):
    """Extract test file names and test case names as behavior specifications (4.2 step 3)."""
    test_files = []
    for path, (_, size) in sorted(snapshot.tree.items()):
        if size > _MAX_FILE_BYTES or _is_skipped(path, allow_tests=True):
            continue
        name = PurePosixPath(path).name
        if re.search(
            r"(?:_test\.go$|^test_[^/]*\.py$|_test\.py$|\.(?:test|spec)\.[cm]?[jt]sx?$)",
            name,
        ):
            test_files.append(path)

    items = []
    go_test = re.compile(r"^func\s+(Test[A-Z]\w*)\s*\(")
    py_test = re.compile(r"^\s*(?:async\s+)?def\s+(test_\w+)\s*\(")
    js_test = re.compile(r"""^\s*(?:test|it)\(\s*['"]([^'"\n]{2,120})['"]""")
    for path, raw in snapshot.contents(test_files):
        text = _decode(raw)
        if text is None:
            continue
        cases = []
        for lineno, line in enumerate(text.splitlines(), 1):
            if path.endswith(".go") and (m := go_test.match(line)):
                cases.append({"name": m[1], "line": lineno})
            elif path.endswith(".py") and (m := py_test.match(line)):
                cases.append({"name": m[1], "line": lineno})
            elif m := js_test.match(line):
                cases.append({"name": m[1], "line": lineno})
        items.append(
            {
                "name": PurePosixPath(path).stem,
                "path": path,
                "line": cases[0]["line"] if cases else 1,
                "cases": cases[:20],
            }
        )
    return {"items": items, "file": test_files[0] if test_files else ""}


def extract_extra_symbols(snapshot):
    """Read-only declaration & import extraction for Rust and Java (supplementing Python/TS/Go)."""
    extra_files = []
    for path, (_, size) in sorted(snapshot.tree.items()):
        if size > _MAX_FILE_BYTES or _is_skipped(path):
            continue
        if PurePosixPath(path).suffix.lower() in (".rs", ".java"):
            extra_files.append(path)

    symbols = {}
    imports = {}
    rs_decl = re.compile(
        r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(struct|enum|trait|fn|type)\s+([A-Za-z_]\w*)"
    )
    rs_use = re.compile(r"^\s*(?:pub\s+)?use\s+([^;\n]+);")
    java_decl = re.compile(
        r"^\s*(?:public|protected|private)?\s*(?:abstract|final|static|sealed)?\s*(class|interface|enum|record)\s+([A-Za-z_]\w*)"
    )
    java_imp = re.compile(r"^\s*import\s+(?:static\s+)?([A-Za-z0-9_.*]+)\s*;")

    for path, raw in snapshot.contents(extra_files):
        text = _decode(raw)
        if text is None:
            continue
        decls = []
        imps = []
        is_rs = path.endswith(".rs")
        for lineno, line in enumerate(text.splitlines(), 1):
            if is_rs:
                if m := rs_decl.match(line):
                    decls.append([m[2], lineno, line.strip()[:240], lineno])
                elif m := rs_use.match(line):
                    imps.append({"line": lineno, "target": m[1].strip()})
            else:
                if m := java_decl.match(line):
                    decls.append([m[2], lineno, line.strip()[:240], lineno])
                elif m := java_imp.match(line):
                    imps.append({"line": lineno, "target": m[1].strip()})
        if decls:
            symbols[path] = decls
        if imps:
            imports[path] = imps
    return {"symbols": symbols, "imports": imports}


def extract_inventories(snapshot, facts=None):
    """Extract countable feature & entrypoint inventories from ``snapshot`` (COMPREHENSION 3.3 & 4.1)."""
    docs = _extract_docs(snapshot)
    nav = _extract_nav(snapshot)
    pages = _extract_pages(snapshot)
    cli = _extract_cli(snapshot)
    routes = _extract_routes(snapshot)
    sql = _extract_sql_writes(snapshot)
    background = _extract_background(snapshot)
    tests = _extract_test_specs(snapshot)

    # Exported public API entries from indexed facts (helpful for libraries / infrastructure repos).
    api_items = []
    if facts:
        for path, _, pkg, syms in facts.get("files", []):
            if not pkg or not syms or path.endswith("_test.go"):
                continue
            for sym_name, start_line, _, _ in syms:
                if "." in sym_name:
                    continue
                if path.endswith(".go") and not sym_name[0].isupper():
                    continue
                if path.endswith(".py") and sym_name.startswith("_"):
                    continue
                api_items.append(
                    {"name": f"{pkg}.{sym_name}", "sym": sym_name, "pkg": pkg, "path": path, "line": start_line}
                )

    sources = []
    missing = []

    def register(sid, name, short, count_text, file_hint, raw_items, absent_reason):
        if raw_items:
            sources.append(
                {
                    "id": sid,
                    "name": name,
                    "short": short,
                    "count": count_text,
                    "file": file_hint or sid,
                    "total": len(raw_items),
                    "items": raw_items,
                }
            )
        else:
            missing.append({"id": sid, "name": name, "reason": absent_reason})

    register(
        "docs",
        "文档目录",
        "文档",
        f"{len(docs['items'])} 页",
        docs["file"],
        docs["items"],
        "仓库中没有独立的文档目录或 Markdown 页面",
    )
    register(
        "nav",
        "导航与侧栏",
        "侧栏",
        f"{len(nav['items'])} 项",
        nav["file"],
        nav["items"],
        "未检测到独立的侧栏或导航配置文件",
    )
    register(
        "pages",
        "页面目录",
        "页面",
        f"{len(pages['items'])} 个",
        pages["file"],
        pages["items"],
        "未检测到前端页面或视图目录",
    )
    register(
        "cli",
        "命令行子命令",
        "命令",
        f"{len(cli['items'])} 个",
        cli["file"],
        cli["items"],
        "未检测到 CLI 子命令注册",
    )
    route_groups = routes["groups"]
    route_count = (
        f"{len(routes['items'])} 条，{len(route_groups)} 组"
        if route_groups
        else f"{len(routes['items'])} 条"
    )
    register(
        "routes",
        "HTTP 路由表",
        "路由",
        route_count,
        routes["file"],
        route_groups if route_groups else routes["items"],
        "未检测到 HTTP 路由注册",
    )
    register(
        "sql",
        "SQL 写入入口",
        "写入",
        f"{len(sql['items'])} 条（{len(sql['byTable'])} 张表）",
        sql["file"],
        sql["items"],
        "未检测到独立 SQL 查询写入语句",
    )
    register(
        "background",
        "后台与事件入口",
        "后台",
        f"{len(background['items'])} 处",
        background["file"],
        background["items"],
        "未检测到定时器、调度器或事件订阅入口",
    )

    # For infrastructure / library repos with few business entries, surface exported APIs & test specs.
    if not any(s["id"] in ("pages", "routes", "sql") for s in sources):
        register(
            "api",
            "公开导出符号",
            "接口",
            f"{len(api_items)} 个",
            api_items[0]["path"] if api_items else "",
            api_items[:120],
            "未索引到公开导出符号",
        )
        register(
            "tests",
            "测试规格文件",
            "测试",
            f"{len(tests['items'])} 个",
            tests["file"],
            tests["items"][:80],
            "未检测到测试文件",
        )

    return {
        "sources": sources,
        "missing": missing,
        "raw": {
            "docs": docs,
            "nav": nav,
            "pages": pages,
            "cli": cli,
            "routes": routes,
            "sql": sql,
            "background": background,
            "tests": tests,
        },
        "totalItems": sum(s["total"] for s in sources),
    }


# ---------------------------------------------------------------------------
# C2: SQL migration replay
# ---------------------------------------------------------------------------


def _migration_sort_key(path):
    name = PurePosixPath(path).name
    m = re.match(r"^(?:[vV])?(\d+)", name)
    return (0, int(m[1]), path) if m else (1, 0, path)


def _find_migration_files(snapshot):
    mig = []
    schema_fallback = []
    for path, (_, size) in sorted(snapshot.tree.items()):
        if size > _MAX_FILE_BYTES:
            continue
        p = PurePosixPath(path)
        if p.suffix.lower() != ".sql":
            continue
        parts_low = [x.lower() for x in p.parts[:-1]]
        if _SKIP_DIRS.intersection(parts_low):
            continue
        name_low = p.name.lower()
        if name_low.endswith(".down.sql") or "rollback" in name_low or ".down." in name_low:
            continue
        if _MIGRATION_DIR_HINTS.intersection(parts_low):
            mig.append(path)
        elif "schema" in name_low or "schema" in parts_low:
            schema_fallback.append(path)
    chosen = mig if mig else schema_fallback
    chosen.sort(key=_migration_sort_key)
    return chosen


def _strip_sql_comments_preserve_lines(text):
    """Return ``(cleaned_text, comments_by_line)`` preserving exact 1-based line numbers."""
    out = []
    comments = {}
    i = 0
    n = len(text)
    lineno = 1
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if ch == "\n":
            out.append("\n")
            lineno += 1
            i += 1
        elif ch == "-" and nxt == "-":
            start = i + 2
            while i < n and text[i] != "\n":
                out.append(" ")
                i += 1
            body = text[start:i].strip()
            if body:
                comments[lineno] = body
        elif ch == "/" and nxt == "*":
            start = i + 2
            start_line = lineno
            out.append("  ")
            i += 2
            while i < n:
                if text[i] == "*" and i + 1 < n and text[i + 1] == "/":
                    body = text[start:i].strip()
                    if body:
                        comments[start_line] = re.sub(r"\s+", " ", body)[:300]
                    out.append("  ")
                    i += 2
                    break
                if text[i] == "\n":
                    out.append("\n")
                    lineno += 1
                else:
                    out.append(" ")
                i += 1
        elif ch == "'":
            out.append("'")
            i += 1
            while i < n:
                c = text[i]
                if c == "'" and i + 1 < n and text[i + 1] == "'":
                    out.append("''")
                    i += 2
                    continue
                if c == "\n":
                    out.append("\n")
                    lineno += 1
                else:
                    out.append(" " if c == ";" else c)
                i += 1
                if c == "'":
                    break
        else:
            out.append(ch)
            i += 1
    return "".join(out), comments


def _split_sql_statements(cleaned):
    """Split cleaned SQL on top-level semicolons, returning ``[(stmt_text, start_line)]``."""
    stmts = []
    buf = []
    lineno = 1
    start_line = None
    paren = 0
    in_quote = False
    i = 0
    n = len(cleaned)
    while i < n:
        ch = cleaned[i]
        if ch == "\n":
            lineno += 1
        if in_quote:
            buf.append(ch)
            if ch == "'":
                if i + 1 < n and cleaned[i + 1] == "'":
                    buf.append("'")
                    i += 2
                    continue
                in_quote = False
            i += 1
            continue
        if ch == "'":
            if start_line is None:
                start_line = lineno
            in_quote = True
            buf.append(ch)
        elif ch == "(":
            if start_line is None:
                start_line = lineno
            paren += 1
            buf.append(ch)
        elif ch == ")":
            paren = max(0, paren - 1)
            buf.append(ch)
        elif ch == ";" and paren == 0:
            text = "".join(buf).strip()
            if text:
                stmts.append((text, start_line or lineno))
            buf = []
            start_line = None
        else:
            if not ch.isspace() and start_line is None:
                start_line = lineno
            buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        stmts.append((tail, start_line or lineno))
    return stmts


def _split_top_level_commas(body, base_line):
    """Split a parenthesized SQL block on depth-0 commas, tracking 1-based line numbers."""
    parts = []
    buf = []
    depth = 0
    in_quote = False
    line = base_line
    item_line = None
    i = 0
    n = len(body)
    while i < n:
        ch = body[i]
        if ch == "\n":
            line += 1
        if in_quote:
            buf.append(ch)
            if ch == "'":
                if i + 1 < n and body[i + 1] == "'":
                    buf.append("'")
                    i += 2
                    continue
                in_quote = False
            i += 1
            continue
        if ch == "'":
            if item_line is None:
                item_line = line
            in_quote = True
            buf.append(ch)
        elif ch == "(":
            if item_line is None:
                item_line = line
            depth += 1
            buf.append(ch)
        elif ch == ")":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == "," and depth == 0:
            text = "".join(buf).strip()
            if text:
                parts.append((text, item_line or line))
            buf = []
            item_line = None
        else:
            if not ch.isspace() and item_line is None:
                item_line = line
            buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        parts.append((tail, item_line or line))
    return parts


def _preceding_comment(comments, line):
    found = []
    for k in range(max(1, line - 4), line):
        if k in comments:
            found.append(comments[k])
    return " ".join(found)[:300] if found else ""


def _parse_references(clause):
    m = re.search(
        r"""\bREFERENCES\s+([A-Za-z0-9_."`\[\]]+)\s*(?:\(\s*([^)]+?)\s*\))?""",
        clause,
        re.IGNORECASE,
    )
    if not m:
        return None
    target_table = _clean_sql_ident(m[1])
    target_col = _clean_sql_ident(m[2].split(",")[0]) if m[2] else "id"
    return target_table, target_col


def _parse_column_def(clause):
    """Parse ``col_name col_type ...`` returning ``(name, col_type)`` or ``None``."""
    m = re.match(r"""^([A-Za-z0-9_"`\[\]]+)\s+(.+)$""", clause, re.DOTALL)
    if not m:
        return None
    col_name = _clean_sql_ident(m[1])
    if not col_name or col_name in _SQL_KEYWORDS:
        return None
    rest = re.sub(r"\s+", " ", m[2]).strip()
    # Extract the data type before constraint keywords.
    stop = re.search(
        r"\b(?:NOT\s+NULL|NULL|DEFAULT|PRIMARY\s+KEY|UNIQUE|CHECK|REFERENCES|GENERATED|CONSTRAINT|COLLATE)\b",
        rest,
        re.IGNORECASE,
    )
    col_type = (rest[: stop.start()] if stop else rest).strip().rstrip(",")
    return col_name, col_type[:80]


def replay_migrations(snapshot):
    """Replay SQL migrations in order to recover current tables, columns and foreign keys."""
    files = _find_migration_files(snapshot)
    tables = {}  # name -> dict

    create_re = re.compile(
        r"""^CREATE\s+(?:UNLOGGED\s+|TEMP\s+|TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`\[\]]+)\s*\(""",
        re.IGNORECASE,
    )
    drop_table_re = re.compile(
        r"""^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_."`\[\]]+)""",
        re.IGNORECASE,
    )
    alter_re = re.compile(
        r"""^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([A-Za-z0-9_."`\[\]]+)\s+(.+)$""",
        re.IGNORECASE | re.DOTALL,
    )
    table_fk_re = re.compile(
        r"""^(?:CONSTRAINT\s+([A-Za-z0-9_"`\[\]]+)\s+)?FOREIGN\s+KEY\s*\(\s*([^)]+?)\s*\)\s+REFERENCES\s+([A-Za-z0-9_."`\[\]]+)\s*(?:\(\s*([^)]+?)\s*\))?""",
        re.IGNORECASE,
    )

    for path, raw in snapshot.contents(files):
        text = _decode(raw)
        if text is None:
            continue
        cleaned, comments = _strip_sql_comments_preserve_lines(text)
        for stmt, stmt_line in _split_sql_statements(cleaned):
            if cm := create_re.match(stmt):
                tname = _clean_sql_ident(cm[1])
                open_pos = cm.end() - 1
                # Find matching closing paren for CREATE TABLE (...)
                depth = 0
                close_pos = None
                for idx in range(open_pos, len(stmt)):
                    if stmt[idx] == "(":
                        depth += 1
                    elif stmt[idx] == ")":
                        depth -= 1
                        if depth == 0:
                            close_pos = idx
                            break
                if close_pos is None:
                    continue
                body = stmt[open_pos + 1 : close_pos]
                body_line = stmt_line + stmt[: open_pos + 1].count("\n")
                cols = {}
                col_order = []
                fks = []
                table_comments = []
                if cmt := _preceding_comment(comments, stmt_line):
                    table_comments.append({"line": stmt_line, "text": cmt, "path": path})
                for item, item_line in _split_top_level_commas(body, body_line):
                    if fkm := table_fk_re.match(item):
                        cname = _clean_sql_ident(fkm[1]) if fkm[1] else ""
                        col = _clean_sql_ident(fkm[2].split(",")[0])
                        target = _clean_sql_ident(fkm[3])
                        tcol = _clean_sql_ident(fkm[4].split(",")[0]) if fkm[4] else "id"
                        fks.append(
                            {
                                "column": col,
                                "targetTable": target,
                                "targetColumn": tcol,
                                "constraint": cname,
                                "at": {"p": path, "l": item_line},
                            }
                        )
                        continue
                    parsed_col = _parse_column_def(item)
                    if not parsed_col:
                        continue
                    col_name, col_type = parsed_col
                    cols[col_name] = {
                        "name": col_name,
                        "type": col_type,
                        "at": {"p": path, "l": item_line},
                        "comment": _preceding_comment(comments, item_line)
                        or comments.get(item_line, ""),
                    }
                    if col_name not in col_order:
                        col_order.append(col_name)
                    ref = _parse_references(item)
                    if ref:
                        fks.append(
                            {
                                "column": col_name,
                                "targetTable": ref[0],
                                "targetColumn": ref[1],
                                "constraint": f"{tname}_{col_name}_fkey",
                                "at": {"p": path, "l": item_line},
                            }
                        )
                tables[tname] = {
                    "name": tname,
                    "at": {"p": path, "l": stmt_line},
                    "columns": cols,
                    "order": col_order,
                    "dropped": [],
                    "foreignKeys": fks,
                    "comments": table_comments,
                }
            elif dm := drop_table_re.match(stmt):
                tname = _clean_sql_ident(dm[1])
                tables.pop(tname, None)
            elif am := alter_re.match(stmt):
                tname = _clean_sql_ident(am[1])
                if tname not in tables:
                    continue
                tbl = tables[tname]
                rest = am[2]
                rest_line = stmt_line + stmt[: am.start(2)].count("\n")
                if cmt := _preceding_comment(comments, stmt_line):
                    tbl["comments"].append({"line": stmt_line, "text": cmt, "path": path})
                for clause, clause_line in _split_top_level_commas(rest, rest_line):
                    # RENAME TABLE
                    if rm := re.match(
                        r"""^RENAME\s+TO\s+([A-Za-z0-9_."`\[\]]+)""",
                        clause,
                        re.IGNORECASE,
                    ):
                        new_name = _clean_sql_ident(rm[1])
                        tables.pop(tname, None)
                        tbl["name"] = new_name
                        tables[new_name] = tbl
                        for other in tables.values():
                            for fk in other["foreignKeys"]:
                                if fk["targetTable"] == tname:
                                    fk["targetTable"] = new_name
                        tname = new_name
                        continue
                    # RENAME COLUMN
                    if rc := re.match(
                        r"""^RENAME\s+(?:COLUMN\s+)?([A-Za-z0-9_"`\[\]]+)\s+TO\s+([A-Za-z0-9_"`\[\]]+)""",
                        clause,
                        re.IGNORECASE,
                    ):
                        old_c, new_c = _clean_sql_ident(rc[1]), _clean_sql_ident(rc[2])
                        if old_c in tbl["columns"]:
                            info = tbl["columns"].pop(old_c)
                            info["name"] = new_c
                            tbl["columns"][new_c] = info
                            tbl["order"] = [new_c if c == old_c else c for c in tbl["order"]]
                        for fk in tbl["foreignKeys"]:
                            if fk["column"] == old_c:
                                fk["column"] = new_c
                        continue
                    # ADD CONSTRAINT / FOREIGN KEY
                    if af := re.match(
                        r"""^ADD\s+(?:CONSTRAINT\s+([A-Za-z0-9_"`\[\]]+)\s+)?FOREIGN\s+KEY\s*\(\s*([^)]+?)\s*\)\s+REFERENCES\s+([A-Za-z0-9_."`\[\]]+)\s*(?:\(\s*([^)]+?)\s*\))?""",
                        clause,
                        re.IGNORECASE,
                    ):
                        cname = _clean_sql_ident(af[1]) if af[1] else ""
                        col = _clean_sql_ident(af[2].split(",")[0])
                        target = _clean_sql_ident(af[3])
                        tcol = _clean_sql_ident(af[4].split(",")[0]) if af[4] else "id"
                        tbl["foreignKeys"].append(
                            {
                                "column": col,
                                "targetTable": target,
                                "targetColumn": tcol,
                                "constraint": cname,
                                "at": {"p": path, "l": clause_line},
                            }
                        )
                        continue
                    # DROP CONSTRAINT
                    if dc := re.match(
                        r"""^DROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_"`\[\]]+)""",
                        clause,
                        re.IGNORECASE,
                    ):
                        cname = _clean_sql_ident(dc[1])
                        tbl["foreignKeys"] = [
                            fk for fk in tbl["foreignKeys"] if fk["constraint"] != cname
                        ]
                        continue
                    # DROP COLUMN
                    if dcol := re.match(
                        r"""^DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?([A-Za-z0-9_"`\[\]]+)""",
                        clause,
                        re.IGNORECASE,
                    ):
                        col = _clean_sql_ident(dcol[1])
                        if col in tbl["columns"]:
                            tbl["columns"].pop(col, None)
                            tbl["order"] = [c for c in tbl["order"] if c != col]
                            tbl["dropped"].append(
                                {"name": col, "at": {"p": path, "l": clause_line}}
                            )
                        tbl["foreignKeys"] = [
                            fk for fk in tbl["foreignKeys"] if fk["column"] != col
                        ]
                        continue
                    # ADD COLUMN
                    if acol := re.match(
                        r"""^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(.+)$""",
                        clause,
                        re.IGNORECASE | re.DOTALL,
                    ):
                        parsed_col = _parse_column_def(acol[1].strip())
                        if parsed_col:
                            col_name, col_type = parsed_col
                            tbl["columns"][col_name] = {
                                "name": col_name,
                                "type": col_type,
                                "at": {"p": path, "l": clause_line},
                                "comment": _preceding_comment(comments, clause_line)
                                or comments.get(clause_line, ""),
                            }
                            if col_name not in tbl["order"]:
                                tbl["order"].append(col_name)
                            ref = _parse_references(acol[1])
                            if ref:
                                tbl["foreignKeys"].append(
                                    {
                                        "column": col_name,
                                        "targetTable": ref[0],
                                        "targetColumn": ref[1],
                                        "constraint": f"{tname}_{col_name}_fkey",
                                        "at": {"p": path, "l": clause_line},
                                    }
                                )

    out_tables = {}
    all_fks = []
    for name in sorted(tables):
        t = tables[name]
        # Keep only FKs whose target table still exists.
        active_fks = [fk for fk in t["foreignKeys"] if fk["targetTable"] in tables]
        out_tables[name] = {
            "name": name,
            "at": t["at"],
            "columns": [t["columns"][c] for c in t["order"] if c in t["columns"]],
            "droppedColumns": t["dropped"],
            "foreignKeys": active_fks,
            "comments": t["comments"],
        }
        for fk in active_fks:
            all_fks.append(
                {
                    "a": name,
                    "b": fk["targetTable"],
                    "t": fk["column"],
                    "targetColumn": fk["targetColumn"],
                    "fk": True,
                    "self": name == fk["targetTable"],
                    "at": fk["at"],
                }
            )

    return {
        "files": files,
        "tables": out_tables,
        "foreignKeys": all_fks,
        "stats": {
            "migrationFiles": len(files),
            "totalTables": len(out_tables),
            "totalForeignKeys": len(all_fks),
            "selfForeignKeys": sum(1 for fk in all_fks if fk["self"]),
        },
    }


# ---------------------------------------------------------------------------
# C5: Optional Git history hotspots & change coupling
# ---------------------------------------------------------------------------


def git_hotspots(snapshot, facts=None, *, max_commits=200):
    """Compute file/package change frequency and co-change coupling via read-only ``git log``.

    Silently degrades when history is shallow (<= 1 commit) or unavailable.
    """
    empty = {
        "available": False,
        "commits": 0,
        "files": {},
        "packages": {},
        "couplings": [],
    }
    try:
        raw = snapshot.git(
            "log",
            "--no-renames",
            "--numstat",
            "--format=@@COMMIT@@%H",
            "-n",
            str(max(1, min(1000, int(max_commits)))),
            snapshot.commit,
        ).decode("utf-8", errors="replace")
    except (ReaderError, subprocess.SubprocessError, OSError, ValueError):
        return empty

    pkg_of = {}
    if facts:
        for row in facts.get("files", []):
            if row[2]:
                pkg_of[row[0]] = row[2]

    commits = 0
    file_commits = Counter()
    file_churn = Counter()
    pkg_commits = Counter()
    pkg_churn = Counter()
    co_changes = Counter()
    current_files = set()
    current_pkgs = set()

    def flush():
        if not current_files:
            return
        for f in current_files:
            file_commits[f] += 1
        for pkg in current_pkgs:
            pkg_commits[pkg] += 1
        # Ignore bulk formatting / migration commits touching > 30 packages for coupling.
        if 2 <= len(current_pkgs) <= 30:
            ordered = sorted(current_pkgs)
            for i in range(len(ordered)):
                for j in range(i + 1, len(ordered)):
                    co_changes[(ordered[i], ordered[j])] += 1

    for line in raw.splitlines():
        if line.startswith("@@COMMIT@@"):
            flush()
            current_files = set()
            current_pkgs = set()
            commits += 1
            continue
        if "\t" not in line:
            continue
        parts = line.split("\t", 2)
        if len(parts) != 3:
            continue
        added, deleted, path = parts
        if path not in snapshot.tree:
            continue
        churn = (int(added) if added.isdigit() else 0) + (
            int(deleted) if deleted.isdigit() else 0
        )
        current_files.add(path)
        file_churn[path] += churn
        pkg = pkg_of.get(path) or (
            PurePosixPath(path).parent.as_posix()
            if "/" in path
            else "(root)"
        )
        current_pkgs.add(pkg)
        pkg_churn[pkg] += churn
    flush()

    if commits <= 1:
        return empty

    couplings = []
    for (a, b), count in co_changes.most_common(40):
        if count < 2:
            continue
        union = pkg_commits[a] + pkg_commits[b] - count
        couplings.append(
            {
                "a": a,
                "b": b,
                "commits": count,
                "ratio": round(count / union, 3) if union else 0.0,
            }
        )

    return {
        "available": True,
        "commits": commits,
        "files": {
            p: {"commits": c, "churn": file_churn[p]}
            for p, c in file_commits.most_common(120)
        },
        "packages": {
            p: {"commits": c, "churn": pkg_churn[p]}
            for p, c in pkg_commits.most_common(80)
        },
        "couplings": couplings[:30],
    }


def extract_intent_facts(snapshot, facts=None, *, max_commits=200):
    """Run all deterministic Slice-3 extractors (C1 inventories, C2 migrations, C4 extras, C5 hotspots)."""
    return {
        "commit": snapshot.commit,
        "inventories": extract_inventories(snapshot, facts),
        "migrations": replay_migrations(snapshot),
        "extraSymbols": extract_extra_symbols(snapshot),
        "hotspots": git_hotspots(snapshot, facts, max_commits=max_commits),
    }
