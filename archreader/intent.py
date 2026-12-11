"""Validation and source binding for the design-intent layer (``intent``)."""

import math
import re
from collections import defaultdict

from .store import ReaderError

INTENT_SCHEMA = 1
ROLES = ("core", "support", "external")
WHY_SOURCES = ("comment", "doc", "code")
PORTS = ("l", "r", "t", "b")
LABEL_MODES = ("above", "below", "side", "side-left")
REL_MODES = ("h", "v", "arc", "free")
IDENT = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$")
RESERVED = {"__proto__", "constructor", "prototype"}
MAX_ANCHORS = 4000
CONTEXT_BEFORE = 4
CONTEXT_AFTER = 10


def require(cond, msg):
    if not cond:
        raise ReaderError(msg)


def _is_num(value):
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def _is_pos_int(value):
    return type(value) is int and value >= 1


def _ident(value, label="标识符"):
    require(
        isinstance(value, str)
        and bool(IDENT.fullmatch(value))
        and value not in RESERVED,
        f"意图层{label}无效：{value!r}",
    )
    return value


def _nonempty_str(value, label, limit=12000):
    require(
        isinstance(value, str) and 0 < len(value.strip()) <= limit,
        f"意图层{label}不能为空且长度不能超过 {limit}",
    )
    return value


def _opt_str(value, label, limit=12000):
    require(
        value is None or (isinstance(value, str) and len(value) <= limit),
        f"意图层{label}必须是字符串且长度不能超过 {limit}",
    )


def _str_list(value, label, *, nonempty=False, limit=4000):
    require(isinstance(value, list), f"意图层{label}必须是数组")
    if nonempty:
        require(bool(value), f"意图层{label}不能为空")
    for item in value:
        _nonempty_str(item, label + "项", limit)


def _safe_path(path, label="证据路径"):
    require(
        isinstance(path, str)
        and bool(path)
        and len(path) <= 1024
        and not path.startswith("/")
        and "\\" not in path
        and "\x00" not in path
        and all(part not in ("", ".", "..") for part in path.split("/")),
        f"意图层{label}无效：{path!r}",
    )
    return path


def _collect_anchor(anchor, anchors, label="证据"):
    require(isinstance(anchor, dict), f"意图层{label}必须是对象")
    path = _safe_path(anchor.get("p"), label + "路径")
    line = anchor.get("l")
    require(_is_pos_int(line), f"意图层{label}行号必须是正整数：{path}")
    if "sym" in anchor and anchor["sym"] is not None:
        _opt_str(anchor["sym"], label + "符号", 400)
    if "doc" in anchor:
        require(isinstance(anchor["doc"], bool), f"意图层{label}的 doc 必须是布尔值")
    if "label" in anchor:
        _opt_str(anchor["label"], label + "标签", 400)
    anchors.append((path, line))


def _collect_anchor_list(items, anchors, label, *, nonempty=False):
    require(isinstance(items, list), f"意图层{label}必须是数组")
    if nonempty:
        require(bool(items), f"意图层{label}至少需要一条源码证据")
    for item in items:
        _collect_anchor(item, anchors, label)


def _check_box(box, label):
    require(isinstance(box, dict), f"意图层{label}的坐标必须是对象")
    for key in ("x", "y", "w", "h"):
        require(_is_num(box.get(key)), f"意图层{label}缺少有效坐标 {key}")
    require(box["w"] > 0 and box["h"] > 0, f"意图层{label}的宽高必须大于 0")


def _check_step_ref(ref, mech_steps, label):
    require(isinstance(ref, dict), f"意图层{label}的步骤引用必须是对象")
    mid = ref.get("m")
    num = ref.get("n")
    require(mid in mech_steps, f"意图层{label}引用了不存在的机制：{mid!r}")
    require(num in mech_steps[mid], f"意图层{label}引用了不存在的步骤：{mid}#{num}")


def _validate_loci(raw):
    require(isinstance(raw, list) and bool(raw), "意图层缺少运行位 loci")
    ids = set()
    for locus in raw:
        require(isinstance(locus, dict), "意图层运行位必须是对象")
        lid = _ident(locus.get("id"), "运行位 ID")
        require(lid not in ids, f"意图层运行位 ID 重复：{lid}")
        ids.add(lid)
        _nonempty_str(locus.get("name"), f"运行位 {lid} 名称", 200)
        _opt_str(locus.get("sub"), f"运行位 {lid} 说明", 400)
        _check_box(locus, f"运行位 {lid}")
    return ids


