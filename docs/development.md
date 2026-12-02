# gogoSync 开发与发布

安装和操作说明见[用户指南](../README.md)。产品范围见[项目规格](../SPEC.md)，同步行为和数据目录分别见[同步设计](sync-design.md)和[数据存放位置](storage.md)。

## 本地开发

准备 Rust、当前操作系统所需的 Tauri 构建依赖，以及 Node.js 22.12 或更高版本。源码构建还需要私有子模块 `my-tauri-ui-kit` 的读取权限。在项目根目录运行以下命令。

```sh
git submodule update --init --recursive
npm ci
npm run tauri dev
```

仅预览前端时运行 `npm run dev`。本地构建桌面应用时运行 `npm run tauri build`。

## UI Kit

桌面框架沿用 `my-tauri-ui-kit/examples/demo-keen`。应用代码位于 `src/` 和 `src-tauri/`，Vite 通过 `file:./my-tauri-ui-kit` 引用 Kit 的组件、主题和字体源码。

通用组件和修复在 Kit 子模块开发。先在 Kit 提交并推送共享改动，再在 gogoSync 提交更新后的子模块指针。Kit 和 Demo 随代码维护，正式应用发布使用 gogoSync 仓库。

## 版本与发布

版本以根目录 `package.json` 为准。「设置 / 关于」和 Tauri 安装包读取同一份配置。发布前阅读 [AI 发布指引](../my-tauri-ui-kit/templates/github-release/release-for-agents.md)。

1. 提交本次发布的改动。如果涉及 Kit，先推送 Kit 提交，再在主仓库提交子模块指针。
2. 运行 `git fetch --tags origin`，再运行 `npm run release:prepare`。脚本按上次正式发布以来的提交递增版本。破坏性变更升主版本，`feat` 升次版本，其余升补丁版本。用户指定版本时可运行 `npm run release:prepare -- 1.2.0`。
3. 核对并提交版本文件和锁文件，为发布提交创建同版本的 `vX.Y.Z` 注释标签，再推送提交和标签。GitHub Actions 构建 Windows x64 NSIS 安装包，上传安装包、Tauri 更新签名和 `latest.json` 后发布正式 Release。

发布说明根据上次正式发布以来的提交生成，也可在 `.release-notes/vX.Y.Z.md` 提供编排好的说明。构建使用仓库的 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 和只读 `KIT_DEPLOY_KEY`。更新签名私钥需在 Git 之外备份并在后续版本沿用。本机生成的首发密钥位于被 Git 忽略的 `.release-keys/`。

可在 GitHub Actions 手动运行 `Publish Windows installer`，输入已推送的版本标签来重试。完成后核对正式 Release、安装包和更新清单。Windows 安装版从发布页的 `latest.json` 检查更新，使用 `src-tauri/tauri.conf.json` 中的公钥校验安装包。
