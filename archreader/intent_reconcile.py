"""Deterministic reconciliation engine for the design-intent layer (COMPREHENSION 4.2 steps 2 & 7, 4.3).

Compares an ``intent`` model against physical ``Snapshot`` facts, static imports,
extracted feature/entrypoint inventories and replayed SQL migrations. Produces
countable findings and ready-to-attach ``calibrate.reflexion`` candidates.
"""

import re
from collections import defaultdict
from pathlib import PurePosixPath

from .intent_facts import extract_intent_facts

_SYM_TOKEN = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def _safe_ev(snapshot, anchors):
    """Keep only verified non-blank anchors present in ``snapshot``."""
    out = []
    seen = set()
    for a in anchors:
        if not isinstance(a, dict):
            continue
        p, l = a.get("p"), a.get("l")
        if not (isinstance(p, str) and type(l) is int and l >= 1 and p in snapshot.tree):
            continue
        lines = snapshot.lines(p)
        if not (1 <= l <= len(lines) and lines[l - 1].strip()):
            continue
        key = (p, l)
        if key in seen:
            continue
        seen.add(key)
        item = {"p": p, "l": l}
        if isinstance(a.get("sym"), str) and a["sym"].strip():
            item["sym"] = a["sym"].strip()[:120]
        out.append(item)
    return out


def _norm(text):
    return re.sub(r"\s+", " ", str(text or "")).strip().casefold()


def reconcile_features(inventories, features):
    """Check feature inventory coverage and uniqueness (4.2 step 2 & 4.3 row 1)."""
    result = {
        "checkedSources": 0,
        "unassigned": [],
        "duplicates": [],
        "countMismatches": [],
        "unreadRows": [],
    }
    if not isinstance(features, dict):
        return result
    extracted_by_id = {s["id"]: s for s in (inventories or {}).get("sources", [])}
    rows = features.get("rows") or []
    for row in rows:
        cls = row.get("cls")
        if cls not in ("main", "infra"):
            result["unreadRows"].append(
                {
                    "name": row.get("name", ""),
                    "cls": cls or "",
                    "where": row.get("where", ""),
                }
            )
    for src in features.get("sources") or []:
        sid = src.get("id")
        if sid not in extracted_by_id:
            continue
        result["checkedSources"] += 1
        ext = extracted_by_id[sid]
        ext_items = ext.get("items") or []
        # Check count text mentions the extracted total when digits are present.
        nums = [int(n) for n in re.findall(r"\d+", str(src.get("count", "")))]
        if nums and ext["total"] not in nums:
            result["countMismatches"].append(
                {
                    "source": sid,
                    "name": ext["name"],
                    "declared": src.get("count", ""),
                    "actual": ext["total"],
                }
            )
        # Collect every assignment for this source across feature rows.
        assigned_counts = defaultdict(list)
        for row in rows:
            vals = row.get(sid)
            if not isinstance(vals, list):
                continue
            for val in vals:
                assigned_counts[_norm(val)].append(row.get("name", ""))
        for key, row_names in assigned_counts.items():
            if len(row_names) > 1:
                result["duplicates"].append(
                    {
                        "source": sid,
                        "item": key,
                        "rows": row_names,
                    }
                )
        assigned_keys = set(assigned_counts)
        for item in ext_items:
            candidates = {
                _norm(item.get("name")),
                _norm(item.get("slug")),
                _norm(item.get("path")),
                _norm(PurePosixPath(item["path"]).stem) if item.get("path") else "",
            } - {""}
            if not (candidates & assigned_keys):
                # Also accept substring match when row lists a shortened label or route prefix.
                if not any(
                    (c in ak or ak in c) and min(len(c), len(ak)) >= 2
                    for c in candidates
                    for ak in assigned_keys
                ):
                    result["unassigned"].append(
                        {
                            "source": sid,
                            "sourceName": ext["name"],
                            "item": item.get("name") or item.get("path", ""),
                            "path": item.get("path", ""),
                            "line": item.get("line", 1),
                        }
                    )
    return result


