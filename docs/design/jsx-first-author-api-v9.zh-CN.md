# GodotAI 作者 API 精简方案 V9

**A 至 D 已实施并通过本地验收，详见第 7 节。** 三个独立子会话分别验证类型与装配、事件与恢复、物理写回，再交叉评审同一份组合原型。第 5 节记录评审时的原型实验，第 6 节列出正式实现的验收条件。

本文件汇总实施范围、评审和验收结果。评审基线为 [GodotAI a3085774](https://github.com/linfaxin/GodotAI/tree/a3085774) 和 [1game 7b01f612](https://github.com/1GameEngine/1game-engine/tree/7b01f612)。V9 是方案轮次。本轮更新 SDK、场景模板和交接工程，归档格式保持不变。

## 1. 作者能做什么

从 `@godot-js/react/game` 的 `onInput` 和 `tick` 删除 `external`、`enqueueNative`、`writeback`。公开 SDK 新增 **0** 个导出、回调、选项或方法。保留 `renderGame` 两个重载、每局一个 Store、唯一 Driver，以及现有按键、指针、计时、随机、存档和断言。底层私有引擎包仍管理原生事件与写回。项目暂未发布，所有调用方一起更新，不留旧方法别名。

以 Store Jump 为例。Agent 打开 `game/src/App.tsx`，在 tick 保留现有的重开优先、跳跃、速度、奖励及目标线计算。下面是中段的替换方式。

```tsx
const pose = player.movePlayer(previous.player, vx, vy, delta)
const dropActive = previous.dropActive || firstJump
const body = dropActive ? drop(previous.body, delta) : previous.body
const zoneInside = player.inZone(body)
const entries = checkpointEntries()

commitChange('move', draft => {
  draft.player = pose
  draft.jumpHeld = jumpHeld
  if (jump) draft.jumps++
  draft.dropActive = dropActive
  draft.score += reward
  draft.entered += entries
  draft.zoneInside = zoneInside
  draft.reachedTarget ||= pose.y < targetY
})
```

两个跳跃模板都在 `tick` 中调用本项目的 `checkpointEntries()`。重复读取得到相同的入区次数，计分规则由游戏决定。新增普通运动或区域查询时，在 `Player.ts` 定义方法即可从 `App.tsx` 调用，无需修改 `start.ts`。

例如“入区额外得 10 分”，只需在已有提交里写 `draft.score += entries * 10`。用同一批输入检查入区下一物理步多 10 分、停留不重复、离开再进入再得 10 分、重开同一步清零。默认工程不加这条规则。

## 2. 评审后的设计取舍

| 评审发现 | V9 决定 |
| --- | --- |
| 生成模板类型和维护两套声明都增加漂移风险 | 一份纯 TypeScript 类型源码，SDK 私有引用，构建时原样复制到四个工程。无需代码生成器、拼接脚本或修改 mountLevel |
| 两款跳跃只需要一种入区事实 | 每局至多一个通知来源，原生订阅与布尔上升沿二选一。无事件表、订阅总线、第二队列或全局注册 |
| 手工转发 Player 方法使普通玩法改动也要修改入口 | 两个项目都直接传入原节点。Store Jump 只单独传入受控的 drop 和入区读数函数 |
| 一律在 tick 后写回会改变中间提交 | 保留同步和求解后两个时机。同步复用已有 scope，求解后只返回要写入的顶层对象，SDK 执行写入 |
| 仅靠 expectedTarget 不能中止过期写入 | 原生调用前和返回后、写入前，两次比较同一目标引用。V1 等值替换可能复用引用，不引入对象版本系统 |
| 简化采样时容易漏报错 | 保留原有 ruleError 和 Scene writeback 诊断。失败不得发布成功帧。禁止重入和异步采样 |
| “一次采样”容易误解为整帧共享结果 | 每次写回对整组采样一次，保留独立 observe。右刚体取消跟踪时仍能看到真实姿态，无跨阶段缓存 |

参考 [1game 的物理写回和接触分发](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages/solid-runtime/src/stability/physics-root.ts#L769-L869)与[角色命中判定](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/skills/1game-animation/assets/character/game.tsx#L19-L30)。引擎负责采样和交付，游戏负责命中窗口、去重与奖励。GodotAI 当前每局一个 Store、场景目标固定，省去跨根分组、动态注册和公开碰撞 API。

## 3. 代码边界

### SDK 与模板只共享一份私有类型

[game.ts](../../scripts/jsb.react/src/game.ts#L88-L159) 的 Step 和 [invoke 组装的对象](../../scripts/jsb.react/src/game.ts#L236-L286) 同时删掉三个方法。公开 Start 保留原有场景观测和恢复类型，删去 `connect(enqueue)` 和 `writeback(write, state)`。仅写 `@internal` 仍会出现在生成声明中。

在 `scripts/jsb.react/src/internal/scene.ts` 集中放一份无运行时代码、无 Godot 导入的局部类型。实现体内和受影响的 start.ts 都用 `import type`，把场景变量注解成 `NativeScene<NonNullable<typeof ctx.scene>>`，再传给启动函数。利用已有 observe 参数推导状态。仅在实现内部扩展三个可选字段。

| 私有字段 | 最小内容 | 使用者 |
| --- | --- | --- |
| contact | 事件名、listen 或 inside、本步计数 | 原生跳跃、Store Jump |
| motion | 一个对象字段名和本步可调用的同步采样函数 | Store Jump 的 body |
| afterSolve | 根据暂存状态返回要更新的顶层对象 | 移动平台、刚体对 |

这些字段不出现在 `renderGame` 的参数、返回声明或规则对象里。不能把整个 Store、按名字入队的能力或通用写入回调交给 App。项目内的装配文件可编辑，类型边界只用于减少误用。

[build-frontend.mjs](../../apps/playground/scripts/build-frontend.mjs#L43-L59) 复用现有 level 的 extra 文件映射，按 `/src/scene.ts` 原样带入上述四个模板。模板从 `./scene` 引用。其余工程保持原样。[Kit 构建](../../scripts/agent-kit/build.mjs#L49-L65) 已遍历所有文件。交接版只覆盖 starter 现有约定的文件，沿用同一 start.ts。重新生成批准清单、构建标识和 Kit，不能沿用旧版摘要。

### 入区交付

1. 启动时，有 contact 或 motion 必须提供 tick。contact 在类型和运行时均要求恰好一个来源。未装配场景的纯 onInput 游戏继续工作。
2. [原生跳跃](../../apps/playground/playtest-template/start.ts) 传已有 `player.onZoneEntered` 订阅，保留 FallingBody 实例过滤与退出断开。SDK 仅交给它无参通知。每次真实通知通过已有关闭保护即时向 Store 排入 native 事件。不要在挂载时缓存 `bindEffect('native')`，投影结束后旧函数仍失效。
3. [Store Jump](../../apps/playground/playtest-template-store/start.ts) 传 `s => s.zoneInside`。在 onInput 完成后、tick 前取基线，tick 同步成功后、prepare 前读取当前暂存值。只有 false → true 排入一次。这个模板一物理步查询一次，不同时接收区域信号。事件名 `checkpoint-entered` 与值 1 保持原样。名称由关卡装配提供。
4. [Store.external](../../packages/engine/src/playtest/game.ts#L1415-L1419) 在私有引擎包中增加可选来源筛选，单参数保留混合读取语义，避免改变[滚动](../../packages/engine/src/playtest/scroll.ts#L73)。SDK 在 tick 前按名称与 native 来源读取本步数量。两个真实通知得到 2，同名宿主事件不计。物理步 N 排队，N+1 交付。无按键、同时松键与双回调结果一致。
5. 纯输入帧、存档帧、首帧投影、浏览或恢复不运行上升沿检测。恢复沿用检查点 pending，重演由原生重新产生通知，不从录像再次注入 native。交接版第 7 步入区、第 8 步重开时保留事件证据，提前返回并清零 entered，不补发旧通知。不要为交付计数额外提交一次 Store。

## 4. 物理写回和失败处理

**同步落体。** Store Jump 的 `start.ts` 直接传递 Player。玩法参数用 `Omit<Player, 'drop'>` 提示作者通过单独传入的 `drop` 调用落体。这个函数在当前步调用 `motion.run`，传入旧姿态和调用原生 `player.drop` 的闭包。目标在装配时固定为 body，游戏规则无法临时指定路径。普通预览也应可运行。

- 进入 tick 才开放计数和采样函数。先校验回调仍有效、没有重入、当前目标引用等于调用方传入的旧姿态。失配时不得先移动原生刚体。
- 原生方法只调用一次，拒绝异步结果。返回后再次核对同一引用，再以该目标为 expectedTarget 做 scope.writeback，返回同一采样给区域查询。保留 `native-writeback → move` 顺序。重开走 resetBody。
- 在 finally 清除本步临时值和重入标记，保存到下一步的旧函数仍须由原有 check 拒绝。目标失配直接抛错。回执 superseded 本身不会使整步失败。写入后不再将新姿态与写入前的旧引用比较。

**求解后。** 将[移动平台](../../apps/playground/playtest-template-platform/start.ts)和[刚体对](../../apps/playground/playtest-template-rigid-body/start.ts)的写回回调改为返回采样。刚体对如下。

```ts
afterSolve(state) {
  const { left, right } = level.sample()
  return state.trackRight ? { left, right } : { left }
}
```

平台从一次采样中依次取出 `platform`、`rider`，显式返回 `{ platform, rider }`。新增观测字段或调整采样对象的键顺序都不会改变写回顺序。SDK 在已有 [writeAfterSolve](../../packages/engine/src/playtest/game.ts#L1282-L1300) 内按返回顺序用 createScope 写入。只允许 Store 自有对象字段，拒绝未知目标、非法样本和异步返回。模板测试固定应返回的字段及顺序，省去通用 schema。保持原来的宿主钩子检查、独立 observe、断言和恢复。

**错误诊断。** 同步采样在当前物理步保留首次失败。即便玩法捕获异常并提交备用结果，tick 返回后也会在检测入区和发布帧前中止，诊断附上目标字段。求解后包住整个采样和写入过程，catch 调用 `ruleError('Scene writeback' + 字段信息, error)`。整步成功才发布一次。第二项失败时第一项同样不可见，录制停在上一成功步。失败不会自动倒转已施加的原生运动，沿用现有停机或重建流程。

## 5. 多子会话评审与复核证据

第一轮三个独立子会话分别做隔离实验，第二轮交叉检查同一份 SDK 与模板原型。以下均为本次评审结果。

| 验证 | 结果与决策 |
| --- | --- |
| 类型与声明 | 纯 onInput、纯 tick、双回调的四个位置共 12 项旧方法访问被拒绝。公开场景的 3 项内部字段访问与两个错误样本也被拒绝。无需生成器 |
| 事件与恢复 | 现版同名 native 与 external 各一次会读到 2，来源筛选后读到 1，单参数仍为 2。72 组由通知数 0/1/2、是否恢复、是否插入纯输入帧或存档帧、是否模拟重演、是否重开组合而成，均通过 |
| 物理写回 | 实测过期目标可返回 superseded 且继续发布，等值替换可保留原引用。同一步切换跟踪与样本成功或失败的 4 个组合通过 |
| 交叉评审 | 初版组合原型在非法求解样本下没有发布帧，也没有宿主诊断。恢复 ruleError 后，非法数值与异步样本均有 Scene writeback 诊断，首步失败停在 through=0。8 组 SDK 夹具覆盖上升沿、双通知、调用前过期、调用中过期、重入、正常求解、非法及异步求解 |
| 编译和打包 | 隔离 SDK 与 5 个调用方通过 TypeScript 严格检查。将候选声明、运行时与项目文件注入现有 2D 模板，使用仓库原生声明和共享编译器生成 5 个 PCK，核对包内 scene.ts。覆盖原生跳跃、默认和交接版 Store Jump、平台与刚体对 |
| 启动与逐步对照 | 执行新旧两版 Store Jump 的 start.ts、Driver、App、控制器和 Store，模拟 Godot 节点及物理。交接版原有 5 组输入共 256 步，加默认版首跳 90 步。346 步的输入、按住状态、Store、模拟原生观测、断言、效果、检查点和去除墙钟时间戳的提交日志一致 |

早期原型中先提交计数、把同步采样推到 tick 之后的变体曾使 346 步中的 202 步提交原因序列改变，已排除。上述 V9 结果覆盖隔离原型。原型打包实验使用替换后的工程文件，未涉及正式模板构建器。逐步对照只说明候选与基线在相同模拟条件下一致，不能代替真实求解、玩家画面、独立归档重演及 104 项原始断言。

## 6. 实施顺序和合入条件

公开方法删除和调用方迁移一起合入。

| 顺序 | 工作 | 完成条件 |
| --- | --- | --- |
| A | 先加基线测试，落实私有 Store 来源筛选 | 固定混合来源、计时器、重开、过期目标、失败不发布及错误诊断，滚动调用不变 |
| B | 改 SDK 私有实现、声明和模板构建 | 旧方法在类型与运行时均不可用。发布声明与浏览器快照不出现内部类型。无新导出或 renderGame 选项 |
| C1 | 迁移原生跳跃、默认和交接版 Store Jump | 真实通知只交付一次，默认和交接版共用场景装配。重开、纯输入帧、恢复后续播、接管均符合第 3 节 |
| C2 | 迁移平台、刚体对 | 平台换向时两份姿态同时可见。右侧关闭跟踪时保持原 Store、继续原生观测，重新开启当步同步。验证缺失求解钩子及失败路径 |
| D | 更新 [SDK 指南](../../scripts/jsb.react/README.md)、[Kit 指南](../../scripts/agent-kit/starter/AGENTS.md)，重建并交付 | 完成以下正式验收，保存版本、构建标识、用例、首个差异及复跑命令 |

正式实现先在仓库根目录构建并跑直接相关的回归。将旧方法的正向测试改为内部行为测试，同时补上拒绝旧写法的反例。使用匹配原生声明，检查跳过项。

```bash
pnpm run build
node --test --test-concurrency=1 \
  scripts/jsb.react/tests/{engine-modules,game-start}.test.cjs \
  packages/project-tools/test/{compiler,environment}.test.mjs \
  packages/engine/test/{playtest,playtest-rigid-body}.test.mjs \
  apps/playground/scripts/{project-react-template,playtest-jsx,playtest-template-projection,playtest-approval,worker-sdk-proof,full-engine-release,store-parity-plan}.test.mjs \
  scripts/agent-kit/*.test.mjs
```

合入前按 [V7 的环境和复验流程](jsx-first-author-api-v7.zh-CN.md#L145) 重建 Full 与 2D，分别编译 10 和 9 个工程。核对模板导出再导入、批准清单、离线 Kit 解包和覆盖交接文件。使用真实 Godot、Chromium 和相同输入分别录制、重演两版，按平台检查逐步结果、待交付通知处的恢复与接管、关闭录制后的移动和跳跃。交接版 [5 例 104 项](../../examples/store-jump/tests/jump.json) 全部复跑，第 25、27、42 步分数分别为 6、0、5。保留默认首跳第 13 步得 6 分和目标线改高的对照。

若发现重复入区、跨局补发、过期样本覆盖新目标、未诊断的失败帧或无法解释的提交差异，应先修复对应路径。当前没有证据要求另建事件系统、跨阶段缓存、第二条物理循环或新协议。

## 7. 正式实现和复验

以 `a3085774` 为迁移前基线，使用 Node 24.15.0、pnpm 10.11、Godot 4.8-stable `6b1d9928`、原生 QuickJS-NG、Web Direct 和 Chromium 154。新旧 Full 站点复用同一个来源校验通过的 Web 引擎包，分别构建 SDK、发布声明、项目和批准清单。首轮导出新版资源时编辑器退出并报告 `singleton` 为空。复用已生成的资源和已构建的 SDK 重新导出，保留来源校验与 SDK 产物校验。

实现沿用第 3、4 节的边界。新增的 `scene.ts` 只含类型，仅进入四个工程。公开导出和 `renderGame` 选项均无新增。入区读数由项目提供，底层 Store 仍然支持原生和外部事件混合读取。同步采样额外拒绝数组，防止把数组下标写成姿态字段。原有计分规则、物理步顺序、归档版本和交接用例未改。

复审后，平台依次写回 `platform` 和 `rider`。测试以反序且带额外字段的观测验证写回内容，并检查完整观测仍可用。采样错误只附加一次字段名，例如 `tick: Motion body: Sample must be synchronous`。类型测试直接检查回调和场景可访问的成员，允许项目自行使用同名变量或注释。

再次复审后，删除 Store Jump 的方法转发清单，两款跳跃统一使用 `checkpointEntries()`。用临时工程在 Player 新增 `inBonusZone`，仅修改 Player 和 App，保持入口文件不变。原生实录及重演 90 步，第 7 步入区，第 8 步加 10 分，第 13 步累计 16 分，后续没有重复加分。另在原生落体移动后主动抛错，即便玩法捕获并尝试提交备用分数，录制也以 `tick: Motion body: failed after move` 中止，未生成成功归档。Web 同一用例只保留初始帧和失败记录，已接受和已提交步数均为 0。

| 检查 | 结果 |
| --- | --- |
| 正式构建与第 6 节回归 | `pnpm run build` 成功。201 项通过，0 失败，0 跳过。覆盖公开声明、运行时、模板导出再导入、编译打包、来源判定、失效引用、重入、非法及异步采样 |
| Full/debug | 10 个项目全部编译。发布标识 `3eea75a7b01b9a1ba73dcc6a7de13ea5b0bd06ecf35f9404539b72d7b5b28935` |
| 2D/release | 9 个项目全部编译。发布标识 `454b277666fd116518dc69c3e077c4f92bb3ae16878f027412b07f96572e05de`。默认跳跃录制、重演 90 步，第 8 步计数为 1，第 13 步得 6 分 |
| 作者可见范围 | 两个站点的 `types.json` 与 `types.camel.json` 均不含旧的游戏回调方法或私有场景类型。Full/debug 重新生成批准清单，仅包含 pointer、counter。2D/release 按既有规则不生成此清单 |
| 原生和 Web 对照 | 同平台比较，原生 633 步、Web 633 步全部一致。没有首个差异。使用相同输入的独立归档分别通过重演 |
| 原生跳跃与 JSX（首轮） | 原生跳跃 33 项浏览器检查通过，双跳版本首次差异为第二次按跳跃的第 15 步。JSX 新增键位与样式回归通过，改版 160 步重演后得 10 分 |
| 求解后写回 | 上轮平台第 81 步换向，第 92 步跳离，分别从 49、81、91 步恢复至 110 步。首轮刚体对第 21 步碰撞，右侧第 23 步停止跟踪，第 29 步重新跟踪，原生画面、恢复与分支通过。实时按键的步号仅表示本次录制 |
| Store Jump 浏览器（首轮） | 26 项通过，0 个页面错误。旧工程模拟用例原来按固定缩进删除恢复逻辑，此次改为按字段内容匹配，保留删除结果断言。整组重跑，实录 627 步。接地不符时重建后接管，前缀不符时拒绝 |
| 交接版改动练习（首轮） | 目标线从 y=184 改为 160，线和提示均上移 24 像素。首跳最高点 y=175，改后无法越线，运动轨迹与第 13 步的 6 分不变。W、空格、模拟手柄依次跳跃，最终 3 跳 6 分，重演通过。未测实体手柄 |
| 玩家页 | 首轮运行完整 `play.mjs`。复审后独立跑完测试，再用解压包的 `play.mjs --quick` 验证关闭录制的玩家页。短按右键、左移至墙、折返、跳过目标线、落地及按 R 重开均通过。画面显示 1 跳 6 分，重开后显示 0 跳 0 分。按实测位置判断越线与落地，避免并发构建时固定延时截到空中帧 |
| Kit | 完整性校验及新目录解包通过。默认版 5 项检查，交接版 5 例 104 项检查，分别录制并重演成功 |
| 恢复与接管 | 从 `running-jump` 与 `restart` 的第 7 步、`restart-timing` 的第 111 步恢复，分别核验至 44、66、114 步。第 7 步 pending 为一条 `checkpoint-entered`。接管分支第 8 步交付一次，第 9、10 步无新事件，累计为 1。重开用例第 8 步有交付记录，累计为 0。第 111、112 步重开片段分数为 5、0 |
| 计分 | 默认第 1 步起跳，第 13 步得 6 分。交接版 `restart-timing` 的第 25、27、42 步分别为 6、0、5 |

### 对照与复跑

对新旧两版分别从头录制和重演。只在同一平台比较同一场景。逐步去除 `clock` 和 `storeCommits[].timestamp` 后，对其余字段做深比较，包含输入、按住状态、Store、原生观测、断言、事件、检查点和提交原因及中间状态。

| 用例 | 输入与长度 |
| --- | --- |
| 默认 Store Jump 和原生信号跳跃 | 各按跳跃 4 步，松开 86 步，各 90 步 |
| 交接版 | 取 `examples/store-jump/tests/jump.json` 各例的 `steps`，共 5、27、44、66、114 步 |
| 平台 | 第 1、92 步按跳跃，第 91、93 步松开，至第 110 步 |
| 刚体对 | 依次按下、松开 `arm`、`launch`、`right-binding`、`right-binding`，各段步数为 1、2、1、36、1、15、1、30，共 87 步 |

沿用第 6 节和 V7 的复跑流程。使用 Full 站点时在根目录执行以下额外检查。将 `OUT` 指向已有 `handoff-test` 的结果目录，录制输出使用新路径。

```bash
set -euo pipefail
CLI="$KIT/tools/node_modules/.bin/godotai-playtest"
for game in rigid-body jsx platform store; do
  node "apps/playground/scripts/browser-playtest-$game-test.mjs" --site "$FULL" --out "$OUT/$game"
done
node apps/playground/scripts/browser-playtest-test.mjs --site "$FULL" --out "$OUT/jump"
RUN="$OUT/handoff-test"
"$CLI" verify "$RUN/running-jump.godotrecord" --restore-from 7
"$CLI" verify "$RUN/restart.godotrecord" --restore-from 7
"$CLI" verify "$RUN/restart-timing.godotrecord" --restore-from 111
echo '{"steps":[{"steps":3}]}' > "$OUT/continue.json"
"$CLI" branch "$RUN/running-jump.godotrecord" --step 7 --name from7 \
  --input "$OUT/continue.json" --out "$OUT/branch.godotrecord"
"$CLI" verify "$OUT/branch.godotrecord" --timeline from7
```

逐步对照可使用 `node scripts/playtest-archive.mjs record PROJECT --site SITE --input INPUT.json --out FILE.godotrecord` 以及同一 CLI 的 `verify FILE.godotrecord`。原生两条命令均追加 `--godot "$GODOT"`。目录工程录制追加 `--entry src/start.ts`。与移动平台回归相同，使用 `readPlaytestArchive` 和 `archive.frames('original', 1, through)` 读取各步。

### 本地交付标识

- Kit 压缩包 SHA-256 为 `9fc49eb97fd934106462653c38ee7cd9b69e18badec0ea760b0ade229efd1081`。
- 默认工程 `capture.artifactId` 为 `ebd5db591bf056c00532d55fbe45558b9743d079a0dfbcaae67c00855fb4d576`。
- [交接工程](../../examples/store-jump/AGENTS.md)的五个用例均为 `690040675b1aae6a95c95212386e9399edee28600be7475524aff25d966d067d`。交接时从新版 starter 复制完整工程，再用仓库中的交接文件覆盖。
