# Godot 录制归档存储实施方案

**三项均已实现，并通过本地集成验收。** 新录制默认逐项压缩，适合直接交付。反复录制同一构建时，可显式启用本机共享引擎。Store 只保留一条按值生成差量的路径。600 步计数器完整档从 36.17 MiB 降至 11.16 MiB，共享单档为 0.90 MiB，另计一次缓存 34.35 MiB。

本稿合并了设计取舍、三次专项评审、原型试验和最终回归。代码基线为 GodotAI `0a2f2052`，参考 1game-engine `7b01f612`。下文区分本次构建实测、早期对照试验和仍需留意的环境限制。使用入口见[试玩归档指南](../playtest.zh-CN.md)。

## 1. 评审后的取舍

| 初始方案 | 复审发现 | 最终实现 |
| --- | --- | --- |
| 发布前拒绝共享源档 | 完整档仍可能有未归并的 SQLite 日志。服务仅读主文件，会漏掉新反馈 | 只注册静态完整档。发现非空 WAL 或回滚日志时要求先 recover |
| 浏览器下载前补齐共享资产 | 无播放头或片段走普通导出，缺少 PCK 也能返回文件 | 普通导出也走现有校验，校验成功后才直接复制 |
| 先写临时文件再生成下载文件 | 额外占用同源存储，约 75 MiB 样本在读取临时文件时反复失败 | 用同一套分块读取生成独立 File，删除下载临时目录、过期定时器和启动清理 |
| 转换前后均扫描完整历史 | 一次共享导出读取 24 次缓存，重复校验同一份引擎 | 在私有副本中边验证边转换，按资产逐项处理，最后确认目标存储模式 |
| 列表和读取各自判断物理编码 | 两处规则可能不一致 | 共用 `assetReceipt` 校验编码、类型、长度和摘要格式 |
| 去掉两条 Store 提示路径 | 等长大数组仍会创建并排序全部下标 | 顺序扫描，只对最终至多 128 个操作按路径排序。帧和中间提交共用编码器 |
| Native 整体预算检查尚属代码推断 | 实测发现小文件也能超出解码预算，录制成功后无法验证 | 写完构建后补一次现有执行校验。无需新增预检机制 |
| 所有操作按完整档与共享档分类 | CLI migrate 实测保留外部引用 | 明确本地维护和跨机交付的不同保证，保留本地维护行为 |

**明确删减。** 删除原型的 `mutationDelta`、第三个提示参数、`storeArrayEdits` 和配套 WeakMap。保留原来的操作日志和提交历史。无需缓存数据库、引用计数、自动回收、网络回源、整库压缩、动态快照、后台转换任务或新的格式版本。

## 2. 为什么保留这三项

1game 的 `packages/1gamerecord/src/core/sqlar.ts` 按文件判断压缩收益，`runtime/node/materialize-cdn-engine.ts` 能从匹配的本地安装恢复引擎，`packages/game-store/src/create-game-store.ts` 在写入时记录补丁。Godot 继续用可直接查询的 SQLite、原始字节摘要和已有提交记录。物理差量在归档写入时生成，不要求游戏开启操作采集。

早期对照中，1game Breakout 在等待发球时反复替换等值砖块数组。仅在砖块到期时替换后，600 步的 Store 表从 2,460 KiB 降至 88 KiB，602 个重建状态一致。Godot 的提交顺序和原因属于回放证据，因此保留等值提交，仅压缩状态的物理表示。

### 600 步计数器的文件组成

使用 Godot 4.8 Native headless、本次从源码构建的 4.8 Full/debug 站点和[计数器夹具](../../apps/playground/scripts/fixtures/native-store/project.mjs)。将同一份共享录制恢复成完整档，再把其中的资产还原为原始字节并整理页，生成同布局的 raw 对照。三份文件都通过 SQLite 完整性校验，九张非资产表逐行一致。以下为 SQLite `dbstat` 数据页大小，单位 KiB。

| 组成 | raw 对照 | 默认完整档 | 共享单档 |
| --- | ---: | ---: | ---: |
| assets 表 | 36,372 | 10,764 | 256 |
| 工程快照 | 264 | 264 | 264 |
| 帧、帧 ID 和相关索引 | 332 | 332 | 332 |
| 头部、资产索引及其他 | 68 | 68 | 68 |
| **合计** | **37,036** | **11,428** | **920** |
| **文件字节数** | **37,924,864** | **11,702,272** | **942,080** |

