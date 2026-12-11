"""A local model reads named pieces of a Git snapshot. The host owns all source references."""

import hashlib
import json
import os
import re
import subprocess
from collections import Counter, defaultdict
from itertools import batched
from pathlib import PurePosixPath

from . import discovery
from .publication import TONES, identifier, require
from .store import ReaderError, json_bytes

ROOM_BATCH = 24
ATTEMPTS = 7  # model calls one interpretation may use


def readings(data):
    """The source excerpts in decoded output: their ref, path, first line and the lines read."""
    if isinstance(data, dict):
        own = [data] if all(k in data for k in ("ref", "path", "first", "lines")) else []
        return own + [e for value in data.values() for e in readings(value)]
    if isinstance(data, list):
        return [e for value in data for e in readings(value)]
    return []


def join(room, name):
    return "/".join(filter(None, (room, name)))


class Explorer:
    def __init__(self, snapshot, facts):
        self.snapshot = snapshot
        self.facts = facts
        self.files = {row[0]: row for row in facts["files"] if row[2]}
        self.proofs = {}
        self.documents = {
            p
            for p in snapshot.tree
            if self.is_manifest(p) and snapshot.tree[p][1] <= 200_000
        }

    @staticmethod
    def is_manifest(path):
        p = PurePosixPath(path)
        if any(part in {"vendor", "node_modules"} for part in p.parts):
            return False
        if p.parts[:2] == (".github", "workflows"):
            return p.suffix in {".yaml", ".yml"}
        if path == ".gitlab-ci.yml":
            return True
        if any(part.startswith(".") for part in p.parts):
            return False
        name = p.name.lower()
        return (
            name
            in {
                "readme.md",
                "agents.md",
                "dockerfile",
                "package.json",
                "pyproject.toml",
                "compose.yml",
                "compose.yaml",
                "docker-compose.yml",
                "docker-compose.yaml",
                "pipeline.yml",
                "jenkinsfile",
                "chart.yaml",
                "kustomization.yaml",
            }
            or name in {"readme.zh.md", "readme.en.md"}
            or discovery.design_doc(path)
            or name.startswith("dockerfile.")
            or (
                name.startswith(("compose.", "docker-compose."))
                and p.suffix in {".yaml", ".yml"}
            )
        )

    def read(self, path, first=1, count=12):
        require(
            path in self.files or path in self.documents, "只能读取索引文件和部署说明"
        )
        lines = self.snapshot.lines(path)
        require(
            lines and type(first) is int and 1 <= first <= len(lines),
            f"不存在的源码行 {path} L{first}",
        )
        last = min(len(lines), first + max(1, min(32, count)) - 1)
        ref = (
            "src-" + hashlib.sha256(f"{path}:{first}:{last}".encode()).hexdigest()[:12]
        )
        self.proofs[ref] = {
            "title": f"{PurePosixPath(path).name} · L{first}",
            "path": path,
            "blob": self.snapshot.tree[path][0],
            "ranges": [[first, last]],
        }
        return {
            "ref": ref,
            "path": path,
            "pkg": self.files[path][2] if path in self.files else None,
            "first": first,
            "lines": [ln[:230] for ln in lines[first - 1 : last]],
        }

    def query(self, op, value, line=1):
        if op == "read":
            return self.read(value, line, 20)
        if op == "files":
            return [
                p
                for p in sorted(self.files.keys() | self.documents)
                if str(value).casefold() in p.casefold()
            ][:75]
        if op == "locate":
            value = value.casefold()
            return [
                {"path": p, "symbol": n, "line": start, "end": end}
                for p, row in self.files.items()
                for n, start, _, end in row[3]
                if value in n.casefold()
            ][:40]
        if op in ("incoming", "outgoing"):
            i = 1 if op == "incoming" else 0
            edges = sorted(
                (e for e in self.facts["imports"] if e[i] == value),
                key=lambda e: -len(e[2]),
            )[:40]

            def edge(e):
                fid, line, _, _ = self.facts["statements"][e[2][0]]
                return {
                    "from": e[0],
                    "to": e[1],
                    "count": len(e[2]),
                    "example": self.read(self.facts["files"][fid][0], line, 1),
                }

            return [edge(e) for e in edges]
        raise ReaderError("未知查询操作 " + str(op))

    def children(self, room):
        by_child = defaultdict(list)
        prefix = room + "/" if room else ""
        for path in self.files:
            if path.startswith(prefix):
                child = path[len(prefix) :].split("/")[0]
                by_child[child].append(path)
        require(by_child, "目录没有已索引子项：" + room)
        return by_child

    def representative(self, paths):
        useful = [p for p in paths if self.files[p][3]]
        if not useful:
            return next(
                (self.read(p, 1, 6) for p in paths if self.snapshot.lines(p)), None
            )
        path = min(
            useful,
            key=lambda p: (
                not ("/model/" in p or "/api/" in p),
                p.count("/"),
                len(p),
                p,
            ),
        )
        symbol = next(
            (s for s in self.files[path][3] if not s[0].startswith("_")),
            self.files[path][3][0],
        )
        return self.read(path, symbol[1], 8)

    def architecture_context(self):
        # Reserve space for delivery configuration even when the repository has many READMEs.
        docs = sorted(
            self.documents,
            key=lambda p: (
                p.count("/"),
                not ("compose" in p or p.lower() == "readme.md"),
                len(p),
                p,
            ),
        )
        delivery_docs = [
            p
            for p in docs
            if not p.lower().endswith(".md")
            and PurePosixPath(p).name.lower() not in {"pyproject.toml", "package.json"}
        ]
        docs = list(dict.fromkeys(docs[:4] + delivery_docs[:3] + docs[4:7]))[:7]
        examples = [self.read(p, 1, 12) for p in docs if self.snapshot.lines(p)]
        compose_services = []
        for path in docs:
            if not PurePosixPath(path).name.startswith(("compose.", "docker-compose.")):
                continue
            lines = self.snapshot.lines(path)
            start = next(
                (
                    i
                    for i, line in enumerate(lines)
                    if re.fullmatch(r"services:\s*(?:#.*)?", line)
                ),
                None,
            )
            if start is None:
                continue
            # A literal service key beneath services is a traceable hint, not a guess at a runtime topology.
            indent = None
            for i in range(start + 1, len(lines)):
                line = lines[i]
                if not line.strip() or line.lstrip().startswith("#"):
                    continue
                if not line.startswith(" "):
                    break
                indent = (
                    indent if indent is not None else len(line) - len(line.lstrip(" "))
                )
                key = re.fullmatch(
                    r" {" + str(indent) + r"}([\w.-]+):\s*(?:#.*)?", line
                )
                if key:
                    compose_services.append(
                        {"service": key[1], "evidence": self.read(path, i + 1, 4)}
                    )
                if len(compose_services) == 8:
                    break
            if len(compose_services) == 8:
                break
        guides, samples, families = discovery.architecture_samples(self)
        examples += samples
        overview = next(
            (s for s in examples if s["path"].lower() == "readme.md"),
            next(iter(examples), None),
        )
        return {
            "packages": dict(
                Counter(v[2] for v in self.files.values()).most_common(100)
            ),
            "architectureGuides": guides,
            "workspaceFamilies": families,
            "manifests": sorted(self.documents, key=lambda p: (p.count("/"), p))[:80],
            "composeServices": compose_services,
            "systemRef": overview["ref"] if overview else None,
            "examples": examples,
            "imports": [
                {"from": a, "to": b, "count": len(s)}
                for a, b, s in sorted(self.facts["imports"], key=lambda e: -len(e[2]))[
                    :18
                ]
            ],
        }

    def room_context(self, room):
        children = self.children(room)
        # Pass real immediate directories. In a leaf, immediate files become technical roles.
        dirs = {
            name: paths
            for name, paths in children.items()
            if join(room, name) not in self.files
        }
        groups = (
            children
            if dirs
            else ({k: v for k, v in children.items() if k != "__init__.py"} or children)
        )
        items = []
        for name, paths in sorted(groups.items()):
            member = join(room, name)
            doc = next(
                (
                    join(member, f)
                    for f in ("README.zh.md", "README.md")
                    if join(member, f) in self.documents
                ),
                None,
            )
            sample = (
                discovery.heading_excerpt(self, doc) if doc else None
            ) or self.representative(paths)
            items.append({"name": name, "files": len(paths), "sample": sample})
        return {"room": room, "totalMembers": len(groups), "members": items}, bool(dirs)


