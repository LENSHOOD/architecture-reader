"""Import an issue snapshot from a SonarQube analysis of the same Git revision."""

import argparse
import json
import os
import re
from collections import Counter
from pathlib import Path
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from .index import projects_root
from .publication import require
from .store import ReaderError, Snapshot, atomic, json_bytes, saved


def report_signals(report, commit, limits):
    from .scanning import valid_sites

    info = {
        "tool": "SonarQube",
        "status": "not-configured",
        "version": None,
        "files": 0,
        "hits": 0,
        "skipped": {},
    }
    if report is None:
        info["detail"] = "可用 reader import-sonar 接入此提交的 CI 报告"
        return [], info
    require(report.get("revision") == commit, "SonarQube 报告的 Git 提交不匹配")
    paths, hits, skipped = set(), [], Counter()
    for issue in report["issues"]:
        impacts = [
            impact
            for impact in issue.get("impacts", [])
            if impact.get("softwareQuality") == "MAINTAINABILITY"
        ]
        if not impacts and issue.get("type") != "CODE_SMELL":
            skipped["其他质量类别"] += 1
            continue
        if issue.get("resolution") or issue.get("issueStatus", issue.get("status")) in (
            "ACCEPTED",
            "FIXED",
            "FALSE_POSITIVE",
            "RESOLVED",
            "CLOSED",
        ):
            skipped["已处理的问题"] += 1
            continue
        key = issue["component"]
        path = report["components"].get(key)
        span = issue.get("textRange") or {}
        first = span.get("startLine", issue.get("line"))
        sites = [{"path": path, "start": first, "end": span.get("endLine", first)}]
        if not valid_sites(sites, limits):
            skipped["缺少可定位的本提交源码"] += 1
            continue
        rule = issue["rule"]
        rule_id = rule.split(":")[-1]
        kind = {
            "S3776": "complex-flow",
            "S1541": "complex-flow",
            "S138": "long-function",
            "S107": "long-parameters",
        }.get(rule_id, "maintainability")
        severity = (impacts[0] if impacts else issue).get("severity", "")
        weight = {"BLOCKER": 5, "CRITICAL": 4, "HIGH": 4, "MAJOR": 2, "MEDIUM": 2}.get(
            severity, 1
        )
        hits.append(
            {
                "tool": "SonarQube",
                "version": report["version"],
                "kind": kind,
                "rule": rule,
                "message": issue["message"][:500],
                "issueKey": issue["key"],
                "metrics": {"severity": severity},
                "weight": weight,
                "sites": sites,
            }
        )
        paths.add(path)
    info.update(
        status="ok",
        version=report["version"],
        project=report["project"],
        analysis=report["analysis"],
        files=len(paths),
        hits=len(hits),
        skipped=dict(skipped),
        detail="文件数按含有效问题的文件统计",
    )
    return hits, info


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ReaderError("SonarQube 地址发生跳转，请直接配置最终服务地址")


def fetch_report(url, project, branch, mode, commit, token):
    base = urlsplit(url)
    require(
        base.hostname
        and base.scheme in ("https", "http")
        and not base.username
        and not base.password
        and not base.query
        and not base.fragment,
        "无效的 SonarQube URL",
    )
    require(
        base.scheme == "https" or base.hostname in ("127.0.0.1", "localhost", "::1"),
        "远程 SonarQube 须使用 HTTPS",
    )
    opener = build_opener(NoRedirect())

    def get(route, params=None, raw=False):
        target = (
            url.rstrip("/")
            + "/api/"
            + route
            + ("?" + urlencode(params) if params else "")
        )
        headers = {"Authorization": "Bearer " + token} if token else {}
        with opener.open(Request(target, headers=headers), timeout=30) as res:
            data = res.read(16 * 1024**2 + 1)
        require(len(data) <= 16 * 1024**2, "SonarQube 单页报告过大")
        return data.decode().strip() if raw else json.loads(data)

    scope = {"branch": branch} if branch else {}

    def latest():
        analyses = get(
            "project_analyses/search", {**scope, "project": project, "ps": 1}
        )["analyses"]
        require(
            analyses and analyses[0].get("revision") == commit,
            "SonarQube 的最新分析与阅读器的 Git 提交不一致",
        )
        return analyses[0]["key"]

    analysis = latest()
    version = get("server/version", raw=True)
    filters = (
        {"impactSoftwareQualities": "MAINTAINABILITY"}
        if mode == "mqr"
        else {"types": "CODE_SMELL"}
    )
    issues, components = {}, {}
    page, total = 1, None
    while True:
        result = get(
            "issues/search",
            {
                **scope,
                **filters,
                "componentKeys": project,
                "resolved": "false",
                "p": page,
                "ps": 500,
            },
        )
        found = result["paging"]["total"]
        require(
            found <= 10000,
            "当前查询超过 SonarQube 的 10,000 条分页上限。可在 CI 分项目导出完整报告后使用 --report 导入。",
        )
        require(total in (None, found), "翻页期间问题总数变化，请重新导入")
        total = found
        for c in result["components"]:
            if c.get("path"):
                components[c["key"]] = c["path"]
        old = len(issues)
        issues.update((r["key"], r) for r in result["issues"])
        if len(issues) == total:
            break
        require(
            len(issues) > old and len(result["issues"]) == 500,
            "SonarQube 分页不完整，请重新导入",
        )
        page += 1
    require(latest() == analysis, "读取报告期间 SonarQube 已产生新分析，请重试")
    return {
        "revision": commit,
        "analysis": analysis,
        "project": project,
        "version": version,
        "components": components,
        "issues": list(issues.values()),
    }


