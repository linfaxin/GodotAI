# GodotAI Agent Kit

面向 Linux x86_64 和 Node 24。把 Godot 4.8 Full/debug 站点、编译器、试玩工具和一个可编辑的 Store Jump 工程装在同一个压缩包里。首次使用自动准备 Chromium。用户的图形桌面需有浏览器所需的系统库。构建机另需提供 cc 来编译随包导出工具。

## 快速启动与分发

解压后运行 `./kit/studio start --demo`。初次运行创建独立的 Store Jump，准备浏览器并打开页面。以后用同一命令重开。详见 [Studio 指南](../studio/README.md)。

在生成同批 Kit 后运行以下命令，可得到可离线传递的本地 npm 启动包。仅覆盖 Linux x86_64。构建过程不会发布包。

```sh
pnpm build:studio-launcher --kit "$OUT/kit" --out "$OUT/local" --embed
npx --package="$OUT/local/godotai-studio-0.1.0-alpha.10.tgz" godotai-studio
```

### 生成可独立安装的 GodotAI Skill

预览版交付一个内嵌 Kit 的 tgz 和 `godotai/SKILL.md`。构建 Kit 时设置 `GODOT_SOURCE`。准备一个固定、带版本文件名的 HTTPS 地址，先用受控地址演练。以下命令只生成本地文件。

```sh
: "${TGZ_URL:?指定以 /godotai-studio-0.1.0-alpha.10.tgz 结尾的 HTTPS 地址}"
GODOTAI_STUDIO_TGZ_URL="$TGZ_URL" pnpm build:studio-launcher --kit "$OUT/kit" --out "$OUT/preview" --embed
```

生成器从归档读取 Skill 原稿与许可声明，在封包后将地址、外层 SHA-256、版本和内层 SHA-256 写入 `$OUT/preview/godotai/SKILL.md`。分发前人工核对同版第三方许可、下载地址和两个摘要。换渠道时保持已验收的 tgz 字节不变，只替换公开 Skill 中的下载地址，再复验下载与首次安装。不要将外部摘要写回 Kit。已有的 `--url` 仍指向外置 kit.tar.gz，仅用于分离式启动包。

使用者从可信渠道取得生成的单文件 Skill，放在 `~/.agents/skills/godotai/SKILL.md` 或直接让客户端读取。不要覆盖已有版本。新会话明确请求使用 GodotAI，例如「做一个连续跳三次才通关的游戏，启动 Studio 给我试玩」。Agent 应先完成首版定制和自测。详见[启动包说明](../studio-launcher/README.md)。

## Studio 连续反馈

首次在新工程根目录运行 `"$KIT/studio" start --project . --new-project`。服务已运行时直接申请授权，停服后用同一 Kit 执行 `"$KIT/studio" start --project . --resume`。如指定过 `--state`，所有命令都沿用原值。向自己的客户端提供「外部工具」中的工程指引，核对名称后再授权。客户端可直接读取 `$KIT/skills/godotai/SKILL.md`。首次使用、按工程激活 Skill、验证和交接见随包 [STUDIO.md](../studio/README.md)。不要将授权文件放进工程。

## 生成开发包

在仓库根目录运行。使用项目指定的 pnpm 10.11 和 npm。构建发行包时将 GODOT_SOURCE 指向与站点构建报告一致的 Godot 源码，随包核对并附上引擎许可。首次安装与打包需要依赖源或已填充的本地缓存。

```bash
set -euo pipefail
pnpm install --frozen-lockfile
pnpm build
pnpm test:agent-kit
: "${FULL:?请把 FULL 指向完整的 Full/debug 站点}"
OUT=$(mktemp -d)
pnpm build:agent-kit --site "$FULL" --out "$OUT/kit"
echo "$OUT"
```

