# 试玩归档

> 当前项目还没发布，不需要考虑向上兼容。开发和验收使用当前构建及匹配的运行资产。下文关于旧归档的说明仅描述已有行为，不承诺跨版本可用。

试玩归档入口位于 Playground 预览状态栏。Chromium Full/debug Direct 中，已绑定受控玩法 Store 的 Godot 原生项目与 React 项目均可新录制和接管分支。符合当前存储布局的已有归档可以读取，并用匹配的历史运行时核验。

1. 打开「试玩归档 → 打开试玩模板」，开始录制。使用方向键移动，空格键跳跃。也可选择「新建 React 项目」，按空格增加计数。准备期间关闭面板会取消本次录制。录制就绪后，首个试玩键开始推进。
2. 离开预览并结束录制。按物理步查看输入、Store、原生观测、玩法断言和已保存的反馈。也可在录制时填写反馈，用「结束录制并标记最后提交步」把它绑定到归档的固定构建和时间线。可导出 `.godotrecord`，或只分享反馈选段。
3. 在运行资产匹配的站点打开文件，选择时间线和目标步。默认 React 计数、指针与存档和 Store 试玩模板创建的归档可直接「浏览原画面」，在同一预览中拖动进度或切换时间线。第 0 步显示起始场景。从第 1 步起，可以点「恢复到该步」。继续原输入出现差异时，Playground 会从起点重跑至原记录末尾，并保存两次结果。移动平台模板恢复后可在同一个 Worker 中「从这里继续玩（新分支）」。其他模板和缺少有效检查点的帧会从起点核验到分叉点，重建原生物理现场。也可以直接使用「快进到该步」。
4. 候选验证要求从起点核验原路径至末尾。可用「快进到该步」，或使用检查点续跑失败后完整重跑的结果。检查点续跑成功时记录实际核验的后缀。保留原归档，打开项目副本并修改代码。选「验证修复」时，在修复检查框输入固定的 JSON 数组，要求原版至少一项未达标、候选全部达标且末步目标为真。选「回归检查」时，两版的末步目标都须为真。在[双跳关卡](../apps/playground/playtest-template/App.tsx)的 `src/App.tsx` 中开启 `allowDoubleJump`，要求 `reachedTarget` 通过，若第二次按下发生在第 15 步，保护至第 14 步并填写 `[{"at":15,"field":"/store/jumps","equals":2}]`。按实际录制替换步号。保持范围总是包含第 0 步。
5. 浏览器中断后可从「列出本地录制」恢复。显示的末尾步取自 SQLite 已提交的数据。未正常结束的档仍可查询或重跑到最后确认步。可以删除列表中所选的浏览器本地副本。

普通归档恢复或快进到历史步后，可选「从这里继续（替换独占后续）」并输入新操作。首个新帧与当前时间线独占的旧后续帧和反馈的替换一起提交。如果其他分支引用了这些帧，或所选步位于当前分支继承的前缀，Playground 会保留原路线并新建分支。开始输入前，可以重新打开面板并点击「取消操作」。想明确保留原路线时，可以选「从这里继续玩（新分支）」。

选择时间线后，可在「帧 ID」粘贴稳定 ID，再查看、恢复或快进到该帧。编辑物理步或拖动滑块会恢复按步号定位。恢复或快进成功后，接管会复核已停驻的帧。旧的本地链接仍可定位到对应浏览器中的归档和帧。

有稳定 ID 的反馈可用「复制反馈分享链接」。将链接和包含该反馈的完整归档或可执行片段一起交给接收方。接收方打开链接后，如果已有匹配的本地副本，Playground 会核对录制身份、来源时间线、帧 ID 和反馈 ID，快进到原帧并打开指定反馈。需要选择文件时，在面板中选取 `.godotrecord` 并点击「打开」。如果当前归档和链接提示的副本均不可用，而且浏览器保存了多个匹配副本，面板会请接收方选择共享的文件。导入文件匹配失败，或目标帧和反馈已失效时，Playground 会保留当前归档和预览。

