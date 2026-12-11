"""Validate interpretations separately from physical facts, then publish atomically."""

import base64
import html
import math
import re
from hashlib import sha256

from . import VERSION
from .index import ROOT, profile
from .intent import verify_intent
from .object_refs import (
    OBJECT_INDEX_SCHEMA,
    compile_objects,
    normalize_object_index,
)
from .store import Snapshot, ReaderError, atomic, json_bytes, saved

TONES = ("jade", "blue", "violet", "rose", "gold", "slate", "neutral")
IDENT = re.compile(r"^[a-zA-Z][a-zA-Z0-9_.-]{0,95}$")
RESERVED = {
    "__proto__",
    "prototype",
    "constructor",
    "toString",
    "valueOf",
    "hasOwnProperty",
}


def require(ok, message):
    if not ok:
        raise ReaderError(message)


def identifier(value):
    require(
        isinstance(value, str) and IDENT.fullmatch(value) and value not in RESERVED,
        f"无效标识符 {value!r}",
    )
    return value


def initial(snapshot, name):
    return {
        "schema": 1,
        "commit": snapshot.commit,
        "name": name,
        "model": None,
        "evidence": {},
        "packageAnalysis": {"floors": {}, "notes": {}},
    }


def load_analysis(snapshot, path=None):
    # A reviewed interpretation exists only for the baseline commit; any other commit,
    # and every reader without a baseline, starts from the physical facts.
    baseline = profile()
    seed = saved(baseline / "analysis.json") if baseline else None
    curated = bool(seed) and snapshot.commit == seed["commit"]
    if path:
        doc = saved(path)
    elif seed and curated:
        doc = seed
    else:
        doc = initial(snapshot, snapshot.repo.name)
    require(doc.get("schema") == 1, "无法读取该版本的解读文件")
    require(
        doc.get("commit") == snapshot.commit,
        "解读所属提交与目标提交不同。请对目标提交运行 analyze。",
    )
    return doc, curated


def bind_evidence(snapshot, evidence):
    bound = {}
    for key, proof in evidence.items():
        identifier(key)
        path = proof["path"]
        require(
            path in snapshot.tree and snapshot.tree[path][0] == proof["blob"],
            f"证据 {key} 的文件版本发生变化：{path}",
        )
        lines = snapshot.lines(path)
        require(
            isinstance(proof["title"], str)
            and proof["title"].strip()
            and proof["ranges"],
            f"证据 {key} 缺少标题或行区间",
        )
        blocks = []
        for first, last in proof["ranges"]:
            require(
                type(first) is int
                and type(last) is int
                and 1 <= first <= last <= len(lines),
                f"证据 {key} 行号越界：{path}",
            )
            blocks.append([first, lines[first - 1 : last]])
        bound[key] = {
            "title": proof["title"],
            "path": path,
            "blob": proof["blob"],
            "blocks": blocks,
        }
    return bound


def references(record, evidence, allow_empty=False):
    ids = record.get("refs", [])
    require(
        isinstance(ids, list)
        and (ids or allow_empty)
        and all(key in evidence for key in ids),
        f"判断缺少可定位证据：{str(record)[:130]}",
    )


def validate_object_index(index, snapshot):
    try:
        normalized = normalize_object_index(index, snapshot.commit)
    except ValueError as exc:
        raise ReaderError(str(exc)) from exc
    require(normalized["schema"] == OBJECT_INDEX_SCHEMA, "对象索引版本不受支持")
    require(
        normalized.get("commit") == snapshot.commit,
        "对象索引所属提交与目标提交不同",
    )
    require(
        isinstance(normalized.get("refs"), dict)
        and isinstance(normalized.get("fields"), dict),
        "对象索引缺少 refs 或 fields",
    )
    return normalized