原样档中资产页占 98.2%。12 项资产的 BLOB 从 37,194,302 降至 10,997,899 字节，已包含在上表中。主要为 WASM（32,637,406 → 9,634,779）、发行描述（2,435,813 → 841,546）和游戏 PCK（1,179,196 → 252,798）。完整档缩小 69.14%。

共享单档缩小 97.52%，另有 11 个原始缓存文件共 36,015,106 字节。在相同运行文件、相同录制规模下，比较 `11,702,272 × N` 与 `36,015,106 + 942,080 × N`，第 4 份起共享合计更省。1 份为 11.16 对 35.25 MiB，10 份为 111.60 对 43.33 MiB。不同版本按实际去重后的摘要计入缓存，还要为快照留临时空间。这个交点只用于本样本，不能写死成产品策略。

### 长时间线

256 元素数组每步只改首项和计数器，600 步的 `store_json` 从 784,092 降为 126,267 字节，减少 83.90%。共 75 个完整状态、525 个差量。这里的比例仅针对状态字段。早期单独对比中，把快照间隔从 8 增到 60 还能省 81,445 字节，但 6,000 次纯内存随机重建的 P95 从约 0.045 增到 0.30 毫秒。维持 8 步，避免增加随机访问成本。

## 3. 用户可依赖的行为

| 操作 | 契约 |
| --- | --- |
| CLI create、record，工作台录制 | 默认 portable。仅在显式指定 `--shared-engine` 或勾选共享后使用本地缓存 |
| inspect、离线帧和 Store 查询 | 可单独读状态。查询成功仅代表所需记录可读 |
| verify、执行分支、推进 | 需匹配宿主及全部可验证资产。分支和推进沿用源存储模式 |
| CLI migrate、分支元数据维护 | 属于本地维护，允许保留共享引用。跨机交付另转完整档 |
| repack | 选择 shared 或 portable，输出新路径，保留逻辑记录与修订号 |
| recover、普通片段导出、浏览器下载 | 成功时可脱离原始 SQLite 日志和本机引擎缓存。录制中下载仅在副本上收尾 |
| 项目版反馈服务的私有源档 | 只接受静态完整档，按固定摘要原样下发。玩家上传的轻量反馈引用继续使用原协议 |

`standalone: true` 表示文件带齐执行所需资产且不依赖源日志。它与录制是否正常结束分开判断。未收尾的录制应保留 `unfinalized-recording`、最后实际提交步和首个缺失步。执行仍需对应 Native 或 Web 宿主。

**不能只看 `validatePortable()` 的返回结果。** 该方法可以从当前缓存补读资产。交付时还应确认最终文件没有 shared 行，且包含所需的 SQLite 已提交内容。反过来，只有 `!sharedEngine` 也不能证明 PCK 齐全。使用已有检查即可，无需新增持久化标志。

## 4. 实现细节

### A. 逐项压缩与容量校验

- 沿用 [archive-assets.ts](../../packages/engine/src/playtest/archive-assets.ts) 和 [archive.ts](../../packages/engine/src/playtest/archive.ts)。五列为 `assets(path, sha256, raw_size, encoding, bytes)`。路径唯一且为合法相对路径。摘要和正整数原长都指解码后内容。
- 列表与单项读取共用 `assetReceipt`。小于 256 字节直接存 raw，其他项用 Web Streams deflate 生成 zlib，仅在严格更小时采用。raw 存储长度等于原长，zlib 非空且更短，shared 存空 BLOB。拒绝未知编码。按声明原长限制解压，截断、超长或摘要不符均失败。
- 单项不超过 110 MiB，最多 2,048 项。原长之和与数据库物理文件各自不超过 320 MiB。相同摘要虽然只缓存一次，解码预算仍按所有逻辑项累加。
- 在 [playtest-run.mjs](../../scripts/playtest-run.mjs) 的 `recordWithGodot` 中，紧接 `storeRecordingBuild` 调用 `await archive.validateExecution({ assetsAlreadyVerified: true })`，再接收宿主采集的帧。已验证的内嵌 PCK 无需重新解压和计算摘要，外部缓存仍须校验。此处防止发布无效归档，无法节省宿主已花费的录制时间。