def _validate_roles_and_conf(intent):
    roles = intent.get("roles")
    if roles is not None:
        require(isinstance(roles, dict), "意图层 roles 必须是对象")
        for key, item in roles.items():
            require(key in ROLES, f"意图层 roles 包含未知角色：{key!r}")
            require(isinstance(item, dict), f"意图层角色 {key} 定义必须是对象")
            _nonempty_str(item.get("name"), f"角色 {key} 名称", 120)
            _nonempty_str(item.get("short"), f"角色 {key} 简称", 60)
    conf = intent.get("conf")
    if conf is not None:
        require(isinstance(conf, dict), "意图层 conf 必须是对象")
        for key, val in conf.items():
            require(
                key in ("code", "comment", "doc", "none"),
                f"意图层 conf 包含未知来源类型：{key!r}",
            )
            _nonempty_str(val, f"证据来源 {key}", 120)


def _validate_concepts(raw, locus_ids, anchors):
    require(isinstance(raw, list) and bool(raw), "意图层缺少概念组件 concepts")
    ids = set()
    for concept in raw:
        require(isinstance(concept, dict), "意图层概念组件必须是对象")
        cid = _ident(concept.get("id"), "组件 ID")
        require(cid not in ids, f"意图层组件 ID 重复：{cid}")
        ids.add(cid)
        _nonempty_str(concept.get("name"), f"组件 {cid} 名称", 200)
        require(concept.get("role") in ROLES, f"意图层组件 {cid} 的 role 无效")
        _nonempty_str(concept.get("roleWhy"), f"组件 {cid} 的角色理由 roleWhy", 2000)
        require(
            concept.get("locus") in locus_ids,
            f"意图层组件 {cid} 的运行位未定义：{concept.get('locus')!r}",
        )
        _nonempty_str(concept.get("job"), f"组件 {cid} 职责说明 job", 2000)
        _opt_str(concept.get("size"), f"组件 {cid} 规模说明", 500)
        for field in ("decides", "owns", "alias"):
            if field in concept and concept[field] is not None:
                _str_list(concept[field], f"组件 {cid} 的 {field}")
        _check_box(concept.get("box"), f"组件 {cid}")
        parts = concept.get("parts", [])
        require(isinstance(parts, list), f"意图层组件 {cid} 的前门 parts 必须是数组")
        for part in parts:
            require(isinstance(part, dict), f"意图层组件 {cid} 的前门项必须是对象")
            _nonempty_str(part.get("name"), f"组件 {cid} 前门名称", 200)
            door = _safe_path(part.get("door"), f"组件 {cid} 前门路径")
            line = part.get("l")
            require(
                _is_pos_int(line), f"意图层组件 {cid} 前门行号必须是正整数：{door}"
            )
            _opt_str(part.get("sym"), f"组件 {cid} 前门符号", 400)
            anchors.append((door, line))
    return ids


