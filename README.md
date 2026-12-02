# gogoSync

gogoSync 使用 `my-tauri-ui-kit/examples/demo-keen` 的桌面框架。主页展示最近的同步项目，可置顶项目，也可通过「更多操作」预览文件传输和查看同步日志。每个项目默认保留最近 100 条，可在「同步设置」修改。点击项目名称可进入项目配置页，按 Esc 返回列表。

## 本地开发

准备 Rust 和当前操作系统所需的 Tauri 构建依赖，以及 Node.js 22.12+（建议使用 LTS 版本）。在项目根目录运行：

```sh
git submodule update --init --recursive
npm ci
npm run tauri dev
```

仅预览前端时运行 `npm run dev`。构建桌面应用时运行 `npm run tauri build`。

## 版本与更新

应用版本以根目录的 `package.json` 为准。「设置 / 关于」和 Tauri 安装包读取同一份配置。

1. 提交本次改动。如果涉及 Kit，先推送 Kit 提交，再提交主仓库的子模块指针。
2. 执行 `git fetch --tags origin`，再运行 `npm run release:prepare`。脚本依据上次正式发布以来的提交递增版本。破坏性变更升主版本，`feat` 升次版本，其余升补丁版本。可用 `npm run release:prepare -- 1.2.0` 指定版本。
3. 提交版本文件，为该提交创建同版本的 `vX.Y.Z` 标签，然后推送提交和标签。GitHub Actions 构建 Windows x64 NSIS 安装包，生成更新签名和 `latest.json`，上传完成后发布正式 Release。

发布说明根据上次正式发布以来的提交生成，也可在 `.release-notes/vX.Y.Z.md` 提供编排好的说明。构建依赖仓库的 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 和只读 `KIT_DEPLOY_KEY`。更新签名私钥需在 Git 之外备份并在后续版本沿用。本机生成的首发密钥位于被 Git 忽略的 `.release-keys/`。

可在 GitHub Actions 手动运行 `Publish Windows installer`，输入一个已推送的版本标签来重试构建和发布。

安装包可从 [GitHub Releases](https://github.com/firestaradmin/gogoSync/releases) 下载。应用内检查、下载和安装还需接入 Tauri 更新器。

## 连接 NAS

1. 在主页点 **添加项目**，选择本机目录。用 **添加远端路径** 加入 Windows 可访问的 SMB 共享路径或 WebDAV HTTPS 地址。所有入口指向同一个 NAS 目录，可用上移和下移调整自动尝试顺序。
2. 每条路径后方可单独 **测试连接**。「更多操作」里的 **同步预览** 和卡片上的 **立即同步** 按配置顺序选择可用入口。也可以从 **立即同步** 右侧的菜单选择本轮直接使用的入口。
3. 另一台电脑选择自己的本地目录，配置指向同一个 NAS 目录的可用入口即可加入。填入同步间隔后，桌面应用运行时会定时执行。

公网远程访问使用 WebDAV HTTPS。NAS 需要提供受信任的证书，Windows 的 SMB 路径需要先通过系统建立访问。首版保留删除项和冲突文件供人工处理。详细约定见 [同步设计](docs/sync-design.md)。

移动本地项目时，请一起移动 `.gogosync/`，再从原项目卡片编辑本地路径。要查看应用数据目录，在左侧选择 **同步设置**，点击 **打开数据库目录**。远端清单、本地项目状态和应用数据库的区别见 [数据存放位置](docs/storage.md)。

## UI Kit

`my-tauri-ui-kit/` 是私有 Git 子模块，从源码构建需要 Kit 的读取权限。gogoSync 的应用代码在 `src/` 和 `src-tauri/`，Vite 通过 `file:./my-tauri-ui-kit` 直接引用子模块中的组件、主题和字体源码。

通用组件和修复在子模块中开发。先在 UI Kit 仓库提交并推送共享改动，再在 gogoSync 中提交更新后的子模块指针。
