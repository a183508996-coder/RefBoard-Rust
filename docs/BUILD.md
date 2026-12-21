# 构建 RefBoard Rust 版

Windows 10/11 x64。需要 Rust MSVC 工具链、Visual Studio C++ 构建工具、Windows SDK 和系统 WebView2 Runtime。桌面程序使用系统已安装的 WebView2；普通用户运行 EXE 无需安装 Rust 或 Node.js。

```powershell
rustup default stable-msvc
cargo build --release --locked
.\target\release\refboard.exe
```

发布构建用 `tools/build-rust.ps1`。脚本重映射编译器嵌入的源码、依赖和用户目录，产物位于 `target/publish/release/refboard.exe`。

测试脚本需要 Node.js 24+，使用临时用户目录与合成图片。视频测试接收自备的本地 2:1 MP4 测试素材。

```powershell
cargo test --locked
node --test tests/shortcuts.test.cjs
node tests/rust-desktop.cjs .\target\publish\release\refboard.exe C:\fixtures\panorama.mp4 validation.json
node tests/benchmark.cjs C:\fixtures\RefBoard-0.3.7-x64.exe .\target\publish\release\refboard.exe benchmark.json
```

可设置 `REFBOARD_TEST_HEIC` 或 `REFBOARD_TEST_INSV`，再执行成品测试，分别验证真实 HEIC 与 Insta360 原始双文件。测试数据均应留在本地。

应用数据默认放在 Windows 的 `%APPDATA%\io.refboard.desktop`。若检测到旧版偏好，会在读取时兼容旧版设置。旧工程引用的素材仍保留在原路径，迁移电脑时需一起复制。可用 `REFBOARD_PROFILE` 改用指定的绝对路径，例如测试目录。
