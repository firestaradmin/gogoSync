# gogoSync 开发指南

- 开发界面时优先检查并直接使用 `my-tauri-ui-kit/` 的组件、设计令牌和 `examples/demo-keen` 接线。应用首页显示最近同步项目，置顶项目排在前面。
- 通用组件的变更、新组件和通用缺陷修复在 UI Kit Git 子模块中完成，供其他项目复用。共享改动发布后在 gogoSync 中更新子模块指针。gogoSync 的项目管理、同步策略和协议适配放在主仓库。
- 改动 NAS 入口、多设备状态、冲突、定时同步或文件操作前，阅读 [同步设计](docs/sync-design.md)。产品范围见 [SPEC.md](SPEC.md)，源码构建见 [开发与发布](docs/development.md)，实际使用见 [README.md](README.md)。
- 发布版本或重试发布前，阅读 [gogoSync 版本与发布](docs/development.md#版本与发布) 和 [AI 发布指引](my-tauri-ui-kit/templates/github-release/release-for-agents.md)。正式 Release 目标为 `firestaradmin/gogoSync`。Kit 和 Demo 只随代码维护，Kit 变更通过子模块提交进入安装包。
