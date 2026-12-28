# 发布流程

## 发布前验证

在 `develop` 同步修改 `package.json` 和 `package-lock.json` 的版本，并确认 `engines.dsh` 包含目标候选版。使用受当前 DSH 支持的 Node.js，在项目根目录执行以下检查。

```sh
npm ci
npm test
npm run test:codex
npm run test:headless
npm pack --dry-run
```

- `npm test` 使用模拟 App Server，覆盖协议、权限、审批、并发、恢复和持久化。无需安装 DSH 或 Codex。
- `test:codex` 运行本机 Codex CLI，使用空的临时主目录检查未登录提示和三种临时线程沙箱，不发送模型请求。可以用 `CODEX_BIN` 指定可执行文件。
- `test:headless` 需要 DSH 0.4 CLI、可用的本机沙箱和本地回环端口。测试先打包，在临时 profile 安装本地包，再以普通模式和 PTC 模式分别运行两次 DSH，验证第二个工作目录、后台任务、结果读取和进程重启后的续聊。可以用 `DSH_BIN` 指定可执行文件。安装依赖时可能访问 npm，模型响应和 Codex 执行均由本机测试程序模拟。
- `test:host` 能独立验证指定 DSH 版本的 Cordis、命令、工具注册、审批和后台任务。设置 `DSH_INSTALL_DIR` 指向安装了宿主依赖的目录，再执行 `npm run test:host`。可选的 `PLUGIN_DIR` 指向解包后的插件目录，默认使用当前源码。macOS 桌面版可直接使用安装包中的 Electron 运行以下命令。

```sh
app='/Applications/DeepSeek Harness.app/Contents'
ELECTRON_RUN_AS_NODE=1 \
  DSH_INSTALL_DIR="$app/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh" \
  "$app/MacOS/DeepSeek Harness" --expose-internals test/installed-host.mjs
```

以上检查不消耗模型额度。`test/live-smoke.mjs` 另需已登录 ChatGPT 的 Codex，`start` 和 `resume` 两阶段共发起三次真实模型请求，仅在确认可使用额度时单独运行。

## 发布

1. 通过 PR 将 `develop` 合入 `main`。
2. 在 `main` 运行 `npm pack`，确认压缩包中没有测试数据、SQLite 数据库或本机配置。打 `v<version>` 标签，创建 GitHub Release 并上传对应的 `.tgz`。
3. Release 发布后，`.github/workflows/publish.yml` 校验标签与 `package.json` 版本一致，随后发布到 npm。

首次使用时，在 npm 的 `@pangjayoo/dsh-codex-native` 包设置中配置 Trusted Publisher（OIDC）。选择 GitHub Actions，仓库填 `PangJayoo/dsh-codex-native`，工作流文件名填 `publish.yml`。仓库无需存储 npm token。
