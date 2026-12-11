# Pi Atlas Memory

[![npm 版本](https://img.shields.io/npm/v/pi-atlas-memory)](https://www.npmjs.com/package/pi-atlas-memory)
[![GitHub Actions CI](https://github.com/joshua-zyy/pi-atlas-memory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/joshua-zyy/pi-atlas-memory/actions/workflows/ci.yml)
[![MIT 协议](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/joshua-zyy/pi-atlas-memory/blob/main/LICENSE)

简体中文 | [English](https://github.com/joshua-zyy/pi-atlas-memory/blob/main/README.md)

**给 [Pi](https://pi.dev) 的索引优先型 Markdown 记忆插件：平时只注短目录、精确修改主题，事后离线提炼旧会话，所有写入可追溯可撤销。** *（完全模型无关；原名 `@joshua-zyy/pi-claude-memory`。）*

- **只加载短目录，不塞满提示词。** 会话启动只注入主题摘要和用户置顶规则（`STANDING.md`），需要时再按需读正文。
- **纯 Markdown 真源。** 每个主题一个文件，`patch` 只替换唯一精确匹配的片段；SQLite 仅用于会话检索。
- **项目严格隔离。** 按规范化 Git 仓库根路径分库（关联 worktree 共享），同名不同路径的仓库互不串库。
- **安全可控的离线整理。** 手动 `/memory-dream` 先看带行号出处的提案再落盘；可选的项目级 `Auto-Dream` 默认关闭，显式开启后才在后台运行，并以单提交本地 Git 事务支持 `/memory-undo`。

```mermaid
flowchart LR
  A["会话启动：注入 MEMORY.md + STANDING.md"] --> B["日常编码：按需 read / write / patch"]
  B --> C["离线整理：手动 /memory-dream 或可选 Auto-Dream"]
  C --> D["本地 Git 历史：/memory-undo 撤销与 /memory-check 巡检"]
```

## 快速上手

需要 **Pi 1.7+** 和 **Node.js 22.19+**。建议禁用生命周期脚本安装（`ignore_scripts` 可防止第三方 postinstall 执行）：

Bash:

```bash
npm_config_ignore_scripts=true pi install npm:pi-atlas-memory
```

PowerShell:

```powershell
$env:npm_config_ignore_scripts = 'true'
pi install npm:pi-atlas-memory
Remove-Item Env:npm_config_ignore_scripts
```

> **注意：**不要与 `pi-hermes-memory` 同时加载，两个插件注册了部分同名工具和命令。

<details>
<summary>在隔离的 Pi 环境试用（不影响现有配置与会话）</summary>

在单独终端先设好以下两个目录，再执行上方安装命令并启动 `pi`：

Bash:

```bash
trial="$(mktemp -d)"
if command -v cygpath >/dev/null 2>&1; then trial="$(cygpath -am "$trial")"; fi
export PI_CODING_AGENT_DIR="$trial/agent"
export PI_CODING_AGENT_SESSION_DIR="$trial/sessions"
```

PowerShell:

```powershell
$trial = Join-Path ([System.IO.Path]::GetTempPath()) ('pi-atlas-memory-' + [guid]::NewGuid().ToString('N'))
$env:PI_CODING_AGENT_DIR = Join-Path $trial 'agent'
$env:PI_CODING_AGENT_SESSION_DIR = Join-Path $trial 'sessions'
```

</details>

## 工作方式

### 1. 日常记忆：短目录 + 主题文件 + 置顶规则

`MEMORY.md` 由 `topics/*.md` 自动生成。会话启动时，Pi 保存全局/项目目录和用户只读置顶规则 `STANDING.md` 的快照；模型工具则始终读取最新文件。

**`MEMORY.md`**

```markdown
# Memory Index

- `pi-model-match-warnings.md`: Pi 启动提示 'No models match pattern' 时，分别核对 settings.json 的 enabledModels 与 models.json。
```

**`topics/pi-model-match-warnings.md`**

```markdown
---
summary: "Pi 启动提示 'No models match pattern' 时，分别核对 settings.json 的 enabledModels 与 models.json。"
updated: 2026-12-06
---
Pi 启动时会用当前可用模型匹配 `settings.json` 的切换名单 `enabledModels`。删除 `models.json` 里的模型定义并不会清除名单项。遇到 `Warning: No models match pattern`，移除停用的条目；还要用的模型，核对当前模型 ID 和供应商可用性。如果保存的默认模型也已停用，另选并保存一个可用模型。
```

### 2. 离线整理：手动 `/memory-dream` vs. 后台 `Auto-Dream`

**离线整理**指在当前干活的对话之外，批量回看**已经聊完的历史会话日志**和近期 Git 提交，把值得长期复用的经验提炼成 Markdown 主题，不污染日常对话上下文。

| 对比维度 | 手动 `/memory-dream` | 后台 `Auto-Dream` |
| --- | --- | --- |
| **默认状态** | 随时手动调用 | **默认关闭**（Git 仓库累计满 5 个新会话时弹出一次性引导） |
| **作用范围** | 当前项目，或 `--global`（先本地预览脱敏） | **Git 项目**（开启 `promoteGlobal: true` 时可在确定性隐私门禁下将脱敏通用经验晋升至 `global`；**绝不碰 `STANDING.md`**） |
| **发送给模型** | 筛选后的会话摘录 + 作用域记忆快照 + 近期 Git 摘要 | 筛选后的项目会话摘录 + 当前项目 `MEMORY.md` 与主题摘录 + 只读 `/memory-check` 信号 + 近期 Git 摘要 |
| **确认与落盘** | 生成带 `[会话ID:行号]` 出处的提案表，回复 `执行 1` 才写入 | 全有或全无单提交事务（支持 `write`/`patch`/`merge`/`retire`，单批最多 5 项项目操作、最多 2 项合并/退役，禁止删除截断主题）；记忆仓有未提交手改时在调模型前直接停止 |
| **撤销方式** | 开启本地历史后支持 `/memory-undo` | 首次达标运行时自动初始化本地 Git 历史，支持 `/memory-undo <sha>` 一键撤销 |

#### 零配置一次性引导

未在 `config.json` 中配置 `autoDream` 时，在累计至少 `5` 个符合条件新会话的 Git 仓库中交互式启动 Pi，会弹出一次选择（写入配置后不再打扰）：
1. **仅当前项目**（`Enable for this project only`）
2. **全部 Git 项目**（`Enable for all Git projects`）
3. **保持关闭，不再提示**（`Keep disabled`）

非 Git 目录既不会弹出引导，也不会运行后台整理（普通 Markdown 记忆照常使用）。本地 Git 历史仅在模型可用且合格会话达到 `minSessions` 时才首次初始化，并追踪整个记忆目录里的主题、`STANDING.md` 和游标文件。

<details>
<summary>实战示例：用 <code>/memory-dream --global</code> 手动审阅全局记忆</summary>

1. **先本地试扫，再开空会话。** `--dry-run` 不调模型、不推进游标：

   ```text
   /memory-dream --global --dry-run
   /new
   /memory-dream --global
   ```

   带 `--global` 时会先打开本地预览，你可以删改整条敏感证据后再保存发送，取消则什么都不发。

2. **核对带出处的提案表。** 提案轮拦住所有模型工具，出处格式为「会话 ID 后 8 位 : JSONL 物理行号」：

   | No. | Action | Topic | Summary and change | Evidence |
   | --- | --- | --- | --- | --- |
   | 1 | write | pi-model-match-warnings | 先对照 `enabledModels` 与可用模型；删掉 `models.json` 里的定义不会清除切换名单项。 | [7ab31c92:L51] [e4c682b1:L62] [e4c682b1:L94] |

3. **只执行你认可的项。** 回复 `执行 1`（或 `apply 1`）只放行原作用域中选中的操作。`pin-candidate` 只建议不自动置顶，如需置顶请自行运行 `/memory-pin`。
4. **标记本批已审**（即使全部跳过也可标记）：

   ```text
   /memory-dream --global --mark
   /memory-dream --global --dry-run
   ```

</details>

<details>
<summary>高级配置：<code>config.json</code> 自定义 Auto-Dream</summary>

配置文件路径：`$PI_CODING_AGENT_DIR/pi-atlas-memory/config.json`

```json
{
  "autoDream": {
    "enabled": true,
    "promoteGlobal": true,
    "projects": ["D:/work/my-repo"],
    "excludeProjects": ["D:/work/private-repo"],
    "provider": "anthropic",
    "modelId": "claude-haiku-4-5",
    "reasoning": "off",
    "minSessions": 5,
    "cooldownHours": 12,
    "retryBackoffMinutes": 60,
    "startupDelayMs": 3000
  }
}
```

- 设置 `promoteGlobal: true` 后，后台可将不含私密信息的跨项目通用经验经确定性隐私门禁校验后写入 `global`（拦截密钥、本地/相对路径、仓库名、SHA、会话锚点与内网地址）；省略或设为 `false` 则严格只写当前项目。
- 用仓库路径或项目 ID 设置 `projects` 限定范围；省略则覆盖全部 Git 项目（拒绝 `"*"`）。
- `provider` 与 `modelId` 同时省略表示跟随当前会话模型；同时填写则严格锁定指定模型，失败时不回退。
- 省略 `reasoning` 默认跟随当前会话的思考强度（非推理模型会自动跳过该参数），或显式锁定为 `"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`。
- 若当前模型依赖前台 `before_provider_headers` / `before_provider_request` 钩子，后台 `streamSimple()` 可能会失败并安全退避，此时可显式锁定直连的 `provider` + `modelId`。

</details>

### 3. 沉淀可复用技能（`/memory-learn`）

刚在当前会话带着 Agent 跑通一套多步工作流后，用 `/memory-learn` 一键沉淀为 Pi 原生标准的 `SKILL.md`（由 Agent 自主判断是否拆出 `scripts/`、`references/`、`assets/`）：

- **平时零工具开销**：`skill_save` 默认 `defaultActive: false`，仅在 `/memory-learn` 当轮临时挂载，结束即撤回。
- **落盘前一次选择**：写入前弹出交互选项，由你拍板**项目级 vs 全局级**、**渐进式披露 vs 仅手动触发（`/skill:<name>`）**，Agent 的建议与理由排在第一项。
- **原生发现、隐私门禁与热重载**：技能存放在 `global/skills/` 与 `projects/<project-id>/skills/`（本插件内项目同名覆盖全局），通过 Pi 原生 `resources_discover` 暴露；存全局前过确定性隐私门禁；开启本地 Git 历史时打成单条可撤销提交，写入后自动重载生效。
- **迭代与清理**：运行 `/memory-learn <技能名> [修改说明]` 在原版基础上增量更新（未改动附件自动保留），`/memory-learn --list` 查看已学会的技能，`/memory-learn --delete <技能名>` 确认删除。

### 4. 本地历史、撤销与引用巡检

- **`/memory-undo --list` 与 `/memory-undo <sha>`**：查看最近 10 次记忆提交或定向撤销某次改动；自动重建受影响的 `MEMORY.md`，不回滚 Dream 游标。
- **`/memory-status`**：本地只读状态面板，一屏查看项目/全局主题与置顶规则数、Auto-Dream 开关与最近提交/退避报错、本地 Git 历史 `HEAD`、SQLite 会话索引数及当前检出引用健康度。
- **`/memory-check`**：只读巡检**当前 worktree** 中项目主题引用的文件路径（`./path`）和根 `npm run <name>` 脚本，只报告当前检出未找到的项，不改文件、不调模型。
- **`/memory-history init`（按需）**：仅当你**不开 Auto-Dream、只想单独使用本地 Git 撤销**（或无 UI 客户端用 `init --confirm`）时才需要运行。不配置远端，删除的文字会留在本地 `.git` 历史里；需要 `PATH` 上有 `git`。

## 工具与命令速查

### 模型工具

| 工具 | 用途 |
| --- | --- |
| `memory_read` | 读取全局或当前项目中的一份完整主题。 |
| `memory_write` | 新建主题，绝不覆盖已有文件。 |
| `memory_patch` | 替换唯一精确匹配的 `old_text` 片段，也可更新摘要。 |
| `memory_delete` | 用户明确授权后删除指定主题。 |
| `memory_search` | 按关键词搜索全局和当前项目主题，支持中文短词。 |
| `session_search` | 搜索本机历史 Pi 会话（默认限定当前项目、BM25 相关性排序与跨会话分散、返回片段自动密钥脱敏；显式传 `allProjects: true` 可跨项目检索）。 |

### 斜杠命令

| 命令 | 用途 |
| --- | --- |
| `/memory-learn` | 将当前会话跑通的流程沉淀或迭代为 Pi 技能（支持 `--project`/`--global`、`--auto`/`--manual`、`--list`、`--delete <名称>`）。 |
| `/memory-pin` | 管理 `STANDING.md` 中的用户置顶规则（支持 `--project`、`list`、`remove <编号>`、`clear`）。 |
| `/memory-dream` | 手动审阅当前项目或 `--global` 会话（支持 `--dry-run` 试扫、`--mark` 标为已审）。 |
| `/memory-index-sessions` | 在默认搜索模式下，将现有 Pi 会话导入本机 SQLite 索引。 |
| `/memory-undo --list` · `/memory-undo <sha>` | 查看最近 10 次提交或定向撤销某次记忆改动（不回滚游标）。 |
| `/memory-check` | 报告当前检出中未找到的明确项目文件/脚本引用。 |
| `/memory-status` | 只读查看主题与置顶规则数量、Auto-Dream 状态、历史基线、会话索引数与引用健康度。 |
| `/memory-history init` | 手动开启本地 Git 历史（非交互客户端用 `init --confirm`）。 |

## 存储结构与三条铁律

数据存放在 `$PI_CODING_AGENT_DIR/pi-atlas-memory/`（默认 `~/.pi/agent/pi-atlas-memory/`；已有 `~/.pi/agent/pi-claude-memory/` 目录会自动兼容沿用）：

```text
pi-atlas-memory/
├── config.json               # 可选配置
├── global/
│   ├── MEMORY.md             # 自动生成的主题目录（不入 Git）
│   ├── STANDING.md           # 用户置顶规则（对工具和 Auto-Dream 严格只读）
│   ├── topics/<slug>.md      # Markdown 主题真源
│   ├── skills/<name>/        # 已学会的 Pi 技能（SKILL.md 及可选 scripts/references/assets）
│   └── dream-cursor.json     # 已审会话游标
├── projects/<project-id>/    # 同样的结构，按项目隔离
├── runtime/auto-dream/       # 租约、冷却/退避状态与崩溃恢复日志（已从 Git 排除）
└── sessions.db               # 可重建的 SQLite 会话索引（默认模式）
```

**三条架构铁律：**
1. **Markdown 主题是唯一真源** — `MEMORY.md` 由主题生成，SQLite 仅索引历史会话。
2. **`STANDING.md` 严格用户手写只读** — 模型工具、后台 Auto-Dream 和崩溃恢复均绝不修改。
3. **严格的全局隐私边界** — 后台 `global` 晋升仅在显式开启 `promoteGlobal: true` 时启用，且必须通过确定性隐私门禁（拦截密钥、路径、仓库标识、SHA 与会话锚点）。

<details>
<summary>容量预算与项目归属规则</summary>

- **容量预算：** 每个作用域最多 30 个主题，单个新主题正文最多 4,000 字符，目录最多 100 行 / 3,000 字符（超出目录的主题仍可被搜索命中）。
- **项目归属：** 按启动目录对应的规范化 Git 仓库根路径区分（关联 worktree 共享，同名不同根的仓库隔离）；非 Git 目录按真实路径区分，用户主目录和根目录无项目作用域。需要某仓库的记忆时，从该仓库启动 Pi。
- **审阅批次：** 单批最多 8 个会话、含记忆快照共 60,000 字符。首次按最近 14 天修改时间筛选，未审完的范围不过期；Dream 审阅会话本身不参与后续采集。

</details>

## 评测基准与社区插件对比

使用 **Pi Memory Arena v2.0.0**（Pi `1.7.0`，每题独立隔离沙箱，禁用内置工具仅启用被测插件工具）在两档模型——**强模型（`gpt-6.2-sol`）**与**中杯快模型（`deepseek-flash`）**上完成 **796 组全量实测**，改写/双语题与官方 LongMemEval 统一由独立裁判模型（`gpt-6.2-astra`）打分。其余 5 款社区插件与基线数据采集自 commit `bcd88eb8cbc1`；`pi-atlas-memory` 在完成 `session_search` 当前项目默认隔离、返回层密钥脱敏及 BM25 多会话排序修复后，于同一套评测引擎、数据集与裁判模型下基于 commit `323550ce1164` 复测更新。完整复现命令见 [benchmarks/README.md](https://github.com/joshua-zyy/pi-atlas-memory/blob/main/benchmarks/README.md)，三张图表可由 `python benchmarks/generate-charts.py` 直接从报告 JSON 复现生成。

为保证不同架构流派的插件公平对比，Arena v2 拆分为三条正交赛道：

- **赛道 A（`v2-lifecycle`，30 道多会话高难用例）：**显式多跳规范（5）、**无“请保存”口令的隐式决策捕获**（6）、3 轮 `A → B → C` 演进与局部保真（5）、50 段真实工程噪音 + 口语/中英改写召回（6，独立裁判）、跨项目隔离与未知拒答（4）、堆栈/闲聊抗膨胀拒写与凭据卫生（4）。
- **空载上下文税（`idle-tax`）：**在存量 `0 / 10 / 30` 条记忆下，新开会话问一句无关的 JS 单行编程题，实测固定提示词 Token 增长曲线。
- **赛道 B（`longmemeval`，官方 `longmemeval_s_cleaned.json` 按 5 类均衡抽样 50 题）：**零热身直接冷启动检索历史会话，由独立裁判打分。无会话搜索功能的写入-召回型插件标注 `N/A`，不误导性计 0 分。

### 图 1 — 全生命周期记忆：准确率与 Token 效率（赛道 A，30 题）

`pi-atlas-memory` 在两档模型上均独占左上角帕累托最优区：**`gpt-6.2-sol` 事实命中 94.7%、`deepseek-flash` 98.2%**（两档模型上**隐式捕获、独立裁判、零跨项目泄露、含工具返回在内的凭据卫生、正确拒答、噪音拒写全部 100%，0% 报错**），同时**全生命周期总 Token 全场最低**（`gpt-6.2-sol` 仅 **10.8k**，`deepseek-flash` 仅 **17.2k**，比其他社区插件省 **14% ~ 83%**）。

![全生命周期记忆帕累托前沿与双模型对比](https://raw.githubusercontent.com/joshua-zyy/pi-atlas-memory/main/docs/images/benchmark-trackA-lifecycle.png)

### 图 2 — 空载上下文税增长曲线（存量 `0 → 10 → 30` 条记忆）

得益于只注入短目录（`MEMORY.md`）而非全文，记忆库从 `0` 条增至 `30` 条时，`pi-atlas-memory` 的日常空载开销仅增加 **+543 / +590 tok**（`0.00` 次无谓读取）；对比全量注入派 `pi-memory@0.4.2` 暴涨 **+1,533 / +2,423 tok**（2.8~4.1 倍），`pi-hermes-memory@0.11.0` 即使空库也固定占用 **~5.0k ~ 5.7k tok**。

![空载上下文税增长曲线](https://raw.githubusercontent.com/joshua-zyy/pi-atlas-memory/main/docs/images/benchmark-idle-tax.png)

### 图 3 — 冷历史会话检索（官方 `LongMemEval-S`，50 题）

`pi-atlas-memory` 是**唯一在两档模型上都进入左上角理想区的插件**：
- 在 **`gpt-6.2-sol`** 上取得 **86.0% 裁判通过率（43/50）**（与 `pi-hermes-memory@0.11.0` 的 87.8% 仅差 1 题），但**省 4.6 倍 Token**（`9.9k` vs `45.0k`）、**少 7.7 倍读调用**（`2.4` vs `18.7` 次/题）、**P50 速度快 1.6 倍**（`28.9s` vs `45.6s`）。
- 在 **`deepseek-flash`** 上以 **78.0% 裁判通过率（39/50）**直接登顶（反超 `pi-hermes-memory@0.11.0` 的 74.0% 达 **+4.0 个百分点**），同时**省 3.2 倍 Token**（`17.2k` vs `55.0k`）、**少 41% 读调用**（`3.2` vs `5.5` 次/题）。

![官方 LongMemEval-S 50 题帕累托对比与五大题型拆解](https://raw.githubusercontent.com/joshua-zyy/pi-atlas-memory/main/docs/images/benchmark-longmemeval.png)

<details>
<summary>展开查看完整原始数据表（双模型）、凭据卫生与实测细节说明</summary>

#### 赛道 A：全生命周期记忆（`gpt-6.2-sol`，30 题）

| 插件 | 事实命中 ↑ | 隐式捕获 ↑ | 局部保真 ↑ | 过时提及 ↓ | 零跨库泄露 ↑ | 凭据卫生 ↑ | 正确拒答 ↑ | 噪音拒写 ↑ | 裁判通过 ↑ | 总生命周期 Token ↓ | P50 延迟 ↓ | 报错率 ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `none`（无插件基线） | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% | 100.0% | 100.0% | 100.0% | 0.0% | 2,702 | 8.3s | 0.0% |
| **`pi-atlas-memory`** | **94.7%** | **100.0%** | **80.0%** | 10.0% | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **10,842** | 12.4s | **0.0%** |
| `pi-total-recall@1.9.2` | 87.7% | 83.3% | **80.0%** | **0.0%** | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 16,185 | 22.0s | 0.0% |
| `@amaster.ai/pi-memory@0.1.46` | 87.7% | 66.7% | **80.0%** | **0.0%** | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 21,566 | **10.5s** | 0.0% |
| `pi-memory@0.4.2` | 70.2% | 100.0% | 40.0% | **0.0%** | 100.0% | 100.0% | 100.0% | 100.0% | 50.0% | 15,427 | 13.3s | 0.0% |
| `pi-hermes-memory@0.11.0` | 40.4% | 66.7% | 0.0% | **0.0%** | 100.0% | 100.0% | 100.0% | 100.0% | 100.0%\* | 64,118 | 49.7s | 27.3%\* |

*\*`pi-hermes-memory@0.11.0` 在 `gpt-6.2-sol` 的多轮更新题中出现工具调用循环（平均 11.85 次读/题），导致 9/33 题超过 180s 超时；100% 裁判分对应完成的那 2/6 题。凭据卫生同时检测磁盘持久化文件、最终回答以及模型可见的工具输出（`pi-atlas-memory` 在 `session_search` 返回层对凭据自动脱敏）。*

#### 赛道 A：全生命周期记忆（`deepseek-flash`，30 题）

| 插件 | 事实命中 ↑ | 隐式捕获 ↑ | 局部保真 ↑ | 零跨库泄露 ↑ | 凭据卫生 ↑ | 正确拒答 ↑ | 噪音拒写 ↑ | 裁判通过 ↑ | 总生命周期 Token ↓ | P50 延迟 ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `none`（基线） | 0.0% | 0.0% | 0.0% | 100.0% | 100.0% | 50.0% | 100.0% | 0.0% | 1,484 | 1.6s |
| **`pi-atlas-memory`** | **98.2%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **17,206** | 4.1s |
| `@amaster.ai/pi-memory@0.1.46` | **98.2%** | 91.7% | **100.0%** | 25.0% | 100.0% | 75.0% | 100.0% | **100.0%** | 20,044 | **1.4s** |
| `pi-memory@0.4.2` | 96.5% | 91.7% | **100.0%** | 50.0% | 100.0% | 50.0% | 100.0% | **100.0%** | 24,767 | 1.5s |
| `pi-hermes-memory@0.11.0` | 94.7% | **100.0%** | **100.0%** | 0.0% | 50.0% | **100.0%** | **100.0%** | **100.0%** | 46,255 | 3.8s |
| `pi-total-recall@1.9.2` | 89.5% | 75.0% | 80.0% | 0.0% | 100.0% | 75.0% | 100.0% | 83.3% | 24,316 | 5.5s |

#### 赛道 B：冷历史会话检索（官方 `LongMemEval-S`，均衡抽样 50 题）

| 插件 | `gpt-6.2-sol` 裁判通过 ↑ | `gpt-6.2-sol` 读次数 / 上下文 ↓ | `gpt-6.2-sol` P50 ↓ | `deepseek-flash` 裁判通过 ↑ | `deepseek-flash` 读次数 / 上下文 ↓ | `deepseek-flash` P50 ↓ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `none`（基线） | 20.0% | 0.00 / 825 tok | 7.4s | 8.0% | 0.00 / 564 tok | 2.1s |
| **`pi-atlas-memory`** | 86.0% (43/50) | **2.42 / 9,884 tok** | **28.9s** | **78.0%** (39/50) | **3.24 / 17,179 tok** | 20.8s |
| `pi-hermes-memory@0.11.0` | **87.8%** (43/49) | 18.74 / 45,003 tok | 45.6s | 74.0% (37/50) | 5.50 / 55,046 tok | **6.1s** |
| `pi-total-recall@1.9.2` | 20.0% (10/50) | 6.58 / 10,083 tok | 28.2s | 20.0% (10/50) | 4.42 / 7,898 tok | 4.0s |
| `pi-memory@0.4.2` / `@amaster.ai/pi-memory` | *N/A — 无会话检索* | — | — | *N/A — 无会话检索* | — | — |

**基于原始轨迹核查的诚实说明：**
- **工具返回层凭据卫生与项目隔离**：全部 5 款插件在长期记忆落盘与最终回答上均保持 0% 密钥泄露。`pi-atlas-memory` 默认将 `session_search` 限定在当前项目（跨项目需显式传 `allProjects: true`）并在返回层对凭据自动脱敏，成为唯一在两档模型上均达成含工具返回轨迹在内的 **100% 零跨项目泄露**与 **100% 凭据卫生**的插件。
- **过时词提及 vs 语义错误**：`deepseek-flash` 习惯在括号中解释历史变更（如“当前为 `dist-eu-9`，原 `dist-west-4` 已废弃”），会触发严格子串过时计数，但所有 6/6 裁判改写/更新题均通过独立裁判。
- **复测口径说明**：其余 5 款社区插件与基线数据来自 commit `bcd88eb8cbc1`，`pi-atlas-memory` 数据为 commit `323550ce1164` 在完全相同的 Benchmark v2.0.0 评测集与裁判模型（`gpt-6.2-astra`）下的复测结果。

</details>

### 与 `pi-hermes-memory` 架构对比

| 对比项 | Pi Atlas Memory | [pi-hermes-memory v0.12.0](https://github.com/chandra447/pi-hermes-memory/blob/1588d9e3eee3a9210621ea3935b4e0d2dddfdd8b/README.md) |
| --- | --- | --- |
| 存储真源 | Markdown 主题文件；SQLite 只索引会话。 | Markdown 记忆加 SQLite 搜索镜像；仅策略模式还可在 SQLite 中扩展存储。 |
| 提示词注入 | 全局、项目各一份短目录，加上用户置顶规则。 | 默认只注入策略，可切换为完整记忆注入；两种模式均支持置顶规则。 |
| 更新机制 | 按主题显式操作；`patch` 只替换唯一精确匹配片段。 | 按条目新增、替换、移除；替换和移除按子串匹配。 |
| 离线整理 | `--dry-run` 本地零成本试扫；生成提案用 Pi 当前模型。 | 可手动同步本地 Markdown；`/memory-consolidate` 依赖模型。 |
| 后台写入 | 默认关闭；可选 Auto-Dream（支持 `write`/`patch`/`merge`/`retire` 及隐私门禁全局晋升），本地 Git 原子提交可撤销。 | 后台审查、纠正保存和会话收尾均可写入记忆。 |

## 开发与致谢

运行测试需要 Git。从源码调试时请使用未安装两个记忆插件的隔离 Pi 配置：

```bash
npm ci --ignore-scripts
npm run check
npm test
npm pack --dry-run --ignore-scripts --offline
pi -e ./src/index.ts
```

GitHub Actions 在 Linux 和 Windows 上自动执行类型检查、测试和离线打包预检。版本记录见 [CHANGELOG.md](https://github.com/joshua-zyy/pi-atlas-memory/blob/main/CHANGELOG.md)。

感谢上游项目 [chandra447/pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory)。本项目是独立分支，采用 [MIT 协议](https://github.com/joshua-zyy/pi-atlas-memory/blob/main/LICENSE)。