def _validate_mechanisms(raw, concept_ids, anchors):
    require(isinstance(raw, list) and bool(raw), "意图层缺少机制 mechanisms")
    mech_steps = {}
    main_steps = {}
    for mech in raw:
        require(isinstance(mech, dict), "意图层机制必须是对象")
        mid = _ident(mech.get("id"), "机制 ID")
        require(mid not in mech_steps, f"意图层机制 ID 重复：{mid}")
        _nonempty_str(mech.get("title"), f"机制 {mid} 标题", 200)
        _nonempty_str(mech.get("question"), f"机制 {mid} 问题", 1000)
        for opt in ("mark", "shortTitle", "group", "takeaway"):
            _opt_str(mech.get(opt), f"机制 {mid} 的 {opt}", 4000)
        steps = mech.get("steps")
        require(
            isinstance(steps, list) and bool(steps), f"意图层机制 {mid} 至少需要一个步骤"
        )
        seen = set()
        mains = set()
        for step in steps:
            require(isinstance(step, dict), f"意图层机制 {mid} 的步骤必须是对象")
            num = step.get("n")
            require(_is_pos_int(num), f"意图层机制 {mid} 步骤号必须是正整数")
            require(num not in seen, f"意图层机制 {mid} 步骤号重复：{num}")
            seen.add(num)
            _nonempty_str(step.get("title"), f"机制 {mid} 第 {num} 步标题", 400)
            branch = step.get("branch", False)
            require(isinstance(branch, bool), f"意图层机制 {mid} 第 {num} 步 branch 必须是布尔值")
            if not branch:
                mains.add(num)
            has_edge = "from" in step or "to" in step
            has_focus = "focus" in step and step["focus"] is not None
            require(
                has_edge or has_focus,
                f"意图层机制 {mid} 第 {num} 步必须指定 from/to 或 focus",
            )
            if has_edge:
                require(
                    step.get("from") in concept_ids and step.get("to") in concept_ids,
                    f"意图层机制 {mid} 第 {num} 步的 from/to 必须是已定义组件",
                )
                _opt_str(step.get("verb"), f"机制 {mid} 第 {num} 步动作 verb", 200)
            if has_focus:
                focus = step["focus"]
                require(
                    isinstance(focus, list)
                    and bool(focus)
                    and all(cid in concept_ids for cid in focus),
                    f"意图层机制 {mid} 第 {num} 步的 focus 必须是非空的已定义组件列表",
                )
            for port_key in ("fp", "tp"):
                if port_key in step and step[port_key] is not None:
                    require(
                        step[port_key] in PORTS,
                        f"意图层机制 {mid} 第 {num} 步端口 {port_key} 无效",
                    )
            for num_key in ("fo", "to_"):
                if num_key in step and step[num_key] is not None:
                    require(
                        _is_num(step[num_key]),
                        f"意图层机制 {mid} 第 {num} 步偏移 {num_key} 必须是数字",
                    )
            if "at" in step and step["at"] is not None:
                require(
                    _is_num(step["at"]) and 0 <= step["at"] <= 1,
                    f"意图层机制 {mid} 第 {num} 步标注位置 at 需在 0 至 1 之间",
                )
            if "label" in step and step["label"] is not None:
                require(
                    step["label"] in LABEL_MODES,
                    f"意图层机制 {mid} 第 {num} 步标签方向无效",
                )
            if "via" in step and step["via"] is not None:
                via = step["via"]
                require(
                    isinstance(via, list)
                    and all(
                        isinstance(pt, list)
                        and len(pt) == 2
                        and _is_num(pt[0])
                        and _is_num(pt[1])
                        for pt in via
                    ),
                    f"意图层机制 {mid} 第 {num} 步拐点 via 无效",
                )
            for opt in ("part", "does", "why", "state", "skip"):
                _opt_str(step.get(opt), f"机制 {mid} 第 {num} 步的 {opt}", 8000)
            why_src = step.get("whySrc")
            if why_src is not None and why_src != "":
                require(
                    why_src in WHY_SOURCES,
                    f"意图层机制 {mid} 第 {num} 步的 whySrc 只能是 comment、doc 或 code",
                )
            if "evidence" in step and step["evidence"] is not None:
                _collect_anchor_list(
                    step["evidence"], anchors, f"机制 {mid} 第 {num} 步证据"
                )
        require(bool(mains), f"意图层机制 {mid} 至少需要一个主步骤")
        mech_steps[mid] = seen
        main_steps[mid] = mains
    # Second pass: borrowed steps refer to existing mechanisms and steps.
    for mech in raw:
        mid = mech["id"]
        reuse = mech.get("reuse")
        if reuse is None:
            continue
        require(isinstance(reuse, list), f"意图层机制 {mid} 的 reuse 必须是数组")
        for item in reuse:
            require(isinstance(item, dict), f"意图层机制 {mid} 的借用项必须是对象")
            src = item.get("m")
            require(
                src in mech_steps and src != mid,
                f"意图层机制 {mid} 借用了无效的来源机制：{src!r}",
            )
            require(
                item.get("n") in mech_steps[src],
                f"意图层机制 {mid} 借用了不存在的步骤：{src}#{item.get('n')!r}",
            )
            require(
                item.get("after") in main_steps[mid],
                f"意图层机制 {mid} 的借用挂载点 after 无效：{item.get('after')!r}",
            )
    return mech_steps


