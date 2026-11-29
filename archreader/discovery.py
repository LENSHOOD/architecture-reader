"""Select sources by product documentation, implementation symbols and module boundaries."""

import re
from collections import Counter, defaultdict
from pathlib import PurePosixPath


def design_doc(path):
    p = PurePosixPath(path)
    return (
        p.suffix == ".md"
        and len(p.parts) <= 3
        and bool(
            re.search(
                r"architecture|lifecycle|execution-pipeline|request-flow|system-design|架构",
                p.name.lower(),
            )
        )
    )


def heading_excerpt(x, path):
    lines = x.snapshot.lines(path)
    if not lines:
        return None
    first = next(
        (
            i
            for i, line in enumerate(lines)
            if line.strip()
            and len(line.strip()) >= 24
            and not line.lstrip().startswith(
                ("#", "[", "<", "---", "```", "|", "kind:", "description:")
            )
        ),
        0,
    )
    return x.read(path, first + 1, 6)


def architecture_samples(x):
    # Prefer the repository's own description of a request over a ranking by directory size.
    paths = sorted(
        (p for p in x.documents if design_doc(p)),
        key=lambda p: (
            "architecture" not in p.lower(),
            p.count("/"),
            ".zh." not in p,
            len(p),
            p,
        ),
    )
    docs, seen = [], set()
    for p in paths:
        stem = re.sub(r"\.(?:zh(?:-cn)?|en)\.md$", ".md", p, flags=re.IGNORECASE)
        if stem not in seen:
            docs.append(p)
            seen.add(stem)
        if len(docs) >= 3:
            break
    guides, vocabulary = [], Counter()
    doc_paths = set()
    actions = {}
    for p in docs:
        lines = x.snapshot.lines(p)
        raw = "\n".join(lines)
        doc_paths.update(
            re.findall(r"(?:[.][.]/)?((?:packages|src|apps|backend)/[\w./-]+)", raw)
        )
        for action in re.findall(
            r"(?:<code>|`)([a-z][\w-]*/[a-z][\w/-]+)(?:</code>|`)|\b([a-z][a-zA-Z]{3,})\(",
            raw,
        ):
            term = action[0] or action[1]
            if term not in {
                "apply",
                "emit",
                "resolve",
                "Error",
                "dispose",
                "reject",
                "enter",
                "async",
            }:
                actions.setdefault(term, None)
        for token in re.findall(r"\b([a-zA-Z][a-zA-Z0-9_]{3,})\s*\(", raw):
            vocabulary[token.lower()] += 1
        if excerpt := heading_excerpt(x, p):
            guides.append(excerpt)
        anchors = [
            i
            for i, line in enumerate(lines)
            if re.search(
                r"sequenceDiagram|^## .*?(?:turn flow|request flow|轮次流程|请求流程|execution|执行管线)|(?:Driver|Agent)->>",
                line,
                re.IGNORECASE,
            )
        ]
        if anchors:
            guides.append(x.read(p, anchors[0] + 1, 32))
            if len(anchors) > 8:
                guides.append(x.read(p, anchors[len(anchors) // 2] + 1, 20))
    catalog = x.facts.get("workspacePackages", {})

    def family(p):
        parts = p.split("/")
        return "/".join(parts[:2]) if len(parts) > 2 else parts[0]

    incoming = Counter()
    for a, b, _ in x.facts["imports"]:
        if family(a) != family(b):
            incoming[b] += 1
    choices = []
    for p, (_, _, pkg, symbols) in x.files.items():
        if PurePosixPath(p).name.endswith(".config.ts") or not x.files[p][1]:
            continue
        matches = [
            (min(vocabulary[n.lower().split(".")[-1]], 8), first)
            for n, first, _, _ in symbols
        ]
        strength, first = max(matches, default=(0, 1))
        documented = any(
            p == hint or p.startswith(hint.rstrip("/") + "/")
            for hint in doc_paths
            if not hint.endswith(".md")
        )
        entry = PurePosixPath(p).stem in {
            "main",
            "index",
            "server",
            "app",
            "cli",
            "worker",
            "controller",
        }
        score = (
            8 * min(sum(v > 0 for v, _ in matches), 7)
            + 5 * documented
            + 3 * entry
            + min(incoming[pkg], 15)
        )
        choices.append(
            (
                -score,
                p.count("/"),
                p,
                first if strength else (symbols[0][1] if symbols else 1),
                pkg,
            )
        )
    # A call site in the driver and its implementation can live in different workspace packages.
    # Match concrete operations named in the repository's own design against implementation lines.
    action_terms = list(actions)[:100]
    receipts = []
    if action_terms:
        needles = re.compile(
            r"(?<![\w/-])(?:"
            + "|".join(re.escape(t) for t in action_terms)
            + r")(?![\w/-])"
        )
        for path, raw in x.snapshot.contents(list(x.files)):
            matches = {}
            for lineno, line in enumerate(raw.decode(errors="replace").splitlines(), 1):
                if line.lstrip().startswith(("//", "*", "/*", "#", "import ")):
                    continue
                for match in needles.finditer(line):
                    matches.setdefault(match[0], lineno)
            if matches:
                receipts.append((path, matches))
    covered = set()
    selected = {}
    for _ in range(10):
        if not receipts:
            break
        p, hits = max(
            receipts, key=lambda r: (len(r[1].keys() - covered), len(r[1]), -len(r[0]))
        )
        new = hits.keys() - covered
        if not new:
            break
        point = min(hits[t] for t in new)
        selected[x.files[p][2]] = x.read(p, point, 12)
        covered.update(hits)
        receipts = [(q, h) for q, h in receipts if x.files[q][2] not in selected]
    ordered = sorted(choices)
    counts = Counter(family(sample["path"]) for sample in selected.values())
    for limit in (1, 3):
        for _, _, p, first, pkg in ordered:
            kind = family(p)
            if pkg in selected or counts[kind] >= limit:
                continue
            selected[pkg] = x.read(p, first, 10)
            counts[kind] += 1
            if len(selected) >= (14 if limit == 1 else 26):
                break
    # In small repos keep coverage for each code area, including leaf functions.
    families = Counter(family(p) for p in catalog)
    return guides, list(selected.values()), dict(families.most_common(70))


def suggested_rooms(x, model):
    mapped = [
        x.facts["locations"][n["pkg"]]
        for n in model["nodes"].values()
        if n.get("pkg") in x.facts["locations"]
    ]
    children = defaultdict(set)
    for p in x.facts.get("workspacePackages", {}):
        parts = p.split("/")
        for i, name in enumerate(parts):
            children["/".join(parts[:i])].add(name)
    # Cover the workspace hub, high fan-out families, and the path from there to the C3 nodes.
    hubs = sorted(
        (p for p, kids in children.items() if p and len(kids) >= 5),
        key=lambda p: (p.count("/"), -len(children[p]), p),
    )
    relevant = [p for p in hubs if any(d == p or d.startswith(p + "/") for d in mapped)]
    roots = list(dict.fromkeys(["", *hubs[:4], *relevant, *mapped]))
    return [p for p in roots if not p or any(f.startswith(p + "/") for f in x.files)]
