# 架构阅读器 · Architecture Reader

从一个 Git 提交生成可离线打开的架构阅读器。先在 C1 看系统服务谁，在 C2 看它如何部署，再从 C3 的业务组件进入 C4 的包、文件和具体导入语句。代码城市提供另一条入口，可以选楼栋，也可以用分区和文件列表定位同一个包。解读里带有设计意图时，侧栏另有一组「设计意图」页面，按机制读这个系统为什么这样运转。

界面、命令行输出和模型解读使用简体中文。

## 特点

- **证据先于解读。** Python AST、TypeScript Compiler API 与 Go 只读静态提取建立静态导入与对象索引。模型的每一条职责判断都要引用宿主提供的证据 ID，并绑定到该提交的 Git blob 与行区间，校验不通过就不会发布。
- **模型只读。** 模型的一轮调用不带任何工具，源码只能通过宿主的只读查询获得。被分析的仓库内容是待分析的资料，不能指挥模型执行操作。
- **固定提交。** 每个视图对应一个确切的 Git 提交。源码、证据、扫描记录和模型解读都绑定在它上面，页面上可以逐条核对。
- **多仓项目。** 一个项目可以包含多个 Git 仓库，跨仓关系的两端都需要源码佐证。
- **代码异味。** Lizard、jscpd、SonarJS 和已有的 SonarQube 报告汇总为候选，由模型阅读源码后确认或驳回。
- **只在本机运行。** 服务只监听 `127.0.0.1`，凭证只保存在本机。
- **设计意图可选。** 解读文件可以带一层设计意图（可由人工基线提供，也可通过工作台或插件的九步有界流水线生成）：机制、横切规则和设计决策的每一句话都指向该提交的源码，经过确定性对账与宿主校验后与架构图一起发布。

## 环境要求

| 组件 | 版本 | 用途 |
| --- | --- | --- |
| Git | 任意近期版本 | 读取提交与克隆仓库 |
| Python | 3.12 或以上 | 索引、校验、项目工作台。运行时只使用标准库 |
| Node.js 与 npm | 20.19 或 22.13 及以上（ESLint 10 的要求，已在 Node.js 24 验证） | TypeScript 编译器、jscpd、SonarJS、Claude Agent SDK |
| Ollama | 可选，需支持 `--think`、`--hidethinking`、`--nowordwrap`（已在 0.40.6 验证） | 仅命令行 `analyze` 使用 |

服务依赖 `fcntl` 文件锁，支持 macOS 与 Linux。

## 安装

```sh
git clone https://github.com/LENSHOOD/architecture-reader.git
cd architecture-reader
npm ci
./reader --version
```

不需要全局安装，npm 依赖只放在仓库目录的 `node_modules/`。`reader` 是启动脚本，会自动选择 Python 3.12 及以上的解释器，也可以用 `ARCHREADER_PYTHON` 指定。

## 五分钟看懂一个仓库

```sh
repo=/path/to/repository
rev=$(git -C "$repo" rev-parse HEAD)
./reader build --repo "$repo" --rev "$rev" --out .reader/architecture.html
open .reader/architecture.html      # Linux 使用 xdg-open
```

`build` 输出单个 HTML，可以离线阅读或直接分享。此时已经能看物理包依赖和代码城市；还没有语义解读的层级显示「等待 Agent 解读」。

`--repo` 可以是本机仓库的路径，`--rev` 可以取分支、标签或 SHA。

## 项目工作台

```sh
./reader serve --seed-repo "$repo"
```

打开 <http://127.0.0.1:4310/architecture-reader/projects/>。`--seed-repo` 是可选项：工作区里还没有这个仓库时，把它加入为一个项目，并立即发布一份物理视图，不需要调用模型。

工作区只有一个项目时，<http://127.0.0.1:4310/architecture-reader/> 会跳到该项目的地址；有多个项目时进入项目列表。

`--site DIR` 可以在阅读器之外同时托管一个静态站点目录。这些页面与阅读器同源，可以调用阅读器的接口，只应托管你信任的页面。