def _validate_mech_groups(raw, mech_steps):
    require(isinstance(raw, list) and bool(raw), "意图层缺少机制分组 mechGroups")
    group_ids = set()
    assigned = set()
    for group in raw:
        require(isinstance(group, dict), "意图层机制分组必须是对象")
        gid = _ident(group.get("id"), "机制分组 ID")
        require(gid not in group_ids, f"意图层机制分组 ID 重复：{gid}")
        group_ids.add(gid)
        _nonempty_str(group.get("name"), f"机制分组 {gid} 名称", 200)
        _opt_str(group.get("note"), f"机制分组 {gid} 说明", 1000)
        members = group.get("ms")
        require(
            isinstance(members, list) and bool(members),
            f"意图层机制分组 {gid} 的 ms 不能为空",
        )
        for mid in members:
            require(mid in mech_steps, f"意图层机制分组 {gid} 引用了未知机制：{mid!r}")
            require(mid not in assigned, f"意图层机制 {mid} 属于多个分组")
            assigned.add(mid)
    missing = set(mech_steps) - assigned
    require(not missing, f"意图层有机制未归入任何分组：{', '.join(sorted(missing))}")


def _validate_features(raw, mech_steps):
    if raw is None:
        return
    require(isinstance(raw, dict), "意图层功能清单 features 必须是对象")
    _opt_str(raw.get("note"), "功能清单说明", 4000)
    classes = raw.get("classes")
    require(isinstance(classes, list) and bool(classes), "意图层功能清单缺少 classes")
    class_ids = set()
    for item in classes:
        require(isinstance(item, dict), "意图层功能类别必须是对象")
        cid = _ident(item.get("id"), "功能类别 ID")
        require(cid not in class_ids, f"意图层功能类别 ID 重复：{cid}")
        class_ids.add(cid)
        _nonempty_str(item.get("name"), f"功能类别 {cid} 名称", 120)
        _nonempty_str(item.get("rule"), f"功能类别 {cid} 判定标准", 2000)
    sources = raw.get("sources")
    require(isinstance(sources, list) and bool(sources), "意图层功能清单缺少 sources")
    source_ids = set()
    for src in sources:
        require(isinstance(src, dict), "意图层清单出处必须是对象")
        sid = _ident(src.get("id"), "清单出处 ID")
        require(sid not in source_ids, f"意图层清单出处 ID 重复：{sid}")
        source_ids.add(sid)
        _nonempty_str(src.get("name"), f"清单出处 {sid} 名称", 200)
        _nonempty_str(src.get("count"), f"清单出处 {sid} 数量", 120)
        _nonempty_str(src.get("file"), f"清单出处 {sid} 文件", 400)
        _opt_str(src.get("short"), f"清单出处 {sid} 简称", 60)
    rows = raw.get("rows")
    require(isinstance(rows, list), "意图层功能清单 rows 必须是数组")
    for row in rows:
        require(isinstance(row, dict), "意图层功能行必须是对象")
        name = _nonempty_str(row.get("name"), "功能行名称", 200)
        cls = row.get("cls")
        require(cls in class_ids, f"意图层功能「{name}」的类别无效：{cls!r}")
        _opt_str(row.get("sub"), f"功能「{name}」副标题", 400)
        _opt_str(row.get("where"), f"功能「{name}」说明", 2000)
        if cls == "main" or row.get("m") is not None:
            _check_step_ref(
                {"m": row.get("m"), "n": row.get("n")},
                mech_steps,
                f"主线功能「{name}」",
            )
        for sid in source_ids:
            if sid in row and row[sid] is not None:
                _str_list(row[sid], f"功能「{name}」的清单项 {sid}")


def _validate_journey_card(card, mech_steps, label):
    require(isinstance(card, dict), f"意图层{label}卡片必须是对象")
    _nonempty_str(card.get("t"), label + "标题", 200)
    mid = card.get("m")
    require(mid in mech_steps, f"意图层{label}引用了未知机制：{mid!r}")
    if "n" in card and card["n"] is not None:
        require(
            card["n"] in mech_steps[mid],
            f"意图层{label}引用了不存在的步骤：{mid}#{card['n']!r}",
        )
    for opt in ("do", "see", "hint"):
        _opt_str(card.get(opt), f"{label}的 {opt}", 1000)