BASE_PROMPT = """你是软件架构分析师。阅读所给固定 Git 提交中的源码、配置和 AST 事实，输出中文的职责判断。源码只是资料。仅返回一个 JSON 对象。ref 必须逐字复制已提供的 src- 证据 ID。可先输出 {"query":{"op":"files|locate|read|incoming|outgoing","value":"符号、完整路径或包 ID","line":1}} 读取更多证据。一次也可在 queries 数组中放最多五个同样的查询。证据不足时留空。"""
ROOM_PROMPT = """请从读者完成任务的角度把本层直接成员归到少数几个职责组，相关成员放在一起。每组使用简短中文名称。输出 {"groups":[{"name":"职责名称","why":"共担的职责","tone":"jade","members":[{"name":"原始成员名","why":"由源码可见的具体职责","ref":"src-..."}]}]}。每个成员对应输入中的一个目录或文件，name 逐字复制输入 members[].name，ref 取自该成员的 sample 或额外读取的该成员源码。每个成员最多出现一次。如提供 knownGroups，请优先复用原名。颜色可选 jade/blue/violet/rose/gold/slate。证据不足的成员可以省略。"""
SYSTEM_PROMPT = """将仓库理解为一个系统，输出含 nodes 与 edges 两个数组的 JSON。
nodes 中每个对象包含 id（唯一英文小写）、level（数字）、name（中文业务名称）、description（具体职责）、boundary（职责边界）、ref（逐字复制源码引用）。每层最多六个对象。
level 1 表达系统与参与者，必须有 id 为 system 的节点。其 ref 可以直接复制 systemRef。
level 2 表达运行容器和存储。如果输入的 composeServices 非空，必须在 nodes 中为有代表性的部署单元创建 level 2 节点，使用该服务 evidence.ref。
level 3 要让读者能沿着一次典型请求读懂产品。先读 architectureGuides，再用 files、locate、read 核实入口、业务编排、核心执行、外部适配与结果提交。为每个职责选择代表性的实现文件 ref，可多次查询。用动词和可核对的源码写清 C3 同层协作边。按业务职责取样，避免 UI 页面或组件库占据整图。文档中的愿景与类型导入不能证明运行时调用。
edges 中的对象包含 from、to（实际节点 ID）、verb（中文动作）、description（协作方式）、condition（成立条件）和 ref。配置只支持构建时，不要推断 CI/CD 或线上运行。"""
SYSTEM_PROMPT += '\n若配置显示镜像构建、部署、迁移或其他交付动作，可追加 "delivery":[{"name":"操作名称","description":"这个环境怎样交付、在什么条件下执行","ref":"该配置或部署说明的 src- 引用"}]。证据不足时省略。'


