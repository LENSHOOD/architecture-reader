"""A curated baseline is local data. It shapes one commit and one repository family only."""

import gzip
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from archreader import index
from archreader.index import compiler
from archreader.publication import load_analysis
from archreader.store import ReaderError, Snapshot

LAYOUT = {
    "id": "layered",
    "backend": "backend",
    "entry": "backend/main.py",
    "layers": ["domain"],
    "frontend": "frontend/src",
    "markers": ["backend/domain/AGENTS.md", "frontend/src/main.tsx"],
    "sampleSymbols": ["Cart"],
}
SOURCES = {
    "backend/main.py": "from domain.cart.model.cart import Cart\n",
    "backend/domain/cart/model/cart.py": "class Cart:\n    pass\n",
    "backend/domain/AGENTS.md": "# Agents\n",
    "backend/tools/helper.py": "x = 1\n",
    "frontend/src/main.tsx": "export {}\n",
    "frontend/src/features/cart/cart.ts": "export const cart = 1;\n",
    "tools/script.py": "print('outside the layout')\n",
}
CART = "backend/domain/cart/model/cart.py"


class ProfileTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.repo = self.root / "repo"
        self.repo.mkdir()
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)
        self.write(SOURCES)
        self.commit("initial")
        self.snapshot = Snapshot(self.repo, "HEAD")
        self.baseline = self.root / "baseline"
        self.baseline.mkdir()
        self.interpretation(self.snapshot.commit)

    def write(self, files):
        for path, text in files.items():
            target = self.repo / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text)

    def commit(self, message):
        for args in (["add", "-A"], ["commit", "-qm", message]):
            subprocess.run(
                [
                    "git", "-C", str(self.repo),
                    "-c", "user.name=Test", "-c", "user.email=test@localhost",
                    "-c", "commit.gpgsign=false", *args,
                ],
                check=True,
                capture_output=True,
            )

    def interpretation(self, commit):
        (self.baseline / "analysis.json").write_text(
            json.dumps(
                {
                    "schema": 1,
                    "commit": commit,
                    "name": "Curated",
                    "model": None,
                    "evidence": {},
                    "packageAnalysis": {"floors": {}, "notes": {}},
                }
            )
        )
        (self.baseline / "metrics.json.gz").write_bytes(
            gzip.compress(json.dumps({CART: 3}).encode())
        )
        (self.baseline / "layout.json").write_text(json.dumps(LAYOUT))

    def rows(self, baseline):
        # path -> (metric, package, declared symbols)
        facts = compiler(self.snapshot, baseline)
        return facts, {row[0]: row[1:] for row in facts["files"]}

    def test_the_baseline_supplies_interpretation_metrics_and_layout(self):
        with patch.dict(os.environ, {"ARCHREADER_PROFILE": str(self.baseline)}):
            doc, baseline = load_analysis(self.snapshot)
            facts, rows = self.rows(baseline)
        self.assertTrue(baseline)
        self.assertEqual(doc["name"], "Curated")
        self.assertEqual((facts["metric"], facts["layout"]), ("RLOC", "layered"))
        # Only the backend layers and the frontend root belong to this repository family.
        self.assertEqual(
            {path: parts[0] for path, parts in rows.items()},
            {
                "backend/main.py": None,
                CART: 3,
                "frontend/src/main.tsx": None,
                "frontend/src/features/cart/cart.ts": None,
            },
        )
        self.assertEqual(rows["backend/main.py"][1], "main")
        self.assertEqual(rows[CART][1], "domain.cart")
        self.assertEqual(rows["frontend/src/features/cart/cart.ts"][1], "frontend.features.cart")
        self.assertEqual(facts["imports"], [["main", "domain.cart", [0]]])
        # A sample symbol keeps its whole declaration for the model.
        self.assertEqual(rows[CART][2], [["Cart", 1, "class Cart:\n    pass", 2]])

    def test_without_a_baseline_every_source_uses_the_generic_layout(self):
        with patch.dict(os.environ, {"ARCHREADER_PROFILE": ""}):
            doc, baseline = load_analysis(self.snapshot)
            facts, rows = self.rows(baseline)
        self.assertEqual(
            (baseline, doc["name"], facts["metric"], facts["layout"]),
            (False, "repo", "NLOC", "generic"),
        )
        self.assertEqual(set(rows), set(SOURCES) - {"backend/domain/AGENTS.md"})
        self.assertEqual(rows[CART][1], "backend/domain/cart/model")
        self.assertEqual(rows[CART][2], [["Cart", 1, "class Cart:", 2]])
        self.assertEqual(facts["imports"], [])

    def test_another_commit_keeps_the_layout_but_not_the_interpretation(self):
        self.write({"tools/script.py": "print('changed')\n"})
        self.commit("later")
        later = Snapshot(self.repo, "HEAD")
        with patch.dict(os.environ, {"ARCHREADER_PROFILE": str(self.baseline)}):
            doc, baseline = load_analysis(later)
            self.assertEqual((baseline, doc["name"]), (False, "repo"))
            with self.assertRaisesRegex(ReaderError, "提交不同"):
                load_analysis(later, self.baseline / "analysis.json")
            facts = compiler(later, baseline)
        self.assertEqual((facts["metric"], facts["layout"]), ("NLOC", "layered"))
        self.assertNotIn("tools/script.py", {row[0] for row in facts["files"]})
        (self.repo / "backend/domain/AGENTS.md").unlink()
        self.commit("drop the marker")
        with patch.dict(os.environ, {"ARCHREADER_PROFILE": str(self.baseline)}):
            facts = compiler(Snapshot(self.repo, "HEAD"), False)
        self.assertEqual(facts["layout"], "generic")
        self.assertIn("tools/script.py", {row[0] for row in facts["files"]})

    def test_the_single_directory_under_profiles_is_discovered(self):
        profiles = self.root / "profiles"
        (profiles / "one").mkdir(parents=True)
        (profiles / "notes").mkdir()
        (profiles / "one" / "analysis.json").write_text("{}")
        env = {k: v for k, v in os.environ.items() if k != "ARCHREADER_PROFILE"}
        with patch("archreader.index.PROFILES", profiles), patch.dict(os.environ, env, clear=True):
            self.assertEqual(index.profile(), profiles / "one")
            (profiles / "two").mkdir()
            (profiles / "two" / "analysis.json").write_text("{}")
            self.assertIsNone(index.profile())
            (profiles / "one" / "analysis.json").unlink()
            (profiles / "two" / "analysis.json").unlink()
            self.assertIsNone(index.profile())

    def test_an_incomplete_layout_is_reported(self):
        (self.baseline / "layout.json").write_text(json.dumps({"id": "broken"}))
        with patch.dict(os.environ, {"ARCHREADER_PROFILE": str(self.baseline)}):
            with self.assertRaisesRegex(ReaderError, "layout.json 缺少字段"):
                compiler(self.snapshot, False)


if __name__ == "__main__":
    unittest.main()
