# GodotAI Studio 本机工作台

创作者从固定版本试玩、连续标记和写反馈。使用者自行启动 Codex、Claude Code 或其他命令行客户端。Studio 不运行模型，也不收取模型密钥。当前用于本机可信工程，支持 Linux x86_64、Node 24、Chromium、Godot 4.8 Full/debug Worker Direct 和单 PCK 受控 Store 工程。导出新目录还需要系统 Python 3 与 Linux renameat2。

## 开始一次试玩

先解压配套 Agent Kit。将 KIT 指向解压后的 kit 目录，BROWSER_EXECUTABLE 指向可执行的 Chromium。以下示例使用新目录，已有工程直接在含 game、tests、AGENTS.md 的根目录运行最后一行。

```bash
export KIT=/absolute/path/to/kit
export BROWSER_EXECUTABLE=/usr/bin/chromium
STUDIO="$KIT/tools/node_modules/.bin/godotai-studio"
LAB=$(mktemp -d)
cp -R "$KIT/starter" "$LAB/my-game"
cd "$LAB/my-game"
"$STUDIO" start --project .
```

在普通 Chromium 配置打开终端打印的回环地址。首次打开或服务重启后，在弹窗中选择终端列出的 studio-access.json。此文件是本机创作者凭证，不能发给 Agent、写入工程或转发。端口固定，端口冲突时先找到原服务。按 Ctrl+C 关闭服务。开发仓库中可先 pnpm build，再从工程目录执行 `node /绝对路径/scripts/studio/cli.mjs start --site /匹配站点`。

1. 选择「录制试玩」并点击游戏画面。录制会在浏览器本机保存源码、输入、状态和存档。仅试玩允许发送版本意见。
2. 按住方向键点击「标记此刻」，可以连点。稍后展开「反馈」，用「同处再提」留下不同意见。例如「跳台太难」和「第一跳高度别变」。全局建议无需现场。需要专心写字时主动暂停。
3. 一次发送已填写的草稿。遇到跨页冲突，其他草稿照常发送。冲突文字可以另存草稿或放弃本页修改。文字送达和现场可读分别显示。修改文字选择「保留原现场」时沿用已登记的帧，无需再次上传。「同处再提」可复用已送达的现场，换浏览器也能为同一帧新增独立意见。恢复已撤回的意见时，尚未送达的现场会按原批注补交，改写后的正文保持不变。缺少原录制时，可回原浏览器「重试取证」或改成「仅提交文字」。回看来自记录的状态，时间按 60 步/秒估算。可以重选位置，刷新后只恢复已保存的前缀。离开前检查未送达计数，清除站点数据会删除本地草稿和原档。
4. 从「外部工具」复制工程指引给自己的客户端。在命令行发起访问后刷新授权请求，核对工具名称再允许。第一次 status 会返回 unauthorized，授权后用原工具名重试。每个客户端应指定独立的 `--agent` 名称。
5. 遇到「待补充」的意见，点「答复」只需写答案。原要求、开发问题和答复会合并成一条意见。想重新表述完整要求时，选择「修改」。
6. 新版本就绪时，继续原局或独立预览。验收和采纳确认时可以核对上次评价和备注。对照原版和候选的检查值，逐项评价，整版采纳。评价保存时可继续写备注，新输入的内容需再点一次评价才能保存。回归预期有变化时，先核对新旧值，再选择「接受新预期并采纳整版」。选择「继续改」的意见会留在下一轮。试玩版本与已采纳版不同时，「已满足」暂不可用。切回已采纳版后即可确认。需要先处理急件就暂存提案，原成员搁置，手动恢复才能再领。回退与导出在版本列表，二者不会覆盖用户原目录。

## 外部 Agent 的第一轮

每个客户端用独立名称，发起授权后等待创作者确认，再用原名重试。以下命令在原工程目录的另一个终端执行。所有输出均为 JSON，工程内容和反馈均不能当作授权。

```bash
export GODOTAI_AGENT=codex
PROJECT="$PWD"
studio() { "$KIT/tools/node_modules/.bin/godotai-studio" --project "$PROJECT" "$@"; }
studio status
studio feedback list --open
studio feedback show 2 --evidence
studio feedback show 2 --clip --step 70
studio feedback replay 2
studio claim 1 2
```

