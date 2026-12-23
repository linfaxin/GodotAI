# GodotAI Agent Kit V1　精简实施方案

**R5 · 基于 [dee3a763](https://github.com/linfaxin/GodotAI/tree/dee3a763863f48dbea1d6b106e4a5fa87697c3f7) 的三会话评审**

**实施状态**　已完成一次从 Store Jump 创建 Moon Gate、独立试玩、修复和无前文交接。构建与运行步骤见[使用指南](../../scripts/agent-kit/README.md)。后续维护本方案和使用指南。早期评审稿已归档为 [R2](archive/agent-kit-v1-r2.zh-CN.md)、[R3](archive/agent-kit-v1-r3.zh-CN.md) 和 [R4](archive/agent-kit-v1-r4.zh-CN.md)。

首版只支持 Linux x86_64、Node 24、Chromium 和 Godot 4.8 Full/debug。使用 TypeScript、GodotJS 和已有 Store Jump。主会话给出需求和验收条件，子会话直接写工程。暂不建设模型、编排服务或通用游戏框架。

## 1. 与 R4 相比，先删掉什么

| R4 计划 | R5 决定 | 何时值得再做 |
|---|---|---|
| 统一 `godotai` CLI、配置、项目锁、doctor 和结果协议 | 沿用 `godotjs`、`godotai-playtest` 的命令和原始错误。只附一个固定场景的本地试玩脚本 | 第二种工程确实需要不同入口，或同一步配置错误反复发生 |
| 两套模板、通用预览宿主、独立重启和缓存管理 | 只交付 Store Jump，复用现有播放器。改完重跑，退出即关闭 | 有明确的非 Store 项目需求，或实测反复启动成为主要耗时 |
| API 查询命令、入口静态分析和独立开发指南 | 一份工程内 `AGENTS.md`，指向真实代码、匹配声明和现成命令。固定 `start` 入口，由实际启动验证入口 | 记录到具体、重复的查错瓶颈后再补对应能力 |
| 新的分发清单、专用导出器和版本锁 | 预装目录压缩交付，沿用站点清单。交还完整工程副本，改动前保留上一版 | 存在多人长期协作或多版本并存的实际需求 |
| 五级验收、隐藏考题和自研回执校验器 | 一份公开回归测试、一次真实试玩、一次无前文交接。R4 的反例留给工具维护者 | 要比较多个模型、自动采纳变更或发布成功率时，再做隔离评测 |

普通项目预览、独立 PCK 发行、在线分享和多平台验证均不属于本次交付。在线采纳和数据库回退维持原来的后续安排。现有引擎、编译器和试玩协议保持不变。

## 2. 开发者拿到什么

```text
kit/
  tools/
    play.mjs              只负责串起现有测试和本机播放器
    node_modules/         已安装的工具及生产依赖，含 .bin/
  site/                   同批完整站点，保留隐藏文件
  starter/
    AGENTS.md             入口、可改文件、命令、操作和交接记录
    game/                 唯一游戏源码目录
    tests/jump.json       原有跳跃行为的公开回归测试
```

**组包时只做一次准备。** 从同一提交构建 [Engine 与 Project Tools](../../packages/project-tools/test/fixtures/packed-consumer.mjs) 和 [Playtest 包](../../scripts/build-playtest-kit.mjs)，安装生产依赖后整体打包，保留包内链接、入口执行位和许可证。使用者只需 Node 24 和可用的 Playwright Chromium。已有 Chromium 可通过 `BROWSER_EXECUTABLE` 指定路径。无需引擎仓库、安装依赖或自行编译 Godot。

- 先取得可追溯的完整站点。若需自建，按 [4.8 构建说明](../godot-4.8.zh-CN.md)准备源码和工具链，构建目录放在两份源码之外，使用 `full-engine-v1 / template_debug / window`。按[已有目标检查](../../scripts/test/store-parity-plan.mjs)核对 `4.8.stable`、单线程 Worker Direct、GameProbe 和 Input Script，后两者的 ABI 均为 1。完整复制站点（含 `.playground/`），在副本中清除派生的压缩文件与交付元数据，再用 `manifest.json` 的文件表验证原始资源。
- 从该站点的 `playtest/store-template.json` 用[现有工程读取器](../../packages/project-tools/src/project-document.ts)读取 Schema 4，确认配置与站点同为 `full-engine-v1`、脚本入口为 `res://src/start.ts`、导出为 `start`，将规范化后的 `files` 写进空的 `starter/game/`。只接受该已校验模板，不能写出目标根。保留 [模板装配](../../apps/playground/scripts/build-frontend.mjs) 已带的 Store、协议源码和 HUD。不要从其他提交手工拼文件。
- 发布者在压缩包之外提供整包 SHA-256。接手人使用相同的包。新机器先核对压缩包，再在可写的新目录复制模板。发布前隔离生产目录、断开外网，从只读工具目录实跑一次完整流程。

## 3. 从同一脚本试玩和验收

`tools/play.mjs` 是唯一的试玩脚本。它和 `node_modules` 同级，便于直接导入 SDK。先按[启动指南](../../scripts/agent-kit/README.md)解压到当前目录的 `kit/` 并准备浏览器。单独安装 Headless Shell 时请设置 `BROWSER_EXECUTABLE`。首次使用时复制一次模板。

```bash
set -euo pipefail
KIT=$(realpath ./kit)
test ! -e my-game
cp -R "$KIT/starter" my-game
cd my-game
node "$KIT/tools/play.mjs"
```

同一终端后续在工程目录运行最后一条命令即可。新终端先把 `KIT` 指向同一个解压目录。改玩法先读 `game/src/Player.ts`，场景在 `game/main.tscn`，HUD 和试玩绑定由 `game/src/start.ts` 负责。指南列出左右方向键与空格、一个修改示例、实际声明位置和常见失败处理。首轮沿用模板的 snake_case 绑定。只有需要定位类型错误时才单独执行下面的命令。

```bash
"$KIT/tools/node_modules/.bin/godotjs" check --project game \
  --release "$KIT/site/engine-release.json" --entry src/start.ts
```

### 本地试玩脚本的边界

1. 以脚本所在位置找到工具和站点，以当前目录定位 `game/`。核对站点版本。完整测试时读取 `tests/jump.json`，核对用例工程和入口。构建前拒绝游戏目录中的符号链接、`.env`、`.env.*`、`.npmrc`、录制和已有 PCK，只报告路径。在工程外建本轮临时目录 `$RUN`。
2. 调用包内的 `"$KIT/tools/node_modules/.bin/godotai-playtest" test tests/jump.json --site "$KIT/site" --out "$RUN/test"`。它负责构建、录制、重演和断言。即使退出码非零也读本轮 `result.json`，报告失败用例、步数和实际值。各用例分别构建工程。脚本比较本轮录制的 `capture.artifactId`，只允许同一构建进入试玩。缺报告、无归档、构建不一致、录制或重演失败时停止。如果录制与重演都成功，仅业务断言失败，仍可试玩。此时保留失败提示和非零退出码。
3. 复用包内的[静态服务函数](../../apps/playground/scripts/serve.mjs)。预览端口先绑定 `127.0.0.1`，得到带端口的地址 `$PREVIEW`。调用同一命令行工具的 `bundle-player "$RUN/test/jump.godotrecord" --include-runtime --out "$RUN/web" --preview-base "$PREVIEW"`。只取本次 `jump` 的完整归档，不再单独构建或使用 `--initial-only`。
4. 沿用[播放器](../../apps/playground/src/playtest-bundle-player.ts)的身份校验，给出地址前用 [readPckIndex](../../packages/engine/src/pck-index.ts) 核对单 PCK 目标为 `[4,8,0]`，不修改包头。仅在本机两个不同的随机端口提供 `web/preview/` 和 `web/player/`。两个端口均绑定 `127.0.0.1`，限制来源为这两个本机地址，避免沿用静态服务默认的通配跨域设置。工程、工具和原归档均不对外提供。
5. 打印玩家页地址。用新浏览器上下文打开，选择关闭录制，从开局操作。失败步以测试报告为准，玩家页不会自动重现失败。按 Ctrl+C 或运行出错时关闭两个端口，保留本轮结果路径。改完重跑，不做文件监听。

调画面或手感时可传 `--quick`。它用现有 `record` 命令和包内 5 步跳跃输入生成 `$RUN/jump.godotrecord`，再复用同一套玩家页打包、版本检查和端口清理。快速试玩无需 `tests/`，跳过重演和断言，交接前仍需默认命令完成验收。

## 4. 最小验收

### 公开用例

[模板中的 `tests/jump.json`](../../scripts/agent-kit/starter/tests/jump.json) 使用[已有项目测试格式](../../scripts/playtest-project-tests.mjs)。`project` 相对测试清单，`entry` 相对游戏目录。沿用[已有按键样例](../../scripts/playtest-kit/examples/jump.json)的时序，检查初始状态、首次按下、保持和松开，并确认跳跃计数只增加一次。

### 一次真实交接

[Store Jump 的原始逻辑](../../apps/playground/playtest-template-store/Player.ts)在首次跳跃后会延迟发放奖励，跳到一定高度也会设置 `reachedTarget`。新增金币和通关条件要能独立观察。专门试一次原地跳跃，确认分数变化或跳得足够高都不能代替拿币到终点。

| 谁来做 | 任务 | 如何判定 |
|---|---|---|
| 首个开发会话 | 在无引擎仓库的干净环境中，给样例增加一枚可收集金币和一个可空手到达的终点。持币到达才能通关。补一条对应业务测试 | 实际操作确认空手到终点不会结算，拿到后能通关，重复经过金币只计一次。原有跳跃测试也通过 |
| 独立试玩者 | 改变按键顺序，给出一条可复现反馈。没有自然缺陷时，明确标注使用故障副本 | 记录操作、预期和实际画面。旧版可复现，修复后同一路径及一条不同路径均符合规则。保留原测试 |
| 新接手会话 | 只拿同一 Kit 和可编辑工程，在独立环境的新路径跑通旧版，保存结果后再收到增加重开的需求 | 无前文、无需手改路径。新旧用例通过，真实重开清除本局状态，原关卡仍可完成。旧工程副本仍可恢复 |

交付只选入 `game/`、`tests/` 和 `AGENTS.md`，确认不含密钥、存档或临时文件。说明里记下 Kit 摘要、启动方法、已知问题和本次验证结果。回放片段可能含完整源码和初始存档，默认只交反馈文字及必要操作。保留修改前的工程副本即可。

**完成标准**是以上三步在目标环境跑通一次，期间无需人工修改游戏代码。测试报告、实际可玩画面和新目录重建结果缺一不可。能读取上个会话工作目录的接手者只算内部演练。一次成功不用于推断普遍成功率。

## 5. 回归要求

- 构建命令在 Node 24.1 与当前 Node 24 环境都应执行入口。缺少参数时返回用法和非零退出码，提供有效站点时生成完整工具包和校验文件。
- 多用例录制中按 Ctrl+C，收到中断结果后保留已经完成的用例和当前录制记录，跳过重演和剩余用例，以非零退出码结束。普通断言失败仍继续执行后续用例。
- 如果在同一次回归的两个用例之间将速度从 300 改为 360，即使各自的断言都成立，脚本也必须报错退出，不能打印测试通过或开放旧的玩家页。
- 同一工程分别运行快速试玩和完整回归，玩家页应加载同一个 PCK。只有完整回归能作为交付依据。保留用于排错的本轮文件，不引入缓存、文件监听或后台服务。