使用同一版本的站点和工具。传入包含 `manifest.json`、`engine-release.json`、`.playground/` 和 `playtest/store-template.json` 的站点根目录。输出必须是站点外的新目录。直接分发解压版时，交付 `kit.tar.gz` 和外部校验文件 `kit.tar.gz.sha256`，把可信摘要单独告知接手人。

若没有站点，先按 [Godot 4.8 构建说明](../../docs/godot-4.8.zh-CN.md) 准备干净的上游 Git 检出、Emscripten 6.0.12、SCons 4.10、Python zstandard 和带 glTF 的官方 4.8 编辑器。在有 Git 提交记录的仓库根目录、完成 `pnpm build` 后运行以下命令。构建目录须位于两份源码树之外。

```bash
set -euo pipefail
: "${GODOT_SOURCE:?Godot 源码目录}" "${GODOT_IMPORTER:?4.8 编辑器可执行文件}"
test "$(git -C "$GODOT_SOURCE" rev-parse HEAD)" = 6b1d9928daae3867beddb1110a99468b4b09cf34
WORK=$(mktemp -d)
node scripts/test/check-godot-48.mjs "$GODOT_SOURCE"
node scripts/test/build-browser-engine.mjs --godot-source "$GODOT_SOURCE" \
  --build-dir "$WORK/engine" --out "$WORK/full.json" --target template_debug \
  --profile full-engine-v1 --execution-model window --jobs 4
FULL="$WORK/site"
GODOT_SOURCE="$GODOT_SOURCE" GODOT_IMPORTER="$GODOT_IMPORTER" GODOT="$GODOT_IMPORTER" \
  node apps/playground/scripts/build.mjs --engine-report "$WORK/full.json" \
  --profile full-engine-v1 --target template_debug --execution-model window \
  --work-dir "$WORK/build" --out "$FULL"
```

## 解压、试玩和继续开发

在新目录下放入两个交付文件。核对可信摘要后解压。

```bash
set -euo pipefail
sha256sum -c kit.tar.gz.sha256
tar -xzf kit.tar.gz
export KIT="$PWD/kit"
```

默认由配套 Playwright 自动准备完整浏览器，预热后可离线使用。需要手动设置时可将 `BROWSER_EXECUTABLE` 指向匹配的浏览器绝对路径。首次使用在解压目录中复制模板。

```bash
test ! -e my-game
cp -R "$KIT/starter" my-game
cd my-game
```

