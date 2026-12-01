# 概要

gogoSync 是一个跨平台的同步助手桌面软件，支持自动根据设置同步本地和远端的文件，支持协议webdav、sftp、smb、git等方式同步
通过tauri构建跨平台桌面程序，基于我的my-tauri-ui-kit项目进行开发。

my-tauri-ui-kit是我的tauri快速开发框架，里面有demo例程和一些通用组件，节省重复造轮子的花费。
我希望将此项目作为子仓库存放于本项目中使用。如有涉及到通用性的修改、bug修复、新增通用组件，直接在这个子仓库中修改开发，以便于其他项目同步使用和优化。
仓库地址
https://github.com/firestaradmin/my-tauri-ui-kit.git

## 首版

主页显示最近的同步项目卡片，支持置顶、添加或加入项目、连接测试、预览和立即同步。
Windows 本地目录分别通过 SMB 或 WebDAV over HTTPS 与 NAS 同步，允许两台电脑加入同一项目。同步策略和边界见 [同步设计](docs/sync-design.md)。


## TODO
项目可以分类，自定义标签来分类。主页可以筛选分类或者搜索项目
忽略文件设置功能-.gogosyncignore
导入远端已有的同步项目，恢复本地手动移动的同步项目
迁移项目本地文件夹
GIT 同步管理功能
webdav备份同步设置
检查新版本和自动下载更新功能
托盘图标
托盘右键菜单
开机自启动