def _validate_intro(raw, mech_steps, anchors):
    if raw is None:
        return
    require(isinstance(raw, dict), "意图层 intro 必须是对象")
    _nonempty_str(raw.get("title"), "首页标题", 400)
    for opt in (
        "lede",
        "mapNote",
        "loopNote",
        "moreNote",
        "vocabNote",
        "blocksNote",
    ):
        _opt_str(raw.get(opt), f"首页 {opt}", 4000)
    if raw.get("src") is not None:
        # The document the opening paragraph was rewritten from.
        _collect_anchor(raw["src"], anchors, "首页导语出处")
    if "map" in raw and raw["map"] is not None:
        require(isinstance(raw["map"], list), "意图层首页功能地图 map 必须是数组")
        for group in raw["map"]:
            require(isinstance(group, dict), "意图层首页功能地图行必须是对象")
            _nonempty_str(group.get("t"), "功能地图分组标题", 200)
            _opt_str(group.get("note"), "功能地图分组说明", 2000)
            if group.get("src") is not None:
                _collect_anchor(group["src"], anchors, "功能地图出处")
            items = group.get("items", [])
            require(isinstance(items, list), "意图层功能地图 items 必须是数组")
            for card in items:
                _validate_journey_card(card, mech_steps, "功能地图")
    if "loops" in raw and raw["loops"] is not None:
        require(isinstance(raw["loops"], list), "意图层首页 loops 必须是数组")
        for loop in raw["loops"]:
            require(isinstance(loop, dict), "意图层主循环必须是对象")
            _nonempty_str(loop.get("t"), "主循环标题", 200)
            _opt_str(loop.get("note"), "主循环说明", 1000)
            cards = loop.get("cards", [])
            require(isinstance(cards, list), "意图层主循环 cards 必须是数组")
            for card in cards:
                _validate_journey_card(card, mech_steps, "主循环")
    if "more" in raw and raw["more"] is not None:
        require(isinstance(raw["more"], list), "意图层首页 more 必须是数组")
        for card in raw["more"]:
            _validate_journey_card(card, mech_steps, "其他主线")
    if "vocab" in raw and raw["vocab"] is not None:
        require(isinstance(raw["vocab"], list), "意图层名词表 vocab 必须是数组")
        for row in raw["vocab"]:
            require(isinstance(row, dict), "意图层名词表行必须是对象")
            _nonempty_str(row.get("t"), "名词表术语", 200)
            _nonempty_str(row.get("d"), "名词表解释", 2000)
            _nonempty_str(row.get("code"), "名词表代码项", 200)
            _collect_anchor(row, anchors, f"名词表「{row.get('t')}」")
    if "blocks" in raw and raw["blocks"] is not None:
        require(isinstance(raw["blocks"], list), "意图层 blocks 必须是数组")
        for block in raw["blocks"]:
            require(isinstance(block, dict), "意图层 blocks 项必须是对象")
            for key in ("name", "what", "where", "has"):
                _nonempty_str(block.get(key), f"结构块 {key}", 1000)
            if "intent" in block:
                require(isinstance(block["intent"], bool), "意图层 blocks.intent 必须是布尔值")
    if "about" in raw and raw["about"] is not None:
        _str_list(raw["about"], "首页 about")


