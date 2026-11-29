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

`analysis.json` 与 `./reader analyze --out` 产出的文件同构（`schema`、`commit`、`name`、`model`、`evidence`、`packageAnalysis`）。`commit` 等于目标提交时，`./reader build` 与项目工作台直接使用这份解读，不再调用模型；其他提交照常从事实开始。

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

## 启用方式

- 目录下只有一个含 `analysis.json` 的基线时自动启用；有多个时不启用。
- 用 `ARCHREADER_PROFILE=<目录>` 指定基线，设为空值（`ARCHREADER_PROFILE=`）则全部停用。

```sh
ARCHREADER_PROFILE= ./reader build --repo . --rev HEAD --out .reader/generic.html
./reader build --repo . --rev HEAD --out .reader/with-baseline.html
```
