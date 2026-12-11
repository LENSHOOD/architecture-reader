"""Read-only static extraction for Go packages, imports, declarations and object references.

Pure Python standard library: reads Git blobs from ``Snapshot`` and never runs the
Go toolchain or any repository code.
"""

import re
from collections import defaultdict
from pathlib import PurePosixPath

_IDENT = r"[A-Za-z_][A-Za-z0-9_]*"
_PKG_DECL = re.compile(rf"^\s*package\s+({_IDENT})\b", re.MULTILINE)
_IMPORT_SINGLE = re.compile(
    rf'^\s*import\s+(?:(?P<alias>\.|_|{_IDENT})\s+)?"(?P<path>[^"\n]+)"'
)
_IMPORT_LINE = re.compile(
    rf'^\s*(?:(?P<alias>\.|_|{_IDENT})\s+)?"(?P<path>[^"\n]+)"'
)
_FUNC_DECL = re.compile(
    rf"^func\s*(?:\(\s*(?:{_IDENT}\s+)?(?P<recv>\*?{_IDENT})(?:\[[^\]]*\])?\s*\)\s*)?"
    rf"(?P<name>{_IDENT})\s*(?:\[[^\]]*\])?\s*\("
)
_TYPE_SINGLE = re.compile(
    rf"^type\s+(?P<name>{_IDENT})\s*(?:\[[^\]]*\])?\s*(?:=\s*)?(?P<rest>.*)$"
)
_TYPE_MEMBER = re.compile(
    rf"^\s*(?P<name>{_IDENT})\s*(?:\[[^\]]*\])?\s*(?:=\s*)?(?P<rest>.*)$"
)
_FIELD_LINE = re.compile(
    rf"^\s*(?P<names>{_IDENT}(?:\s*,\s*{_IDENT})*)\s+(?P<typ>.+?)(?:\s*`[^`]*`)?\s*$"
)
_EMBED_LINE = re.compile(
    rf"^\s*(?P<typ>\*?(?:{_IDENT}\.)?{_IDENT}(?:\[[^\]]*\])?)(?:\s*`[^`]*`)?\s*$"
)
_QUAL_REF = re.compile(rf"\b({_IDENT})\.({_IDENT})\b(\s*\()?")
_PLAIN_REF = re.compile(rf"(?<!\.)\b({_IDENT})\b(\s*\()?")
_GO_KEYWORDS = frozenset(
    {
        "break",
        "case",
        "chan",
        "const",
        "continue",
        "default",
        "defer",
        "else",
        "fallthrough",
        "for",
        "func",
        "go",
        "goto",
        "if",
        "import",
        "interface",
        "map",
        "package",
        "range",
        "return",
        "select",
        "struct",
        "switch",
        "type",
        "var",
        "nil",
        "true",
        "false",
        "iota",
        "any",
        "bool",
        "byte",
        "comparable",
        "error",
        "int",
        "int8",
        "int16",
        "int32",
        "int64",
        "uint",
        "uint8",
        "uint16",
        "uint32",
        "uint64",
        "uintptr",
        "float32",
        "float64",
        "complex64",
        "complex128",
        "rune",
        "string",
        "append",
        "cap",
        "clear",
        "close",
        "copy",
        "delete",
        "len",
        "make",
        "max",
        "min",
        "new",
        "panic",
        "print",
        "println",
        "recover",
    }
)


