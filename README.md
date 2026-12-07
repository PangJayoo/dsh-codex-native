# Codex 原生委派

在 DeepSeek Harness（DSH）里把开发、排查和评审任务交给本机 Codex。使用已有的 ChatGPT 登录，无需在 DSH 中配置 Codex API Key。

## 功能

- **具名线程**：并行委派多个任务，重启 DSH 后也能在原会话里继续指定线程。
- **任务控制**：查看实时进度、追加指令、取消任务和读取结果。
- **原生评审**：评审未提交改动、对比基线分支，或指定评审重点。
- **权限配置**：默认只读，可按需允许工作区写入或启用交互审批。

## 安装

准备 macOS 或 Linux、DSH `0.2.2-rc.5` 或受支持的后续 `0.2.x` 版本，以及 Codex CLI `0.170.x` 或后续 `0.x` 版本（推荐 `0.173.0`）。Windows 不支持；自行部署 DSH 时需要 Node.js ≥22.13。先在终端运行 `codex login status` 确认使用 ChatGPT 登录，未登录时运行 `codex login`。

在 **插件 → 添加插件** 中输入：

```text
@pangjayoo/dsh-codex-native
```

以后发布新版本时，插件页会直接提示，点击即可更新。也可以从 [Releases](https://github.com/PangJayoo/dsh-codex-native/releases) 下载 `.tgz` 后选择本地文件安装。

安装后在一个具体的项目工作区内打开会话；不要把整个用户目录作为项目工作区。

## 使用

可以直接告诉 DSH：

> 让 Codex 用 `search-fix` 线程定位搜索回归，范围限于搜索模块。找出原因并给出修复建议，排查方法由 Codex 决定。

要继续同一条线程，只需告诉 DSH 新的要求，例如「继续 `search-fix`：也检查 Unicode 输入」。如需独立评审，另建 `search-review`。

| 操作 | 入口 |
|---|---|
| 直接启动只读任务 | `/codex-native start NAME 任务说明` |
| 续聊 | `/codex-native resume NAME 新信息` |
| 查看实时进度 | DSH 后台任务视图 |
| 查看线程和状态 | `/codex-native list`、`/codex-native status NAME` |
| 读取结果 | `/codex-native result NAME [OFFSET]`；按返回的 `next` 继续阅读 |
| 轮中追加指令 | `/codex-native steer NAME 新要求`；原生评审不支持此操作 |
| 取消当前轮 | `/codex-native cancel NAME` |
| 发起原生评审 | 告诉 DSH 使用 Codex 原生评审，并指定改动范围或重点 |

`/codex-native` 命令不调用 DSH 模型。线程名称由小写字母、数字和连字符组成，以字母或数字开头，最多 48 个字符。请在创建线程的 DSH 会话中续聊；每条线程一次只运行一轮。并行写任务请使用独立工作目录。取消不会撤销已完成的改动。

## 配置

| 字段 | 默认值 | 用途 |
|---|---|---|
| `enabled` | `true` | 启停工具和命令 |
| `preferCodex` | `true` | 让 DSH 优先委派实质性开发、排查和评审任务；关闭后仍可显式调用 |
| `codexPath` | `codex` | Codex CLI 路径；Mac 上也可填写 `/opt/homebrew/bin/codex` |
| `allowedRoots` | `[]` | 默认限于当前项目；填写后只允许列出的绝对目录及其子目录 |
| `access` | `workspace-write` | 插件权限上限；任务仍默认只读，写入需显式请求 `workspace-write` |
| `maxConcurrent` | `2` | 插件并发上限，范围 1–8 |
| `timeoutMinutes` | `30` | 每轮超时，范围 1–240 分钟 |
| `stateDirectory` | DSH Home 下的 `codex-native` | 本机私有状态目录；如自行设置，请使用绝对路径并在升级时保留 |

要使用交互审批，将 `access` 设为 `interactive`，确保 DSH 会话允许询问且有相应权限，并请 DSH 以交互模式委派该任务。批准只适用于当前请求。

停用插件会停止它正在运行的任务，已保存的线程可在重新启用后继续。升级或回退时保留状态目录。
