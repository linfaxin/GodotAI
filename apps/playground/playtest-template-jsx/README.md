# JSX 移动与计分

打开 `src/App.tsx`。用左右方向键或 A/D 移动方块，按空格键加一分。要录制时，在 Chromium 的 Full/debug Direct 工作台打开「试玩归档」，先开始录制再按键。停止后可以导出归档，重新打开并从起点重演。

普通预览和工作台录制都会停在第 0 步，直到你首次按下 `actions` 中绑定的键。此后每个物理步都会调用 `tick`，松开按键后也会继续。

试着只改 `src/App.tsx`。

- 在 `tick` 把速度 300 改为 360。
- 把 `add` 改为 `['Space', 'KeyJ']`。两个键按住只算一次，全部松开再按才加下一分。
- 把 `scored` 的条件改成 `s.score >= 2`。

`createGameStore` 提供只读的 `useStore` 和传给 `renderGame` 的 `bindStore`。在 JSX 中读取画面需要的数据。用 `onInput` 处理有序按放，用 `tick` 按秒更新持续移动。两个回调内都可以用 `read()` 读暂存状态、用 `commitChange` 同步修改。纯输入帧不推进模拟时间。

模板支持 ArrowLeft、ArrowRight、KeyA、KeyD、KeyJ 和 Space。初始状态使用普通数据。含布尔值或空数组时，可以显式写 `type State = { done: boolean, items: number[] }` 和 `createGameStore<State>({ done: false, items: [] })`。状态结构改变时更新 `stateVersion`。

断言每次都要返回布尔值。模板支持从初始状态重演，未提供检查点接管和任意帧只读浏览。