### B. 本地共享与完整交付

1. **共享范围。** 只允许 `engine-release.json`、`manifest.json` 和由它们确定的 `playtestRuntimeAssets`。验证构建、发行、清单和全部游戏包的身份，所有 `packs/*` 始终内嵌。仅用 SHA-256 寻址。CLI 使用 [本地适配器](../../scripts/playtest-sqlite.mjs) 的 `GODOTAI_ENGINE_CACHE` 或 `~/.cache/godotai/engine`，浏览器使用同源 OPFS 的 `godotai-engine-cache`。两者不互通。
2. **恢复和转换。** [recover](../../scripts/playtest-record-output.mjs) 和 [repack](../../scripts/playtest-archive.mjs) 用 `publishPlaytestCopy` 备份已提交前缀。`repackEngine` 在该副本校验一次历史及执行资产，直接使用校验过的字节转换需要变更的引擎项，最后确认存储模式。恢复统一选 portable。转 shared 时用 VACUUM 整理空闲页。CLI repack 额外以只读方式重开已关闭的副本，复核写入后的执行资产。失败时丢弃副本，源档和日志保留。
3. **打包与发布。** `bundle-player` 和 `bundle-replay` 共用 `validatePackReceipts` 检查构建身份、资产数量、解码总量和 PCK 清单。写出 PCK 时逐项核对实际字节摘要。默认使用外部预览站点，无需本机引擎缓存。携带运行文件时，`validateExecution` 还会核对发行清单和运行资产。仅初始帧的启动包另行校验工程与录制。[反馈服务](../../scripts/playtest-feedback-server.mjs) 的 `readPublication` 在读取源主文件前检查非空 `-wal` 或 `-journal`，存在则提示用 recover 输出新文件。打开源档后若为 shared，提示先转 portable。再校验记录、资产和发布身份。输入应是已停止写入的静态文件。日志检查用于发现常见误用，无法保证与并发写者同步。服务端不代做整理或修改已固定的摘要。
4. **浏览器回看与下载。** [Worker](../../packages/engine/src/playtest/archive-worker.ts) 在同一句柄、同一修订版本下再次定位时复用历史检查结果。共享缓存每次复核，已验证的内嵌 PCK 无需重读。下载无需修改的完整档时，校验后直接读取。补齐共享资产、修改播放位置、迁移或录制中收尾才创建 SQLite 备份，以备份的实际末步为准。[工作台](../../apps/playground/src/workbench/playtest-panel.ts)普通下载、录制快照和磁盘片段共用 `materializeSnapshot`，每次读 256 KiB，在复用读缓冲前生成独立 Blob，最后组合成 File。无需再为下载写一份 OPFS 文件。私有 SQLite 备份仍需可用空间。轻量反馈引用和内存片段沿用原协议。
5. **异常。** 缓存缺失报 `missing_asset`，损坏报 `corrupt_asset`。输出冲突、空间不足、取消、补齐失败均不发布残缺副本，不破坏源档及其日志。CLI 可将同摘要完整档转成 shared 重新填充缓存。浏览器导入完整档会打开另一份库。删除缓存前先导出需保留的共享档。

### C. Store 单一编码路径

- [insertFrame](../../packages/engine/src/playtest/archive.ts) 只传已验证的结算状态和前态。[store.ts](../../packages/engine/src/playtest/store.ts) 撤去原型的数组下标跟踪。[编码器](../../packages/engine/src/playtest/archive-store-codec.ts) 按值比较。保留 [game.ts](../../packages/engine/src/playtest/game.ts) 中每步多笔提交相对结算状态的编码和还原。
- 等长数组按数字下标顺序扫描，值不同再构造路径，嵌套对象可递归。变长直接替换。比较局部补丁与整数组替换，再比较差量和完整状态的 UTF-8 字节数，只保留严格更小的差量。最多 128 项、16 层路径，超限回退。最终操作按现有字符串路径规则排序，特别覆盖下标 2 和 10。
- 只接受已有数组下标的规范十进制写入。拒绝删除项、写 length、负数、前导零、越界、重复及祖先重叠路径。解码不得改变前态。保留联合 Storage 编码、提交顺序、原因、时间、已有 operations 和中间状态，等值提交也不得删除。
- 8 步周期只用于帧，写端最多连续 7 个差量。分支首个自有帧和裁剪基线可独立恢复。按数字顺序扫描在多处同时触及操作上限时可能改变哪一段被整段替换。验收要求状态、提交证据和时间线一致，允许物理编码不同。

