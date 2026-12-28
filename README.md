# Codex 原生委派

[![npm version](https://img.shields.io/npm/v/@pangjayoo/dsh-codex-native)](https://www.npmjs.com/package/@pangjayoo/dsh-codex-native) [![license](https://img.shields.io/npm/l/@pangjayoo/dsh-codex-native)](./LICENSE)

在 DeepSeek Harness（DSH）里把开发、排查与评审任务交给本机 Codex。DSH 负责拆解与验收，Codex 沿用本机的 ChatGPT 登录、原生模型和工具。无需在 DSH 中配置 OpenAI API Key。

## 安装或升级

- 支持 macOS 和 Linux。插件需要 Node.js ≥ 22.13，桌面版可使用自带运行时。自行部署时还需满足相应 DSH 版本的 Node.js 要求。
- 2.1 支持 DSH `0.2.2-rc.5` 起的 0.2 系列、`0.3.0-rc.1` 起的 0.3 系列和 [`0.4.0-rc.1`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1) 起的 0.4 系列。
- 使用 Codex CLI `0.170.x` 或之后的 `0.x` 版本。先执行 `codex login` 并选择 ChatGPT 登录。

在 **插件 → 添加插件** 输入包名 `@pangjayoo/dsh-codex-native`。如果使用本地包，输入该 `.tgz` 文件的绝对路径。正式发布的安装包也可以从 [Releases](https://github.com/PangJayoo/dsh-codex-native/releases) 获取。升级前等运行中的任务结束，保留原有的 `stateDirectory` 和 Codex 登录环境。2.0 的线程无需迁移。

在一个具体项目中打开会话，先运行以下命令。

```text
/codex-native doctor
```

`ready: true` 表示 CLI 握手成功、当前使用 ChatGPT 登录且配置指向 OpenAI 原生路由。`cwd` 和 `mode` 分别显示当前目录和通过该入口启动任务时的默认权限。自检不创建任务或线程，不调用模型，也不验证剩余额度。若检查失败，按返回的 `error` 和 `diagnostic` 排查。

## 使用

可以直接向 DSH 描述任务。

> 让 Codex 用 `search-fix` 线程定位搜索回归，范围限于搜索模块。先只读分析，给出原因和修复建议。

续接同一线程时只需补充新要求，如「继续 `search-fix`，修复问题并补充 Unicode 输入测试」。独立评审可以另起 `search-review`。DSH 普通模式直接调用 `codex_native`，PTC 模式通过 `tools.codex_native` 调用。

| 操作 | 入口 |
|---|---|
| 自检 | `/codex-native doctor [--cwd DIR]` |
| 启动 | `/codex-native start NAME [--cwd DIR] [--mode MODE] 任务说明` |
| 续聊 | `/codex-native resume NAME [--mode MODE] 新信息` |
| 实时进度 | DSH 后台任务视图 |
| 列出线程 | `/codex-native list [OFFSET]`，每页最多 20 条 |
| 查看状态、目录和权限 | `/codex-native status NAME` |
| 读取结果 | `/codex-native result NAME [OFFSET]` |
| 轮中追加 | `/codex-native steer NAME 新要求`（原生评审不支持） |
| 取消 | `/codex-native cancel NAME` |
| 评审未提交改动 | `/codex-native review local-review` |
| 对比基线分支 | `/codex-native review branch-review --base main` |
| 评审指定提交 | `/codex-native review commit-review --commit abc1234` |
| 指定评审重点 | `/codex-native review concurrency-review 检查并发写入是否会覆盖已有结果` |

斜杠命令不调用 DSH 模型。实际执行任务和评审仍使用 Codex 额度。线程名由小写字母、数字和连字符组成，以字母或数字开头，最长 48 个字符。每个线程同一时刻只运行一轮。请在创建线程的会话中续聊，并行写任务建议使用独立工作目录。

### 多目录工作区

`start`、`review` 和 `doctor` 默认使用会话当前目录。DSH 0.4 支持附加目录，使用 `--cwd` 选择已授权的本机项目。相对路径从当前目录解析，包含空格时加引号。选项放在任务文字前。如果提示词以 `--` 开头，可用单独的 `--` 结束选项。

```text
/codex-native doctor --cwd "/projects/search api"
/codex-native start search-fix --cwd "/projects/search api" --mode read-only 定位搜索结果缺失的原因
/codex-native resume search-fix --mode inherit 按刚才的方案修复并补充测试
/codex-native review search-review --cwd "/projects/search api" --base main
```

续聊和追加指令始终绑定原目录，并重新检查当前授权。工作区写入模式下，Codex 的写入范围限定在本轮选中的目录，其他附加目录不会一并放开。附加目录须是有效的物理路径。远程主机上的任务请先切回允许使用的本机工作区。本插件不在 SSH 主机运行 Codex。

### 进度和结果

插件直连 Codex App Server。具名任务对应持久化的 Codex 线程，重启后按线程 ID 恢复，续聊只发送新增内容。

```mermaid
flowchart LR
    A[DSH 主会话] --> B[派发到具名线程]
    B --> C[Codex App Server]
    C -->|进度和结果| D[DSH 后台任务]
    D --> E[复核与追问]
    E -->|仅发送新增内容| C
```

- 展开后台任务可查看计划进度、过程说明、命令退出码、文件变更数量和结果摘要。模型可用 `description` 设置简短的任务标题。
- `list` 和 `result` 首次读取时省略偏移量，后续使用返回的 `next` 翻页。单轮结果最多保留 32,768 个 UTF-16 代码单元，超长时标记 `truncated`。
- 过程说明和部分回复只显示为进度。续聊失败时保留上一轮结果，并在 `result` 中标明来源。额度耗尽、限流和上下文超限会分别提示。需要继续时先检查已有改动，再显式续聊。

## 权限与配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 启停插件工具与命令 |
| `preferCodex` | `true` | 提示 DSH 优先使用本插件委派 Codex，代码评审走原生评审。关闭后仍可显式调用 |
| `codexPath` | `codex` | Codex CLI 路径，可填写绝对路径，如 `/opt/homebrew/bin/codex` |
| `allowedRoots` | `[]` | 默认使用当前项目和 DSH 授权的附加目录。配置后仅允许所列绝对目录及其子目录 |
| `access` | `danger-full-access` | 插件权限上限，可选 `read-only`、`workspace-write`、`interactive` 或 `danger-full-access` |
| `defaultMode` | `inherit` | 新建和续聊按主会话当前权限执行。改为 `read-only` 后新任务默认只读，续聊沿用上轮权限并受当前授权限制 |
| `maxConcurrent` | `2` | 并发上限，1–8 |
| `timeoutMinutes` | `30` | 单轮超时分钟数，1–240 |
| `stateDirectory` | DSH Home 下的 `codex-native` | 本机私有状态目录。自定义时使用绝对路径，目录权限为 `0700` |

- **完全权限**下，默认配置允许 Codex 在没有文件沙箱和审批弹窗的情况下运行。`allowedRoots` 只限制任务启动目录。要限制写入范围，请把 `access` 调低至 `workspace-write` 或 `read-only`。
- **自主审查**下，DSH 审查委派请求。Codex 在工作区内执行，支持的命令、网络和文件审批请求转交主会话，批准仅对本次请求生效。DSH 不逐条审查 Codex 内部工具。斜杠命令没有承载审批的模型回合，此时最多允许工作区写入。
- **计划模式**下，新任务和续聊只读。原生评审始终只读。后台任务不会继承外层 `run_code` 的临时提权。显式请求超过权限上限时，插件会拒绝启动。
- 权限变更不会撤回已开始执行的操作。需要立即收紧时先取消，再以新权限续聊。取消不会回滚已完成的改动。停用插件会终止运行中的任务，重新启用后仍可续接已保存的线程。
