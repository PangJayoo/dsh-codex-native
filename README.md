# Codex 原生委派

[![npm version](https://img.shields.io/npm/v/@pangjayoo/dsh-codex-native)](https://www.npmjs.com/package/@pangjayoo/dsh-codex-native) [![license](https://img.shields.io/npm/l/@pangjayoo/dsh-codex-native)](./LICENSE)

在 DeepSeek Harness（DSH）里把开发、排查与评审任务委派给本机 Codex：沿用 ChatGPT 登录与原生 GPT 模型，DSH 负责拆解与验收，Codex 负责执行，无需在 DSH 中配置 API Key。

## 功能

- **具名线程**：多个任务并行委派，DSH 重启后在原会话续接指定线程。
- **全程可控**：实时进度、运行中追加指令、取消、分页读取结果。
- **原生评审**：未提交改动、基线分支对比或自定义重点，均由 Codex 原生评审执行。
- **权限分层**：默认只读，按需开放工作区写入或交互审批。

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

- **官方协议接入**：直连 Codex App Server（VS Code 插件同款通道），不解析终端输出；逐字进度、轮中追加、交互审批均为原生能力。
- **原生持久线程**：每个具名任务对应 Codex 独立线程，重启后恢复同一线程；追问只携带新增内容，不重传历史。
- **不占用模型上下文**：进度仅展示于后台任务视图；`/codex-native` 命令完全绕过 DSH 模型。
- **权限收敛**：任务默认只读；写入需显式申请并限定在工作区内，交互模式下每个高风险操作单独确认。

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
| 启动只读任务 | `/codex-native start NAME 任务说明` |
| 续聊 | `/codex-native resume NAME 新信息` |
| 实时进度 | DSH 后台任务视图 |
| 线程与状态 | `/codex-native list`、`/codex-native status NAME` |
| 读取结果 | `/codex-native result NAME [OFFSET]`，按返回的 `next` 翻页 |
| 轮中追加 | `/codex-native steer NAME 新要求`（原生评审不支持） |
| 取消 | `/codex-native cancel NAME` |
| 发起评审 | 告知 DSH 使用 Codex 原生评审，并指定改动范围或重点 |

`/codex-native` 命令不调用 DSH 模型。线程名由小写字母、数字与连字符组成，以字母或数字开头，不超过 48 个字符；请在创建线程的会话中续聊，同一时刻每条线程仅运行一轮；并行写任务使用独立工作目录；取消不回滚已完成的改动。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 启停插件工具与命令 |
| `preferCodex` | `true` | 优先委派实质性开发、排查与评审任务；关闭后仍可显式调用 |
| `codexPath` | `codex` | Codex CLI 路径，可填写绝对路径（如 `/opt/homebrew/bin/codex`） |
| `allowedRoots` | `[]` | 默认限于当前项目；配置后仅允许所列绝对目录及其子目录 |
| `access` | `workspace-write` | 插件权限上限；任务默认只读，写入需显式申请 `workspace-write` |
| `maxConcurrent` | `2` | 并发上限，1–8 |
| `timeoutMinutes` | `30` | 单轮超时（分钟），1–240 |
| `stateDirectory` | DSH Home 下 `codex-native` | 本机状态目录；自定义时使用绝对路径，升级时保留 |

交互审批需将 `access` 设为 `interactive`，并确保 DSH 会话允许询问且具备相应权限；批准仅对当前请求生效。停用插件会终止其运行中的任务，已保存线程可在重新启用后续接；升级或回退时保留状态目录。