def concept_packages(facts, intent):
    """Map each concept ID to the set of physical packages it covers in ``facts``."""
    locations = facts.get("locations") or {}
    file_to_pkg = {row[0]: row[2] for row in facts.get("files", []) if row[2]}
    pkg_list = list(locations)
    mapping = {c["id"]: set() for c in intent.get("concepts") or []}

    def add_path(cid, path):
        if not path or cid not in mapping:
            return
        if path in file_to_pkg:
            mapping[cid].add(file_to_pkg[path])
            return
        if path in locations:
            mapping[cid].add(path)
            return
        prefix = path.rstrip("/") + "/"
        for fpath, pkg in file_to_pkg.items():
            if fpath.startswith(prefix):
                mapping[cid].add(pkg)
        for pkg in pkg_list:
            room = locations.get(pkg, "")
            if room and (room == path.rstrip("/") or room.startswith(prefix)):
                mapping[cid].add(pkg)

    for concept in intent.get("concepts") or []:
        cid = concept["id"]
        for part in concept.get("parts") or []:
            add_path(cid, part.get("door"))

    for cid, spec in (intent.get("inside") or {}).items():
        if cid not in mapping:
            continue
        for pk in spec.get("pk") or []:
            add_path(cid, pk.get("name"))
            if pk.get("ts"):
                add_path(cid, pk["ts"])
        for ent in spec.get("ents") or []:
            at = ent.get("at") or {}
            if ent.get("kind") != "表":
                add_path(cid, at.get("p"))

    return mapping


def reconcile_reflexion(snapshot, facts, intent):
    """Compare drawn mechanism steps against static package imports (consistent / absent / divergent)."""
    cmap = concept_packages(facts, intent)
    concept_names = {c["id"]: c["name"] for c in intent.get("concepts") or []}
    static_edges = defaultdict(int)
    for src_pkg, dst_pkg, stmts in facts.get("imports") or []:
        static_edges[(src_pkg, dst_pkg)] += len(stmts)

    # Concept-level static imports (excluding self-edges and concepts without mapped packages).
    static_concept = defaultdict(int)
    static_pkg_pairs = defaultdict(list)
    cids = sorted(cmap)
    for a in cids:
        for b in cids:
            if a == b or not cmap[a] or not cmap[b]:
                continue
            for pa in cmap[a]:
                for pb in cmap[b]:
                    count = static_edges.get((pa, pb), 0)
                    if count:
                        static_concept[(a, b)] += count
                        static_pkg_pairs[(a, b)].append((pa, pb, count))

    # Mechanism-level directed steps (excluding self-edges).
    mech_edges = defaultdict(list)
    for mech in intent.get("mechanisms") or []:
        mid = mech["id"]
        for step in mech.get("steps") or []:
            a, b = step.get("from"), step.get("to")
            if a and b and a != b:
                mech_edges[(a, b)].append(
                    {
                        "m": mid,
                        "title": mech.get("title", mid),
                        "n": step["n"],
                        "verb": step.get("verb", ""),
                        "ev": _safe_ev(snapshot, step.get("evidence") or []),
                    }
                )

    consistent, absent, divergent = [], [], []
    for (a, b), steps in sorted(mech_edges.items()):
        count = static_concept.get((a, b), 0)
        entry = {
            "from": a,
            "fromName": concept_names.get(a, a),
            "to": b,
            "toName": concept_names.get(b, b),
            "steps": [{"m": s["m"], "n": s["n"], "verb": s["verb"]} for s in steps],
            "staticCount": count,
            "ev": steps[0]["ev"][:2],
        }
        if count > 0:
            consistent.append(entry)
        else:
            entry["unmapped"] = not (cmap.get(a) and cmap.get(b))
            absent.append(entry)

    for (a, b), count in sorted(static_concept.items(), key=lambda kv: (-kv[1], kv[0])):
        if (a, b) not in mech_edges:
            pairs = sorted(static_pkg_pairs[(a, b)], key=lambda x: -x[2])[:3]
            divergent.append(
                {
                    "from": a,
                    "fromName": concept_names.get(a, a),
                    "to": b,
                    "toName": concept_names.get(b, b),
                    "staticCount": count,
                    "reverseDrawn": (b, a) in mech_edges,
                    "packages": [{"from": pa, "to": pb, "count": c} for pa, pb, c in pairs],
                }
            )

    return {
        "consistent": consistent,
        "absent": absent,
        "divergent": divergent,
        "mappedConcepts": {cid: sorted(pkgs) for cid, pkgs in cmap.items() if pkgs},
    }