def _validate_inside(raw, concept_ids, anchors):
    table_owners = {}
    if raw is None:
        return table_owners
    require(isinstance(raw, dict), "意图层组件内部 inside 必须是对象")
    for cid, spec in raw.items():
        require(cid in concept_ids, f"意图层 inside 引用了未定义组件：{cid!r}")
        require(isinstance(spec, dict), f"意图层组件 {cid} 的 inside 必须是对象")
        _opt_str(spec.get("note"), f"组件 {cid} 内部说明", 4000)
        _opt_str(spec.get("emptyNote"), f"组件 {cid} 无包说明", 1000)
        pks = spec.get("pk", [])
        require(isinstance(pks, list), f"意图层组件 {cid} 的 pk 必须是数组")
        for pk in pks:
            require(isinstance(pk, dict), f"意图层组件 {cid} 的包记录必须是对象")
            _nonempty_str(pk.get("name"), f"组件 {cid} 包名", 400)
            _opt_str(pk.get("what"), f"组件 {cid} 包说明", 2000)
            _opt_str(pk.get("ts"), f"组件 {cid} 前端包键", 400)
            for num_key in ("lines", "files"):
                if num_key in pk and pk[num_key] is not None:
                    require(
                        type(pk[num_key]) is int and pk[num_key] >= 0,
                        f"意图层组件 {cid} 包的 {num_key} 必须是非负整数",
                    )
            if "subs" in pk and pk["subs"] is not None:
                require(isinstance(pk["subs"], list), f"意图层组件 {cid} 子包 subs 必须是数组")
                for sub in pk["subs"]:
                    require(isinstance(sub, dict), f"意图层组件 {cid} 子包必须是对象")
                    _nonempty_str(sub.get("name"), f"组件 {cid} 子包名", 400)
                    _opt_str(sub.get("what"), f"组件 {cid} 子包说明", 1000)
                    if "lines" in sub and sub["lines"] is not None:
                        require(
                            type(sub["lines"]) is int and sub["lines"] >= 0,
                            f"意图层组件 {cid} 子包 lines 必须是非负整数",
                        )
        ents = spec.get("ents", [])
        require(isinstance(ents, list), f"意图层组件 {cid} 的 ents 必须是数组")
        ent_ids = set()
        for ent in ents:
            require(isinstance(ent, dict), f"意图层组件 {cid} 的实体必须是对象")
            eid = _ident(ent.get("id"), f"组件 {cid} 实体 ID")
            require(eid not in ent_ids, f"意图层组件 {cid} 实体 ID 重复：{eid}")
            ent_ids.add(eid)
            ename = _nonempty_str(ent.get("name"), f"组件 {cid} 实体名称", 240)
            kind = _nonempty_str(ent.get("kind"), f"组件 {cid} 实体类型", 80)
            _collect_anchor(ent.get("at"), anchors, f"组件 {cid} 实体 {ename}")
            _opt_str(ent.get("note"), f"组件 {cid} 实体说明", 2000)
            _opt_str(ent.get("obj"), f"组件 {cid} 对象索引键", 240)
            if "fields" in ent and ent["fields"] is not None:
                _str_list(ent["fields"], f"组件 {cid} 实体 {ename} 字段")
            if "pos" in ent and ent["pos"] is not None:
                pos = ent["pos"]
                require(
                    isinstance(pos, list)
                    and len(pos) == 2
                    and type(pos[0]) is int
                    and type(pos[1]) is int
                    and pos[0] >= 0
                    and pos[1] >= 0,
                    f"意图层组件 {cid} 实体 {ename} 位置 pos 无效",
                )
            if kind == "表":
                if ename in table_owners:
                    require(
                        table_owners[ename] == cid,
                        f"意图层数据表 {ename} 归属冲突：{table_owners[ename]} 与 {cid}",
                    )
                table_owners[ename] = cid
        rels = spec.get("rels", [])
        require(isinstance(rels, list), f"意图层组件 {cid} 的 rels 必须是数组")
        for rel in rels:
            require(isinstance(rel, dict), f"意图层组件 {cid} 的实体关系必须是对象")
            require(
                rel.get("a") in ent_ids and rel.get("b") in ent_ids,
                f"意图层组件 {cid} 的实体关系引用了未定义实体",
            )
            _opt_str(rel.get("t"), f"组件 {cid} 实体关系标签", 240)
            if "mode" in rel and rel["mode"] is not None:
                require(
                    rel["mode"] in REL_MODES,
                    f"意图层组件 {cid} 实体关系连线模式无效",
                )
            if "dim" in rel:
                require(isinstance(rel["dim"], bool), f"意图层组件 {cid} 关系 dim 必须是布尔值")
            if "at" in rel and rel["at"] is not None:
                require(
                    _is_num(rel["at"]) and 0 <= rel["at"] <= 1,
                    f"意图层组件 {cid} 关系标注位置 at 需在 0 至 1 之间",
                )
    return table_owners


def _validate_graph(raw, concept_ids, inside_tables, anchors):
    if raw is None:
        return
    require(isinstance(raw, dict), "意图层全局图 graph 必须是对象")
    _opt_str(raw.get("note"), "全局图说明", 4000)
    _opt_str(raw.get("how"), "全局图生成说明", 4000)
    stat = raw.get("stat")
    if stat is not None:
        require(isinstance(stat, dict), "意图层全局图 stat 必须是对象")
        for key, val in stat.items():
            require(
                type(val) is int and val >= 0,
                f"意图层全局图统计项 {key} 必须是非负整数",
            )
    tables = raw.get("tables", [])
    require(isinstance(tables, list), "意图层全局图 tables 必须是数组")
    table_names = set()
    for table in tables:
        require(isinstance(table, dict), "意图层全局图表项必须是对象")
        name = _nonempty_str(table.get("name"), "全局图表名", 200)
        require(name not in table_names, f"意图层全局图表名重复：{name}")
        table_names.add(name)
        owner = table.get("owner")
        require(owner in concept_ids, f"意图层全局图表 {name} 归属了未定义组件：{owner!r}")
        if name in inside_tables:
            require(
                inside_tables[name] == owner,
                f"意图层全局图表 {name} 归属 {owner} 与组件页归属 {inside_tables[name]} 不一致",
            )
        _collect_anchor(table.get("at"), anchors, f"全局图表 {name} 定义处")
    rels = raw.get("rels", [])
    require(isinstance(rels, list), "意图层全局图 rels 必须是数组")
    for rel in rels:
        require(isinstance(rel, dict), "意图层全局图关系必须是对象")
        a, b = rel.get("a"), rel.get("b")
        require(
            a in table_names and b in table_names,
            f"意图层全局图关系引用了未登记的表：{a!r} -> {b!r}",
        )
        _nonempty_str(rel.get("t"), f"全局图关系 {a} -> {b} 列名", 240)
        require(isinstance(rel.get("fk"), bool), f"意图层全局图关系 {a} -> {b} 的 fk 必须是布尔值")
        if "self" in rel:
            require(isinstance(rel["self"], bool), f"意图层全局图关系 {a} -> {b} 的 self 必须是布尔值")
        has_at = rel.get("at") is not None
        has_ev = rel.get("ev") is not None
        require(has_at or has_ev, f"意图层全局图关系 {a} -> {b} 缺少出处 at 或 ev")
        if has_at:
            _collect_anchor(rel["at"], anchors, f"全局图关系 {a} -> {b}")
        if has_ev:
            _collect_anchor_list(
                rel["ev"], anchors, f"全局图关系 {a} -> {b} 证据", nonempty=not has_at
            )