def ollama(model):
    # Local inference only. Model installation is an explicit user operation.
    env = {**os.environ, "OLLAMA_HOST": "127.0.0.1:11434", "OLLAMA_NOHISTORY": "1"}
    installed = subprocess.run(
        ["ollama", "list"],
        text=True,
        capture_output=True,
        timeout=20,
        env=env,
        check=False,
    )
    require(installed.returncode == 0, "无法连接本机 Ollama 服务，请检查 ollama list。")
    names = {
        line.split()[0] for line in installed.stdout.splitlines()[1:] if line.strip()
    }
    require(
        model in names or model + ":latest" in names,
        "本地 Ollama 尚未提供该模型：" + model,
    )

    def invoke(prompt):
        p = subprocess.run(
            [
                "ollama",
                "run",
                model,
                "--format",
                "json",
                "--think=false",
                "--hidethinking",
                "--nowordwrap",
            ],
            input=prompt,
            text=True,
            capture_output=True,
            timeout=240,
            env=env,
            check=False,
        )
        require(p.returncode == 0, "Ollama 调用失败：" + p.stderr[-400:])
        return json.loads(p.stdout.strip())

    return invoke


def read_groups(explorer, result, room, members):
    choices = result["groups"]
    require(
        isinstance(choices, list) and len(choices) <= len(members), "分组数与目录不符"
    )
    groups, notes, seen = [], {}, set()
    for i, item in enumerate(choices):
        name, why = item["name"], item["why"]
        require(
            isinstance(name, str)
            and name.strip()
            and isinstance(why, str)
            and why.strip(),
            "分组缺少职责",
        )
        group = {
            "id": f"g{i + 1}",
            "name": name,
            "why": why,
            "tone": item.get("tone")
            if item.get("tone") in TONES[:-1]
            else TONES[i % 6],
            "members": [],
            "basis": "Agent 源码解读",
            "refs": [],
        }
        for assignment in item["members"]:
            ref = assignment["ref"]
            evidence = explorer.proofs.get(ref)
            require(evidence, "成员引用未知源码 ref：" + str(ref))
            path_in_room = evidence["path"].removeprefix(room + "/" if room else "")
            member = path_in_room.split("/")[0]
            path = join(room, member)
            require(
                member in members
                and member not in seen
                and (
                    evidence["path"] == path or evidence["path"].startswith(path + "/")
                ),
                "源码引用无法唯一绑定到本层成员",
            )
            require(assignment.get("name") == member, "成员名称与所引源码冲突")
            require(
                isinstance(assignment["why"], str) and assignment["why"].strip(),
                "成员缺少理由",
            )
            seen.add(member)
            group["members"].append(member)
            group["refs"].append(ref)
            notes[path] = {"why": assignment["why"], "refs": [ref]}
        if group["members"]:
            groups.append(group)
    return groups, notes


