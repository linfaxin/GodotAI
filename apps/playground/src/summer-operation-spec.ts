/** Application-local Summer subset. Data only: execution validation stays in the adapter/SDK. */
export const SUMMER_REFERENCE = Object.freeze({
  version: '4.9.2',
  commit: '5d0bc70c6228a2f718485913449f20482434b47b',
  url: 'https://github.com/SummerEngine/summer/tree/5d0bc70c6228a2f718485913449f20482434b47b',
});

export const SUMMER_COMPATIBILITY = Object.freeze({input: 'subset' as const, semantics: 'partial' as const,
  payload: 'godotai-typed-v1' as const, summerNativeFixture: false as const});

export const SUMMER_TREE_LIMITS = Object.freeze({
  depth: Object.freeze({min: 1, max: 8, default: 3}),
  limit: Object.freeze({min: 1, max: 500, default: 500}),
});

export interface OperationParameter {
  readonly name: string;
  readonly description: string;
  readonly required?: boolean;
}
export interface SummerOperationSpec {
  readonly title: string;
  readonly description: string;
  readonly allowed: readonly string[];
  readonly unsupported: readonly string[];
  readonly parameters: readonly OperationParameter[];
  readonly limitations: readonly string[];
  readonly defaultInput: Readonly<Record<string, unknown>>;
}

function spec<const T extends SummerOperationSpec>(value: T): Readonly<T> {
  Object.freeze(value.allowed);
  Object.freeze(value.unsupported);
  value.parameters.forEach(Object.freeze);
  Object.freeze(value.parameters);
  Object.freeze(value.limitations);
  Object.freeze(value.defaultInput);
  return Object.freeze(value);
}