def validate_groups(analysis, facts, evidence):
    children = {}
    for path, _, pkg, _ in facts["files"]:
        if not pkg:
            continue
        parts = path.split("/")
        for i, name in enumerate(parts):
            children.setdefault("/".join(parts[:i]), set()).add(name)
    floors, notes = analysis["floors"], analysis["notes"]
    for room, spec in floors.items():
        require(
            room in children
            and spec["mode"] in ("roles", "clusters")
            and spec["groups"],
            f"无效目录或分层类型：{room}",
        )
        seen, ids = set(), set()
        for group in spec["groups"]:
            gid = identifier(group["id"])
            require(
                gid not in ids and group["tone"] in TONES and group["members"],
                f"无效分组：{room}/{gid}",
            )
            ids.add(gid)
            if spec["mode"] == "roles":
                references(group, evidence, allow_empty=gid == "review")
            for name in group["members"]:
                path = "/".join(filter(None, (room, name)))
                require(
                    name in children[room] and name not in seen,
                    f"成员不在此层或重复归类：{path}",
                )
                seen.add(name)
                if spec["mode"] == "clusters":
                    require(
                        path in notes and notes[path]["why"],
                        f"成员缺少归类说明：{path}",
                    )
                    references(notes[path], evidence, allow_empty=gid == "review")
    for note in notes.values():
        references(note, evidence, allow_empty=True)


def validate_model(model, evidence, facts):
    if model is None:
        return
    nodes, edges, levels = model["nodes"], model["edges"], model["levels"]
    require(
        "system" in nodes and len(levels) == 3,
        "架构模型需要 system 节点和 C1–C3 三个图层",
    )
    for key, node in nodes.items():
        identifier(key)
        references(node, evidence)
        require(
            not node.get("pkg") or node["pkg"] in facts["locations"],
            f"组件对应包不存在：{key}",
        )
        require(
            all(
                isinstance(node.get(k), str)
                for k in ("name", "kind", "tag", "description", "boundary")
            ),
            f"组件说明不完整：{key}",
        )
        identifier(node["tone"])
    for key, edge in edges.items():
        identifier(key)
        references(edge, evidence)
        require(edge["from"] in nodes and edge["to"] in nodes, f"关系端点不存在：{key}")

    def layer(positions, wire_ids):
        require(set(positions) <= nodes.keys(), "图层含未知节点")
        for xy in positions.values():
            require(
                len(xy) == 2
                and all(
                    type(n) in (int, float) and math.isfinite(n) and 0 <= n <= 100
                    for n in xy
                ),
                "无效图层坐标",
            )
        require(
            all(
                k in edges and {edges[k]["from"], edges[k]["to"]} <= positions.keys()
                for k in wire_ids
            ),
            "图层含未知关系或跨层端点",
        )

    for lv in levels:
        layer(lv["nodes"], lv["edges"])
        require(not lv["nodes"] or lv["focus"] in lv["nodes"], "图层焦点不存在")
        if lv.get("compact"):
            require(lv["compact"].keys() == lv["nodes"].keys(), "移动图端点不一致")
            layer(lv["compact"], lv["edges"])
    for step in model.get("delivery", []):
        require(
            all(
                isinstance(step.get(field), str) and step[field].strip()
                for field in ("name", "description")
            ),
            "交付说明缺少标题或内容",
        )
        references(step, evidence)
    dep = model.get("deployment")
    if dep:
        for env in dep["environments"].values():
            for step in env["steps"]:
                references(step, evidence)
        remote = dep.get("remote")
        if remote:
            layer(remote["nodes"], remote["edges"])
            layer(remote["compact"], remote["edges"])
            for node in remote["overrides"].values():
                references(node, evidence)
    if model.get("scenario"):
        for rec in [
            *model["scenario"]["steps"],
            *model["scenario"]["branches"].values(),
        ]:
            references(rec, evidence)


