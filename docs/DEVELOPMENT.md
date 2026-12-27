# 开发环境与清理方式

## 需要的工具

| 工具 | 用途 | 安装位置／方式 |
| --- | --- | --- |
| Node.js 与 npm | TypeScript、Vite 和 Tauri CLI | 使用本机已有的 Node.js，不额外安装一套；项目 `.npmrc` 使用 npm 官方仓库 |
| Git | 版本管理 | 使用本机已有的 Git |
| Rustup + Rust MSVC 工具链 | 编译 Rust 核心 | 本项目 `.toolchain/`，由脚本临时加入当前进程 PATH |
| Visual Studio 2022 Build Tools 的 C++ 工作负载 | Windows 原生链接与 SDK | 微软标准安装器管理，系统级唯一一套 |
| WebView2 Evergreen Runtime | 界面渲染 | Windows 11 通常自带 |
| PDFium | 本地 PDF 预览与保真导出 | 开发脚本从固定版本下载到项目 `.tools/pdfium/`，校验 SHA-256 |

不需要单独安装 Python、Qt、Chromium 或全局 npm 包。`.toolchain/`、`.build/`、`node_modules/`、`dist/` 都被 Git 忽略。项目脚本仅修改当前 PowerShell 进程的环境变量；关闭窗口后不改变系统 PATH。

## 本机启动

```powershell
cd <克隆仓库所在目录>\keye-desktop
npm ci
.\scripts\dev.ps1
```

`scripts/env.ps1` 指定 Rust 工具链、构建目录、项目内开发资料库和 PDFium 路径。直接在普通命令行运行 `cargo` 可能找不到项目内工具链，这是有意设计；请经项目脚本运行。首次 Rust 构建会下载依赖，耗时和磁盘占用可能较大；缓存与构建产物都留在项目目录。开发资料位于 `.build/dev-data/`，**清理构建缓存时不要删除这里**。

开发启动会先构建前端，再用本地静态服务打开窗口，避免窗口显示后临时编译前端造成长时间的“正在打开资料库”。修改前端代码后需重启开发程序才能看到变化。首次或 Rust 依赖变更后的编译仍可能较久，但发生在窗口出现之前。开发配置单独优化了图片处理依赖，便于测试大量页面的导入。

Rust 开发构建使用 `debug = 1`（有限调试信息），以减少完整调试符号的磁盘占用；Windows MSVC 默认将调试信息放在独立的 PDB 文件中，不设置该平台不支持的 `split-debuginfo = "unpacked"`。首次切换编译配置时 Cargo 可能重编部分依赖，之后继续复用新配置的缓存。既有 `.build/cargo/debug/` 产物不会自动删除；只清理 PDB 也可能让 Cargo 重新生成相应产物，不能保证完全没有编译开销。

Tauri 的 `useLocalToolsDir` 已启用。日常开发默认不构建安装包；测试安装包由 `scripts/package.ps1` 显式生成。

仓库只保留 Windows 打包所需的 `icon.ico` 和源 SVG。Tauri 图标命令生成的 Android、iOS 等变体留在本地但不入库，需要扩展平台时可用 `npx tauri icon public/app-icon.svg` 重新生成。

`pwsh -NoProfile -File scripts/check.ps1` 执行前端构建、Node 单元测试、Rust 编译检查和库测试；缺少 Rust 工具链或任何检查失败都会返回失败。加 `-Desktop` 会再构建当前桌面程序，启动隔离窗口，实际点击右上角关闭按钮并确认进程退出。`scripts/build.ps1` 编译应用程序本体，不制作安装包；`scripts/package.ps1` 制作签名 NSIS 安装包和更新清单。安装、卸载与应用内更新仍需实机验收。

## 恢复和清理

下载诊断日志位于当前资料库的 `logs/downloads.jsonl`；默认开发版对应项目内 `.build/dev-data/logs/downloads.jsonl`。每次图片请求记录任务、页码、尝试次数、HTTP 状态、响应类型、字节数、耗时和失败阶段。日志不记录账号凭据、完整资源网址或响应正文；超过 4 MiB 时轮换，仅保留当前文件和一份历史文件。任务临时文件清理不会删除诊断日志。记录失败不阻断下载，可从开发启动的错误输出确认日志写入情况。

