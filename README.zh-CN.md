# Pi Claude Memory

简体中文 | [English](README.md)

给 [Pi](https://pi.dev) 用的主题记忆插件，采用类似 Claude Code 的目录方式，独立 fork 自 [pi-hermes-memory](https://github.com/chandra447/pi-hermes-memory)。

- **全局和项目各一份短目录。** Pi 先看主题摘要，再按需读 Markdown 正文，不用把所有记忆塞进提示词。
- **五个主题工具。** 支持搜索、读取、新建、精确修改片段和显式删除。新建不会覆盖已有主题。
- **按仓库隔离。** 同名的不同仓库不共享记忆；同一仓库的关联 worktree 共用记忆。
- **不后台自动写记忆。** `session_search` 用来翻过往对话，不会把任务进度自动写成长久记忆。不会自动审阅或迁移记忆，也不修改 Pi 的上下文压缩逻辑。

## 安装 v1.0.0 正式版

需要 Pi 1.7+ 和 Node 22.19+。安装和启动前，用 `PI_CODING_AGENT_DIR` 和 `PI_CODING_AGENT_SESSION_DIR` 配置一套独立的 Pi 环境。不要和 Hermes 同时加载：两个插件有同名工具。

v1.0.0 上架 npm 后，在 Bash 中安装此正式版：

```sh
npm_config_ignore_scripts=true pi install npm:@joshua-zyy/pi-claude-memory@1.0.0
```

Windows PowerShell 用户在单独的终端里运行：

```powershell
$env:npm_config_ignore_scripts = 'true'
pi install npm:@joshua-zyy/pi-claude-memory@1.0.0
Remove-Item Env:npm_config_ignore_scripts
```

跳过安装脚本后，在支持的平台上会使用 SQLite 依赖自带的预编译二进制，不触发本地编译。这不会写入 npm 配置文件。

## 从源码试用

在本仓库根目录运行（测试需要 Git）：

```sh
npm ci --ignore-scripts
npm run check
npm test
pi -e ./src/index.ts
```

## 记忆放在哪里

根目录为 `$PI_CODING_AGENT_DIR/pi-claude-memory`（Pi 的默认配置目录是 `~/.pi/agent`）。本插件不会读取或迁移 Hermes 的记忆库。

```text
pi-claude-memory/
  config.json                  # 可选的插件配置
  global/                      # 全局记忆
    STANDING.md                # 用户置顶的规则
    MEMORY.md                  # 自动生成的主题目录
    topics/*.md                # 主题正文
  projects/<project-id>/      # 项目记忆
    STANDING.md
    MEMORY.md
    topics/*.md
  sessions.db                  # 可重建的会话搜索索引，不存主题正文
```

全局主题存偏好或跨项目知识。项目主题按当前 Pi 会话工作目录对应的仓库根路径归属；没有 Git 仓库时则用工作目录的真实路径。在工具里运行 `cd` 去另一个仓库不会切换项目记忆。如果经常从中枢目录调度任务，想使用某个仓库自己的记忆时，请从那个仓库里启动 Pi。

`topics/*.md` 是记忆内容的唯一来源。每个主题有一行摘要（最多 120 字符）和 Markdown 正文，关键约束建议写进摘要。工具限制每个作用域最多 30 个主题，新建正文最多 4,000 字符；自动生成的 `MEMORY.md` 最多 100 行、3,000 字符，没放进目录的主题仍可以搜到。目录和置顶规则在会话开始时加入提示词；更新后的提示词在新会话生效，工具则直接读最新内容。

`STANDING.md` 由用户管理：用 `/memory-pin <规则>` 给全局置顶，或用 `/memory-pin --project <规则>` 给当前项目置顶。相同前缀下也支持 `list`、`remove <编号>` 和 `clear`。主题摘要是参考信息，不能代替用户对操作的授权。

| 工具 | 用途 |
| --- | --- |
| `memory_read` | 按 `scope` 和 `topic` 读完整主题。 |
| `memory_write` | 新建主题，不会覆盖旧主题。 |
| `memory_patch` | 将唯一匹配的 `old_text` 换成 `new_text`，可同时更新摘要。 |
| `memory_delete` | 显式删除指定主题。 |
| `memory_search` | 在全局或当前项目查主题，支持中文短词和中英混写。 |
| `session_search` | 在本地查过去的 Pi 对话。 |

默认的会话搜索会返回 SQLite 索引里的文本片段。可以用 `/memory-index-sessions` 补建索引；想改为直接返回 JSONL 的行号范围，在 `config.json` 写 `{"sessionSearch":{"variant":"anchors"}}`。`anchors` 模式不建数据库；两个模式都支持 `PI_CODING_AGENT_SESSION_DIR`。

## 手动审阅记忆（v1.5 开发中）

已发布的 v1.0.0 不含 `/memory-dream`。在本开发分支试用时：

1. 在任意会话运行 `/memory-dream --dry-run`，本地查看候选数量、JSONL 物理行号范围和证据体量；不发模型、不写游标。
2. 用 `/new` 开空会话，再运行 `/memory-dream`。它将当前项目的有限历史和记忆交给 Pi 当前选中的模型，提案轮拦住所有模型工具。`--global` 只收当前启动目录的会话，建议从非仓库目录启动；本地预览里可检查、脱敏，保存才发送，取消则不发送。
3. 若要采纳，回复编号，例如 `执行 1、3`。本轮只允许在原作用域执行选中的主题动作。`pin-candidate` 只供参考，如需置顶请自己用 `/memory-pin`。
4. 审完后在原审阅会话运行 `/memory-dream --mark`（全局用 `/memory-dream --global --mark`）。它只将这份已完成提案冻结的行号写入该作用域的 `dream-cursor.json`；即使一项都不采纳，也可显式标为已审。试扫、中止和无效提案不能标记。

首次按文件最近 14 天是否有改动筛选，期间恢复的旧会话也能入选。之后没审完的行不会随时间过期，只推进到本批已经审过的连续物理行。每批最多 8 个会话；含记忆快照的证据总量不超过 60,000 字符。Dream 审阅会话不会再被采集，项目 Git 历史仅供核验，不参与游标。

## 开发和项目历史

GitHub Actions 在 Linux 和 Windows 上跑类型检查、测试和 npm 打包预检，不会自动发布。

`PLAN.md` 是这份 fork 的计划；[CHANGELOG.md](./CHANGELOG.md) 记录自己的版本变化。[v1 验收说明](https://github.com/joshua-zyy/pi-claude-memory/blob/main/docs/v1-validation.md) 列出了验收标准。上游 Hermes 的计划和变更日志保留在 `docs/upstream/`，旧版分期文档也只作为历史参考。
