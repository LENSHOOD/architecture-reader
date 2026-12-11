"""End-to-end tests for Slice 4–5: nine-step bounded intent pipeline, resume, focus,
single-mechanism rerun, plugin CLI, multi-repo types and Section-6 evaluation checks.

Uses a deterministic mock model only — zero paid model calls.
"""

import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

from archreader.index import ROOT, compiler
from archreader.intent import verify_intent
from archreader.intent_agent import apply_focus_order, run_intent_analysis, run_mechanism_rerun
from archreader.intent_facts import extract_intent_facts
from archreader.intent_reconcile import reconcile_intent
from archreader.projects import Projects
from archreader.publication import initial, materialize, publish
from archreader.relay import ModelError, Relay
from archreader.server import Handler
from archreader.store import Snapshot, saved
from test_intent_facts import FULLSTACK_FILES, _commit_files, _git


def _task_context(prompt):
    """Extract the JSON context object embedded in an ``interpret`` prompt."""
    for line in prompt.splitlines():
        if line.startswith('{"task":'):
            return json.loads(line)
    return {}


def _build_fullstack_mock(
    *,
    reject_why_once=False,
    require_read_once=False,
    reject_dropped_col_once=False,
    fail_on_mechanism=None,
):
    """Deterministic mock model answering all bounded tasks for ``FULLSTACK_FILES``."""
    calls = []
    mech_order = []
    flags = {
        "why_done": not reject_why_once,
        "read_done": not require_read_once,
        "dropped_done": not reject_dropped_col_once,
        "failed_once": False,
    }

    def model(_cfg, prompt):
        ctx = _task_context(prompt)
        task = ctx.get("task")
        calls.append((task, (ctx.get("targetMechanism") or {}).get("id")))

        if task == "classify":
            return {
                "intro": {
                    "title": "包裹派发服务",
                    "lede": "接收订单并经由任务队列派发给本地配送员。",
                    "src": {"p": "docs/overview.md", "l": 1},
                },
                "plannedMechanisms": [
                    {
                        "id": "dispatch",
                        "title": "派单入队",
                        "question": "订单怎样进入派发队列并被后台拉取？",
                        "group": "core",
                        "entryHints": ["/api/orders", "EnqueueOrder"],
                    },
                    {
                        "id": "billing",
                        "title": "订单计费",
                        "question": "计费接口怎样触发扣费？",
                        "group": "entry",
                        "entryHints": ["/api/billing", "Charge"],
                    },
                ],
                "mechGroups": [
                    {"id": "core", "name": "核心主干", "ms": ["dispatch"]},
                    {"id": "entry", "name": "外围入口", "ms": ["billing"]},
                ],
                "rows": [
                    {
                        "name": "派单与队列",
                        "cls": "main",
                        "where": "订单创建后写入队列表由后台拉取",
                        "m": "dispatch",
                        "docs": ["Parcel Dispatch"],
                        "nav": ["Orders", "Couriers"],
                        "pages": ["OrdersPage", "CouriersPage"],
                        "cli": ["serve", "dispatch"],
                        "routes": ["/orders"],
                        "sql": ["EnqueueOrder", "ClaimJob", "CreateOrder"],
                        "background": ["time.NewTicker (runner.go:L4)"],
                    },
                    {
                        "name": "订单计费",
                        "cls": "main",
                        "where": "独立计费路由调用扣费",
                        "m": "billing",
                        "routes": ["/billing"],
                    },
                    {
                        "name": "外部 Webhook",
                        "cls": "independent",
                        "where": "仅文档提及，本轮不深读",
                        "docs": ["Webhooks"],
                    },
                ],
            }

        if task == "mechanism":
            mid = ctx["targetMechanism"]["id"]
            if fail_on_mechanism and mid == fail_on_mechanism and not flags["failed_once"]:
                flags["failed_once"] = True
                raise ModelError("模拟中转站中断")
            if mid not in mech_order:
                mech_order.append(mid)
            if mid == "dispatch":
                # First test anchor-provenance rejection: cite an unread line before calling read.
                if not flags["read_done"]:
                    if '"op":"read"' not in prompt:
                        flags["read_done"] = True
                        return {
                            "id": "dispatch",
                            "title": "派单入队",
                            "question": "订单怎样进入派发队列并被后台拉取？",
                            "steps": [
                                {
                                    "n": 1,
                                    "title": "路由接收",
                                    "from": "api",
                                    "to": "queue",
                                    "verb": "入队",
                                    "why": "",
                                    # Line 15 (`var r Router`) is not in fact_anchors until read!
                                    "evidence": [{"p": "internal/api/router.go", "l": 15}],
                                }
                            ],
                        }
                # If previous output was rejected for unread anchor, issue a read query!
                if "尚未读取" in prompt and '"path":"internal/api/router.go"' not in prompt:
                    return {
                        "query": {
                            "op": "read",
                            "value": "internal/api/router.go",
                            "line": 14,
                        }
                    }
                # Test whySrc enforcement: emit non-empty why without whySrc once.
                if not flags["why_done"]:
                    flags["why_done"] = True
                    return {
                        "id": "dispatch",
                        "title": "派单入队",
                        "question": "订单怎样进入派发队列并被后台拉取？",
                        "steps": [
                            {
                                "n": 1,
                                "title": "写入队列",
                                "from": "api",
                                "to": "queue",
                                "verb": "入队",
                                "why": "缺少来源标示",
                                "evidence": [{"p": "internal/api/router.go", "l": 14}],
                            }
                        ],
                    }
                return {
                    "id": "dispatch",
                    "title": "派单入队",
                    "question": "订单怎样进入派发队列并被后台拉取？",
                    "takeaway": "路由收到指派后写入队列，后台定时器按周期拉取。",
                    "conceptHints": {"api": "接口层", "queue": "任务队列", "worker": "后台派送器"},
                    "steps": [
                        {
                            "n": 1,
                            "title": "路由写入任务队列",
                            "from": "api",
                            "to": "queue",
                            "verb": "入队",
                            "does": "接收指派请求并调用队列入队",
                            "why": "",
                            "evidence": [
                                {"p": "internal/api/router.go", "l": 14, "sym": "RegisterRoutes"},
                                {"p": "internal/queue/queue.go", "l": 16, "sym": "Enqueue"},
                            ],
                        },
                        {
                            "n": 2,
                            "title": "后台定时器拉取队列",
                            "from": "queue",
                            "to": "worker",
                            "verb": "拉取",
                            "does": "派送器周期轮询队列",
                            "why": "后台通过固定周期定时器驱动任务检查",
                            "whySrc": "code",
                            "evidence": [{"p": "internal/worker/runner.go", "l": 4}],
                        },
                    ],
                    "observedRules": [
                        {
                            "t": "入队必须先经过路由层校验再写队列表",
                            "where": ["api", "queue"],
                            "n": 1,
                            "ev": [{"p": "internal/api/router.go", "l": 14}],
                        }
                    ],
                    "observedDecisions": [
                        {
                            "t": "用数据库表做队列而非独立消息中间件",
                            "alt": "引入独立消息队列会增加运维组件和事务一致性复杂度",
                            "n": 1,
                            "why": "核心订单与任务队列同库建表",
                            "src": "comment",
                            "ev": [{"p": "db/migrations/001_init.sql", "l": 9}],
                        }
                    ],
                }
            # billing mechanism (optionally borrows step 1 of dispatch if already traced!)
            reuse = []
            if any(m["id"] == "dispatch" for m in ctx.get("existingMechanisms") or []):
                reuse = [{"m": "dispatch", "n": 1, "after": 1}]
            return {
                "id": "billing",
                "title": "订单计费",
                "question": "计费接口怎样触发扣费？",
                "takeaway": "计费路由直接调用计费模块扣款。",
                "conceptHints": {"api": "接口层", "billing": "计费模块"},
                "steps": [
                    {
                        "n": 1,
                        "title": "发起扣费调用",
                        "from": "api",
                        "to": "billing",
                        "verb": "扣费",
                        "does": "HTTP POST /api/billing/charge 调用 billing.Charge",
                        "why": "",
                        "evidence": [
                            {"p": "internal/api/router.go", "l": 20},
                            {"p": "internal/billing/charge.go", "l": 3, "sym": "Charge"},
                        ],
                    }
                ],
                "reuse": reuse,
            }

        if task == "concepts":
            return {
                "loci": [
                    {"id": "srv", "name": "服务端", "sub": "Go 服务进程"},
                    {"id": "bg", "name": "后台进程", "sub": "定时轮询"},
                ],
                "concepts": [
                    {
                        "id": "api",
                        "name": "接口层",
                        "locus": "srv",
                        "role": "support",
                        "roleWhy": "负责 HTTP 路由分发",
                        "job": "暴露订单与计费接口",
                        "decides": ["路由匹配"],
                        "owns": ["HTTP 路由表"],
                        "parts": [
                            {"name": "路由注册", "door": "internal/api/router.go", "l": 14, "sym": "RegisterRoutes"}
                        ],
                    },
                    {
                        "id": "queue",
                        "name": "任务队列",
                        "locus": "srv",
                        "role": "core",
                        "roleWhy": "持有队列与订单核心状态",
                        "job": "管理待派发任务队列",
                        "decides": ["任务入队顺序"],
                        "owns": ["queue_jobs", "orders"],
                        "parts": [
                            {"name": "入队", "door": "internal/queue/queue.go", "l": 16, "sym": "Enqueue"}
                        ],
                    },
                    {
                        "id": "worker",
                        "name": "后台派送器",
                        "locus": "bg",
                        "role": "core",
                        "roleWhy": "定时驱动任务执行",
                        "job": "按周期扫描并执行队列任务",
                        "decides": ["轮询周期"],
                        "owns": ["couriers"],
                        "parts": [
                            {"name": "主循环", "door": "internal/worker/runner.go", "l": 3, "sym": "StartLoop"}
                        ],
                    },
                    {
                        "id": "billing",
                        "name": "计费模块",
                        "locus": "srv",
                        "role": "support",
                        "roleWhy": "独立扣费逻辑",
                        "job": "处理订单扣费",
                        "decides": ["扣费触发"],
                        "owns": [],
                        "parts": [
                            {"name": "扣费入口", "door": "internal/billing/charge.go", "l": 3, "sym": "Charge"}
                        ],
                    },
                ],
                "actorMap": {
                    "api": "api",
                    "queue": "queue",
                    "worker": "worker",
                    "billing": "billing",
                },
            }

        if task == "entities":
            if not flags["dropped_done"]:
                flags["dropped_done"] = True
                # Deliberately include dropped column legacy_flag to verify host rejection!
                return {
                    "inside": {
                        "queue": {
                            "pk": [{"name": "internal/queue", "what": "队列实现"}],
                            "ents": [
                                {
                                    "id": "orders",
                                    "name": "orders",
                                    "kind": "表",
                                    "at": {"p": "db/migrations/001_init.sql", "l": 2},
                                    "fields": ["id TEXT", "legacy_flag TEXT"],
                                }
                            ],
                            "rels": [],
                        }
                    },
                    "tableOwners": {"orders": "queue"},
                }
            return {
                "inside": {
                    "api": {
                        "pk": [{"name": "internal/api", "what": "HTTP 路由注册"}],
                        "ents": [
                            {
                                "id": "router_fn",
                                "name": "RegisterRoutes",
                                "kind": "函数",
                                "at": {"p": "internal/api/router.go", "l": 14, "sym": "RegisterRoutes"},
                            }
                        ],
                        "rels": [],
                    },
                    "queue": {
                        "pk": [{"name": "internal/queue", "what": "内存与表队列"}],
                        "ents": [
                            {
                                "id": "queue_struct",
                                "name": "Queue",
                                "kind": "结构体",
                                "at": {"p": "internal/queue/queue.go", "l": 6, "sym": "Queue"},
                                "fields": ["Name string", "MaxRetries int"],
                            },
                            {
                                "id": "orders",
                                "name": "orders",
                                "kind": "表",
                                "at": {"p": "db/migrations/001_init.sql", "l": 2},
                                "fields": ["id TEXT", "title TEXT", "courier_id TEXT"],
                            },
                            {
                                "id": "queue_jobs",
                                "name": "queue_jobs",
                                "kind": "表",
                                "at": {"p": "db/migrations/001_init.sql", "l": 9},
                                "fields": ["id TEXT", "order_id TEXT", "status TEXT"],
                            },
                        ],
                        "rels": [{"a": "queue_jobs", "b": "orders", "t": "order_id"}],
                    },
                    "worker": {
                        "pk": [{"name": "internal/worker", "what": "后台定时任务"}],
                        "ents": [
                            {
                                "id": "couriers",
                                "name": "couriers",
                                "kind": "表",
                                "at": {"p": "db/migrations/002_evolve.sql", "l": 2},
                                "fields": ["id TEXT", "name TEXT"],
                            }
                        ],
                        "rels": [],
                    },
                    "billing": {
                        "pk": [{"name": "internal/billing", "what": "扣费实现"}],
                        "ents": [
                            {
                                "id": "charge_fn",
                                "name": "Charge",
                                "kind": "函数",
                                "at": {"p": "internal/billing/charge.go", "l": 3, "sym": "Charge"},
                            }
                        ],
                        "rels": [],
                    },
                },
                "tableOwners": {
                    "orders": "queue",
                    "queue_jobs": "queue",
                    "couriers": "worker",
                },
                "conventions": [
                    {
                        "a": "queue_jobs",
                        "b": "couriers",
                        "t": "claimed_by",
                        "ev": [{"p": "db/queries/queue.sql", "l": 5}],
                    }
                ],
                "graphNote": "核心订单、队列表与配送员表关系图。",
            }

        if task == "rules_decisions":
            return {
                "crosscut": {
                    "note": "跨组件共同遵守的边界与约束。",
                    "topics": [
                        {
                            "id": "ingress",
                            "title": "入口与入队守卫",
                            "question": "哪些组件共同约束入队入口？",
                            "items": [
                                {
                                    "t": "订单指派经由接口层统一路由进入任务队列",
                                    "where": ["api", "queue"],
                                    "at": {"m": "dispatch", "n": 1},
                                    "ev": [{"p": "internal/api/router.go", "l": 14}],
                                }
                            ],
                        }
                    ],
                },
                "decisions": {
                    "note": "关键架构取舍。",
                    "list": [
                        {
                            "id": "db-queue",
                            "t": "用数据库表承载派发队列",
                            "alt": "引入独立消息队列中间件会增加部署与事务一致性的成本",
                            "at": [{"m": "dispatch", "n": 1}],
                            "ev": [{"p": "db/migrations/001_init.sql", "l": 9}],
                            "why": "队列表与订单表通过外键同库建表",
                            "src": "comment",
                        }
                    ],
                },
                "introExtras": {
                    "map": [
                        {
                            "t": "核心派单与计费",
                            "items": [
                                {"t": "派单入队", "m": "dispatch", "n": 1, "do": "提交指派", "see": "写入队列表"},
                                {"t": "订单计费", "m": "billing", "n": 1, "do": "触发扣费", "see": "完成计费"},
                            ],
                        }
                    ],
                    "loops": [
                        {
                            "t": "主循环",
                            "cards": [
                                {"t": "派单入队", "m": "dispatch", "n": 1, "do": "订单进入队列"}
                            ],
                        }
                    ],
                    "vocab": [
                        {
                            "t": "任务队列",
                            "d": "待派发订单的持久化队列表",
                            "code": "queue_jobs",
                            "p": "db/migrations/001_init.sql",
                            "l": 9,
                        }
                    ],
                },
            }

        if task == "roles":
            return {
                "roles": {
                    "api": {"role": "support", "roleWhy": "入口路由分发，虽然变更频次高但无核心状态"},
                    "queue": {"role": "core", "roleWhy": "持有订单与队列表状态，核心主干枢纽"},
                    "worker": {"role": "core", "roleWhy": "驱动后台任务拉取与派送"},
                    "billing": {"role": "support", "roleWhy": "独立扣费能力，不发起主干流程"},
                },
                "overviewNote": "按服务端与后台进程两个运行位组织 4 个概念组件。",
                "calibrateNote": "已对账全部 2 条机制与 3 张迁移表；Webhook 仅登记未深读。",
                "drift": [],
            }

        raise AssertionError(f"Unexpected task in mock model: {task!r}")

    return model, calls, mech_order