def main(argv):
    cmd = argparse.ArgumentParser(
        prog="reader import-sonar",
        description="向已发布仓库导入同一 Git SHA 的 SonarQube 可维护性报告",
    )
    cmd.add_argument("--project", required=True, help="阅读器项目 ID")
    cmd.add_argument("--repo", required=True, help="阅读器仓库 ID")
    source = cmd.add_mutually_exclusive_group(required=True)
    source.add_argument(
        "--url", help="SonarQube 服务地址，token 使用 SONAR_TOKEN 环境变量"
    )
    source.add_argument(
        "--report", type=Path, help="已有固定版本的 JSON 报告，格式见 README"
    )
    cmd.add_argument("--key", help="SonarQube 项目 key")
    cmd.add_argument(
        "--rev", help="指定已克隆的 Git 提交，默认取发布提交，首轮分析前取 HEAD"
    )
    cmd.add_argument("--branch", help="SonarQube 分支，主分支可省略")
    cmd.add_argument("--mode", choices=["mqr", "standard"], default="mqr")
    cmd.add_argument(
        "--projects-dir",
        type=Path,
        default=projects_root(),
        help="与 reader serve 相同的项目目录，默认为 .reader/projects",
    )
    args = cmd.parse_args(argv)
    require(
        all(
            re.fullmatch(r"[a-z0-9][a-z0-9-]{0,80}", i)
            for i in (args.project, args.repo)
        ),
        "无效的项目或仓库 ID",
    )
    home = args.projects_dir / args.project
    conf = saved(home / "project.json")
    require(any(r["id"] == args.repo for r in conf["repos"]), "未配置此仓库")
    publication = home / "published.json"
    published = (
        saved(publication)["repos"].get(args.repo, {}) if publication.is_file() else {}
    )
    commit = Snapshot(
        home / "repos" / args.repo, args.rev or published.get("commit", "HEAD")
    ).commit
    if args.report:
        report = saved(args.report)
    else:
        require(args.key, "请提供 SonarQube 项目 --key")
        report = fetch_report(
            args.url,
            args.key,
            args.branch,
            args.mode,
            commit,
            os.environ.get("SONAR_TOKEN"),
        )
    require(
        isinstance(report, dict) and report.get("revision") == commit,
        "SonarQube 报告的 Git 提交与目标版本不匹配",
    )
    require(
        all(
            isinstance(report.get(k), str) and report[k]
            for k in ("project", "version", "analysis")
        )
        and isinstance(report.get("issues"), list)
        and isinstance(report.get("components"), dict),
        "SonarQube 导入文件缺少项目、分析标识、版本、组件映射或问题列表",
    )
    require(
        all(
            isinstance(i, dict)
            and all(
                isinstance(i.get(k), str)
                for k in ("key", "component", "rule", "message")
            )
            and isinstance(i.get("textRange") or {}, dict)
            and isinstance(i.get("impacts", []), list)
            and all(
                isinstance(impact, dict) and isinstance(impact.get("severity", ""), str)
                for impact in i.get("impacts", [])
            )
            and isinstance(i.get("severity", ""), str)
            for i in report["issues"]
        )
        and all(isinstance(v, str) for v in report["components"].values()),
        "SonarQube 问题格式无效",
    )
    atomic(home / "sonar" / args.repo / (commit + ".json"), json_bytes(report))
    print(
        f"已保存 {len(report['issues'])} 条 SonarQube 问题，Git {commit[:8]}。在代码异味页运行「从首批重新分析」。"
    )
