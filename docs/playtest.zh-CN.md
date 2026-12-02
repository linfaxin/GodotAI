# 试玩归档

试玩归档入口位于 Playground 预览状态栏。新录制和接管分支支持在 Chromium Full/debug Direct 中运行的受控 React 项目。已有归档可以读取，并用匹配的历史运行时核验。普通 Native 项目可直接预览。

1. 打开「试玩归档 → 打开试玩模板」，开始录制。模板使用 React 呈现 Store 数据，场景和物理由 Godot 运行。准备期间关闭面板会取消这次录制。录制就绪后，预览停在初始状态，按下首个试玩键才开始推进。使用方向键移动，空格键跳跃。
2. 离开预览并结束录制。按物理步查看输入、Store、原生观测、玩法断言和已保存的反馈。可对该步添加反馈并导出 `.godotrecord`。
3. 在运行资产匹配的站点打开文件，选择时间线和目标步。由「打开 Store 试玩模板」创建的归档可直接「浏览原画面」，在同一预览中拖动进度或切换时间线。第 0 步显示起始场景。从第 1 步起，可以点「恢复到该步」，随后「继续原输入」或按新键「接管分支」。缺少有效检查点时，恢复会沿原输入从起点核验。连续物理试玩模板可直接使用「快进到该步」。
4. 候选验证要求先用「快进到该步」从起点核验原路径至末尾。检查点续跑的结果记录实际核验的后缀。保留原归档，打开其中的项目副本并修改代码，再选「验证当前候选」。连续物理模板可开启 `allowDoubleJump`，要求 `reachedTarget` 通过，并填写第二次跳跃前应保持一致的步数。
5. 浏览器中断后可从「列出本地录制」恢复。显示的末尾步取自 SQLite 已提交的数据。未正常结束的档仍可查询或重跑到最后确认步。可以删除列表中所选的浏览器本地副本。

## 导出独立回放页面

结束录制或打开已提交的归档后，选择时间线和物理步，点击保存反馈旁的「导出这条反馈」。页面会准备最新可见反馈的回放，默认取前 3 秒、后 2 秒。可以预览或直接下载，同一步有多条反馈时可改选。更改反馈或时间范围后点击「更新选段」。每次可导出至多 600 个位置和 8 MiB 的成品。超限时可缩短选段。

在支持打开本地 HTML 文件的浏览器中，双击下载文件即可断网查看。页面打开时定位到反馈，可以单步、拖动或播放时间线，查看输入、状态、断言和构建信息。同一个 HTML 可放在静态站点上，通过 `#step=数字` 定位绝对步号。静态站点应把文件作为 `text/html` 提供，并设置 `X-Content-Type-Options: nosniff`。需要重新执行或接管时，在 Playground 打开完整 `.godotrecord`，选择页上显示的构建对应的时间线和步。

需要附图时，先在工作台恢复或快进到反馈步，再点击「附上当前预览截图」。取图复用当前预览，采集同次绘制的原生属性和 PNG。截图出现在对应的反馈步，取图失败或取消时仍可下载已准备的回放。

需要在独立页面逐步重绘原画面时，用 Node.js 24 和已构建的 SDK 打包声明检查点版本 1 的 Store 归档。命令在所选时间线的反馈步取最新可见反馈，前后范围按物理步设置。原生归档的反馈和状态可通过 Playground 下载单文件回放 HTML。

```sh
node scripts/playtest-archive.mjs bundle-replay sample.godotrecord \
  --out replay-bundle --step 560 --timeline original --before 180 --after 120 \
  --preview-base http://127.0.0.1:4174/ --include-runtime

PLAYGROUND_DIRECTORY="$PWD/replay-bundle/player" PORT=4173 node apps/playground/scripts/serve.mjs
PLAYGROUND_DIRECTORY="$PWD/replay-bundle/preview" PORT=4174 node apps/playground/scripts/serve.mjs
```

在两个终端启动静态服务后，打开 `http://127.0.0.1:4173/#step=560`。部署时使用两个不同的 HTTPS 源，预览源需允许跨源读取发行描述和清单。可以省略 `--include-runtime` 并把 `--preview-base` 指向提供同一份发行描述和站点清单的预览源。运行时缺失或身份校验失败时，页面仍可查看反馈和选段状态。独立页面是只读的，继续原输入和接管使用完整的 `.godotrecord`。Full/debug 游戏包可能包含源码与 sourcemap，发布前须确认这些内容可分享。

## 项目接入

