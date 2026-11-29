"""A snapshot's merged candidates, their published verdicts and original scanner hits."""

import json
from collections import Counter, defaultdict

from .publication import require


def origin_key(kind, origin):
    # group_signals retains the original rule, locations, metrics and message.
    return kind, json.dumps(origin, sort_keys=True, ensure_ascii=False)


def build_catalog(snapshot, grouped, report, hits):
    confirmed = {f["id"] for f in report["findings"]}
    reviewed = report["reviewed"]
    ids = {r["id"]: kind for kind, rows in grouped.items() for r in rows}
    reviewed_counts = Counter(reviewed.values())
    require(
        report["commit"] == snapshot.commit
        and len(ids) == sum(len(rows) for rows in grouped.values())
        and confirmed <= reviewed.keys()
        and reviewed.items() <= ids.items()
        and {r["kind"]: (r["candidates"], r["reviewed"]) for r in report["rules"]}
        == {kind: (len(rows), reviewed_counts[kind]) for kind, rows in grouped.items()},
        "候选分组与已发布的异味报告不符，请重新分析该提交",
    )
    positions = defaultdict(list)
    for index, hit in enumerate(hits):
        origin = {k: v for k, v in hit.items() if k not in ("kind", "weight")}
        positions[origin_key(hit["kind"], origin)].append(index)

    records = []
    for kind, rows in grouped.items():
        for row in rows:
            cid = row["id"]
            status = (
                "confirmed"
                if cid in confirmed
                else "dismissed"
                if cid in reviewed
                else "pending"
            )
            origins = row.get("origins", [])
            links = []
            for origin in origins:
                if origin["tool"] != "AST":
                    indexes = positions.get(origin_key(kind, origin))
                    require(indexes, "找不到候选对应的原始扫描记录")
                    links.extend(
                        {"id": i, "tool": origin["tool"], "rule": origin["rule"]}
                        for i in indexes
                    )
            records.append(
                {
                    "id": cid,
                    "kind": kind,
                    "status": status,
                    "signal": row["signal"],
                    "tools": sorted({o["tool"] for o in origins}) or ["AST"],
                    "hits": links,
                    "sites": [
                        {**s, "blob": snapshot.tree[s["path"]][0]} for s in row["sites"]
                    ],
                }
            )
    return {
        "schema": 1,
        "commit": snapshot.commit,
        "scanFingerprint": report.get("scanFingerprint"),
        "groups": records,
    }
