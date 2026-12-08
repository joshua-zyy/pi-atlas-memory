# Pi Claude Memory

[![npm 版本](https://img.shields.io/npm/v/@joshua-zyy/pi-claude-memory)](https://www.npmjs.com/package/@joshua-zyy/pi-claude-memory)
[![GitHub Actions CI](https://github.com/joshua-zyy/pi-claude-memory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/joshua-zyy/pi-claude-memory/actions/workflows/ci.yml)
[![MIT 协议](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

简体中文 | [English](README.md)

**给 [Pi](https://pi.dev) 的 Claude Code 风格记忆：短目录、精确修改，先看带出处的提案，再决定是否写入。**

## 为什么选 Pi Claude Memory

- **只加载目录，不塞满提示词。** Pi 先看到简短摘要，需要时再读主题正文。
- **记忆就是 Markdown。** 每个主题一个文件；精确修改片段，不碰无关条款。
- **各项目记忆互不串库。** 全局偏好共享；不同仓库即使同名，也不共享项目记忆。
- **先审阅再写入，或按需开启可撤销的项目级 Auto-Dream。** `/memory-dream` 始终由你逐条确认；可选的项目级 Auto-Dream 仅在显式开启后于后台运行，依托单提交本地 Git 历史与 `/memory-undo` 随时回滚。

| 对比项 | Pi Claude Memory | [pi-hermes-memory v0.12.0](https://github.com/chandra447/pi-hermes-memory/blob/1588d9e3eee3a9210621ea3935b4e0d2dddfdd8b/README.md) |
| --- | --- | --- |
| 存储真源 | Markdown 主题文件；SQLite 只索引会话。 | Markdown 记忆加 SQLite 搜索镜像；仅策略模式还可在 SQLite 中扩展存储。 |
| 提示词注入 | 全局、项目各一份短目录，加上用户置顶规则。 | 默认只注入策略，可切换为完整记忆注入；两种模式均支持置顶规则。 |
| 更新机制 | 按主题显式操作；修改时只替换唯一精确匹配的片段。 | 按条目新增、替换、移除；替换和移除按子串匹配。 |
| 离线整理 | `--dry-run` 不调模型；生成提案使用 Pi 当前选中的模型。 | 可手动同步本地 Markdown；`/memory-consolidate` 依赖模型。 |
| 后台写入 | 默认关闭。可选开启项目级 Auto-Dream（仅 `write`/`patch`，不碰全局与 `STANDING.md`），以单提交本地 Git 事务落盘，支持 `/memory-undo`。 | 后台审查、纠正保存和会话收尾可以写入记忆。 |

## 快速上手

需要 Pi 1.7+ 和 Node.js 22.19+。

Bash:

```bash
npm_config_ignore_scripts=true pi install npm:@joshua-zyy/pi-claude-memory@1.3.0
```

PowerShell:

```powershell
$env:npm_config_ignore_scripts = 'true'
pi install npm:@joshua-zyy/pi-claude-memory@1.3.0
Remove-Item Env:npm_config_ignore_scripts
```

> **注意：**不要与 `pi-hermes-memory` 同时加载，两个插件注册了部分同名工具和命令。

<details>
<summary>在隔离的 Pi 环境试用</summary>

在单独的终端先设好两个目录，再运行上方对应的安装命令，之后从这个终端启动 `pi`。

Bash:

```bash
trial="$(mktemp -d)"
if command -v cygpath >/dev/null 2>&1; then trial="$(cygpath -am "$trial")"; fi
export PI_CODING_AGENT_DIR="$trial/agent"
export PI_CODING_AGENT_SESSION_DIR="$trial/sessions"
```

PowerShell:

```powershell
$trial = Join-Path ([System.IO.Path]::GetTempPath()) ('pi-claude-memory-' + [guid]::NewGuid().ToString('N'))
$env:PI_CODING_AGENT_DIR = Join-Path $trial 'agent'
$env:PI_CODING_AGENT_SESSION_DIR = Join-Path $trial 'sessions'
```

</details>

## 工作方式

### 一份短目录和一份主题文件

`MEMORY.md` 由主题生成。会话启动时，Pi 会保存目录和用户置顶规则 `STANDING.md` 的快照；主题工具则直接读取最新文件。下面是采纳下方示例提案后的文件（中文示例）。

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

### 用 `/memory-dream` 审阅旧会话

一次已验证的全局审阅流程，会话 ID 已匿名化：

1. **先试扫，再开空会话。** 从产生这些会话的目录启动 Pi，依次运行。示例试扫入选 4 个会话、15 条文本、4,124 字符，未调用模型或推进游标。

   ```text
   /memory-dream --global --dry-run
   /new
   /memory-dream --global
   ```

   使用 `--global` 时先看本地预览，可编辑或删除整条证据；保存后才发给 Pi 当前选中的模型，取消则不发送。不加 `--global` 时整理当前项目。

2. **核对提案和出处。** 提案轮拦住所有模型工具。引用由会话 ID 后八位和 JSONL 物理行号组成。

   | No. | Action | Topic | Summary and change | Evidence |
   | --- | --- | --- | --- | --- |
   | 1 | write | pi-model-match-warnings | 先对照 `enabledModels` 与可用模型；删掉 `models.json` 里的定义不会清除切换名单项。再单独核对保存的默认模型。 | [7ab31c92:L51] [e4c682b1:L62] [e4c682b1:L94] |

3. **只执行你认可的项。** 回复 `执行 1`（或 `apply 1`），只放行原作用域里选中的主题动作。等到 `Saved global/pi-model-match-warnings.`，上面示例中的主题和索引就已写入。`pin-candidate` 只建议置顶，如需采纳请自己运行 `/memory-pin`。

4. **单独标记已审。** 在原审阅会话标记冻结的行号范围，再跑一次试扫。即使不采纳任何提案，也可以把看完的批次标为已审。示例中再次试扫入选 0 个会话、0 条文本。

   ```text
   /memory-dream --global --mark
   /memory-dream --global --dry-run
   ```

### 本地历史与引用巡检（v1.2）

- 运行 `/memory-history init` 并确认后，才会把现有全局和项目主题、`STANDING.md`、Dream 游标纳入本地 Git 基线。非交互客户端可用 `init --confirm` 明确同意。默认关闭，不配置远端、不新增自建服务。删除后的文字可能仍留在本地历史里；这不是异地备份。不追踪生成的 `MEMORY.md`、配置、数据库和锁文件。
- 用 `/memory-undo --list` 看最近 10 次提交，用 `/memory-undo <sha>` 定向撤销。撤销会重建受影响的目录，但不会回滚 Dream 游标。基线、撤销提交和已撤销的提交不能再次撤销。记忆仓有未提交改动时停止写入和撤销，冲突也会中止撤销。如果提示「已写入但未入历史」，先在记忆仓查看 `git status` 和差异，明确处理遗留改动后再继续。
- `/memory-check` 只读巡检**当前 worktree** 的项目主题，不去检查共享这份记忆的其他检出。文件路径可以用 `./path` 明确从仓库根开始；普通 `npm run <name>` 只核对非 workspace 仓库的根 `package.json`。跳过作用域不清的子包路径或脚本、被忽略的文件、生成物、稀疏检出省略的文件和子模块。报告只说「当前检出未找到」，不改主题或提示词，也不调模型。
- 本地历史需要 `PATH` 上有 Git；巡检也需要 Git 来识别缺失路径是否被忽略。没装 Git 时，未开启历史的 Markdown 记忆照常使用，手动 Dream 只跳过 Git 参照。如果已开启历史，恢复 Git 后再写入。

### 项目级 Auto-Dream（v1.3）

- **零配置一次性引导：** 后台整理默认关闭。未配置 `autoDream` 时，在有至少 `5` 个符合条件的新会话的 Git 项目中交互式启动，Pi 会按顺序显示「仅当前项目」「全部 Git 项目」「保持关闭（不再提示）」。选定后写入 `config.json`，不再询问。非 Git 目录既不弹引导，也不跑后台整理。
- **开启后：** 默认使用当前会话的模型，也可显式指定。模型可用且合格会话达到 `minSessions`（默认 `5`）后，才在需要时初始化本地 Git 历史。历史覆盖整个记忆目录里受跟踪的文件，包括全局和其他项目的记忆，不只限于当前项目。有未提交的记忆改动时，后台整理会在调用模型前停止。
- **严格的作用域与安全边界：**
  - 仅限项目级 `write` 与 `patch`（不自动删除）；全局记忆保持手动 `/memory-dream --global` 本地审阅与脱敏。
  - 发送给模型的是经过筛选的项目会话摘录、当前项目的 `MEMORY.md` 索引与部分主题正文片段，以及近期 Git 提交摘要。Auto-Dream 不发送、不修改 `STANDING.md`。
  - 全有或全无的单提交事务：全部操作必须通过 JSON 解析、原文证据锚点核对、内容安全扫描、长度/数量限制和精确 `patch` 匹配后才会落盘；任意一项失败即整批放弃并进入失败退避，不推进 `dream-cursor.json`。
  - 仅在交互式启动且空闲时触发，带 60 秒独立硬超时、项目级租约、崩溃恢复日志，以及 `/memory-undo <sha>` 一键撤销。
  - 如果当前模型依赖前台 `before_provider_headers` / `before_provider_request` 钩子，后台直连 `streamSimple()` 可能会失败；此时会安全退避不写入，并提示在 `config.json` 中显式配置 `provider` + `modelId`。
- **高级配置（`$PI_CODING_AGENT_DIR/pi-claude-memory/config.json`）：**

```json
{
  "autoDream": {
    "enabled": true,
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

可用项目路径或 ID 设置 `projects` 来限定范围；省略则覆盖全部 Git 项目（拒绝 `"*"`）。`provider` 与 `modelId` 同时省略表示跟随当前会话模型；同时填写则严格锁定指定模型，失败时不回退。

## 工具与命令速查

### 模型工具

| 工具 | 用途 |
| --- | --- |
| `memory_read` | 读取全局或当前项目中的一份完整主题。 |
| `memory_write` | 新建主题，不覆盖已有文件。 |
| `memory_patch` | 替换唯一精确匹配的 `old_text` 片段，也可更新摘要。 |
| `memory_delete` | 用户授权后删除指定主题。 |
| `memory_search` | 按关键词搜索全局和当前项目主题，支持中文短词。搜空时会说明实际范围。 |
| `session_search` | 查本机过去的 Pi 会话，按模式返回文本片段或 JSONL 行号范围。 |

### 斜杠命令

| 命令 | 用途 |
| --- | --- |
| `/memory-pin` | 管理 `STANDING.md` 中的用户置顶规则；`--project` 选当前项目。支持 `list`、`remove <编号>`、`clear`。 |
| `/memory-dream` | 审阅当前项目；`--global` 只取当前启动目录的会话。`--dry-run` 本地试扫，`--mark` 将已完成的批次标为已审。 |
| `/memory-index-sessions` | 在默认搜索模式下，把现有 Pi 会话导入本机 SQLite 搜索索引。 |
| `/memory-history init` | 显式开启本地 Git 历史并确认基线。 |
| `/memory-undo --list` · `/memory-undo <sha>` | 看最近 10 次提交或定向撤销；不回滚游标。 |
| `/memory-check` | 报告当前检出里未找到的明确项目引用。 |

## 存储结构与边界

存储路径是 `$PI_CODING_AGENT_DIR/pi-claude-memory/`（默认 `~/.pi/agent/pi-claude-memory/`）：

```text
pi-claude-memory/
├── config.json               # 可选配置
├── global/
│   ├── MEMORY.md             # 自动生成的主题目录
│   ├── STANDING.md           # 用户置顶规则
│   ├── topics/<slug>.md      # 主题真源
│   └── dream-cursor.json     # --mark 才写入
├── projects/<project-id>/    # 同样的文件，仅归本项目
├── runtime/auto-dream/       # 租约、冷却/退避状态与崩溃恢复日志（已从 Git 排除）
└── sessions.db               # 可重建的 SQLite 会话索引（默认模式）
```

- **预算：**每个作用域最多 30 个主题，单个新主题正文最多 4,000 字符，目录最多 100 行 / 3,000 字符。未列入目录的主题仍可搜索。
- **项目归属：**按启动目录对应的规范化 Git 仓库根路径确定。关联 worktree 共享，同名不同根的仓库隔离；非 Git 项目按真实工作目录区分，用户主目录和文件系统根目录没有项目作用域。工具里 `cd` 不会把中枢目录的记忆切到另一个仓库；需要目标仓库的记忆时，从该仓库启动 Pi。
- **审阅范围：**全局审阅也只收与启动目录一致的会话；整理通用偏好时，建议从非仓库目录启动 Pi。单批最多 8 个会话，含记忆快照共 60,000 字符。首次按最近 14 天是否修改文件筛选，后续未审完的范围不自动过期。`--mark` 只推进冻结的物理行，Dream 审阅会话不参与后续采集。
- **会话搜索：**想直接返回 JSONL 行号范围而不是 SQLite 片段，在 `config.json` 设为 `{"sessionSearch":{"variant":"anchors"}}`。此模式不建会话索引，也不注册 `/memory-index-sessions`。两种模式都支持 `PI_CODING_AGENT_SESSION_DIR`；不自动导入 Hermes 数据。

## 开发与致谢

测试需要 Git。在本仓库根目录运行以下命令；从源码启动时，请使用未安装这两个记忆插件的隔离 Pi 配置：

```bash
npm ci --ignore-scripts
npm run check
npm test
npm pack --dry-run --ignore-scripts --offline
pi -e ./src/index.ts
```

GitHub Actions 在 Linux 和 Windows 上跑类型检查、测试和打包预检，不会发布。版本记录见 [CHANGELOG.md](./CHANGELOG.md)。

感谢上游项目 [chandra447/pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory)。本项目是独立分支，采用 [MIT 协议](./LICENSE)。
