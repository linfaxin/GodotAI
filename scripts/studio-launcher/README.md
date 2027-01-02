# GodotAI Studio · Linux x86_64

在图形桌面上准备 Node.js 24（含 npm 和 npx）。首次启动需要联网、浏览器所需的系统库和可写可执行的用户目录。无需预装 Godot、Python、Chromium 或 AI 客户端。

使用维护者提供的启动包。在有本地 .tgz 的目录运行以下命令，文件名随版本变化。

```sh
npx --package=./godotai-studio-0.1.0-alpha.10.tgz godotai-studio
```

请先确认包来源并校验摘要。首次启动会准备匹配的 Kit 和 Chromium。保留终端，在本机工作台选择终端列出的 studio-access.json。不要分享它。点击「试玩并录制」，点画面、按空格，落地后点「标记此刻」。发送后可分别查看文字和现场送达状态。仅试玩不保存本局现场。

按 Ctrl+C 停止。用同一账号重开。离线时运行终端打印的本机重开命令，避免 npm 访问注册表。默认工程位于 ~/GodotAI/Store Jump，Kit、浏览器和工作台配置位于用户数据目录的 godotai-studio，历史位于用户状态目录的 godotai-studio。清除浏览器数据可能丢失未送达的录制或草稿。请保留原 Kit 和状态目录。

Kit 丢失时，可使用整包 SHA-256 相同的内嵌包或 HTTPS 启动包恢复。若提示历史不完整，请先恢复对应的原文件。

## Agent 只安装 Kit

从可信 Skill 指定的固定地址下载 tgz，校验外层 SHA-256 后，在新临时目录内使用独立 npm 缓存。

```sh
npm_config_cache="$PWD/npm" npx --yes --offline --package="$PWD/godotai-studio-0.1.0-alpha.10.tgz" godotai-studio --install-only --json
```

该命令不创建或打开示例。成功输出一行 JSON，`kit` 是绝对路径，`version` 是发行版本，`sha256` 是内部 kit.tar.gz 的摘要，`kitId` 只标识站点清单。去掉 `--json` 仅打印路径。安装失败检查标准错误和退出码。安装完可清理临时目录，务必保留用户数据目录下的 Kit 与浏览器。

新工程用 `studio start --project 绝对路径 --new-project`。已有工程运行中直接申请授权，停服后用原 Kit 的 `studio start --project 绝对路径 --resume`。沿用原有 `--state` 设置。开发工具通过「外部工具」复制指引，由创作者批准访问。详见 Kit 根目录 STUDIO.md。