def strip_go_noise(text):
    """Replace comments, string literals and runes with spaces while preserving line numbers."""
    out = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if ch == "/" and nxt == "/":
            out.append("  ")
            i += 2
            while i < n and text[i] != "\n":
                out.append(" ")
                i += 1
        elif ch == "/" and nxt == "*":
            out.append("  ")
            i += 2
            while i < n:
                if text[i] == "*" and i + 1 < n and text[i + 1] == "/":
                    out.append("  ")
                    i += 2
                    break
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
        elif ch == "`":
            out.append(" ")
            i += 1
            while i < n:
                if text[i] == "`":
                    out.append(" ")
                    i += 1
                    break
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
        elif ch in ('"', "'"):
            quote = ch
            out.append(" ")
            i += 1
            while i < n:
                c = text[i]
                if c == "\\" and i + 1 < n:
                    out.append("  ")
                    i += 2
                    continue
                if c == "\n":
                    out.append("\n")
                    i += 1
                    break
                out.append(" ")
                i += 1
                if c == quote:
                    break
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _strip_inline_comment(line):
    in_str = False
    esc = False
    for i, ch in enumerate(line):
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
        else:
            if ch == '"':
                in_str = True
            elif ch == "/" and i + 1 < len(line) and line[i + 1] == "/":
                return line[:i]
    return line


def _normalize_repo_dir(base_dir, rel):
    parts = [p for p in (base_dir.split("/") if base_dir else []) if p]
    for seg in rel.replace("\\", "/").split("/"):
        if not seg or seg == ".":
            continue
        if seg == "..":
            if not parts:
                return None
            parts.pop()
        else:
            parts.append(seg)
    return "/".join(parts)


def go_modules(snapshot):
    """Discover Go modules from ``go.mod`` files inside ``snapshot.tree``.

    Returns a list of ``(module_path, module_dir)`` sorted by longest ``module_path``
    first so nested modules match before outer ones. Local ``replace`` targets that stay
    inside the repository are included as additional module prefixes.
    """
    skip = {"vendor", "node_modules", "testdata", ".git"}
    mod_files = [
        p
        for p, (_, size) in sorted(snapshot.tree.items())
        if PurePosixPath(p).name == "go.mod"
        and size <= 256_000
        and not skip.intersection(PurePosixPath(p).parts[:-1])
        and not any(part.startswith(".") for part in PurePosixPath(p).parts[:-1])
    ]
    modules = []
    seen = set()
    for path, raw in snapshot.contents(mod_files):
        text = raw.decode("utf-8-sig", errors="replace")
        mod_dir = PurePosixPath(path).parent.as_posix()
        if mod_dir == ".":
            mod_dir = ""
        in_replace = False
        for raw_line in text.splitlines():
            line = _strip_inline_comment(raw_line).strip()
            if not line:
                continue
            if m := re.match(r'^module\s+"?([^\s"]+)"?', line):
                key = (m[1], mod_dir)
                if key not in seen:
                    seen.add(key)
                    modules.append(key)
                continue
            if re.match(r"^replace\s*\($", line):
                in_replace = True
                continue
            if in_replace and line == ")":
                in_replace = False
                continue
            rep = None
            if in_replace:
                rep = re.match(
                    r'^"?([^\s"]+)"?(?:\s+[^\s]+)?\s*=>\s*"?([^\s"]+)"?(?:\s|$)', line
                )
            elif line.startswith("replace "):
                rep = re.match(
                    r'^replace\s+"?([^\s"]+)"?(?:\s+[^\s]+)?\s*=>\s*"?([^\s"]+)"?(?:\s|$)',
                    line,
                )
            if rep and (rep[2].startswith("./") or rep[2].startswith("../") or rep[2] == "."):
                resolved = _normalize_repo_dir(mod_dir, rep[2])
                if resolved is not None:
                    key = (rep[1], resolved)
                    if key not in seen:
                        seen.add(key)
                        modules.append(key)
    modules.sort(key=lambda item: (-len(item[0]), item[1]))
    return modules


def _resolve_import_dir(import_path, modules):
    for mod_path, mod_dir in modules:
        if import_path == mod_path:
            return mod_dir
        if import_path.startswith(mod_path + "/"):
            suffix = import_path[len(mod_path) + 1 :]
            return f"{mod_dir}/{suffix}" if mod_dir else suffix
    return None


