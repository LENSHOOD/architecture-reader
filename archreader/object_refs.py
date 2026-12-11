"""Object use sites bound to declarations in an indexed Git revision."""

import ast
import io
import json
import subprocess
import tokenize
from collections import defaultdict
from pathlib import Path

from .go_index import go_object_index

OBJECT_INDEX_SCHEMA = 1
OBJECT_INDEX_KIND = "object-uses"
FUNCTION = (ast.FunctionDef, ast.AsyncFunctionDef)


def object_index_document(commit, result):
    """Return the versioned document consumed by the browser object graph."""
    return {
        "schema": OBJECT_INDEX_SCHEMA,
        "kind": OBJECT_INDEX_KIND,
        "commit": commit,
        "refs": result.get("refs", {}),
        "fields": result.get("fields", {}),
    }


def normalize_object_index(value, commit=None):
    """Accept current documents and the unversioned cache written by the prototype."""
    if not isinstance(value, dict):
        raise ValueError("对象索引必须是 JSON 对象")
    if value.get("schema") == OBJECT_INDEX_SCHEMA:
        if value.get("kind") not in (None, OBJECT_INDEX_KIND):
            raise ValueError("对象索引类型不匹配")
        if commit is not None and value.get("commit") not in (None, commit):
            raise ValueError("对象索引所属提交不匹配")
        return {
            **value,
            "kind": value.get("kind", OBJECT_INDEX_KIND),
            "commit": value.get("commit", commit),
            "refs": value.get("refs", {}),
            "fields": value.get("fields", {}),
        }
    if "refs" in value and "fields" in value:
        return object_index_document(
            commit,
            {"refs": value.get("refs", {}), "fields": value.get("fields", {})},
        )
    raise ValueError("无法识别的对象索引版本")


def python_rows(path, tree, lines, imports, declared):
    bindings = {n.name: (path, n.name) for n in tree.body if isinstance(n, ast.ClassDef)}
    for stmt in tree.body:
        if isinstance(stmt, ast.ImportFrom):
            targets = imports.get(stmt.lineno, ())
            for alias in stmt.names:
                choices = [(t, alias.name) for t in targets if alias.name in declared[t]]
                if len(choices) == 1:
                    bindings[alias.asname or alias.name] = choices[0]
    rows, fields = [], {}
    for owner in tree.body:
        if not isinstance(owner, (ast.ClassDef, *FUNCTION)):
            continue
        is_class = isinstance(owner, ast.ClassDef)
        if is_class:
            fields[owner.name] = [
                lines[n.lineno - 1].strip()[:240]
                for n in owner.body
                if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name)
            ]

        def visit(node, env, typed, method="", kind="reference"):
            if isinstance(node, FUNCTION):
                args = node.args
                params = [
                    *args.posonlyargs,
                    *args.args,
                    *args.kwonlyargs,
                    args.vararg,
                    args.kwarg,
                ]
                params = [a for a in params if a]
                # Conservative when a name is rebound anywhere inside the function.
                rebound = {
                    n.id
                    for n in ast.walk(node)
                    if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)
                }
                rebound.update(
                    a.asname or a.name.split(".")[0]
                    for n in ast.walk(node)
                    if isinstance(n, (ast.Import, ast.ImportFrom))
                    for a in n.names
                )
                inner = {
                    k: v
                    for k, v in env.items()
                    if k not in rebound and all(k != a.arg for a in params)
                }
                receivers = {
                    a.arg: env[a.annotation.id]
                    for a in params
                    if isinstance(a.annotation, ast.Name)
                    and a.annotation.id in env
                    and a.arg not in rebound
                }
                for a in params:
                    if a.annotation:
                        visit(a.annotation, env, {}, node.name, "type")
                if node.returns:
                    visit(node.returns, env, {}, node.name, "type")
                for expr in [
                    *args.defaults,
                    *filter(None, args.kw_defaults),
                    *node.decorator_list,
                ]:
                    visit(expr, env, {}, node.name)
                for child in node.body:
                    if not isinstance(child, (*FUNCTION, ast.ClassDef)):
                        visit(child, inner, receivers, node.name)
                return
            if isinstance(node, ast.AnnAssign):
                visit(node.annotation, env, typed, method, "type")
                if node.value:
                    visit(node.value, env, typed, method)
                return
            if isinstance(node, ast.Call):
                visit(node.func, env, typed, method, "call")
                for arg in [*node.args, *node.keywords]:
                    visit(arg, env, typed, method)
                return
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                target = typed.get(node.value.id) or env.get(node.value.id)
                if kind == "reference":
                    kind = "attribute"
            elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
                target = env.get(node.id)
            else:
                for child in ast.iter_child_nodes(node):
                    visit(child, env, typed, method, kind)
                return
            if target and target != (path, owner.name):
                rows.append(
                    (
                        owner.name if is_class else "",
                        *target,
                        kind,
                        method,
                        node.lineno,
                        lines[node.lineno - 1].strip()[:300],
                    )
                )

        if is_class:
            for child in [*owner.bases, *owner.body]:
                if not isinstance(child, ast.ClassDef):
                    visit(child, bindings, {})
        else:
            visit(owner, bindings, {})
    return list(dict.fromkeys(rows)), fields


def compile_objects(snapshot, facts):
    files = facts["files"]
    ids = {row[0]: i for i, row in enumerate(files)}
    declared = {
        p: {sym[0] for sym in symbols if "." not in sym[0]}
        for p, _, _, symbols in files
    }
    imports = defaultdict(lambda: defaultdict(set))
    for source, line, _, targets in facts["statements"]:
        imports[source][line].update(files[i][0] for i in targets)
    result = {"refs": {}, "fields": {}}
    paths = [
        p for p in ids if p.endswith(".py") and p in snapshot.tree and declared[p]
    ]
    for path, raw in snapshot.contents(paths):
        try:
            encoding, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
            text = raw.decode(encoding)
            tree = ast.parse(text, path)
        except (SyntaxError, UnicodeError, LookupError):
            continue
        fid = ids[path]
        rows, fields = python_rows(path, tree, text.splitlines(), imports[fid], declared)
        if rows:
            result["refs"][fid] = [
                [src, ids[target], name, *rest]
                for src, target, name, *rest in rows
            ]
        if any(fields.values()):
            result["fields"][fid] = {k: v for k, v in fields.items() if v}
    js_paths = [
        p
        for p in ids
        if Path(p).suffix
        in {".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"}
        and p in snapshot.tree
        and declared[p]
    ]
    entries = [
        dict(
            path=p,
            id=ids[p],
            text=data.decode("utf-8-sig", errors="replace"),
            names=sorted(declared[p]),
            imports={
                line: sorted(ids[t] for t in targets)
                for line, targets in imports[ids[p]].items()
            },
        )
        for p, data in snapshot.contents(js_paths)
    ]
    if entries:
        proc = subprocess.run(
            ["node", str(Path(__file__).with_name("object-refs.cjs"))],
            input=json.dumps(entries),
            capture_output=True,
            text=True,
            check=True,
        )
        result["refs"].update(json.loads(proc.stdout))
    go_refs, go_fields = go_object_index(snapshot, facts)
    result["refs"].update(go_refs)
    result["fields"].update(go_fields)
    return object_index_document(snapshot.commit, result)
