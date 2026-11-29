"""Merge independent measurements at the same implementation before allocating review slots."""

from collections import defaultdict
from hashlib import sha256
from pathlib import PurePosixPath

from .smell_signals import RULES, candidates
from .store import json_bytes

SCAN_RULES = {
    **RULES,
    "duplicate": (
        "重复代码",
        "AST 比较完整函数体，jscpd 比较 ≥ 8 行且 ≥ 70 token 的重复片段。",
    ),
    "long-function": (
        "过长函数",
        "AST 函数跨度 ≥ 80 行，或 Lizard 有效代码 ≥ 80 行，也可来自 SonarQube 长函数规则。",
    ),
    "long-parameters": (
        "过长参数列表",
        "AST 显式参数或 Lizard 参数计数 ≥ 6，也可来自 SonarQube 参数规则。",
    ),
    "complex-flow": (
        "复杂控制流",
        "Lizard 圈复杂度 ≥ 16、SonarJS 认知复杂度 > 15，或 SonarQube 复杂度规则。",
    ),
    "maintainability": (
        "可维护性规则",
        "SonarJS 的重复分支和嵌套条件表达式，或 SonarQube 已启用的可维护性规则。",
    ),
}


def coords(site):
    return (site["path"], site["start"], site["end"])


def compact_site(site):
    return {key: site[key] for key in ("path", "start", "end", "symbol") if key in site}


def group_signals(shapes, external):
    rows = candidates(shapes)
    result, spans = {}, defaultdict(dict)
    for shape in shapes:
        if shape["kind"] == "function":
            spans[shape["path"]][coords(shape)] = compact_site(shape)
    for hit in external:
        if hit["tool"] == "Lizard":
            site = hit["sites"][0]
            spans[site["path"]].setdefault(coords(site), site)
    outlines = {
        path: sorted(sites.values(), key=lambda s: (s["end"] - s["start"], s["start"]))
        for path, sites in spans.items()
    }

    def attach(kind, sites, origin, weight, *, identity="", outline=None):
        key = (kind, identity, tuple(coords(s) for s in sites))
        if key not in result:
            result[key] = {
                "id": "sm-" + sha256(json_bytes(key)).hexdigest()[:16],
                "kind": kind,
                "sites": sites,
                "outline": outline or [],
                "weight": 0,
                "origins": [],
            }
        row = result[key]
        if origin not in row["origins"]:
            row["origins"].append(origin)
        row["weight"] = max(row["weight"], weight)

    for kind, items in rows.items():
        for r in items:
            sites = sorted(r["sites"], key=coords)
            origin = {
                "tool": "AST",
                "version": "1",
                "rule": kind,
                "message": r["signal"],
                "metrics": {},
                "sites": sites,
            }
            divisor = {"long-function": 80, "long-parameters": 6, "duplicate": 70}.get(
                kind, 1
            )
            attach(kind, sites, origin, r["weight"] / divisor, outline=r["outline"])
    for h in external:
        sites = []
        for raw in h["sites"]:
            owners = outlines.get(raw["path"], ())
            owner = next(
                (
                    s
                    for s in owners
                    if s["start"] <= raw["start"] and raw["end"] <= s["end"]
                ),
                None,
            )
            # Keep clone intervals exact unless both are nearly the complete function (e.g. a missing declaration line).
            canonical = owner and (
                h["kind"] != "duplicate"
                or (raw["end"] - raw["start"] + 1) / (owner["end"] - owner["start"] + 1)
                >= 0.9
            )
            site = dict(owner if canonical else raw)
            site.setdefault(
                "symbol",
                owner["symbol"]
                if owner
                else f"{PurePosixPath(site['path']).name} · L{site['start']}",
            )
            sites.append(site)
        sites.sort(key=coords)
        if len({coords(s) for s in sites}) != len(sites):
            # Two blocks within one function are still distinct evidence targets.
            sites = sorted(
                [
                    {
                        **raw,
                        "symbol": f"{PurePosixPath(raw['path']).name} · L{raw['start']}",
                    }
                    for raw in h["sites"]
                ],
                key=coords,
            )
        if len({coords(s) for s in sites}) != len(sites):
            continue
        origin = {k: v for k, v in h.items() if k not in ("kind", "weight")}
        identity = ""
        if h["kind"] == "maintainability":
            identity = (h["rule"].split(":")[-1], tuple(coords(s) for s in h["sites"]))
        attach(h["kind"], sites, origin, h["weight"], identity=identity)
    by_kind = {k: [] for k in SCAN_RULES}
    for row in result.values():
        row["signal"] = " · ".join(dict.fromkeys(o["message"] for o in row["origins"]))[
            :550
        ]
        by_kind[row["kind"]].append(row)

    def rank(row):
        support_dirs = {
            "snapshots",
            "__snapshots__",
            "fixtures",
            "benchmarks",
            "examples",
            "test-support",
        }
        support = any(
            support_dirs.intersection(PurePosixPath(site["path"]).parts)
            for site in row["sites"]
        )
        return (support, -row["weight"], -len(row["origins"]), row["id"])

    for group in by_kind.values():
        group.sort(key=rank)
    return by_kind
