import copy
import json
import tempfile
import unittest
from pathlib import Path

from test_projects import run_git

from archreader.index import compiler
from archreader.publication import initial, materialize
from archreader.relay import ModelError
from archreader.smell_signals import candidates
from archreader.smells import review
from archreader.store import ReaderError, Snapshot


class SmellReviewTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        run_git(root, "init")
        body = "".join(f"    n += {i}\n" for i in range(8)) + "    return n\n"
        (root / "one.py").write_text("def settle(n):\n" + body)
        (root / "two.py").write_text("def update(n):\n" + body)
        (root / "worker.py").write_text(
            "class Book:\n"
            + "".join(
                f"    def method{i}(self, a,b,c,d,e): return {i}\n" for i in range(14)
            )
            + "def batching(n):\n"
            + "".join(f"    n += {i}\n" for i in range(85))
        )
        (root / "orders.ts").write_text(
            "".join(
                f"export const run{i} = (a,b,c,d,e,f) => a + {i};\n" for i in range(5)
            )
            + "declare function signature(a,b,c,d,e,f): void;\n"
        )
        run_git(root, "add", ".")
        run_git(root, "commit", "-m", "fixtures")
        self.snap = Snapshot(root, "HEAD")
        self.shapes = []
        self.facts = compiler(self.snap, False, shapes=self.shapes)

    def decide(self, prompt):
        rows = json.loads(
            next(s for s in prompt.splitlines() if s.startswith('{"candidates":'))
        )["candidates"]
        reviews = []
        for row in rows:
            if row["kind"] == "过大类":
                reviews.append({"id": row["id"], "verdict": "dismiss"})
            else:
                reviews.append(
                    {
                        "id": row["id"],
                        "verdict": "report",
                        "observation": "实现",
                        "impact": "变更成本",
                        "action": "提取函数",
                        "confidence": "high",
                        "refs": [s["ref"] for s in row["samples"]],
                    }
                )
        return {"reviews": reviews}

    def test_git_evidence_sampling_and_continuation(self):
        by_kind = candidates(self.shapes)
        self.assertEqual(
            {k: len(rows) for k, rows in by_kind.items()},
            {
                "duplicate": 1,
                "long-function": 1,
                "long-parameters": 5,
                "large-class": 1,
            },
        )
        catalog = {}
        report = review(
            self.snap, self.facts, self.shapes, "fixture", self.decide, catalog=catalog
        )
        self.assertTrue(
            all(r["tools"] == ["AST"] and not r["hits"] for r in catalog["groups"])
        )
        self.assertCountEqual(
            (r["status"] for r in catalog["groups"]),
            ["confirmed"] * 5 + ["pending"] * 2 + ["dismissed"],
        )
        self.assertEqual(len(report["reviewed"]), 6)
        self.assertEqual(len(report["findings"]), 5)
        doc = {**initial(self.snap, "repo"), "smellReport": report}
        payload = materialize(self.snap, self.facts, doc)
        duplicate = next(f for f in report["findings"] if f["kind"] == "duplicate")
        self.assertEqual(
            {payload["evidence"][k]["path"] for k in duplicate["refs"]},
            {"one.py", "two.py"},
        )
        self.assertNotIn("reviewed", payload["smellReport"])
        more = review(
            self.snap,
            self.facts,
            self.shapes,
            "another-model",
            self.decide,
            previous=report,
        )
        self.assertEqual(len(more["reviewed"]), 8)
        self.assertEqual(more["findings"][:5], report["findings"])
        duplicate["refs"] = duplicate["refs"][:1]
        with self.assertRaisesRegex(ReaderError, "覆盖"):
            materialize(self.snap, self.facts, doc)
        doc["smellReport"]["commit"] = "wrong-snapshot"
        with self.assertRaisesRegex(ReaderError, "提交"):
            materialize(self.snap, self.facts, doc)

    def test_retry_restarts_at_the_unfinished_batch(self):
        partial = []

        def fail_second(prompt):
            if partial:
                raise ModelError("模拟断线")
            return self.decide(prompt)

        with self.assertRaises(ModelError):
            review(
                self.snap,
                self.facts,
                self.shapes,
                "fixture",
                fail_second,
                checkpoint=lambda value: partial.append(copy.deepcopy(value)),
            )
        self.assertEqual(len(partial[0]["reviewed"]), 3)

        def remaining(prompt):
            self.assertFalse(any(cid in prompt for cid in partial[0]["reviewed"]))
            return self.decide(prompt)

        result = review(
            self.snap, self.facts, self.shapes, "fixture", remaining, resume=partial[0]
        )
        self.assertEqual(len(result["reviewed"]), 6)
