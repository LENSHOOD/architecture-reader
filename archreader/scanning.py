"""Run fixed, local analyzers against regular blobs from a single Git tree."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path, PurePosixPath

from .index import ROOT, STATE, TS
from .languages import language
from .store import ReaderError, atomic, json_bytes, saved

WORKERS = ROOT / "scanners"
JSCPD = ROOT / "node_modules/.bin/jscpd"
CPD_ARGS = [
    "--min-lines",
    "8",
    "--min-tokens",
    "70",
    "--max-size",
    "3mb",
    "--mode",
    "mild",
]


def digest(value):
    return hashlib.sha256(json_bytes(value)).hexdigest()


def unambiguous(paths):
    """Split paths into those that keep their exact spelling on a case-insensitive volume.

    Git can hold ``Src/a.py`` beside ``src/b.py``, or ``A.py`` beside ``a.py``; one
    directory on such a volume cannot show both spellings, and the tools report the
    names they see. A path whose spelling an earlier one already claims is left out of
    the scan instead of failing it or losing its hits silently.

    Returns ``(kept, dropped)`` where ``dropped`` maps a path to the entry that claimed its name.
    """
    claimed = {}  # lowercase directory -> {lowercase entry: (entry, is directory, full name)}
    kept, dropped = [], {}
    for path in sorted(paths):
        parts = PurePosixPath(path).parts
        directory = claimed_by = ""
        conflict = None
        for depth, part in enumerate(parts):
            is_dir = depth < len(parts) - 1
            entries = claimed.setdefault(directory.lower(), {})
            full = f"{claimed_by}/{part}" if claimed_by else part
            earlier = entries.setdefault(part.lower(), (part, is_dir, full))
            if earlier[:2] != (part, is_dir):
                conflict = earlier[2]
                break
            if is_dir:
                directory = f"{directory}/{part}" if directory else part
                claimed_by = full
        if conflict:
            dropped[path] = conflict
        else:
            kept.append(path)
    return kept, dropped


def run(command, cwd, paths=None, timeout=600):
    proc = subprocess.run(
        command,
        cwd=cwd,
        input=json_bytes(paths) if paths is not None else None,
        capture_output=True,
        timeout=timeout,
        check=False,
    )
    if proc.returncode:
        # Worker diagnostics may contain code or environment values. Keep these local.
        raise ReaderError(
            f"扫描命令退出码 {proc.returncode}。请在阅读器目录检查扫描工具安装。"
        )
    return proc.stdout


def lizard_python():
    local = STATE / "scanners/bin/python"
    return os.environ.get("ARCHREADER_SCANNER_PYTHON") or (
        str(local) if local.exists() else sys.executable
    )


def versions():
    def npm(name):
        path = ROOT / "node_modules" / name / "package.json"
        return saved(path)["version"] if path.is_file() else None

    try:
        lv = (
            run(
                [
                    lizard_python(),
                    "-I",
                    "-c",
                    'from importlib.metadata import version; print(version("lizard"))',
                ],
                ROOT,
                timeout=12,
            )
            .decode()
            .strip()
        )
    except (OSError, ReaderError, subprocess.TimeoutExpired):
        lv = None
    return {
        "Lizard": lv,
        "jscpd": npm("jscpd"),
        "SonarJS": npm("eslint-plugin-sonarjs"),
    }


def run_lizard(src, paths, _):
    return json.loads(
        run([lizard_python(), "-I", str(WORKERS / "lizard_scan.py")], src, paths)
    )


def run_sonarjs(src, paths, _):
    return json.loads(run(["node", str(WORKERS / "sonarjs.cjs")], src, paths))


def run_jscpd(src, paths, tmp):
    out = tmp / "out"
    run(
        [
            str(JSCPD),
            ".",
            *CPD_ARGS,
            "--reporters",
            "json",
            "--output",
            str(out),
            "--silent",
        ],
        src,
    )
    result = saved(out / "jscpd-report.json")
    hits = []
    for row in result["duplicates"]:
        sites = [
            {"path": row[k]["name"], "start": row[k]["start"], "end": row[k]["end"]}
            for k in ("firstFile", "secondFile")
        ]
        hits.append(
            {
                "kind": "duplicate",
                "rule": "duplicate-code",
                "message": f"{row['tokens']} 个重复 token，{row['lines']} 行",
                "metrics": {"tokens": row["tokens"], "lines": row["lines"]},
                "sites": sites,
                "weight": row["tokens"] / 70,
            }
        )
    formats = result["statistics"]["formats"]
    count = result["statistics"]["total"]["sources"]
    return {
        "hits": hits,
        "fileCount": count,
        "languages": {lang: fmt["sources"] for lang, fmt in formats.items()},
        "skippedCounts": {"低于检测阈值或未被分词器纳入": max(0, len(paths) - count)},
    }


CASE_CLASH = "与另一路径仅大小写不同"


def scan(snapshot, facts, progress=lambda _: None, *, cache_dir=None, sonar=None):
    paths = sorted(row[0] for row in facts["files"] if row[2] and language(row[0]))
    paths, aliased = unambiguous(paths)
    dropped = {
        "Lizard": len(aliased),
        "jscpd": len(aliased),
        "SonarJS": sum(PurePosixPath(p).suffix in TS for p in aliased),
    }
    installed = versions()
    # Invalidate on rules, parser dependencies, scope, merge policy or imported report changes.
    inputs = [
        Path(__file__),
        WORKERS / "sonarjs.cjs",
        WORKERS / "lizard_scan.py",
        ROOT / "package-lock.json",
        Path(__file__).with_name("scan_merge.py"),
        Path(__file__).with_name("sonar_import.py"),
        Path(__file__).with_name("smell_signals.py"),
    ]
    profile = digest(
        [
            snapshot.commit,
            installed,
            paths,
            [hashlib.sha256(f.read_bytes()).hexdigest() for f in inputs],
            sonar,
        ]
    )
    cache = Path(cache_dir) / f"{profile}.json" if cache_dir else None
    if cache and cache.is_file():
        progress("复用同一 Git 提交、规则和工具版本的扫描证据")
        return saved(cache)
    engines, hits, limits = [], [], {}
    with tempfile.TemporaryDirectory(prefix="archreader-scan-") as folder:
        tmp = Path(folder).resolve()
        src = tmp / "src"
        src.mkdir()
        for path, raw in snapshot.contents(paths):
            target = src / path
            if not target.is_relative_to(src) or ".." in PurePosixPath(path).parts:
                raise ReaderError("扫描路径超出 Git 源码目录")
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                # Exclusive creation is the last line of defence against case aliases.
                with target.open("xb") as file:
                    file.write(raw)
            except FileExistsError as exc:
                raise ReaderError("扫描路径在文件系统上重名：" + path) from exc
            limits[path] = len(raw.decode("utf-8-sig", errors="replace").splitlines())
        for tool, runner, eligible in (
            ("Lizard", run_lizard, paths),
            ("jscpd", run_jscpd, paths),
            (
                "SonarJS",
                run_sonarjs,
                [p for p in paths if PurePosixPath(p).suffix in TS],
            ),
        ):
            version = installed[tool]
            info = {
                "tool": tool,
                "version": version,
                "eligible": len(eligible),
                "files": 0,
                "hits": 0,
                "skipped": {},
                "status": "ok",
            }
            engines.append(info)
            if dropped[tool]:
                info["skipped"] = {CASE_CLASH: dropped[tool]}
            if not eligible:
                info.update(
                    status="not-applicable", detail="本仓库未选入该工具适用的源码"
                )
                continue
            if not version:
                info.update(
                    status="unavailable",
                    detail="工具未安装，见阅读器 README 的扫描工具安装步骤",
                )
                continue
            progress(f"{tool} {version} · 扫描 {len(eligible)} 份候选源码")
            try:
                result = runner(src, eligible, tmp)
                checked = sorted(set(result.get("checked", [])) & limits.keys())
                info.update(
                    files=result.get("fileCount", len(checked)),
                    languages=result.get(
                        "languages", dict(Counter(language(p) for p in checked))
                    ),
                    skipped={
                        # The tool's own reasons add to the paths left out before it ran.
                        **info["skipped"],
                        **result.get(
                            "skippedCounts",
                            dict(Counter(result.get("skipped", {}).values())),
                        ),
                    },
                )
                for hit in result["hits"]:
                    if not valid_sites(hit["sites"], limits):
                        info["invalid"] = info.get("invalid", 0) + 1
                        continue
                    hits.append({**hit, "tool": tool, "version": version})
                    info["hits"] += 1
                progress(
                    f"{tool} · 纳入 {info['files']} 个文件，{info['hits']} 条可定位信号"
                )
            except (
                OSError,
                ReaderError,
                subprocess.TimeoutExpired,
                KeyError,
                TypeError,
                ValueError,
            ) as exc:
                info.update(status="failed", detail=str(exc)[:220])
                progress(f"{tool} 扫描失败 · {info['detail']}")
    from .sonar_import import report_signals

    imported, info = report_signals(sonar, snapshot.commit, limits)
    hits.extend(imported)
    engines.append(info)
    hits.sort(
        key=lambda h: (
            h["tool"],
            h["rule"],
            tuple((s["path"], s["start"], s["end"]) for s in h["sites"]),
            h["message"],
        )
    )
    bundle = {
        "profile": profile,
        "engines": engines,
        "hits": hits,
        "languages": dict(Counter(language(p) for p in paths)),
    }
    # Availability and partial failures must not make a previous verdict sticky.
    bundle["fingerprint"] = digest(
        [profile, [(e["tool"], e["status"], e["hits"]) for e in engines], hits]
    )
    if cache:
        archive = Path(cache_dir) / "reports" / (bundle["fingerprint"] + ".json")
        atomic(
            archive,
            json_bytes(
                {
                    "commit": snapshot.commit,
                    "engines": engines,
                    "languages": bundle["languages"],
                    "signals": [
                        {
                            **hit,
                            "sites": [
                                {**s, "blob": snapshot.tree[s["path"]][0]}
                                for s in hit["sites"]
                            ],
                        }
                        for hit in hits
                    ],
                }
            ),
        )
    if cache and all(e["status"] not in ("failed", "unavailable") for e in engines):
        atomic(cache, json_bytes(bundle))
    return bundle


def valid_sites(sites, limits):
    return bool(sites) and all(
        s.get("path") in limits
        and type(s.get("start")) is int
        and type(s.get("end")) is int
        and 1 <= s["start"] <= s["end"] <= limits[s["path"]]
        for s in sites
    )