按仓库未发布阶段的约定，直接更新读写端、测试和文档。旧三列资产表需保留原工具或重新录制。玩法契约 v7/v8/v9 不表示物理布局兼容，repack 只处理当前布局。

## 5. 原型评审与修订依据

三个子会话分别审查资产预算、共享与交付、Store。以下数字来自早期隔离试验，使用的站点版本和文件大小与本轮不同。最终回归见第 6 节。

| 范围 | 原型表现 | 临时修订结果 |
| --- | --- | --- |
| Native 预算 | 真实宿主录制 1 步，临时清单增加三份同摘要的 100 MiB 零填充运行文件。共享档仅 626,688 字节，解码达 354,726,550 字节。原型报告成功，随后 verify 拒绝 | 在进程中加入 A 的校验，超总量和 2,049 项均拒绝且无目标文件。2,048 项录制、回放、帧 ID 和摘要均通过 |
| WAL 恢复 | 原型恢复结果仍有 11 条共享行，空缓存无法执行 | 模拟未收尾的 600 步共享档，保留未收尾原因及首缺步 601。恢复结果空缓存回放 600 步。源缓存缺失则不发布 |
| 项目发布 | 在完整档第 600 步写反馈，WAL 为 16,512 字节。原服务返回 HTTP 200，却发出旧修订，缺少该条反馈 | 直接注册共享源或带非空 WAL 的源均被拒绝。recover 后注册并下载，修订号、末帧反馈、文件字节与恢复档一致。空缓存通过 600 步验证 |
| Chromium 154 | 去掉唯一 PCK，普通导出仍能返回文件。另对有效档模拟临时文件回收，迟读普通导出报 NotFoundError | 两个导出入口对缺 PCK 均报 missing_asset。有效档清理后两个入口均能读到 11,988,992 字节 |
| Store | 普通帧重解析 JSON 后不再保留对象身份。操作提示在四项全改时用 81 字节，按值差量只需 25 字节 | 删除提示并改用顺序扫描后，重新录制数组和密集提交两组，各 600 步 Native 验证通过。两组状态列与原型相同，密集组保留 6,000 笔提交 |

**数组性能与限制。** Node 24 纯编码试验中，262,144 个数值改 3 项，原先对全部下标排序约 39.5 毫秒，顺扫并只排序差量约 6.4 毫秒。1,500 组嵌套、Unicode 和联合 Storage 的构造样本均正确重建。该实验不含数据库、宿主和渲染开销。此前主线与第 97 步分支再推进 60 步的样本已做空缓存验证，转换前后九张非资产表逐行相同。

## 6. 最终验收

首轮从源码构建 Godot 4.8 Web 引擎。精简后沿用该引擎，重建引擎 SDK、React SDK 和 Full/debug 整站。使用 Node 24、Chromium 154 和匹配的 GodotJS 4.8 Native 宿主。整站资源导入和导出使用同版本完整编辑器，精简宿主缺少 OGG 加载器。

