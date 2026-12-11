"""Snapshot-bound evidence for multi-repository synthesis and architecture Q&A."""

import re
from itertools import batched, islice

from .agent import Explorer, interpret
from .chat_activity import location, run_lookup
from .publication import require
from .relay import PROVIDER, text
from .store import json_bytes


def review_existing(snapshot, facts, doc, model, call, resume=None, keep=None):
    """Review the nodes of a published architecture against the same commit.

    The curated topology, navigation, drill-downs and environment overlays are retained.
    Nodes are reviewed in batches of six. ``keep`` receives the state after every model
    call and ``resume`` the state an interrupted call left, which names the batch that
    was open; the batches before it are already in ``doc``.
    """
    explorer = Explorer(snapshot, facts)
    items = list(doc["model"]["nodes"].items())
    state = resume if isinstance(resume, dict) else {}
    state["kind"] = "review"
    if type(state.get("batch")) is not int or state["batch"] < 0:
        state["batch"] = 0
    for index, batch in enumerate(batched(items, 6)):
        if index < state["batch"]:
            continue
        context = []
        for key, node in batch:
            samples = []
            for ref in node["refs"][:3]:
                proof = doc["evidence"][ref]
                first, last = proof["ranges"][0]
                samples.append(
                    {
                        "ref": ref,
                        "path": proof["path"],
                        "lines": snapshot.lines(proof["path"])[
                            first - 1 : min(last, first + 15)
                        ],
                    }
                )
            context.append(
                {
                    "id": key,
                    "name": node["name"],
                    "current": node["description"],
                    "sources": samples,
                }
            )

        def accept(result, context=context):
            updates = result["nodes"]
            expected = {item["id"]: item for item in context}
            require(
                isinstance(updates, list)
                and len(updates) == len(expected)
                and {x["id"] for x in updates} == expected.keys(),
                "请返回本批每个节点",
            )
            validated = []
            for row in updates:
                require(
                    row["ref"] in {s["ref"] for s in expected[row["id"]]["sources"]},
                    "节点引用需要来自该节点的 sources",
                )
                validated.append(
                    (
                        row["id"],
                        text(row["description"], 1000),
                        text(row["boundary"], 1000),
                    )
                )
            for key, description, boundary in validated:
                doc["model"]["nodes"][key].update(
                    description=description, boundary=boundary
                )

        interpret(
            explorer,
            call,
            '复核已确认的架构拓扑，按源码重新描述职责与边界。输出 {"nodes":[{"id":"原ID","description":"具体职责","boundary":"职责边界","ref":"该节点 sources 中的原始 ref"}]}。此任务直接用 sources 的原始 ref。',
            context,
            accept,
            state,
            keep,
        )
        state.update(batch=index + 1, calls=0, feedback=[])
        if keep:
            keep(state)
    doc.setdefault("generation", {})["system"] = {
        "provider": PROVIDER,
        "model": model,
        "rounds": getattr(call, "rounds", len(items)),
        "method": 2,
        "review": "保留已核对的拓扑、场景与部署视图，按固定版本源码更新节点解读。",
    }


def source_excerpt(payload, ref):
    proof = payload["evidence"][ref]
    first, lines = proof["blocks"][0]
    return {
        "ref": ref,
        "path": proof["path"],
        "first": first,
        "lines": [s[:220] for s in lines[:12]],
    }