想让 Agent 复现一次失败、尝试不同按法并交回可复演的分支，见[让 AI 试玩移动平台](#让-ai-试玩移动平台)。

## 控制录制归档大小

默认把运行资产逐项压缩到归档中。若多次录制同一发行版，Playground 可在开始录制前勾选「共享本地引擎」。每份本地录制仍有工程快照、PCK、帧、反馈和分支。录制所需的公共运行文件保存在同源浏览器存储中。下载归档或独立片段时会先校验、补齐这些资产。清理站点数据前请先下载要保留的归档。浏览器与 CLI 缓存相互独立。导入完整档会打开一份新副本，不会修复之前缺少缓存的录制。

CLI 在 `create` 或 `record` 上加 `--shared-engine` 启用共享。用 `repack` 生成新文件，不覆盖原档。先准备一个已用当前代码生成的 `run.godotrecord`，再执行以下命令。

```sh
export GODOTAI_ENGINE_CACHE="$HOME/.cache/godotai/engine"
node scripts/playtest-archive.mjs repack run.godotrecord --mode shared --out local.godotrecord
node scripts/playtest-archive.mjs inspect local.godotrecord
node scripts/playtest-archive.mjs repack local.godotrecord --mode portable --out deliver.godotrecord
node scripts/playtest-archive.mjs verify deliver.godotrecord
```

`inspect` 的 `sharedEngine` 表示是否依赖共享缓存。资产的 `byteLength` 是解码长度，`storedBytes` 是归档中的 BLOB 长度。共享模式下，运行资产依赖创建时的本机缓存，换机或交给浏览器前先导出 `portable`。缓存丢失仍可查询帧，可用同一构建的完整归档再执行一次共享转换补齐缓存。早期三列资产表与当前结构不同，需使用匹配工具读取或重新录制。详见[录制归档存储实施方案](design/playtest-archive-storage-implementation.zh-CN.md)。

CLI 默认缓存目录为 `~/.cache/godotai/engine`。分支、推进和 `migrate` 保留原档的资产存储方式。离线帧查询无需缓存，执行和交付则要校验运行文件。单个资产上限 110 MiB，最多 2,048 项，全部资产的原始长度之和与归档文件本身分别受 320 MiB 限制。压缩和共享都不能绕过解码总量检查。

## 从回看进入续玩

- **录制中**可展开已提交帧记录。手动选帧后，只有读取成功才能点「结束录制并回看」。读取失败时请重新选帧，或收起历史后回看末帧。停录时若面板书签已过期，面板会提示并重新读取首个可见帧。显式指定的旧帧 ID 仍会报错。运行时先处理已接收的输入，队列落盘后才定位。如果还有输入待消费，按提示恢复录制或稍后重试。尚未保存第一帧的接管可取消，返回来源帧。
- **浏览原画面**支持播放、暂停、停止、前后单帧、0× 保持和 0.25× 到 5× 变速。停止回到可见起点。播放按模拟时间推进，输入帧可能与相邻帧同刻。要区分它们，请单步或按帧 ID 定位。拖动时可看到已绘制帧和目标帧，暂停并等两者一致后才能为该画面写反馈、建分支或续玩。
- **继续原输入**从选定位置执行已保存的后续输入。松开浏览或停帧滑条、点击「快进到该步」后，即使还在定位也可以点一次「继续原输入」。面板会等目标确认，再从下一步开始。待播期间「导出归档」暂时禁用。点「取消待播」、改选帧、切档、关闭面板或定位失败都会取消这次续播。接管和保存反馈仍要等定位完成。末帧没有可续播的原输入。选择「从这里继续玩（新分支）」可保留原路线并录制新输入。具备完整起始状态和稳定帧 ID 时，第 0 步也支持新建分支。执行前按契约恢复并读回游戏，必要时从可执行起点重放。只读画面的绘制成功不能证明执行时的状态一致。
- **替换独占后续**会先显示预计删除的帧和反馈数。确认后到首帧落盘前，归档仍保留原后缀。尾部接管会续写，存在共享引用时会新建分支。接管前后的归档代次或受影响内容发生变化时需要重新定位。
- **创建可续玩副本**适用于可执行的只读片段。工作台先用原构建独立恢复到选中帧，然后另存为可写归档。副本保留来源、绝对步号、反馈和可见范围。工作台和 CLI 可以重放可见起点之前的输入。续玩和结束录制返回的范围均从可见首帧开始。若片段从中段开始且缺少输入前缀，必须具备可独立恢复并接管的起始检查点，且声明 `checkpointTakeover` 和 `checkpointRetention`。这类副本不能用于从开局验证候选。

### 录制中单步、续播和临时试玩

- 录制时拖动历史滑条只预览。点「上一帧」或「下一帧」会结束录制。面板按点击顺序执行一串单步，第一次从确认写入的末帧计算。例如，第 5 步建支、第 6 步正在写入，连点三次「上一帧」，第 6 步确认后依次定位到子线的 5、4、3。改选、换档或取消会清除尚未执行的单步。宿主发起的并发控制仍会收到占用提示。
- 在已选帧点「继续原输入」，确认停帧后从下一步执行。播放期间重开面板即可调速或暂停。面板和宿主控制同一次播放。需要确认同一模拟时刻的输入顺序时，请暂停后逐帧查看。
- 若运行时回执丢失，先核对已保存范围，再从原档恢复。连续接收、归档写入和发布完成分别对应 `acceptedThrough`、`committedThrough` 和 `publishedThrough`。最后一项落后时，已写数据仍可能可读。不要自动重试步进或接管。
- 在 Full/debug 工作台打开同一站点核准的 SavePointer 或 Counter 完整归档，选中初始帧或后续帧，点击「只试玩（不录制）」。SavePointer 只读写临时内存存档，Counter 用空格计数。试玩不建分支、不写观测。点击「结束试玩并返回原帧」会丢弃临时进度，核对归档和原帧后恢复画面。直接点击工作台的「停止」或「运行」会结束试玩并执行所选操作，归档面板保持关闭。
- 站点按 Web 实际构建产物核准这两个模板。改过的工程、其他发行版或与 Web 打包形态不同的 CLI 产物不会仅因同名而取得资格。普通项目仍可按原规则主动回看与回放，这些操作会执行项目代码，可能访问项目自己的存档。

### 玩家反馈和验证

玩家可直接提交末帧，也可点「结束录制并选帧」拖动或逐帧定位。达到步数或输入容量上限时，玩家仍可为已保存部分选帧和提交反馈。接收步号、结束步号与落盘步号必须一致，且归档结束写入已确认。无可用的原画面时页面会明确标明仅显示 Store。在线提交会发送输入、状态和反馈文本，保留从开局到选中帧的执行前缀。24 MiB 以上请使用便携下载。重试使用同一条反馈的原始文件，上传前先保存到当前浏览器，刷新回同一发布版本后可手动重试或移除。若浏览器无法保存待提交记录，请留在原页重试或下载。提交成功需要服务端回执的反馈 ID、帧 ID、步号和字节数都匹配。

作者可选「下载截至反馈帧的核验片段」。选区最多保留 600 个可见位置，末步精确等于反馈步。普通分享仍可包含后续画面。导入反馈后生成的 HTML 沿用片段的首尾帧。编辑前后时长后才按模拟时间重算选区。宿主调用 `export_playtest_feedback_clip` 时传 `feedbackScope: 'single'`、`endAtFeedback: true`、`after: 0` 和 `replayPrefix: true` 可生成相同用途的片段。

验证时会固定来源时间线、反馈及其内容摘要、验证末步、目标断言、验证方式与保护范围。重新打开同一帧的反馈列表时，会保留仍在列表中的选择。切换反馈后，须重新验证才能采纳。片段已指定反馈时，所选反馈的编号必须与之相同。要验证同一帧的另一条反馈，请为它重新导出核验片段。反馈在末步之前时，需要显式确认验证末步。若要在反馈帧直接判定修复，请使用上述核验片段。验证通过后查看是否允许另存候选，以及是否有可回退的原项目。采纳前会复核归档与项目身份，原项目不可用时需另行提供匹配的完整归档。

## 导出独立回放页面

结束录制或打开已提交的归档后，选择时间线和物理步，点击保存反馈旁的「导出这条反馈」。页面会准备最新可见反馈的回放，默认取前 3 秒、后 2 秒。可以预览或直接下载，同一步有多条反馈时可改选。更改反馈或时间范围后点击「更新选段」。每次可导出至多 600 个位置和 8 MiB 的成品。超限时可缩短选段。

有稳定 ID 的反馈可点「下载片段并复制链接」。生成的 `.godotrecord` 内含所选反馈的位置、选区和运行资产。只需把文件交给接收方。接收方在 Playground 的试玩归档面板点击「打开」，校验通过后会停在所选反馈的原帧，并展示原选区。同一步有多条反馈时，会打开分享时选中的那条。链接也可用于打开已有的匹配副本，浏览器禁止写入剪贴板时可手动复制。

平台和 Agent 可以直接调用 `window.godotPlayground.export_playtest_feedback_clip(input, signal?)`。从 `get_playtest_archive()` 获取当前的 `archiveId`，从 `read_playtest_frame()` 返回的反馈观测读取 `feedbackId`。用 `before`、`after` 指定所选时间线上反馈前后的物理步数，可选的 `step`、`frameId` 用于核对反馈位置。选区按源归档边界截取，最多包含 600 个位置。省略 `replayPrefix` 时从选区起点恢复，传 `true` 会保留可用的输入前缀。

```js
const share = await window.godotPlayground.export_playtest_feedback_clip({
  archiveId, timeline: 'candidate', feedbackId, feedbackScope: 'single', before: 60, after: 30,
});
```

**分享前请指定 `feedbackScope`。** `feedbackId` 用于定位反馈帧。范围选项只影响随片段交付的反馈和诊断信息，回放所需的输入和状态仍会保留。

| `feedbackScope` | 片段包含的观测 |
| --- | --- |
| `'single'` | 仅选中的一条反馈，推荐用于分享 |
| `'window'` | 选区内全部可见反馈，不含其他诊断记录 |
| 省略 | 沿用旧接口行为，包含选区内所有可见反馈及调试等其他观测 |

成功结果包含 `schema`（`godotai.playtest.feedback-share/1`）、`file`（可独立读取的浏览器 `File`）、`recordingRunId`、来源 `timeline`、`range`、`feedback` 和实际的 `replayPrefix`。宿主可自行保存或交接文件，调试记录只保留文件名和字节数。归档或反馈失效返回 `not_found`，正在录制或执行另一项试玩操作返回 `busy`。可用 `AbortSignal` 取消导出。

接收方可用 `window.godotPlayground.open_playtest_feedback_clip({file}, signal?)` 直接打开这个 `File`。接口在切换当前归档前校验分享定位、帧和运行资产，随后启动预览并重放到嵌入的反馈帧。回执 `godotai.playtest.feedback-replay/1` 包含本地归档 ID、来源时间线、原选区、反馈和实际停帧 `parked`。

`verification.outcome` 为 `verified` 时从起点核验，为 `suffix-verified` 时从检查点核验，`verifiedThrough` 表示实际通过的最后一步。发生重放偏离时，回执为 `mismatch`，`parked` 为 `null`，并返回偏离证据。无效文件在导入阶段返回 `invalid_input`，保留当前归档和预览。可用 `AbortSignal` 取消；若文件已导入，取消会停止本次重放。

从中途开始的片段默认使用选区起点的检查点。如果起点缺少检查点，或场景依赖先前的物理步骤，可勾选「包含选区前的帧，从头重放」。生成的文件会额外包含选区之前的输入和状态，接收方仍只会看到所选区间。Playground 在导出时校验文件，在接收方播放时核验实际运行。

在支持打开本地 HTML 文件的浏览器中，双击下载文件即可断网查看。页面打开时定位到反馈，可以单步、拖动或播放时间线，查看输入、状态、断言和构建信息。同一个 HTML 可放在静态站点上，通过 `#step=数字` 定位绝对步号。静态站点应把文件作为 `text/html` 提供，并设置 `X-Content-Type-Options: nosniff`。需要重新执行或接管时，在 Playground 打开完整 `.godotrecord`，选择页上显示的构建对应的时间线和步。

需要附图时，先在工作台恢复或快进到反馈步，再点击「附上当前预览截图」。取图复用当前预览，采集同次绘制的原生属性和 PNG。截图出现在对应的反馈步，取图失败或取消时仍可下载已准备的回放。

需要在独立页面逐步重绘原画面时，用 Node.js 24 和已构建的 SDK 打包声明检查点版本 1 的 Store 归档。`--feedback-id` 选择所选时间线上可见的具体反馈，回放包和命令回执保留该 ID。可同时传入 `--step` 或 `--frame-id` 核对位置。只指定帧时，命令仍选取该帧最新的可见反馈。`--dry-run` 可导出旁档中的反馈。前后范围按物理步设置。原生归档的反馈和状态可通过 Playground 下载单文件回放 HTML。

```sh
node scripts/playtest-archive.mjs bundle-replay sample.godotrecord \
  --out replay-bundle --feedback-id "$feedback_id" --timeline original --before 180 --after 120 \
  --preview-base http://127.0.0.1:4174/ --include-runtime

PLAYGROUND_DIRECTORY="$PWD/replay-bundle/player" PORT=4173 node apps/playground/scripts/serve.mjs
PLAYGROUND_DIRECTORY="$PWD/replay-bundle/preview" PORT=4174 node apps/playground/scripts/serve.mjs
```

在两个终端启动静态服务后，打开 `http://127.0.0.1:4173/#step=560`。部署时使用两个不同的 HTTPS 源，预览源需允许跨源读取发行描述和清单。可以省略 `--include-runtime` 并把 `--preview-base` 指向提供同一份发行描述和站点清单的预览源。运行时缺失或身份校验失败时，页面仍可查看反馈和选段状态。独立页面是只读的，继续原输入和接管使用完整的 `.godotrecord`。Full/debug 游戏包可能包含源码与 sourcemap，发布前须确认这些内容可分享。

连续拖动或单步时，原画面会追到最后选中的帧。在画面恢复期间点击播放，会在这帧绘制完成后开始计时。

### 在独立播放器回看完整归档或从选中帧续玩

在播放器选择「回看完整归档」，选取 `.godotrecord` 文件并点击「导入新副本」。每次显式导入都会在当前浏览器的同源存储中创建独立副本。以后用「打开副本」重开。可选填时间线、步数（含可用的第 0 步）、帧 ID、反馈 ID 或录制 ID。指定反馈时还需指定时间线。构建、资源或目标校验失败时保留当前副本。若另一页占用存储，请先关闭占用页，再重试打开原副本。

回看可切换时间线、单步、暂停或变速，展示已录制的 Store 与反馈。原画面需要匹配的预览环境，无法显示时仍可读状态。默认打包的播放器仅支持回看。轻量反馈回放页面继续使用 `bundle-replay`。

发布者使用匹配的 `--site` 打包后，在核准的完整归档中，暂停并选中一帧，点击「从此帧续玩」。播放器关闭原画面并重新核对运行版本、构建和目标帧。续玩只使用归档内的存档，不读取或覆盖玩家的自动存档。首次操作前点击「取消续玩」可回到原帧，不留空分支。开始操作后，点「结束续玩并回看」可查看新分支，切回原时间线，或点「导出完整副本」下载含所有时间线和当前停帧的新文件。原文件保持不变。若写入未确认，请先重开工作副本核对保存范围。

## 按试玩区间交接

录制中可在预览下方选择最近 10、30 或 60 秒，再点「分享刚才」下载独立的 `.godotrecord`。默认取最近 30 秒，录制时长较短时会导出已有的已提交帧。分享后可继续试玩。选区缺少检查点时，可明确选择「包含前序输入并下载」。

录制中可以在预览下方展开「录制中查看已提交帧」，拖动进度条检查帧 ID、Store、输入和断言。进度条上限以归档的写入回执为准。检查期间原预览继续运行，滚动裁剪后界面会提示已失效的帧。管理者可在 `preview-config.json` 中设 `"playtestCaptureHistory": false` 关闭此控件。地址参数 `?playtestCaptureHistory=0` 可以在单个工作台页面关闭它。录制的写入校验始终生效。

开始新录制前，可在「录制保留」选择完整录制（默认）或最近 10、30、60 秒。滚动录制要求项目声明 `checkpointTakeover: true` 和 `checkpointRetention: true`，且每个检查点都能独立重建玩法。未设置 `historyRequirement` 或设为 `diagnostic` 的项目可按检查点裁剪。需要历史的项目通常应选择完整录制。

**严格滚动录制**适用于固定步长的 v2 dense 项目，要求 `historyRequirement: { commits: 3 }`，并在归档头记录正数的录制窗口和 Store 保留时长。玩家可见范围由已确认的尾帧按模拟时间倒推，边界同刻的输入和存档写入全部可见。窗口之外的帧 ID 和反馈链接随即失效。归档会保留恢复所需的隐藏帧，每跨过 64 帧和结束时验证一次，能从保留的检查点恢复完整历史才会删除更早数据。整档导出包含这些隐藏帧。长按、稀疏写入或大状态可能使文件持续增大，达到 320 MiB 预算时停止写入并保留已确认的前缀。

严格滚动原线完成后固定。选中已完成的原线或分支，可以从任意可见位置选择「从这里继续玩（新分支）」。首次输入写入成功后才会建立新分支，提前取消会保留原记录。第 0 步可见时也用这个入口，面板会禁用手动创建空分支。「从停帧立即分支并接管」则在核验停帧后立即建支。切换活动时间线时优先从末帧检查点恢复，支持超过 36,000 步的长档。

新分支以所选线为父线。即使切点位于继承段，所选线上的反馈也可能与原线不同。所有分支共享原线的可见起点并保留各自的全部后续。例如，子线从第 160 步写到 220 时，可以在第 200 步建立孙线，同时保留子线的第 201–220 步。多级严格分支使用当前构建的工作台和 CLI 读写。

分叉点之前不能原地续写。从分叉点起，「从这里继续」可以替换独占后续或在线头追加。如有其他分支仍引用选中帧之后的内容，工作台会保留后续并从已完成的当前线派生新分支。当前线未完成时不能新建分支。CLI 显式截断共享后续会被拒绝。严格滚动分支的 CLI 可省略 `--retain-seconds` 或传 `0`，API 可省略 `retentionSeconds` 或传 `0`。下文的续录窗口选项只适用于非严格滚动归档。

在暂停的时间线设置「续录保留」，可以沿用归档默认、保留全部后续，或选择最近 10、30、60 秒。立即分支、接管新分支和替换独占后续都会使用本次选择。通过 API 调用 `fork_playtest_from_current_frame` 时沿用归档默认值。扩大窗口或改为保留全部后续时，从当前最早保留步继续积累新帧。

宿主可调用 `continue_playtest_from_frame({archiveId, timeline, step?, frameId?, mode, retentionSeconds?}, signal?)`，在已打开的源归档定位并接管。`step` 为原时间线步号，也可用 `frameId` 定位，两者同时传入时必须指向同一帧。`mode: 'fork'` 创建分支，也支持完整时间线的第 0 步。`mode: 'replace'` 优先续写指定时间线，遇到其他时间线仍在引用的后缀或继承的历史时建立分支。`retentionSeconds` 省略时沿用归档默认，传 `0` 保留全部后续，也可选 `10`、`30`、`60`。

传 `checkpointPolicy: 'replay-required'` 要求从起点重放并核验到接管帧。输入前缀不完整或重放不匹配时，操作返回错误，未写入新分支。成功回执的 `recovery.basis` 说明使用了完整输入重放还是项目声明的检查点。候选核验启动时读取普通预览的视口尺寸，原构建和候选共用该尺寸进行隔离核验。当前活局的输入和画面继续归原运行所有。

替换请求在接管前记录起点、末帧身份和后缀反馈。首个新帧提交时会再次核对起点和末帧。实际替换后缀时还会核对后缀反馈，期间增改反馈会中止写入，需要重新选择起点。自动建立分支时，原后缀及其反馈会保留。旧版归档缺少稳定帧身份时，可用新分支继续。

预览提示接管就绪后可输入新操作。首个新帧写入归档后，调用返回 `godotai.playtest.continuation/1` 回执，包含 `source`、`runId`、实际写入的 `timeline`、`keptBranch`、生效的 `retentionSeconds` 和首笔写入时的 `range`。`range.first` 是当时可见的最早步，`range.last` 是首个新帧的绝对步号。后续仍可录制，范围随写入和裁剪变化。首帧进入录制队列前可用 `AbortSignal` 取消。首帧进入队列后，调用会等待写入结果。若重开归档并核对后仍无法确认，返回 `write_unconfirmed`，可以重开归档检查已提交的帧。

宿主可用 `finish_playtest_capture({archiveId, runId, captureId}, signal?)` 结束指定录制。`runId` 和 `captureId` 从 `get_playtest_archive().result.capture` 取得。同一预览可以多次接管，每次接管使用新的 `captureId`。调用等待队列中的帧提交并完成归档裁剪，返回 `godotai.playtest.capture-finish/1`。`timeline` 和 `range` 给出最终写入的路线和保留范围，`recording` 给出结束原因以及已接收和已提交的末步。`parked` 给出可回放的步号、帧 ID 和停帧预览的运行 ID。停帧可能在同一归档的新预览里完成，此时回执同时提供两个运行 ID。

接管后还没有提交新帧时，结束录制会停在来源帧，回执给出来源时间线及其保留范围。新录制从未写入一帧时，`parked` 为 `null`。归档已写入而预览恢复失败时，回执仍包含最终范围，并用 `parkingError` 说明问题。发出结束命令之前可以取消。命令发出后，调用会等写入和停帧结果。两次尝试后仍无法确认归档最终状态时，返回 `write_unconfirmed`。

宿主可用 `pause_playtest_capture({archiveId, runId, captureId}, signal?)` 暂停录制，再用 `resume_playtest_capture` 和同一录制身份恢复。暂停先等待正在结算的物理步，再确认归档写入到该步。暂停期间保持原预览、录制代次、待消费输入和 Store 效果。恢复从同一步继续，已接收的输入仍按顺序消费。未启动的新录制和空接管恢复后仍按首个可消费输入启动。动作可以重试，旧驱动返回 `unsupported`。

`godotai.playtest.capture-control/1` 给出录制身份、动作确认时的 `step` 和 `paused`。暂停回执还给出 `committedThrough`，录制时间线保持打开。确认后的状态可从 `get_playtest_archive().result.capturePaused` 读取。发出暂停或恢复命令前可以取消。命令发出后会等待确认。无法确认暂停帧写入时返回 `write_unconfirmed`。

`get_playtest_capture_state({archiveId, runId, captureId}, signal?)` 读取当前录制的 `godotai.playtest.capture-state/1` 快照。`status` 为 `waiting-input`、`recording`、`pausing` 或 `paused`，`liveAdvancing` 表示录制可以继续推进。`step` 是运行时已结算的末步，`receivedThrough` 是宿主已接收的末步，`committedThrough` 是归档已确认写入的末步。`pendingEventCount` 统计尚待后续物理步消费的输入边沿和 Store 效果。

`subscribe_playtest_capture_state({archiveId, runId, captureId}, observer, signal?)` 首次返回当前快照，随后推送输入、暂停、恢复和写入引起的变化。同一状态会合并，录制落盘结束时回调收到一次 `null`。返回值的 `unsubscribe()` 和中止信号都能结束监听。

快照可在等待写入确认时读取。接管后尚未确认首个新帧时，`timeline` 指向来源时间线，写入进度从接管帧起算。新分支首帧确认写入后，`timeline` 更新为新分支。录制结束或代次失效时，旧身份返回 `not_ready`。旧驱动不支持此查询时返回 `unsupported`。

宿主可调用 `seek_playtest_frame({archiveId, timeline, step?, frameId?}, signal?)`，在已打开的归档核验到指定录制帧。步号使用原时间线坐标，须在当前保留范围内且大于 0。同时提供步号和帧 ID 时，两者必须指向同一帧。`godotai.playtest.replay-seek/1` 回执包含目标、核验结果和实际停帧。`parked` 包含步号、可用的帧 ID 及预览运行 ID。

播放中可在同一调用中传入 `replayId`。它必须匹配该归档及时间线的当前宿主续播。调用先确认目标存在，再停稳续播并核验目标帧。暂停前发现目标越界、已失效或步号与帧 ID 不匹配时，该请求返回 `not_found`。如果没有其他有效定位请求，续播会继续。过期的续播 ID 返回 `not_ready`。等待停稳时取消会保留实际暂停帧。定位回执带上 `replayId`，状态订阅报告核验后的停帧。

录制中请先调用 `finish_playtest_capture` 等待落盘，再用结束回执中的保留范围定位。也可以调用 `stop_playtest_replay` 结束录制并停在指定的已提交帧，省略地址时停在首帧。

回放核验结果、宿主 `restore_playtest_checkpoint` 的停帧回执以及 CLI 的核验结果包含 `godotai.playtest.recovery/1`。其中 `targetReadback` 说明目标帧的读回来源，`replayed` 记录本次实际核验过的输入区间，`visual` 记录绘制或截图，`takeover` 标记新输入接管资格。精确恢复目标检查点可以有读回和绘制证据，此时 `replayed` 为空。需要证明从开局输入可达时，使用完整前缀核验。

工作台默认对声明 `checkpointTakeover: true`、从开局完整可见的 v7、v8 和 v9 归档以及符合上述条件的严格滚动归档启用面板快跳。点击「快进到该步」、松开停帧滑条或用「上一帧」「下一帧」逐帧定位时，若目标帧 ID 稳定、检查点有效且运行构建匹配，会优先恢复目标检查点。跳跃和移动平台等模板新建运行，具备原地恢复能力的模板可复用停帧。

严格滚动档在安装前发现检查点不可用或历史不足时，可从经过验证的较早检查点重演。仍保留开局时，可从开局重演到第 36,000 步以内的目标，即使线尾已超过这个上限。重演发现差异会停在首个不符的步骤。缺少可信恢复起点时只能查看归档。

默认情况下，宿主对完整归档发起定位仍从开局核验输入。面板滑条与宿主 `scrub_playtest_replay` 的拖动请求若采用不同的核验方式，会分批依次执行。点击「快进到该步」后，若定位尚未完成，宿主发起的定位请求可能返回 `busy`。

站点可在 `preview-config.json` 中设 `"playtestCheckpointSeek": false` 关闭快跳，或设为 `true` 让宿主跳帧、拖动、单步和复位也优先尝试检查点。URL 参数 `?playtestCheckpointSeek=0` 或 `?playtestCheckpointSeek=1` 优先于站点配置。显式恢复检查点仍可单独使用。

确认检查点未安装且有可用前缀时，可以从更早的起点重演。回执中的 `checkpointFailure` 记录失败原因。严格核验发现偏差、来源变化或安装结果不明时，停止本次操作，不自动重跑。原路线的候选核验和要求完整前缀的接管仍执行原输入。定位提交后，调用返回该次停帧的回执，后续续播由已发布的运行持有。

工作台使用单个回放预览。启用快跳后，在停帧上拖动滑条时只更新步号，松手后再定位。「浏览原画面」仍随拖动实时绘制。已确认的停帧会先展示，再附加可选的首画截图。

面板快进、滑条定位和显式恢复检查点都会同步更新同一时间线已有的宿主续播状态。定位到新预览后，倍率回到 `1×`。旧预览退出后，定位核验失败会将状态更新为 `failed` 并清空 `parked`。如果在新停帧发布前取消，状态会更新为 `cancelled`，同时清空 `parked` 和 `runId`。这两种情况都需要重新定位。

在面板中继续播放时，宿主状态暂时为 `null`，原订阅仍然有效。面板续播无法通过旧 `replayId` 暂停或调速。播放结束后，已有的宿主续播记录会同步最终结果。仅选择其他时间线会保留原停帧。其他时间线的预览替换原预览或接管开始消费新输入时，旧续播状态清空。

接管后尚未输入时，正常结束录制会停在接管步。如果接管前重跑了原输入，宿主停帧使用新预览的 `runId`。此时若调用 `stop_playtest_replay` 停录并复位，已有的宿主续播状态会更新为 `stopped`，停帧与停止回执一致。

同一运行中反复定位还要求契约声明 `checkpointInPlace: true` 并且驱动支持原地恢复。此优化受上述检查点定位开关控制。原地恢复时核对停帧、原生状态和绘制回执，待验证通过才提交。若历史不足，在投影前保留原停帧。若已投影但未提交，则回滚到原停帧。提交或回滚结果不明时，关闭该预览并重新定位。首次绘制取证和独立候选验证继续使用隔离运行。

在 Playground 目录运行 `pnpm test:browser:playtest-checkpoint-seek --benchmark`，可对照输入重放与检查点恢复的调用耗时。结果写入 `benchmark.json`，按步号、定位方式和是否原地复用分组，按最近秩法汇总 `elapsedMs` 的 P50 和 P95。`parkedMs` 仅表示面板展示停帧的时间，恢复失败记录在 `failures`。

拖动进度条时，宿主可连续调用 `scrub_playtest_replay({archiveId, timeline, step}, signal?)`。`step` 使用录制时的绝对步号，四舍五入到整数，再限制在所选时间线当前保留的录制帧范围内。同一批次只发布最后一个仍有效的目标，未取消的调用收到该目标的 `godotai.playtest.replay-seek/1` 回执，可用其中的 `parked` 继续回放或单步。提交前取消单次调用会从这一批次移除该请求。正在续播时，先停下宿主续播再定位。

宿主按调用顺序结算精确寻帧、跳步、播放、暂停和停止。相邻的拖动请求可合并到最后选中的帧。紧接定位发起播放时，播放会等目标帧核验并绘制后再启动。切换归档、恢复检查点或接管录制仍需要当前回放控制完成。

`step_playtest_replay({archiveId, timeline, delta}, signal?)` 从执行时实际核验的停帧计算位移，适合连续跳步。`resume_playtest_replay({archiveId, timeline, rate?}, signal?)` 从执行时同一时间线的停帧继续。需要固定起点时，可传入该停帧的 `runId` 及 `step` 或 `frameId`。排队期间固定起点失效会返回 `not_ready`。

宿主可把回放回执中的 `parked` 坐标和运行 ID 传给 `read_playtest_render_evidence({archiveId, timeline, runId, step?, frameId?}, signal?)`。`godotai.playtest.render-evidence/1` 回执包含归档帧、构建和运行身份、渲染序号、`image.bytes` 中的 PNG（`ArrayBuffer`）、场景树采样，以及项目 `probes` 声明的属性。PNG 最长边上限为 960 像素，场景树按深度 4、最多 200 节点采样。截图和采样来自同一次渲染探针。用 `frameId` 可稳定寻址，也可用录制步号读取旧归档的停帧。读取期间继续播放、切换停帧或关闭预览会使旧请求返回 `not_ready`。该接口使用 Chromium Full/debug Direct 的探针能力。若恢复后 Store 一致但画面朝向有偏差，可在 `probes` 中为父节点声明 `{path: "/root/World/Anchor", property: "rotation"}`，比较 Node2D 的局部旋转角（弧度）。只有采样到该属性才能判断旋转是否一致。

将停帧的 `runId` 和同一帧坐标传给 `resume_playtest_replay({archiveId, timeline, runId, step?, frameId?, rate?}, signal?)`，即可继续播放原输入至所选时间线末尾。`godotai.playtest.replay-resume/1` 回执包含起点、预期末帧、核验结果和实际停帧。需要从保留检查点重建时，`verification` 会记录核验起点。检查点续播失败后，回执可附带另一次核验的 `recovery`。输入出现偏差时，回执保留已核验末步、发生偏差的步号及字段。精确定位和续播都支持取消。已经失效的运行或停帧会返回 `not_ready`。

续播过程中可以从 `get_playtest_archive().result.replay` 取得本次 `replayId`，再调用 `pause_playtest_replay({archiveId, replayId}, signal?)`。新版驱动在下一帧核验成功时停下，旧驱动会在已确认的范围内重建停帧。暂停和续播回执都给出本次 `replayId`、`paused` 和实际 `parked`。如果已自然播到末尾，回执给出末帧，`paused` 为 `false`。暂停请求发出后会等待停帧结果。

宿主可调用 `stop_playtest_replay({archiveId, timeline, replayId?}, signal?)` 停止指定时间线的续播并复位。停止请求把时间线保留的首帧设为目标。完整归档的首帧在第 1 步，滚动归档和片段使用各自保留的首帧。收到停止回执后，可从回执中的停帧继续跳步。已暂停或空闲时也可直接复位。提供 `replayId` 时，它必须匹配该时间线最近一次宿主续播。`godotai.playtest.replay-stop/1` 回执给出最终 `target`、`verification` 和实际 `parked`。有对应的续播状态且最终目标成功复位时，状态订阅报告 `stopped`。再次回放或单步时使用新的停帧坐标和运行 ID。等待停稳时取消会保留实际暂停位置。

录制中使用 `stop_playtest_replay({archiveId, capture: {runId, captureId}}, signal?)`。宿主先停稳录制并确认所有已接收帧的写入，再核验实际写入时间线裁剪后保留的第一个录制帧。接管后尚未写入新帧时，复位到来源时间线的首帧。新录制完全没有写入帧时，停止预览，`target` 和 `parked` 为 `null`。回执中的 `capture` 给出最终写入范围，停录命令发出后取消仍会等待这份结果。未消费的输入和 Store 效果继续由录制处理，此时返回 `busy`。

若要直接停在已提交帧，使用 `stop_playtest_replay({archiveId, capture: {runId, captureId}, timeline, frameId}, signal?)`。顶层 `timeline` 和 `frameId` 必须同时提供，不能使用第 0 步。驱动停录前先校验录制身份和所选路线上的帧。地址无效时保留录制。校验期间取消请求会返回 `cancelled`，当前录制保持原状态。写入确认后，会在实际保存的时间线上复核步号和帧 ID。若停录期间滚动窗口已移过目标，回执仍含 `capture.recording` 和最终 `capture.range`，同时给出 `parkingError` 且 `parked` 为 `null`。此时按新范围重新定位即可。旧站点拒绝带地址的停录请求时，不要自动改用无地址停录。

宿主可调用 `step_playtest_replay({archiveId, timeline, runId, step?, frameId?, delta}, signal?)`，从已核验停帧向前或向后移动指定帧数。`delta` 是非零安全整数，每次请求的目标限制在时间线保留的首尾帧之间。跳步完成后，从回执的 `parked` 取得下一次跳步的坐标和运行 ID。

播放中使用 `step_playtest_replay({archiveId, timeline, replayId, delta}, signal?)`。请求暂停续播后，从实际核验停帧计算偏移。续播在暂停前自然结束时，从已核验末帧计算。等待期间取消会保留实际停帧。跳步回执带上本次 `replayId`，状态订阅收到最终停帧。

`godotai.playtest.replay-step/1` 的 `from` 是起始停帧，`target` 和 `parked` 给出目标和实际停帧。越界后仍留在原停帧时，回执返回 `moved: false`，可继续使用当前运行 ID。

`get_playtest_replay_state({archiveId})` 返回当前归档最近一次宿主续播的状态。`result` 包含 `replayId`、时间线、运行 ID、起始步 `fromStep`、目标步 `targetStep` 和已核验的末步 `verifiedThrough`。`status` 用 `preparing`、`playing`、`buffering`、`pausing`、`paused`、`stopped`、`ended`、`failed` 和 `cancelled` 表示准备、播放、缓冲、正在暂停、已暂停、已复位、到达末尾、失败和取消。暂停、复位或到达末尾时，`parked` 给出可用于下一次操作的停帧。重建预览时，`runId` 和 `verifiedThrough` 可以暂时为 `null`。归档还没有宿主续播时，`result` 为 `null`。

`subscribe_playtest_replay_state({archiveId}, callback, signal?)` 立即把当前快照交给回调，此后推送状态和核验进度。新版驱动每隔八个已核验步报告一次，旧驱动按输入窗口报告，结束回执给出精确步号。调用返回 `result.unsubscribe()`，也可以通过 `AbortSignal` 取消订阅。切换归档时，原订阅收到 `null` 后结束。

续播默认使用 `1×`。新版驱动接受 `0.25–4×` 的 `rate`，改变真实时间内推进的帧数，每个逻辑步仍使用固定的 60 Hz 物理步长。`get_playtest_replay_rate({archiveId})` 返回最近一次续播的 `replayId`、`rate` 和 `supported`。开始续播前，`replayId` 和 `supported` 为 `null`。播放中可以调用 `set_playtest_replay_rate({archiveId, replayId, rate}, signal?)`，驱动确认后，状态订阅和续播回执会报告生效倍率。旧驱动可用 `1×` 续播，其他倍率返回 `unsupported`。暂停使用 `pause_playtest_replay`。

各时间线独立裁剪。最后一个引用过期或被删除后，才清理对应的帧和观测。回放从所选时间线的最早检查点开始，原步号和帧 ID 保持有效。导出录制中的片段时暂缓裁剪。候选验证和从开局核验需要含有完整前缀的时间线。

新版试玩驱动可在滚动模式或已有裁剪起点上跨过第 36,000 步，分享、回放、查询和接管继续使用原步号。从开局完整录制最多保留 36,000 步。归档仍运行录制时的构建，使用旧驱动的录制沿用当时的步数上限。跨过旧上限的片段需要新版播放器。

`export_playtest_capture_clip({archiveId, timeline, from, to, replayPrefix?}, signal?)` 可导出还没有反馈的已提交区间。起点和终点均可用 `{step}` 或 `{frameId}`，同时提供时会核对它们指向同一帧。回执 `godotai.playtest.capture-share/1` 返回可独立读取的 `File`、原录制身份和精确区间。片段保留区间内已有的观测和反馈。

完整归档可通过 `export_playtest_archive({archiveId}, signal?)` 导出。`godotai.playtest.archive-export/1` 回执返回 `.godotrecord` `File` 和全部时间线，文件保留帧、反馈、项目和录制运行资产。有回放停帧时，文件内的 `playhead` 记录时间线、绝对步号及可用的帧 ID。面板和宿主导出时采用与当前选择一致的已确认画面、暂停位置或已读帧。切换时间线后，即使步号相同也不会沿用上一条线的暂停位置。导出保留后续帧，源归档的播放头不变。第 0 步使用 `initial:` 加本次录制的运行 ID。空闲归档没有停帧时，`playhead` 为 `null`。正在续播时返回 `busy`。

录制中调用同一接口时，归档 Worker 在线复制数据库，以副本里的已提交末帧作为当前录制时间线的 `playhead`，并在副本中结束该时间线的录制。备份和文件生成期间，原录制可继续输入、提交和滚动裁剪。接管后尚无新提交帧时返回 `not_ready`，同一归档已有导出时返回 `busy`。

将文件交给 `open_playtest_archive({file}, signal?)` 可在宿主中打开完整归档。`godotai.playtest.archive-open/1` 回执给出新的本地归档 ID、原录制身份和时间线。文件带有非零 `playhead` 时，会重新核验到该位置，返回 `verification` 和新预览的 `parked`。第 0 步只显示初始状态，无需重演。核验失败时，导入后的归档仍可读取，`parked` 为 `null`。面板的「打开归档」也会恢复文件保存的停帧。严格滚动归档可从匹配的检查点恢复超过 36,000 步的位置，核验范围以回执为准。没有 `playhead` 的旧归档在编辑器中空闲打开，随后可用 `seek_playtest_frame` 定位。

接收方调用 `open_playtest_capture_clip({file, startAt?}, signal?)`。省略 `startAt` 时停在片段内首个录制帧，也可用 `{step}` 或 `{frameId}` 指定片段内要核验的录制帧。回执 `godotai.playtest.capture-replay/1` 提供本地归档 ID、来源时间线、实际停帧与核验结果。用本地归档 ID 和 `original` 时间线查询导入的帧，或在试玩归档面板用「保存反馈」标注停帧。

录制时可调用 `export_playtest_live_capture_clip({archiveId, recentSeconds?, recentSteps?, replayPrefix?}, signal?)`。默认按模拟时间取最近 30 秒内已提交的帧。`recentSeconds` 选择秒数，同一模拟时刻的独立输入帧共享这段时间。`recentSteps` 可单独指定归档帧数。快照的末帧在归档 Worker 接收请求并选定区间时固定，从历史位置接管时，区间从本次录制的首个新帧起算。导出期间可继续输入、写入新帧或结束录制。没有可分享的新帧时返回 `not_ready`，同一归档 Worker 正在导出时返回 `busy`。

出参沿用 `godotai.playtest.capture-share/1`，接收方可继续用 `open_playtest_capture_clip` 打开。默认使用选区首帧的检查点。对于依赖完整输入历史的项目，可传入 `replayPrefix: true` 将重放需要的前缀一起存入文件。

## 实时 Store 和运行控制

普通预览可用 `window.godotPlayground.read_live_store({runId, path?}, signal?)` 读取项目绑定的已提交玩法 Store。运行 ID 从 `get_project_context().result.activeRunId` 获取。路径为 JSON Pointer，空路径返回根状态。`found` 区分缺失字段和 `null`，`storeRevision` 随已提交玩法快照变化，并与逻辑步 `step`、物理步 `simulationStep` 分开。响应包含绑定代次 `owner`。用于读历史和控制时应传回此代次。过大的投影返回 `too_large`，可缩小路径。调用无需打开或创建归档。

`read_live_store_history({runId, owner, path?, cursor?, limit?}, signal?)` 分页读取当前 Store 的保留历史。首次调用可省略游标，后续传入上一页的 `next`。默认最多返回八条，每页最多十六条。每条记录给出提交信息、所选字段和原始操作是否可用。快照中的 `history.index` 是当前选择的位置，和用于下一页的 `next.index` 各自独立。历史裁剪、恢复或分支截断后，旧的 `pruneEpoch` 返回 `invalid_cursor`，可重新从当前保留窗口读取。

`capabilities.pause` 为真时，可在普通预览调用 `control_live_playtest({runId, owner, operationId, kind:'pause'}, signal?)`。在同一代次中按递增的正整数分配操作 ID。暂停后，`kind:'step'` 接受 `steps`、可选的 `input`、`pointers` 及 `until:{path,equals,not?:true}`。默认推进物理步。项目支持独立输入帧时，`inputOnly:true` 和 `steps:1` 只交付输入，不推进物理时钟。只有纯等待在条件已满足或路径缺失时保持原步号。如果同一步提供了输入、独立输入帧或显式时钟，先交付一次再检查条件。`kind:'resume'` 恢复正常运行。脚本按住的动作由脚本释放。实体按键的松开和预览失焦只释放当前由实体输入按住的动作。

暂停后，若 `read_live_store` 返回的 `capabilities.pointers` 为真，可用一次物理步交付完整手势。下例使用当前运行的 `runId`、`owner` 和新的 `operationId`，在 SavePointer 空存档的右半区轻触一次。结算后读取 `/count`，应从 0 变为 1。

```js
await window.godotPlayground.control_live_playtest({
  runId, owner, operationId, kind: 'step', steps: 1,
  pointers: [
    { device: 'touch', id: 1, phase: 'down', x: 0.75, y: 0.5 },
    { device: 'touch', id: 1, phase: 'up',   x: 0.75, y: 0.5 }
  ]
})
```

非空 `pointers` 要求 `steps:1`。可混用按键和多个触点，每批最多 24 个指针事件、同时最多 8 个活动触点。每个触点在本步按下，可移动，最后松开或取消。空数组等同省略，空 `inputOnly` 仍可消费排队的实体释放。项目未声明指针能力会返回 `unsupported`，已有活动或排队的指针会返回 `busy`，手势不完整会返回 `invalid_input`。跨步拖动用手动录制。游戏收到指针后，若还需核实 GUI 接收者，见下文的稳定控件 ID 测试。

支持独立输入帧的项目可通过 `read_live_store` 读取已提交的 `inputTimeMs`。手动步进默认沿用这个时间。设置 `steps:1` 时可显式传入一个大于等于当前值的整数 `inputTimeMs`，用于控制长按等依赖输入时间的行为。

物理步进可先返回 `pending`。用 `get_live_playtest_operation({runId, owner, operationId}, signal?)` 读取实际结算位置。单步输入队列满时，随后到达的实体松键保留到下一步。重复同一 ID 和请求返回已有回执，变更请求内容返回 `operation_conflict`。取消等待时，已接收的输入可能仍会结算，可用同一 ID 确认。若在首步执行前切换绑定或恢复运行失败，未执行的脚本点击和按键会随原操作丢弃，已排队的实体松键仍保留。旧运行或旧绑定的 ID 不能用于新预览。

Full/debug 在 `control_live_playtest` 确认暂停后可用 `probe_stable_live_store({runId, storePath, tree?, props?, geometryHit?})` 取得绘制前后权威 Store 未变化的联合观察。回执中 `presentation: 'unconfirmed'` 表示当前画面投影的 Store 版本尚未得到确认。`geometryHit: {x, y, targets, pick}` 在同一次绘制中测试最多 16 个所列根视口 Control 的几何范围，坐标归一化到视口，`pick: 'top'` 按 `targets` 的顺序选首个匹配。任意脚本命中规则与实际输入接收者用各自的试玩证据核对。

归档停帧可用 `read_playtest_render_evidence({archiveId, timeline, frameId, runId})` 取得当前画面。需要首次停帧画面时，先调用 `seek_playtest_frame({archiveId, timeline, frameId, captureFirstDraw: true})`，再用该次停帧的 `runId` 和 `source: 'first-parked'` 读取。探针采到目标停帧的第一次绘制才会留存，缺少证据时返回 `not_ready`。归档 Store 标为 `recorded-frame`。

`compare_playtest_render_evidence({archiveId, timeline, frameId, runId})` 用隔离 Worker 重演同一帧，并与当前停帧的节点路径、类型、同级顺序及已声明的属性对照。传入 `source: 'first-parked'` 时，双方都在目标停帧的第一次绘制取样，任一侧缺少首帧证据时返回 `not_ready`。回执的 `treeDepth` 给出场景树的比较深度，根节点深度为 0。确认差异时返回 `mismatch`，并给出差异路径和种类。场景树采样截断后，双方已采到的属性仍可用于确认差异。视口不同或采样不足以判定一致时返回 `unavailable`。两次采样的运行 ID 可用于核对。

### 用独立预览验证计数、跳跃和指针

Agent 可在 [Live 浏览器脚本](../apps/playground/scripts/browser-playtest-live.mjs) 里调用 `runLiveCases`。使用 Node 24、Chromium 和与当前代码匹配的 Full/debug Worker Direct 站点。将 `SITE` 指向含 `playtest/counter-template.json`、`playtest/store-template.json`、`playtest/pointer-template.json` 的站点。引擎需要 `godotjs-web-playtest-v1` 主循环补丁。请在 GodotAI 仓库根目录执行。

```bash
mkdir -p work
OUT=$(mktemp -d work/agent-live.XXXXXX)
node --input-type=module - "${SITE:?请指定站点}" "$OUT" <<'JS'
import { runLiveCases } from './apps/playground/scripts/browser-playtest-live.mjs'
const [, , site, output] = process.argv
const report = await runLiveCases({ site, output, scenario: 'counter', counterTarget: 3 })
console.log(report.cases.counter.checkpoints.operations.map(op => op.values.count))
JS
```

传入 `scenario: 'counter'` 只运行计数，目标是 0–3 的整数，默认 1。也可用 `scenario: 'jump'` 验证跳跃，或用 `scenario: 'pointer'` 验证指针，无需传目标。检查返回报告及输出目录中对应的 `counter.json`、`jump.json` 或 `pointer.json`。单例运行不会主动丢弃回执。

在同一终端执行五例回归。命令行和省略 `scenario` 的 JavaScript 调用都固定计数目标为 1，传入其他目标会在启动浏览器前报错。仅此回归会模拟丢失首次增量回执，验证按原操作号查询能恢复结果。

```bash
node apps/playground/scripts/browser-playtest-live.mjs --site "$SITE" --out "$OUT/live"
```

检查进程成功退出和 `$OUT/live/result.json`。保留原有 `native`、`react` 注入用例。`counter`、`jump`、`pointer` 直接导入原版模板。每例使用独立上下文，测试时不要向页面发送额外输入。选局时同时核对工程、版本和构建尝试。切换工程期间，活动运行可能还属于旧工程。

- `counter` 从 0 开始，每次按下并松开逻辑动作 `increment`，核实计数恰好加 1、物理步不变后决定是否继续。目标 0 无需加分。最后验证条件已满足和路径缺失都不推进时钟。
- `jump` 在实际暂停点按住向右并跳跃，先松开跳跃，再松开向右。核对 `jumpHeld` 在暂停、起跳和松开时依次为 `false`、`true`、`false`。检查第 12、13、14 个物理步的分数依次为 0、6、6，松开后横坐标保持不变。
- `pointer` 先拒绝半次手势，再按相同操作号重复完整轻触，确认只生效一次。随后用两根手指同时按下，取消一个触点并松开另一个。另用相同输入手动录制 `pointer.godotrecord`，逐步比对 Store、存档与指针事件。

Live 脚本由 Chromium 自行选择 WebAssembly 编译策略和图形后端。为减少软件绘制开销，测试保留 1280 × 900 的页面布局，将设备像素比设为 0.5。此设置只用于 Live 的状态和输入验证。

五例都要等到对应运行以 `clean-exit` 退出。`native` 和 `react` 还会重启预览，核实计数归零、旧操作不可查，按一次空格确认新运行的计数变为 1，再检查正常退出。重启后的记录位于 `checkpoints.replacement`。

`checkpoints.exitReason` 记录退出原因，`stopElapsedMs` 记录从请求停止到收到结果的耗时。停止失败时，`stopFailure` 保留运行 ID 和已收到的退出回执。若宿主因停止消息发送失败或等待 Worker 退出超时而强制终止，`stopFailure.exit.report.detail` 会说明原因。

默认停止时限为 3 秒。正常停止时，如果受管 Worker 已通知宿主开始退出，原生退出和宿主清理可以共用原有的 2700 毫秒。等待原生退出超过 1800 毫秒的部分会从宿主清理时间中扣除。未收到退出通知或已经报错时仍按原时限终止。重复通知不会延长时限。

`counter` 和 `jump` 的 `cases.<名称>.checkpoints.operations` 按顺序记录输入、原操作键、回执和实测字段。逻辑动作不能证明屏幕命中或实际绘制结果。引擎返回 `pending`、超时或取消时只查原号。宿主失联或结果不明时结束自有上下文，不要重发或改控新运行。排查失败时查看 `<名称>-failed.json`，先区分操作是否结算、状态是否复核。

正式验证使用默认目标。单项通过后执行 `pnpm test:store-parity full --site "$SITE" --out "$OUT/full" --suite release`，其中 `$OUT/full` 应尚未创建。使用同一版测试代码和站点，不能用旧两例报告代替本次结果。

## 项目接入

Playground 的「新建 React 项目」打开[计数示例](../apps/playground/playtest-starter/App.tsx)，与站点的 `playtest/counter-template.json` 一致。在 `src/App.tsx` 中通过 `@godot-js/react/game` 定义玩法、界面和断言。按空格一次加 1，按住不连加，松开再按变为 2。录制采样还支持 `Gamepad0.Button0`。两个来源重叠时，必须全部松开才能再次计数。若把写入改成 `draft.count += 2 * presses`，按两次应得到 4。

计数器的全部模拟状态都在 Store 中。可选的同步函数 `validateStoreCheckpoint` 在看帧、接管或原地恢复前检查归档数据。增加字段时一并更新校验，依赖原生状态的游戏应省略此选项。隔离试玩还需要宿主批准精确构建。修改玩法后重新录制，仍可浏览和接管，修改版不继承原版的隔离试玩资格。

[Store Jump](../apps/playground/playtest-template-store/App.tsx) 演示带原生物理的玩法。用 `tick` 处理按键、跳跃、奖励和断言，JSX 从 `actions` 读取按键提示，从 Store 读取跳数和分数。落体移动后当步查询区域并写回，入区信号在下一步可读。保留 `src/start.ts` 中的关卡加载和 `Player.ts` 中的接地恢复。恢复时要核对原生位置、接触和地面法线。带 R 键重开的[交接版](../examples/store-jump/AGENTS.md)有完整的复验流程。

所有试玩模板都打开 `src/App.tsx`。按玩法选择起点，修改后导出工程并重新导入，确认选中的文件和玩法都保留。在对应的引擎版本上录制新归档，再从第 0 步核验。只改玩法时保留 `src/Driver.ts`、`src/start.ts` 和关卡挂载代码。

| 玩法 | 在 App 中修改 | 复验重点 |
| --- | --- | --- |
| [双跳](../apps/playground/playtest-template/README.md) | 开启第二次跳跃 | 角色接地后才确认第 0 步。相同输入首次变化在第二次按下时 |
| [指针与存档](../apps/playground/playtest-template-pointer/README.md) | 纯指针项目设置 `pointers: true` 和 `actions: {}`，在 `tick` 中用 `pointerEvents()` 按序处理松开，用 `readStorage` 和 `writeStorage` 更新存档 | 同一步的两次松开连续累计，取消触摸不计分，恢复后存档与画面一致 |
| [滚动](../apps/playground/playtest-template-scroll/README.md) | 修改面板切换规则 | 两个面板分别记住位置，拖动中切换不会修改新面板，看帧时滚轮无效 |
| [移动平台](../apps/playground/playtest-template-platform/README.md) | 修改跳跃速度 | 反向时角色接触速度和平台新速度可不同，起跳后保持正确方向 |
| [刚体](../apps/playground/playtest-template-rigid-body/README.md) | 修改推力和右侧刚体的跟踪规则 | 解除跟踪后仍能看见原生位置。接触中重演此前输入，分离后可恢复 |
| [二维关节](../apps/playground/playtest-template-joints/README.md)与 [Jolt 3D](../apps/playground/playtest-template-jolt/README.md) | 修改释放动作与目标断言 | 普通构建的二维关节在冻结时可直接恢复。运动中和普通 Jolt 构建都需重演。3D 需要 Full 站点 |

`tick` 和 `onInput` 中的读写只在当前同步回调内有效。`commitChange(reason, recipe)` 给写入命名，同一物理步内的写入一起发布。计时使用 `schedule` 和 `timerDue`。需要原生观测的断言可写为 `test: (state, native) => …`。有物理场景时沿用模板的投影、校验和恢复逻辑，避免把仅用于显示的观测当作完整的求解器状态。

### 引擎维护与归档协议

以下内容说明运行时和归档读取器使用的底层契约。控制器、历史窗口与直接的原生绑定由引擎管理。[原生测试工程](../apps/playground/scripts/fixtures/native-store/project.mjs)仅供测试注入、历史和故障验证，未随站点发布。检查历史时按提交下标读取增量，`pruneEpoch` 变化后重新读取整个窗口。

**契约 v1** 的玩法回调读取上次结算的历史，等值提交保留原引用。默认每步 64 笔，`storeHistoryMode: 'detailed'` 为 128 笔。默认归档分别为 v7 和 v8，单帧限 32 KiB。明细无法保留时这两种模式可只保存结算状态，此时 `frame history` 的 `available` 为 `false`。v1 也可选 v9 的 `dense` 模式，单步上限为 256 笔。

**契约 v2** 要同时声明 `version: 2`、`archiveProtocol: 9`、`storeHistoryMode: 'dense'`。同步 `advance` 和 `applyInput` 内可读本步已完成的提交。例如 `history.getFrameInfoAt(history.getCurrentFrameIndex() - 3)?.state` 可读取前三笔的状态，历史不足时返回 `undefined`。同一步的提交共享模拟时间，纯输入和仅存档写入不推进时钟。宿主、投影、原生写回与观测仍读已结算历史，`reader` 只在发布值发生变化时通知。单步最多 8,192 笔，同时受单帧 1 MiB 和展开明细 8 MiB 的限制。两版的 `dense` 录制都要求完整明细，超限时停在上一条已确认的记录。

工作台「查看 Store 历史」按需读取恢复窗口，显示覆盖范围、最近 10 条记录、缺口和裁剪原因。SDK 的 `checkpointStoreHistoryReceipt` 返回 `coverage` 和可用的 `history`，覆盖状态分 `complete`、`partial`、`unavailable`，原因包括缺失、保留窗口、条数和字节上限。请勿把回退到结算快照的记录计为完整提交历史。

在试玩捕获或回放之外，可在步骤结算后使用 `onSeek`、`travelToIndex`、`restoreFromDump` 和 `mergeFrom` 操作本地 Store。同一时刻有多笔提交时，`onSeek` 选中最后一笔。定位后的第一笔有效写入会替换本地历史后缀，整步中止则保留原后缀。`mergeFrom` 将兼容的初始字段变更带入已有历史，提交过的字段保留记录值。同一笔提交内先创建对象再修改其字段时，合并会按记录顺序应用这些操作。试玩中的完整运行恢复通过宿主检查点接口执行。

Store 默认保留提交快照。采集用于迁移的操作时，在 `ControlledPlaytestStore` 选项中设 `recordOperations: true`，通过 SDK 的 `storeHistory.dump()` 或 `dumpRange()` 获取 `operations`，区分字段写入、删除、显式替换和数组结构编辑。v2 在有效提交中保留显式标量重置，跳过最终引用未变的对象和数组。单笔超过 256 项时省略该笔操作明细，仍可按状态重演。

仅有快照时，`mergeFrom(source)` 会整体采用源提交中发生变化的数组，可能覆盖目标元素的新增属性。即使元素 ID 一致，快照也无法区分字段修改和整项替换。需要精确区分时，录制时启用 `recordOperations: true`，在 v2 中调用 `mergeFrom(source, { requireOperations: true })` 并检查返回值。裁剪后的首条记录也可能缺少操作明细。缺少必要明细或数组位置无法校验时返回 `false`，此时应保留原运行。带操作记录的数组元素迁移要求同序且唯一的 `id`，结构编辑要求源数组内容与目标基线一致。

在组件或玩法系统初始化时调用 `store.createScope(selector)`，同一个作用域可以跨物理步复用，也可以继续嵌套 `scope.createScope(selector)`。选择器应是纯函数，返回当前快照中已有的对象或数组，例如按 ID 查找实体。目标缺失时返回 `undefined`，这时对该作用域调用 `update()` 会拒绝并使本步写入失败。作用域的 `read()` 能看到本步已暂存的变更，`reader` 只跟随已发布快照，也可在 React 中传给 `useGameStore`。原有 `store.scope(path)` 适用于单步的临时路径作用域。

v2 在已发布的 Store 上执行选择器，再按选中值去重。若选择器用 `row === target` 匹配从 `store.read()` 取得的对象，等值替换后旧目标会消失，订阅者收到一次变更。按 ID 选择时，如果选中值相同，订阅者不会收到重复通知。

```ts
const hero = store.createScope(state => state.players.find(player => player.id === 'hero'));
const health = hero.createScope(player => player.stats);

// 在受控物理步内执行。
health.update(draft => { draft.hp -= 1; });

// 在 React 组件中读取已发布的切片。
const hp = useGameStore(health.reader, stats => stats?.hp);
```

玩法系统在受控步骤内可用 `scope.writeback(patch, { expectedTarget })` 暂存原生组件采样。传入采样时从 `scope.read()` 捕获的对象，可以拒绝已过期的采样。回执初始为 `pending`，根 Store 发布后，仍在同一目标上的字段才确认为 `confirmed`。其他字段可以在同一步继续写入。目标缺失、重新选中其他实体，或已写字段被覆盖时，回执为 `superseded`。根事务中止时回执为 `failed`，并保留错误。可在提交后读 `receipt.status`，或在步骤之外等待 `receipt.settled`。原生或外部异步事件仍通过 `bindEffect` 进入受控步骤。

v2 中，`draft.players = [...draft.players]` 替换列表，同一位置未改动的角色仍接受原采样。`draft.players[0] = { ...draft.players[0] }` 会替换角色，即使所有字段相同，旧采样也会返回 `superseded`。移位或改值后按当前冻结快照核对目标。不可用 `reader.getSnapshot()` 代替采样时的 `scope.read()`。

项目若需在检查点后处理待写回的采样，须能从归档状态判断该采样是否仍有效。安装确认后，只为有效采样重新调用 `scope.read()`，不要保存 `restore.rebuild` 收到的临时对象。无法重建采样有效性时，省略 `checkpointTakeover`，从可信开局重演。v2 的检查点续播和接管都要求声明这项能力。

在「滚动 Store 模板」中，开始录制后点击预览画布使其获得焦点。滚轮或拖动原生滚动条会把最后一个滚动位置记录为当步的输入效果。按空格切换切片，每个切片保留各自的坐标。归档可浏览历史滚动位置，恢复后可以用滚轮开始接管分支。

项目可用 `bindPlaytestScroll` 绑定自己的原生视口。给每个视口分配独立的 `effect`，把绑定身份保存在 Store 中，用 `bindingKey` 区分同一视口每次重新绑定。原生滚动条变更时同步采样像素坐标。在切换切片后的受控步骤中调用 `advance()`，再从暂存或历史快照调用 `present(state)`。调用 `dispose()` 断开原生信号并丢弃该视口尚未消费的输入。回放用档案中的坐标重建状态。脚本化录制目前仍用已有的按键输入接口。

「刚体 Store 模板」演示两个原生 `RigidBody2D` 碰撞。空格键准备，右方向键推动左刚体，下方向键切换右刚体的 Store 绑定。解绑时右刚体继续参与求解，其 Store 切片保留最后一次已提交的姿态。

在支持受控求解时钟的宿主中，`staged.writeback` 在原生求解后执行，同一步的 `staged.apply` 仍在求解前执行。用 `createPlaytestRigidBody2DWriteback(store)` 注册要跟踪的刚体，并在 `staged.writeback` 调用它的 `writeback()`。采样函数返回世界坐标、旋转、速度、冻结标志和可选的休眠标志 `sleeping`。跟踪休眠后不能静默省略该标志。刚体已移除时返回 `undefined`。注册同名绑定会替换旧绑定。批量采样后校验绑定仍有效，通过各切片回执加入根事务。原生观测完成后发布整步；求解后阶段只开放作用域回写。冻结检查点可以直接恢复。双圆示例关闭自动休眠并在分离距离超过 40 时允许从公开姿态恢复，活动接触的求解器缓存由匹配构建按原输入重建。

历史浏览直接投影已提交的 Store，接管后的新结果随分支记录。需要精确重跑随机玩法时，在录制前向 Store 传入 seed，在协议中成对声明 `seed` 和 `randomAlgorithm: 'xorshift32-v1'`，在固定步内调用 `store.random(name)`。确定性玩法可省略这组字段，并照常核验原输入。

新录制要求已就绪的 Store 绑定、单一驱动节点、60 Hz 物理时钟和原速时间。声明 `checkpointVersion: 1` 的项目提供 `restore.validate(store)` 和 `restore.present(store)`。实时步、只读浏览与检查点恢复共用同一个场景投影。Native 项目在 `present` 中完成原生节点和属性投影。React 项目还应返回 `binding.present()`，等待对应的 React 提交。若无法区分重建产生的信号与真实玩法信号，请用匹配构建从起点重跑。Store 试玩模板把位置、速度、接触、区域进入和奖励状态写入 Store。角色使用 Godot 运动查询，落体通过 `CharacterBody2D.move_and_slide()` 更新位置、速度和接地标记。

项目可实现同步的 `restore.rebuild(store, native)`，在暂停的新运行中用归档原生观测重建检查点。回调返回 `false` 时，Playground 从起点核验到目标步。浏览原画面只调用 `restore.present(store, native)`，两个回调拿到的原生数据都是只读副本。关节 Store 模板通过空格键连接两个冻结的 `RigidBody2D`，再用右方向键释放并推动其中一个刚体。冻结阶段可以直接恢复姿态和 `PinJoint2D`，运动阶段的恢复走输入重跑。

Store 试玩模板的状态版本 `store-jump-v2` 会在 `restore.rebuild` 中恢复落体的位置和速度。归档标记已接地时，模板用 Godot 的 `apply_floor_snap()` 重建固定地面接触。恢复时核对接地标记和姿态，随后还会校验归档中的原生速度和地面法线。用当前模板新录制的归档声明 `checkpointTakeover: true`，工作台接管和 CLI 分支都可使用已恢复的检查点。完整归档的工作台快跳默认尝试恢复目标检查点。匹配的检查点可以从非零步直接导出可执行片段。此前的录制继续使用归档中的构建。

「移动平台 Store 模板」也由 `@godot-js/react/game` 启动。修改[App.tsx](../apps/playground/playtest-template-platform/App.tsx) 中的跳跃速度或行程，按[模板指南](../apps/playground/playtest-template-platform/README.md)重新录制。项目只用共享 Driver 推进。若时钟或物理结算钩子不可用，先检查驱动、60 Hz 和时间尺度，避免在 tick 中提前读取求解结果。

场景使用单个水平往复的 `AnimatableBody2D` 和一个 `CharacterBody2D`。求解后，平台和角色各自回写位置与速度。接触记录包含平台的场景路径、法线和角色缓存的接触速度。平台掉头时，接触缓存仍保留掉头前的速度。检查点用缓存速度和 `apply_floor_snap()` 重建接触，以 Godot 运动查询核对实际接触体，再恢复平台求解后的速度供角色下一步使用。之后由平台位移重新求解速度。可从角色位于平台上的一步直接导出可执行片段，逐步核验随平台位移、掉头和跳离时的速度继承。

提交步的检查点随 Store 帧一起保存计时器顺序、下步待消费事件和按键顺序。启用了确定性随机的项目还保存生成器的当前状态。恢复在新运行中加载检查点，回读 Store、原生属性与断言，等待 Worker 的绘制回执。

已验证可以在恢复后立即接收新输入的项目，可在 `checkpointVersion: 1` 的协议中声明 `checkpointTakeover: true` 并提供 `restore.rebuild`。验收时从同一步恢复或从起点重跑，然后对两次运行输入相同的新操作，逐步核对 Store、原生观测、输入与效果。项目未声明检查点接管能力时，需要重演原始输入到分叉点。默认交接会释放未由现场输入接续的旧按键。手动脚本可用 `--input-handoff script` 延续停帧上的按压。

工作台的「恢复到该步」和 `restore_playtest_checkpoint({archiveId, timeline, step?, frameId?})` 在新预览中尝试目标检查点，核对 Store、原生观测及断言，并等待绘制确认。检查点不可用时，同一个执行流程从归档可用起点重放输入。

项目接入验收用同一输入分别单步和批量重跑，单步对照最多取前 60 步。候选可升级状态版本，同时声明兼容的动作和断言目录。指定目标断言必须在末帧通过，其余断言逐步与原路线比较。

精确重跑按需读取最多 32 步的窗口，到达目标就停。续跑按原节拍读取余下窗口。同一构建出现首处差异时记录已核验前缀和差异字段。解释画面时可用同帧 Probe，默认保存暂停后节点观测及其迭代身份。归档记录项目自报字段、Worker 时钟、原生 Probe 和人工反馈的来源。每次核验结果留在归档里，含运行身份、源区间摘要及验证、差异或证据不足的终态。候选全程逐步核对，归档仅保存首处差异、首处断言失败的值及最终结果。证据写入失败时，工作台仍按实际结果停驻或停止，并显示保存提示。

打开归档时先核对 SQLite 结构和记录归属。查帧时校验所读的帧，重跑时先校验所需的构建资产，再逐段读取帧。缺失或损坏的帧会报告所属时间线和步号。跨站点或跨编辑器更新重跑时，使用归档的原始发行描述和 PCK，复用站点上摘要相同的引擎和预览资产。预览资产升级后，重跑旧档需要打开与其匹配的版本。运行配置摘要随记录留存，用于诊断。执行匹配依据发行资产、构建和受控 Store 试玩契约。

## 独立读取与运行

需要 Node.js 24 和已经构建的引擎 SDK。

```sh
node scripts/playtest-archive.mjs inspect sample.godotrecord
node scripts/playtest-archive.mjs frames sample.godotrecord original 1 10
node scripts/playtest-archive.mjs frame query sample.godotrecord --step 1 --field /count
node scripts/playtest-archive.mjs frame diff sample.godotrecord --from 1 --to 2 --field /count
node scripts/playtest-archive.mjs frame plan sample.godotrecord --plan-file tasks.json
node scripts/playtest-archive.mjs frame list sample.godotrecord --timeline original --limit 32
node scripts/playtest-archive.mjs frame evidence sample.godotrecord --step 1
node scripts/playtest-archive.mjs frame history sample.godotrecord --step 1
node scripts/playtest-archive.mjs frame history-dump sample.godotrecord --from 1 --to 60
node scripts/playtest-archive.mjs observations sample.godotrecord original
node scripts/playtest-archive.mjs materialize sample.godotrecord ./new-preview-directory
```

`frame history` 返回所在记录帧的中间及最终写入，可按 `--frame-id` 寻址。每条记录的 `index` 是该帧内的提交下标。逐帧重放核验结算状态，逐提交历史可独立查询。旧归档的 `available` 为 `false`，保留按帧查询能力。Agent 也可以在 `read_playtest_store_plan` 中加入 `{op: 'history', at: {timeline, frameId}}`。`frame history-dump` 可用步号或稳定帧 ID 指定起止位置，并导出可交给 `storeHistory.restoreFromDump()` 的区间历史，`coveredFrom` 指明可追溯提交的起点。区间经过未记录逐提交历史的旧帧时，以最后一处旧帧为快照基线。

受控运行时恢复检查点时，会装载目标时间线的 Store 提交历史，并与目标帧的状态、模拟时间、存档和输入状态一起校验。新归档按录制时的 `maxHistoryDuration` 读取历史，缺少该配置的旧归档在运行时裁剪。恢复历史受 8192 条及 8 MiB 载荷限制，工作台通过 `storeHistoryLength` 返回保留的条目数。已裁剪的帧无法随检查点恢复，旧运行时可能只恢复目标状态。将历史合入新版初始状态时，`mergeFrom()` 按顺序重放原提交的字段变化，包括把字段设回旧初值的提交。

`frame query` 和 `frame diff` 从 SQLite 读取已提交的 Store，运行资产缺失时也可以查询。可用 `--step 0` 或 `--from 0` 引用初始状态。省略 `--field` 时读取整个 Store，指定字段时使用 JSON Pointer，例如 `/players/0/score`。`query` 的 `found` 区分缺失字段和显式的 `null`。`diff` 返回新增、删除和变更的路径，默认比较同一条时间线，跨分支比较时用 `--from-timeline` 指定起点的时间线，用 `--timeline` 指定终点的时间线。

新提交的帧带有稳定的 `frameId`。可以在 Playground 的帧记录或 CLI 的 `frame evidence` 回执中读取它。`frame query`、`frame evidence` 和 `bundle-replay` 支持 `--frame-id`，`frame diff` 支持 `--from-frame-id` 和 `--to-frame-id`。同时指定步号和 ID 时，两者须指向所选时间线上的同一帧。重录后旧 ID 会返回 `frame_unavailable`。跨分支继承的前缀和导出的可执行片段保留原帧 ID。此前没有保存 ID 的帧仍可按步号查阅。

帧查询、反馈、裁剪、回放打包和执行类命令省略 `--timeline` 时使用归档的活动分支。显式 `--timeline original` 可继续读取原始路径。使用 `--dry-run` 时以旁档上的活动分支为准。`frame plan` 和 Playground API 的批量请求都允许各项帧选择省略 `timeline`，在同一次读取中统一解析为活动分支。

`frame list` 在一个只读快照中按所选时间线的步号列出帧坐标。每项包含 `step`、`ownerPath` 和可用的 `frameId`。可执行片段额外返回 `sourceOwnerPath`，并从片段的可见起点开始列出。可用 `--from`、`--to` 或对应的 `--from-frame-id`、`--to-frame-id` 指定闭区间。`--limit` 默认为 64，最多为 128。翻页时将回执的 `nextStep` 和 `toStep` 分别传给下一次的 `--from` 和 `--to`。`nextStep` 为 `null` 时已到达区间末尾。`--dry-run` 可读取旁档。列表只读取坐标，可以用 `frames FILE PATH FIRST LAST` 或 `frame evidence` 获取完整帧。

`verify`、`branch` 和 `step` 也接受 `--frame-id` 来定位验证末步、分叉点或续录起点。可同时提供 `--step`（`verify`、`branch`）或 `--from`（`step`）核对步号。成功回执带有所选的 `frameId`。使用 `step` 时仍可用 `--expect-head` 独立核对当前末步。提交事务会再次检查起点 ID，防止并发重录在同一步号放入新帧后继续写入。

`frame plan` 在同一冻结归档视图上执行 1–32 项任务，按输入顺序返回 `results`。Store 查询、比较、历史及 `evidence`、`events` 无需启动游戏，支持 v1 完整帧与 v2 增量归档。截图用 `frame screenshot`，单次命中查询用 `frame hit`。这两个命令使用匹配的归档运行时复验。CLI 的退出状态表示计划能否执行，每项成功与否读取自己的 `ok`。Playground Agent 可用 `read_playtest_store_plan({ archiveId, tasks })` 执行其中的离线任务，归档 ID 从 `get_playtest_archive` 获取。

每个任务可以指定唯一非空的 `taskId`。只要一项使用 ID，其余任务也要指定，缺失、重复或回复数量不符会拒绝整批。调用方按 ID 关联各项，再检查 `results[i].ok`、`failures` 和计划的 `ok`。有 ID 的任务失败时 Agent 也会返回 `ok: false`，分项结果保留在 `result`。无 ID 旧计划按位置返回。CLI 的 `frame plan`、`frame diff` 可加 `--compat`，对应 Agent 的 `compatibility: '1game'`，此时计划必须带任务 ID，比较限定为当前分支正向，原有的跨分支和逆向比较仍可通过默认模式使用。使用 `--revision` 或 `expectedRevision` 可拒绝归档修订变化的请求。

CLI 命名计划可把离线任务和 `hit` 放在同一个 JSON 文件。下面的计划读取计数器第 2 步的归档值，并在同一修订的 Web 回放中检查命中及运行态计数。

```json
[
  {"taskId":"saved","op":"query","at":{"step":2},"field":"/count"},
  {"taskId":"live","op":"hit","at":{"step":2},"point":{"x":0.02,"y":0.02},"field":"/count"}
]
```

每个 `hit` 任务都用归档运行时核验到指定录制帧，坐标为根视口内的归一化位置。提供 `field` 时，从同一停帧的运行实例读取一个 Store 字段。结果包含 `timeline`、`step`、`frameId`、`runId`、`hit` 和可选的 `runtimeStore`，后者包含 `field`、`found`、`storeRevision` 和找到的 `value`。运行时缺少相应能力时该任务失败，其他查询结果仍可读取。纯离线计划沿用原有读取路径。

跨帧读取提交历史可用 `read_playtest_history_page({ archiveId, timeline, from, to, direction, limit })`，方向取 `forward` 或 `backward`，每页 1–128 条。将 `next` 原样作为下一次请求的 `cursor`，修订、分支或查询范围变化后从首页重读。

批量计划和 Playground API 的帧选择接受 `{ timeline, step }` 或 `{ timeline, frameId }`，也可同时提供步号和 ID 来校验位置。新保存的反馈携带对应的帧 ID。打开或导出回放时会核对反馈是否仍指向原帧。

```json
[
  {"op":"query","at":{"timeline":"original","step":0},"field":"/players/0/score"},
  {"op":"diff","from":{"timeline":"original","step":12},"to":{"timeline":"branch-1","step":12},"field":"/players/0"}
]
```

`frame evidence` 同时读取指定步的实际输入、Store、断言、原生观测与反馈，回执区分当前浏览的时间线、帧和每条反馈各自所属的时间线。`observations` 列出指定时间线自身的记录。Playground 可直接比较两个位置，也可由 Agent 调用 `get_playtest_archive` 获取归档坐标，再调用 `read_playtest_frame` 或 `diff_playtest_frames`。浏览器和 CLI 都能在缺失运行资产时读取数据。帧出错时，归档列出出错的所属时间线和步号，各条时间线仍能浏览各自的连续有效前缀。启动重跑时另行校验执行资产。

### 已录制帧的反馈

`feedback add` 给选定帧追加反馈，并在回执中返回稳定的 `feedbackId`。传入自定义 `--feedback-id` 时，也要传入 `--frame-id`，以便重试时仍能核对原帧。用相同的反馈 ID、时间线、帧和文本重试会返回原记录。该 ID 已绑定其他位置或文本时，命令返回 `feedback_conflict`。

`feedback update` 按 `--feedback-id` 修改已有反馈的文本，沿用原记录的时间线、帧和分页顺序。反馈不存在时返回 `feedback_unavailable`。`feedback list` 按记录 ID 从新到旧返回该帧最多 64 条可见反馈，将回执的 `next` 作为下一页的 `--before-id`，为 `null` 时已读完。帧可以按 `--step` 或 `--frame-id` 选择，同时传入时必须指向同一帧。重录后失效的帧 ID 返回 `frame_unavailable`。旧档缺少帧 ID 时仍可按步号新增反馈，由 CLI 生成反馈 ID。旧反馈仍可分页读取。

```sh
node scripts/playtest-archive.mjs feedback add run.godotrecord --timeline candidate \
  --frame-id "$frame_id" --feedback-id "$feedback_id" --text "检查这一步的 Store"
node scripts/playtest-archive.mjs feedback update run.godotrecord --timeline candidate \
  --frame-id "$frame_id" --feedback-id "$feedback_id" --text "已核对这一步的 Store"
node scripts/playtest-archive.mjs feedback list run.godotrecord --timeline candidate --frame-id "$frame_id"
```

在分支上给继承帧新增反馈时，反馈归属所选分支，帧 ID 沿用原帧。使用 `feedback add --dry-run` 或 `feedback update --dry-run` 时，首次写入创建旁档，后续写入复用旁档。旁档过期后仍可用 `feedback list --dry-run` 查看。采纳旁档后，反馈随其他已提交内容一起进入主档。可执行片段保留其中反馈的稳定 ID。

### 导出 Store 区间

`extract` 从归档或片段导出一条时间线的闭区间，无需预先保存反馈。输出 `.html` 时可以离线打开并逐步查看 Store、输入、原生观测和断言。输出 `.json` 时可用脚本读取同一份数据。

区间两端可以各自用步号（`--from`、`--to`）或帧 ID（`--from-frame-id`、`--to-frame-id`）指定。同一端同时提供步号和 ID 时，两者必须指向所选时间线上的同一帧。重录后失效的 ID、其他时间线的帧和不匹配的步号会返回 `frame_unavailable`，文件不会发布。回执包含原路径的 `fromStep`、`toStep`，以及归档中可用的 `fromFrameId`、`toFrameId`。

```sh
node scripts/playtest-archive.mjs extract run.godotrecord --from 0 --to 12 --out opening.html
node scripts/playtest-archive.mjs extract run.godotrecord --timeline candidate \
  --dry-run --from-frame-id "$start_id" --to-frame-id "$end_id" --out trial.json
```

默认时间线是 `original`。片段保留原始步号、构建和录制身份，每帧包含 `ownerPath`，继承帧仍指向原所属分支。第 0 步的初始状态保存在 `baseline` 中。`--dry-run` 直接读取已有旁档，回执包含 `effectivePath`，过期旁档也可导出。HTML 和 JSON 片段最多 600 个位置，产物最多 8 MiB。输出需要新文件名，CLI 不会修改输入归档。

输出名以 `.godotrecord` 结尾时，`extract` 生成可独立验证的线性片段，携带运行资产、所选帧与可见观测。导出范围至少包含一个已录制帧。从第 0 步开始时重跑所选前缀。从非零步开始时，首帧需要可用的检查点，CLI 用匹配构建恢复这一帧，再逐帧核验到区间末尾。全部通过后才发布文件。可用 `--timeout MS` 调整超时，或加 `--godot /path/to/godot-js` 选择原生 GodotJS 核验。

```sh
node scripts/playtest-archive.mjs extract run.godotrecord --timeline candidate \
  --dry-run --from 12 --to 24 --out trial.godotrecord
node scripts/playtest-archive.mjs verify trial.godotrecord
node scripts/playtest-archive.mjs frame evidence trial.godotrecord --step 12
```

片段的线性时间线名为 `original`，步号沿用输入档。`inspect` 的 `header.clip` 包含来源时间线和各帧区间的归属，`frame evidence` 用 `sourceOwnerPath` 返回指定帧的原归属。`verify` 回执的 `source.digestFrom` 标出覆盖起点，非零步恢复回执还会给出 `original.restoredFrom`。如果首帧缺少检查点，或裁剪后保留的历史无法满足玩法的 `historyRequirement`，CLI 会返回 `checkpoint_unavailable`。v2 还要求玩法支持 `checkpointTakeover`，且片段首帧不能依赖被裁掉的触点事件。原档仍有开局输入时，可加 `--replay-prefix` 重试。后缀偏离会返回 `E_PLAYTEST_CLIP_VERIFICATION` 并报告首处偏离。

带分享定位的片段可通过 `inspect` 查看 `header.clip.feedbackTarget`。再次裁剪时，新选区仍包含分享帧才会保留原定位。

Playground 和 CLI 均可打开可执行片段、回放和添加反馈。在 Playground 快进到检查点片段的中间步后，继续回放会从起始检查点重新核验到片段末尾。接管和分支续录使用源档。含完整输入前缀的片段支持候选比较。

如果旧档中某帧的 Store 已变化，提交列表却为空，导出的片段会保留该帧的结算状态，并将提交明细标为缺失。即使该帧位于片段开头，也会用源档中可用的前一帧核对。导出不会改写源档。

对于依赖先前物理步骤的场景，可以显式加入 `--replay-prefix`。例如已有原生 `CharacterBody2D` 录制的检查点只恢复了姿态，需要原输入来重建接地缓存。

```sh
node scripts/playtest-archive.mjs extract run.godotrecord --replay-prefix \
  --from 38 --to 113 --out grounded.godotrecord
node scripts/playtest-archive.mjs verify grounded.godotrecord
```

此模式从第 0 步重跑到区间末尾，`source.digestFrom` 为 `0`。首帧可以缺少检查点。文件包含裁剪起点之前的输入和状态，常规帧查询、观测和展示只覆盖所选区间。来源若是从非零检查点开始并已裁去前缀的片段，命令返回 `prefix_unavailable`，需要使用仍含原始输入的归档。只要前缀或选段出现偏离，命令就不会发布文件。

候选通过后，用「采纳并保存候选」保存验证过的固定构建、工程快照及验证证据。「打开本次验证的原归档」回到验证使用的时间线。「回退到原项目副本」从完整原归档恢复一个可编辑的项目副本。在线反馈只含试玩记录时，在回退前导入同一构建的完整归档，并填入其本地归档 ID。「试玩此归档版本」可运行已保存构建。

`materialize` 在新目录恢复归档中按摘要校验的预览资源、PCK 和项目快照。独立消费者在受信的匹配预览地址使用 `prepareWorkerRelease`，再用 `@godot-js/project-tools/browser` 的 `prepareArchivedPlaytest` 核验并装载归档 PCK。已启动的运行可以用 `@godot-js/engine/playtest/session` 按帧窗口投递归档数据。

### 从命令行录制和验证

完整录制、滚动录制和回放片段默认写为 v7，显式详细历史使用 v8，dense 使用 v9。v2 契约要求 v9 和 dense。各版本用同一套增量编码保存 Store 与项目声明的键值状态。录制定期写入完整状态，滚动裁剪会重建保留区间的第一帧。录制时无需指定编码参数。

需要已构建的 SDK、Chromium 和匹配的本地 Direct 站点。可以使用 Full/debug 或下文启用试玩的 2D release。项目输入可以是 schema 4 JSON 或 Godot 工程目录。录制目录项目时，用 `--entry` 指定绑定受控玩法 Store 的 `start` 脚本。

```json
{"actions":[{"key":"Space","holdSteps":3,"waitSteps":8}]}
```

把输入脚本存为 `input.json`。Web 在加载游戏前通过 Playwright 检查整份脚本的键名。键名无效时退出 2，报告对应的 `/actions/下标/key`，不创建归档。脚本通过 Chromium 发出真实按键，`holdSteps` 和 `waitSteps` 分别规定派发按下和释放后等待的最少结算步数。归档保存引擎实际消费的步号，后续验证按该归档重放。

用 `steps` 向受控 Store 投递项目声明的逻辑动作。每项 1–120 步，按以下规则等待。Live、Web 手动录制和 Native 使用相同的 `until: {path, equals, not?: true}`。路径是相对 Store 的 JSON Pointer，最长 512 字符，空串表示根。目标值可为 `null`、数组或对象，JSON 编码不超过 4096 字节。以 `equals` 的值为第 0 层，子值最多嵌套 13 层。省略 `not` 时等待相等，传入 `not:true` 时等待不相等。其他取值（含 `false`）无效。路径缺失仍报错，显式 `null` 可以比较，观察值超过比较预算时两种条件都不会命中。`checks` 仍只支持原有写法。

- 纯等待先读取当前位置。已满足时跳过该项，路径缺失时立即停止，不产生帧。未命中则逐帧检查。若需要至少推进一帧，先加一个不带条件的步骤。
- 非空 `input`、`pointers`、`storage`，显式 `inputTimeMs`（含 0）或 `inputOnly:true` 表示有动作。动作仅在第一帧交付，首帧计入预算。后续帧可延续按住状态。首次命中或路径消失时停止等待。仅指定 `deltaMs` 不强制推进。
- `inputOnly:true` 或显式 `inputTimeMs` 要求 `steps:1`。独立输入帧不推进物理时钟。末步命中算成功，条件失败则不再执行后续项。

以下脚本从 Counter 初态开始，第一项和末项立即匹配，中间一项加分一次并释放按键。最终计数为 1，新增一个逻辑帧，物理步增量为 0。

```json
{
  "steps": [
    {"steps":3,"until":{"path":"/count","equals":0}},
    {"steps":1,"inputOnly":true,"input":[
      {"action":"increment","pressed":true},
      {"action":"increment","pressed":false}
    ],"until":{"path":"/count","equals":0,"not":true}},
    {"steps":3,"until":{"path":"/count","equals":0,"not":true}}
  ]
}
```

删除第二项中 `until` 的 `not` 字段可复现条件失败。此时动作仍执行一次，计数仍为 1，第三项不执行。检查退出码和回执才能区分两组。条件路径缺失时会附加 `diagnostics.code: "path_missing"`、从 0 开始的项下标 `index` 和路径 `path`。

脚本根只写 `steps` 或 `actions` 其中之一。额外字段、无效列表或超限条件会在执行前以 `CLI_BAD_ARGS` 退出 2，`diagnostics.path` 定位输入项。使用 `--dry-run` 选择旁档。输入帧和存档写入 API 同样拒绝传错的顶层字段，存档内容中的业务字段名不受此限制。

```sh
node scripts/playtest-archive.mjs record /path/to/project --entry src/start.ts \
  --site /path/to/full-debug-site --input input.json --out run.godotrecord --feedback "检查末尾状态"
node scripts/playtest-archive.mjs frames run.godotrecord original 1 1
node scripts/playtest-archive.mjs verify run.godotrecord
node scripts/playtest-archive.mjs verify run.godotrecord \
  --candidate /path/to/candidate --entry src/start.ts --site /path/to/full-debug-site \
  --assertion counted --preserve-through 0 --candidate-mode regression
```

验证原记录只需完整归档，命令会在独立 Chromium 中运行匹配构建。传入 `--candidate` 时，先核验完整原路径，再对候选执行相同输入。`--candidate-mode` 默认为 `regression`，只验证已有目标、保护范围和非目标断言，不能传 `--checks`。两种模式都保护初态和 `--preserve-through` 指定的前缀，逐步核对其他断言。

要验证 JSX 模板中“一次按键改为加两分”，保留原版的 `scored`（得分大于零），用一次空格的完整录制执行下列命令。

```sh
node scripts/playtest-archive.mjs verify original.godotrecord \
  --candidate candidate.project.json --site /path/to/full-debug-site \
  --assertion scored --candidate-mode repair \
  --checks '[{"at":"last","field":"/store/score","equals":2},{"at":"last","field":"/store/x","equals":100}]'
```

`repair` 必须给出 1–100 项独立检查。每项只含 `at`、`field`、`equals`。`at` 是归档步号（0 为初态，包含纯输入帧）或 `"last"`（原档末步）。`field` 是 `/store/`、`/native/` 或 `/storage/` 下最长 512 个 UTF-16 代码单元的 JSON Pointer，同一步不能重复同一路径。期望值仅限字符串、有限数字、布尔值或 null，严格比较。若任一侧缺少该字段，结果为 `insufficient-evidence`。原版至少一项不符、候选全部符合且末步目标为真，才算指定状态修复通过。例如原版得 1 分时，`scored` 已为真，仍可以验证加到 2 分的修改。用 `candidate.comparison.checks` 中的 `original` 与 `candidate` 查看 `missing` 和 `mismatched` 的零基索引。检查 `/storage/slot` 能证明该帧的存档值，持久化还应重新打开游戏验证。HUD 和实际操作效果需核对玩家画面。

结果包含归档时间线摘要、两次运行和构建身份、目标断言在原版和候选的值，以及首处差异的位置。`source.digestThrough` 标明摘要覆盖的末步，重跑提前停止时取运行回执中的末步。工作台保存验证结果和另存候选时，单条证据各限 64 KiB。差异值过大时，报告尽量保留位置并以 `valuesOmitted` 标明原值和候选值已省略。检查项不会被删减。追加回退信息后仍可能超限，此时请缩短检查值并重新验证。断言失败或证据不足时命令以非零状态退出。`--feedback` 把反馈绑定到录制的末步，可用 `bundle-replay` 导出。命令在录制前检查反馈编码后的 64 KiB 上限。录制输出需要使用新文件名。

以下分支和续录示例使用独立的多帧样例，执行前按实际线头调整 `--expect-head` 和起点。使用 `branch` 从现有归档续录。命令用归档内的运行资产，优先为声明了 `checkpointTakeover` 的项目恢复指定检查点。项目未声明该能力、检查点不可用或传入 `--replay-prefix` 时，命令从起点逐步核验到分叉点。默认从活动时间线的最后已提交步分叉，也可用 `--timeline` 和 `--step` 指定父路径与步号。省略 `--name` 时生成分支 ID，结果中的 `timeline` 可传给 `verify`。

```sh
node scripts/playtest-archive.mjs branch run.godotrecord --timeline original --step 1 \
  --name another-run --input input.json --out branched.godotrecord
node scripts/playtest-archive.mjs verify branched.godotrecord --timeline another-run
```

分支续录支持按键 `actions` 脚本。逐步 `steps` 脚本要求归档中的驱动支持脚本化接管。命令从只读快照复制原有时间线、反馈和运行资产。`branch` 和 `step` 都接受 `--retain-seconds 10|30|60` 或 `--retain-seconds 0`，省略时沿用归档默认。`0` 保留已有的可用历史和本次写入的全部帧。完成恢复或前缀核验、续录及最终写入后，才发布新文件。冷恢复成功时，命令回执和首个新帧的来源证据包含 `restoredFrom`。条件未满足等失败会返回非零状态。

使用 `step` 原地推进已经结束录制的时间线。默认使用活动时间线，也可以指定分支。命令默认从该时间线的最后已提交步接管，使用与 `branch` 相同的检查点策略、`--replay-prefix` 选项和输入脚本。自动化可以传入 `--expect-head` 核对所读的旧 HEAD。

```sh
node scripts/playtest-archive.mjs step branched.godotrecord --timeline another-run \
  --expect-head 5 --input input.json
node scripts/playtest-archive.mjs verify branched.godotrecord --timeline another-run
```

显式传入 `--from N` 可以保留第 N 步及之前的轨迹，用新输入替换后面的独占帧和归属该时间线的批注。根时间线可以从第 0 步开始，分支的起点必须位于其分叉步至 HEAD 之间。其他分支引用了待替换的帧时，命令返回 `E_PLAYTEST_SUFFIX_OCCUPIED`。起点落在分叉步之前或 HEAD 之后时返回 `E_PLAYTEST_STEP_RANGE`。可先用旁档试跑，再查看新轨迹。

契约 v2 在裁尾前校验原档帧。所有续录在提交时都核对源修订和起点帧 ID，省略 `--from` 时也会核对。若其他进程已写入，即使步号和状态值相同也会返回 `E_PLAYTEST_HEAD_CHANGED`。请重新读取归档，再决定从哪一帧续写。

```sh
node scripts/playtest-archive.mjs step branched.godotrecord --timeline another-run \
  --dry-run --from 3 --expect-head 5 --input input.json
```

录制先写入私有副本。提交时在同一 SQLite 事务内核对路径、HEAD 和所读内容。历史步续写还会核对待替换的批注和其他分支的引用，再截断并追加。并发操作改变了所读的版本时，过期的命令返回 `E_PLAYTEST_HEAD_CHANGED`。写入回执包含 `previousHead` 和新的 `committedThrough`，指定历史起点时还报告 `from` 和被替换的旧帧数 `replacedSteps`。档案在替换起点记录 `head-replace`，包括旧 HEAD、新末步和输入捕获身份。

普通 `step` 有新增帧就返回 `committedFrameId` 和 `committedRevision`，无需开启渲染检查。`frameId` 仍指指定的起点。若条件未满足或输入后路径缺失，即使退出码为 1，也可能已经写入。先按回执的 `timeline` 和 `committedFrameId` 用 `frame query` 核查实际末帧，避免重复派发。`--dry-run` 的新身份属于有效旁档，主档保持不变。

整份脚本都是在起点已满足的等待，或第一次需要推进之前即发现字段缺失时，不接管输入、不改变线头、历史或反馈。`step` 命中返回成功，缺失退出 1，均报告 `from`、`previousHead`、`replacedSteps: 0`，没有新提交位置。要求交付文件的 `record` 和 `branch` 不生成空文件，纯命中也会以 `no-new-frames` 退出 1。字段缺失优先报条件失败。

已有新帧时，`record`、`branch` 和 `step` 的 `until` 用尽预算或字段缺失，命令先确认已结算帧完整写入，再以退出码 `1` 返回 `ok: false`、`reason: state-condition-not-met` 和实际 `committedThrough`。分支副本可打开并核验，`step` 从历史位置续录时会用这段新前缀替换独占后缀。归档将终止原因写入时间线状态和末帧的 `recording-result`。提交前取消、运行故障或归档冲突会放弃本次续录。发布后回执丢失时只读重开目标，核对修订、帧和实际输入，不要重复发送动作。

使用 `step --dry-run` 在旁档试跑。首次试跑仅在确认写入新帧后才发布同目录的 `文件名.godotrecord.swp`。后续调用在当前旁档上选择起点和核对 HEAD。旁档存在时，主档的 `step` 写入返回 `E_PLAYTEST_SWAP_EXISTS`。两种写入在提交时共用 SQLite 锁，并检查来源修订与起点帧 ID。

```sh
node scripts/playtest-archive.mjs step branched.godotrecord --dry-run \
  --timeline another-run --input input.json
node scripts/playtest-archive.mjs frame query branched.godotrecord --dry-run \
  --timeline another-run --step 7 --field /count
node scripts/playtest-archive.mjs verify branched.godotrecord --dry-run --timeline another-run
```

`frame query`、`frame diff`、`frame evidence`、`frame plan` 和 `verify` 可以用 `--dry-run` 直接读取既有旁档，回执给出 `effectivePath`。用 `inspect --dry-run` 比对主档并查看 `stale`。主档被其他工具修改后，旁档仍可查询和核验，继续试跑会返回 `E_PLAYTEST_SWAP_STALE`。`until` 未命中时，已确认的帧留在旁档中。首次试跑预检失败或整批零步不会创建旁档。零步报告 `swapCreated:false`，已有旁档原样保留。首次有效提交报告 `swapCreated:true`。

用主档路径采纳或丢弃当前试跑。

```sh
node scripts/playtest-archive.mjs dry-run adopt branched.godotrecord
node scripts/playtest-archive.mjs dry-run discard branched.godotrecord
```

`adopt` 校验旁档的帧和执行资产，确认主档仍匹配试跑基线（包括当前分支和导出停帧），收束两档的 SQLite 日志并关闭连接后原子替换主档。成功回执含 `adopted`、`archivePath`、`swapPath`、`schemaVersion` 和 `paths`，随后可在主档直接运行 `verify`。旁档过期会返回 `E_PLAYTEST_SWAP_STALE`。`discard` 删除当前旁档，支持丢弃过期试跑，回执含 `discarded`、`archivePath` 和 `swapPath`。两条命令共用 `step` 的跨进程写入锁，并处理锁内读到的已提交版本。旁档被采纳或丢弃后，已选中该旁档的在途试跑无法提交。

运行前请停止用外部 SQLite 工具读写相关归档并关闭连接。遇到占用或未收束的 SQLite 日志会返回 `E_PLAYTEST_HEAD_BUSY`，释放后可重试。旁档已被采纳、丢弃或尚未创建时返回 `E_PLAYTEST_SWAP_MISSING`。

### 让 AI 试玩移动平台

> 我提前按住空格，落地也没再跳。改成一落地就按，能跳回蓝台吗？保留首跳，给一句能用的提示。

#### 交给 Agent 的任务

盲测只给上面的问题、另一局可信的完整失败归档和以下四条。只用移动平台模板已有的 `jump` 动作，保留原档、工程和存档。

1. 从开局重演 `original`。对照按下、持键、松开、接触与运动，找出第一次真正起跳，保留首跳的按下、松开及此前的全部输入。原线已成功就报告未复现。首跳已错过平台且没有再次接地，就解释为什么只改下次按键无法补救，停止改试。
2. 最多改试两次。每次先说准备何时按、依据和预期。都从原线目标按键前同一个无持键的时刻分支，固定松开时机。先试落地后的第一步，成功就停。若跳空，结合平台运动再选一次。没有可用的按键窗口就说明限制。
3. 前一步接地、按下后离台并连续两步上升才算起跳。从上方下降、脚底贴合台面、水平重叠、重新接触同一平台并随台移动才算落回。下落时水平错开并越过台面算落空。尚在空中或刚接地时，只在原输入脚本末尾加一次等待后重跑。持键时直接续录默认会松键。仍不确定就说明。
4. 每条新线都从开局重演。缺帧、输入意外变化、接触与位置矛盾或重演偏离时，报告异常步并停止。用一句话回答作者，附实际输入、关键步、构建与浏览器版本，以及保留原线和已试分支的一份新档。无改试时引用原档即可。两次失败只说明已试范围。

#### 复跑公开样例

本局提前按住没有再次起跳，刚落地就按会跳到蓝台左边。给作者的提示只描述画面中能看见的动作。

> 第一跳后松开空格。落回蓝台，等它带着黄块向右走一小段，再按一次。

在仓库根目录运行，使用 Node 24、已构建的 SDK 和[匹配的 Chromium](../scripts/agent-kit/README.md#解压试玩和继续开发)。新检出先用 pnpm 10.11 执行 `pnpm install --frozen-lockfile` 和 `pnpm build`。设置 `BROWSER_EXECUTABLE` 为浏览器可执行文件的绝对路径并导出。

**下方脚本仅用于本节的公开样例**，固定复演 `original`、`early`、`retry` 三条时间线，每条 208 步。

- 从零录制时，将 `SITE` 指向含 `playtest/platform-template.json` 的同版 Worker Direct 站点，例如[启用试玩的 2D release](#用-2d-发布模板验收)。不设 `ANSWER`。
- 已有本例的 `answer.godotrecord` 时，将 `ANSWER` 指向该文件。命令行复演使用归档内的运行资产，无需 `SITE`。

盲测或其他归档请跳过下方脚本。将 `file` 设为归档路径，先用 `node scripts/playtest-archive.mjs branches "$file"` 查看各线的 `id` 和末步 `through`。将 `line` 设为实际的 `id`，逐线执行 `node scripts/playtest-archive.mjs verify "$file" --timeline "$line"`，默认核验到该线末步。

```sh
set -eu
out=$(mktemp -d)
echo "$out"
cli=scripts/playtest-archive.mjs
if [ -z "${ANSWER:-}" ]; then
  : "${SITE:?请指定同版试玩站点根目录}"
  down='{"steps":1,"input":[{"action":"jump","pressed":true}]}'
  up='{"steps":1,"input":[{"action":"jump","pressed":false}]}'
  cat > "$out/original.json" <<EOF
{"steps":[$down,$up,{"steps":120},{"steps":7},$down,$up,{"steps":28},
          $down,{"steps":14},$up,{"steps":33}]}
EOF
  printf '{"steps":[{"steps":1},%s,{"steps":13},%s,{"steps":33}]}\n' "$down" "$up" > "$out/early.json"
  printf '{"steps":[{"steps":9},%s,{"steps":5},%s,{"steps":33}]}\n' "$down" "$up" > "$out/retry.json"
  base="$out/base.godotrecord"
  first="$out/first.godotrecord"
  answer="$out/answer.godotrecord"
  node "$cli" record "$SITE/playtest/platform-template.json" --site "$SITE" \
    --input "$out/original.json" --out "$base" > "$out/record.json"
  node "$cli" verify "$base" --timeline original > "$out/base-check.json"
  node "$cli" branch "$base" --timeline original --step 159 --replay-prefix \
    --name early --input "$out/early.json" --out "$first" > "$out/early-branch.json"
  node "$cli" branch "$first" --timeline original --step 159 --replay-prefix \
    --name retry --input "$out/retry.json" --out "$answer" > "$out/retry-branch.json"
else
  answer=$ANSWER
fi
node "$cli" branches "$answer"
for line in original early retry; do
  node "$cli" verify "$answer" --timeline "$line" > "$out/$line-check.json"
  node "$cli" extract "$answer" --timeline "$line" --from 0 --to 208 --out "$out/$line-steps.json"
done
node "$cli" frame diff "$answer" --from-timeline early --timeline retry \
  --from 183 --to 183 --field /rider/x
```

脚本先打印工作目录。确认两支都从 `original` 第 159 步分出，三条线各自的 `*-check.json` 均显示 `ok: true`、`through: 208`。从零录制时只需交付其中的 `answer.godotrecord`。

#### 核对玩法与作者试用

每秒 60 步。对照 `*-steps.json` 中的 `input`、`held`、`native` 和 `store`。第 1 步按、第 2 步松只启动，黄块到第 27 步才首次接地。三条线均在第 130 步起跳，131 松开，160 步末落回。第二跳只改按下时机。

| 时间线 | 按下 → 松开 | 预期结果 |
| --- | --- | --- |
| `original` | 160 → 175 | 处理按下时还在空中，着地后没有新的按下事件，未再起跳。 |
| `early` | 161 → 175 | 黄块向左起跳，平台转向右。第 191 步脚底越过台面，水平边缘相距 106 像素，落空。 |
| `retry` | 169 → 175 | 黄块和平台都向右。第 199 步落回同一 `Platform`，保持接触至 208 步，一起右移 18 像素。 |

判断是否跳回要看离台、下降和重新接触的过程。第 208 步原线与成功线的运动状态相同。[模板](../apps/playground/playtest-template-platform/App.tsx)的 `inheritsVelocity` 只检查腾空且有水平速度，此时落空线为真，成功线为假。

**作者试用**需要同版 Playground。为编辑器和预览准备[两个不同的源](../apps/playground/README.md#preview-deployment)。在仓库根目录打开两个终端，分别将 `SITE` 设为同一站点根目录的绝对路径，再各执行一条命令。若 `SITE` 未设置或为空，命令会在启动前停止。

- 编辑器　`PLAYGROUND_DIRECTORY="${SITE:?请先设置站点根目录}" PORT=4173 node apps/playground/scripts/serve.mjs`
- 预览　`PLAYGROUND_DIRECTORY="${SITE:?请先设置站点根目录}" PORT=4174 node apps/playground/scripts/serve.mjs`

在有界面的 Chromium 打开 `http://127.0.0.1:4173/?presentationBackend=direct&previewOrigin=http%3A%2F%2F127.0.0.1%3A4174`。

1. 在「试玩归档」打开交付档，选 `original`，快进到第 129 步，点「从这里继续玩（新分支）」。接管要等首次输入才推进，从首跳前接管能避免替作者选好第二跳时机。
2. 只给作者看一句提示。分支就绪后聚焦预览，让作者按放空格完成首跳，自选第二次按键时机。
3. 等结果明确再结束录制，记下实际按键、落点和作者采纳、修改或弃用提示的理由。只有作者独立跳回才算提示有效。若失败，先调整提示再试，保留工程复演结果。

#### 可选排查

- **续录时意外松键**　如需从停帧继续并保留按住的动作，见[从按住的输入继续脚本](#从按住的输入继续脚本)。
- **重演范围**　核验回执的 `timeline` 应与所选线一致，`recoveryEvidence.replayed` 覆盖 1–208，`recoveryEvidence.targetReadback` 为第 208 步的 `replay`。
- **归档来源**　录制、原档和交付档原线的 `sourceTimelineSha256` 应一致。分支回执的 `timelineSha256` 应等于该支核验的 `sourceTimelineSha256`。
- **落点**　末条 `frame diff` 命令应显示第 183 步 `early` 和 `retry` 的黄块横坐标分别为 32 和 120。按[本模板的碰撞尺寸](../apps/playground/playtest-template-platform/main.tscn)，落回时两中心横距小于 68 像素，黄块中心纵坐标加 14 与平台中心纵坐标相差不足 1 像素。

### 手动步进后的场景比较

在支持 `gameProbe` ABI 1 的 Full/debug 单线程 window 站点上，Chromium Direct 可检查手动定长步进的首绘。录制端在最后一条命令前挂好探针，取目标帧的第一次绘制。随后另开实例，直接恢复同一检查点，比较首次绘制的视口、像素比、场景树、节点顺序及选定属性。默认从契约取支持的属性。自定义 `props.json` 使用数组，如 `[{"path":"/root/PlaygroundEngineBootstrap/Front","property":"visible"}]`。最多 16 个不同探针。`CanvasItem` 支持 `visible`，`Node2D` 还支持 `position` 和 `rotation`。

```sh
node scripts/playtest-archive.mjs step run.godotrecord --input input.json --check-render --render-props props.json
```

检查 `renderCheck.status` 区分一致（`match`）、有差异（`mismatch`）、证据不足（`unavailable`）和没有新增帧（`skipped`）。使用 `until`、无法直装目标、错过首绘、节点树截断或无法核对采样位置和旋转所依赖的父级缩放时，检查无法证明一致。检查父级缩放只沿采样节点的祖先向上查找，`visible` 不依赖缩放。比较仅覆盖采样属性，不保证像素一致。

显式检查返回 `mismatch` 或 `unavailable` 时命令退出码为 1。已提交的输入仍然有效，先查回执，避免重复输入。省略 `--check-render` 不做额外采样。

在 `frame plan` 的任务数组中，一项 `hit-render` 只恢复一次，在同一停帧取点击命中、场景和可选的实时 Store 字段。坐标是根视口内的归一化值，范围为左闭右开 `[0,1)`。省略 `field` 可跳过读取，传空字符串则读取整个 Store。替换下例帧 ID 后保存为 `plan.json`。

```json
[
  {"taskId":"saved","op":"query","at":{"frameId":"FRAME_ID"},"field":"/count"},
  {"taskId":"scene","op":"hit-render","at":{"frameId":"FRAME_ID"},"field":"/count",
   "point":{"x":0.02,"y":0.02},"render":{"tree":{"depth":4}}}
]
```

```sh
node scripts/playtest-archive.mjs frame plan run.godotrecord --plan-file plan.json --compat
```

逐项检查 `results`。某项失败时仍可使用其他离线结果。旧版可能拒绝新任务并正常退出。

## 归档格式与写入恢复

新归档记录 UTC 格式的 `updatedAt`。写入帧、切换或维护分支、编辑反馈等操作在提交事务时更新它。`inspect`、工作台归档摘要和回放选段可读取该值。导出回放页面沿用源归档的时间，裁剪为独立可执行归档时记录新文件的时间。旧归档在首次成功写入前可以没有该字段。

CLI 在录制前校验项目、引擎和运行资产，再创建输出文件。录制开始后遇到容量限制、运行错误或 `SIGINT` / `SIGTERM` 时，命令尝试写完已接纳的连续帧，保留可读取的归档并报告 `reason`、`committedThrough` 和 `firstMissing`。`committedThrough` 以 SQLite 实际提交的末步为准。录制失败时命令以非零状态退出，仍可对已保存区间查询和核验。`standalone: true` 表示不再依赖同名 WAL 或本机引擎缓存。启用 `--shared-engine` 的录制成功时仍会返回 `standalone: false`。并发读取阻止整理时，已提交的录制仍可用，回执会报告 `exportError`，也可用 `recover` 生成独立文件。

进程被强制结束时，将输出文件和同名的 `-wal` 文件保留在一起。CLI 可以读取其中已提交的前缀。使用 `node scripts/playtest-archive.mjs recover run.godotrecord --out recovered.godotrecord` 导出可从其他环境或浏览器打开的独立文件。恢复命令合并已提交的日志并补齐共享运行资产，保留原文件，输出需要使用新文件名。请在原缓存可用的环境执行。缓存缺失或损坏时不会发布不完整的副本。若原记录未能写入结束原因，回执显示 `unfinalized-recording`。

分支和首帧在同一事务落盘。首帧写入回执丢失时，Playground 重开原归档并核对是否已提交，无法确认时报告写入状态未知，避免重新创建用户已删除的分支。

### Store 历史如何影响恢复

归档帧、模拟步和 Store 提交分别计数。同一步可有多笔提交，纯输入帧不推进模拟时间。默认历史窗口以模拟时间计算，窗口起点的基线不计入可撤销笔数。完整录制的 v2 项目可用 `{ commits: 3, retain: true }` 在空闲后保留回退三笔所需的历史。新增帧若声明 `storeCommits: []`，帧末 Store 必须等于前态。旧档缺明细或空步改变状态时只保留可信末态，从缺口后重新计算连续历史。已知操作和记录状态矛盾时拒绝安装。

普通预览中，`storeHistory.onSeek()` 和 `restoreFromDump()` 只调整 Store 历史，不会移动物理模拟步。下一帧从调整后的历史时间继续，窗口裁剪也按这个时间计算。

新实例遇到检查点历史不足时，可用完整前缀重演。原地恢复在安装前拒绝时，原停帧仍可用。接管前复核停帧、Store、同帧存档和待处理效果，无法证明严格历史要求时拒绝接管。回放证据中的 `restoredFrom` 标记安装点，`storeVerification.replayed` 标记实际重演范围。`frame-end` 只证明这段范围的帧末状态。v2 严格重演的 `commits` 还核对每步内部提交，跳过的前缀不在核验范围内。

单步提交上限与可恢复的历史条数分别计算。即使 v2 单步成功录入 8,192 笔，保留窗口也可能已丢失初始状态，无法直接满足 `full`。滚动裁剪另受「录制保留」条件约束。按下鼠标期间若在不同画布位置或尺寸下采集了移动，录制交接会取消旧按压，避免误点。新的按压与仍按住的按键分别处理。

## 验收

```sh
pnpm --filter @godot-js/engine test
node apps/playground/scripts/browser-playtest-test.mjs --site /path/to/full-debug-site --out /path/to/evidence
# 使用新目录验证启动错误、键盘与手动超限、两轮修复和撤销上一轮修改的反例
node apps/playground/scripts/browser-playtest-author-test.mjs --site /path/to/full-debug-site --out /path/to/author-evidence
node apps/playground/scripts/browser-playtest-store-test.mjs --site /path/to/full-debug-site --out /path/to/store-evidence
node apps/playground/scripts/browser-playtest-panel-control-test.mjs --refresh --site /path/to/full-debug-site --out /path/to/panel-control
node apps/playground/scripts/browser-playtest-panel-control-test.mjs --refresh --strict --site /path/to/full-debug-site --out /path/to/panel-strict
node apps/playground/scripts/browser-playtest-current-fork-test.mjs --site /path/to/full-debug-site --out /path/to/current-fork
node apps/playground/scripts/browser-playtest-store-handoff-test.mjs --site /path/to/full-debug-site --godot /path/to/godotjs --backend both --out /path/to/handoff
node apps/playground/scripts/browser-playtest-coin-test.mjs --site /path/to/full-debug-site --godot /path/to/godotjs --backend both --out /path/to/coin
node apps/playground/scripts/browser-playtest-store-quota-test.mjs /path/to/handoff/handoff-XXXXXX/web-checkpoint.godotrecord
node apps/playground/scripts/browser-playtest-continuation-test.mjs --site /path/to/full-debug-site --out /path/to/continuation
node apps/playground/scripts/browser-playtest-cli-branch-test.mjs --site /path/to/full-debug-site --godot /path/to/godotjs --out /path/to/cli-branch
node apps/playground/scripts/browser-playtest-trial-test.mjs --site /path/to/full-debug-site --out /path/to/trial
node apps/playground/scripts/browser-playtest-pointer-test.mjs --site /path/to/full-debug-site --out /path/to/pointer
node apps/playground/scripts/browser-playtest-cli-hit-test.mjs --site /path/to/full-debug-site --out /path/to/cli-hit
node apps/playground/scripts/browser-playtest-archive-review-test.mjs
node apps/playground/scripts/browser-playtest-joints-test.mjs --site /path/to/full-debug-site --out /path/to/joint-evidence
node apps/playground/scripts/browser-playtest-react-test.mjs --site /path/to/full-debug-site --out /path/to/react-evidence
node apps/playground/scripts/browser-playtest-react-test.mjs --native --site /path/to/full-debug-site --out /path/to/native-evidence
node apps/playground/scripts/browser-playtest-react-test.mjs --site /path/to/full-debug-site --out /path/to/receipt-evidence --drop-branch-receipt
node apps/playground/scripts/browser-playtest-replay-test.mjs
node apps/playground/scripts/browser-playtest-replay-test.mjs --file /path/to/evidence/standalone-replay.html
```

`playtest-coin` 使用独立的 coin-v7 项目。脚本接管在第 1 或第 61 步继承按压，计时器到期后得 126。工作台接管时先取消旧按压，再按一次 Z，计数为 258，回退三笔得 255。

`playtest-store-handoff` 保留 v1 的 64、129、256 笔输入，松开后的 Store 与 KV 得分依次为 61、126、253。v2 同局在按下时写 129 笔，再替换一个等值对象。第 2 帧松开得 127 分，原线第 3 帧再次按松后得 1 分。分别从第 1 帧直装和重演后交接触点，分支只松开一次，得 127 分。脚本核对两线 ID、原线摘要和导出重开位置。

用 `--backend both --godot /path/to/godotjs` 检查 Web 与 Native 双向接管。`--backend native --opfs` 可单独核验 Native 玩法与 Chromium 本地文件往返。`--commits 129` 快速检查 129 笔和同局路径，省略后再测短历史、时间边界、8,192 笔及超限时的确认前缀。`playtest-store-quota` 使用 `playtest-store-handoff` 打印的双线文件路径。它在临时 Chromium 站点限制存储配额，检查双页争用和分支首写失败后重开，不改输入文件。`playtest-panel-control` 加 `--strict` 可验证严格历史接管时的在途首写、连续后退及重开。

浏览器验收覆盖真实按键、跨站点打开、核验续跑、分支接管和离线独立执行，并检查候选的中间断言回归、缺失运行资产和大归档的早期跳转。更多范围与边界见 [试玩归档设计](design/playtest-record.zh-CN.md)。


### 浏览器录制超限后如何恢复

普通录制或手动步进失败时先看 `reason`。控制器能确认超限时会附带 `budget`，其中 `step` 是尝试写入的归档步，`simulationStep` 是物理步。`effects` 的 `counts` 列出随机、计时器、原生和外部效果数，例如 64 次随机加一次到期计时器会超过每步 64 项的上限。`frameBytes` 的 `actual` 和 `limit` 是该检测点的 UTF-8 字节数。

`storeCommit=aborted` 表示草稿取消，`committed` 表示玩法状态已生效。不要在当前局重发计分输入。Worker 可能补充时钟字段，已确认的步进仍可能在入队或写库时失败。若没有明细，不推断发生了回滚。CLI 的 `committedThrough` 是归档头，`confirmedThrough` 是录制器已确认的写入，`publishedThrough` 是发布位置。写入失败还应查看 `sourceReason`。保留原档，重新打开并核对路径和帧身份，从最后可复现的确认点另开录制。

### 多轮项目回归

以双跳关卡为例，将站点的 `playtest/template.json` 复制为 `baseline.project.json`，再复制一份为 `candidate.project.json`。只在候选项目的 `/src/App.tsx` 中将 `allowDoubleJump` 从 `false` 改为 `true`。

将以下输入保存为 `double-jump.json`。每段只在第一步按下并释放跳跃键，因此两次输入分别落在第 1 步和第 15 步。

```json
{
  "steps": [
    {"steps":14,"input":[{"action":"jump","pressed":true},{"action":"jump","pressed":false}]},
    {"steps":60,"input":[{"action":"jump","pressed":true},{"action":"jump","pressed":false}]}
  ]
}
```

将以下配置保存为同目录下的 `suite.json`。项目和输入路径相对于配置文件解析。前 14 步应保持不变，第 15 步检查跳跃次数是否达到 2，末步检查是否越过高度标线。

```json
{
  "version": 1,
  "project": "baseline.project.json",
  "input": "double-jump.json",
  "rounds": [
    {
      "id": "double-jump",
      "candidate": "candidate.project.json",
      "assertion": "reachedTarget",
      "feedback": "第二次起跳仍未越过高度标线。",
      "preserveThrough": 14,
      "checks": [{"at":15,"field":"/store/jumps","equals":2}]
    }
  ]
}
```

```sh
node scripts/playtest-archive.mjs suite suite.json --site /path/to/full-debug-site --out regression-run
```

套件默认用 `repair`，每轮单独填写 `checks`。想保留上一轮的得分，就在下一轮的位置检查旁再次列出得分。`mode: "regression"` 仅验证既有目标，不传检查数组。每轮把反馈和帧 ID 保存到上一版归档，先在旧构建重现固定输入，再验证候选的目标断言和应保持的前缀。候选归档来自通过核验的同一次运行，独立重跑通过后才发布归档并写入 `result.json` 的 `versions`。失败时命令返回非零状态，`accepted` 仍指向最后一个通过的归档。可用历史版本的归档打开原项目或运行对应构建。在 Playground 中，Agent 可调用 `verify_playtest_candidate({archiveId, timeline, assertion, preserveThrough, mode, checks})`，核验所选归档和调用时的编辑器修订。验证结论在写入归档前确定。写入期间若修改项目，结论仍对应原先核验的构建，采纳需要重新验证当前修订。

宿主可传入 `feedbackId`、`feedbackStep` 与 `targetStep` 固定反馈和本次验证末步。选择的末步必须对应当前归档的时间线末尾。CLI 的 `verify` 可传 `--feedback-id`，非末步反馈还要传末帧的 `--step` 或 `--frame-id`。可用核验片段将原反馈步作为独立时间线的末步。工具返回 `ok` 时还需检查 `result.outcome` 和 `result.passed`。`result.plan.planSha256` 绑定按原档末步解析的检查数组和验证计划，`verification`、`evidenceSaved`、`canAdopt`、`adopted`、`canRollback` 分别报告核验结论、证据保存、采纳资格、是否已采纳及回退能力。

验证通过后，调用 `adopt_playtest_candidate({archiveId, artifactId, runId})`，分别传入原归档 ID 与验证回执中的候选产物 ID、运行 ID。可以同时提交 `planSha256` 绑定刚核验的计划，要求原项目可回退时传 `requireRollback: true`，并用 `rollbackArchiveId` 或 `inbox` 提供一种来源。采纳会重新比对原时间线的末步与摘要，并返回可打开的候选归档 ID。调用 `rollback_playtest_candidate({archiveId, rollbackArchiveId})` 时，`archiveId` 是采纳回执中的候选归档 ID。若验证来源是在线反馈片段，需要先用 `open_playtest_archive({file})` 导入同一构建的完整原档并取得 `rollbackArchiveId`。先导入完整原档，再打开反馈和采纳候选，能在同一工作台完成回退。

### 发布固定构建供玩家试玩

```sh
node scripts/playtest-archive.mjs bundle-player run.godotrecord --out player-release \
  --preview-base https://preview.example.com/versions/my-build/ --include-runtime
```

先把 `preview/` 部署到指定的预览地址，再把 `player/` 部署到另一个 HTTPS 源，将玩家页链接发给试玩者。预览源需允许跨源读取运行资产，可参考 `apps/playground/scripts/serve.mjs` 的响应头配置。本机可以使用两个不同端口的回环 HTTP 地址。玩家点「开始试玩」后加载经过校验的固定构建。浏览器无法录制时，玩家仍可试玩，页面会提示反馈不可用。试玩者填写反馈、下载 `.godotrecord` 并交给作者。作者在 Playground 打开文件后可以定位到反馈帧，查看输入、状态和构建身份。

需要允许从完整归档续玩时，在上述命令中另加 `--site /path/to/trusted-full-debug-site`。目录应来自发布者信任的完整站点构建，包含 `manifest.json`、`engine-release.json` 和受清单校验的 `playtest/approved.json`。打包器比对站点、模板构建和归档实包，任一不匹配即停止打包。仅传 `--include-runtime` 不会开启续玩。初始帧启动包和片段不支持此选项。

开始前选择录制范围。默认本地保留最近 30 秒，也可选 10 秒、60 秒、从开局录制或关闭录制。项目不支持所选滚动窗口时，页面会要求重新选择。滚动录制裁去开头后，需重新开局才能提供可用于完整候选验证的输入。

本地交付只有初始帧的存档时，使用独立启动包。**此选项会写入工程源码及初始 KV**，仅向允许读取这些内容的接收者分发。命令自动打包运行资产，不含后续输入、帧和反馈。玩家页校验构建身份、初始状态、存档和运行参数，忽略此前保留的本地进度。首次游戏输入后才推进到第 1 步。

```sh
node scripts/playtest-archive.mjs bundle-player run.godotrecord --initial-only --out initial-player \
  --preview-base https://preview.example.com/versions/my-build/
```

为固定构建启用在线反馈时，使用 `--online-feedback` 打包，并用 `serve-player` 提供玩家页和反馈 API。刚采纳且只有初始帧的构建也可在线发布，完整工程和初始 KV 留在服务端，玩家从自己的存档开始。玩家在开始前选择「在线反馈 · 从开局录制」。提交失败后可在本机队列重试。跨版本记录只显示分组和本地处理入口，请回到原版本重试。若同一条反馈已重新入队，旧页面的回执不会清除新副本。

```sh
node scripts/playtest-archive.mjs bundle-player run.godotrecord --out player-release \
  --preview-base https://preview.example.com/versions/my-build/ --include-runtime --online-feedback
node scripts/playtest-archive.mjs serve-player --player player-release/player \
  --preview player-release/preview --inbox /var/lib/godotai-playtest/my-build \
  --origin https://play.example.com --editor-origin https://editor.example.com --port 4173
```

在服务端环境变量 `GODOTAI_PLAYTEST_AUTHOR_TOKEN` 设置私有作者密钥，长度为 24 至 512 个非空白可打印 ASCII 字符。服务默认监听 `127.0.0.1`，生产环境由 HTTPS 反向代理暴露玩家站点根路径。让 SQLite 收件箱位于独立持久卷，保留固定的预览发行版和 PCK。每次上传最多 24 MiB，每个收件箱最多 2,000 条及 256 MiB 反馈数据。服务只接收匹配当前发布构建的片段，同一反馈编号和内容可安全重试。

玩家提交时发送输入、帧状态、反馈文字和构建引用。玩家页在试玩时准备构建固定的运行资产。资产准备完成后，即使预览源断开，也可下载包含运行资产的便携片段。作者在「在线反馈收件箱」填写服务地址和密钥，读取反馈并打开指定原帧。服务读取时补齐资产并提供可独立执行的归档。工作台必须使用匹配的当前预览，或配置下文的历史预览地址。

Agent 可通过 `list_online_playtest_feedback({origin, authorToken, before})` 分页读取，后续页使用返回的 `nextBefore`。通过 `open_online_playtest_feedback({origin, authorToken, feedbackId})` 打开反馈并取得归档 ID 与停帧回执。编辑器载入候选后，可用同一输入前缀执行验证、采纳和回退。

在本机复跑离线选帧流程时可运行 `node apps/playground/scripts/browser-playtest-player-test.mjs --site /path/to/full-debug-site --archive /path/to/platform.godotrecord --review`。该用例校验绘制回执、断网导出、独立重放及创建可续玩副本。

在本机复跑在线流程时可使用 `pnpm --filter @godot-js/playground test:browser:playtest-online --site /path/to/full-debug-site --long-prefix`。测试启动独立的玩家、编辑器和预览源，并用指针存档模板验证提交重试、原帧、修复和回退。

### 管理同一个项目的多个试玩版本

为每个固定构建保留玩家包、对应的预览发行版和私有完整归档。发布前停止写入源档。遇到非空 `-wal` 或 `-journal` 时先执行 `recover`，共享源档用 `repack --mode portable` 转换，清单的 `archive` 指向新文件。服务按摘要原样下发，不会代为转换。归档里的工程快照供作者恢复项目。由「采纳并保存候选」导出的归档还携带关联的反馈 ID 和核验摘要。

```json
{
  "version": 1,
  "releases": [
    { "id": "r1", "player": "r1/player", "preview": "r1/preview", "archive": "private/r1.godotrecord" },
    { "id": "r2", "player": "r2/player", "preview": "r2/preview", "archive": "private/r2.godotrecord" }
  ]
}
```

```sh
godotai-playtest serve-player --project project.json --inbox /path/to/private-inbox \
  --origin http://127.0.0.1:4173 --editor-origin http://127.0.0.1:4174
```

路径相对于项目清单。每个版本的玩家地址为 `/versions/<id>/`，根路径跳到清单最后一个版本。收件箱使用同一 SQLite 库持久化发布 ID 与归档摘要。发布新构建时追加新 ID，并保留仍需接收反馈的旧版本条目。作者通过同一收件箱打开任一版本的反馈帧，或点击「恢复发布项目副本」恢复该帧对应的可编辑工程。源码下载需要作者密钥。

Agent 可用 `list_online_playtest_releases({origin, authorToken})` 查看版本及其采纳来源，用 `restore_online_playtest_project({origin, authorToken, version})` 或 `feedbackId` 恢复项目。在新的工作台会话中先恢复已发布的候选，再调用 `rollback_playtest_candidate({archiveId, inbox: {origin, authorToken}})`，即可通过候选回执中的反馈 ID 找回经过身份核对的原构建。使用 `test:browser:playtest-online --project-versions` 复跑两次发布与跨会话回退。

### 归档分支与长时间线定位

```sh
node scripts/playtest-archive.mjs branches branched.godotrecord
node scripts/playtest-archive.mjs branches branched.godotrecord create --name repro --step 30 --dry-run
node scripts/playtest-archive.mjs branches branched.godotrecord checkout --timeline another-run --out active.godotrecord
node scripts/playtest-archive.mjs branches branched.godotrecord delete --timeline another-run
node scripts/playtest-archive.mjs branches branched.godotrecord delete --timeline another-run --out cleaned.godotrecord
node scripts/playtest-archive.mjs branches branched.godotrecord truncate --timeline another-run --step 60 --out trimmed.godotrecord
```

`create` 从指定位置建立已完成的命名分支，继承原帧 ID，无需运行游戏。省略位置时取所选时间线末帧，省略时间线时取活动时间线。可通过 `--dry-run` 在暂存档试建或用 `--out` 生成新归档。工作台可从所选帧建分支，Agent 可调用 `create_playtest_branch`。

CLI 的 `branches FILE create --compat --name 第一条路线 --out next.godotrecord` 或 Agent 的 `create_playtest_branch` 加 `checkout: true` 会在同一事务内创建和检出分支。名称允许中文、归一化空白后限 32 个 UTF-16 代码单元，后续寻址使用返回的 `head.timeline`。省略位置或指定 `--step last` 选中父时间线末帧，指定历史位置需传稳定的 `--frame-id`。分支的 `createdFrom` 保存创建时的来源时间线、步号、帧 ID 和操作类型。删除中间分支后，该来源可能已经不存在，恢复时请使用当前时间线和帧 ID。离线创建不会启动游戏。

在已核验的停帧使用工作台“从停帧立即分支并接管”或 `fork_playtest_from_current_frame({ archiveId, timeline, step, frameId, runId, positionId, name })`。请原样传回 `parked` 中的身份字段。初次定位可省略 `positionId`，等同于 0。原地重定位成功后，即使步号和帧 ID 没变，旧请求也会被拒绝。确认回滚后继续使用原位置。旧驱动省略接管回执中的位置序号时，工作台以接管前的 `describe` 核对位置。调用方仍须传回最近的停帧序号。省略 `name` 会生成唯一名称。需要支持该命令的驱动、稳定帧 ID、没有待消费事件并且当前状态及域存档与目标一致。成功创建后立即切换，不等待新输入。检查 `ready` 判断预览是否已允许接管，若为 `false`，分支已经持久化，请按 `reason` 恢复接管，避免再次创建。原有“从这里继续玩（新分支）”仍在写入首个新帧时创建。

`checkout` 持久化活动时间线，也可以修复失效的活动分支引用。已有文件默认使用 `original`。`verify`、`step` 与 `branch` 可用 `--timeline` 覆盖默认选择。删除非活动分支时，共享帧和反馈保留原身份，存活子分支重新挂接。删除预览列出共享前缀的使用者。`truncate` 只删除选中分支的独占后缀，其他分支仍引用后缀时会拒绝。省略 `--out` 可以查看删除或截断预览。Agent 可通过 `plan_playtest_branch_deletion`、`delete_playtest_branch`、`plan_playtest_branch_truncation` 和 `truncate_playtest_branch` 操作。

普通定位从归档可用起点重放输入。片段和滚动归档从保留的根检查点开始。回执的 `restoredFrom` 和 `source.digestFrom` 标明实际覆盖区间，`suffix-verified` 表示该段已核验。候选回归从第 0 步核验完整原路径。

### 项目级回归工具

可用本仓库构建的安装包在独立项目或 CI 中运行试玩测试。准备与项目匹配的 Full/debug 站点以及 Playwright Chromium。

```sh
pnpm --filter '@godot-js/react-browser...' build
node scripts/build-playtest-kit.mjs --out /tmp/godotai-playtest-kit
npm pack /tmp/godotai-playtest-kit --pack-destination /tmp
```

在消费项目中安装打包后的文件，再从项目目录运行测试。安装目录下的 [README](../scripts/playtest-kit/README.md) 和 `examples/` 提供计数、跳跃和指针三个可运行示例，包括故意等不到目标后按帧 ID 查询和重演的步骤。

```sh
pnpm add -D /tmp/godot-js-playtest-0.1.0.tgz
pnpm exec godotai-playtest test playtest.json --site /path/to/full-debug-site --out test-results
```

```json
{
  "version": 1,
  "tests": [{
    "name": "save-slot",
    "project": "game.project.json",
    "input": "playtest/input.json",
    "storage": "playtest/initial-save.json",
    "checks": [
      { "at": 0, "field": "/storage/slot", "equals": 7 },
      { "at": "last", "field": "/storage/slot", "equals": 10 },
      { "at": "last", "field": "/assertions/saved", "equals": true }
    ]
  }]
}
```

断言的 `checks[].field` 从完整帧读取，例如 `/store/count`。步骤的 `until.path` 从 Store 读取同一个值时用 `/count`。用例误写 `check` 或给断言添加未知字段会使该用例失败。内联步骤中至少有一次点击或一个 `until` 条件时才可省略 `checks`。仅推进步数或发送输入的用例须提供至少一条断言。

路径相对于测试清单。每个测试单独录制、重跑和检查目标帧。测试失败时返回非零退出码，`result.json` 保留实际值、运行回执和失败帧 ID。已有帧上的失败断言也会写成可回放的归档反馈。安装包同时提供录制、归档查询、多轮回归和玩家页打包。

### 本地交付验证

先按仓库工具版本构建工作区包，并用匹配的源码认证报告组装站点。指定三个独立站点路径 `FULL`、`DEFAULT_2D`、`PLAYTEST_2D`、录制机资产编号 `AUTHOR_DEVICE` 和历史反馈片段路径 `HISTORICAL_CLIP`。每次使用新的输出子目录。每次验证都将站点身份、测试计划、退出状态和测试日志写到输出目录。

```sh
root=/tmp/godotai-store-checks
mkdir -p "$root"/{full,packed,2d,2d-playtest}
export STORE_PARITY_DEVICE_ID="$AUTHOR_DEVICE"
pnpm test:store-parity full --site "$FULL" --out "$root/full/release"
pnpm test:store-parity packed --site "$FULL" --full-results "$root/full/release" --out "$root/packed/release"
pnpm test:store-parity 2d --site "$DEFAULT_2D" --out "$root/2d/release"
pnpm test:store-parity 2d-playtest --site "$PLAYTEST_2D" --out "$root/2d-playtest/release"
for lane in full 2d-playtest
do
  site="$FULL"
  if [ "$lane" = 2d-playtest ]
  then
    site="$PLAYTEST_2D"
  fi
  pnpm test:store-parity "$lane" --site "$site" --suite physics --out "$root/$lane/physics"
  pnpm test:store-parity "$lane" --site "$site" --suite performance --out "$root/$lane/performance"
  pnpm test:store-parity "$lane" --site "$site" --suite extended --historical-archive "$HISTORICAL_CLIP" --out "$root/$lane/extended"
done
```

- `full` 用 Chromium Direct 验证 Native 和 React 的实时 Store、试玩归档、分支接管和同帧画面。
- `packed` 使用 `full` 产出的归档，在独立目录实际安装引擎、项目工具和试玩包。试玩包独立重放两份归档，提取可编辑工程并从提取的源码重新构建、运行和断言。
- `2d` 验证默认 2D release 的真实运行，检查站点未启用试玩发布 ABI 或试玩预览宿主，并打开 Pointer 模板确认录制请求被拒绝。
- `2d-playtest` 验证显式采用 `--playtest` 的 2D release，覆盖固定版本试玩、反馈、原帧复现、候选核验和跨会话回退。默认与显式启用的 2D 候选使用不同的引擎报告和站点目录。

`full` 和 `2d-playtest` 的默认验收都检查 原生控制器测试工程、React 计数和 Pointer 模板，覆盖只读浏览、接管、检查点定位默认关闭和显式开启、录制历史默认开启和显式关闭。另有三组专项可独立执行，使用相应站点和单独的结果目录。

- `--suite physics` 检查 Store Jump、移动平台、滚动容器和双刚体。无求解器补丁时检查二维关节在冻结时恢复、运动中按原输入重放。启用实验补丁后按引擎构建报告检查对应的二维求解器或 Jolt 恢复。Jolt 仅适用于 Full。模板文件存在不代表具备求解器恢复能力。
- `--suite performance` 分别在 Native 和 React 运行 1,000 次随机定位，以及 60 Hz、120 Hz 两组各 20 次连续拖动。按页面时钟测到目标帧的绘制回执，实验目标为热定位 P95 ≤50 ms、松手后 P95 ≤100 ms。每次拖动的实际事件频率须在目标的 ±10% 以内。逐次保存输入、松手和绘制时戳，任意间隔超过三个目标周期、页面退到后台或摘要与重算不符均失败。错帧、过期目标发布和浏览中新增 Worker 均须为零。结果目录保存样本、浏览器版本、帧 ID 对照结果和单独采集的截图。运行时应避免并发编译或其他浏览器负载。默认验收中的少量交互仅验证功能。

- `--suite extended` 验证播放控制、速率、续录、CLI 分支、快照、长记录、片段、坐标命中与跨版本加载。Full 必须实际区分前景、背景和空白。2D-playtest 未提供 GameProbe，单独检查合法坐标查询返回 unsupported 以及原档不变，该结果不代表支持命中。历史反馈片段须含目标帧，运行时资产与被测站点不同。可按站点选择不同的历史片段。缺少片段时前八项仍会执行，整组失败。

将两个可玩站点和对应的 `release` 结果目录原样复制到另一台设备。在该设备上使用相同源码、相同站点和真实资产编号执行播放器验证。两份 `player` 目录传回原设备后再汇总。

```sh
pnpm test:store-parity player --site "$FULL" --device "$PLAYER_DEVICE" --full-results "$root/full/release" --out "$root/full/player"
pnpm test:store-parity player --site "$PLAYTEST_2D" --device "$PLAYER_DEVICE" --full-results "$root/2d-playtest/release" --out "$root/2d-playtest/player"
pnpm test:store-parity aggregate --results "$root" --out "$root/summary"
```

汇总重读 10 组结果和两个设备交接目录，检查源码、候选、原档和派生档摘要，重算性能预算。正式验收还会重开真实归档核对项目、候选与目标帧，按安装锁文件校验包完整性。每个渲染模板的 `takeover.json` 记录在已恢复停帧上松开接管按钮至允许输入、首次按键至预览发布生效帧、生效至归档 Worker 返回写入回执的耗时。这里只测量停驻检查点接管，尚未建立跨场景性能阈值。只有明确要求拒绝的错档用例预期退出码 1 和错误码 `corrupt_asset`。资产编号由操作者提供，编号及主机名的摘要均须与录制机不同，真实设备身份仍需配合资产台账核对。不同实验求解器构建使用独立目录和报告。

在没有 GPU 的 Linux 主机上，若拖动事件频率偏低，可将 `BROWSER_EXECUTABLE` 指向执行 `exec /usr/bin/chromium --disable-gpu-compositing "$@"` 的脚本，使用另一个结果目录复测。这个对照保留 WebGL 和相同的判定门槛。请分别报告默认配置和软件合成的结果。

这些回执记录本地 Chromium 覆盖。正式浏览器和设备支持按发布目标采集证据。外部接入方使用自己的工程、宿主配置和存储，并与另一接入方交换可编辑工程，在匹配发行产物上重建并试玩。 [接入验收标准](engine-next-stage.zh-CN.md#阶段完成标准)

### 按稳定控件 ID 测试点击

`godotai-playtest test` 接受 JSON 清单或本地可信的 `.mjs` 测试模块。模块默认导出相同的清单，可用 JavaScript 组合测试。测试项可用内联 `steps`，混合受控推进步骤与点击断言。

```js
const clickPlus = { click: 'counter.plus' };
export default {
  version: 1,
  tests: [{
    name: 'increment',
    project: 'game.project.json',
    steps: [{ steps: 1 }, clickPlus],
    checks: [{ at: 'last', field: '/store/count', equals: 1 }],
  }],
};
```

游戏在 `observe()` 的 `native.uiTargets` 中发布可见控件的稳定 ID 和归一化视口坐标，例如 `{'counter.plus': {x: 0.25, y: 0.5}}`。将录制的指针事件交给 Godot GUI 分发后，在 `native.uiHit` 返回实际接收点击的控件 ID。点击默认要求命中指定 ID，可用 `expectHit` 明确期待的接收者。控件被遮挡时保留实际接收者。控件隐藏或缺失时，测试停在当前已提交帧。动作、结果与失败反馈可以通过同一帧 ID 查阅。真实 Godot 控件的接线可参考 `test:browser:playtest-ui`。

稳定 ID 点击仅用于 `test` 的内联步骤。普通 `step` 使用逻辑输入或指针坐标。归档的 `test-ui-click` 观察绑定结果帧，`beforeFrameId` 指向定位时的帧，`hitSource: "project"` 表示接收信息由项目提供。

- `position:null` 表示未找到目标，没有发送点击。此时省略 `actual`。
- 已发送时，缺少 `actual` 表示项目没有上报有效的 `native.uiHit`。`actual:null` 表示项目明确报告无接收者。字符串表示项目上报的控件 ID，可对照 `expected` 排查遮挡。
- `passed` 只表示 ID 匹配。要发现上次 ID 残留或同次点击触发两个控件，可在相应步用 `checks` 分别核对项目提供的接收次数和 `/store/count`。例如连续两次点击后检查接收次数依次为 1、2。用例结果以 `test.ok` 为准。检查失败不会补点。

### 用 2D 发布模板验收

拥有匹配的 Godot 源码与 Emscripten 后，可在本地为 `2D release` 启用独立的受控试玩步进能力。

```sh
node scripts/test/build-browser-engine.mjs --godot-source /path/to/godot \
  --build-dir /path/to/build-2d --out /path/to/2d-engine-report.json \
  --profile engine-2d-v1 --target template_release --playtest
GODOT=/path/to/godot-editor node apps/playground/scripts/build.mjs \
  --engine-report /path/to/2d-engine-report.json --out /path/to/2d-site
pnpm --filter @godot-js/playground test:browser:playtest-online \
  --site /path/to/2d-site --project-versions
```

此发布模板的试玩能力覆盖受控 60 Hz 项目在 Direct 预览中的录制、复现和候选核验。需要通用原生属性探针或停帧截图的测试使用 Full/debug Direct。实体设备和公网发布的验收单独记录。

### 存档与指针输入

在试玩契约中声明 `storage: true`，并以 `new ControlledPlaytestStore(version, initial, seed, { storage: {} })` 启用独立存档。玩法在受控步内使用 `readStorage(key)` 和 `writeStorage(key, value)`。写入随玩法步提交，传入 `undefined` 删除键。存档最多 64 个键和 8 KiB，随初始状态和每帧归档。回放、检查点恢复和分叉都使用各自运行内的快照。CLI 录制可用 `--storage SAVE.json` 载入准备好的存档。

宿主也可通过构造参数 `storageBinding` 提供独享的 KV 视图。`snapshot()` 提供当前运行的初始值，`replace(next, expected)` 以预期快照为条件同步替换。替换失败应保留原值并抛错，Store 不会发布这一笔玩法提交。归档恢复对绑定执行绝对替换，试玩、回放和候选运行分别提供自己的绑定。 `seed-storage` 不会重新执行构造器。依赖归档值的派生状态应在注入后计算，或从恢复后的状态重建。

同时开启契约与 Store 构造参数的 `scopedStorage: true` 后，初始值按 `{scope: {key: value}}` 提供。玩法通过 `store.storageScope('player')` 读键、列键、设置、删除和清空域，通过 `store.clearAllStorage()` 清空所有域，也可在受控帧内用 `store.replaceAllStorage(snapshot)` 替换完整存档。已有的 `readStorage` 和 `writeStorage` 使用 `default` 域。分域存档合计最多 64 个键和 8 KiB。

脚本中的 `storage` 数组按顺序执行 `set`、`delete`、`clear`、`clear-all` 或 `replace-all`。替换操作的 `value` 是完整的分域快照。宿主调用 `write_playtest_storage({archiveId, runId, captureId, changes})` 可在录制中单独提交 KV 变化。运行中的物理步先结算，存档写入从下一独立输入帧提交。该帧保持当前模拟时间，排队中的按键和指针留给玩法帧。回执返回已落盘的帧坐标和录制暂停状态。回放和分叉会从各自归档边界重建存档。工作台的 `read_playtest_storage({archiveId, runId, scope, key})` 可读取录制中最新的已提交存档或核验停帧的存档。归档可以通过 `godotai-playtest frame storage run.godotrecord --step 1 --scope player --key slot` 查询。省略键会返回域内所有键，读取键时用 `found` 区分缺少的键和存入的 `null`。

独立玩家页在同一个站点用 IndexedDB 为每个固定构建保留一份本地存档。普通试玩会读取最近成功保存的快照。关闭录制时仍会读取进度，本次试玩不会自动存档。独立启动包始终使用包内的初始 KV。

开启录制后，玩家页在每批帧提交后异步保存最新的待存快照。本机存档不阻塞录制回执。其他页面已更新进度或本机写入失败时，玩家页会提示并停止本次试玩的自动存档，仍可继续录制和导出反馈。作者重放反馈时使用归档内的初始值。

在契约中声明 `pointers: true` 后，共享 Driver 忽略 Godot 模拟生成的重复事件，将鼠标与触摸事件映射为 `playtest.pointer({ device, id, phase, x, y })`。坐标按场景视口归一化，`phase` 可选 `down`、`move`、`up` 和 `cancel`。玩法通过 `store.pointerEvents()` 按顺序消费该步事件。脚本的 `steps` 支持同样的 `pointers` 数组。归档记录按住的指针身份与位置，默认接管时先取消旧输入。Playground 的「指针与存档模板」可以从拖拽中途分叉，检验两条路线分别保存的进度。

### 独立输入帧

在契约中声明 `inputFrames: true`。归档的 `step` 是帧序号，`simulationStep` 是已执行的 60 Hz 物理步数，`inputTimeMs` 是单调不回退的输入时间。`kind: 'input-only'` 可以更新按键、指针、分域 KV 和 Store，物理步与玩法计时器保持原位置。项目可在 `applyInput(simulationStep, input, held, inputTimeMs)` 中处理这一帧。物理帧沿用 `advance`，在第 5 个参数收到本帧输入时间。旧契约继续使用逐物理步录制。

CLI 输入脚本可以混用独立输入帧和正常物理帧。手动推进时，省略 `inputTimeMs` 会沿用当前输入时间。新录制的初始输入时间为 0，显式提供的时间必须单调不回退。只提供输入时间也可以提交一帧，供项目处理持续按下等依赖输入时钟的行为。

```json
{
  "steps": [
    {"steps": 1, "inputOnly": true, "inputTimeMs": 20, "input": [{"action": "increment", "pressed": true}],
     "storage": [{"op": "set", "scope": "player", "key": "slot", "value": 1}]},
    {"steps": 1, "inputTimeMs": 40, "input": [{"action": "increment", "pressed": false}]}
  ]
}
```

实时录制先通过 `pause_playtest_capture` 停在已提交帧，再用 `capture_playtest_input_frame({archiveId, runId, captureId, input, pointers, storage, inputTimeMs})` 追加独立输入帧。回执包含已持久化的帧序号。重放使用归档里的输入时间，滚动保留窗口按物理步计算。

### 毫秒步进

项目通过 `inputFrames: true` 与 `variableDelta: true` 启用毫秒步进，并在接线时提供 `setPhysicsTimeScale: scale => { Engine.time_scale = scale; }`。项目的原生结算钩子须把 `Engine.time_scale` 传给 `postStep()`，用于确认该步的实际步长。每次显式步进接受大于 0 且不超过 1000 的 `deltaMs`，单位为毫秒。常规帧默认使用 60 Hz 的步长，独立输入帧的 `deltaMs` 为 0。

```sh
godotai-playtest step run.godotrecord --ms 12.5 --repeat 2 --dry-run
```

脚本也可在各项 `steps` 指定不同的 `deltaMs`。归档保存每帧的步长与累计模拟时间 `simulationTimeMs`。回放将同一时间增量交给 Godot 求解器，按累计模拟时间播放、裁剪和恢复 Store 历史。按步调度的玩法计时器仍以物理步计数。

### CLI 首次输入前建档与观察

```sh
godotai-playtest create "$FULL/playtest/counter-template.json" --site "$FULL" --out start.godotrecord
godotai-playtest frame query start.godotrecord --step 0 --field /count
godotai-playtest frame screenshot start.godotrecord --step 0 --out start.png
godotai-playtest frame hit start.godotrecord --step 0 --point 0.02,0.02
printf '%s\n' '{"steps":[{"steps":1,"input":[{"action":"increment","pressed":true},{"action":"increment","pressed":false}]}]}' > first.json
godotai-playtest step start.godotrecord --expect-head 0 --input first.json
godotai-playtest frame query start.godotrecord --step 1 --field /count
godotai-playtest frame query start.godotrecord --step 0 --field /count
```

`FULL` 指向匹配的 Full/debug Worker Direct 站点。此例中三次查询依次返回 0、1、0。`create PROJECT --site DIR --out NEW.godotrecord` 用 Web 构建保存源码、运行资产和受控初态，目录项目可指定 `--entry src/start.ts`，声明存档能力的项目可用 `--storage SAVE.json` 注入初始 KV。已有文件不会被覆盖。`record` 仍需输入脚本。建档不试录，后续写入如遇状态变化仍会拒绝。

截图、命中省略位置时使用所选分支的末帧。可按创建回执中的 `frameId` 回查初态，已有归档也支持。片段范围外和滚动归档已裁掉的初态不可查，保留的重演前缀和缓存不会扩大可见范围。命名 Web 计划中的 `hit`、`hit-render` 也可指定 `at: {step: 0}`。请检查每项结果和 `failures`。

未缓存的第 0 步截图和命中要求项目声明 `checkpointVersion: 1` 并提供有效的 `restore` 呈现器。CLI 核对受控基线后等待只读绘制，不推进模拟或写入归档。截图和命中各自运行，联合查询在同一运行读取命中、场景及所选实时字段。无呈现器的 Jump 模板仍可查询初态 Store。缺少探针、呈现失败、坐标换算后越界或超时都会明确报错。可用 `--timeout MS` 限制观察时间。Native 无头录制、续录、核验和命中均按项目设置初始化窗口尺寸，优先使用有效的窗口宽高覆盖值。Native 截图需要图形显示。

### CLI 帧截图

```sh
godotai-playtest frame screenshot run.godotrecord --step 42 --out frame.png --cache evidence.godotrecord
godotai-playtest frame screenshot evidence.godotrecord --step 42 --offline --out frame-offline.png
```

CLI 核验到指定帧后捕获 PNG。可用 `--frame-id` 代替步号，也可加 `--godot /path/to/godot-js` 让原生 GodotJS 生成截图。通过 `--cache` 保存的归档副本包含与该构建和帧绑定的截图，之后在 Node 中可用 `--offline` 校验并导出 PNG。缓存区分原生与 Web 画面，原生截图还绑定可执行文件的 SHA-256。缺少该帧缓存时，离线命令返回错误。

### CLI 历史帧命中查询

```sh
godotai-playtest frame hit run.godotrecord --frame-id "$frame_id" --point 0.35,0.62
godotai-playtest frame hit run.godotrecord --step 42 --point 0.35,0.62 --godot /path/to/godot-js
```

`--point` 是相对于根视口左上角的归一化坐标，两轴范围为 `[0,1)`。省略帧坐标时查询所选分支的末帧，也可用 `--dry-run` 查旁档。命令启动独立运行，先呈现初态或核验到指定录制帧，再用 Godot 的 GUI 命中规则查询根视口中的 `Control`。回执给出实际视口坐标和尺寸、命中的节点路径和类型，空白处返回 `target: null`。查询阶段不会额外发送按键、点击或悬停，归档保持原样。

浏览器使用归档中支持命中查询的 Full/debug Direct 运行时，已有 Web 归档继续使用录制时的运行时。也可用匹配的新版原生 GodotJS 执行核验和查询。坐标以执行本次核验的视口为准，原生无头和浏览器的视口尺寸可能不同。该命令目前覆盖根视口 GUI，物理碰撞体、子视口内部和嵌入窗口使用各自的坐标与输入规则。

### 从按住的输入继续脚本

在 `step` 或 `branch` 使用 `--input-handoff script`，让手动 `steps` 脚本继承非零停帧上的动作、指针和输入时间。Web 和原生执行器都支持。以下示例假设第 5 帧已经按住触摸指针 7，`release.json` 只包含抬起。

```json
{"steps":[{"steps":1,"inputOnly":true,"pointers":[{"device":"touch","id":7,"phase":"up","x":0.5,"y":0.25}]}]}
```

```sh
godotai-playtest step run.godotrecord --from 5 --input release.json --input-handoff script --dry-run
godotai-playtest branch run.godotrecord --step 5 --input release.json --input-handoff script --out child.godotrecord
```

动作按顺序去掉重复边沿。已按下的指针可以继续移动、抬起或取消。v2 手动脚本中，触摸 ID 可使用任意 JavaScript 安全整数，包括负数。按设备和 ID 区分，最多同时按住 8 个指针。同一触点重按更新按下位置，不补发抬起或取消。未知指针的移动、抬起或取消会拒绝整批输入。鼠标只接受 ID 0，鼠标和 v1 触摸重按前仍需先释放。物理输入继续使用设备槽位。

独立输入帧要求 `inputFrames: true`。交付按键或触点时还需要 `applyInput`，包括默认接管自动松开的按键、取消的触点和排队中的实体输入。缺少该回调时先用普通物理步交付这些事件。试跑写入临时副本，原档保持不变。省略 `--from` 和 `--frame-id` 时使用所选分支的末帧。若末帧是第 0 步，脚本续按会在创建临时副本前被拒绝。开局录制和键盘动作脚本不能使用这个选项。省略时仍执行默认交接。

### 原生 CLI 录制、续录与恢复

```sh
godotai-playtest record project.json --site release --input steps.json --out run.godotrecord --godot /path/to/godot-js
godotai-playtest verify run.godotrecord --godot /path/to/godot-js --restore-from 3
godotai-playtest step run.godotrecord --godot /path/to/godot-js --ms 7.25 --repeat 2 --dry-run
godotai-playtest frame screenshot run.godotrecord --godot /path/to/godot-js --step 4 --out native-frame.png
```

`--godot` 使用 PCK 对应版本、含 GodotJS 原生生命周期接口的本机可执行文件。Godot 4.8 的 `4.8.stable` 对应 PCK 版本 `4.8.0`，非零补丁号必须一致。自编译用于本地测试的 Native 模板时需设置 `disable_path_overrides=no`，允许测试器通过 `--main-pack` 和 `--script` 加载指定项目与驱动。原生录制和续录使用受控 `steps` 脚本，也可用 `branch --godot` 从历史位置录制分支。执行器直接挂载原始 PCK，使用原生物理结算和同一套 Store 核验协议。Web 发行目录提供编译与归档资产，执行这些命令无需启动浏览器。运行的可执行文件及其 SHA-256 写入核验回执。

新建录制和续录的 `until` 用尽步数仍未命中时，都会保存已确认结算的连续帧，输出 `state-condition-not-met` 回执并以非零状态退出。

原生 `record` 因单帧超限中断时，若驱动确认了连续写入的有效帧，CLI 会保存这段前缀，以非零状态退出并报告 `frame-capacity`。例如第 2 步超限时，重开可读第 1 步，`committedThrough` 为 1，`firstMissing` 为 2。续写和建支遇到同样的中断时，原档保持不变。

项目支持检查点接管时，续录优先从分叉帧或归档头恢复。只有在确认检查点尚未安装且存在可用前缀时，执行器才会从更早的起点重演。已经出现的差异、超时或结果未确认都将终止此次续写。使用 `--replay-prefix` 可显式选择核验完整输入前缀。

原生核验会逐帧比较 Store、输入、KV、断言和原生观测。依赖特定物理求解器、导入资源或 Web API 的归档，需要具备对应能力的原生构建。不同平台求解产生的浮点差异也会报告为偏离，可用归档携带的 Web 运行时继续精确核验 Web 录制。原生截图使用图形构建和系统显示驱动，Linux 可使用虚拟 X11 显示。保存的像素来自原生视口。

在独立实验源码与构建目录中，可用 `node scripts/test/prepare-native-engine.mjs --godot-source /path/to/godot --playtest` 启用 GodotPhysics2D 与 Jolt 检查点接口，然后用 SCons 构建。项目需要启用所需物理模块并在主线程运行物理求解。

仅在独立实验构建中，可用 `--playtest-web-math` 准备与 Emscripten 4.0.11 旋转算法匹配的单精度原生 GodotJS，再把可执行文件传给 `verify --godot`。SCons 使用 `precision=single fast_unsafe=no`，编译器关闭浮点融合。普通核验使用归档匹配的运行时。

### 实验性活动物理状态恢复

在独立 Web 构建目录运行 `build-browser-engine.mjs --experimental-playtest-physics` 可启用实验性求解器快照。Full/debug 构建启用 GodotPhysics2D 和 Jolt。受控 2D release 构建同时传 `--playtest` 时只启用 GodotPhysics2D。普通构建沿用项目检查点和输入重放。关节模板会在支持的构建上采集精确变换、速度、休眠进度、暖启动冲量和接触流形。

在支持该钩子的无物理线程 Web 构建中，活动关节和刚体接触可以从独立片段恢复。片段验收从同时存在关节冲量和接触冲量的帧开始，并核验剩余输入。

Full Web 实验构建的「3D Jolt 检查点模板」以物理空间为单位保存 Jolt 的刚体状态、接触流形及约束积累量。项目用同一顺序和配置重建刚体及关节后，可通过 `PhysicsServer3D.playtest_restore_jolt` 安装从 `playtest_capture_jolt` 得到的快照。原生桥在恢复前比对刚体和关节拓扑，并校验对象索引、接触流形、有限数值和数据长度。验收入口为 `test:browser:playtest-jolt`。软体、额外区域传感器和无法验证子形状身份的接触沿用项目重建或输入重放。

原生项目可从完整归档中验证检查点是否能恢复实际求解后的状态。

```sh
godotai-playtest verify run.godotrecord --step 40 --restore-from 12
```

命令先核验完整前缀，再从第 12 步在独立运行中恢复并核验后缀，报告末帧是否一致。浏览器和原生 CLI 都在 `checkpoint.recoveryEvidence` 返回这次检查点核验的证据。游戏拒绝恢复时，目标读回和输入核验区间为空，命令以状态码 1 退出。使用普通构建的活动物理帧仍可从归档可用起点重放输入。

### 旧归档的版本化预览

在编辑器部署的 `preview-config.json` 增加 `playtestArchivePreviewBase`，指向受信任的独立 HTTPS 预览源。将每个历史预览发行版放到 `<descriptorHash>/<candidateId>/` 下，提供该版本的 `preview.html`、发行描述、站点清单和运行资源。可将 `bundle-player --include-runtime` 生成的 `preview/` 发布到该目录。候选验证会通过该发行版重放旧归档，再单独运行候选。验证预览沿用部署页面的内容安全策略（CSP），由预览源设置允许的网络来源。

当前运行资产与归档不匹配时，工作台用归档哈希定位历史发行版，逐字节核对描述和清单后再启动。找不到或校验失败时，状态和反馈仍然可读，执行回执会给出原因。

### 录像版本、时间线与恢复条件

玩法契约 v1 默认采用 v7 归档，详细提交历史默认采用 v8。声明 `archiveProtocol: 9` 后，v1 可以使用普通、详细及高密度历史。玩法契约 v2 只支持 v9 高密度历史。v9 单帧编码上限为 1 MiB。采集、回放命令和归档传输分块核验，最终按帧提交。在默认 Web 预算下，v2 分片按原文本的 UTF-8 字节数计量，最多允许 1 MiB 数据待接收确认。消息头和回执仍计入宿主事件预算。此前帧尚未收到回执或自定义预算更小时，采集可能提前中断。不要修改旧档的版本号。

`dense` 模式下，契约 v1 每帧最多 256 笔，v2 最多 8,192 笔。含完整中间状态的明细展开后最多 8 MiB。录制和分支首写必须保留明细，零笔写入空数组。缺失或超限会中断采集，失败帧不入档。旧端打开不支持的契约会报错。批量读取的历史明细共享 8 MiB 预算，超额任务返回 `read_failed`，其他任务仍可返回结果。可改用 `frame history-page` 或 `storeCommitPage` 分页。检查点历史另有 8 MiB 上限。

```ts
// 契约 v2 采用高密度录制，historyRequirement 决定严格接管所需的历史。
const history = {
  version: 2,
  archiveProtocol: 9,
  storeHistoryMode: 'dense',
  historyRequirement: { commits: 3 },
} as const;
```

```sh
node scripts/playtest-archive.mjs migrate old.godotrecord --out converted.godotrecord
node scripts/playtest-archive.mjs frame history-page converted.godotrecord --timeline original --direction backward --limit 64
```

浏览器端使用 `BrowserPlaytestStore.migrateSnapshot(archiveId)`。两端在隔离副本上解码、校验、转换并重开。已有帧 ID 原样保留。旧帧无 ID 时，新 ID 属于该副本，`legacySource` 给出来源摘要、路径和绝对步。原有 `timelineDigest` 继续验证旧证据。需要跨编码核对时使用 `logicalTimelineDigest`，其中 `content` 只比较逻辑帧内容，`identities` 比较帧身份，`proof` 绑定来源和实际范围。

浏览时间线兼容 0 倍保持和 5 倍播放，变速以已绘制帧的模拟时间为起点。重复单步保留同一时刻各帧。精确链接过期时报告错误。用 `rebasePlaytestPosition` 对比两份完整可见路径时，默认固定修订，显式传入 `exact` 允许前缀裁剪和尾部追加，只有 `slider` 允许落到新起点。输入核验仍按顺序执行每一步。

玩法契约的 `historyRequirement` 可取下列值。

| 配置 | 从检查点继续的条件 |
| --- | --- |
| `'diagnostic'` | 历史只用于排查，允许只有最终快照 |
| `{ commits: 3 }` | 检查是否有三次可撤销提交及之前的基线，或从初始化完整覆盖。沿用原时间窗口 |
| `{ commits: 3, retain: true }` | 完整档的 v2 dense 项目同时保留时间窗口和最近三笔及其基线。接管仍需证明历史连续 |
| `{ durationMs: 5000 }` | 连续历史覆盖最近五秒模拟时间，包含窗口基线，或从初始化完整覆盖 |
| `'full'` | 自初始化起没有缺口 |

**按笔保留。** `retain: true` 只与 `commits` 一起使用，笔数为 1 至 8,191。假设开局写入 1、2、3、4，随后空闲到原时间窗口结束。保留三笔时仍可用 `history.getFrameInfoAt(history.getCurrentFrameIndex() - 3)` 读到 1。真实开局只有两笔时允许继续，回退三笔返回 `undefined`。这一选项不支持滚动录制，旧端无法打开采用它的归档。新录制的 `storeHistoryDurationMs` 必须为有限非负数，允许 0。

驱动在修改 Store 和 KV 前，按运行时保留窗口计算加载后仍可用的历史。时间窗口以截止时刻及之前最后一次提交为基线。启用按笔保留后再取两者中较早的起点，仍受 8,192 条限制。基线本身不计入可撤销次数。只有初始化记录仍在且中间没有缺口，才算从初始化完整覆盖。导出独立片段时仍按项目最低要求检查首帧。能回看的片段在派生后仍需独立核验接管条件。历史不足时驱动返回 `checkpoint-history-insufficient`。有完整输入的工作台路径可重建后重放，缺失可执行前缀时仍可查阅帧。玩法必须长期保存的撤销栈应进入受控 Store。旧项目可沿用原有声明。初次恢复提交后取消、绘制失败或回执不匹配时，SDK 会关闭候选会话，宿主负责销毁对应实例。

默认和 `diagnostic` 模式沿用帧末核验。声明 `commits`、`durationMs` 或 `full` 时，新录制及后续写入要求驱动支持逐笔核验，且归档已声明的保留时长必须匹配。严格重演会比较每笔的顺序、原因、模拟时间及状态，遇到差异会报告步号及从 0 开始的笔序。即使帧末值相同也会停止。v1 缺明细时仍核对帧末，缺口或合成基线尚在当前窗口内时禁止严格接管。v2 同构建严格重演一旦缺笔就在该步停止，缺口过期也不会恢复该次重演的接管资格。字节上限截短的历史不能代替自然裁剪。

默认和 `diagnostic` 模式下，归档有帧 ID 时，读取的历史会携带 `coverage.toFrameId`。建议同时传入独立获取的恢复点 `expectedFrameId`。两者冲突时，新 SDK 在发送前拒绝，新驱动也会在安装前拒绝，均报 `invalid-checkpoint-history`。旧载荷缺少 ID 时仍可恢复，但无法据此判断历史是否来自其他分支。ID 相同也不能代替逐笔核验。

**严格历史的恢复身份。** 声明 `commits`（含 `retain`）、`durationMs` 或 `full` 时，SDK 调用方须从同一归档快照读取恢复点的帧和历史。调用 `restore`、`restoreState` 或 `restoreInPlace` 时，将 `frameTarget` 返回的恢复点 ID 传给 `expectedFrameId`。如果从较早的检查点重演到选中帧，使用 `recoveryFor` 返回的恢复点 ID、帧和历史。不要从待安装的历史反推这个 ID。

v2 严格历史要求 `expectedFrameId` 和历史中的 `coverage.toFrameId` 同时存在且一致。v1 严格历史仅在旧档两侧均无 ID 时允许按步号恢复。已有 SDK 调用若只传了带 ID 的历史，需要补传 `expectedFrameId`。即使 v1 调用省略或关闭 `compareCommits`，SDK 也会在发送历史前检查身份。身份不符会报 `invalid-checkpoint-history`，应停止并重新核对目标。仅在明确未安装且历史不足时，才可利用可信输入前缀重演。

```ts
const target = archive.frameTarget(timeline, step);
const history = archive.checkpointStoreHistory(timeline, step, target.frameId);
if ('clock' in target.frame) {
  await session.restore(target.frame, through, async (first, last) =>
    archive.checkedReplayFrames(timeline, first, last, target),
    { history, expectedFrameId: target.frameId, compareCommits: true });
}
```

SDK 调用方在注入初始 KV 前用 `checkPlaytestWrite` 核对 `describe` 回执。返回 `true` 时，`record`、`prepare`、`restore`、`restoreState`、`restoreInPlace` 和接管请求均带 `compareCommits: true`，逐页使用 `checkedReplayFrames`。保留默认帧末核验时无须传入。`storeVerification.scope` 的 `frame-end` 只描述已重演的帧末范围，检查点安装跳过的输入不计入其中。

需要嵌套提交时，在可写步骤内调用 `store.commitChangeCompat('outer', recipe)`。嵌套编辑进入下一轮，含外层最多 1,024 次调用，全部须同步返回。v2 的根、作用域和路径编辑在同一轮共享草稿。`store.read()` 和 `getCurrentStateDetail()` 读取上一轮完成值，历史游标在外层成功后才移动。只要任一轮有有效编辑，整队成功就用外层原因记一笔。原生写回不入队，普通 `commitChange` 单独调用禁止重入。

例如，v2 同轮把标量从 0 改为 1 再改回 0，或换回原对象引用，均记零笔。把改回操作延至下一轮记一笔。分为两次独立提交记两笔。赋予等值新对象、新数组或交换两个等值对象也算有效编辑。全量 `commit` 沿用原有按值合并的规则。

兼容队列抛错会撤销当前轮。捕获异常后，若此前各轮都没有有效编辑，可继续该步。若已留下编辑，即便跨轮改回原值，v2 录制也会报 `store-history-gap`，保留上次确认的前缀。普通编辑或写回暂存抛错会中止整步。结算时的写回核对抛错只使对应回执为 `failed`。受控 KV 和录制发布回调按持久化确认推进，项目自行发出的网络请求、支付及原生效果需在项目侧隔离。

输入映射在 `inputMap.keys` 指定 `KeyboardEvent.code` 或 `Gamepad0.Button0` 到动作的对应关系。只有指针坐标覆盖整个画布时才用 `canvasPointers: true`。录制帧的 `inputEvidence.version` 为 1，按来源、采样序号和按压 ID 核对输入。宿主时钟映射的 `offsetMs` 可为负值，映射后的时间非负。物理接管时释放来自其他宿主的旧按压。