Playground 的「新建 React 项目」从受控 Store 计数示例起步。预览中按空格增加计数。修改 `src/Counter.ts` 可改变状态、输入和断言。React 订阅 Store 的场景投影，支持录制的发行构建可浏览和恢复计数检查点。

外部 React 项目可从模板的 `src/Playtest.ts` 与 `src/store.ts` 起步。用 `root.bindPlaytest(store.reader, handler)` 绑定实际运行的 React root，在可见场景内调用 `usePlaytestPresentation(binding)`，并以 `useGameStore(store.reader, selector)` 订阅玩法状态。启动入口等待 `binding.ready` 后即可声明第 0 步。启动期间先让 React 完成首次提交，再通过试玩控制器管理玩法推进。

项目声明状态版本、动作和断言目录。每个固定 60 Hz 逻辑步内，`store.update(draft => …)` 可以执行多次，同一步的作用域写入归入同一个事务。采用 `staged` 驱动时，原生求解前可投影暂存状态，求解后校验观测再发布一次。等值提交保留原快照引用，逻辑步照常产生。计时使用 `schedule`，同步信号与外部结果使用 `enqueue`。延迟回调在排队前捕获 `store.bindEffect('native')`（外部结果用 `'external'`），使回调保留来源阶段。恢复和只读浏览重建场景时产生的信号不进入玩法。重跑重新观测真实原生信号，外部结果使用原归档值。

历史浏览直接投影已提交的 Store，接管后的新结果随分支记录。需要精确重跑随机玩法时，在录制前向 Store 传入 seed，在协议中成对声明 `seed` 和 `randomAlgorithm: 'xorshift32-v1'`，在固定步内调用 `store.random(name)`。确定性玩法可省略这组字段，并照常核验原输入。

新录制要求有效 React 绑定、单一驱动节点、60 Hz 物理时钟和原速时间。声明 `checkpointVersion: 1` 的项目提供 `restore.validate(store)` 和 `restore.present(store)`。实时步、只读浏览与检查点恢复共用同一个场景投影。恢复时先投影原生节点及属性，再从 `present` 返回 `binding.present()`，等对应的 React 提交完成。若无法区分重建产生的信号与真实玩法信号，请用匹配构建从起点重跑。Store 试玩模板把位置、速度、接触、区域进入和奖励状态写入 Store，对静态碰撞体执行 Godot 形状查询。

提交步的检查点随 Store 帧一起保存计时器顺序、下步待消费事件和按键顺序。启用了确定性随机的项目还保存生成器的当前状态。恢复在新运行中加载检查点，回读 Store、原生属性与断言，收到 Worker 的新绘制回执后可接管。项目接入验收用同一输入分别单步和批量重跑，单步对照最多取前 60 步。候选可升级状态版本，同时声明兼容的动作和断言目录。指定目标断言必须在末帧通过，其余断言逐步与原路线比较。

精确重跑按需读取最多 32 步的窗口，到达目标就停。续跑按原节拍读取余下窗口。同一构建出现首处差异时记录已核验前缀和差异字段。解释画面时可用同帧 Probe，默认保存暂停后节点观测及其迭代身份。归档记录项目自报字段、Worker 时钟、原生 Probe 和人工反馈的来源。每次核验结果留在归档里，含运行身份、源区间摘要及验证、差异或证据不足的终态。候选全程逐步核对，归档仅保存首处差异、首处断言失败的值及最终结果。证据写入失败时，工作台仍按实际结果停驻或停止，并显示保存提示。

归档上传后先核对 SQLite 结构、记录归属和完整的构建资产，再公布为已打开。跨站点或跨编辑器更新重跑时，使用归档的原始发行描述和 PCK，复用站点上摘要相同的引擎和预览资产。预览资产升级后，重跑旧档需要打开与其匹配的版本。运行配置摘要随记录留存，用于诊断。执行匹配依据发行资产、构建和受控 Store 试玩契约。

## 独立读取与运行

需要 Node.js 24 和已经构建的引擎 SDK。

```sh
node scripts/playtest-archive.mjs inspect sample.godotrecord
node scripts/playtest-archive.mjs frames sample.godotrecord original 1 10
node scripts/playtest-archive.mjs frame query sample.godotrecord --step 1 --field /count
node scripts/playtest-archive.mjs frame diff sample.godotrecord --from 1 --to 2 --field /count
node scripts/playtest-archive.mjs observations sample.godotrecord original
node scripts/playtest-archive.mjs materialize sample.godotrecord ./new-preview-directory
```