| 范围 | 已验证结果 |
| --- | --- |
| 构建与回归 | 引擎 804 项、Playground 681 项通过，类型检查通过。4 个 OPFS 脚本通过，其中包含在配额不足以再写一份完整文件时下载并核对摘要的用例 |
| 外部预览打包 | 将另一构建的 PCK 连同其摘要放入原路径，玩家包和回放包均报 `corrupt_asset`。多包样本的 PCK 压缩后共 609,198 字节，解码后共 338,045,604 字节，打包报 `invalid_archive`。失败均未留下输出目录。正常共享档在空缓存下可打包，输出 PCK 摘要与构建一致 |
| 发布与复制 | 600 步样本加入运行文件后，解码总量达 339,181,477 字节，打包报 `invalid_archive`。另一份样本的 preview.js 与清单不符，报 `corrupt_asset`。两次均未留下输出目录。正常完整档和共享档打包后，12 项摘要均与源档一致。绑定 `addAsset` 直接复制也可在无缓存下完成 |
| 重复定位 | [192 步 Worker 用例](../../packages/engine/test/playtest-strict-rolling.test.mjs)在同一版本定位两次、请求执行一次，历史和 PCK 各读取一次，共享资产检查三次。新增反馈改变版本后再检查历史 |
| 资产与失败路径 | [编解码和 CLI 用例](../../packages/engine/test/playtest-archive-codecs.test.mjs)覆盖长度、摘要、截断、总量、2,048 与 2,049 项、篡改和缓存丢失。Native 超项实录被拒绝，目标文件未生成。取消和模拟 SQLite 空间不足均没有发布半成品 |
| Native 数值与回放 | 将共享源恢复为完整档后切换到空缓存，主线 600 步、从第 97 步分支追加 60 步、裁剪 0–60 步均验证通过。各自回放摘要与生成时一致。raw 对照与完整档回放摘要相同。打包后的 CLI 也通过转换和恢复验证 |
| Store | 重新录制等长数组和密集提交两组 600 步，分别保留 600 和 6,000 笔提交。两组回放摘要与录制一致。自动化用例另覆盖等值提交、嵌套、重排、变长、非法路径、分支与联合 Storage |
| 浏览器本地库 | [OPFS 用例](../../scripts/test/playtest-opfs-engine-cache.mjs)验证共享录制第 1 步导出，源档继续写到第 2 步。冷重启后分别导出普通文件和快照。删除缓存后，两份已导出文件仍可读，源档执行和再次导出均报缺少资产。缺 PCK 的普通档也无法导出 |
| 真实 Web 游戏 | 工作台分别用默认与共享模式录制 Store 模板，进行移动、跳跃并添加反馈。两份独立样本分别录至第 57 和 56 步。冷重启恢复后下载，逐档比对重启前后的摘要、末帧 ID 和反馈。下载均无共享行，在新浏览器配置中定位末帧，验证结果及 Store 一致。Web CLI 两种录制也经空缓存回放，其中共享档先转完整档 |
| 跨宿主与分支 | [分支集成测试](../../apps/playground/scripts/browser-playtest-cli-branch-test.mjs)通过 Web 和 Native 的 12 组录制、分支与推进用例，并验证跳跃中接管、并发写入冲突和失败后续录。另测共享模式 `create` 后 `step` 到第 2 步，转换后在空缓存核对帧 ID 和摘要。[快照集成测试](../../apps/playground/scripts/browser-playtest-archive-snapshot-test.mjs)恢复两条路径以及分支第 4 步的播放位置 |
| 片段交付 | [片段集成测试](../../apps/playground/scripts/browser-playtest-cli-extract-test.mjs)通过导出、下载、跨页面接收、回放和继续录制。停驻位置核对步数、帧 ID 与本次回放的运行 ID。损坏片段导入失败时保留原预览 |
| 反馈发布 | [在线项目版测试](../../apps/playground/scripts/browser-playtest-online-test.mjs)验证拒绝共享档和非空日志，完整档可发布，玩家反馈可回收和采纳 |

**浏览器验收方式。** 首次导出时直接读取提供给下载按钮的 File，冷重启后实际点击下载并保存。两份文件均核对了时间线和反馈。Chromium 154 在本机有两项可用空白页复现的限制。

- 测试脚本调用 `fetch(blobUrl).blob()` 二次转换 11 MiB 和 75 MiB 文件时会报错。直接读取原 File 或调用 `arrayBuffer()` 均成功。正式导出路径不需要这次转换。
- Playwright 在同一配置中重启浏览器后再次保存下载，曾导致浏览器退出。两次都由下载管理器落盘的场景在该环境下未通过。

### 精简前后对照

用同一份 600 步共享档，在 Node 24 统计一次共享转完整档过程中缓存适配器的读取、WASM 摘要计算和历史扫描。统计范围为浏览器导出复用的归档转换逻辑，不包含 CLI 独立重开后的校验。

| 项目 | 精简前 | 精简后 |
| --- | ---: | ---: |
| 缓存读取次数 | 24 | 11 |
| 缓存读取字节数 | 74,485,233 | 36,015,106 |
| WASM 摘要计算次数 | 4 | 1 |
| 历史扫描次数 | 2 | 1 |