def bind_scan_origins(snapshot, finding, evidence):
    origins = []
    for origin in finding.get("origins", []):
        refs = []
        for raw in origin["sites"]:
            path, first, end = raw["path"], raw["start"], raw["end"]
            require(
                path in snapshot.tree
                and type(first) is int
                and type(end) is int
                and any(
                    site["path"] == path
                    and site["start"] <= first <= end <= site["end"]
                    for site in finding["sites"]
                ),
                "扫描规则位置与候选实现不符",
            )
            lines = snapshot.lines(path)
            require(1 <= first <= end <= len(lines), "扫描规则行号越界")
            key = "scan-" + sha256(json_bytes([path, first, end])).hexdigest()[:16]
            evidence[key] = {
                "title": f"{path} · L{first}–{end}",
                "path": path,
                "blob": snapshot.tree[path][0],
                "blocks": [[first, lines[first - 1 : min(end, first + 11)]]],
            }
            refs.append(key)
        origins.append({**origin, "refs": refs})
    return {**finding, "origins": origins}


def _verify(snapshot, facts, analysis):
    evidence = bind_evidence(snapshot, analysis["evidence"])
    validate_model(analysis["model"], evidence, facts)
    validate_groups(analysis["packageAnalysis"], facts, evidence)
    intent_evidence = None
    if analysis.get("intent") is not None:
        intent_evidence = verify_intent(snapshot, analysis["intent"])
    report = analysis.get("smellReport")
    if report is not None:
        require(
            report["commit"] == snapshot.commit and report["schema"] in (1, 2),
            "异味报告的提交或版本无效",
        )
        proofs = bind_evidence(snapshot, report["evidence"])
        require(not evidence.keys() & proofs.keys(), "异味与架构证据 ID 冲突")
        for finding in report["findings"]:
            references(finding, proofs)
            sites = finding["sites"]
            covered = set()
            for ref in finding["refs"]:
                proof = proofs[ref]
                for first, lines in proof["blocks"]:
                    index = next(
                        (
                            i
                            for i, site in enumerate(sites)
                            if site["path"] == proof["path"]
                            and site["start"]
                            <= first
                            <= first + len(lines) - 1
                            <= site["end"]
                        ),
                        None,
                    )
                    require(index is not None, "异味证据与符号位置不符")
                    covered.add(index)
            require(len(covered) == len(sites) and sites, "异味来源未覆盖每处实现")
        evidence.update(proofs)
    return evidence, report, intent_evidence


def verify(snapshot, facts, analysis):
    """Check an interpretation against the snapshot before any of it is published.

    Returns the evidence, bound to the blobs and line ranges of the snapshot, and the
    smell report. An unfinished analysis is continued only when it passes these checks,
    so they are kept apart from the object index and the payload built below.
    """
    evidence, report, _ = _verify(snapshot, facts, analysis)
    return evidence, report


def materialize(snapshot, facts, analysis):
    evidence, report, intent_evidence = _verify(snapshot, facts, analysis)
    if report is not None and report["schema"] == 2:
        report = {
            **report,
            "findings": [
                bind_scan_origins(snapshot, f, evidence) for f in report["findings"]
            ],
        }
    object_index = validate_object_index(compile_objects(snapshot, facts), snapshot)
    payload = {
        **facts,
        "objectIndex": object_index,
        "schema": 1,
        "readerVersion": VERSION,
        "smellReport": {
            k: v for k, v in report.items() if k not in ("reviewed", "evidence")
        }
        if report
        else None,
        "commit": snapshot.commit,
        "name": analysis["name"],
        "model": analysis["model"],
        "packageAnalysis": analysis["packageAnalysis"],
        "evidence": evidence,
        "generation": analysis.get("generation", {}),
        "analysisId": sha256(json_bytes(analysis)).hexdigest()[:12],
    }
    if analysis.get("intent") is not None:
        payload["intent"] = analysis["intent"]
        payload["intentEvidence"] = intent_evidence
    return payload


