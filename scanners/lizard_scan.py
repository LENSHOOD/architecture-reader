"""Read only the provided UTF-8 snapshot files. Return functions that cross a threshold."""

import contextlib
import io
import json
import sys
from pathlib import Path

import lizard


def analyze(path):
    alias = {".mts": ".ts", ".cts": ".ts", ".hxx": ".hpp"}.get(Path(path).suffix)
    name = str(Path(path).with_suffix(alias)) if alias else path
    if not lizard.get_reader_for(name):
        return None
    warnings = io.StringIO()
    with contextlib.redirect_stderr(warnings):
        methods = lizard.analyze_file.analyze_source_code(
            name, Path(path).read_text("utf-8-sig")
        ).function_list
    if warnings.getvalue():
        raise ValueError("语言解析器跳过了部分源码")
    hits = []
    for m in methods:
        site = {
            "path": path,
            "start": m.start_line,
            "end": m.end_line,
            "symbol": m.name[:180],
        }
        for metric, value, minimum, kind in (
            ("CCN", m.cyclomatic_complexity, 16, "complex-flow"),
            ("NLOC", m.nloc, 80, "long-function"),
            ("PARAM", m.parameter_count, 6, "long-parameters"),
        ):
            if value >= minimum:
                hits.append(
                    {
                        "kind": kind,
                        "rule": metric,
                        "sites": [site],
                        "message": f"{metric} = {value}（筛选值 ≥ {minimum}）",
                        "metrics": {metric: value},
                        "weight": value / minimum,
                    }
                )
    return hits


if __name__ == "__main__":
    hits, checked, skipped = [], [], {}
    for path in json.load(sys.stdin):
        try:
            result = analyze(path)
        except (
            ValueError,
            IndexError,
            AssertionError,
            KeyError,
            TypeError,
            RecursionError,
        ) as exc:
            skipped[path] = type(exc).__name__
            continue
        if result is None:
            skipped[path] = "本语言无 Lizard 解析器"
            continue
        checked.append(path)
        hits.extend(result)
    json.dump(
        {"hits": hits, "checked": checked, "skipped": skipped},
        sys.stdout,
        ensure_ascii=False,
    )