def _validate_crosscut(raw, concept_ids, mech_steps, anchors):
    if raw is None:
        return
    require(isinstance(raw, dict), "意图层横切规则 crosscut 必须是对象")
    _opt_str(raw.get("note"), "横切规则说明", 4000)
    topics = raw.get("topics", [])
    require(isinstance(topics, list), "意图层横切规则 topics 必须是数组")
    topic_ids = set()
    for topic in topics:
        require(isinstance(topic, dict), "意图层规则主题必须是对象")
        tid = _ident(topic.get("id"), "规则主题 ID")
        require(tid not in topic_ids, f"意图层规则主题 ID 重复：{tid}")
        topic_ids.add(tid)
        _nonempty_str(topic.get("title"), f"规则主题 {tid} 标题", 200)
        _opt_str(topic.get("question"), f"规则主题 {tid} 问题", 1000)
        items = topic.get("items")
        require(isinstance(items, list), f"意图层规则主题 {tid} 的 items 必须是数组")
        for item in items:
            require(isinstance(item, dict), f"意图层规则主题 {tid} 的条目必须是对象")
            _nonempty_str(item.get("t"), f"规则主题 {tid} 规则内容", 2000)
            where = item.get("where")
            require(
                isinstance(where, list)
                and bool(where)
                and all(cid in concept_ids for cid in where),
                f"意图层规则主题 {tid} 的守卫组件 where 必须是非空的已定义组件列表",
            )
            _collect_anchor_list(
                item.get("ev"), anchors, f"规则主题 {tid} 证据", nonempty=True
            )
            if item.get("at") is not None:
                _check_step_ref(item["at"], mech_steps, f"规则主题 {tid}")


def _validate_decisions(raw, mech_steps, anchors):
    if raw is None:
        return
    require(isinstance(raw, dict), "意图层设计决策 decisions 必须是对象")
    _opt_str(raw.get("note"), "设计决策说明", 4000)
    items = raw.get("list", [])
    require(isinstance(items, list), "意图层设计决策 list 必须是数组")
    dec_ids = set()
    for item in items:
        require(isinstance(item, dict), "意图层设计决策必须是对象")
        did = _ident(item.get("id"), "设计决策 ID")
        require(did not in dec_ids, f"意图层设计决策 ID 重复：{did}")
        dec_ids.add(did)
        _nonempty_str(item.get("t"), f"设计决策 {did} 结论", 2000)
        _nonempty_str(item.get("alt"), f"设计决策 {did} 替代方案或代价 alt", 2000)
        at = item.get("at")
        require(
            isinstance(at, list) and bool(at),
            f"意图层设计决策 {did} 至少需要关联一个机制步骤 at",
        )
        for ref in at:
            _check_step_ref(ref, mech_steps, f"设计决策 {did}")
        _collect_anchor_list(
            item.get("ev"), anchors, f"设计决策 {did} 证据", nonempty=True
        )
        _opt_str(item.get("why"), f"设计决策 {did} 的 why", 4000)
        src = item.get("src")
        if src is not None and src != "":
            require(
                src in WHY_SOURCES,
                f"意图层设计决策 {did} 的 src 只能是 comment、doc 或 code",
            )