- **新建项目。** 添加多个 Git 地址或本机仓库的绝对路径，分别选择分支。「保存并克隆」把副本放进 `.reader/projects/<项目 ID>/repos/<仓库 ID>/`。项目记录和发布快照在服务重启后保留。
- **开始分析。** 服务获取各仓库配置分支的提交，建立 Python、TypeScript、JavaScript 和 Go 的静态导入与对象索引，再由模型生成系统架构和目录职责。项目页显示任务进度，整批校验通过后自动展示新的项目图。跨仓关系可以分别查看两端的 Git 提交、文件和行号。
- **生成设计意图。** 在仓库行的「生成 / 更新设计意图」或阅读器的「更新架构」对话框启动九步有界流水线：先确定性提取文档、导航、页面、CLI、路由、SQL 写入、迁移脚本与可选 Git 热点，再按单条机制有界追踪、归纳概念组件、合成全局表图并做确定性对账。可填写读者关注点（`focus`）决定机制生成先后，不影响全量功能清点。每完成一个阶段或一条机制即保存进度到 `drafts/`，超时后只重跑未完成的机制；也可以对已发布的单条机制单独重跑。
- **中断后继续。** 每一步解读完成、每次模型调用返回后都会保存进度。任务因模型超时、服务重启等原因中断时，项目页列出每个仓库已完成的步骤和停在哪里：「继续分析」从中断处接着做，不重复已完成的步骤；「重新开始」丢弃这些进度，从头解读。配置分支已有新提交时，继续分析仍先完成原来那次提交，发布后再分析一次即可跟上新提交。
- **更新架构。** 在仓库页选择整个项目、当前仓库或选中目录，也可以固定在当前提交重新归纳架构拓扑。留有未完成的分析时，对话框会说明这次更新先从中断处继续。
- **架构问答。** 随视图传入组件、包或文件，支持连续追问。每条回答的引用都可以展开，核对它在本轮读取的源码。
- **代码异味。** 目录热点图、排行和清单共用筛选条件。扫描命中的候选由模型确认或驳回，已确认的发现附带修改影响与重构建议。「复核全部剩余候选」在后台分批进行，中断后可以接续。
- **Agent 执行记录。** 分析和问答过程中，查看模型已经输出的组件、关系、成员归类，以及宿主执行的查询和校验结果。

### 数据位置

| 内容 | 位置 |
| --- | --- |
| 项目、Git 副本、快照、扫描缓存、执行记录 | `.reader/projects/`，可用 `--projects-dir` 或 `ARCHREADER_PROJECTS_DIR` 修改 |
| 自定义模型凭证 | `~/.config/architecture-reader/relay.json`，权限 `0600` |
| 代码异味扫描用的 Python 环境 | `.reader/scanners/`，见下文安装步骤 |
| 未完成的分析 | `.reader/projects/<项目 ID>/drafts/`，发布后删除 |

每个仓库保留最近的 10 个快照版本，发布新版本时清理更早的，当前发布的版本始终保留。`ARCHREADER_KEEP_SNAPSHOTS` 可以改这个数量，设为 `0` 则全部保留。指向已清理版本的链接不再可用。

## 模型设置

「模型设置」支持两种来源。

- **沿用本机 Claude Code 配置。** 读取 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` 或 `ANTHROPIC_API_KEY`，可以为阅读器单独指定模型。
- **自定义中转站。** 填写兼容 Anthropic Messages API 的 Base URL、模型 ID 和密钥。

先点「保存配置」，再点「测试已保存配置」。

单次模型调用默认限时 180 秒。任何一次调用遇到限流、超时或上游暂不可用时都会自动重试，默认 3 次，每次等待更久；重试用尽后任务失败，已完成的进度保留，可以继续分析。重试是把同一条请求原样再发一次，超时的请求可能再次超时、再次计费，所以超时频繁时应先调大 `ARCHREADER_MODEL_TIMEOUT`（秒，30 到 3600），而不是依靠重试。重试次数用 `ARCHREADER_MODEL_RETRIES`（0 到 10）调整。

选择的中转站会收到分析所需的源码片段。分析私有仓库前，请确认这个中转站可以接收它的代码。浏览器只收到配置状态，不接收密钥。

## 在 Claude Code 中使用

在另一个终端启动带插件的 Claude Code 会话。

```sh
claude --plugin-dir ./plugin
```

- `/arch-reader:status` 列出项目、仓库 ID 和最近一次任务的状态。
- `/arch-reader:update <项目>` 更新整个项目；加上仓库 ID 或目录可以缩小范围。
- `/arch-reader:update <项目> <仓库 ID> --smells all` 复核全部剩余的异味候选，中断后重复同一条命令即可接续。
- `/arch-reader:update <项目> <仓库 ID> --intent`（可选 `--focus "关注点"`）为仓库生成或继续设计意图；`--mechanism <机制 ID>` 仅重跑单条机制并刷新对账。

插件与页面共用同一个作业队列、模型配置和源码校验流程。更新会调用模型，因此该命令只由用户发起。

## 用本地模型解读（命令行）

命令行 `analyze` 使用本机 `127.0.0.1:11434` 上的 Ollama。先用 `ollama list` 确认模型名。

```sh
repo=/path/to/repository
rev=$(git -C "$repo" rev-parse HEAD)
./reader analyze --repo "$repo" --rev "$rev" --model qwen3.5:4b-q4_K_M \
  --system --room . --out .reader/analysis.json
