# 第三方依赖

RefBoard 源码使用 MIT。桌面宿主使用 Tauri、Wry 和 Tao（MIT 或 Apache-2.0），渲染使用 Windows 已安装的 Microsoft Edge WebView2 Runtime。程序包通过 WebView2 Loader 与系统运行时通信。

HEIC 解码使用 zune-heic（MIT、Apache-2.0 或 Zlib）。PureRef 2.x 文件互操作参考 LazyRef 的 MIT 格式文档，致谢和原许可位于 `assets/licenses/LazyRef-MIT.txt`。SQLite 由 rusqlite 的 bundled 构建提供。

源码随 `Cargo.lock` 记录依赖，发行附件 `THIRD-PARTY-LICENSES.zip` 收录 Windows 构建依赖的软件包许可和清单。