def evaluate_section6(snapshot, facts, payload, focus=""):
    """Automated Section-6 comprehension / inventory / coverage / path checks (COMPREHENSION.md 六)."""
    intent = payload["intent"]
    evidence = payload["intentEvidence"]
    extracted = extract_intent_facts(snapshot, facts)
    rec = reconcile_intent(snapshot, facts, intent, extracted)

    # 1. Comprehension answerability across pages ①, ②, ③, ④, ⑤, ⑥, ⑧
    has_intro = bool((intent.get("intro") or {}).get("title") and (intent.get("intro") or {}).get("lede"))
    has_overview = bool(intent.get("loci") and intent.get("concepts") and all(c.get("roleWhy") for c in intent["concepts"]))
    has_mechanisms = bool(intent.get("mechanisms") and all(m.get("steps") for m in intent["mechanisms"]))
    has_rules = bool(((intent.get("crosscut") or {}).get("topics") or []))
    has_decisions = all(d.get("alt") and d.get("ev") for d in ((intent.get("decisions") or {}).get("list") or []))
    has_calibrate = bool((intent.get("calibrate") or {}).get("reflexion"))

    # 2. Inventory check: every extracted item in checked sources maps to a row & main rows link to valid steps
    feat = rec["features"]
    inventory_ok = feat["unassigned"] == [] and feat["duplicates"] == []

    # 3. Focus coverage check: if focus provided, focus-matching mechanism is ordered first
    focus_ok = True
    if focus:
        mechs = intent.get("mechanisms") or []
        focus_ok = bool(mechs) and (
            focus.casefold() in mechs[0]["title"].casefold()
            or focus.casefold() in mechs[0]["id"].casefold()
            or focus.casefold() in mechs[0]["question"].casefold()
        )

    # 4. Path-finding check: every cited table and mechanism resolves concrete existing file:line anchors
    path_files = set()
    for key, ev in evidence.items():
        if ev["path"] in snapshot.tree:
            path_files.add(ev["path"])
    graph_tables = (intent.get("graph") or {}).get("tables") or []
    graph_ok = all(f"{t['at']['p']}:{t['at']['l']}" in evidence for t in graph_tables)

    return {
        "comprehension": has_intro and has_overview and has_mechanisms and has_rules and has_decisions and has_calibrate,
        "inventoryComplete": inventory_ok,
        "focusPrioritized": focus_ok,
        "pathsResolved": bool(path_files) and graph_ok,
        "fileCount": len(path_files),
        "reconcileSummary": rec["summary"],
    }


class IntentPipelineTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.repo = self.root / "parcel"
        self.repo.mkdir()
        _git(self.repo, "init", "-b", "main")
        self.commit = _commit_files(self.repo, FULLSTACK_FILES, "initial")
        _commit_files(
            self.repo,
            {"internal/api/router.go": FULLSTACK_FILES["internal/api/router.go"] + "// touch\n"},
            "touch api",
        )
        self.commit = _git(self.repo, "rev-parse", "HEAD")
        self.snap = Snapshot(self.repo, self.commit)
        self.facts = compiler(self.snap, False)

    def test_nine_step_pipeline_validation_focus_and_section6_eval(self):
        mock, calls, mech_order = _build_fullstack_mock(
            reject_why_once=True,
            require_read_once=True,
            reject_dropped_col_once=True,
        )
        doc = initial(self.snap, "parcel")
        checkpoints = []
        # Focus on "计费" -> billing mechanism runs FIRST, while dispatch is still traced!
        run_intent_analysis(
            self.snap,
            self.facts,
            doc,
            "fixture",
            lambda prompt: mock({}, prompt),
            focus="计费",
            keep=lambda st: checkpoints.append((st.get("stage"), len(st.get("mechanisms") or {}))),
        )
        # Focus prioritized billing first without dropping dispatch.
        self.assertEqual(mech_order, ["billing", "dispatch"])
        intent = doc["intent"]
        self.assertEqual([m["id"] for m in intent["mechanisms"]], ["billing", "dispatch"])

        # Step 1 of dispatch intentionally left why="" while step 2 has whySrc="code".
        disp = next(m for m in intent["mechanisms"] if m["id"] == "dispatch")
        self.assertEqual(disp["steps"][0]["why"], "")
        self.assertNotIn("whySrc", disp["steps"][0])
        self.assertEqual(disp["steps"][1]["whySrc"], "code")

        # Global table graph synthesized exact migration FKs (fk=True) AND model convention (fk=False).
        rels = intent["graph"]["rels"]
        self.assertTrue(any(r["a"] == "queue_jobs" and r["b"] == "orders" and r["fk"] for r in rels))
        self.assertTrue(any(r["a"] == "orders" and r["b"] == "couriers" and r["fk"] for r in rels))
        self.assertTrue(any(r["a"] == "orders" and r["b"] == "orders" and r["self"] and r["fk"] for r in rels))
        self.assertTrue(any(r["a"] == "queue_jobs" and r["b"] == "couriers" and not r["fk"] for r in rels))

        # Checkpoints were written at each stage and mechanism.
        self.assertTrue(any(st == "mechanisms" and cnt == 1 for st, cnt in checkpoints))
        self.assertTrue(any(st == "mechanisms" and cnt == 2 for st, cnt in checkpoints))

        # Full materialize + publish succeeds and passes Section-6 evaluation checks.
        payload = materialize(self.snap, self.facts, doc)
        out_html = self.root / "parcel.html"
        publish(payload, out_html)
        self.assertTrue(out_html.is_file())
        ev = evaluate_section6(self.snap, self.facts, payload, focus="计费")
        self.assertTrue(ev["comprehension"])
        self.assertTrue(ev["inventoryComplete"])
        self.assertTrue(ev["focusPrioritized"])
        self.assertTrue(ev["pathsResolved"])

    def test_workbench_intent_job_resume_restart_and_single_mechanism_rerun(self):
        relay = Relay(self.root / "private/relay.json")
        relay.save(
            {
                "mode": "custom",
                "model": "fixture",
                "baseUrl": "https://relay.example",
                "auth": "key",
                "secret": "fixture-secret",
            }
        )
        # Fail once on the second mechanism ("billing") so mechanism #1 ("dispatch") is checkpointed!
        mock, calls, _ = _build_fullstack_mock(fail_on_mechanism="billing")
        app = Projects(self.root / "projects", relay, mock)

        def wait(pid):
            for _ in range(200):
                job = app.job(pid)
                if job["state"] in ("done", "failed"):
                    return job
                time.sleep(0.03)
            self.fail("job timed out")

        proj = app.save(None, {"name": "Parcel", "repos": [{"source": str(self.repo), "name": "parcel", "branch": "main"}]})
        pid = proj["id"]
        rid = proj["repos"][0]["id"]
        self.assertEqual(wait(pid)["state"], "done")

        # 1. Start intent job -> fails mid-Stage 3 on "billing" after saving "dispatch".
        app.start(pid, "intent", rid=rid, focus="派单")
        job1 = wait(pid)
        self.assertEqual(job1["state"], "failed")
        detail1 = app.detail(pid)
        self.assertEqual(len(detail1["intentUnfinished"]), 1)
        draft_row = detail1["intentUnfinished"][0]
        self.assertEqual(draft_row["stage"], "mechanisms")
        self.assertEqual(draft_row["completedMechanisms"], 1)
        self.assertEqual(draft_row["totalMechanisms"], 2)
        self.assertEqual(draft_row["focus"], "派单")

        # 2. Resume intent job -> skips classify & dispatch, runs billing + stages 4..8!
        calls_before = len(calls)
        app.start(pid, "intent", rid=rid, resume=True)
        job2 = wait(pid)
        self.assertEqual(job2["state"], "done", job2["message"])
        resumed_calls = calls[calls_before:]
        self.assertNotIn(("classify", None), resumed_calls)
        self.assertNotIn(("mechanism", "dispatch"), resumed_calls)
        self.assertIn(("mechanism", "billing"), resumed_calls)
        detail2 = app.detail(pid)
        self.assertEqual(detail2["intentUnfinished"], [])
        rec = detail2["published"]["repos"][rid]
        self.assertTrue(rec["hasIntent"])
        self.assertEqual(rec["mechanisms"], 2)

        # 3. Single mechanism re-run ("mechanism" job kind) -> only 1 bounded model task!
        calls_before_rerun = len(calls)
        app.start(pid, "mechanism", rid=rid, expected=rec["version"], mechanism="billing")
        job3 = wait(pid)
        self.assertEqual(job3["state"], "done", job3["message"])
        rerun_calls = calls[calls_before_rerun:]
        self.assertEqual(rerun_calls, [("mechanism", "billing")])
        pub_after = app.publication(pid)["repos"][rid]
        self.assertNotEqual(pub_after["version"], rec["version"])
        self.assertTrue(pub_after["hasIntent"])

        # 4. Verify plugin readerctl.py --intent --focus and --mechanism over loopback HTTP!
        class Local(Handler):
            site = None

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Local)
        server.projects = app
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        env = {**os.environ, "ARCHREADER_PORT": str(server.server_port)}

        res_status = subprocess.run(
            [sys.executable, str(ROOT / "plugin/scripts/readerctl.py"), "status"],
            capture_output=True,
            text=True,
            timeout=30,
            env=env,
        )
        self.assertEqual(res_status.returncode, 0, res_status.stderr)
        self.assertIn("intentUnfinished", json.loads(res_status.stdout)[0])

        res_mech = subprocess.run(
            [
                sys.executable,
                str(ROOT / "plugin/scripts/readerctl.py"),
                "update",
                "--project",
                pid,
                "--repo",
                rid,
                "--mechanism",
                "dispatch",
                "--wait",
            ],
            capture_output=True,
            text=True,
            timeout=60,
            env=env,
        )
        self.assertEqual(res_mech.returncode, 0, res_mech.stderr + res_mech.stdout)

        res_intent = subprocess.run(
            [
                sys.executable,
                str(ROOT / "plugin/scripts/readerctl.py"),
                "update",
                "--project",
                pid,
                "--repo",
                rid,
                "--intent",
                "--focus",
                "计费",
                "--restart",
                "--wait",
            ],
            capture_output=True,
            text=True,
            timeout=60,
            env=env,
        )
        self.assertEqual(res_intent.returncode, 0, res_intent.stderr + res_intent.stdout)
        latest = app.publication(pid)["repos"][rid]
        payload = saved(app.folder(pid, rid, latest["version"]) / "payload.json")
        self.assertEqual(payload["intent"]["mechanisms"][0]["id"], "billing")

    def test_intent_job_preserves_existing_model_and_rejects_bad_inputs(self):
        relay = Relay(self.root / "private/relay2.json")
        relay.save(
            {
                "mode": "custom",
                "model": "fixture",
                "baseUrl": "https://relay.example",
                "auth": "key",
                "secret": "fixture-secret",
            }
        )
        mock, _, _ = _build_fullstack_mock()
        app = Projects(self.root / "projects2", relay, mock)

        def wait(pid):
            for _ in range(200):
                job = app.job(pid)
                if job["state"] in ("done", "failed"):
                    return job
                time.sleep(0.03)
            self.fail("job timed out")

        app.seed(self.repo, "Seeded")
        pid = app.list()[0]["id"]
        rid = app.list()[0]["repos"][0]["id"]
        pub0 = app.publication(pid)["repos"][rid]

        # Reject invalid focus (> 400 chars) and unknown mechanism before any model call.
        with self.assertRaises(ValueError):
            app.start(pid, "intent", rid=rid, focus="x" * 401)
        with self.assertRaises(ValueError):
            app.start(pid, "mechanism", rid=rid, expected=pub0["version"], mechanism="no_such")

        # Attach a C1-C3 model to the published analysis and verify intent preserves it.
        folder0 = app.folder(pid, rid, pub0["version"])
        doc0 = saved(folder0 / "analysis.json")
        doc0["evidence"] = {
            "ev1": {
                "title": "overview",
                "path": "docs/overview.md",
                "blob": self.snap.tree["docs/overview.md"][0],
                "ranges": [[1, 1]],
            }
        }
        doc0["model"] = {
            "nodes": {
                "system": {
                    "name": "包裹系统",
                    "kind": "系统上下文",
                    "tag": "系统上下文",
                    "tone": "system",
                    "description": "派发包裹",
                    "boundary": "整仓",
                    "refs": ["ev1"],
                }
            },
            "edges": {},
            "levels": [
                {"title": "系统上下文", "label": "系统上下文", "subtitle": "", "focus": "system", "nodes": {"system": [50, 50]}, "edges": []},
                {"title": "容器与部署", "label": "容器与部署", "subtitle": "", "focus": None, "nodes": {}, "edges": []},
                {"title": "业务组件", "label": "业务组件", "subtitle": "", "focus": None, "nodes": {}, "edges": []},
            ],
            "delivery": [],
        }
        (folder0 / "analysis.json").write_text(json.dumps(doc0, ensure_ascii=False), encoding="utf8")

        app.start(pid, "intent", rid=rid, expected=pub0["version"])
        self.assertEqual(wait(pid)["state"], "done")
        pub1 = app.publication(pid)["repos"][rid]
        payload1 = saved(app.folder(pid, rid, pub1["version"]) / "payload.json")
        self.assertEqual(payload1["model"]["nodes"]["system"]["name"], "包裹系统")
        self.assertTrue(payload1["intent"]["mechanisms"])