./reader build --repo "$repo" --rev "$rev" --analysis .reader/analysis.json \
  --out .reader/architecture.html
```

`--system` 生成 C1–C3 和有配置依据的交付说明。`--room` 可以重复，`.` 表示仓库根目录。在已有分析上增补目录时，让 `--analysis` 与 `--out` 指向同一份文件：

```sh
./reader analyze --repo "$repo" --rev "$rev" --model qwen3.5:4b-q4_K_M \
  --analysis .reader/analysis.json --room src/orders --out .reader/analysis.json
```

模型可以按符号名或依赖方向检索，再读取源码或部署清单。大目录分批归类，证据不足的成员进入「待复核」。可以直接修订分析 JSON 中的职责、理由与引用。构建时会核对提交、文件 blob、行范围以及组件与包的映射，校验通过后原子替换输出文件。

## 多语言代码异味扫描

工作台的异味扫描需要扫描工具。首次使用时安装：

```sh
python3 -m venv .reader/scanners
.reader/scanners/bin/python -m pip install -r scanners/requirements.txt
```

| 来源 | 送给模型的证据 | 覆盖范围 |
| --- | --- | --- |
| [Lizard](https://github.com/terryyin/lizard) | 圈复杂度、有效代码行数与参数计数，含函数和行范围 | Python、JS/TS、Java、Go、C/C++、C#、PHP、Ruby、Swift、Kotlin、Rust 等。不同语言的解析精度有差异。 |
| [jscpd](https://github.com/kucherenko/jscpd) | 两处重复片段的路径、行范围、token 数 | 多语言分词，本地门槛为至少 70 个 token 和 8 行。 |
| [SonarJS](https://github.com/SonarSource/SonarJS/blob/master/packages/analysis/src/jsts/rules/README.md) | S3776 认知复杂度、S1871 重复分支、S3358 嵌套条件表达式 | 在 JS/TS 源码上用独立的 ESLint 配置运行这三条规则。 |
| [SonarQube](https://docs.sonarsource.com/sonarqube-community-build/analyzing-source-code/languages/overview) | 团队质量规则、issue key、严重度及原始行号 | 从团队已有分析导入，支持 MQR 的 `MAINTAINABILITY` 和标准模式的 `CODE_SMELL`。 |

源码清单识别 29 种语言，C4 的静态导入与对象索引目前覆盖 Python、JS/TS 与 Go（另为 Rust、Java 提取只读声明供意图层对账）。其他语言可以查看源码、规模和异味。扫描在临时目录从 Git blob 解出源码，不执行目标仓库里的构建脚本或 ESLint 配置。每个工具独立记录跳过、失败及未安装状态。Git 可以同时保存仅大小写不同的两个路径，扫描工具却只能看到一种拼写：只扫描先出现的一种，其余计入各工具的跳过原因。

### 接入团队 SonarQube

为仓库所在的 SonarQube 实例准备有项目浏览权的 token，放入本机 `SONAR_TOKEN` 环境变量。`--project` 和 `--repo` 使用工作台里的 ID，`--key` 使用 SonarQube 项目 key。主分支可省略 `--branch`。

```sh
./reader import-sonar --project orders-platform --repo checkout-service \
  --url https://sonar.example.org --key TEAM_PROJECT --mode mqr