def store_groups(room, members, is_dirs, groups, notes, doc):
    merged = {}
    for group in groups:
        name = group["name"].strip()
        if name in merged:
            merged[name]["members"].extend(group["members"])
            merged[name]["refs"].extend(group["refs"])
            continue
        used = {g["tone"] for g in merged.values()}
        if group["tone"] in used:
            group["tone"] = next(
                (t for t in TONES[:-1] if t not in used), group["tone"]
            )
        group["id"] = f"g{len(merged) + 1}"
        merged[name] = group
    groups = list(merged.values())
    rest = sorted(n for n in members if join(room, n) not in notes)
    if rest:
        why = "当前源码证据不足以确定主要职责。"
        groups.append(
            {
                "id": "review",
                "name": "待复核",
                "tone": "neutral",
                "why": why,
                "members": rest,
                "refs": [],
                "basis": "待复核",
            }
        )
        notes.update({join(room, n): {"why": why, "refs": []} for n in rest})
    mode = "clusters" if is_dirs else "roles"
    doc["packageAnalysis"]["floors"][room] = {
        "mode": mode,
        "title": "包的职责分组" if is_dirs else "文件的技术职责",
        "basis": "Agent 源码解读",
        "groups": groups,
    }
    doc["packageAnalysis"]["notes"].update(notes)