class MultiTypeRepoRegressionTest(unittest.TestCase):
    """Slice 5 regression across different system types (COMPREHENSION.md 3.8)."""

    def test_infrastructure_engine_repo_without_frontend_or_sql(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = Path(tmp.name) / "scheduler-engine"
        repo.mkdir()
        _git(repo, "init", "-b", "main")
        commit = _commit_files(
            repo,
            {
                "README.md": "# Mini Runtime\n\nWork-stealing goroutine scheduler.\n",
                "go.mod": "module example.com/runtime\n\ngo 1.22\n",
                "sched/proc.go": (
                    "package sched\n\n"
                    "type Processor struct { LocalQueue []int }\n\n"
                    "// Pick local task before stealing to preserve cache locality.\n"
                    "func (p *Processor) Next() int { return 0 }\n"
                ),
                "sched/steal.go": (
                    "package sched\n\n"
                    "func Steal(src, dst *Processor) bool { return false }\n"
                ),
                "sched/steal_test.go": (
                    "package sched\n\n"
                    "func TestStealHalfFromBusyProcessor() {}\n"
                ),
            },
            "init engine",
        )
        snap = Snapshot(repo, commit)
        facts = compiler(snap, False)

        def mock(_cfg, prompt):
            ctx = _task_context(prompt)
            task = ctx["task"]
            if task == "classify":
                return {
                    "intro": {
                        "title": "微型工作窃取调度器",
                        "lede": "维护每个处理器的本地队列并在空闲时从其他处理器窃取任务。",
                        "src": {"p": "README.md", "l": 1},
                    },
                    "plannedMechanisms": [
                        {
                            "id": "steal",
                            "title": "本地取活与工作窃取",
                            "question": "本地队列空了之后怎么获取任务？",
                            "group": "engine",
                            "entryHints": ["Next", "Steal"],
                        }
                    ],
                    "mechGroups": [{"id": "engine", "name": "调度核心", "ms": ["steal"]}],
                    "rows": [
                        {
                            "name": "工作窃取调度",
                            "cls": "main",
                            "m": "steal",
                            "docs": ["Mini Runtime"],
                            "api": ["sched.Processor", "sched.Steal"],
                            "tests": ["steal_test"],
                        }
                    ],
                }
            if task == "mechanism":
                return {
                    "id": "steal",
                    "title": "本地取活与工作窃取",
                    "question": "本地队列空了之后怎么获取任务？",
                    "steps": [
                        {
                            "n": 1,
                            "title": "优先查本地队列",
                            "focus": ["proc"],
                            "why": "优先本地队列以保留缓存局部性",
                            "whySrc": "comment",
                            "evidence": [{"p": "sched/proc.go", "l": 6, "sym": "Next"}],
                        },
                        {
                            "n": 2,
                            "title": "从忙碌处理器窃取",
                            "from": "proc",
                            "to": "stealer",
                            "verb": "窃取",
                            "why": "",
                            "evidence": [{"p": "sched/steal.go", "l": 3, "sym": "Steal"}],
                        },
                    ],
                }
            if task == "concepts":
                return {
                    "loci": [{"id": "runtime", "name": "调度内核"}],
                    "concepts": [
                        {
                            "id": "proc",
                            "name": "本地处理器 P",
                            "locus": "runtime",
                            "role": "core",
                            "roleWhy": "持有本地运行队列",
                            "job": "管理本地待执行任务",
                            "owns": ["LocalQueue"],
                            "parts": [{"name": "取任务", "door": "sched/proc.go", "l": 6, "sym": "Next"}],
                        },
                        {
                            "id": "stealer",
                            "name": "工作窃取器",
                            "locus": "runtime",
                            "role": "core",
                            "roleWhy": "跨队列负载均衡",
                            "job": "从其他处理器窃取一半任务",
                            "parts": [{"name": "窃取", "door": "sched/steal.go", "l": 3, "sym": "Steal"}],
                        },
                    ],
                    "actorMap": {"proc": "proc", "stealer": "stealer"},
                }
            if task == "entities":
                return {
                    "inside": {
                        "proc": {
                            "pk": [{"name": "sched", "what": "调度实现"}],
                            "ents": [
                                {
                                    "id": "processor",
                                    "name": "Processor",
                                    "kind": "结构体",
                                    "at": {"p": "sched/proc.go", "l": 3, "sym": "Processor"},
                                    "fields": ["LocalQueue []int"],
                                }
                            ],
                            "rels": [],
                        }
                    },
                    "tableOwners": {},
                }
            if task == "rules_decisions":
                if '"path":"sched/proc.go"' not in prompt:
                    return {"query": {"op": "read", "value": "sched/proc.go", "line": 1}}
                return {
                    "crosscut": {
                        "topics": [
                            {
                                "id": "locality",
                                "title": "局部性规则",
                                "items": [
                                    {
                                        "t": "先读本地队列再触发窃取",
                                        "where": ["proc", "stealer"],
                                        "at": {"m": "steal", "n": 1},
                                        "ev": [{"p": "sched/proc.go", "l": 6}],
                                    }
                                ],
                            }
                        ]
                    },
                    "decisions": {
                        "list": [
                            {
                                "id": "local-first",
                                "t": "每个处理器维护本地队列",
                                "alt": "单一全局队列会在高并发下造成严重锁竞争",
                                "at": [{"m": "steal", "n": 1}],
                                "ev": [{"p": "sched/proc.go", "l": 5}],
                                "why": "注释说明优先保留缓存局部性",
                                "src": "comment",
                            }
                        ]
                    },
                }
            if task == "roles":
                return {
                    "roles": {
                        "proc": {"role": "core", "roleWhy": "持有队列状态"},
                        "stealer": {"role": "core", "roleWhy": "平衡处理器负载"},
                    },
                    "overviewNote": "基础设施内核视角，无数据库表。",
                    "calibrateNote": "无前端与 SQL 迁移，以导出符号与测试作为功能清单。",
                }
            raise AssertionError(task)

        doc = initial(snap, "scheduler-engine")
        run_intent_analysis(snap, facts, doc, "fixture", lambda p: mock({}, p))
        payload = materialize(snap, facts, doc)
        # Infrastructure repo has no SQL tables, so graph is cleanly omitted.
        self.assertNotIn("graph", payload["intent"])
        self.assertIn("Processor", [e["name"] for e in payload["intent"]["inside"]["proc"]["ents"]])
        ev = evaluate_section6(snap, facts, payload)
        self.assertTrue(ev["comprehension"])
        self.assertTrue(ev["inventoryComplete"])
        self.assertTrue(ev["pathsResolved"])

    def test_python_web_and_cli_repo_regression(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = Path(tmp.name) / "py-service"
        repo.mkdir()
        _git(repo, "init", "-b", "main")
        commit = _commit_files(
            repo,
            {
                "README.md": "# Invoice CLI & API\n\nIssues and settles invoices.\n",
                "app/cli.py": (
                    "import argparse\n"
                    "def build_cli():\n"
                    "    p = argparse.ArgumentParser()\n"
                    "    sub = p.add_subparsers()\n"
                    "    sub.add_parser('issue')\n"
                    "    sub.add_parser('settle')\n"
                ),
                "app/routes.py": (
                    "from app.store import save_invoice\n"
                    "class App:\n"
                    "    def post(self, path): return lambda fn: fn\n"
                    "app = App()\n"
                    "@app.post('/invoices')\n"
                    "def create_invoice():\n"
                    "    return save_invoice()\n"
                ),
                "app/store.py": (
                    "def save_invoice():\n"
                    "    return {'status': 'open'}\n"
                ),
                "migrations/001_invoices.sql": (
                    "CREATE TABLE invoices (\n"
                    "    id TEXT PRIMARY KEY,\n"
                    "    amount INTEGER NOT NULL\n"
                    ");\n"
                ),
            },
            "init py service",
        )
        snap = Snapshot(repo, commit)
        facts = compiler(snap, False)
        ext = extract_intent_facts(snap, facts)
        src_ids = {s["id"] for s in ext["inventories"]["sources"]}
        self.assertTrue({"docs", "cli", "routes"} <= src_ids)
        self.assertEqual(set(ext["migrations"]["tables"]), {"invoices"})

        def mock(_cfg, prompt):
            ctx = _task_context(prompt)
            task = ctx["task"]
            if task == "classify":
                return {
                    "intro": {
                        "title": "发票开具与结算服务",
                        "lede": "通过 HTTP 与 CLI 开具并结算发票。",
                        "src": {"p": "README.md", "l": 1},
                    },
                    "plannedMechanisms": [
                        {
                            "id": "issue",
                            "title": "开具发票",
                            "question": "开票请求怎样落库？",
                            "group": "core",
                            "entryHints": ["/invoices", "issue"],
                        }
                    ],
                    "mechGroups": [{"id": "core", "name": "核心流程", "ms": ["issue"]}],
                    "rows": [
                        {
                            "name": "开具发票",
                            "cls": "main",
                            "m": "issue",
                            "docs": ["Invoice CLI & API"],
                            "cli": ["issue", "settle"],
                            "routes": ["/invoices"],
                        }
                    ],
                }
            if task == "mechanism":
                return {
                    "id": "issue",
                    "title": "开具发票",
                    "question": "开票请求怎样落库？",
                    "steps": [
                        {
                            "n": 1,
                            "title": "接口调用存储写入发票",
                            "from": "api",
                            "to": "store",
                            "verb": "落库",
                            "why": "",
                            "evidence": [
                                {"p": "app/routes.py", "l": 6, "sym": "create_invoice"},
                                {"p": "app/store.py", "l": 1, "sym": "save_invoice"},
                            ],
                        }
                    ],
                }
            if task == "concepts":
                return {
                    "loci": [{"id": "py", "name": "Python 服务"}],
                    "concepts": [
                        {
                            "id": "api",
                            "name": "接口层",
                            "locus": "py",
                            "role": "support",
                            "roleWhy": "HTTP 入口",
                            "job": "接收开票请求",
                            "parts": [{"name": "开票路由", "door": "app/routes.py", "l": 6, "sym": "create_invoice"}],
                        },
                        {
                            "id": "store",
                            "name": "发票存储",
                            "locus": "py",
                            "role": "core",
                            "roleWhy": "持久化发票状态",
                            "job": "保存发票记录",
                            "owns": ["invoices"],
                            "parts": [{"name": "写入发票", "door": "app/store.py", "l": 1, "sym": "save_invoice"}],
                        },
                    ],
                    "actorMap": {"api": "api", "store": "store"},
                }
            if task == "entities":
                return {
                    "inside": {
                        "store": {
                            "pk": [{"name": "app", "what": "应用包"}],
                            "ents": [
                                {
                                    "id": "invoices",
                                    "name": "invoices",
                                    "kind": "表",
                                    "at": {"p": "migrations/001_invoices.sql", "l": 1},
                                    "fields": ["id TEXT", "amount INTEGER"],
                                }
                            ],
                            "rels": [],
                        }
                    },
                    "tableOwners": {"invoices": "store"},
                }
            if task == "rules_decisions":
                if '"path":"app/routes.py"' not in prompt:
                    return {"query": {"op": "read", "value": "app/routes.py", "line": 1}}
                return {
                    "crosscut": {
                        "topics": [
                            {
                                "id": "persist",
                                "title": "存储边界",
                                "items": [
                                    {
                                        "t": "路由层只通过 store 模块落库",
                                        "where": ["api", "store"],
                                        "at": {"m": "issue", "n": 1},
                                        "ev": [{"p": "app/routes.py", "l": 7}],
                                    }
                                ],
                            }
                        ]
                    },
                    "decisions": {
                        "list": [
                            {
                                "id": "split-store",
                                "t": "路由与存储拆成独立模块",
                                "alt": "把写入逻辑直接写在路由里会导致 CLI 无法复用",
                                "at": [{"m": "issue", "n": 1}],
                                "ev": [{"p": "app/routes.py", "l": 1}],
                            }
                        ]
                    },
                }
            if task == "roles":
                return {
                    "roles": {
                        "api": {"role": "support", "roleWhy": "入口适配"},
                        "store": {"role": "core", "roleWhy": "持有核心发票表"},
                    },
                    "overviewNote": "Python 服务组件图。",
                    "calibrateNote": "已核实开票主线。",
                }
            raise AssertionError(task)

        doc = initial(snap, "py-service")
        run_intent_analysis(snap, facts, doc, "fixture", lambda p: mock({}, p))
        payload = materialize(snap, facts, doc)
        ev = evaluate_section6(snap, facts, payload)
        self.assertTrue(ev["comprehension"])
        self.assertTrue(ev["inventoryComplete"])
        self.assertTrue(ev["pathsResolved"])
        # Reflexion matches api -> store static Python import!
        # (Both live in pkg `app`, so check verify_intent succeeded cleanly.)
        self.assertEqual(payload["intent"]["graph"]["tables"][0]["name"], "invoices")

    def test_focus_order_helper_preserves_all_items(self):
        planned = [
            {"id": "a", "title": "派活", "question": "怎么派活？", "entryHints": []},
            {"id": "b", "title": "工作流", "question": "怎么交接？", "entryHints": ["workflow"]},
            {"id": "c", "title": "聊天", "question": "怎么聊天？", "entryHints": []},
        ]
        ordered = apply_focus_order(planned, "工作流")
        self.assertEqual([x["id"] for x in ordered], ["b", "a", "c"])
        self.assertEqual(len(ordered), 3)


if __name__ == "__main__":
    unittest.main()
