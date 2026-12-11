"""Tests for Slice 3 deterministic extractors: Go index, inventories, migrations, hotspots and reconciliation."""

import subprocess
import tempfile
import unittest
from pathlib import Path

from archreader.index import compiler
from archreader.intent import verify_intent
from archreader.intent_facts import (
    extract_extra_symbols,
    extract_intent_facts,
    extract_inventories,
    git_hotspots,
    replay_migrations,
)
from archreader.intent_reconcile import reconcile_intent
from archreader.object_refs import compile_objects
from archreader.store import Snapshot


def _git(repo, *args):
    return subprocess.run(
        [
            "git",
            "-C",
            str(repo),
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@localhost",
            "-c",
            "commit.gpgsign=false",
            *args,
        ],
        capture_output=True,
        check=True,
        text=True,
    ).stdout.strip()


def _commit_files(repo, files, message="commit"):
    for rel, content in files.items():
        path = repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", message)
    return _git(repo, "rev-parse", "HEAD")


FULLSTACK_FILES = {
    "go.mod": "module example.com/parcel\n\ngo 1.22\n",
    "docs/overview.md": "# Parcel Dispatch\n\nRoutes parcels to local couriers.\n",
    "docs/webhooks.md": "---\ntitle: Webhooks\n---\nReceive external events.\n",
    "web/nav.ts": (
        "export const NAV = [\n"
        "  { id: 'orders', label: 'Orders', path: '/orders' },\n"
        "  { id: 'couriers', label: 'Couriers', path: '/couriers' },\n"
        "];\n"
    ),
    "web/pages/OrdersPage.tsx": "export function OrdersPage() { return null; }\n",
    "web/pages/CouriersPage.tsx": "export function CouriersPage() { return null; }\n",
    "cmd/parcel/main.go": (
        "package main\n\n"
        'import (\n'
        '\t"example.com/parcel/internal/api"\n'
        '\t"example.com/parcel/internal/queue"\n'
        ')\n\n'
        "type Command struct{ Use string }\n\n"
        "func buildCommands() []Command {\n"
        '\t// cobra.Command style registrations\n'
        '\t_ = "cobra.Command"\n'
        '\treturn []Command{{Use: "serve"}, {Use: "dispatch"}}\n'
        "}\n\n"
        "func main() {\n"
        "\tq := queue.NewQueue()\n"
        "\tapi.RegisterRoutes(q)\n"
        "}\n"
    ),
    "internal/api/router.go": (
        "package api\n\n"
        'import (\n'
        '\tqpkg "example.com/parcel/internal/queue"\n'
        '\t"example.com/parcel/internal/billing"\n'
        ')\n\n'
        "type Router interface {\n"
        "\tRoute(pattern string, fn func(r Router))\n"
        "\tPost(pattern string, fn any)\n"
        "\tGet(pattern string, fn any)\n"
        "}\n\n"
        "func RegisterRoutes(q *qpkg.Queue) {\n"
        "\tvar r Router\n"
        '\tr.Route("/api/orders", func(r Router) {\n'
        '\t\tr.Post("/assign", func() { q.Enqueue("o1") })\n'
        '\t\tr.Get("/{id}", getOrder)\n'
        "\t})\n"
        '\tr.Post("/api/billing/charge", billing.Charge)\n'
        "}\n\n"
        "func getOrder() {}\n"
    ),
    "internal/queue/queue.go": (
        "package queue\n\n"
        "/*\n"
        "func FakeCommentedFunc() {}\n"
        "*/\n"
        "type Queue struct {\n"
        "\tName string\n"
        "\tMaxRetries int\n"
        "}\n\n"
        "func NewQueue() *Queue {\n"
        '\t_ = "type FakeInString struct{}"\n'
        "\treturn &Queue{Name: \"main\"}\n"
        "}\n\n"
        "func (q *Queue) Enqueue(orderID string) string {\n"
        "\treturn orderID\n"
        "}\n"
    ),
    "internal/queue/queue_test.go": (
        "package queue\n\n"
        "func TestEnqueueAssignsOrder() {}\n"
    ),
    "internal/billing/charge.go": (
        "package billing\n\n"
        "func Charge() {}\n"
    ),
    "internal/worker/runner.go": (
        "package worker\n\n"
        "func StartLoop() {\n"
        "\ttime.NewTicker(15)\n"
        "}\n"
    ),
    "db/migrations/001_init.sql": (
        "-- Core order and courier tables\n"
        "CREATE TABLE orders (\n"
        "    id TEXT PRIMARY KEY,\n"
        "    title TEXT NOT NULL,\n"
        "    legacy_flag TEXT,\n"
        "    parent_id TEXT REFERENCES orders(id)\n"
        ");\n\n"
        "CREATE TABLE queue_jobs (\n"
        "    id TEXT PRIMARY KEY,\n"
        "    order_id TEXT NOT NULL REFERENCES orders(id),\n"
        "    status TEXT NOT NULL\n"
        ");\n"
    ),
    "db/migrations/002_evolve.sql": (
        "-- Drop deprecated flag and add courier assignment\n"
        "CREATE TABLE couriers (\n"
        "    id TEXT PRIMARY KEY,\n"
        "    name TEXT NOT NULL\n"
        ");\n\n"
        "ALTER TABLE orders\n"
        "    DROP COLUMN legacy_flag,\n"
        "    ADD COLUMN courier_id TEXT;\n\n"
        "ALTER TABLE orders\n"
        "    ADD CONSTRAINT orders_courier_fk FOREIGN KEY (courier_id) REFERENCES couriers(id);\n"
    ),
    "db/migrations/002_evolve.down.sql": (
        "DROP TABLE couriers;\n"
    ),
    "db/queries/queue.sql": (
        "-- name: EnqueueOrder :one\n"
        "INSERT INTO queue_jobs (id, order_id, status) VALUES ($1, $2, 'queued');\n\n"
        "-- name: ClaimJob :one\n"
        "UPDATE queue_jobs SET status = 'running' WHERE id = $1;\n\n"
        "-- name: CreateOrder :one\n"
        "INSERT INTO orders (id, title) VALUES ($1, $2);\n"
    ),
}


class GoIndexAndFactsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name) / "parcel"
        self.repo.mkdir()
        _git(self.repo, "init", "-b", "main")
        self.commit1 = _commit_files(self.repo, FULLSTACK_FILES, "initial")
        # Add two more commits so git_hotspots sees history & co-change coupling.
        _commit_files(
            self.repo,
            {
                "internal/api/router.go": FULLSTACK_FILES["internal/api/router.go"]
                + "// route update 1\n",
                "internal/queue/queue.go": FULLSTACK_FILES["internal/queue/queue.go"]
                + "// queue update 1\n",
            },
            "update api and queue 1",
        )
        self.commit = _commit_files(
            self.repo,
            {
                "internal/api/router.go": FULLSTACK_FILES["internal/api/router.go"]
                + "// route update 2\n",
                "internal/queue/queue.go": FULLSTACK_FILES["internal/queue/queue.go"]
                + "// queue update 2\n",
            },
            "update api and queue 2",
        )
        self.snap = Snapshot(self.repo, self.commit)
        self.facts = compiler(self.snap, False)

    def test_go_index_extracts_imports_symbols_and_object_refs(self):
        self.assertEqual(self.facts["goIndexed"], 6)
        self.assertEqual(self.facts["sourceOnly"], 1)  # db/queries/queue.sql
        by_path = {row[0]: row for row in self.facts["files"]}
        # _test.go stays indexed for compatibility, while prod imports target only non-test files.
        self.assertIn("internal/queue/queue_test.go", by_path)
        for fid, _, _, target_fids in self.facts["statements"]:
            target_paths = [self.facts["files"][i][0] for i in target_fids]
            self.assertFalse(any(p.endswith("_test.go") for p in target_paths))
        queue_syms = [s[0] for s in by_path["internal/queue/queue.go"][3]]
        self.assertEqual(queue_syms, ["Queue", "NewQueue", "Queue.Enqueue"])
        # Comments and string literals must not produce fake symbols.
        self.assertNotIn("FakeCommentedFunc", queue_syms)
        self.assertNotIn("FakeInString", queue_syms)

        # Static import graph connects cmd/parcel -> internal/api & internal/queue, and api -> queue & billing.
        edges = {(a, b) for a, b, _ in self.facts["imports"]}
        self.assertIn(("cmd/parcel", "internal/api"), edges)
        self.assertIn(("cmd/parcel", "internal/queue"), edges)
        self.assertIn(("internal/api", "internal/queue"), edges)
        self.assertIn(("internal/api", "internal/billing"), edges)

        # Object index extracts struct fields and cross-package symbol refs.
        obj = compile_objects(self.snap, self.facts)
        fids = {row[0]: i for i, row in enumerate(self.facts["files"])}
        q_fid = fids["internal/queue/queue.go"]
        api_fid = fids["internal/api/router.go"]
        self.assertIn("Queue", obj["fields"][q_fid])
        self.assertTrue(
            any("MaxRetries" in f for f in obj["fields"][q_fid]["Queue"])
        )
        api_targets = {(row[1], row[2]) for row in obj["refs"][api_fid]}
        self.assertIn((q_fid, "Queue"), api_targets)
        self.assertIn((fids["internal/billing/charge.go"], "Charge"), api_targets)

    def test_inventories_extract_all_six_sources_plus_background(self):
        inv = extract_inventories(self.snap, self.facts)
        by_id = {s["id"]: s for s in inv["sources"]}
        self.assertEqual(
            set(by_id), {"docs", "nav", "pages", "cli", "routes", "sql", "background"}
        )
        self.assertEqual(by_id["docs"]["total"], 2)
        self.assertEqual([i["name"] for i in by_id["nav"]["items"]], ["Orders", "Couriers"])
        self.assertEqual(by_id["pages"]["total"], 2)
        self.assertEqual({i["name"] for i in by_id["cli"]["items"]}, {"serve", "dispatch"})
        # Nested Go r.Route("/api/orders", ...) composes full patterns and groups routes.
        route_patterns = {r["pattern"] for r in inv["raw"]["routes"]["items"]}
        self.assertIn("/api/orders/assign", route_patterns)
        self.assertIn("/api/orders/{id}", route_patterns)
        self.assertIn("/api/billing/charge", route_patterns)
        # SQL writes identify central table (queue_jobs) and exact query names.
        self.assertEqual(inv["raw"]["sql"]["centralTable"], "queue_jobs")
        self.assertEqual(
            {w["query"] for w in by_id["sql"]["items"]},
            {"EnqueueOrder", "ClaimJob", "CreateOrder"},
        )
        self.assertEqual(by_id["background"]["total"], 1)
        # Test scenario files are still captured from snapshot.tree even though excluded from prod index.
        self.assertEqual(len(inv["raw"]["tests"]["items"]), 1)
        self.assertEqual(
            inv["raw"]["tests"]["items"][0]["cases"][0]["name"],
            "TestEnqueueAssignsOrder",
        )

    def test_migration_replay_tracks_add_drop_fk_and_ignores_down(self):
        mig = replay_migrations(self.snap)
        self.assertEqual(
            mig["files"],
            ["db/migrations/001_init.sql", "db/migrations/002_evolve.sql"],
        )
        self.assertEqual(set(mig["tables"]), {"orders", "queue_jobs", "couriers"})
        order_cols = [c["name"] for c in mig["tables"]["orders"]["columns"]]
        self.assertIn("courier_id", order_cols)
        self.assertNotIn("legacy_flag", order_cols)
        self.assertEqual(
            [d["name"] for d in mig["tables"]["orders"]["droppedColumns"]],
            ["legacy_flag"],
        )
        fk_triples = {(fk["a"], fk["b"], fk["t"], fk["self"]) for fk in mig["foreignKeys"]}
        self.assertEqual(
            fk_triples,
            {
                ("orders", "orders", "parent_id", True),
                ("queue_jobs", "orders", "order_id", False),
                ("orders", "couriers", "courier_id", False),
            },
        )
        self.assertEqual(mig["stats"]["totalForeignKeys"], 3)
        self.assertEqual(mig["stats"]["selfForeignKeys"], 1)

    def test_git_hotspots_and_shallow_degradation(self):
        hs = git_hotspots(self.snap, self.facts)
        self.assertTrue(hs["available"])
        self.assertEqual(hs["commits"], 3)
        self.assertEqual(hs["files"]["internal/api/router.go"]["commits"], 3)
        self.assertTrue(
            any(
                {c["a"], c["b"]} == {"internal/api", "internal/queue"}
                and c["commits"] == 3
                for c in hs["couplings"]
            )
        )
        # Single-commit snapshot silently degrades.
        single_snap = Snapshot(self.repo, self.commit1)
        single_hs = git_hotspots(single_snap)
        self.assertFalse(single_hs["available"])
        self.assertEqual(single_hs["commits"], 0)

    def test_reconcile_detects_reflexion_schema_unassigned_and_symbol_issues(self):
        extracted = extract_intent_facts(self.snap, self.facts)
        intent = {
            "schema": 1,
            "canvas": {"w": 900, "h": 500},
            "loci": [{"id": "srv", "name": "服务端", "x": 20, "y": 20, "w": 860, "h": 460}],
            "concepts": [
                {
                    "id": "api",
                    "name": "接口层",
                    "role": "support",
                    "roleWhy": "入口路由",
                    "locus": "srv",
                    "job": "接请求",
                    "box": {"x": 40, "y": 60, "w": 180, "h": 90},
                    "parts": [{"name": "路由", "door": "internal/api/router.go", "l": 14, "sym": "RegisterRoutes"}],
                },
                {
                    "id": "queue",
                    "name": "任务队列",
                    "role": "core",
                    "roleWhy": "队列状态",
                    "locus": "srv",
                    "job": "入队与领取",
                    "box": {"x": 300, "y": 60, "w": 180, "h": 90},
                    "parts": [{"name": "入队", "door": "internal/queue/queue.go", "l": 16, "sym": "Enqueue"}],
                },
                {
                    "id": "worker",
                    "name": "派送器",
                    "role": "core",
                    "roleWhy": "后台拉取",
                    "locus": "srv",
                    "job": "轮询任务",
                    "box": {"x": 560, "y": 60, "w": 180, "h": 90},
                    "parts": [{"name": "循环", "door": "internal/worker/runner.go", "l": 3, "sym": "WrongSymbolName"}],
                },
                {
                    "id": "billing",
                    "name": "计费",
                    "role": "support",
                    "roleWhy": "收款",
                    "locus": "srv",
                    "job": "扣款",
                    "box": {"x": 300, "y": 220, "w": 180, "h": 90},
                    "parts": [{"name": "扣费", "door": "internal/billing/charge.go", "l": 3, "sym": "Charge"}],
                },
            ],
            "mechanisms": [
                {
                    "id": "dispatch",
                    "title": "派单",
                    "question": "订单怎么进队列？",
                    "steps": [
                        {
                            "n": 1,
                            "title": "写入队列",
                            "from": "api",
                            "to": "queue",
                            "verb": "入队",
                            "why": "",
                            "evidence": [{"p": "internal/api/router.go", "l": 17, "sym": "Enqueue"}],
                        },
                        {
                            "n": 2,
                            "title": "后台拉取",
                            "from": "queue",
                            "to": "worker",
                            "verb": "唤醒",
                            "why": "轮询队列",
                            "whySrc": "code",
                            "evidence": [{"p": "internal/worker/runner.go", "l": 4}],
                        },
                    ],
                }
            ],
            "mechGroups": [{"id": "core", "name": "主干", "ms": ["dispatch"]}],
            "features": {
                "classes": [
                    {"id": "main", "name": "主线", "rule": "主干"},
                    {"id": "support", "name": "支撑", "rule": "支撑"},
                ],
                "sources": [
                    {"id": "docs", "name": "文档目录", "count": "2 页", "file": "docs/"}
                ],
                "rows": [
                    # Deliberately omit Webhooks doc to trigger unassigned check.
                    {"name": "派单", "cls": "main", "m": "dispatch", "n": 1, "docs": ["Parcel Dispatch"]},
                ],
            },
            "inside": {
                "queue": {
                    "pk": [{"name": "internal/queue", "what": "队列包"}],
                    "ents": [
                        {
                            "id": "orders",
                            "name": "orders",
                            "kind": "表",
                            "at": {"p": "db/migrations/001_init.sql", "l": 2},
                            # Deliberately mention dropped column legacy_flag.
                            "fields": ["id TEXT", "legacy_flag TEXT"],
                        },
                        {
                            "id": "queue_jobs",
                            "name": "queue_jobs",
                            "kind": "表",
                            "at": {"p": "db/migrations/001_init.sql", "l": 9},
                        },
                    ],
                    "rels": [],
                }
            },
            "graph": {
                "tables": [
                    {"name": "orders", "owner": "queue", "at": {"p": "db/migrations/001_init.sql", "l": 2}},
                    {"name": "queue_jobs", "owner": "queue", "at": {"p": "db/migrations/001_init.sql", "l": 9}},
                ],
                "rels": [
                    # Deliberately mark a real migration FK as fk=False (convention).
                    {
                        "a": "queue_jobs",
                        "b": "orders",
                        "t": "order_id",
                        "fk": False,
                        "ev": [{"p": "db/migrations/001_init.sql", "l": 11}],
                    }
                ],
            },
        }

        report = reconcile_intent(self.snap, self.facts, intent, extracted)
        s = report["summary"]
        # api -> queue is consistent; queue -> worker has no static import (absent);
        # api -> billing has a static import not drawn in any mechanism (divergent).
        self.assertEqual(s["consistent"], 1)
        self.assertEqual(s["absent"], 1)
        self.assertEqual(s["divergent"], 1)
        # Webhooks doc is unassigned; billing/CLI/SQL entries are unclaimed.
        self.assertEqual(s["unassignedFeatures"], 1)
        self.assertGreaterEqual(s["unclaimedEntries"], 1)
        # Dropped column legacy_flag caught; fk=False on real FK caught; missing self FK caught.
        self.assertTrue(any(i["kind"] == "dropped-column" for i in report["entities"]["tableIssues"]))
        self.assertTrue(any(i["kind"] == "fk-marked-convention" for i in report["entities"]["fkIssues"]))
        self.assertTrue(any(i["kind"] == "missing-fk" for i in report["entities"]["fkIssues"]))
        # WrongSymbolName on worker part caught.
        self.assertTrue(any(i["sym"] == "WrongSymbolName" for i in report["entities"]["symbolIssues"]))
        # billing never appeared in any mechanism.
        self.assertEqual(s["unusedConcepts"], ["billing"])

        # Attaching reconciliation candidates into calibrate.reflexion must pass verify_intent.
        intent["calibrate"] = {"reflexion": report["candidates"]}
        bound = verify_intent(self.snap, intent)
        self.assertTrue(bound)


