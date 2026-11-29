"""Relay calls: a passing failure is retried with backoff, and the timeout is a setting."""

import io
import json
import os
import subprocess
import unittest
from unittest.mock import patch

from archreader.relay import (
    ModelError,
    invoke,
    model_retries,
    model_timeout,
    retry_transient,
)


def environment(**settings):
    """The current environment without model settings, plus the given ones."""
    kept = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith("ARCHREADER_MODEL_")
    }
    return {**kept, **settings}


def failing(message, times):
    """A model call that fails with ``message`` before succeeding."""
    calls = []

    def run():
        calls.append(1)
        if len(calls) <= times:
            raise ModelError(message)
        return "answer"

    return run, calls


class RetryTest(unittest.TestCase):
    def test_a_passing_failure_is_retried_with_longer_waits(self):
        run, calls = failing("中转站限流，请稍后重试。", 2)
        notes = []
        with patch("archreader.relay.time.sleep") as sleep:
            self.assertEqual(retry_transient(run, notes.append, attempts=3), "answer")
        self.assertEqual(len(calls), 3)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [2, 4])
        self.assertEqual(len(notes), 2)
        self.assertIn("共 3 次", notes[0])

    def test_retries_stop_at_the_limit_and_skip_other_failures(self):
        def timeout():
            raise ModelError("Claude Agent SDK 响应超时。")

        def rejected():
            raise ModelError("中转站鉴权失败，请检查认证方式和密钥。")

        with patch("archreader.relay.time.sleep") as sleep:
            with self.assertRaisesRegex(ModelError, "超时"):
                retry_transient(timeout, lambda _: None, 2)
            self.assertEqual([call.args[0] for call in sleep.call_args_list], [2, 4])
            with self.assertRaisesRegex(ModelError, "鉴权"):
                retry_transient(rejected, lambda _: None, 3)
            self.assertEqual(sleep.call_count, 2)

    def test_the_settings_come_from_the_environment_within_bounds(self):
        longer = {"ARCHREADER_MODEL_TIMEOUT": "900", "ARCHREADER_MODEL_RETRIES": "0"}
        with patch.dict(os.environ, environment(**longer), clear=True):
            self.assertEqual((model_timeout(), model_retries()), (900, 0))
            run, calls = failing("模型响应超时，请稍后重试。", 1)
            with self.assertRaises(ModelError):
                retry_transient(run, lambda _: None)
            self.assertEqual(len(calls), 1)
        odd = {"ARCHREADER_MODEL_TIMEOUT": "soon", "ARCHREADER_MODEL_RETRIES": "99"}
        with patch.dict(os.environ, environment(**odd), clear=True):
            self.assertEqual((model_timeout(), model_retries()), (180, 10))
        with patch.dict(os.environ, environment(ARCHREADER_MODEL_TIMEOUT="1"), clear=True):
            self.assertEqual(model_timeout(), 30)


class Bridge:
    """What the Node bridge looks like to the host: one request in, one result out."""

    def __init__(self):
        self.stdin = self
        self.sent = None
        self.stdout = io.BytesIO(json.dumps({"text": '{"ok": true}'}).encode() + b"\n")
        self.returncode = 0

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def write(self, data):
        self.sent = json.loads(data)

    def close(self):
        pass

    def wait(self):
        return 0

    def poll(self):
        return 0

    def kill(self):
        pass


class InvokeTest(unittest.TestCase):
    def test_the_bridge_is_told_when_to_abort(self):
        for timeout, expected in ((None, (180, 170)), ("600", (600, 590)), ("30", (30, 20))):
            bridge = Bridge()
            settings = {} if timeout is None else {"ARCHREADER_MODEL_TIMEOUT": timeout}
            with (
                patch.dict(os.environ, environment(**settings), clear=True),
                patch("archreader.relay.subprocess.Popen", return_value=bridge) as popen,
                patch("archreader.relay.threading.Timer") as timer,
            ):
                self.assertEqual(invoke({"secret": "fixture"}, "prompt"), {"ok": True})
            with self.subTest(timeout=timeout):
                self.assertEqual(timer.call_args.args[0], expected[0])
                self.assertEqual(
                    (bridge.sent["abortAfter"], bridge.sent["trace"], bridge.sent["prompt"]),
                    (expected[1], False, "prompt"),
                )
                self.assertTrue(timer.return_value.cancel.called)
                self.assertEqual(popen.call_args.kwargs["stderr"], subprocess.DEVNULL)

    def test_without_a_secret_nothing_is_started(self):
        with patch("archreader.relay.subprocess.Popen") as popen:
            with self.assertRaisesRegex(ModelError, "密钥"):
                invoke({"secret": ""}, "prompt")
            popen.assert_not_called()


if __name__ == "__main__":
    unittest.main()