def reconcile_entries(inventories, intent):
    """Find code entrypoints neither claimed by any mechanism nor classified in feature rows."""
    claimed_paths = set()
    claimed_syms = set()
    for mech in intent.get("mechanisms") or []:
        for step in mech.get("steps") or []:
            for ev in step.get("evidence") or []:
                if isinstance(ev, dict):
                    if ev.get("p"):
                        claimed_paths.add(ev["p"])
                    if ev.get("sym"):
                        claimed_syms.add(_norm(ev["sym"]))
    for c in intent.get("concepts") or []:
        for part in c.get("parts") or []:
            if part.get("door"):
                claimed_paths.add(part["door"])
            if part.get("sym"):
                claimed_syms.add(_norm(part["sym"]))

    classified_by_src = defaultdict(set)
    for row in (intent.get("features") or {}).get("rows") or []:
        for key, vals in row.items():
            if isinstance(vals, list):
                for v in vals:
                    classified_by_src[key].add(_norm(v))

    claimed, unclaimed = [], []
    entry_source_ids = {"routes", "cli", "sql", "background"}
    for src in (inventories or {}).get("sources", []):
        sid = src["id"]
        if sid not in entry_source_ids:
            continue
        for item in src.get("items") or []:
            name = item.get("name", "")
            path = item.get("path", "")
            line = item.get("line", 1)
            norm_name = _norm(name)
            handler = _norm(item.get("handler", ""))
            is_claimed = (
                (path and path in claimed_paths)
                or (norm_name and norm_name in claimed_syms)
                or (handler and handler in claimed_syms)
                or any(
                    norm_name == v or (len(norm_name) >= 2 and (norm_name in v or v in norm_name))
                    for v in classified_by_src.get(sid, ())
                )
            )
            record = {
                "source": sid,
                "sourceName": src["name"],
                "name": name,
                "path": path,
                "line": line,
            }
            if is_claimed:
                claimed.append(record)
            else:
                unclaimed.append(record)
    return {"claimed": claimed, "unclaimed": unclaimed}


def _symbol_matches_line(snapshot, facts_syms, extra_syms, path, line, sym):
    """Check whether ``sym`` appears near ``line`` in ``path`` or in its declared symbols."""
    if not sym or not sym.strip() or path not in snapshot.tree:
        return True
    tokens = _SYM_TOKEN.findall(sym)
    if not tokens:
        return True
    # Match the most specific identifier (e.g. ``Method`` in ``Recv.Method`` or ``pkg.Func``).
    target = tokens[-1]
    lines = snapshot.lines(path)
    lo = max(0, line - 3)
    hi = min(len(lines), line + 2)
    window = "\n".join(lines[lo:hi])
    if re.search(rf"\b{re.escape(target)}\b", window):
        return True
    for declared in facts_syms.get(path, ()):
        if declared == target or declared.endswith("." + target):
            return True
    for declared in extra_syms.get(path, ()):
        if declared == target or declared.endswith("." + target):
            return True
    return False