恢复、共享转换和补齐后的各副本均通过 SQLite 完整性检查，九张非资产表逐行一致。切换到空缓存后，恢复档和转回的完整档均回放至第 600 步，摘要与录制一致。

Chromium 154 重复导出测试每组 5 次。修复后交替执行普通导出和无播放位置快照，逐次比对文件 SHA-256。低配额组通过 Chromium 测试接口将同源存储额度设为当时用量加 2 MiB，测试无需修改的完整档。

| 文件与环境 | 精简前成功次数 | 精简后成功次数 |
| --- | ---: | ---: |
| 11,386,880 字节，正常配额 | 5/5 | 5/5 |
| 78,561,280 字节，正常配额 | 0/5 | 5/5 |
| 11,386,880 字节，剩余 2 MiB | 0/5 | 5/5 |

大文件由 1 步完整档附加 64 MiB 难压缩字节生成。旧路径在临时文件转 Blob 时抛出 `Failed to fetch`，当时尚未进入浏览器下载管理器。新路径直接生成文件。Linux 上约每 100 毫秒采样 Chromium 进程树的 PSS 总和，导入后观察到 325.9 MiB，导出期间峰值为 573.8 MiB。另行读取文件核对摘要时峰值为 709.9 MiB。这里包含浏览器本身的占用。320 MiB 为格式上限，未验证该极限或低内存移动设备。

### 最小复现实验

从仓库根目录运行，使用 Node 24、可受控录制的 `PROJECT`、匹配的 Full/debug 站点 `FULL`、Native 宿主 `GODOT`。只切换专用缓存，不删除已有文件。后两次核验在空缓存下执行。

```sh
set -eu
OUT=$(mktemp -d)
CLI=scripts/playtest-archive.mjs
INPUT="$OUT/600.json"
node -e 'console.log(JSON.stringify({steps: Array(10).fill({steps: 60})}))' > "$INPUT"
export GODOTAI_ENGINE_CACHE="$OUT/cache"
node "$CLI" record "$PROJECT" --site "$FULL" --input "$INPUT" --godot "$GODOT" --out "$OUT/base.godotrecord"
node "$CLI" repack "$OUT/base.godotrecord" --mode shared --out "$OUT/local.godotrecord"
node "$CLI" repack "$OUT/local.godotrecord" --mode portable --out "$OUT/send.godotrecord"
node "$CLI" recover "$OUT/local.godotrecord" --out "$OUT/recovered.godotrecord"
export GODOTAI_ENGINE_CACHE="$OUT/empty"
node "$CLI" frame query "$OUT/local.godotrecord" --step 600
node "$CLI" verify "$OUT/send.godotrecord" --godot "$GODOT"
node "$CLI" verify "$OUT/recovered.godotrecord" --godot "$GODOT"
```

### 回归命令

```sh
pnpm -C packages/engine build
pnpm -C scripts/jsb.react build
pnpm -C apps/playground typecheck
node --test packages/engine/test/*.test.mjs
pnpm -C apps/playground test
node scripts/test/playtest-opfs-engine-cache.mjs
node scripts/test/playtest-opfs-migration.mjs
node scripts/test/playtest-opfs-store-plan.mjs
node scripts/test/playtest-opfs-deletion.mjs
```

整站集成另需匹配的 Full/debug 站点和独立的输出目录。

```sh
set -eu
OUT=$(mktemp -d)
node apps/playground/scripts/browser-playtest-online-test.mjs --project-versions --site "$FULL" --out "$OUT/online"
node apps/playground/scripts/browser-playtest-cli-branch-test.mjs --godot "$GODOT" --site "$FULL" --out "$OUT/branch"
node apps/playground/scripts/browser-playtest-cli-extract-test.mjs --site "$FULL" --out "$OUT/extract"
node apps/playground/scripts/browser-playtest-archive-snapshot-test.mjs --site "$FULL" --out "$OUT/snapshot"
```

### 回退

若共享交付出现问题，先关闭新增共享录制，保留已有档案的读取和转完整档能力，勿清理依赖缓存。若数组差量写入出现回归，先恢复整数组写入，保留已生成差量的解码。发现回放或提交证据不一致时暂停发布并保留源档复查。