def content_policy(script):
    """The content security policy of a page whose only executable script is ``script``.

    Paths, symbol names, source lines and model wording reach the page as text. Should
    any of them ever be parsed as markup, nothing in it can run: no inline or injected
    script (the page's own is admitted by the hash of its text), no plugin, no form
    target, no base URL, and no connection to another origin.
    """
    digest = base64.b64encode(sha256(script.encode("utf8")).digest()).decode("ascii")
    return (
        "default-src 'none'; "
        f"script-src 'sha256-{digest}'; "
        "style-src 'unsafe-inline'; "
        "img-src 'self' data:; "
        "connect-src 'self'; "
        "font-src 'self'; "
        "base-uri 'none'; "
        "form-action 'none'; "
        "object-src 'none'"
    )


def prepare_published_payload(payload, output):
    """Store managed object indexes beside a snapshot and return its HTML payload.

    The analysis result stays complete in memory for project aggregation. Managed
    snapshots persist the smaller browser payload so restart-time reads do not
    duplicate the object index in ``payload.json`` and ``index.html``.
    """
    ws = payload.get("workspace")
    folder = output.parent
    if not (ws and folder.parent.parent.name == "snapshots"):
        return payload

    repo = folder.parents[2] / "repos" / folder.parent.name
    cache = folder / "object-index-v1.json"
    legacy_cache = folder / "object-uses-v1.json"
    index = payload.get("objectIndex")
    if index is None:
        for candidate in (cache, legacy_cache):
            if not candidate.is_file():
                continue
            try:
                index = normalize_object_index(saved(candidate), payload["commit"])
            except ValueError:
                index = None
            if index is not None:
                break
    if index is None and repo.is_dir():
        index = compile_objects(Snapshot(repo, payload["commit"]), payload)
    if index is None:
        # A missing or stale cache leaves the browser on its documented
        # file-level fallback path when the source repository is unavailable.
        return payload

    index = normalize_object_index(index, payload["commit"])
    atomic(cache, json_bytes(index))
    published = {
        **payload,
        "objectIndexSchema": OBJECT_INDEX_SCHEMA,
        "objectIndexUrl": cache.name
        + (
            "?v=" + str(ws.get("version"))
            if isinstance(ws, dict) and ws.get("version")
            else ""
        ),
    }
    published.pop("objectIndex", None)
    return published


def publish(payload, output):
    # Managed project snapshots keep the large object index beside the HTML.
    # Standalone reader builds retain it inline so the resulting file stays portable.
    published = prepare_published_payload(payload, output)

    web = ROOT / "web"
    css = "\n".join(
        (web / p).read_text()
        for p in ("reader.css", "floor-plan.css", "assistant.css", "smells.css", "intent.css")
    )
    # One script in dependency order: the view factories first, the reader's core last.
    js = "\n".join(
        (web / p).read_text()
        for p in (
            "city.js",
            "floor-index.js",
            "floor-semantics.js",
            "floor-plan.js",
            "object-plan.js",
            "floor-reader.js",
            "chat-stream.js",
            "assistant.js",
            "smell-map.js",
            "smells.js",
            "source-view.js",
            "finder-view.js",
            "city-view.js",
            "curated-view.js",
            "map-view.js",
            "intent-map.js",
            "intent-view.js",
            "reader.js",
        )
    )
    shell = (
        (web / "shell.html")
        .read_text()
        .replace("<!-- AGENT_PANELS -->", (web / "assistant.html").read_text())
        .replace("/* READER_CSS */", css)
        .replace("/* READER_JS */", js)
    )
    shell = shell.replace("@@NAME@@", html.escape(published["name"])).replace(
        "@@COMMIT@@", published["commit"][:8]
    )
    # The hash covers exactly the text between the script tags.
    shell = shell.replace("@@POLICY@@", html.escape(content_policy(js)))
    atomic(
        output,
        shell.encode().replace(
            b"/* SNAPSHOT */", json_bytes(published).replace(b"<", b"\\u003c")
        ),
    )