def reconcile_entities(snapshot, facts, migrations, intent, extra_symbols=None):
    """Align intent tables, foreign keys and code symbols against migrations and source files."""
    table_issues = []
    fk_issues = []
    symbol_issues = []

    mig_tables = (migrations or {}).get("tables") or {}
    mig_fks = (migrations or {}).get("foreignKeys") or []
    graph = intent.get("graph") or {}
    graph_tables = {t["name"]: t for t in graph.get("tables") or []}

    # 1. Tables and columns vs replayed migrations
    if mig_tables:
        for tname, tinfo in graph_tables.items():
            if tname.lower() not in mig_tables:
                table_issues.append(
                    {
                        "kind": "missing-table",
                        "table": tname,
                        "detail": f"全局图登记了表 {tname}，但迁移脚本回放结果中没有这张表。",
                        "ev": _safe_ev(snapshot, [tinfo.get("at")]),
                    }
                )
        for cid, spec in (intent.get("inside") or {}).items():
            for ent in spec.get("ents") or []:
                if ent.get("kind") != "表":
                    continue
                tname = ent["name"].lower()
                if tname not in mig_tables:
                    table_issues.append(
                        {
                            "kind": "missing-table",
                            "concept": cid,
                            "table": ent["name"],
                            "detail": f"组件 {cid} 的表实体 {ent['name']} 未出现在迁移回放的当前表集合中。",
                            "ev": _safe_ev(snapshot, [ent.get("at")]),
                        }
                    )
                    continue
                dropped = {d["name"]: d for d in mig_tables[tname].get("droppedColumns") or []}
                for raw_field in ent.get("fields") or []:
                    col = raw_field.split()[0].strip().rstrip(":,").lower()
                    if col in dropped:
                        table_issues.append(
                            {
                                "kind": "dropped-column",
                                "concept": cid,
                                "table": ent["name"],
                                "column": col,
                                "detail": f"表 {ent['name']} 的字段 {col} 已在后续迁移中被删除（{dropped[col]['at']['p']}:L{dropped[col]['at']['l']}）。",
                                "ev": _safe_ev(snapshot, [dropped[col]["at"], ent.get("at")]),
                            }
                        )

        # 2. Foreign keys between graphed tables vs graph.rels
        graph_rel_map = {}
        for rel in graph.get("rels") or []:
            key = (rel["a"].lower(), rel["b"].lower(), rel["t"].lower())
            graph_rel_map[key] = rel

        mig_fk_keys = set()
        for fk in mig_fks:
            a, b, col = fk["a"].lower(), fk["b"].lower(), fk["t"].lower()
            mig_fk_keys.add((a, b, col))
            if a in {n.lower() for n in graph_tables} and b in {n.lower() for n in graph_tables}:
                existing = graph_rel_map.get((a, b, col))
                if existing is None:
                    fk_issues.append(
                        {
                            "kind": "missing-fk",
                            "a": fk["a"],
                            "b": fk["b"],
                            "column": fk["t"],
                            "detail": f"迁移脚本定义了外键 {fk['a']}.{fk['t']} → {fk['b']}，但全局图关系里缺少这条外键。",
                            "ev": _safe_ev(snapshot, [fk["at"]]),
                        }
                    )
                elif not existing.get("fk"):
                    fk_issues.append(
                        {
                            "kind": "fk-marked-convention",
                            "a": fk["a"],
                            "b": fk["b"],
                            "column": fk["t"],
                            "detail": f"全局图把 {fk['a']}.{fk['t']} → {fk['b']} 标成了代码约定，但迁移脚本定义了真实外键。",
                            "ev": _safe_ev(snapshot, [fk["at"]]),
                        }
                    )

        for (a, b, col), rel in graph_rel_map.items():
            if rel.get("fk") and (a, b, col) not in mig_fk_keys:
                fk_issues.append(
                    {
                        "kind": "unverified-fk",
                        "a": rel["a"],
                        "b": rel["b"],
                        "column": rel["t"],
                        "detail": f"全局图把 {rel['a']}.{rel['t']} → {rel['b']} 标为数据库外键，但迁移回放未找到对应外键约束。",
                        "ev": _safe_ev(snapshot, [rel.get("at"), *(rel.get("ev") or [])]),
                    }
                )

    # 3. Symbol presence check across all anchors carrying `sym`
    facts_syms = {
        row[0]: [s[0] for s in row[3]] for row in (facts or {}).get("files", [])
    }
    extra_syms = {
        p: [s[0] for s in rows]
        for p, rows in ((extra_symbols or {}).get("symbols") or {}).items()
    }

    def check_anchor(anchor, where):
        if not isinstance(anchor, dict):
            return
        p, l, sym = anchor.get("p"), anchor.get("l"), anchor.get("sym")
        if p and type(l) is int and sym:
            if not _symbol_matches_line(snapshot, facts_syms, extra_syms, p, l, sym):
                symbol_issues.append(
                    {
                        "where": where,
                        "path": p,
                        "line": l,
                        "sym": sym,
                        "detail": f"{where} 在 {p}:L{l} 附近未找到符号 {sym}。",
                        "ev": _safe_ev(snapshot, [{"p": p, "l": l}]),
                    }
                )

    for c in intent.get("concepts") or []:
        for part in c.get("parts") or []:
            if part.get("sym"):
                check_anchor(
                    {"p": part.get("door"), "l": part.get("l"), "sym": part.get("sym")},
                    f"组件 {c['name']} 前门",
                )
    for mech in intent.get("mechanisms") or []:
        for step in mech.get("steps") or []:
            for ev in step.get("evidence") or []:
                check_anchor(ev, f"机制「{mech.get('title', mech['id'])}」第 {step['n']} 步")
    for cid, spec in (intent.get("inside") or {}).items():
        for ent in spec.get("ents") or []:
            check_anchor(ent.get("at"), f"组件 {cid} 实体 {ent.get('name', '')}")
    for topic in (intent.get("crosscut") or {}).get("topics") or []:
        for item in topic.get("items") or []:
            for ev in item.get("ev") or []:
                check_anchor(ev, f"横切规则「{topic.get('title', '')}」")
    for dec in (intent.get("decisions") or {}).get("list") or []:
        for ev in dec.get("ev") or []:
            check_anchor(ev, f"设计决策 {dec.get('id', '')}")

    return {
        "tableIssues": table_issues,
        "fkIssues": fk_issues,
        "symbolIssues": symbol_issues,
    }