`frame query` 和 `frame diff` 从 SQLite 读取已提交的 Store，运行资产缺失时也可以查询。可用 `--step 0` 或 `--from 0` 引用初始状态。省略 `--field` 时读取整个 Store，指定字段时使用 JSON Pointer，例如 `/players/0/score`。`query` 的 `found` 区分缺失字段和显式的 `null`。`diff` 返回新增、删除和变更的路径，默认比较同一条时间线，跨分支比较时用 `--from-timeline` 指定起点的时间线，用 `--timeline` 指定终点的时间线。

`materialize` 在新目录恢复归档中按摘要校验的预览资源、PCK 和项目快照。独立消费者在受信的匹配预览地址使用 `prepareWorkerRelease`，再用 `@godot-js/project-tools/browser` 的 `prepareArchivedPlaytest` 核验并装载归档 PCK。已启动的运行可以用 `@godot-js/engine/playtest/session` 按帧窗口投递归档数据。

### 从命令行录制和验证

需要已构建的 SDK、Chromium 和一个本地 Full/debug Direct 站点。项目输入可以是 schema 4 JSON 或 Godot 工程目录。录制目录项目时，用 `--entry` 指定绑定 React 试玩协议的 `start` 脚本。

```json
{"actions":[{"key":"Space","holdSteps":3,"waitSteps":8}]}
```

把输入脚本存为 `input.json`。脚本通过 Chromium 发出真实按键，`holdSteps` 和 `waitSteps` 分别规定派发按下和释放后等待的最少结算步数。归档保存引擎实际消费的步号，后续验证按该归档重放。

```sh
node scripts/playtest-archive.mjs record /path/to/project --entry src/start.ts \
  --site /path/to/full-debug-site --input input.json --out run.godotrecord --feedback "检查末尾状态"
node scripts/playtest-archive.mjs frames run.godotrecord original 1 3
node scripts/playtest-archive.mjs verify run.godotrecord
node scripts/playtest-archive.mjs verify run.godotrecord \
  --candidate /path/to/candidate --entry src/start.ts --site /path/to/full-debug-site \
  --assertion counted --preserve-through 0
```

验证原记录只需完整归档，命令会在独立 Chromium 中运行匹配构建。传入 `--candidate` 时，先核验完整原路径，再对候选执行相同输入。结果包含源时间线摘要、两次运行和构建身份、首处差异及断言结果。断言失败或证据不足时命令以非零状态退出。`--feedback` 把反馈绑定到录制的末步，可用 `bundle-replay` 导出。录制输出需要使用新文件名。

## 增量归档与回退

读端支持 v1 和 v2。v2 以有界的全量锚点加路径变化存储 Store，查询、回放和核验仍使用完整帧。接管的首帧与新分支在同一事务落盘。没有收到新输入时结束接管，不会创建分支。失去写入回执时，先读取匹配的归档确认结果，再决定是否重投相同数据。

Playground 构建时可设 `GODOTAI_PLAYTEST_ARCHIVE_VERSION=2` 试用 v2 写入。CLI 录制可传 `--archive-version 2`。回退新录制到 v1 使用 `GODOTAI_PLAYTEST_ARCHIVE_VERSION=1` 或 `--archive-version 1`。若需暂停 v2 帧写入与接管，Playground 另设 `GODOTAI_PLAYTEST_V2_WRITES=0`，CLI 录制使用 `--disable-v2-writes`。已有 v2 仍可读取与核验。

## 验收

```sh
pnpm --filter @godot-js/engine test
node apps/playground/scripts/browser-playtest-test.mjs --site /path/to/full-debug-site --out /path/to/evidence
node apps/playground/scripts/browser-playtest-store-test.mjs --site /path/to/full-debug-site --out /path/to/store-evidence
node apps/playground/scripts/browser-playtest-react-test.mjs --site /path/to/full-debug-site --out /path/to/react-evidence
node apps/playground/scripts/browser-playtest-react-test.mjs --site /path/to/full-debug-site --out /path/to/receipt-evidence --drop-branch-receipt
node apps/playground/scripts/browser-playtest-replay-test.mjs
node apps/playground/scripts/browser-playtest-replay-test.mjs --file /path/to/evidence/standalone-replay.html
```

浏览器验收覆盖真实按键、跨站点打开、核验续跑、分支接管和离线独立执行，并检查候选的中间断言回归、缺失运行资产和大归档的早期跳转。更多范围与边界见 [试玩归档设计](design/playtest-record.zh-CN.md)。
