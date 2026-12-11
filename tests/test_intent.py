"""Unit tests for the design-intent layer schema, validation and source binding."""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from archreader.index import compiler
from archreader.intent import verify_intent
from archreader.intelligence import chat, intent_context
from archreader.publication import initial, load_analysis, materialize, publish
from archreader.store import ReaderError, Snapshot


REPO_FILES = {
    "docs/guide.md": "# Order Desk\nOrders enter via HTTP and settle through the queue.\n",
    "migrations/001_init.sql": (
        "CREATE TABLE orders (\n"
        "  id TEXT PRIMARY KEY,\n"
        "  parent_id TEXT REFERENCES orders(id)\n"
        ");\n"
        "CREATE TABLE queue_jobs (\n"
        "  id TEXT PRIMARY KEY,\n"
        "  order_id TEXT REFERENCES orders(id),\n"
        "  worker_id TEXT\n"
        ");\n"
    ),
    "src/api/orders.py": (
        "from worker.queue import enqueue_order\n"
        "\n"
        "def place_order(order_id):\n"
        "    return enqueue_order(order_id)\n"
    ),
    "src/worker/queue.py": (
        "def enqueue_order(order_id):\n"
        "    # Lock the order row before inserting to avoid duplicate jobs.\n"
        "    return {'order_id': order_id, 'status': 'queued'}\n"
        "\n"
        "def claim_job():\n"
        "    return 'claimed'\n"
    ),
    "ui/orders.ts": (
        "export function submitOrder(id: string) {\n"
        "  return { id };\n"
        "}\n"
    ),
}