def _concept_and_why_stats(intent):
    used = set()
    total_steps = 0
    by_src = {"comment": 0, "doc": 0, "code": 0, "empty": 0}
    for mech in intent.get("mechanisms") or []:
        for step in mech.get("steps") or []:
            total_steps += 1
            if step.get("from"):
                used.add(step["from"])
            if step.get("to"):
                used.add(step["to"])
            for cid in step.get("focus") or []:
                used.add(cid)
            why = (step.get("why") or "").strip()
            src = (step.get("whySrc") or "").strip()
            if why and src in ("comment", "doc", "code"):
                by_src[src] += 1
            elif why:
                by_src["code"] += 1
            else:
                by_src["empty"] += 1
    unused = [
        {"id": c["id"], "name": c["name"], "role": c.get("role", "")}
        for c in intent.get("concepts") or []
        if c["id"] not in used
    ]
    return {
        "unusedConcepts": unused,
        "steps": total_steps,
        "whyBySource": by_src,
    }


def reconcile_intent(snapshot, facts, intent, extracted=None):
    """Run all deterministic reconciliation checks and emit ``calibrate.reflexion`` candidates."""
    extracted = extracted if extracted is not None else extract_intent_facts(snapshot, facts)
    inventories = extracted.get("inventories") or {}
    migrations = extracted.get("migrations") or {}
    extra_symbols = extracted.get("extraSymbols") or {}

    feat = reconcile_features(inventories, intent.get("features"))
    refl = reconcile_reflexion(snapshot, facts, intent)
    entries = reconcile_entries(inventories, intent)
    entities = reconcile_entities(snapshot, facts, migrations, intent, extra_symbols)
    coverage = _concept_and_why_stats(intent)

    # Build ready-to-publish calibrate.reflexion rows (each verified against snapshot).
    candidates = []
    # Summary line of reflexion counts (countable sentence per 4.1 item 3).
    c_cnt, a_cnt, d_cnt = (
        len(refl["consistent"]),
        len(refl["absent"]),
        len(refl["divergent"]),
    )
    candidates.append(
        {
            "kind": "summary",
            "t": f"步骤与静态依赖对账：一致 {c_cnt} 条，缺席 {a_cnt} 条，分歧 {d_cnt} 条",
            "d": (
                f"共比对 {c_cnt + a_cnt} 条跨组件机制连线与静态包导入："
                f"{c_cnt} 条有直接静态导入支撑，{a_cnt} 条无直接静态导入（通常经过事件总线、数据库表或跨进程边界），"
                f"另有 {d_cnt} 对组件存在静态导入但未在机制步骤中出现。"
            ),
        }
    )
    for row in refl["absent"][:12]:
        item = {
            "kind": "absent",
            "t": f"缺席：{row['fromName']} → {row['toName']} 无直接静态导入",
            "d": (
                "机制步骤画了这条跨组件调用，但静态导入图里没有对应边；"
                + (
                    "其中至少一侧尚未映射到物理代码包。"
                    if row.get("unmapped")
                    else "通常是经由装配入口、事件总线、数据库表或跨进程通信接起来的。"
                )
            ),
        }
        if row.get("ev"):
            item["ev"] = row["ev"]
        candidates.append(item)
    for row in refl["divergent"][:10]:
        pkgs = "、".join(f"{p['from']}→{p['to']}({p['count']})" for p in row["packages"])
        candidates.append(
            {
                "kind": "divergent",
                "t": f"分歧：{row['fromName']} → {row['toName']} 有 {row['staticCount']} 处静态导入未入机制",
                "d": f"代码里存在直接导入（{pkgs}），但当前机制步骤没有画到这一方向。",
            }
        )
    for miss in feat["unassigned"][:10]:
        ev = _safe_ev(snapshot, [{"p": miss["path"], "l": miss["line"]}])
        item = {
            "kind": "unassigned",
            "t": f"清单漏项：{miss['sourceName']} 里的「{miss['item']}」未归入任何功能行",
            "d": f"来自 {miss['path'] or miss['source']}，请补入功能清单并标明类别。",
        }
        if ev:
            item["ev"] = ev
        candidates.append(item)
    for dup in feat["duplicates"][:8]:
        candidates.append(
            {
                "kind": "duplicate",
                "t": f"清单重复：{dup['source']} 里的「{dup['item']}」落入多行",
                "d": f"同时出现在：{'、'.join(dup['rows'])}。每项应只归一行。",
            }
        )
    for entry in entries["unclaimed"][:10]:
        ev = _safe_ev(snapshot, [{"p": entry["path"], "l": entry["line"]}])
        item = {
            "kind": "unclaimed-entry",
            "t": f"未认领入口：{entry['sourceName']}「{entry['name']}」",
            "d": f"代码里存在入口 {entry['name']}（{entry['path']}:L{entry['line']}），但没有任何机制或非主线功能行认领它。",
        }
        if ev:
            item["ev"] = ev
        candidates.append(item)
    for issue in entities["tableIssues"][:8] + entities["fkIssues"][:8]:
        item = {
            "kind": issue["kind"],
            "t": f"表结构对账：{issue.get('table') or issue.get('a', '')}",
            "d": issue["detail"],
        }
        if issue.get("ev"):
            item["ev"] = issue["ev"]
        candidates.append(item)
    for sym_issue in entities["symbolIssues"][:8]:
        item = {
            "kind": "symbol-mismatch",
            "t": f"符号对账：{sym_issue['sym']} 未在 {sym_issue['path']}:L{sym_issue['line']} 附近找到",
            "d": sym_issue["detail"],
        }
        if sym_issue.get("ev"):
            item["ev"] = sym_issue["ev"]
        candidates.append(item)
    for unused in coverage["unusedConcepts"]:
        candidates.append(
            {
                "kind": "unused-concept",
                "t": f"未出场组件：{unused['name']}（{unused['id']}）",
                "d": "该组件没有在任何机制步骤中出场；若只是全局图容器或外部存储请注明，否则应确认是否遗漏机制。",
            }
        )

    summary = {
        "consistent": c_cnt,
        "absent": a_cnt,
        "divergent": d_cnt,
        "unassignedFeatures": len(feat["unassigned"]),
        "duplicateFeatures": len(feat["duplicates"]),
        "countMismatches": len(feat["countMismatches"]),
        "unclaimedEntries": len(entries["unclaimed"]),
        "tableIssues": len(entities["tableIssues"]),
        "fkIssues": len(entities["fkIssues"]),
        "symbolIssues": len(entities["symbolIssues"]),
        "unusedConcepts": [c["id"] for c in coverage["unusedConcepts"]],
        "steps": coverage["steps"],
        "whyBySource": coverage["whyBySource"],
    }

    return {
        "summary": summary,
        "features": feat,
        "reflexion": refl,
        "entries": entries,
        "entities": entities,
        "coverage": coverage,
        "candidates": candidates,
    }