**Studio 提案**按[工程指南](starter/AGENTS.md#按改动选择自测)选择自测。`verify --plan` 已包含候选完整回归，核对结果后用 `submit` 提请创作者验收。无需另跑下方交付脚本。

**独立交付**在工程目录运行完整脚本，检查玩家包并用带界面的浏览器验证。

```bash
node "$KIT/tools/play.mjs"
```

通过时打开打印的本机玩家页，使用隐身窗口关闭录制，点击「开始试玩」。点击游戏画面，按左右键和空格。确认人物移动、跳起、落地，且 Jumps 只增加一次。按 Ctrl+C 后确认服务关闭。该页面只供本机可信开发，勿转发端口。

**快速试玩**　调整画面或手感时，在工程目录运行 `node "$KIT/tools/play.mjs" --quick`。脚本检查 `game/` 后用内置输入录制 5 步，无需 `tests/`。只生成本轮的 `jump.godotrecord` 和 `web/`，跳过重演与断言。独立交付时去掉 `--quick`。

**完整回归**　默认命令运行全部用例，同一工程和入口可复用编译结果。录制中按 Ctrl+C，工具收到中断结果后会写出当前报告，跳过重演和剩余用例，以非零退出码结束。各次录制的 `artifactId` 必须一致，混用不同构建会停止试玩并返回非零退出码。这时请保存所有改动后重新运行。查看本轮目录中的 `test/result.json` 与 `test/jump.godotrecord` 排查错误。若仅业务断言失败，仍可从开局试玩，停止服务后退出码为 1。构建、录制、重演、版本或归档错误会阻止本次预览。修复后重新运行。归档、玩家包和存档按私有材料管理，确认无需排错后可清理本轮目录。

从[模板指南](starter/AGENTS.md)开始改游戏。独立移交源码时只复制工程的 `game/`、`tests/` 与更新后的 `AGENTS.md`，保留原版供恢复。接手人用同一 Kit，直接在收到的工程根运行试玩命令，无需再复制模板。

要复跑已验收的 Store Jump 两轮续改，按[示例工程指南](../../examples/store-jump/AGENTS.md)将示例文件复制到新的模板副本。在 `game/src/App.tsx` 调整向右加速和 R 重开的规则。原版和交接版共用 `Player.ts` 的碰撞查询、同一个 Driver 和 `@godot-js/react/game`。完整回归覆盖 5 个用例的 104 项检查，本次录制约占 180 MiB。见 [V5 的构建和复验命令](../../docs/design/jsx-first-author-api-v5.zh-CN.md#6-agent-kit-与-store-jump)。见[独立复验记录](../../docs/engine-next-stage.zh-CN.md#agent-独立续改试点)。

## 交付验收

保留构建时的 `OUT`，为仓库联测指定配套 Chromium 的绝对路径并导出 `BROWSER_EXECUTABLE`，再回到仓库根目录运行 Studio 测试和解压包联测。联测脚本不随包分发。

```bash
set -eu
test -x "$BROWSER_EXECUTABLE"
pnpm test:studio
mkdir "$OUT/check"
(cd "$OUT" && sha256sum -c kit.tar.gz.sha256 && tar -xzf kit.tar.gz -C check)
KIT="$OUT/check/kit"
test "$(readlink "$KIT/studio")" = tools/node_modules/@godot-js/playtest/scripts/studio/cli.mjs
cmp scripts/agent-kit/skills/godotai/SKILL.md "$KIT/skills/godotai/SKILL.md"
"$KIT/studio" help
node scripts/studio/startup-live.mjs "$KIT"
node scripts/studio/browser-live.mjs "$KIT"
node scripts/studio/handoff-live.mjs "$KIT"
```

保留来源提交、环境和整包摘要，交付通过验收的原压缩包。`kitId` 只标识站点清单。真实客户端换手和发布条件见[分发方案](../../docs/design/agent-kit-skill-p0-v3.zh-CN.md)，下列独立交付场景见 [R5 方案](../../docs/design/agent-kit-v1-r5.zh-CN.md)。

1. 在没有仓库和外网的环境中，从只读 Kit 复制模板，完成上述试玩。检查测试报告中录制、重演和跳跃的五项断言。
2. 首个会话做一关持币到终点才通关的游戏，扩充回归用例。独立试玩者验证空手到达、原地起跳、重复拾取和持币到达。提供一条可复现的反馈，修复后重试原路径和另一条路径。如需使用故障副本，明确记录。
3. 在独立目录让无前文的会话只拿 Kit 和可编辑工程。先重建并验证旧版，再提出增加重开的需求。检查重开后本局状态清空、关卡仍可完成、旧用例和新增用例通过。

### 首次实测记录

基于 GodotAI `dee3a763` 加本次工具改动，使用 Godot 4.8-stable、Node 24.19.0 和 Chromium 154。在同一台 Linux x86_64 机器上，分别隔离工作目录和外网，挂载只读 Kit。此结果只覆盖这次交接。

- 原版 Store Jump 通过 5 项检查。故意改错第 1 步的预期后，仍可试玩，退出码为 1。
- 首个会话完成 Moon Gate。独立试玩发现空手在门前跳起会丢失锁门提示。修复后，原路线和直接取币路线都能按规则通关。
- 新会话在含中文和空格的目录先复跑旧版，31 项检查通过，重建的 PCK 与交接前逐字节相同。加入 R 重开后，4 个用例共 63 项检查通过。Chromium 键盘试玩验证了局中重开、通关后重开和再次通关。