def parse_go_imports(lines):
    """Extract top-level import entries: list of ``(lineno, alias, import_path, raw_line)``."""
    entries = []
    in_block = False
    in_comment = False
    for lineno, raw in enumerate(lines, 1):
        # Track block comments across lines before inspecting imports.
        s = raw
        if in_comment:
            end = s.find("*/")
            if end < 0:
                continue
            s = s[end + 2 :]
            in_comment = False
        while "/*" in s:
            start = s.index("/*")
            end = s.find("*/", start + 2)
            if end < 0:
                s = s[:start]
                in_comment = True
                break
            s = s[:start] + " " + s[end + 2 :]
        clean = _strip_inline_comment(s).strip()
        if not clean:
            continue
        if in_block:
            if clean.startswith(")"):
                in_block = False
                continue
            m = _IMPORT_LINE.match(clean)
            if m:
                entries.append((lineno, m.group("alias") or "", m.group("path"), raw.strip()))
            continue
        if clean.startswith("package "):
            continue
        if re.match(r"^import\s*\($", clean):
            in_block = True
            continue
        m = _IMPORT_SINGLE.match(clean)
        if m:
            entries.append((lineno, m.group("alias") or "", m.group("path"), raw.strip()))
            continue
        # Stop scanning once the first non-import top-level declaration begins.
        if re.match(r"^(?:func|type|var|const)\b", clean):
            break
    return entries


def _matching_brace_line(clean_lines, start_idx):
    depth = 0
    seen_open = False
    for idx in range(start_idx, len(clean_lines)):
        for ch in clean_lines[idx]:
            if ch == "{":
                depth += 1
                seen_open = True
            elif ch == "}":
                depth -= 1
                if seen_open and depth <= 0:
                    return idx + 1
    return start_idx + 1


def _extract_struct_fields(raw_lines, clean_lines, start_line, end_line):
    fields = []
    if end_line <= start_line:
        return fields
    inner_depth = 0
    for idx in range(start_line - 1, end_line):
        clean = clean_lines[idx]
        raw = raw_lines[idx]
        # Track nested braces so nested inline structs don't confuse top-level fields.
        if idx == start_line - 1:
            pos = clean.find("{")
            if pos >= 0:
                inner_depth = clean[pos:].count("{") - clean[pos:].count("}")
            continue
        if inner_depth == 1:
            trimmed = _strip_inline_comment(raw).strip()
            if trimmed and not trimmed.startswith("}"):
                m = _FIELD_LINE.match(trimmed)
                if m:
                    fields.append(trimmed[:240])
                elif _EMBED_LINE.match(trimmed):
                    fields.append(trimmed[:240])
        inner_depth += clean.count("{") - clean.count("}")
        if inner_depth <= 0:
            break
    return fields[:40]


