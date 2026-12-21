# 用 AI 生成 RefBoard 参考板

RefBoard MCP 是独立的本地程序，通过标准输入输出接收工具调用。它生成 RefBoard 0.4.0 可直接打开的 `.refboard` 工程。

## 在 Codex 里试用

从 [MCP 发布页](https://github.com/a183508996-coder/RefBoard-Rust/releases/tag/mcp-v0.1.0) 下载 Windows x64 可执行文件，放在稳定的本地路径下，再添加到 Codex。

```powershell
codex mcp add refboard -- 'C:\Tools\RefBoard-MCP-0.1.0-x64.exe'
codex mcp list
```

打开新会话后，把素材目录和新工程路径发给 AI。例如：

> 用 RefBoard MCP 处理 D:\设计\咖啡厅参考里的图片，包含子文件夹。名称里有「木」「石」的归为材质，有「吊灯」「灯带」的归为灯光。其他图片归为待整理。每组三列，保存为 D:\设计\咖啡厅参考板.refboard。

工具按相对路径、关键词或子文件夹名称分组。逐张指定标签的优先级最高，其次是按顺序匹配的关键词规则，再其次是子文件夹名。其余图片默认使用「未分类」。第一版处理文件名与目录结构，图片画面本身需要另外提供给有视觉能力的 AI 才能按内容判断。

- `list_images` 列出目录内图片的相对路径，支持分页和可选递归。
- `create_project` 读取图片尺寸、生成标签组和标题、保留比例排成网格，再写出新工程。
- 工程引用原图路径，移动工程时要同时保留原素材所在的位置。输出文件的父目录须已存在，遇到同名文件时工具会返回错误。
- 无法读取尺寸的图片会跳过，工具会回报数量及文件名示例。扫描不会跟随目录联接或符号链接。

## 构建和验证

需要 Rust。MCP 程序独立构建，运行时不需要启动 RefBoard 或安装 Node.js。下方验证脚本使用 Node.js 24+。

```powershell
cargo build --release --locked --manifest-path .\mcp\Cargo.toml
node .\tests\mcp-e2e.cjs .\mcp\target\release\refboard-mcp.exe
```
