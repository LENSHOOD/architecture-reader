import argparse
import json
import subprocess
import sys
from pathlib import Path, PurePosixPath

from . import VERSION
from .agent import Explorer, run_analysis
from .index import compiler
from .publication import load_analysis, materialize, publish
from .store import ReaderError, Snapshot, atomic, explain, json_bytes


def main():
    if sys.argv[1:2] == ["import-sonar"]:
        from .sonar_import import main as import_sonar
        return import_sonar(sys.argv[2:])
    if sys.argv[1:2] == ["serve"]:
        from .server import main as serve
        return serve(sys.argv[2:])
    parser = argparse.ArgumentParser(
        prog="reader",
        description="从本地 Git 提交生成离线架构阅读器",
        epilog=(
            "另有 serve（本机项目工作台）与 import-sonar（导入 SonarQube 报告），"
            "分别运行 reader serve --help、reader import-sonar --help 查看。"
        ),
    )
    parser.add_argument(
        "--version", action="version", version=f"architecture-reader {VERSION}"
    )
    commands = parser.add_subparsers(dest="command", required=True)
    for name, help_text in [
        ("build", "校验源码证据并生成独立 HTML"),
        ("analyze", "让本地模型解读系统或指定目录"),
        ("query", "检索符号、依赖与固定版本源码"),
    ]:
        cmd = commands.add_parser(name, help=help_text)
        cmd.add_argument("--repo", required=True, type=Path, help="目标 Git 仓库")
        cmd.add_argument("--rev", default="HEAD", help="提交、标签或分支，默认 HEAD")
        if name != "query":
            cmd.add_argument(
                "--analysis", type=Path, help="使用或增补同一提交的解读 JSON"
            )
            cmd.add_argument("--out", required=True, type=Path, help="输出文件")
        if name == "analyze":
            cmd.add_argument("--model", required=True, help="已安装的 Ollama 模型名")
            cmd.add_argument(
                "--room",
                action="append",
                default=[],
                help="解读指定的仓库相对目录，可以重复。用 . 表示整仓根目录",
            )
            cmd.add_argument(
                "--system",
                action="store_true",
                help="同时解读 C1–C3。省略 --room 时自动开启",
            )
        if name == "query":
            cmd.add_argument("op", choices=["locate", "read", "incoming", "outgoing"])
            cmd.add_argument("value")
            cmd.add_argument("--line", type=int, default=1)
    args = parser.parse_args()
    snap = Snapshot(args.repo, args.rev)
    analysis, baseline = load_analysis(snap, getattr(args, "analysis", None))
    facts = compiler(snap, baseline)
    if args.command == "query":
        answer = Explorer(snap, facts).query(args.op, args.value, args.line)
        print(
            json.dumps(
                {"commit": snap.commit, "results": answer}, ensure_ascii=False, indent=2
            )
        )
        return
    if args.command == "analyze":
        scopes = [None] if args.system or not args.room else []
        for name in args.room:
            path = PurePosixPath(name)
            if path.is_absolute() or ".." in path.parts:
                raise ReaderError("--room 需使用仓库内的相对目录")
            room = path.as_posix() if path.parts else ""
            if room not in scopes:
                scopes.append(room)
        for scope in scopes:
            print(
                "解读 " + ("系统架构" if scope is None else scope or "仓库根目录"),
                file=sys.stderr,
                flush=True,
            )
            analysis = run_analysis(snap, facts, analysis, args.model, scope)
        materialize(snap, facts, analysis)
        atomic(args.out, json_bytes(analysis) + b"\n")
    else:
        publish(materialize(snap, facts, analysis), args.out)
    print(
        f"{args.out.resolve()} · Git {snap.commit[:8]} · {len(facts['statements']):,} 处直接导入 · {len(analysis['evidence'])} 条源码证据"
    )


if __name__ == "__main__":
    try:
        main()
    except (
        ReaderError,
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
        OSError,
        subprocess.SubprocessError,
    ) as exc:
        sys.exit(f"架构阅读器：{explain(exc)}")