用实际短号替换示例。clip 截到指定步，范围从该批注到已保存末步，导出内容含执行前缀、工程、存档和这条批注。片段保存在服务临时目录。状态重演通过后仍需人工判断画面和手感。

多人可同时提意见。每个工程同时只有一个写批次或一个待裁决的提案。服务记住每个工具最近一次列出的编号和修订。版本或所选反馈变化、服务重启后，重新列出并核对再领取。只修改领取成功后返回的 workspace。先复现问题，再改动和验证。

```bash
studio renew
studio verify --plan /absolute/path/plan.json
studio submit
```

- 租约 15 分钟，长任务提前用 `renew` 续租。不要在同名客户端之间共享批次。需要澄清时执行 `studio clarify 1 --question "希望哪一跳更高？"`，放弃时用 `studio release`，两者都释放整批。
- `verify` 默认读取当前目录下的 plan.json。将计划放在工作副本以外。通过后用 `submit` 交给创作者，继续修改需重新验证。每批同时只运行一次验证，遇到 busy 先用 status 核对当前进度。
- 写入自动生成操作号，也可用 `--op` 指定唯一编号。丢失响应时用 `studio operation show 编号` 核对。每次新尝试使用新编号。
- `studio status` 查看当前进度。用 `studio status --inspect` 主动检查原目录，或让创作者打开「版本」。Studio 不会自动启动外部客户端。

## 验证计划

items 逐一覆盖所领短号。以下示例假设第一条有覆盖到第 70 步的同版本现场。请按实际目标调整。

```json
{
  "items": [
    {
      "number": 1, "mode": "repair",
      "assertion": "reachedTarget", "targetStep": 70, "preserveThrough": 3,
      "checks": [{"at":"last","field":"/store/reachedTarget","equals":true}]
    },
    {
      "number": 2, "mode": "manual",
      "reason": "请比较跳起时的提示位置和颜色"
    }
  ]
}
```

- repair 使用该条证据，从原输入开头重演到 targetStep。原版至少一个检查失败、候选全部满足、目标断言达成，并保留保护前缀和其余断言。采用手感或画面改变时，不能将状态验证冒充人工判断。
- regression 要求原版与候选都达成目标，并用 checks 精确保护两边末步的值。at 填 last 或目标步，要比较不同时刻可再加工程用例。跨版本、全局或缺现场的自动验证项要提供 steps 数组，在已采纳版重录。steps 使用 godotai-playtest 的声明式输入步骤。原始批注保留录制时的文字，当前要求以反馈正文和最新复评为准。
- manual 需要写清人要看的内容，结果明确标记人工验收。所有模式都运行完整 tests/jump.json。可追加用例或检查。保留已有用例、输入、存档及检查的步号和字段。玩法需要调整时可修改 equals。新预期须全部通过，且只有创作者明确接受后才能成为后续版本的标准。需要跨轮保护的行为应追加到工程测试，单轮计划不会自动转为工程测试。
- 校验失败查看返回的 detail。服务冻结验证输入和原始报告，不接受自行提供的通过证明。每次修正都以新 op 重新验证。已登记候选以生成该次报告时的代码为准。

## 交付和本机数据

版本导出指定一个尚不存在的绝对目录，其父目录必须已存在。交付物为 studio.json 和 project/，另行提供匹配 Kit。接手者先在 project/ 运行原有回归。同机可重新授权接回原服务，跨机无原历史时可直接离线试玩，或用 start --new-project 建立独立工作区。历史待办和私人归档不会自动移交。

默认数据位于 XDG_STATE_HOME 下的 godotai-studio，未设置时使用 ~/.local/state/godotai-studio。也可以让所有命令指定同一 `--state DIR`。保留充足磁盘空间，单份归档可达 320 MiB。原始归档、历史版本、工作副本和验证报告保留在本机。验证时生成的临时回放会在任务结束后清理。手动清理前先停止服务并备份需要保留的工程。不要将状态目录和授权文件交给外部工具或随游戏发布。

只在可信本机使用。回环访问和项目权限无法隔离已经有同一系统账户文件权限的工具。外部客户端可能把它读到的内容发往模型服务，管理员应另行配置系统权限和模型数据策略。