def parse_go_declarations(text):
    """Extract top-level Go types, functions, methods and struct fields.

    Returns ``(declarations, struct_fields, blocks)`` where ``declarations`` matches the
    reader's ``[name, start_line, header, end_line]`` format.
    """
    raw_lines = text.splitlines()
    clean_lines = strip_go_noise(text).splitlines()
    decls = []
    struct_fields = {}
    blocks = []  # (owner, method, kind_tag, start_line, end_line)
    depth = 0
    in_type_group = False
    i = 0
    total = len(clean_lines)
    while i < total:
        clean = clean_lines[i]
        stripped = clean.strip()
        lineno = i + 1
        if depth == 0:
            if in_type_group:
                if stripped.startswith(")"):
                    in_type_group = False
                    i += 1
                    continue
                if stripped and not stripped.startswith("//"):
                    m = _TYPE_MEMBER.match(stripped)
                    if m:
                        name, rest = m.group("name"), m.group("rest").strip()
                        if "{" in rest:
                            end = _matching_brace_line(clean_lines, i)
                        else:
                            end = lineno
                        decls.append([name, lineno, raw_lines[i].strip()[:240], end])
                        blocks.append((name, "", "type", lineno, end))
                        if rest.startswith("struct") and "{" in rest:
                            f = _extract_struct_fields(raw_lines, clean_lines, lineno, end)
                            if f:
                                struct_fields[name] = f
                        i = end
                        continue
            elif re.match(r"^type\s*\($", stripped):
                in_type_group = True
                i += 1
                continue
            elif m := _FUNC_DECL.match(stripped):
                recv = (m.group("recv") or "").lstrip("*")
                fname = m.group("name")
                full = f"{recv}.{fname}" if recv else fname
                end = _matching_brace_line(clean_lines, i) if "{" in stripped else lineno
                if end == lineno and "{" not in stripped:
                    # Multi-line signature whose opening brace sits on a later line.
                    for look in range(i + 1, min(total, i + 12)):
                        if "{" in clean_lines[look]:
                            end = _matching_brace_line(clean_lines, look)
                            break
                        if clean_lines[look].strip().startswith(("func ", "type ", "var ", "const ")):
                            break
                decls.append([full, lineno, raw_lines[i].strip()[:240], end])
                blocks.append((recv, fname, "func", lineno, end))
                i = max(i + 1, end)
                continue
            elif m := _TYPE_SINGLE.match(stripped):
                name, rest = m.group("name"), m.group("rest").strip()
                end = _matching_brace_line(clean_lines, i) if "{" in rest else lineno
                decls.append([name, lineno, raw_lines[i].strip()[:240], end])
                blocks.append((name, "", "type", lineno, end))
                if rest.startswith("struct") and "{" in rest:
                    f = _extract_struct_fields(raw_lines, clean_lines, lineno, end)
                    if f:
                        struct_fields[name] = f
                i = max(i + 1, end)
                continue
        depth += clean.count("{") - clean.count("}")
        if depth < 0:
            depth = 0
        i += 1
    return decls, struct_fields, blocks


def go_index(snapshot, paths, problems):
    """Build symbol declarations, NLOC counts and resolved intra-repo import sites for Go files."""
    if not paths:
        return {}, {}, []
    modules = go_modules(snapshot)
    by_dir = defaultdict(list)
    for p in paths:
        if p.endswith("_test.go"):
            continue
        parent = PurePosixPath(p).parent.as_posix()
        by_dir["" if parent == "." else parent].append(p)
    for dir_paths in by_dir.values():
        dir_paths.sort()
    declarations_at, counts, sites = {}, {}, []
    for path, raw in snapshot.contents(paths):
        try:
            text = raw.decode("utf-8-sig")
            if "\x00" in text:
                raise ValueError("binary")
        except (UnicodeError, ValueError):
            problems[path] = "源文件不是 UTF-8"
            continue
        lines = text.splitlines()
        counts[path] = sum(bool(ln.strip()) for ln in lines)
        decls, _, _ = parse_go_declarations(text)
        declarations_at[path] = decls
        if path.endswith("_test.go"):
            continue
        for lineno, _, imp_path, stmt in parse_go_imports(lines):
            target_dir = _resolve_import_dir(imp_path, modules)
            if target_dir is None:
                continue
            targets = by_dir.get(target_dir)
            if targets:
                sites.append([path, lineno, 0, stmt[:240], list(targets)])
    return declarations_at, counts, sites


