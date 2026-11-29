"""Local-only relay settings and the Claude Agent SDK process boundary."""

import json
import os
import subprocess
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

from .index import ROOT
from .store import ReaderError, atomic, json_bytes, saved

PROVIDER = "Claude Agent SDK"
TRANSIENT = ("上游暂不可用", "限流", "超时")


class ModelError(RuntimeError):
    pass


def setting(name, default, low, high):
    """An integer read from the environment and kept inside ``[low, high]``."""
    try:
        value = int(os.environ.get(name, default))
    except ValueError:
        value = default
    return max(low, min(high, value))


def model_timeout():
    """Seconds one model call may take: ``ARCHREADER_MODEL_TIMEOUT``, 30 to 3600."""
    return setting("ARCHREADER_MODEL_TIMEOUT", 180, 30, 3600)


def model_retries():
    """Further attempts after a relay failure that passes with time: 0 to 10."""
    return setting("ARCHREADER_MODEL_RETRIES", 3, 0, 10)


def retry_transient(run, notify, attempts=None):
    """Return the result of ``run``, trying again when the relay reports a passing failure.

    Each retry waits longer than the one before, so a long job survives a brief
    rate limit or restart of the relay without hammering it.
    """
    attempts = model_retries() if attempts is None else attempts
    for attempt in range(attempts + 1):
        try:
            return run()
        except ModelError as exc:
            if attempt == attempts or not any(flag in str(exc) for flag in TRANSIENT):
                raise
            notify(f"{exc} 正在重试本轮请求（第 {attempt + 1} 次，共 {attempts} 次）。")
            time.sleep(min(2 * 2**attempt, 30))


def text(value, limit=200):
    if (
        not isinstance(value, str)
        or not value.strip()
        or len(value) > limit
        or any(ord(c) < 32 for c in value)
    ):
        raise ReaderError("输入为空、过长或含控制字符")
    return value.strip()


def endpoint(raw):
    value = text(raw, 2048).rstrip("/")
    parts = urlsplit(value)
    if (
        not parts.hostname
        or parts.username
        or parts.password
        or parts.query
        or parts.fragment
        or parts.scheme not in ("https", "http")
    ):
        raise ReaderError("Base URL 需要 HTTP(S) 地址，不能带凭证或查询参数")
    return value


class Relay:
    def __init__(self, path=None):
        self.path = path or Path.home() / ".config/architecture-reader/relay.json"

    def local(self):
        settings = (
            Path(os.environ.get("CLAUDE_CONFIG_DIR", Path.home() / ".claude"))
            / "settings.json"
        )
        data = saved(settings) if settings.exists() else {}
        env = {**data.get("env", {}), **os.environ}
        token = env.get("ANTHROPIC_AUTH_TOKEN")
        return {
            "mode": "local",
            "baseUrl": endpoint(
                env.get("ANTHROPIC_BASE_URL") or "https://api.anthropic.com"
            ),
            "model": text(env.get("ANTHROPIC_MODEL") or data.get("model") or "sonnet"),
            "auth": "token" if token else "key",
            "secret": token or env.get("ANTHROPIC_API_KEY", ""),
        }

    def config(self):
        stored = saved(self.path) if self.path.exists() else {}
        if stored.get("mode") == "custom":
            return stored
        cfg = self.local()
        if stored.get("model"):
            cfg["model"] = stored["model"]
        return cfg

    def public(self):
        cfg = self.config()
        return {
            **{k: cfg[k] for k in ("mode", "baseUrl", "model", "auth")},
            "hasSecret": bool(cfg["secret"]),
        }

    def save(self, data):
        if data.get("mode") == "local":
            self.local()
            cfg = {"mode": "local"}
            if data.get("model"):
                cfg["model"] = text(data["model"])
        elif data.get("mode") == "custom" and data.get("auth") in ("token", "key"):
            base, model = endpoint(data.get("baseUrl")), text(data.get("model"))
            old = saved(self.path) if self.path.exists() else {}
            secret = data.get("secret") or (
                old.get("secret")
                if (old.get("baseUrl"), old.get("auth")) == (base, data["auth"])
                else ""
            )
            if not secret:
                raise ReaderError("请为此中转站填写密钥")
            cfg = {
                "mode": "custom",
                "baseUrl": base,
                "model": model,
                "auth": data["auth"],
                "secret": text(secret, 8192),
            }
        else:
            raise ReaderError("未知中转站配置")
        atomic(self.path, json_bytes(cfg))
        return self.public()


def invoke(config, prompt, on_item=None):
    if not config.get("secret"):
        raise ModelError("请先在模型设置中配置中转站密钥。")
    seconds = model_timeout()
    res = {}
    with subprocess.Popen(
        ["node", str(ROOT / "plugin/sdk.mjs")],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as proc:
        timed_out = threading.Event()

        def stop():
            timed_out.set()
            proc.kill()

        timer = threading.Timer(seconds, stop)
        timer.start()
        try:
            proc.stdin.write(
                json_bytes(
                    {
                        "config": config,
                        "prompt": prompt,
                        "trace": on_item is not None,
                        # The bridge stops first, so it can report a classified failure
                        # instead of being killed without an answer.
                        "abortAfter": max(5, seconds - 10),
                    }
                )
            )
            proc.stdin.close()
            for line in proc.stdout:
                msg = json.loads(line)
                if "item" in msg and on_item:
                    on_item(msg.get("kind"), msg["item"])
                elif "text" in msg or "error" in msg:
                    res = msg
            proc.wait()
        except (ValueError, BrokenPipeError) as exc:
            raise ModelError(
                "Claude Agent SDK 未能返回有效消息，请检查 Node 和 SDK 安装。"
            ) from exc
        finally:
            timer.cancel()
            if proc.poll() is None:
                proc.kill()
        if timed_out.is_set():
            raise ModelError("Claude Agent SDK 响应超时。")
        if proc.returncode or "text" not in res:
            raise ModelError(res.get("error", "Claude Agent SDK 未能返回结果。"))
    raw = res["text"].strip()
    if raw.startswith("```") and raw.endswith("```"):
        raw = raw.partition("\n")[2][:-3].strip()
    return decode_answer(raw)


def decode_answer(raw):
    decoder = json.JSONDecoder()
    answer, end = decoder.raw_decode(raw)
    extra = raw[end:].strip()
    if extra:
        # Some relays serialize a batch of independent read-only lookups as consecutive objects.
        queries = []
        while (
            isinstance(answer, dict) and set(answer) == {"query"} and len(queries) < 5
        ):
            queries.append(answer["query"])
            if not extra:
                return {"queries": queries}
            answer, end = decoder.raw_decode(extra)
            extra = extra[end:].strip()
        raise ValueError("模型返回了多个候选结果，请只提交一个最终对象")
    if not isinstance(answer, dict):
        raise TypeError("模型应返回 JSON 对象")
    return answer