export const SUMMER_OPERATION_SPECS = Object.freeze({
  'engine.get_project_context': spec({
    title: '读取项目上下文', description: '读取当前编辑项目、编辑版本、引擎发布与预览环境。',
    allowed: ['include'], unsupported: ['settingsPrefix', 'settingsPrefixes'], defaultInput: {},
    parameters: [{name: 'include', description: '传入 ["capabilities"] 可查看操作清单和当前运行的就绪状态。'}],
    limitations: ['当前仅支持 capabilities 扩展。', 'activeRunId 可能属于之前的项目，请核对运行的项目和版本。'],
  }),
  'engine.get_diagnostics': spec({
    title: '读取检查、构建和退出诊断', description: '读取当前编辑版本的诊断记录，并追踪该次构建关联的运行。',
    allowed: ['includeAll'], unsupported: [], defaultInput: {},
    parameters: [{name: 'includeAll', description: '省略或 false。true 请求未裁剪结果，当前不支持。'}],
    limitations: ['只读现有记录。需要新结果时先执行 check 或 Play。', '缺少记录或未观测时无法判断错误数。',
      '运行诊断来自退出回执。运行中的 Worker 日志见 read_run_events。'],
  }),
  'engine.get_debugger_errors': spec({
    title: '读取运行错误', description: '按当前编辑版本和构建读取正在运行的脚本异常和已结算的致命错误。',
    allowed: ['max_errors', 'include_stack', 'include_warnings', 'raw'], unsupported: ['maxCharacters'],
    defaultInput: {},
    parameters: [
      {name: 'max_errors', description: '默认 50，支持 1–200 的整数。返回有界的最近诊断。'},
      {name: 'include_stack', description: '默认 false。为 true 时附原始堆栈。'},
      {name: 'include_warnings', description: '省略或 false。'},
      {name: 'raw', description: '省略或 false。'},
    ],
    limitations: ['实时脚本异常需要带诊断能力的 2D 或 Full Worker Direct 调试预览。旧候选在退出后报告首个绑定致命错误。',
      '可用的堆栈来自该次运行，可能指向生成的 JavaScript 文件。'],
  }),
  'engine.get_script_errors': spec({
    title: '检查指定脚本', description: '检查当前编辑版本，返回指定 TypeScript 脚本的诊断。',
    allowed: ['path'], unsupported: [], defaultInput: {path: 'res://src/Player.ts'},
    parameters: [{name: 'path', required: true, description: '项目内现有 .ts 或 .tsx 脚本的 res:// 路径。'}],
    limitations: ['使用整个项目的类型环境，仅返回目标脚本的诊断。', '可在启动游戏前检查，结果带有实际检查的编辑版本。'],
  }),
  'engine.read_file': spec({
    title: '读取项目脚本', description: '读取当前项目脚本的完整文本、SHA-256 和编辑版本。',
    allowed: ['path'], unsupported: ['offset', 'limit', 'unit', 'json_path', 'keys', 'keys_only'],
    defaultInput: {path: 'res://src/start.ts'},
    parameters: [{name: 'path', required: true, description: '项目中已有 .ts 或 .tsx 脚本的 res:// 路径。'}],
    limitations: ['只读取完整 UTF-8 脚本，上限 1000000 字节。用返回的散列和编辑版本保护后续覆盖。'],
  }),
  'engine.write_file': spec({
    title: '覆盖项目脚本', description: '按全文件 SHA-256、项目和版本校验后提交编辑。',
    allowed: ['path', 'content', 'expected_sha256', 'projectId', 'expectedEditorRevision'], unsupported: ['create_only'],
    defaultInput: {path: 'res://src/start.ts'},
    parameters: [
      {name: 'path', required: true, description: '同一次读取返回的 res:// 路径。'},
      {name: 'content', required: true, description: '要保存的完整 UTF-8 文本。'},
      {name: 'expected_sha256', required: true, description: 'engine.read_file 返回的完整文件散列。'},
      {name: 'projectId', required: true, description: 'GodotAI 扩展。读取返回的项目 ID。'},
      {name: 'expectedEditorRevision', required: true, description: 'GodotAI 扩展。读取返回的 editorRevision。'},
    ],
    limitations: ['只覆盖已有脚本，上限 1000000 字节。保存和后续检查遵循编辑工作台流程。'],
  }),
  'engine.recent_events': spec({
    title: '读取最近的生命周期事件', description: '读取页面事件流，并取得 Play 或 Stop 前的游标。',
    allowed: ['since', 'kinds', 'limit', 'stream_id'], unsupported: [],
    parameters: [
      {name: 'since', description: '仅返回序号大于 since 的事件。省略时读取尾部窗口。'},
      {name: 'kinds', description: '支持 play.started 和 play.stopped。'},
      {name: 'limit', description: '默认 50，上限 200。'},
      {name: 'stream_id', description: 'GodotAI 扩展。与上次回执的 next_seq 成对使用。'},
    ], defaultInput: {},
    limitations: ['游标以页面为单位，刷新后重新获取。gap 表示部分历史已淘汰。'],
  }),
  'engine.wait_for_event': spec({
    title: '等待生命周期事件', description: '从指定游标等待启动或退出事件。',
    allowed: ['since', 'kinds', 'timeout_seconds', 'max_events', 'stream_id'], unsupported: ['match'],
    parameters: [
      {name: 'since', description: '优先使用操作前取得的 next_seq。省略时等待新事件。'},
      {name: 'kinds', description: '支持 play.started 和 play.stopped。'},
      {name: 'timeout_seconds', description: '默认 30 秒，限制在 1–120 秒。'},
      {name: 'max_events', description: '默认 20，上限 500。'},
      {name: 'stream_id', description: 'GodotAI 扩展。与上次回执的 next_seq 成对使用。'},
    ], defaultInput: {kinds: ['play.started']},
    limitations: ['事件命中后核对 attemptId 或 Worker 身份。超时和取消只结束等待。'],
  }),
  'engine.play': spec({
    title: '构建并启动游戏', description: '捕获当前编辑版本并开始构建；接纳后返回 attemptId。',
    allowed: ['instance'], unsupported: ['scene', 'mode', 'focus', 'deterministic', 'seed', 'fixed_fps', 'time_scale', 'speed', 'players', 'spectators', 'queue'],
    parameters: [{name: 'instance', description: '省略或 main；仅支持主运行。'}], defaultInput: {},
    limitations: ['done 仅表示已接纳，data.state 为 pending；继续查询或显式等待该 attempt。',
      '使用冻结的编辑版本构建；构建失败保留旧运行，与 Summer 从已保存文件先停再启动的语义不同。'],
  }),
  'engine.stop': spec({
    title: '停止捕获的游戏运行', description: '取消接纳时捕获的 pending attempt，并请求停止其运行与当前 main run。',
    allowed: ['instance'], unsupported: [],
    parameters: [{name: 'instance', description: '省略或 main；仅支持主运行。'}], defaultInput: {},
    limitations: ['目标是页面当时的主运行，可能属于之前的编辑项目。', '返回停止接纳与各 run 的回执；需要后续退出事实才能确认结束。'],
  }),
  'engine.is_running': spec({
    title: '查询主运行状态', description: '查询接纳时捕获的 main run 是否实际处于 running。',
    allowed: [], unsupported: [], parameters: [], defaultInput: {},
    limitations: ['不接受 instance。', 'playing 不证明本次 play 已完成，也不证明属性、输入与截图能力已就绪。'],
  }),
  'engine.get_runtime_tree': spec({
    title: '读取运行时节点树', description: '读取运行中的实际节点，返回绝对路径、实例 ID 与截断事实。',
    allowed: ['path', 'depth', 'limit'], unsupported: ['maxCharacters'],
    parameters: [
      {name: 'path', description: '可选绝对节点路径；省略时从实际 SceneTree 根开始。'},
      {name: 'depth', description: `整数 ${SUMMER_TREE_LIMITS.depth.min}–${SUMMER_TREE_LIMITS.depth.max}，默认 ${SUMMER_TREE_LIMITS.depth.default}。`},
      {name: 'limit', description: `整数 ${SUMMER_TREE_LIMITS.limit.min}–${SUMMER_TREE_LIMITS.limit.max}，默认 ${SUMMER_TREE_LIMITS.limit.default}。`},
    ], defaultInput: {depth: SUMMER_TREE_LIMITS.depth.default, limit: SUMMER_TREE_LIMITS.limit.default},
    limitations: ['不支持 maxCharacters；返回 GodotAI 平面节点列表及运行身份。'],
  }),
  'engine.inspect_runtime_node': spec({
    title: '检查运行时节点', description: '读取实际节点的 position、rotation 与 visible 原生属性。',
    allowed: ['path'], unsupported: ['maxCharacters'],
    parameters: [{name: 'path', description: '从实际运行树取得的绝对节点路径。', required: true}], defaultInput: {},
    limitations: ['固定读取三项原生属性；不支持 properties 或 instance，不读取 health 等脚本 getter。'],
  }),
  'engine.runtime_set': spec({
    title: '修改运行时属性', description: '修改实际运行对象并报告原生写入阶段、独立 readback 与运行身份。',
    allowed: ['path', 'property', 'value', 'instance'], unsupported: ['field'],
    parameters: [
      {name: 'path', description: '从实际运行树取得的绝对节点路径。', required: true},
      {name: 'property', description: '支持的脚本导出标量或 Node2D.position；script 与 owner 拒绝。', required: true},
      {name: 'value', description: 'JSON boolean/number/string；position 使用 "Vector2(192, 256)" 字符串。', required: true},
      {name: 'instance', description: '省略或 main；不支持其它实例。'},
    ], defaultInput: {property: 'position', value: 'Vector2(192, 256)'},
    limitations: ['脚本导出仅支持 bool/int/float/string；原生写入仅 Node2D.position。',
      '不支持 field、Vector3、Color；不接受 runId 或 expectedInstanceId。',
      '按提交时的当前运行重新解析 path；不保证跨调用固定同一节点实例。未确认写入不可自动重试。'],
  }),
  'engine.runtime_call': spec({
    title: '调用公开玩法方法', description: '发现登记的脚本方法并在已绑定的运行中调用一次。',
    allowed: ['path', 'method', 'args', 'instance'], unsupported: [],
    parameters: [
      {name: 'path', required: true, description: '从实际运行树取得的绝对节点路径。'},
      {name: 'method', required: true, description: '类明确登记的方法名称。'},
      {name: 'args', description: '按登记签名提供至多八个标量，省略时使用空数组。'},
      {name: 'instance', description: '省略或 main。'},
    ],
    defaultInput: {args: []},
    limitations: ['只支持明确登记的同步标量签名。', '超时或取消可能留下未确认结果，请先独立观察。'],
  }),
  'engine.game_input': spec({
    title: '按物理帧输入', description: '为主运行安排一对输入边沿、一次自动释放的动作或一次鼠标点击。',
    allowed: ['action', 'instance', 'clock', 'wait', 'events'],
    unsupported: ['include_motion', 'save_as', 'recording', 'seed'],
    parameters: [
      {name: 'action', required: true, description: 'script'},
      {name: 'instance', description: '省略或 main。'},
      {name: 'clock', description: 'frame，对应原生物理帧。'},
      {name: 'wait', description: '省略或 true，等待释放迭代结束。'},
      {name: 'events', required: true, description: '动作或按键边沿对、单条 action（hold_ms: 50）或一条 mouse_click。偏移最大 120。'},
    ],
    defaultInput: {action: 'script', events: [
      {type: 'action', action: 'move_right', pressed: true, at_frame: 0},
      {type: 'action', action: 'move_right', pressed: false, at_frame: 4},
    ]},
    limitations: ['Full/debug Chromium Worker Direct。键鼠要求模板提供设备输入能力。',
      'hold_ms: 50 需要运行报告 holdMilliseconds 能力、60 Hz 物理帧率和 1× 时间倍率。原生释放在按下后三个物理帧。',
      '点击使用未缩放的游戏画布像素，可传 geometry_epoch 绑定探测尺寸。使用 game_probe 验证玩法结果。'],
  }),
  'engine.game_probe': spec({
    title: '探测游戏帧', description: '读取一次正常渲染提交的节点状态和 PNG，或单独读取迭代结束时的状态。',
    allowed: ['instance', 'tree', 'props', 'screenshot', 'max_dim'], unsupported: [],
    parameters: [
      {name: 'instance', description: '省略或 main。'},
      {name: 'tree', description: '可选子树 {path?, depth?, limit?}。'},
      {name: 'props', description: '最多 16 个绝对路径:属性名，支持 position、rotation、visible。'},
      {name: 'screenshot', description: '默认 true。false 只读取状态。'},
      {name: 'max_dim', description: '图像最长边 16–1024 像素，默认 1024。'},
    ],
    defaultInput: {screenshot: true},
    limitations: ['需要匹配的 Full/debug Worker Direct 预览。'],
  }),
  'engine.screenshot': spec({
    title: '截取游戏画面', description: '等待当前运行的新渲染提交，返回实际 PNG 字节与画面身份。',
    allowed: ['target'], unsupported: ['scenePath', 'framing', 'bookmark_name', 'size', 'nodePath', 'camera_path', 'camera_position', 'camera_look_at', 'fov', 'marks', 'max_marks', 'compare_previous', 'update_previous'],
    parameters: [{name: 'target', description: '必须显式填写 game。', required: true}], defaultInput: {target: 'game'},
    limitations: ['仅支持游戏画面，不支持 viewport/scene/camera/size 等参数。', '截图与属性采样分别计数，不代表同帧状态快照。'],
  }),
});

export type SummerOperation = keyof typeof SUMMER_OPERATION_SPECS;