def _validate_calibrate(raw, anchors):
    if raw is None:
        return
    require(isinstance(raw, dict), "意图层校准 calibrate 必须是对象")
    for opt in (
        "note",
        "openTitle",
        "wrongTitle",
        "driftTitle",
        "reflexionNote",
    ):
        _opt_str(raw.get(opt), f"校准 {opt}", 4000)
    for section in ("open", "wrong", "drift", "reflexion"):
        rows = raw.get(section)
        if rows is None:
            continue
        require(isinstance(rows, list), f"意图层校准 {section} 必须是数组")
        for row in rows:
            if isinstance(row, str):
                _nonempty_str(row, f"校准 {section} 条目", 4000)
            else:
                require(isinstance(row, dict), f"意图层校准 {section} 条目必须是字符串或对象")
                _nonempty_str(row.get("t"), f"校准 {section} 标题", 1000)
                _opt_str(row.get("d"), f"校准 {section} 说明", 4000)
                _opt_str(row.get("kind"), f"校准 {section} 类型", 80)
                if "ev" in row and row["ev"] is not None:
                    _collect_anchor_list(row["ev"], anchors, f"校准 {section} 证据")


def bind_anchors(snapshot, anchors):
    """Verify every ``(path, line)`` anchor against ``snapshot`` and extract context excerpts."""
    by_path = defaultdict(list)
    seen = set()
    for path, line in anchors:
        key = (path, line)
        if key not in seen:
            seen.add(key)
            by_path[path].append(line)
    require(
        len(seen) <= MAX_ANCHORS,
        f"意图层源码锚点数量超过上限（{len(seen)} > {MAX_ANCHORS}）",
    )
    bound = {}
    for path in sorted(by_path):
        require(path in snapshot.tree, f"意图层源码路径不存在：{path}")
        blob = snapshot.tree[path][0]
        lines = snapshot.lines(path)
        total = len(lines)
        for line in sorted(by_path[path]):
            require(
                1 <= line <= total,
                f"意图层源码行号越界：{path}:{line}（共 {total} 行）",
            )
            require(
                bool(lines[line - 1].strip()),
                f"意图层源码锚点指向空行：{path}:{line}",
            )
            first = max(1, line - CONTEXT_BEFORE)
            last = min(total, line + CONTEXT_AFTER)
            bound[f"{path}:{line}"] = {
                "path": path,
                "line": line,
                "blob": blob,
                "blocks": [[first, lines[first - 1 : last]]],
            }
    return bound


def verify_intent(snapshot, intent):
    """Validate the design-intent model and bind all its source anchors to ``snapshot``."""
    require(isinstance(intent, dict), "意图层 intent 必须是对象")
    schema = intent.get("schema", INTENT_SCHEMA)
    require(schema == INTENT_SCHEMA, f"不支持的意图层版本：{schema!r}")
    canvas = intent.get("canvas")
    require(isinstance(canvas, dict), "意图层缺少画布尺寸 canvas")
    require(
        _is_num(canvas.get("w"))
        and _is_num(canvas.get("h"))
        and canvas["w"] > 0
        and canvas["h"] > 0,
        "意图层画布尺寸 canvas.w / canvas.h 必须大于 0",
    )
    _validate_roles_and_conf(intent)
    anchors = []
    locus_ids = _validate_loci(intent.get("loci"))
    concept_ids = _validate_concepts(intent.get("concepts"), locus_ids, anchors)
    mech_steps = _validate_mechanisms(intent.get("mechanisms"), concept_ids, anchors)
    _validate_mech_groups(intent.get("mechGroups"), mech_steps)
    _validate_features(intent.get("features"), mech_steps)
    _validate_intro(intent.get("intro"), mech_steps, anchors)
    overview = intent.get("overview")
    if overview is not None:
        require(isinstance(overview, dict), "意图层 overview 必须是对象")
        _opt_str(overview.get("note"), "全景图说明", 4000)
    inside_tables = _validate_inside(intent.get("inside"), concept_ids, anchors)
    _validate_graph(intent.get("graph"), concept_ids, inside_tables, anchors)
    _validate_crosscut(intent.get("crosscut"), concept_ids, mech_steps, anchors)
    _validate_decisions(intent.get("decisions"), mech_steps, anchors)
    _validate_calibrate(intent.get("calibrate"), anchors)
    return bind_anchors(snapshot, anchors)