def go_object_index(snapshot, facts):
    """Extract Go struct fields and intra-repository symbol references for ``object_refs``."""
    files = facts["files"]
    ids = {row[0]: i for i, row in enumerate(files)}
    go_paths = [
        p
        for p in ids
        if p.endswith(".go") and not p.endswith("_test.go") and p in snapshot.tree
    ]
    if not go_paths:
        return {}, {}
    modules = go_modules(snapshot)
    # Map directory -> {symbol_name: (file_path, symbol_name)} and package name per dir.
    dir_symbols = defaultdict(dict)
    dir_pkg_name = {}
    parsed_files = {}
    for path, raw in snapshot.contents(go_paths):
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeError:
            continue
        parent = PurePosixPath(path).parent.as_posix()
        dir_key = "" if parent == "." else parent
        lines = text.splitlines()
        if m := _PKG_DECL.search(text):
            dir_pkg_name.setdefault(dir_key, m[1])
        decls, struct_fields, blocks = parse_go_declarations(text)
        parsed_files[path] = (dir_key, text, lines, struct_fields, blocks)
        for name, _, _, _ in decls:
            if "." not in name and name not in dir_symbols[dir_key]:
                dir_symbols[dir_key][name] = (path, name)

    refs = {}
    fields_out = {}
    for path, (dir_key, text, raw_lines, struct_fields, blocks) in parsed_files.items():
        fid = ids[path]
        if struct_fields:
            fields_out[fid] = struct_fields
        clean_lines = strip_go_noise(text).splitlines()
        # Bind imported package alias -> target dir.
        pkg_aliases = {}
        dot_dirs = []
        for _, alias, imp_path, _ in parse_go_imports(raw_lines):
            if alias == "_":
                continue
            target_dir = _resolve_import_dir(imp_path, modules)
            if target_dir is None or target_dir not in dir_symbols:
                continue
            if alias == ".":
                dot_dirs.append(target_dir)
                continue
            name = alias or dir_pkg_name.get(target_dir) or imp_path.rsplit("/", 1)[-1]
            pkg_aliases[name] = target_dir
        same_pkg = dir_symbols[dir_key]
        dot_syms = {}
        for d in dot_dirs:
            dot_syms.update(dir_symbols[d])

        rows = []
        seen = set()
        for owner, method, block_kind, start_line, end_line in blocks:
            self_sym = (path, owner or method)
            for lineno in range(start_line, min(end_line, len(clean_lines)) + 1):
                clean = clean_lines[lineno - 1]
                raw_trim = raw_lines[lineno - 1].strip()[:300]
                # Cross-package qualified references: alias.Symbol
                for m in _QUAL_REF.finditer(clean):
                    alias, sym, is_call = m[1], m[2], bool(m[3])
                    target_dir = pkg_aliases.get(alias)
                    if target_dir is None:
                        continue
                    target = dir_symbols[target_dir].get(sym)
                    if not target or target == self_sym:
                        continue
                    kind = (
                        "type"
                        if block_kind == "type"
                        else ("call" if is_call else "reference")
                    )
                    key = (owner, target[0], target[1], kind, method, lineno)
                    if key not in seen:
                        seen.add(key)
                        rows.append(
                            [owner, ids[target[0]], target[1], kind, method, lineno, raw_trim]
                        )
                # Same-package (and dot-imported) references to other top-level symbols
                if lineno == start_line and block_kind == "type":
                    # Avoid self-matching the declaration name on line 1.
                    scan = re.sub(rf"^(\s*type\s+)?{re.escape(owner)}\b", "", clean, count=1)
                elif lineno == start_line and block_kind == "func":
                    scan = clean[clean.find("(") :] if "(" in clean else ""
                else:
                    scan = clean
                for m in _PLAIN_REF.finditer(scan):
                    sym, is_call = m[1], bool(m[2])
                    if sym in _GO_KEYWORDS:
                        continue
                    target = same_pkg.get(sym) or dot_syms.get(sym)
                    if not target or target == self_sym:
                        continue
                    # Skip matching receiver type as a self-reference on method header.
                    if lineno == start_line and owner and target == (path, owner):
                        continue
                    kind = (
                        "type"
                        if block_kind == "type"
                        else ("call" if is_call else "reference")
                    )
                    key = (owner, target[0], target[1], kind, method, lineno)
                    if key not in seen:
                        seen.add(key)
                        rows.append(
                            [owner, ids[target[0]], target[1], kind, method, lineno, raw_trim]
                        )
        if rows:
            refs[fid] = rows
    return refs, fields_out
