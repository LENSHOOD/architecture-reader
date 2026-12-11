#!/usr/bin/env python3
"""Claude Code and the web UI use the same project API and verified publication path."""

import argparse
import json
import os
import sys
import time
from urllib import error, request


def main():
    p = argparse.ArgumentParser()
    p.add_argument("action", choices=["status", "update"])
    p.add_argument("--project")
    p.add_argument("--repo")
    scope = p.add_mutually_exclusive_group()
    scope.add_argument("--room")
    scope.add_argument(
        "--smells",
        choices=["first", "next", "all"],
        help="复核首批、下一批或全部剩余异味候选",
    )
    scope.add_argument(
        "--intent",
        action="store_true",
        help="为指定仓库生成或更新设计意图（九步有界流水线）",
    )
    scope.add_argument(
        "--mechanism",
        help="固定在当前快照，仅重跑设计意图中的单条机制 ID",
    )
    p.add_argument(
        "--focus",
        help="读者关注点（仅用于 --intent 排生成优先级，不影响全量功能清点）",
    )
    p.add_argument("--wait", action="store_true")
    p.add_argument(
        "--restart",
        action="store_true",
        help="丢弃未完成的分析，从头解读；默认从中断处继续",
    )
    p.add_argument(
        "--port", type=int, default=int(os.getenv("ARCHREADER_PORT", "4310"))
    )
    args = p.parse_args()
    base = f"http://127.0.0.1:{args.port}/architecture-reader/api/projects"

    # The reader listens on loopback. Its requests must go there directly rather than
    # through a system or environment proxy, which cannot reach the user's own machine.
    opener = request.build_opener(request.ProxyHandler({}))

    def api(resource="", body=None):
        req = request.Request(
            base + resource,
            headers={"X-Architecture-Reader": "1", "Content-Type": "application/json"},
            data=json.dumps(body).encode() if body is not None else None,
        )
        try:
            with opener.open(req, timeout=15) as res:
                return json.load(res)
        except error.HTTPError as exc:
            sys.exit(json.load(exc).get("error", "请求失败"))
        except OSError:
            sys.exit("无法连接本机阅读器，请先运行 reader serve。")

    projects = api()
    matches = [
        x for x in projects if x["id"] == args.project or x["name"] == args.project
    ]
    if args.action == "status" and not args.project:
        print(
            json.dumps(
                [
                    {
                        "project": x["id"],
                        "name": x["name"],
                        "job": x["job"]["state"],
                        "repos": [r["id"] for r in x["repos"]],
                        "unfinished": [r["repo"] for r in x.get("unfinished", [])],
                        "intentUnfinished": [
                            r["repo"] for r in x.get("intentUnfinished", [])
                        ],
                    }
                    for x in projects
                ],
                ensure_ascii=False,
            )
        )
        return
    if len(matches) != 1:
        p.error("请指定唯一的 --project，可先用 status 列出项目")
    conf = matches[0]
    resource = "/" + conf["id"]
    if args.action == "status":
        print(json.dumps(conf, ensure_ascii=False, indent=2))
        return
    if (args.room is not None or args.smells or args.intent or args.mechanism) and not args.repo:
        p.error("目录、异味复核与设计意图任务需要 --repo")
    if args.focus and not args.intent:
        p.error("--focus 只能与 --intent 一起使用")
    kind = (
        {"first": "smells", "next": "smells-more", "all": "smells-all"}[args.smells]
        if args.smells
        else "intent"
        if args.intent
        else "mechanism"
        if args.mechanism
        else "room"
        if args.room is not None
        else "system"
        if args.repo
        else "project"
    )
    body = {
        "kind": kind,
        "repo": args.repo,
        "version": conf["published"]["repos"].get(args.repo, {}).get("version"),
        "room": "" if args.room == "." else args.room,
        "resume": not args.restart,
    }
    if args.focus:
        body["focus"] = args.focus
    if args.mechanism:
        body["mechanism"] = args.mechanism
    job = api(resource + "/jobs", body)
    print(job["id"], job["message"], flush=True)
    if args.wait:
        while job["state"] in ("queued", "running"):
            time.sleep(2)
            current = api(resource + "/job")
            if current["id"] != job["id"]:
                sys.exit("任务状态已被下一次运行替代。")
            if current["message"] != job["message"]:
                print(current["message"], flush=True)
            job = current
        if job["state"] != "done":
            sys.exit(1)


if __name__ == "__main__":
    main()