def sample_intent():
    return {
        "schema": 1,
        "canvas": {"w": 900, "h": 420},
        "loci": [
            {"id": "client", "name": "前端", "sub": "浏览器", "x": 10, "y": 10, "w": 220, "h": 400},
            {"id": "server", "name": "服务端", "sub": "Python", "x": 250, "y": 10, "w": 630, "h": 400},
        ],
        "roles": {
            "core": {"name": "领域核心候选", "short": "核心"},
            "support": {"name": "支撑", "short": "支撑"},
            "external": {"name": "外部", "short": "外部"},
        },
        "conf": {
            "code": "已读源码",
            "comment": "依据：代码注释",
            "doc": "来自文档",
            "none": "没写为什么",
        },
        "intro": {
            "title": "订单工作台：合成测试样例",
            "lede": "用于校验设计意图层的结构与源码锚点绑定。",
            "map": [
                {
                    "t": "入口",
                    "note": "一条入口机制",
                    "src": {"p": "docs/guide.md", "l": 2, "doc": True, "label": "文档说明"},
                    "items": [{"t": "下单", "hint": "提交新订单", "m": "submit", "n": 1}],
                }
            ],
            "loops": [
                {
                    "t": "主循环",
                    "note": "下单到领取",
                    "cards": [
                        {"t": "提交", "do": "发起订单", "see": "队列多一行", "m": "submit", "n": 1},
                        {"t": "重试", "do": "失败重试", "see": "重新入队", "m": "retry", "n": 1},
                    ],
                }
            ],
            "more": [{"t": "重试", "do": "失败后再次入队", "see": "复用主链路", "m": "retry", "n": 1}],
            "vocab": [
                {
                    "t": "订单",
                    "d": "一次下单请求。",
                    "code": "orders 表",
                    "p": "migrations/001_init.sql",
                    "l": 1,
                }
            ],
            "blocks": [
                {
                    "name": "系统上下文",
                    "what": "全局入口",
                    "where": "①",
                    "has": "新增",
                    "intent": True,
                }
            ],
            "about": ["合成夹具说明。"],
        },
        "overview": {"note": "三个概念组件。"},
        "mechGroups": [
            {"id": "spine", "name": "主干", "note": "核心链路", "ms": ["submit"]},
            {"id": "aux", "name": "分支", "note": "借用主干步骤", "ms": ["retry"]},
        ],
        "features": {
            "note": "合成清单。",
            "classes": [
                {"id": "main", "name": "主线", "rule": "有独立入口"},
                {"id": "support", "name": "支撑", "rule": "辅助能力"},
            ],
            "sources": [
                {"id": "docs", "name": "文档", "short": "文档", "count": "1 页", "file": "docs/guide.md"},
                {"id": "sql", "name": "建表语句", "short": "建表", "count": "2 张", "file": "migrations/001_init.sql"},
            ],
            "rows": [
                {
                    "name": "下单入队",
                    "cls": "main",
                    "m": "submit",
                    "n": 1,
                    "where": "主链路入口",
                    "docs": ["guide"],
                    "sql": ["orders", "queue_jobs"],
                },
                {
                    "name": "静态界面",
                    "cls": "support",
                    "where": "展示表单",
                },
            ],
        },
        "concepts": [
            {
                "id": "ui",
                "name": "订单页面",
                "role": "support",
                "locus": "client",
                "alias": ["ui"],
                "parts": [{"name": "提交函数", "door": "ui/orders.ts", "l": 1, "sym": "submitOrder"}],
                "box": {"x": 24, "y": 62, "w": 190, "h": 90},
                "size": "ui/orders.ts",
                "job": "收集用户订单。",
                "decides": ["提交参数"],
                "owns": ["表单状态"],
                "roleWhy": "换前端不影响入队规则。",
            },
            {
                "id": "api",
                "name": "订单接口",
                "role": "support",
                "locus": "server",
                "alias": ["src/api"],
                "parts": [{"name": "接口入口", "door": "src/api/orders.py", "l": 3, "sym": "place_order"}],
                "box": {"x": 270, "y": 62, "w": 200, "h": 90},
                "size": "src/api",
                "job": "接收请求并转交队列。",
                "decides": ["参数校验"],
                "owns": ["orders 表"],
                "roleWhy": "承担入口转发。",
            },
            {
                "id": "queue",
                "name": "任务队列",
                "role": "core",
                "locus": "server",
                "alias": ["src/worker"],
                "parts": [
                    {"name": "入队", "door": "src/worker/queue.py", "l": 1, "sym": "enqueue_order"},
                    {"name": "领取", "door": "src/worker/queue.py", "l": 5, "sym": "claim_job"},
                ],
                "box": {"x": 540, "y": 62, "w": 220, "h": 90},
                "size": "src/worker",
                "job": "持久化待执行任务并原子领取。",
                "decides": ["任务状态迁移"],
                "owns": ["queue_jobs 表"],
                "roleWhy": "系统唯一汇合点。",
            },
        ],
        "inside": {
            "api": {
                "note": "接口组件",
                "pk": [{"name": "src/api", "lines": 3, "files": 1, "what": "HTTP 接口"}],
                "ents": [
                    {
                        "id": "orders",
                        "name": "orders",
                        "kind": "表",
                        "at": {"p": "migrations/001_init.sql", "l": 1},
                        "fields": ["id", "parent_id"],
                        "note": "订单表",
                        "pos": [0, 0],
                    },
                    {
                        "id": "place",
                        "name": "place_order",
                        "kind": "函数",
                        "at": {"p": "src/api/orders.py", "l": 3, "sym": "place_order"},
                        "note": "下单入口",
                        "pos": [1, 0],
                    },
                ],
                "rels": [{"a": "place", "b": "orders", "t": "写入", "mode": "h"}],
            },
            "queue": {
                "note": "队列组件",
                "pk": [{"name": "src/worker", "lines": 5, "files": 1, "what": "队列与领取"}],
                "ents": [
                    {
                        "id": "jobs",
                        "name": "queue_jobs",
                        "kind": "表",
                        "at": {"p": "migrations/001_init.sql", "l": 5},
                        "fields": ["id", "order_id", "worker_id"],
                        "note": "队列表",
                        "pos": [0, 0],
                    }
                ],
                "rels": [],
            },
        },
        "graph": {
            "note": "合成全局图。",
            "how": "来自迁移脚本。",
            "stat": {"tables": 2, "shown": 2, "fk": 2, "fkEdges": 2, "convEdges": 0, "crossFk": 1, "crossConv": 0, "self": 1},
            "tables": [
                {"name": "orders", "owner": "api", "at": {"p": "migrations/001_init.sql", "l": 1}},
                {"name": "queue_jobs", "owner": "queue", "at": {"p": "migrations/001_init.sql", "l": 5}},
            ],
            "rels": [
                {
                    "a": "orders",
                    "b": "orders",
                    "t": "parent_id",
                    "fk": True,
                    "self": True,
                    "at": {"p": "migrations/001_init.sql", "l": 3},
                },
                {
                    "a": "queue_jobs",
                    "b": "orders",
                    "t": "order_id",
                    "fk": True,
                    "self": False,
                    "at": {"p": "migrations/001_init.sql", "l": 7},
                },
            ],
        },
        "mechanisms": [
            {
                "id": "submit",
                "mark": "①",
                "title": "下单入队",
                "shortTitle": "下单",
                "group": "spine",
                "question": "订单提交后怎样进入队列？",
                "takeaway": "接口转发给队列，队列写一行待领取任务。",
                "steps": [
                    {
                        "n": 1,
                        "from": "ui",
                        "to": "api",
                        "verb": "提交",
                        "title": "前端发起下单请求",
                        "does": "调用提交函数。",
                        "why": "",
                        "state": "请求发出",
                        "evidence": [{"p": "ui/orders.ts", "l": 1, "sym": "submitOrder"}],
                    },
                    {
                        "n": 2,
                        "from": "api",
                        "to": "queue",
                        "verb": "入队",
                        "title": "接口把订单放进队列",
                        "does": "调用 enqueue_order。",
                        "why": "入队前锁订单行防止重复。",
                        "whySrc": "comment",
                        "state": "queue_jobs 多一行",
                        "evidence": [
                            {"p": "src/api/orders.py", "l": 3, "sym": "place_order"},
                            {"p": "src/worker/queue.py", "l": 2, "sym": "Lock the order row"},
                        ],
                    },
                    {
                        "n": 3,
                        "focus": ["queue"],
                        "part": "领取",
                        "branch": True,
                        "title": "领取失败时等待重试",
                        "does": "留待下一轮领取。",
                        "why": "",
                        "evidence": [{"p": "src/worker/queue.py", "l": 5, "sym": "claim_job"}],
                    },
                ],
            },
            {
                "id": "retry",
                "mark": "②",
                "title": "失败重试",
                "group": "aux",
                "question": "失败后怎样重新入队？",
                "takeaway": "复用主干的入队步骤。",
                "reuse": [{"m": "submit", "n": 2, "after": 1}],
                "steps": [
                    {
                        "n": 1,
                        "focus": ["queue"],
                        "title": "判断允许重试",
                        "does": "检查状态并重新走入队。",
                        "why": "",
                        "evidence": [{"p": "src/worker/queue.py", "l": 1, "sym": "enqueue_order"}],
                    }
                ],
            },
        ],
        "crosscut": {
            "note": "跨组件规则。",
            "topics": [
                {
                    "id": "once",
                    "title": "避免重复任务",
                    "question": "怎么保证同一订单不重复入队？",
                    "items": [
                        {
                            "t": "入队前先锁订单行。",
                            "where": ["api", "queue"],
                            "ev": [{"p": "src/worker/queue.py", "l": 2}],
                            "at": {"m": "submit", "n": 2},
                        },
                        {
                            "t": "队列表用外键约束订单存在。",
                            "where": ["queue"],
                            "ev": [{"p": "migrations/001_init.sql", "l": 7}],
                        },
                    ],
                }
            ],
        },
        "decisions": {
            "note": "关键取舍。",
            "list": [
                {
                    "id": "table-queue",
                    "t": "用数据库表作队列",
                    "alt": "引入独立消息队列需要维护两套事务一致性",
                    "at": [{"m": "submit", "n": 2}],
                    "ev": [{"p": "migrations/001_init.sql", "l": 5}],
                    "why": "单库事务简单。",
                    "src": "doc",
                }
            ],
        },
        "calibrate": {
            "note": "测试校准信息。",
            "openTitle": "未覆盖部分",
            "open": ["未运行集成测试。"],
            "wrongTitle": "已修正错误",
            "wrong": [],
            "driftTitle": "文档与代码差异",
            "drift": [
                {
                    "t": "示例差异",
                    "d": "文档未写重试细节。",
                    "ev": [{"p": "docs/guide.md", "l": 2, "doc": True}],
                }
            ],
            "reflexionNote": "对账示例。",
            "reflexion": [
                {
                    "kind": "一致",
                    "t": "接口直接导入队列",
                    "d": "与机制一步一致。",
                    "ev": [{"p": "src/api/orders.py", "l": 1}],
                }
            ],
        },
    }


