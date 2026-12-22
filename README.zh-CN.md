# Still Running?

[English](README.md) · OpenCode Desktop · v0.1.0

**对话都关了，怎么还在跑？** OpenCode启动的开发服务器、文件监听器等子进程，可能在你离开对话后继续占用CPU、内存或端口。Still Running?把本机各个对话的后台进程放到一棵棵进程树里，让你看清谁还在跑，再决定是否停止。不需要额外的Web服务，也不会自动清理。

这是一个临时起意的Vibe Coding项目，完全借助neon/6.3a/opus5.5完成。

## 桌面版安装

1. 从Releases下载`opencode-still-running-v0.1.0.zip`，不要选GitHub自动生成的源码包。可用`SHA256SUMS`核对SHA-256。解压到固定位置，含`package.json`的文件夹就是插件目录，无需安装npm依赖或编译。
2. 在全局配置`opencode.json`或`opencode.jsonc`已有的`plugins`数组中追加该目录的URI。下例仅作示意，请替换盘符和路径，保留原有配置。不要单独注册清单或同时加载两份插件。

```json
{ "plugins": ["file:///X:/Plugins/opencode-still-running"] }
```

3. 保存后展开侧栏，点击左下角“OpenCode后台”中的“管理”，也可在主页或本机项目中输入`/procscope`。停用时只移除该配置项并保存，卸载时等插件卸载完成再移除解压目录。停用监控不会终止后台任务。

## 查看与处理

- “全部后台”跨对话展示进程树。展开分支、点选进程，可查看PID、CPU、常驻内存、运行时长、监听端口和已知归属。“未关联”列出无法确认对话的进程。
- 对话关闭后仍在运行的进程会触发侧栏提示。输入`/orphans`查看“已关闭残留”。提示不代表进程一定没用。
- 只有归属可靠的进程树才允许终止。未归属、推断不可靠、受保护或混合归属的树只读。先预览受影响的PID，再确认或取消。普通终止可能升级为强制终止，未保存的数据可能丢失。进程身份或树结构变化后需要重新预览。

## 适用范围

已在Windows上的OpenCode Desktop 2.6.6实测，桌面GUI使用实验性接口1.22。Linux和macOS有采集实现，未做同等桌面验证。这不是系统任务管理器：主要跟踪本机OpenCode服务的子孙进程、曾采样到的残留进程，以及Windows下可识别的同用户PTY任务。其他运行实例、远程任务或自定义PTY布局可能不在范围内。

权限不足、任务过短、采样前就脱离的进程都可能漏掉。归档、删除或经核实的单个标签页关闭可以作为关闭依据；关闭最后一页、同时关闭多页、多窗口或归属信息不足时，可能无法识别残留。切换焦点本身不代表对话已关闭。

可选的终端TUI使用服务端和`./tui`两个入口，按OpenCode 2.4.2类型检查，依赖宿主兼容的Solid和OpenTUI。侧栏按树计数，`/orphans`及别名`/procscope`打开已归属进程树管理，与桌面版全局视图不同。

## 源码构建

使用Bun 1.5.0，在仓库根目录运行：

```sh
bun install --frozen-lockfile
bun run build
bun run release:zip
```

保留完整工作区并加载构建后的`packages/opencode`目录，或解压`dist/release`中的独立ZIP，二选一。参阅[安全说明](SECURITY.md)和[贡献指南](CONTRIBUTING.md)。MIT许可。
