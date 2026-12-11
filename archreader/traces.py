"""Append-only public analysis activity, separate from prompts and SDK diagnostics."""

import json
import os
import re
from datetime import UTC, datetime
from itertools import islice

from .publication import require
from .store import json_bytes

FIELDS = {
    "nodes": ("id", "level", "name", "description", "boundary", "ref"),
    "edges": ("from", "to", "verb", "label", "description", "condition", "ref"),
    "groups": ("name", "why", "members"),
    "delivery": ("name", "description", "ref"),
    "query": ("op", "value", "line"),
    "reviews": ("id", "verdict", "observation", "impact", "action", "confidence"),
    "taxonomy": ("name", "why"),
    "plannedMechanisms": ("id", "title", "question", "group"),
    "steps": ("n", "title", "from", "to", "verb", "does", "why", "whySrc"),
    "concepts": ("id", "name", "locus", "role", "roleWhy", "job"),
    "loci": ("id", "name", "sub"),
    "rows": ("name", "cls", "where", "m"),
}


def public_item(kind, row):
    if kind not in FIELDS or not isinstance(row, dict):
        return None
    result = {
        k: row[k] for k in FIELDS[kind] if k in row and type(row[k]) in (str, int)
    }
    if kind == "groups" and isinstance(row.get("members"), list):
        result["members"] = [
            {k: m[k] for k in ("name", "why", "ref") if isinstance(m.get(k), str)}
            if isinstance(m, dict)
            else m
            for m in row["members"]
            if isinstance(m, (str, dict))
        ][:128]
    return result or None


def clean(value, secret=""):
    if secret:
        value = value.replace(secret, "［已隐藏］")
    value = re.sub(
        r"(?is)<(?:think|thinking|analysis)\b[^>]*>.*?(?:</(?:think|thinking|analysis)>|$)",
        "",
        value,
    )
    value = re.sub(
        r"(?i)\b(?:sk-[\w-]{10,}|gh[pousr]_[\w]{15,}|bearer\s+[\w./+=-]{8,})",
        "［已隐藏］",
        value,
    )
    value = re.sub(
        r"(?i)((?:api[_-]?key|auth[_-]?token|secret|password)\s*[=:]\s*)\S+",
        r"\1［已隐藏］",
        value,
    )
    return value[:18000]


class JobTrace:
    def __init__(self, home, job_id):
        require(
            isinstance(job_id, str) and re.fullmatch(r"[a-f0-9]{32}", job_id),
            "任务 ID 无效",
        )
        self.path = home / "traces" / (job_id + ".jsonl")

    def write(self, kind, message, context="", secret=""):
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        record = {
            "time": datetime.now(UTC).isoformat(timespec="seconds"),
            "kind": kind,
            "context": clean(context, secret),
            "message": clean(message, secret),
        }
        with open(
            self.path, "ab", opener=lambda p, flags: os.open(p, flags, 0o600)
        ) as f:
            f.write(json_bytes(record) + b"\n")

    def page(self, cursor=0):
        require(cursor >= 0, "任务记录游标无效")
        if not self.path.exists():
            return {"entries": [], "cursor": 0, "more": False}
        with self.path.open("rb") as f:
            end = f.seek(0, 2)
            require(cursor <= end, "任务记录游标无效")
            if cursor:
                f.seek(cursor - 1)
                require(f.read(1) == b"\n", "任务记录游标无效")
            else:
                f.seek(0)
            entries = []
            for line in islice(f, 35):
                if not line.endswith(b"\n"):
                    break
                entries.append(json.loads(line))
                cursor += len(line)
            return {
                "entries": entries,
                "cursor": cursor,
                "more": bool(entries) and cursor < end,
            }