def overview(name, payloads, call):
    cards = []
    for rid, data in payloads.items():
        model = data.get("model") or {}
        nodes = list(model.get("nodes", {}).values())
        refs = list(
            dict.fromkeys(
                [r for n in nodes for r in n["refs"]] + list(data["evidence"])
            )
        )[:18]
        cards.append(
            {
                "id": rid,
                "name": data["name"],
                "components": [
                    {k: n.get(k) for k in ("name", "description", "refs")}
                    for n in nodes
                ],
                "sources": [source_excerpt(data, r) for r in refs],
            }
        )
    if len(cards) == 1:
        node = (
            (next(iter(payloads.values())).get("model") or {})
            .get("nodes", {})
            .get("system", {})
        )
        return {"summary": node.get("description", name), "edges": []}
    prompt = (
        '根据多个仓库各自的固定版本源码解释项目。输出 {"summary":"一段具体职责", "edges":[{"from":"调用方仓库id","to":"被调用方仓库id","label":"具体接口或契约","fromRef":"调用方来源ref","toRef":"被调用方来源ref"}]}。'
        "只有双方源码可识别同一接口、依赖包或协议时才画边。仅主题相似或单侧提及，请省略。没有证据返回空数组。\n"
        + json_bytes({"project": name, "repos": cards}).decode()
    )
    for attempt in range(3):
        try:
            result = call(prompt)
            summary = text(result["summary"], 2000)
            edges = []
            allowed = {c["id"]: {s["ref"] for s in c["sources"]} for c in cards}
            for edge in result["edges"]:
                a, b = edge["from"], edge["to"]
                require(
                    a != b
                    and edge["fromRef"] in allowed[a]
                    and edge["toRef"] in allowed[b],
                    "跨仓关系需要来自两个端点的源码",
                )
                edges.append(
                    {
                        "from": a,
                        "to": b,
                        "label": text(edge["label"], 250),
                        "fromRef": edge["fromRef"],
                        "toRef": edge["toRef"],
                    }
                )
            return {"summary": summary, "edges": edges}
        except (ValueError, KeyError, TypeError) as exc:
            if attempt == 2:
                raise
            prompt += "\n请修正输出：" + str(exc)[:200]


def intent_context(data, pick):
    """Return a concise summary and anchor keys for the current intent-view selection."""
    intent = data.get("intent")
    if not isinstance(intent, dict) or pick.get("view") != "intent":
        return None, []
    summary = {}
    anchors = []

    def push(item):
        if isinstance(item, dict) and item.get("p") and item.get("l"):
            anchors.append(f"{item['p']}:{item['l']}")

    mechs = {m["id"]: m for m in intent.get("mechanisms", [])}
    concepts = {c["id"]: c for c in intent.get("concepts", [])}
    if cid := pick.get("concept"):
        if concept := concepts.get(cid):
            summary["concept"] = {"id": cid, "name": concept["name"], "job": concept["job"]}
            for part in concept.get("parts", []):
                anchors.append(f"{part['door']}:{part['l']}")
    if mid := pick.get("mechanism"):
        if mech := mechs.get(mid):
            summary["mechanism"] = {"id": mid, "title": mech["title"], "question": mech["question"]}
            step_no = pick.get("intentStep")
            step = next(
                (s for s in mech.get("steps", []) if str(s["n"]) == str(step_no)),
                None,
            )
            if step:
                summary["step"] = {
                    "n": step["n"],
                    "title": step["title"],
                    "does": step.get("does", ""),
                }
                for ev in step.get("evidence", []):
                    push(ev)
    if tid := pick.get("topic"):
        topic = next(
            (t for t in (intent.get("crosscut") or {}).get("topics", []) if t["id"] == tid),
            None,
        )
        if topic:
            summary["topic"] = {"id": tid, "title": topic["title"]}
            for item in topic.get("items", [])[:4]:
                for ev in item.get("ev", []):
                    push(ev)
    if did := pick.get("decision"):
        dec = next(
            (d for d in (intent.get("decisions") or {}).get("list", []) if d["id"] == did),
            None,
        )
        if dec:
            summary["decision"] = {"id": did, "t": dec["t"], "alt": dec["alt"]}
            for ev in dec.get("ev", []):
                push(ev)
    if tbl := pick.get("table"):
        graph = intent.get("graph") or {}
        table = next((t for t in graph.get("tables", []) if t["name"] == tbl), None)
        if table:
            summary["table"] = {"name": tbl, "owner": table["owner"]}
            push(table.get("at"))
            for rel in graph.get("rels", []):
                if rel["a"] == tbl or rel["b"] == tbl:
                    push(rel.get("at"))
                    for ev in rel.get("ev", []):
                        push(ev)
    # A line of the global map: the relation between two of its tables.
    from_table, to_table = pick.get("fromTable"), pick.get("toTable")
    if from_table and to_table:
        graph = intent.get("graph") or {}
        tables = {t["name"]: t for t in graph.get("tables", [])}
        rel = next(
            (r for r in graph.get("rels", []) if r["a"] == from_table and r["b"] == to_table),
            None,
        )
        if rel:
            summary["relation"] = {
                "from": from_table,
                "to": to_table,
                "column": rel["t"],
                "foreignKey": rel["fk"],
                "owners": [tables[name].get("owner") for name in (from_table, to_table)],
            }
            for name in (from_table, to_table):
                push(tables[name].get("at"))
            push(rel.get("at"))
            for ev in rel.get("ev") or []:
                push(ev)
    return summary or None, list(dict.fromkeys(anchors))


