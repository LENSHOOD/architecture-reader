# Curated baselines（本地数据，不入库）

阅读器默认对任何仓库都从物理事实出发。`profiles/` 用于一种可选情况：你已经**人工复核过**某个仓库在某个提交上的架构解读，希望阅读器在这个提交上直接沿用它。

基线属于本地数据，可能包含私有仓库的目录、职责和证据位置。`profiles/*` 已被 `.gitignore` 忽略，本目录只发布这份格式说明。

## 目录结构

```
profiles/
└── <任意名称>/
    ├── analysis.json     # 必需：复核过的解读，`commit` 指向它所属的完整 Git SHA
    ├── metrics.json.gz   # 可选：{ "相对路径": 行数 }，用于替换内置的 NLOC
    └── layout.json       # 可选：这一类仓库的分层布局
```

`analysis.json` 与 `./reader analyze --out` 产出的文件同构（`schema`、`commit`、`name`、`model`、`evidence`、`packageAnalysis`，以及可选的 `intent`）。`commit` 等于目标提交时，`./reader build` 与项目工作台直接使用这份解读，不再调用模型；其他提交照常从事实开始。

## layout.json

| 字段 | 含义 |
| --- | --- |
| `id` | 布局名称，出现在快照的 `layout` 字段中 |
| `markers` | 全部存在的文件路径。目标提交缺少任一项时回退到通用布局 |
| `backend` | 后端根目录，解析 Python 导入时作为包根 |
| `entry` | 后端入口文件，单独成为一个包 |
| `layers` | 后端根目录下纳入索引的层级目录 |
| `frontend` | 前端源码根目录，其下 `<领域>/<功能>` 目录成为一个包 |
| `sampleSymbols` | 可选。这些符号把完整声明文本送给模型 |

示例：

```json
{
  "id": "platform",
  "markers": ["backend/AGENTS.md", "web/src/main.tsx"],
  "backend": "backend",
  "entry": "backend/main.py",
  "layers": ["domain", "application", "adapters"],
  "frontend": "web/src",
  "sampleSymbols": []
}
```

## intent（设计意图，可选）

`analysis.json` 顶层可以带一个 `intent` 对象，描述代码量不出来的那一层：系统靠哪些机制运转、每一步为什么这样做、做过哪些决定。发布前由宿主逐项校验，校验不过就不发布。它和解读的其余部分一样只属于 `commit` 指向的那个提交。

出处统一写成 `{"p": "仓库内的相对路径", "l": 行号}`，可以再带 `"sym": "符号或一句话说明"`。路径必须属于该提交，行号不能越界，也不能指向空行。

| 字段 | 必需 | 内容 |
| --- | --- | --- |
| `canvas` | 是 | `{w, h}`，全景图的画布尺寸 |
| `loci` | 是 | 运行位：`id`、`name`、位置 `box {x, y, w, h}` |
| `concepts` | 是 | 组件：`id`、`name`、`role`（`core`、`support`、`external`）、`roleWhy`、所在的 `locus`、`job`、`box`。可选 `decides`、`owns`、`alias`、`size`，以及前门 `parts`（`name`、`door`、`l`、`sym`） |
| `mechanisms` | 是 | 机制：`id`、`title`、`question`、`steps`。一步有 `n`、`title`、`from`/`to` 或 `focus`、`does`、`why`、`whySrc`（`comment`、`doc`、`code`）和 `evidence`；`branch: true` 表示岔路。`reuse` 借用另一个机制的步骤：`{m, n, after}` |
| `mechGroups` | 是 | 机制分组 `id`、`name`、`ms`。每个机制恰好属于一个分组 |
| `inside` | 否 | 以组件 ID 为键：`pk`（包）、`ents`（实体：`id`、`name`、`kind`、`at`、`fields`、`note`）、`rels`（`a`、`b`、`t`） |
| `graph` | 否 | 全局表图：`tables`（`name`、`owner`、`at`）与 `rels`（`a`、`b`、`t`、`fk`，以及 `at` 或 `ev`） |
| `crosscut` | 否 | 横切规则 `topics`：`id`、`title`、`question`、`items`（`t`、守卫它的组件 `where`、`ev`、所在的步骤 `at`） |
| `decisions` | 否 | 设计决策 `list`：`id`、`t`、`alt`、挂在哪些步骤 `at`、`ev`、`why`、`src` |
| `intro` | 否 | 首页：`title`、`lede`、`map`、`loops`、`more`、`vocab`、`blocks`、`about` |
| `features` | 否 | 功能清单：`classes`、`sources`、`rows` |
| `overview` | 否 | 全景图的说明 `note` |
| `roles`、`conf` | 否 | 给角色和证据来源换一个名字 |
| `calibrate` | 否 | 校准页：`open`、`wrong`、`drift`、`reflexion` 各自的条目 |

最小的 `intent` 只有前五项。缺的部分在页面上写明「还没有整理出」，不会用占位内容补上。带出处的例子：

```json
{
  "canvas": {"w": 600, "h": 300},
  "loci": [{"id": "desk", "name": "柜台", "x": 20, "y": 20, "w": 560, "h": 260}],
  "concepts": [
    {"id": "till", "name": "收银台", "role": "core", "locus": "desk",
     "job": "收钱并记一笔。", "roleWhy": "唯一的业务落点。",
     "box": {"x": 200, "y": 100, "w": 200, "h": 100}}
  ],
  "mechGroups": [{"id": "main", "name": "主干", "ms": ["sell"]}],
  "mechanisms": [
    {"id": "sell", "title": "卖一件", "question": "一件商品怎样卖出去？",
     "steps": [{"n": 1, "focus": ["till"], "title": "收银台记下这一笔", "does": "写一行。",
                "evidence": [{"p": "ui/orders.ts", "l": 1, "sym": "submitOrder"}]}]}
  ]
}
```

工作台同样读基线：`commit` 等于仓库当前提交时，第一次发布就带上设计意图，之后在这个提交上的常规分析任务（`project` / `system` / `room` / `smells`）原样保留它；也可以在工作台或插件里运行 `intent` / `mechanism` 任务为任意提交生成或更新设计意图。

## 启用方式

- 目录下只有一个含 `analysis.json` 的基线时自动启用；有多个时不启用。
- 用 `ARCHREADER_PROFILE=<目录>` 指定基线，设为空值（`ARCHREADER_PROFILE=`）则全部停用。

```sh
ARCHREADER_PROFILE= ./reader build --repo . --rev HEAD --out .reader/generic.html
./reader build --repo . --rev HEAD --out .reader/with-baseline.html
```