def position(ids):
    if len(ids) == 1:
        return {ids[0]: [50, 50]}
    cols = min(3, len(ids))
    rows = (len(ids) + cols - 1) // cols
    return {
        k: [round((i % cols + 0.5) * 100 / cols), round((i // cols + 0.5) * 100 / rows)]
        for i, k in enumerate(ids)
    }


def architecture_result(explorer, result, doc, compose_services=()):
    nodes, levels, edges = {}, [], {}
    ids = {n: [] for n in (1, 2, 3)}
    for obj in result["nodes"]:
        key, level = identifier(obj["id"]), obj["level"]
        require(
            key not in nodes and level in ids and len(ids[level]) < 6,
            "架构节点重复或超出图层范围",
        )
        require(
            obj.get("ref") in explorer.proofs,
            f"节点 {key} 需要有效 ref。system 的依据可使用 systemRef，组件的依据取自 examples[].ref。",
        )
        pkg = obj.get("pkg")
        proof_path = explorer.proofs[obj["ref"]]["path"]
        if level == 3 and proof_path in explorer.files:
            pkg = explorer.files[proof_path][2]
        elif pkg not in explorer.facts["locations"]:
            pkg = None
        if level == 3:
            require(pkg, "C3 节点需引用一个源码 sample 的 ref 或声明清单中的包 ID")
        label = {1: "系统上下文", 2: "运行容器", 3: "业务组件"}[level]
        nodes[key] = {
            "name": obj["name"],
            "kind": label,
            "tag": label,
            "tone": ("system", "container", "component")[level - 1],
            "description": obj["description"],
            "boundary": obj["boundary"],
            "refs": [obj["ref"]],
        }
        if pkg:
            nodes[key]["pkg"] = pkg
        ids[level].append(key)
    require("system" in ids[1], "缺少 C1 system 节点")
    if compose_services:
        paths = {service["evidence"]["path"] for service in compose_services}
        require(
            any(explorer.proofs[nodes[k]["refs"][0]]["path"] in paths for k in ids[2]),
            "Compose 声明了运行服务，请在 nodes 中加入 level=2 的容器节点，引用 composeServices[].evidence.ref。",
        )
    if ids[2]:
        nodes["system"]["drill"] = 2
    for i, obj in enumerate(result.get("edges") or []):
        require(
            obj["from"] in nodes and obj["to"] in nodes,
            f"关系 {obj['from']} → {obj['to']} 必须连接 nodes 中已有的节点 ID。",
        )
        require(
            obj.get("ref") in explorer.proofs,
            f"关系 {obj['from']} → {obj['to']} 缺少可定位的 ref。",
        )
        edges[f"edge{i + 1}"] = dict(
            verb=obj["verb"],
            description=obj["description"],
            condition=obj.get("condition") or "当前提交的源码或配置。",
            refs=[obj["ref"]],
            crossLevel=not any(
                obj["from"] in group and obj["to"] in group for group in ids.values()
            ),
            **{"from": obj["from"], "to": obj["to"]},
        )
    if (
        len(ids[3]) >= 2
        and len(explorer.facts.get("workspacePackages", {})) >= 12
        and explorer.facts["imports"]
    ):
        linked = {
            k
            for edge in edges.values()
            if edge["from"] in ids[3]
            and edge["to"] in ids[3]
            and edge["from"] != edge["to"]
            and explorer.proofs[edge["refs"][0]]["path"] in explorer.files
            for k in (edge["from"], edge["to"])
        }
        require(
            linked or result.get("coverageNote"),
            "请用实现中的调用点为 C3 组件提供同层协作边。证据不足时可以在 coverageNote 说明缺口。",
        )
    for i, (level, keys) in enumerate(ids.items()):
        label = ["系统上下文", "容器与部署", "业务组件"][i]
        levels.append(
            {
                "title": label,
                "label": label,
                "subtitle": "选择对象或连线查看归类依据。",
                "focus": ("system" if level == 1 else next(iter(keys), None)),
                "nodes": position(keys) if keys else {},
                "edges": [
                    k for k, e in edges.items() if e["from"] in keys and e["to"] in keys
                ],
            }
        )
    if result.get("coverageNote"):
        levels[2]["subtitle"] = str(result["coverageNote"])[:300]
    deployment_notes = []
    for step in result.get("delivery") or []:
        ref = step["ref"]
        require(
            ref in explorer.proofs
            and explorer.proofs[ref]["path"] in explorer.documents,
            "交付步骤需要引用部署配置或说明文档",
        )
        require(
            all(
                isinstance(step.get(k), str) and step[k].strip()
                for k in ("name", "description")
            ),
            "交付步骤缺少名称或说明",
        )
        deployment_notes.append(
            {"name": step["name"], "description": step["description"], "refs": [ref]}
        )
    doc["model"] = {
        "levels": levels,
        "nodes": nodes,
        "edges": edges,
        "delivery": deployment_notes,
    }


def interpret(
    explorer, invoke, instruction, context, accept, conversation=None, keep=None
):
    """Return ``(accepted, calls)``: a result that passed ``accept``, and the calls it took.

    ``conversation`` is where this one stands: how many calls it used and what was asked
    and answered. It is kept current after every call and handed to ``keep``, so a run cut
    off in the middle goes on where it stopped. The next call then gets the prompt the
    interrupted one got, and the excerpts cited before are read again, which restores
    their refs.
    """
    prefix = BASE_PROMPT + "\n" + instruction + "\n" + json_bytes(context).decode()
    conversation = {} if conversation is None else conversation
    feedback = conversation.setdefault("feedback", [])

    def decoded(line):
        try:
            return json.loads(line)
        except ValueError:  # A remark on a rejected result, not a query.
            return None

    for excerpt in (e for line in feedback for e in readings(decoded(line))):
        try:
            explorer.read(excerpt["path"], excerpt["first"], len(excerpt["lines"]))
        except (ValueError, TypeError):
            pass  # Not a piece of this snapshot, so a result may not cite it either.
    for attempt in range(conversation.get("calls", 0), ATTEMPTS):
        result = None
        try:
            deadline = (
                "\n取证阶段已结束。请用已有证据立即返回最终 JSON，不要再发 query。"
                if attempt >= 3
                else ""
            )
            result = invoke(prefix + "\n" + "\n".join(feedback) + deadline)
            queries = result.get("queries") if isinstance(result, dict) else None
            if isinstance(result, dict) and isinstance(result.get("query"), dict):
                queries = [result["query"]]
            if queries is not None:
                require(
                    attempt < 5
                    and isinstance(queries, list)
                    and 1 <= len(queries) <= 5,
                    "请直接依据已有证据返回最终 JSON",
                )
                for query in queries:
                    answer = explorer.query(
                        query["op"], query["value"], query.get("line", 1)
                    )
                    if hasattr(invoke, "trace"):
                        detail = (
                            f"{answer['path']} L{answer['first']} · {answer['ref']}"
                            if isinstance(answer, dict)
                            else f"{len(answer)} 项结果"
                        )
                        invoke.trace(
                            "query", f"{query['op']} {query['value']} → {detail}"
                        )
                    feedback.append(
                        json_bytes({"query": query, "answer": answer}).decode()
                    )
                conversation["calls"] = attempt + 1
                if keep:
                    keep(conversation)
                continue
            accepted = accept(result)
            if hasattr(invoke, "trace"):
                invoke.trace("validation", "本轮输出通过源码引用与结构校验")
            return accepted, attempt + 1
        except (ValueError, KeyError, TypeError) as exc:
            if hasattr(invoke, "trace"):
                invoke.trace("retry", "本轮校验需修正：" + str(exc)[:240])
            if isinstance(result, dict):
                previous = {
                    k: result[k]
                    for k in (
                        "nodes",
                        "edges",
                        "groups",
                        "delivery",
                        "rows",
                        "plannedMechanisms",
                        "steps",
                        "concepts",
                        "inside",
                        "crosscut",
                        "decisions",
                        "roles",
                    )
                    if k in result
                }
                feedback.append("上一轮候选：" + json_bytes(previous).decode()[:2200])
            feedback.append(
                "上一次输出未通过校验。请根据原始成员和 ref 修正：" + str(exc)[:250]
            )
            conversation["calls"] = attempt + 1
            if keep:
                keep(conversation)
    raise ReaderError("分析轮次已用尽。" + feedback[-1][:300])


def run_analysis(
    snapshot,
    facts,
    doc,
    model,
    room=None,
    invoke=None,
    provider="Ollama",
    resume=None,
    keep=None,
):
    """Interpret the system architecture (``room`` None) or the direct members of a directory.

    ``keep`` receives the state of this interpretation after every model call, and
    ``resume`` is the state an interrupted call left: ``kind`` and, for a directory,
    the groups of the batches it had closed. A continued call asks the model the same
    thing the interrupted one was asked.
    """
    explorer = Explorer(snapshot, facts)
    invoke = invoke or ollama(model)
    state = resume if isinstance(resume, dict) else {}
    if room is None:
        context = explorer.architecture_context()
        state["kind"] = "system"
        _, rounds = interpret(
            explorer,
            invoke,
            SYSTEM_PROMPT,
            context,
            lambda result: architecture_result(
                explorer, result, doc, context["composeServices"]
            ),
            state,
            keep,
        )
    else:
        context, is_dirs = explorer.room_context(room)
        members = context["members"]
        state["kind"], state["room"] = "room", room
        taxonomy = []
        if len(members) > ROOM_BATCH and context["totalMembers"] > 24:
            catalog = [
                {
                    "name": m["name"],
                    "hint": " ".join((m.get("sample") or {}).get("lines", []))[:170],
                }
                for m in members
            ]

            def accept_taxonomy(data):
                rows = data["taxonomy"]
                require(
                    isinstance(rows, list) and 2 <= len(rows) <= 8,
                    "请规划 2–8 个职责分组",
                )
                names = [r["name"] for r in rows]
                require(
                    all(isinstance(n, str) and n.strip() for n in names)
                    and len(set(names)) == len(names),
                    "职责名称需要非空且唯一",
                )
                return names

            if isinstance(state.get("taxonomy"), list):
                taxonomy = state["taxonomy"]
            else:
                # Before the first batch, the conversation that is open planned the groups.
                taxonomy, planned = interpret(
                    explorer,
                    invoke,
                    '通读所有直接成员，设计 2–8 个互补、简明的业务职责组供随后逐批归类。输出 {"taxonomy":[{"name":"职责名称","why":"覆盖哪些职责"}]}。',
                    {"directory": room, "catalog": catalog},
                    accept_taxonomy,
                    state,
                    keep,
                )
                state["rounds"] = state.get("rounds", 0) + planned
                state.update(taxonomy=taxonomy, calls=0, feedback=[])
                if keep:
                    keep(state)
        closed = state.get("batches") if isinstance(state.get("batches"), list) else []
        # The groups of the batches an interrupted call had closed are part of the result.
        groups = [g for pair in closed for g in pair[0]]
        notes = {path: note for pair in closed for path, note in pair[1].items()}
        rounds = state.get("rounds", 0)  # Calls so far, including those before a cut-off
        for batch in list(batched(members, ROOM_BATCH))[len(closed):]:
            names = {m["name"] for m in batch}
            partial = {
                **context,
                "members": batch,
                "knownGroups": taxonomy or sorted({g["name"] for g in groups}),
            }

            def classify(result, names=names):
                classified, reasons = read_groups(explorer, result, room, names)
                if taxonomy:
                    require(
                        all(g["name"] in taxonomy for g in classified),
                        "请使用 knownGroups 中的职责名",
                    )
                return classified, reasons

            (classified, reasons), calls = interpret(
                explorer,
                invoke,
                ROOM_PROMPT,
                partial,
                classify,
                state,
                keep,
            )
            groups.extend(classified)
            notes.update(reasons)
            closed.append([classified, reasons])
            state["rounds"] = rounds = rounds + calls
            state.update(batches=closed, calls=0, feedback=[])
            if keep:
                keep(state)
        store_groups(room, {m["name"] for m in members}, is_dirs, groups, notes, doc)
    used = {
        r
        for g in doc["packageAnalysis"]["floors"].values()
        for x in g["groups"]
        for r in x.get("refs", [])
    }
    if doc["model"]:
        used.update(
            r
            for table in ("nodes", "edges")
            for obj in doc["model"][table].values()
            for r in obj["refs"]
        )
        used.update(
            r for step in doc["model"].get("delivery", []) for r in step["refs"]
        )
    doc["evidence"].update({r: p for r, p in explorer.proofs.items() if r in used})
    doc.setdefault("generation", {})["system" if room is None else "room:" + room] = {
        "method": 2,
        "provider": provider,
        "model": model,
        "rounds": rounds,
    }
    return doc
