# Codex 原生委派

[![npm version](https://img.shields.io/npm/v/@pangjayoo/dsh-codex-native)](https://www.npmjs.com/package/@pangjayoo/dsh-codex-native) [![license](https://img.shields.io/npm/l/@pangjayoo/dsh-codex-native)](./LICENSE)

在 DeepSeek Harness（DSH）里把开发、排查与评审任务委派给本机 Codex：沿用 ChatGPT 登录与原生 GPT 模型，DSH 负责拆解与验收，Codex 负责执行，无需在 DSH 中配置 API Key。

## 功能

- **具名线程**：多个任务并行委派，DSH 重启后在原会话续接指定线程。
- **全程可控**：实时进度、运行中追加指令、取消、分页读取结果。
- **原生评审**：未提交改动、基线分支对比、指定提交或自定义重点，均由 Codex 原生评审执行。
- **权限分层**：默认跟随主对话，需确认的操作在主对话中审批。

## 工作原理

DSH 与 Codex 分工明确：DSH 组织任务书、跟踪进度并复核结果；Codex 以 ChatGPT 登录运行原生 GPT 模型、原生工具与原生评审。

```mermaid
flowchart LR
    A[在 DSH 中提出任务] --> B[组织任务书<br/>派发到具名线程]
    B --> C[Codex App Server<br/>原生模型 · 原生工具]
    C -->|实时进度| D[DSH 后台任务视图]
    C -->|最终结果| E[复核与追问]
    E -->|仅发送增量| C
```

- **官方协议接入**：直连 Codex App Server（VS Code 插件同款通道），不解析终端输出；通过协议接收进度事件，并处理轮中追加和交互审批。
- **原生持久线程**：每个具名任务对应 Codex 独立线程，重启后恢复同一线程；追问只携带新增内容，不重传历史。
- **后台进度**：展开任务可查看计划进度、Codex 进展说明、命令退出码、文件变更数量及结果摘要。`/codex-native` 命令不调用 DSH 模型，执行任务仍使用 Codex 额度。
- **权限控制**：新建和续聊时重新读取主对话权限，原生评审始终只读。

## 安装

前置条件：

- macOS 或 Linux，Windows 暂不支持；自行部署 DSH 需 Node.js ≥ 22.13。
- DSH `0.2.2-rc.5` 或受支持的后续 `0.2.x` 版本。
- Codex CLI `0.170.x` 或后续 `0.x` 版本（推荐 `0.173.0`），且已执行 `codex login` 完成 ChatGPT 登录。

在 **插件 → 添加插件** 输入包名：

```text
@pangjayoo/dsh-codex-native
```

新版本发布后，插件页会提示更新，确认即升级；亦可从 [Releases](https://github.com/PangJayoo/dsh-codex-native/releases) 下载 `.tgz` 本地安装。安装后在具体的项目工作区内打开会话，勿将整个用户目录作为工作区。

## 使用

向 DSH 描述任务即可，例如：

> 让 Codex 用 `search-fix` 线程定位搜索回归，范围限于搜索模块；给出原因与修复建议，排查方法由 Codex 决定。

续接同一线程只需补充新要求，如「继续 `search-fix`：补充 Unicode 输入场景」；独立评审另起 `search-review`。

| 操作 | 入口 |
|---|---|
| 按配置的默认权限启动任务 | `/codex-native start NAME 任务说明` |
| 续聊 | `/codex-native resume NAME 新信息` |
| 实时进度 | DSH 后台任务视图 |
| 线程与状态 | `/codex-native list`、`/codex-native status NAME` |
| 读取结果 | `/codex-native result NAME [OFFSET]`，按返回的 `next` 翻页 |
| 轮中追加 | `/codex-native steer NAME 新要求`（原生评审不支持） |
| 取消 | `/codex-native cancel NAME` |
| 评审未提交改动 | `/codex-native review local-review` |
| 对比基线分支 | `/codex-native review branch-review --base main` |
| 评审指定提交 | `/codex-native review commit-review --commit abc1234` |
| 指定评审重点 | `/codex-native review concurrency-review 检查并发写入是否会覆盖已有结果` |

`/codex-native` 命令不调用 DSH 模型。线程名由小写字母、数字与连字符组成，以字母或数字开头，不超过 48 个字符；请在创建线程的会话中续聊，同一时刻每条线程仅运行一轮；并行写任务使用独立工作目录；取消不回滚已完成的改动。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 启停插件工具与命令 |
| `preferCodex` | `true` | 需要 Codex 子智能体时优先使用本插件，代码审查走 Codex 原生评审；关闭后仍可显式调用 |
| `codexPath` | `codex` | Codex CLI 路径，可填写绝对路径（如 `/opt/homebrew/bin/codex`） |
| `allowedRoots` | `[]` | 默认限于当前项目；配置后仅允许所列绝对目录及其子目录 |
| `access` | `danger-full-access` | 插件权限上限：`read-only`、`workspace-write`、`interactive` 或 `danger-full-access` |
| `defaultMode` | `inherit` | 新建和续聊每轮都按主 Agent 当前权限执行，仍受 `access` 限制 |
| `maxConcurrent` | `2` | 并发上限，1–8 |
| `timeoutMinutes` | `30` | 单轮超时（分钟），1–240 |
| `stateDirectory` | DSH Home 下 `codex-native` | 本机状态目录；自定义时使用绝对路径，升级时保留 |

默认无需配置。主对话选择**完全权限**时，Codex 不启用文件沙箱，也不弹审批。`allowedRoots` 仅限制任务启动目录。已有配置若显式设置了更低的 `access`，仍按该上限执行。

主对话选择**自主审查**时，DSH 审查委派请求。Codex 在工作区内执行，支持的命令、网络及文件审批请求转交主对话，批准仅对本次请求生效。DSH 不会逐条审查 Codex 内部工具调用。直接使用斜杠命令没有可承载审批的模型回合，此时限制为工作区写入；需要弹窗时请在主对话中委派。

同一线程可以先只读排查，再切换到写入，无需重发背景。以下示例第二轮自动采用主 Agent 当前权限；需要明确限定为工作区写入时，可将 `inherit` 换成 `workspace-write`。

```text
/codex-native start search-fix --mode read-only 定位搜索结果缺失的原因
/codex-native resume search-fix --mode inherit 按刚才的方案修复并补充测试
```

默认配置下，第二轮可直接输入 `/codex-native resume search-fix 按刚才的方案修复并补充测试`。将 `defaultMode` 改为 `read-only` 后，新任务默认只读，续聊沿用上轮权限并受当前授权限制。显式指定的权限超出授权时，插件会拒绝该请求。

任务失败后，使用 `status` 或 `result` 查看诊断。额度耗尽、限流、上下文超限等会分别提示。续聊失败时保留上一轮结果并标注来源，过程说明不作为最终答复。

会话权限变更不会撤回已启动回合的权限；需要立即收紧时，先取消该回合再续聊。停用插件会终止运行中的任务，已保存线程可在重新启用后续接；升级或回退时保留状态目录。