class ExtraLanguagesAndInfraRepoTest(unittest.TestCase):
    def test_rust_and_java_extra_symbols_and_infra_inventories(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = Path(tmp.name) / "engine"
        repo.mkdir()
        _git(repo, "init", "-b", "main")
        commit = _commit_files(
            repo,
            {
                "go.mod": "module example.com/engine\n\ngo 1.22\n",
                "scheduler/scheduler.go": (
                    "package scheduler\n\n"
                    "type Scheduler struct { Workers int }\n\n"
                    "func Run(s *Scheduler) {}\n"
                ),
                "scheduler/scheduler_test.go": (
                    "package scheduler\n\n"
                    "func TestPreemptBlockedTask() {}\n"
                ),
                "crates/core/lib.rs": (
                    "use std::collections::HashMap;\n\n"
                    "pub struct RingBuffer {}\n"
                    "pub fn push() {}\n"
                ),
                "java/Broker.java": (
                    "import java.util.List;\n\n"
                    "public class Broker {}\n"
                ),
            },
            "init engine",
        )
        snap = Snapshot(repo, commit)
        facts = compiler(snap, False)
        extra = extract_extra_symbols(snap)
        self.assertEqual(
            [s[0] for s in extra["symbols"]["crates/core/lib.rs"]],
            ["RingBuffer", "push"],
        )
        self.assertEqual([s[0] for s in extra["symbols"]["java/Broker.java"]], ["Broker"])
        # Infrastructure repo with no HTTP/UI/SQL falls back to exported API & test inventories.
        inv = extract_inventories(snap, facts)
        ids = {s["id"] for s in inv["sources"]}
        self.assertIn("api", ids)
        self.assertIn("tests", ids)
        # Missing business inventories are recorded with reasons (4.1 item 1).
        missing_ids = {m["id"] for m in inv["missing"]}
        self.assertIn("routes", missing_ids)
        self.assertIn("sql", missing_ids)


if __name__ == "__main__":
    unittest.main()