```

标准模式使用 `--mode standard`。读取接口会在分页前后核对分析 ID 及提交。Token 只用于向指定的 SonarQube 读取报告。

对于已经在 CI 中导出问题的团队，可以用 `--report /path/to/sonar.json` 替代 `--url` 与 `--key`。使用分析任务记录的完整 Git SHA，把所有分页展开为 `issues`，把组件键映射为相对于仓库根目录的路径：

```json
{
  "revision": "<CI 分析对应的完整 Git SHA>",
  "analysis": "<Sonar 分析 ID>", "project": "orders", "version": "<实例版本>",
  "components": {"orders:src/Order.java": "src/Order.java"},
  "issues": [{"key": "issue-id", "component": "orders:src/Order.java",
    "type": "CODE_SMELL", "rule": "java:S3776", "severity": "MAJOR",
    "message": "Refactor this method to reduce its Cognitive Complexity.",
    "textRange": {"startLine": 18, "endLine": 18}}]
}
```

## 对象关系索引与语义分组

C4 包内的对象视图使用发布阶段生成的 `objectIndex`。索引文件固定绑定一个 Git 提交，`refs` 保存对象到对象的类型标注、方法调用、属性读取和普通引用，`fields` 保存类字段证据。对象图只把类、类型、对象和模块放在画布上，函数与方法附着在对象详情中。

独立 HTML 把对象索引内嵌在页面里。项目工作台发布的快照把索引写入同目录的 `object-index-v1.json`，页面通过带版本参数的相对地址加载。索引缺失或加载失败时，页面回退到文件级导入推断，并在对象概览中显示状态。

对象分组优先使用模型生成的职责分组，没有语义分组的快照按包内物理目录分组。

## 独立核对事实

`query` 直接回答索引里的事实，不经过模型。

```sh
./reader query --repo "$repo" --rev "$rev" locate OrderService
./reader query --repo "$repo" --rev "$rev" incoming orders.service
./reader query --repo "$repo" --rev "$rev" outgoing orders.service
./reader query --repo "$repo" --rev "$rev" read src/orders/api/routes.py --line 12
```

- **导入索引**以能定位到仓库内文件的直接静态导入语句为单位。Python 支持普通包、相对导入和常见的 `src` 布局；TS/JS 支持相对路径、`@/` 别名和工作区清单声明的本地包；Go 解析 `go.mod` 模块路径与本地 `replace` 映射，提取包导入、结构体字段、方法与跨包引用，不执行 `go` 工具链。类型导入计入源码依赖。运行时调用顺序由 C3 的实现证据解释。解析失败或超出大小限制的文件可在快照面板查看。
- **城市指标**默认使用 NLOC，即源码非空行数，包含注释。
- **跳过的目录**：路径中带有 `node_modules`、`vendor`、`dist`、`build`、`test`、`tests`、`mocks`、`migrations` 等目录名的文件不进入索引。提交号旁的快照面板列出按目录名跳过的源码文件数。确属源码的目录可以在运行前用 `ARCHREADER_KEEP_DIRS=目录1,目录2` 保留。

## 为一个提交准备基线（可选）

如果你已经人工复核过某个提交的架构解读，可以把它保存为基线，阅读器在这个提交上直接沿用，不再调用模型。基线属于本地数据，不随仓库发布，格式见 [profiles/README.md](profiles/README.md)。

## 设计意图（可选）

架构图回答「由什么组成、谁依赖谁」。设计意图回答另一类问题：这个系统靠哪几个机制运转，每一步为什么这样做，哪些决定值得先知道。它不是从代码里量出来的，而是有人读代码、核对注释和文档之后写下的，所以放在解读文件里一个可选的 `intent` 段中，随基线或分析文件进入页面，和它引用的每一行源码一起绑定在同一个提交上。字段见 [profiles/README.md](profiles/README.md#intent设计意图可选)。

解读文件带有 `intent` 时，侧栏多出「设计意图」，共八页：

| 页面 | 读到什么 |
| --- | --- |
| ① 它是什么 | 系统服务谁、有哪些功能、主循环、名词表和结构块；导语、功能地图和名词表带着出处 |
| ② 全景图 | 组件在运行位上的位置。点框看卡片，从卡片进入这个组件的包与实体，或在全局图上看它的表 |
| ③ 包与实体 | 一个组件由哪些包、哪些实体组成；所有组件的表画在一张全局图上，可以拖动和缩放 |
| ④ 机制 | 一个机制从头到尾的步骤，每一步做什么、为什么；借来的步骤写明来自哪个机制 |
| ⑤ 横切概念 | 跨机制的规则按主题成组，可以按组件筛选，也可以看「规则 × 组件」矩阵 |
| ⑥ 设计决策 | 选了什么、放弃了什么，每条挂在它出现的那一步旁边 |
| ⑦ 代码 | 这一步经过的组件、包与实体，点一处出处直接打开到那一行 |
| ⑧ 校准 | 这张图可信到什么程度：数字、证据说明什么、哪里还没看、哪里可能不对 |

- **先核对再发布。** `intent` 的结构、每一条引用的组件、机制和步骤、每一处出处的文件与行号都在发布前校验。文件必须属于该提交，行号不能越界，也不能指向空行。校验不通过就不会发布，错误信息写明是意图层的哪一处。
- **出处绑定提交。** 页面里的每一处出处都从该提交的 Git blob 读出。在工作台里，还可以打开固定提交里的完整文件。
- **问答带着当前页面。** 在这些页面上提问时，模型会被告知读者在哪一页、选中了什么：机制和步骤、组件、规则主题、设计决策、表或表之间的关系，以及它们的出处。
- **有界流水线生成与续传。** 除人工复核的基线外，也可以在工作台或插件里运行 `intent` 任务自动生成（或运行 `mechanism` 任务仅重跑单条机制）：每完成一个阶段或一条机制就落盘 `drafts/`，超时后只续跑未完成的机制；步骤找不到理由时明确允许 `why` 留空，有理由则强制标注 `whySrc`（`comment` / `doc` / `code`）；并由确定性对账把静态依赖、清单覆盖、SQL 迁移回放和符号核对结果写入 ⑧ 校准页。常规 `project`/`system`/`room`/`smells` 任务在同一提交上原样保留已有的 `intent`；换到新提交后回到没有设计意图的样子。

## 安全与隐私

- 服务只监听 `127.0.0.1`，校验 `Host`、`Origin` 和浏览器声明的请求来源，本机其他端口上的页面也无法访问；写请求需要自定义请求头和 JSON 内容类型。
- 页面带内容安全策略，只允许运行页面自身的脚本。仓库内容和模型文字即使被解析成标记，也不能执行脚本、提交表单、改写地址或连接其他来源。
- 模型的一轮调用在独立临时目录中进行，不加载本机的 Claude Code 配置、插件或 MCP 服务器，也没有任何工具。
- 模型输出的每条引用都要通过宿主校验：证据 ID 必须来自本轮读取，文件 blob 与行区间必须属于目标提交。
- Git 调用禁用仓库钩子、子模块和外部协议助手；分支与提交号经过校验。
- 扫描工具只拿到从 Git blob 解出的源码副本。
- 密钥只保存在本机文件中，浏览器和执行记录里都不会出现。

## 目录结构

```
reader              启动脚本
archreader/         Python 包：索引、证据校验、模型交互、项目与作业、本机服务
web/                前端源文件，发布时内联进单个 HTML。reader.js 是状态、路由和装配，
                    *-view.js 是各个视图
