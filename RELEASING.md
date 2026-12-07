# 发布流程

1. 在 `develop` 修改 `package.json` 的 `version`，通过 PR 合入 `main`。
2. 在 `main` 打 `v<version>` 标签并创建 GitHub Release，同时上传 `npm pack` 生成的 `.tgz`。
3. Release 发布后，`.github/workflows/publish.yml` 自动把同版本发布到 npm（要求标签与 `package.json` 版本一致，否则失败）。npm 侧通过 Trusted Publisher（OIDC）授权，仓库不需要存 npm token。

首次使用前列在 npmjs.com 配置一次：包 `@pangjayoo/dsh-codex-native` → Settings → Trusted Publisher → GitHub Actions，填仓库 `PangJayoo/dsh-codex-native`、workflow 文件名 `publish.yml`。