正式构建只保留失败请求和缺页事件，不写入逐页成功日志。`#[cfg(test)]` 测试代码不会进入正式程序，`scripts/dev/` 与 `scripts/inspect.ps1` 不属于安装包资源；远程调试端口只由显式的开发启动脚本开启。开发构建的数据默认回落到项目内目录，正式构建忽略 `KEYE_DEV_DATA_DIR`，防止环境变量混淆两种数据位置。

下载容错回归测试：加载 `scripts/env.ps1` 后执行 `cargo test --manifest-path src-tauri/Cargo.toml --locked --lib`。平台测试使用本地 HTTP 模拟服务重现第 30 页返回 HTTP 200、JPEG 类型但 0 字节的场景，检查另外 39 页继续下载；资料库测试检查 39 页连续页序、39 页 PDF 导出，以及已有缺失空位迁移后排除、裁剪、阅读位置保留和重复打开的幂等性。

开发阶段的测试资料**就在本项目** `.build/dev-data/`，重新编译不会清除。若只想清理缓存，关闭程序后可以删除 `.build/cargo/`、`dist/`、`node_modules/`；保留 `.build/dev-data/`。项目专用 Rust 位于 `.toolchain/`。Visual Studio Build Tools 请通过 Windows“已安装的应用”或 Visual Studio Installer 卸载，不手动删系统文件。

官方安装说明：[Tauri Windows 前置条件](https://v2.tauri.app/start/prerequisites/)、[Rustup](https://rustup.rs/)、[WebView2 分发](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)。

## 自动测试与窗口回归

```powershell
npm test                                           # 离线 Node 测试，不启动窗口
pwsh -NoProfile -File scripts/check.ps1             # 前端构建 + Node 测试 + Rust 测试
pwsh -NoProfile -File scripts/check.ps1 -Desktop    # 再验证原生关闭按钮
pwsh -NoProfile -File scripts/dev/test-workbench-live.ps1 # 完整工作台窗口回归
```

`scripts/tests/` 只放离线单元测试，`npm test` 自动发现该目录中的测试，不会误启动窗口或连接正式更新源。覆盖保存失败与撤销、连续整理、图片缓存和裁剪、超时重试、公告与更新策略、安装兼容，以及窗口关闭时的保存保护、重复请求和销毁权限。旧界面的整理与更新策略测试继续保留；重复的旧图片测试已合并到共用图片测试中。

`scripts/dev/` 保留需要真实窗口的检查及调试工具。已删除依赖旧入口、直接操作日常开发资料库的 `check-pages`、`check-navigation` 和 `check-crop*` 脚本；其主要行为由当前工作台的隔离回归和 Rust PDF 测试验证。

窗口回归自动构建当前代码并启动预览服务；若 5173 已有服务，先核对页面与当前构建一致。测试只关闭自己启动的服务和应用，资料保存在独立 `.build/workbench-qa-*` 目录，报告在 `.build/workbench-review/`。关闭专项不需要 Python；完整窗口回归需要 Python 与 Pillow，公告和更新使用固定样例，不请求线上公告或安装更新。关闭测试使用真实鼠标输入，检查按钮命中、保存阻止关闭、重复点击、异常后重试、页面重绘后的按钮以及最终进程退出。

示例多标签交互的 `workbench-tabs.test.mjs` 仍作为可选设计检查，不纳入默认测试。调试工具 `scripts/inspect.ps1` 使用 9222 端口；隔离窗口测试使用 9223，不连接日常开发窗口。Rust 库测试使用临时目录，覆盖资料持久化、缺页迁移和 PDF 导出的页数、裁剪尺寸。

## 课表接口回归

使用开发资料库运行 `pwsh -NoProfile -File .\scripts\inspect.ps1`，连接学校平台，等待自动扫描结束。在另一个 PowerShell 7 窗口运行以下命令。参数分别是起始日期和周数（1–8），建议覆盖无课周与正常教学周的交界。

```pwsh
node scripts/dev/check-schedule.mjs 2026-08-24 5
```

脚本调用真实课表接口，逐周查询转写课次，再对照课件整段扫描的日期和课次 ID，检查空周、单日、跨周、排序与去重。它会临时改变扫描结果，结束时尝试重新扫描原日期范围。测试期间请勿切换账号、修改日期或开始下载。报告只输出日期、数量和检查结论，不导出课件或转写。调试端口仅供本机开发使用，完成后关闭调试版。