plugin/             Claude Code 插件：技能、SDK 桥接、命令行控制脚本
scanners/           扫描工作进程（Lizard、SonarJS）及其依赖清单
tests/              Python 与 Node 测试，包括对拼接后页面脚本的检查
profiles/           可选基线的格式说明；基线本身是本地数据
```

## 开发与验证

```sh
python3 -B -m unittest discover -s tests
node --test tests/*.test.cjs
```

测试创建临时 Git 仓库，覆盖证据绑定、跨提交保护、包依赖聚合、模型输出校验、多仓发布和长任务接续，不需要模型或网络。

用阅读器分析它自己，可以快速确认整条离线流程：

```sh
./reader build --repo . --rev HEAD --out .reader/self.html
```

修改代码前请阅读 [AGENTS.md](AGENTS.md)，其中说明了安装、配置、给用户分析仓库的步骤，以及修改本仓库时需要保持的约束。

## 已知限制

- 静态导入索引覆盖 Python、JS/TS 与 Go。Java、Rust 等语言提供声明提取、源码浏览、规模与异味扫描，包级静态导入图尚未覆盖。
- 界面与模型输出为中文，提示词要求模型使用简体中文。
- 模型调用默认限时 180 秒，超时、限流后默认重试 3 次，都可以通过环境变量调整。重试发送的仍是同一条请求，大仓库上超时的调用往往再次超时、再次计费，需要调大 `ARCHREADER_MODEL_TIMEOUT`。
- 大仓库的 TypeScript 源码会一次性交给一个 Node 进程解析，内存占用较高。
- 设计意图（`intent`）的宿主校验与确定性对账核对结构、出处、迁移外键、清单覆盖与静态依赖，但文字判断是否准确仍依赖所选模型或人工复核。

## 致谢

实现过程中参考了 [CodeBoarding](https://github.com/CodeBoarding/CodeBoarding)、[CodeCharta](https://github.com/MaibornWolff/codecharta)、[LikeC4](https://github.com/likec4/likec4)、[Wirehouse](https://github.com/sardi-dev/wirehouse) 和 [ExplorViz](https://github.com/ExplorViz/deployment) 的思路，依赖平面图的房间、端口与连线导航方式来自 Wirehouse。

## 许可证

本仓库采用 [MIT 许可证](LICENSE)。
