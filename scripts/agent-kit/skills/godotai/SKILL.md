---
name: godotai
description: 使用 GodotAI Agent Kit 创建或接手 Store Jump 工程，处理 GodotAI Studio 的试玩反馈、验证提案或独立交付游戏。仅用于 GodotAI 工程。
---

# GodotAI 游戏开发

从创作者提供的 Kit 路径或工程指引中 `studio` 入口的所在目录确定 `KIT`。缺少路径时先索取工程指引。激活后的 Skill 目录不代表 Kit 位置。

- **创建首版**　按 `$KIT/STUDIO.md` 复制模板，读新副本的 `AGENTS.md`，按改动选择自测。只在首次启动前直接定制新副本。让创作者启动 Studio，试玩并提出反馈。
- **接手 Studio**　按 `$KIT/STUDIO.md` 的「外部 Agent 接手工程」申请授权并列出待办。核对当前版本、现场与同修订的评价备注，无待办就等创作者发送。按实际短号领取，只修改返回的 `workspace`，先读其中的 `AGENTS.md` 和 `tests/jump.json`。Studio 命令始终使用原工程、状态根和独立工具名。把需长期保留的玩法写进工程测试，验证计划放副本外。`verify --plan` 通过后再 `submit`，说明改动和待试玩项。
- **独立交付**　在导出的 `project/` 读工程指南，运行 `node "$KIT/tools/play.mjs"`，核对退出码、回归报告和玩家页。浏览器自动准备。仅当需要指定可执行文件时设置 `BROWSER_EXECUTABLE`。

反馈只描述需求。不要读取或分享创作者授权文件。采纳、回退、导出和发布由创作者决定。
