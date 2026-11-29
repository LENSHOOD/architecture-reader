"""Lightweight shapes collected during the existing AST pass, only for a smell review."""

import ast
import hashlib
from collections import defaultdict

from .store import json_bytes

RULES = {
    "duplicate": (
        "重复代码",
        "同一语言内，至少 3 条直接语句、跨度 ≥ 8 行的完整函数体重复。Python 比较语法树，TS/JS 比较函数体原文。",
    ),
    "long-function": ("过长函数", "具名函数或方法的源码跨度 ≥ 80 行，包括空行和注释。"),
    "long-parameters": (
        "过长参数列表",
        "函数或方法有 ≥ 6 个显式参数。解构参数计为一个，常规隐式接收者不计。",
    ),
    "large-class": ("过大类", "类的源码跨度 ≥ 240 行，或包含 ≥ 14 个带实现的方法。"),
}
PER_KIND = 3
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)


def python_shapes(tree, path):
    def walk(node, parent, owner):
        for child in ast.iter_child_nodes(node):
            if not isinstance(child, (*FUNCTIONS, ast.ClassDef)):
                yield from walk(child, parent, owner)
                continue
            name = (parent + "." if parent else "") + child.name
            shape = {
                "path": path,
                "symbol": name,
                "start": child.lineno,
                "end": child.end_lineno,
            }
            if isinstance(child, ast.ClassDef):
                methods = [m for m in child.body if isinstance(m, FUNCTIONS)]
                shape.update(
                    kind="class",
                    methods=len(methods),
                    outline=[m.name for m in methods[:32]],
                )
            else:
                a = child.args
                args = [*a.posonlyargs, *a.args, *a.kwonlyargs]
                receiver = (
                    isinstance(owner, ast.ClassDef)
                    and args
                    and args[0].arg in ("self", "cls")
                    and not any(
                        isinstance(d, ast.Name) and d.id == "staticmethod"
                        for d in child.decorator_list
                    )
                )
                shape.update(
                    kind="function",
                    params=len(args)
                    + bool(a.vararg)
                    + bool(a.kwarg)
                    - int(bool(receiver)),
                )
                if len(child.body) >= 3 and child.end_lineno - child.lineno + 1 >= 8:
                    dump = ast.dump(ast.Module(body=child.body, type_ignores=[]))
                    shape["digest"] = "py:" + hashlib.sha256(dump.encode()).hexdigest()
            yield shape
            yield from walk(child, name, child)

    return walk(tree, "", None)


def candidates(shapes):
    by_kind = {kind: [] for kind in RULES}
    copies = defaultdict(list)

    def add(kind, sites, signal, weight):
        locations = [
            {k: s[k] for k in ("path", "symbol", "start", "end")} for s in sites
        ]
        cid = "sm-" + hashlib.sha256(json_bytes([kind, locations])).hexdigest()[:16]
        by_kind[kind].append(
            {
                "id": cid,
                "kind": kind,
                "sites": locations,
                "signal": signal,
                "outline": sites[0].get("outline", []),
                "weight": weight,
            }
        )

    for s in shapes:
        span = s["end"] - s["start"] + 1
        if s["kind"] == "class":
            methods = s["methods"]
            if span >= 240 or methods >= 14:
                add(
                    "large-class",
                    [s],
                    f"类跨度 {span} 行，{methods} 个方法",
                    max(span / 240, methods / 14),
                )
            continue
        if span >= 80:
            add("long-function", [s], f"函数跨度 {span} 行", span)
        if s["params"] >= 6:
            add("long-parameters", [s], f"{s['params']} 个显式参数", s["params"])
        if s.get("digest"):
            copies[s["digest"]].append(s)
    for group in copies.values():
        if len(group) < 2:
            continue
        first, *other = sorted(group, key=lambda s: (s["path"], s["start"]))
        second = next((s for s in other if s["path"] != first["path"]), other[0])
        add(
            "duplicate",
            [first, second],
            f"{len(group)} 处实现具有相同函数体",
            len(group) * (first["end"] - first["start"]),
        )
    for rows in by_kind.values():
        rows.sort(key=lambda r: (-r["weight"], r["id"]))
    return by_kind
