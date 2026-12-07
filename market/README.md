# 发布新版本时更新索引

DSH 的「发现」页从这里读取可安装版本。每次发版：

1. 正常发布：合并到 `main`，打 `v*` 标签，创建 GitHub Release 并上传 `.tgz`。
2. 在 `index.json` 的 `versions` 数组**开头**新增一条：`version` 为新版本号，`publishTimestamp` 为发布时间（Unix 秒），`source.commit` 填该版本 `main` 上的完整提交 SHA（`git rev-parse v<版本>^{commit}`）。
3. 旧版本条目保留，不要修改已发布条目的 `commit`。
4. 提交并合入 `main`。用户在「发现」页即可看到新版本并一键更新。

索引格式由 DSH 校验：版本必须是精确 SemVer，`commit` 必须是 40 位小写十六进制。写错时「发现」页会显示索引无效。
