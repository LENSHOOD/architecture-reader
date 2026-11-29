import tempfile
import unittest
from pathlib import Path

from archreader.relay import decode_answer
from archreader.traces import JobTrace, public_item


class TraceTest(unittest.TestCase):
    def test_public_fields_redaction_incremental_cursor_and_replay(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            log = JobTrace(root, "a" * 32)
            self.assertEqual(
                public_item("nodes", {"name": "会话", "thinking": "private"}),
                {"name": "会话"},
            )
            log.write(
                "model",
                "<think>private</think>结果 test-credential",
                secret="test-credential",
            )
            first = log.page()
            self.assertEqual(first["entries"][0]["message"], "结果 ［已隐藏］")
            log.write("validation", "已核对")
            self.assertEqual(
                [e["kind"] for e in log.page(first["cursor"])["entries"]],
                ["validation"],
            )
            self.assertEqual(len(JobTrace(root, "a" * 32).page()["entries"]), 2)
            self.assertEqual(log.path.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(ValueError):
                log.page(2)

    def test_consecutive_read_queries_are_a_batch_and_ambiguous_results_fail(self):
        self.assertEqual(
            len(
                decode_answer('{"query":{"op":"locate"}}\n{"query":{"op":"read"}}')[
                    "queries"
                ]
            ),
            2,
        )
        with self.assertRaises(ValueError):
            decode_answer('{"nodes":[]} {"nodes":[]}')
