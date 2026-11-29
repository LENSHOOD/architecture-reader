"""Public result summaries for lookups against the fixed repository snapshot."""


def location(sample):
    first = sample["first"]
    return f"{sample['path']} · L{first}–{first + len(sample['lines']) - 1}"


def lookup_summary(op, result):
    if op == "read":
        return location(result)
    if op == "locate":
        examples = [f"{r['symbol']} · {r['path']}:{r['line']}" for r in result[:5]]
    elif op == "files":
        examples = result[:5]
    else:
        examples = [
            f"{r['from']} → {r['to']} · {r['count']} 处导入" for r in result[:5]
        ]
    return "\n".join([f"返回 {len(result)} 项", *examples])


def run_lookup(explorer, rid, op, value, line, notify, origin, limit=None):
    name = f"{op}({value}{', L' + str(line) if op == 'read' else ''})"
    notify("tool", f"{origin} · {name}", f"{rid} @ {explorer.snapshot.commit[:8]}")
    try:
        result = explorer.query(op, value, line)
    except (ValueError, KeyError, TypeError):
        notify("tool-error", f"{op} 查询失败", "请核对固定提交中的路径、符号或行号。")
        raise
    if limit is not None and isinstance(result, list):
        result = result[:limit]
    notify("result", f"{op} 查询结果", lookup_summary(op, result))
    return result