def smallest_intent():
    """One place, one component, one mechanism with one step: every other part of an intent is missing."""
    return {
        "canvas": {"w": 600, "h": 300},
        "loci": [{"id": "desk", "name": "柜台", "x": 20, "y": 20, "w": 560, "h": 260}],
        "concepts": [
            {
                "id": "till",
                "name": "收银台",
                "role": "core",
                "locus": "desk",
                "job": "收钱并记一笔。",
                "roleWhy": "唯一的业务落点。",
                "box": {"x": 200, "y": 100, "w": 200, "h": 100},
            }
        ],
        "mechGroups": [{"id": "main", "name": "主干", "ms": ["sell"]}],
        "mechanisms": [
            {
                "id": "sell",
                "title": "卖一件",
                "question": "一件商品怎样卖出去？",
                "steps": [{"n": 1, "focus": ["till"], "title": "收银台记下这一笔", "does": "写一行。"}],
            }
        ],
    }


class IntentTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.repo = self.root / "repo"
        self.repo.mkdir()
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)
        for rel, body in REPO_FILES.items():
            path = self.repo / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(body, encoding="utf8")
        for args in (["add", "-A"], ["commit", "-qm", "initial"]):
            subprocess.run(
                [
                    "git", "-C", str(self.repo),
                    "-c", "user.name=Test", "-c", "user.email=test@localhost",
                    "-c", "commit.gpgsign=false", *args,
                ],
                check=True,
                capture_output=True,
            )
        self.snapshot = Snapshot(self.repo, "HEAD")
        self.facts = compiler(self.snapshot, False)
        self.doc = initial(self.snapshot, "OrderDesk")

    def test_valid_intent_verifies_binds_docs_and_migrations_and_publishes(self):
        doc = {**self.doc, "intent": sample_intent()}
        payload = materialize(self.snapshot, self.facts, doc)
        self.assertIn("intent", payload)
        self.assertIn("intentEvidence", payload)
        # Docs and migrations are bound directly from Git blobs even when not in AST facts.
        self.assertIn("docs/guide.md:2", payload["intentEvidence"])
        self.assertIn("migrations/001_init.sql:7", payload["intentEvidence"])
        entry = payload["intentEvidence"]["src/worker/queue.py:2"]
        self.assertEqual(entry["blob"], self.snapshot.tree["src/worker/queue.py"][0])
        self.assertEqual(entry["line"], 2)
        self.assertEqual(entry["blocks"][0][0], 1)
        self.assertIn("Lock the order row", entry["blocks"][0][1][1])

        out = self.root / "reader.html"
        publish(payload, out)
        raw = out.read_bytes()
        self.assertIn(b'"intent":', raw)
        self.assertIn(b'"intentEvidence":', raw)

    def test_without_intent_payload_stays_unchanged(self):
        payload = materialize(self.snapshot, self.facts, self.doc)
        self.assertNotIn("intent", payload)
        self.assertNotIn("intentEvidence", payload)

    def test_concept_requires_role_why(self):
        bad = sample_intent()
        bad["concepts"][0]["roleWhy"] = "   "
        with self.assertRaisesRegex(ReaderError, "roleWhy"):
            verify_intent(self.snapshot, bad)

    def test_step_requires_edge_or_focus_and_valid_why_src(self):
        bad = sample_intent()
        step = bad["mechanisms"][0]["steps"][0]
        del step["from"]
        del step["to"]
        with self.assertRaisesRegex(ReaderError, "from/to 或 focus"):
            verify_intent(self.snapshot, bad)

        bad2 = sample_intent()
        bad2["mechanisms"][0]["steps"][1]["whySrc"] = "guessed"
        with self.assertRaisesRegex(ReaderError, "whySrc"):
            verify_intent(self.snapshot, bad2)

    def test_mech_groups_must_partition_all_mechanisms_exactly_once(self):
        dup = sample_intent()
        dup["mechGroups"][1]["ms"].append("submit")
        with self.assertRaisesRegex(ReaderError, "多个分组"):
            verify_intent(self.snapshot, dup)

        missing = sample_intent()
        missing["mechGroups"] = [missing["mechGroups"][0]]
        with self.assertRaisesRegex(ReaderError, "未归入任何分组"):
            verify_intent(self.snapshot, missing)

    def test_reuse_validates_target_step_and_after_step(self):
        bad_self = sample_intent()
        bad_self["mechanisms"][1]["reuse"] = [{"m": "retry", "n": 1, "after": 1}]
        with self.assertRaisesRegex(ReaderError, "来源机制"):
            verify_intent(self.snapshot, bad_self)

        bad_after = sample_intent()
        bad_after["mechanisms"][0]["reuse"] = [{"m": "retry", "n": 1, "after": 3}]
        with self.assertRaisesRegex(ReaderError, "挂载点 after"):
            verify_intent(self.snapshot, bad_after)

    def test_main_feature_requires_valid_mechanism_step(self):
        bad = sample_intent()
        bad["features"]["rows"][0]["n"] = 99
        with self.assertRaisesRegex(ReaderError, "不存在的步骤"):
            verify_intent(self.snapshot, bad)

    def test_graph_table_owner_conflict_and_missing_source_rejected(self):
        bad_owner = sample_intent()
        bad_owner["graph"]["tables"][0]["owner"] = "queue"
        with self.assertRaisesRegex(ReaderError, "不一致"):
            verify_intent(self.snapshot, bad_owner)

        bad_rel = sample_intent()
        del bad_rel["graph"]["rels"][0]["at"]
        with self.assertRaisesRegex(ReaderError, "缺少出处"):
            verify_intent(self.snapshot, bad_rel)

    def test_crosscut_and_decision_invariants(self):
        bad_rule = sample_intent()
        bad_rule["crosscut"]["topics"][0]["items"][0]["where"] = []
        with self.assertRaisesRegex(ReaderError, "守卫组件 where"):
            verify_intent(self.snapshot, bad_rule)

        bad_dec = sample_intent()
        bad_dec["decisions"]["list"][0]["alt"] = ""
        with self.assertRaisesRegex(ReaderError, "alt"):
            verify_intent(self.snapshot, bad_dec)

    def test_anchor_rejects_missing_path_traversal_oob_and_blank_line(self):
        bad_path = sample_intent()
        bad_path["decisions"]["list"][0]["ev"] = [{"p": "no/such.py", "l": 1}]
        with self.assertRaisesRegex(ReaderError, "路径不存在"):
            verify_intent(self.snapshot, bad_path)

        bad_trav = sample_intent()
        bad_trav["decisions"]["list"][0]["ev"] = [{"p": "../escape.py", "l": 1}]
        with self.assertRaisesRegex(ReaderError, "路径无效"):
            verify_intent(self.snapshot, bad_trav)

        bad_oob = sample_intent()
        bad_oob["decisions"]["list"][0]["ev"] = [{"p": "ui/orders.ts", "l": 99}]
        with self.assertRaisesRegex(ReaderError, "行号越界"):
            verify_intent(self.snapshot, bad_oob)

        bad_blank = sample_intent()
        # Line 2 of src/api/orders.py is blank.
        bad_blank["decisions"]["list"][0]["ev"] = [{"p": "src/api/orders.py", "l": 2}]
        with self.assertRaisesRegex(ReaderError, "空行"):
            verify_intent(self.snapshot, bad_blank)

    def test_intro_source_is_bound_and_must_point_into_the_commit(self):
        # The opening paragraph says which document it was rewritten from; that line is bound like any other.
        intent = sample_intent()
        intent["intro"]["src"] = {"p": "docs/guide.md", "l": 1, "doc": True, "label": "guide"}
        bound = verify_intent(self.snapshot, intent)
        self.assertIn("docs/guide.md:1", bound)
        self.assertEqual(bound["docs/guide.md:1"]["line"], 1)

        missing = sample_intent()
        missing["intro"]["src"] = {"p": "no/such.md", "l": 1}
        with self.assertRaisesRegex(ReaderError, "路径不存在"):
            verify_intent(self.snapshot, missing)

        not_an_anchor = sample_intent()
        not_an_anchor["intro"]["src"] = "docs/guide.md"
        with self.assertRaisesRegex(ReaderError, "首页导语出处必须是对象"):
            verify_intent(self.snapshot, not_an_anchor)

        blank = sample_intent()
        blank["inside"]["queue"]["emptyNote"] = 42
        with self.assertRaisesRegex(ReaderError, "无包说明"):
            verify_intent(self.snapshot, blank)

    def test_assistant_context_names_what_the_intent_page_shows(self):
        # Only the intent page has a selection of the intent to tell the assistant about.
        data = {"intent": sample_intent()}
        self.assertEqual(intent_context(data, {"view": "map", "concept": "ui"}), (None, []))
        self.assertEqual(intent_context({}, {"view": "intent", "concept": "ui"}), (None, []))
        self.assertEqual(intent_context(data, {"view": "intent"}), (None, []))
        # An identifier the intent does not have names nothing.
        unknown = {
            "view": "intent",
            "concept": "nope",
            "mechanism": "nope",
            "topic": "nope",
            "decision": "nope",
            "table": "nope",
        }
        self.assertEqual(intent_context(data, unknown), (None, []))

        summary, anchors = intent_context(data, {"view": "intent", "concept": "ui"})
        self.assertEqual(
            summary, {"concept": {"id": "ui", "name": "订单页面", "job": "收集用户订单。"}}
        )
        self.assertEqual(anchors, ["ui/orders.ts:1"])

        # The page sends the step as text.
        summary, anchors = intent_context(
            data, {"view": "intent", "mechanism": "submit", "intentStep": "2"}
        )
        self.assertEqual(
            summary["mechanism"],
            {"id": "submit", "title": "下单入队", "question": "订单提交后怎样进入队列？"},
        )
        self.assertEqual(
            summary["step"],
            {"n": 2, "title": "接口把订单放进队列", "does": "调用 enqueue_order。"},
        )
        self.assertEqual(anchors, ["src/api/orders.py:3", "src/worker/queue.py:2"])
        summary, anchors = intent_context(
            data, {"view": "intent", "mechanism": "submit", "intentStep": 99}
        )
        self.assertNotIn("step", summary)
        self.assertEqual(anchors, [])

        summary, anchors = intent_context(data, {"view": "intent", "topic": "once"})
        self.assertEqual(summary, {"topic": {"id": "once", "title": "避免重复任务"}})
        self.assertEqual(anchors, ["src/worker/queue.py:2", "migrations/001_init.sql:7"])

        summary, anchors = intent_context(
            data, {"view": "intent", "decision": "table-queue"}
        )
        self.assertEqual(
            summary["decision"],
            {
                "id": "table-queue",
                "t": "用数据库表作队列",
                "alt": "引入独立消息队列需要维护两套事务一致性",
            },
        )
        self.assertEqual(anchors, ["migrations/001_init.sql:5"])

        # A table brings where it is defined and the lines its relations are defined on.
        summary, anchors = intent_context(data, {"view": "intent", "table": "orders"})
        self.assertEqual(summary, {"table": {"name": "orders", "owner": "api"}})
        self.assertEqual(
            anchors,
            ["migrations/001_init.sql:1", "migrations/001_init.sql:3", "migrations/001_init.sql:7"],
        )

        # A line of the global map: the relation between two tables, with where both tables are defined.
        summary, anchors = intent_context(
            data, {"view": "intent", "fromTable": "queue_jobs", "toTable": "orders"}
        )
        self.assertEqual(
            summary,
            {
                "relation": {
                    "from": "queue_jobs",
                    "to": "orders",
                    "column": "order_id",
                    "foreignKey": True,
                    "owners": ["queue", "api"],
                }
            },
        )
        self.assertEqual(
            anchors,
            ["migrations/001_init.sql:5", "migrations/001_init.sql:1", "migrations/001_init.sql:7"],
        )
        # A line the map does not have, in the direction it does not run, names nothing.
        for pick in (
            {"view": "intent", "fromTable": "orders", "toTable": "queue_jobs"},
            {"view": "intent", "fromTable": "orders"},
            {"view": "intent", "fromTable": "orders", "toTable": "nope"},
        ):
            self.assertEqual(intent_context(data, pick), (None, []), pick)

    def test_assistant_is_given_the_selected_step_and_its_source_from_the_pinned_commit(self):
        payload = materialize(
            self.snapshot, self.facts, {**self.doc, "intent": sample_intent()}
        )
        seen = []

        def call(prompt):
            seen.append(json.loads(prompt.splitlines()[1]))
            # An answer that cites the first source it was given, as the model would.
            refs = [s["ref"] for s in seen[-1]["repos"][0]["sources"] if "intent-" in s["ref"]]
            return {"answer": "接口把订单放进队列。", "refs": refs[:1]}

        selection = {"view": "intent", "mechanism": "submit", "intentStep": 2}
        answer = chat(
            "订单工作台",
            {"r": (self.snapshot, payload)},
            selection,
            "第 2 步做了什么？",
            [],
            call,
        )
        card = seen[0]["repos"][0]
        self.assertEqual(card["selection"], selection)
        self.assertEqual(card["selectedIntent"]["step"]["title"], "接口把订单放进队列")
        bound = [s for s in card["sources"] if s["ref"].startswith("r:intent-")]
        self.assertEqual(
            [s["path"] for s in bound], ["src/api/orders.py", "src/worker/queue.py"]
        )
        # The excerpt is the bound one: it starts four lines above the cited line, at the first line.
        self.assertEqual(bound[0]["first"], 1)
        self.assertEqual(bound[0]["lines"], payload["intentEvidence"]["src/api/orders.py:3"]["blocks"][0][1][:12])
        # What the answer cites is tied to the pinned commit.
        self.assertEqual(answer["sources"][0]["ref"], "r:intent-1")
        self.assertEqual(answer["sources"][0]["commit"], self.snapshot.commit)
        self.assertEqual(answer["sources"][0]["blob"], self.snapshot.tree["src/api/orders.py"][0])

        # Another page, or a step the mechanism does not have: nothing of the intent is added.
        for selection in ({"view": "city", "mechanism": "submit", "intentStep": 2}, {"view": "intent", "intentStage": 4}):
            seen.clear()
            chat(
                "订单工作台",
                {"r": (self.snapshot, payload)},
                selection,
                "这一页讲了什么？",
                [],
                call,
            )
            card = seen[0]["repos"][0]
            self.assertNotIn("selectedIntent", card)
            self.assertFalse([s for s in card["sources"] if s["ref"].startswith("r:intent-")])

    def test_the_smallest_intent_is_published_and_tells_the_assistant_what_it_has(self):
        # Places, one component and one step are enough. Nothing else is filled in for what is missing.
        doc = {**self.doc, "intent": smallest_intent()}
        payload = materialize(self.snapshot, self.facts, doc)
        self.assertEqual(
            sorted(payload["intent"]), ["canvas", "concepts", "loci", "mechGroups", "mechanisms"]
        )
        self.assertEqual(payload["intentEvidence"], {})
        data = {"intent": payload["intent"]}
        summary, anchors = intent_context(
            data, {"view": "intent", "mechanism": "sell", "intentStep": "1"}
        )
        self.assertEqual(summary["step"]["title"], "收银台记下这一笔")
        self.assertEqual(anchors, [])
        self.assertEqual(
            intent_context(data, {"view": "intent", "concept": "till"})[0]["concept"]["name"],
            "收银台",
        )
        # The parts the intent does not have name nothing, under whatever key they are asked for.
        for pick in (
            {"view": "intent", "topic": "once"},
            {"view": "intent", "decision": "once"},
            {"view": "intent", "table": "orders"},
            {"view": "intent", "fromTable": "orders", "toTable": "queue_jobs"},
            {"view": "intent", "mechanism": "submit"},
        ):
            self.assertEqual(intent_context(data, pick), (None, []), pick)

    def test_profile_with_intent_works_without_metrics_file(self):

        baseline = self.root / "profile"
        baseline.mkdir()
        (baseline / "analysis.json").write_text(
            json.dumps({**self.doc, "intent": sample_intent()}), encoding="utf8"
        )
        with patch.dict(os.environ, {"ARCHREADER_PROFILE": str(baseline)}):
            doc, curated = load_analysis(self.snapshot)
            facts = compiler(self.snapshot, curated)
            payload = materialize(self.snapshot, facts, doc)
        self.assertTrue(curated)
        self.assertEqual(facts["metric"], "NLOC")
        self.assertIn("intent", payload)
        self.assertIn("ui/orders.ts:1", payload["intentEvidence"])

    def test_the_example_in_the_baseline_guide_publishes(self):
        # The format document ends with an intent that carries evidence. It has to stay one that verifies.
        guide = (Path(__file__).resolve().parent.parent / "profiles" / "README.md").read_text(
            encoding="utf8"
        )
        block = guide.index("```json", guide.index("带出处的例子")) + len("```json")
        example = json.loads(guide[block : guide.index("```", block)])
        self.assertEqual(
            sorted(verify_intent(self.snapshot, example)), ["ui/orders.ts:1"]
        )


if __name__ == "__main__":
    unittest.main()
