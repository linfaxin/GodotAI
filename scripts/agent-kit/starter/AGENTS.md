# Store Jump 开发与交接

这是可直接修改的游戏工程，使用 TypeScript、GodotJS 和 Godot 4.8 Full/debug。只需要配套的 Linux x86_64 Agent Kit、Node 24 和 Chromium。不要在游戏目录安装依赖。保留一份修改前的工程副本。

## 先运行原版

从含有本文件的工程根目录运行。将环境变量 `KIT` 指向已解压的 Kit 绝对路径。先设置 `BROWSER_EXECUTABLE` 指向浏览器可执行文件。推荐使用 Kit 配套的 Playwright Chromium Headless Shell，单独安装时请显式指定 `chrome-headless-shell` 的绝对路径。

```bash
node "$KIT/tools/play.mjs"
```

先看测试结果。在新的浏览器上下文打开打印的玩家页，选择「关闭录制」并开始。点击游戏区域获取焦点，左右键移动，空格跳跃。观察左上角的 Jumps 和 Score。玩家页从开局运行，失败的测试步数和实际值见本轮报告。Ctrl+C 停止服务。改完重跑同一条命令。

调画面或手感时可运行 `node "$KIT/tools/play.mjs" --quick`。只录制内置的 5 步跳跃，无需 `tests/`，跳过重演与断言。交接前去掉 `--quick` 跑完整测试。若提示用例来自不同构建，等代码保存完再重跑。

## 从哪里改

- 入口固定为 `game/src/start.ts` 的 `start`。这里装配场景、HUD 和试玩绑定。场景与碰撞体在 `game/main.tscn`。
- 在 `game/src/Player.ts` 的 `advance` 中修改规则。例如把计算水平速度的乘数从 300 改成 360，重跑后验证同样按住右键时走得更远，跳跃仍正常。
- 将需要重演的状态放入 Store，同步更新初值和校验。用 `present` 或 HUD 显示状态。新增按键要同步声明操作、按键映射和原生输入。沿用已有控制器和录制协议。
- Godot 绑定采用 snake_case。查看 `$KIT/site/api/declarations/godot/index.d.ts` 核对方法。用下面的命令定位类型错误。类型通过后仍要试玩。

```bash
"$KIT/tools/node_modules/.bin/godotjs" check --project game \
  --release "$KIT/site/engine-release.json" --entry src/start.ts
```

## 验证和交接

保留 `tests/jump.json` 中的 jump 用例。把新规则作为同一清单中另一个有唯一名称的用例，沿用 `../game` 与 `src/start.ts`。第 0 步是初始状态。按下、保持和松开要分开验证。新增检查用 `/store/字段` 读取状态。验证成功路径和一条应被拒绝的路径。

若浏览器未找到，先检查 `BROWSER_EXECUTABLE`。若整包或引擎不匹配，重新核对压缩包的 SHA-256 并使用配套站点。录制或重演失败时保留本轮错误，修复后重新运行。避免在 `game/` 中写入录制、构建产物、符号链接或本机配置。

只交付 `game/`、`tests/` 和本文件。排除密钥、存档和临时文件。录制可能含完整源码和初始存档，反馈默认只写操作、预期及实际结果。

## 交接记录

交付时在此补充所用 Kit 压缩包的 SHA-256、新增玩法和操作、最近一次测试与试玩结果、复现方法以及已知问题。接手时先在新目录运行原版，再改代码。