def chat(
    project,
    repos,
    selection,
    question,
    history,
    call,
    project_view=None,
    notify=lambda *_: None,
):
    """repos maps immutable repository ids to (Snapshot, materialized payload)."""
    sources, explorers, cards = {}, {}, []

    def add(rid, sample, blob):
        ref = f"{rid}:{sample['ref']}"
        sources[ref] = {
            **sample,
            "ref": ref,
            "repo": rid,
            "commit": repos[rid][0].commit,
            "blob": blob,
        }
        return {k: v for k, v in sources[ref].items() if k not in ("blob", "commit")}

    project_view = project_view or {}
    contracts = project_view.get("edges", [])
    terms = {s.casefold() for s in re.findall(r"[\w./-]{2,}", question)}
    for rid, (snap, data) in repos.items():
        x = explorers[rid] = Explorer(snap, data)
        model = data.get("model") or {}
        nodes = model.get("nodes", {})
        pick = selection if len(repos) == 1 else {}
        node = nodes.get(pick.get("node"), {})
        pkg = pick.get("pkg") or node.get("pkg")
        room = pick.get("room") or data["locations"].get(pkg, "")
        path = pick.get("file")
        edge = model.get("edges", {}).get(pick.get("edge"), {})
        finding = next(
            (
                f
                for f in (data.get("smellReport") or {}).get("findings", [])
                if f["id"] == pick.get("smell")
            ),
            {},
        )
        refs = [*finding.get("refs", []), *edge.get("refs", []), *node.get("refs", [])]
        for contract in contracts:
            if contract["from"] == rid:
                refs.append(contract["fromRef"])
            if contract["to"] == rid:
                refs.append(contract["toRef"])
        env = (
            (model.get("deployment") or {})
            .get("environments", {})
            .get(pick.get("env"), {})
        )
        for stage in env.get("steps", []):
            if pick.get("stage") and pick["stage"] in (
                stage.get("id"),
                stage.get("name"),
            ):
                refs.extend(stage.get("refs", []))
        floor = data["packageAnalysis"]["floors"].get(room, {})
        for g in floor.get("groups", []):
            if g["id"] == pick.get("group"):
                refs.extend(g.get("refs", []))
        for key, n in nodes.items():
            if n["name"] in question or any(
                t in (key + " " + str(n.get("pkg", ""))).lower() for t in terms
            ):
                refs.extend(n["refs"])
        refs.extend(nodes.get("system", {}).get("refs", []))
        samples = [
            add(rid, source_excerpt(data, r), data["evidence"][r]["blob"])
            for r in islice(
                (r for r in dict.fromkeys(refs) if r in data["evidence"]), 7
            )
        ]
        selected_intent, intent_keys = intent_context(data, pick)
        intent_ev = data.get("intentEvidence") or {}
        for idx, key in enumerate(islice((k for k in intent_keys if k in intent_ev), 6), 1):
            ev = intent_ev[key]
            first, lines = ev["blocks"][0]
            samples.append(
                add(
                    rid,
                    {
                        "ref": f"intent-{idx}",
                        "path": ev["path"],
                        "first": first,
                        "lines": [s[:220] for s in lines[:12]],
                    },
                    ev["blob"],
                )
            )

        def add_sample(s, samples=samples, rid=rid, snap=snap):
            if s:
                samples.append(add(rid, s, snap.tree[s["path"]][0]))

        if samples:
            notify(
                "context",
                f"载入 {len(samples)} 段已发布源码 · {data['name']}",
                "\n".join(location(s) for s in samples),
            )
        if path in x.files and snap.lines(path) and not finding:
            add_sample(run_lookup(x, rid, "read", path, 1, notify, "当前文件"))
        if room:
            candidates = [p for p in x.files if p.startswith(room.rstrip("/") + "/")]
            if candidates:
                representative = x.representative(candidates)
                add_sample(representative)
                if representative:
                    notify("context", "载入目录代表实现", location(representative))
        deps = {}
        if pkg in data["locations"]:
            for op in ("incoming", "outgoing"):
                rows = run_lookup(x, rid, op, pkg, 1, notify, "当前包", limit=6)
                deps[op] = [
                    {k: v for k, v in row.items() if k != "example"} for row in rows
                ]
                for row in rows[:2]:
                    add_sample(row["example"])
        cards.append(
            {
                "repo": rid,
                "name": data["name"],
                "commit": snap.commit,
                "selection": pick,
                "components": {k: v["name"] for k, v in nodes.items()},
                "selectedDescription": node.get("description"),
                "selectedFinding": {
                    k: finding[k]
                    for k in ("kind", "signal", "origins", "observation", "impact", "action")
                    if k in finding
                },
                **({"selectedIntent": selected_intent} if selected_intent else {}),
                "roleGroups": [g["name"] for g in floor.get("groups", [])],
                "deps": deps,
                "sources": samples,
            }
        )
    prefix = (
        '基于固定提交回答读者的问题。可以多轮查找，用 {"query":{"repo":"仓库id","op":"files|locate|read|incoming|outgoing","value":"符号、路径或包","line":1}}。'
        "repo 取 repos[].repo。用户点名要求定位符号、读实现或片段缺少关键调用点时，先查 locate 或 read。"
        '可在 query 或最终回答之前提供 "checks":[{"focus":"面向读者的一句查证目标，如核对某个事件的发布点"}]。只描述要核实的事实。'
        '最终对象包含 {"answer":"简体中文回答","refs":["仓库id:证据ref"]}，对可验证结论引用本轮 sources 中完整 ref，依据不足时说明。回答可以用 [1] 等标出 refs 的顺序。\n'
    )
    prompt = (
        prefix
        + json_bytes(
            {
                "project": project,
                "overview": project_view.get("summary", ""),
                "contracts": contracts,
                "repos": cards,
                "previousTurns": history,
                "question": question,
            }
        ).decode()
    )
    for attempt in range(5):
        try:
            result = call(prompt)
            queries = [result["query"]] if "query" in result else result.get("queries")
            if queries is not None:
                require(
                    attempt < 3
                    and isinstance(queries, list)
                    and 1 <= len(queries) <= 5,
                    "取证轮次已结束，请基于已有源码返回回答",
                )
                for query in queries:
                    require(isinstance(query, dict), "查询必须包含 op 和 value")
                    rid, op, value = (
                        query.get("repo"),
                        query.get("op"),
                        query.get("value"),
                    )
                    if not rid and len(explorers) == 1:
                        rid = next(iter(explorers))
                    elif rid not in explorers:
                        aliases = [
                            card["repo"] for card in cards if card["name"] == rid
                        ]
                        if len(aliases) == 1:
                            rid = aliases[0]
                    require(
                        rid in explorers
                        and op in ("files", "read", "locate", "incoming", "outgoing")
                        and isinstance(value, str)
                        and 0 < len(value) <= 1500,
                        "未知仓库、操作或无效查询参数",
                    )
                    x = explorers[rid]
                    answer = run_lookup(
                        x,
                        rid,
                        op,
                        value,
                        query.get("line", 1),
                        notify,
                        "Agent 调用",
                        limit=10 if op in ("incoming", "outgoing") else None,
                    )
                    if op == "read":
                        answer = add(rid, answer, x.snapshot.tree[answer["path"]][0])
                    elif op in ("incoming", "outgoing"):
                        for row in answer:
                            sample = row["example"]
                            row["example"] = add(
                                rid, sample, x.snapshot.tree[sample["path"]][0]
                            )
                    prompt += (
                        "\n" + json_bytes({"query": query, "result": answer}).decode()
                    )
                continue
            answer, refs = result["answer"], result["refs"]
            require(
                isinstance(answer, str)
                and 0 < len(answer.strip()) <= 12000
                and isinstance(refs, list)
                and len(refs) <= 12
                and all(r in sources for r in refs),
                "回答或证据引用无效",
            )
            notify(
                "validation",
                "核对回答引用",
                f"{len(dict.fromkeys(refs))} 段引用已匹配本轮固定快照的源码",
            )
            return {
                "answer": answer,
                "sources": [sources[r] for r in dict.fromkeys(refs)][:12],
            }
        except (ValueError, KeyError, TypeError) as exc:
            if attempt == 4:
                raise
            notify(
                "retry",
                "重新核对查询或引用",
                "本轮输出未通过校验，正在使用已有证据修正。",
            )
            prompt += "\n请修正输出，仅用已有证据：" + str(exc)[:180]
