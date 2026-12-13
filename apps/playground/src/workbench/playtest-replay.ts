import { MAX_PLAYTEST_EXCERPT_BYTES, playtestExcerptJSON, type PlaytestRangeExcerpt } from '@godot-js/engine/playtest/archive';
import { createViewTimeline, lastDueStep, viewTimeMs } from './playtest-view-timeline.ts';

export interface PlaytestReplayImage {
  step: number;
  runId: string;
  iteration: number;
  renderSerial: number;
  properties: unknown;
  width: number;
  height: number;
  png: ArrayBuffer;
}

const style = `
:root{color-scheme:light dark;font:16px/1.55 system-ui,sans-serif}
body{margin:0 auto;max-width:68rem;padding:1.25rem}
h1{font-size:1.6rem;margin:0 0 .25rem} h2{font-size:1.1rem;margin:0 0 .5rem}
p{margin:.25rem 0 .75rem} #feedback{white-space:pre-wrap;overflow-wrap:anywhere;font-size:1.125rem}
header p,figcaption,summary{overflow-wrap:anywhere}
section,details{border:1px solid GrayText;border-radius:.5rem;padding:.75rem;margin:.75rem 0}
.controls{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}
button,select{font:inherit;padding:.35rem .65rem} input[type=range]{width:100%;margin:.5rem 0}
figure{margin:0} img{max-width:100%;height:auto;border-radius:.25rem}
pre{font: .875rem/1.45 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:.2rem 0}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr));gap:.75rem}
.grid section{margin:0} dl{display:grid;grid-template-columns:auto 1fr;gap:.25rem .75rem}
dd{margin:0;overflow-wrap:anywhere} [hidden]{display:none!important}
`;

// Keep the player independent of the editor, SQLite and the game runtime.
const player = String.raw`
(() => {
  const timeMs = ${viewTimeMs};
  const lastDue = ${lastDueStep};
  const createTimeline = ${createViewTimeline};
  const el = id => document.getElementById(id);
  try {
    const clip = JSON.parse(el('record').textContent);
    const { first, last, anchor, tickRate } = clip.range;
    if (clip.version !== 1 || ![first, last, anchor, tickRate].every(Number.isSafeInteger)
      || first < 0 || last < first || anchor < first || anchor > last || tickRate < 1
      || clip.frames.length !== last - Math.max(first, 1) + 1
      || clip.frames.some((frame, index) => frame.step !== Math.max(first, 1) + index)) {
      throw new Error('回放数据格式无效');
    }
    el('location').textContent = clip.timeline.path + ' · 第 ' + first + '–' + last + ' 步';
    if (clip.feedback) {
      el('feedback-panel').hidden = false;
      el('feedback').textContent = clip.feedback.text;
      el('feedback-location').textContent = '第 ' + anchor + ' 步 · 反馈来源 ' + clip.feedback.ownerPath + ' · 记录 ' + clip.feedback.id;
    }
    el('build').textContent = clip.build.buildKey;
    el('artifact').textContent = clip.build.artifactId;
    el('release').textContent = clip.build.releaseId;
    el('recording').textContent = clip.originalRunId;
    el('record-status').textContent = clip.timeline.state === 'complete'
      ? '录制已结束 · 已保存至第 ' + clip.timeline.committedThrough + ' 步'
      : '录制未完整结束 · 已保存至第 ' + clip.timeline.committedThrough + ' 步 · ' + clip.timeline.state;
    const slider = el('step-slider');
    slider.min = first;
    slider.max = last;
    let step = anchor;
    const show = (id, value) => { el(id).textContent = value === undefined ? '—' : JSON.stringify(value, null, 2); };
    const simulationTimeAt = step => {
      if (step === 0) return 0;
      const frame = clip.frames[step - Math.max(first, 1)];
      return timeMs(frame, tickRate);
    };
    function render(next) {
      step = next;
      slider.value = step;
      el('step-number').textContent = step === 0 ? '初始状态 · 第 0 步' : '第 ' + step + ' 步';
      const seconds = at => ((simulationTimeAt(at) - simulationTimeAt(first)) / 1000).toFixed(3);
      el('time').textContent = seconds(step) + ' / ' + seconds(last) + ' 秒';
      el('previous').disabled = step === first;
      el('next').disabled = step === last;
      const frame = step === 0 ? clip.baseline : clip.frames[step - Math.max(first, 1)];
      el('frame-owner').textContent = step === 0 ? '原录制的初始状态' : '记录来源 ' + frame.ownerPath;
      show('input', step === 0 ? undefined : { events: frame.input, held: frame.held });
      show('store', frame.store);
      show('native', frame.native);
      show('assertions', frame.assertions);
      show('clock', frame.clock);
      const image = clip.image?.step === step ? clip.image : undefined;
      el('screen').hidden = !image;
      el('no-screen').hidden = !!image;
      if (image) {
        el('png').src = 'data:image/png;base64,' + image.base64;
        el('screen-caption').textContent = '第 ' + step + ' 步停驻后采集 · 渲染 ' + image.renderSerial;
        show('probe', { runId: image.runId, iteration: image.iteration, renderSerial: image.renderSerial, properties: image.properties });
        el('probe-details').hidden = false;
      } else {
        el('png').removeAttribute('src');
        el('probe-details').hidden = true;
      }
    }
    let playing = false;
    const timeline = createTimeline({
      first, last, tickRate,
      dueStep: (from, due) => lastDue(from, last, due, simulationTimeAt),
      draw: async ({step}) => {
        render(step);
        return {step, timeMs: simulationTimeAt(step)};
      },
      changed(state) {
        playing = state.playing;
        el('play').textContent = playing ? '暂停' : '播放';
        if (state.status === 'failed') el('notice').textContent = '无法显示所选帧。';
      },
    });
    function navigate() {
      const fragment = location.hash;
      const match = /^#step=(\d+)$/.exec(fragment);
      const requested = match ? Number(match[1]) : anchor;
      const valid = !fragment || !!match && Number.isSafeInteger(requested) && requested >= first && requested <= last;
      if (!valid) {
        timeline.pause();
        el('notice').textContent = '此步不在导出范围，请重新选择位置。';
        return;
      }
      el('notice').textContent = '';
      timeline.seek(requested);
    }
    el('previous').onclick = () => timeline.step(-1);
    el('next').onclick = () => timeline.step(1);
    el('feedback-step').onclick = () => timeline.seek(anchor);
    slider.oninput = () => timeline.seek(Number(slider.value));
    el('stop').onclick = () => timeline.stop();
    el('rate').onchange = () => timeline.setRate(Number(el('rate').value));
    el('play').disabled = first === last;
    el('play').onclick = () => playing ? timeline.pause() : timeline.play();
    window.addEventListener('hashchange', navigate);
    navigate();
    el('viewer').hidden = false;
  } catch {
    el('notice').textContent = '无法读取此回放文件。';
  }
})();
`;

function pngBase64(image: PlaytestReplayImage) {
  const bytes = new Uint8Array(image.png);
  const header = new DataView(image.png);
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 33 || !signature.every((byte, index) => byte === bytes[index])
    || header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452
    || header.getUint32(16) !== image.width || header.getUint32(20) !== image.height
    || ![image.width, image.height].every(size => size > 0 && size <= 960)) throw Error('截图不是有效的 PNG');
  if (bytes.length > MAX_PLAYTEST_EXCERPT_BYTES * 3 / 4) throw Error('截图超出回放文件容量');
  let binary = '';
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return btoa(binary);
}

export async function createPlaytestReplayHtml(clip: PlaytestRangeExcerpt, image?: PlaytestReplayImage): Promise<Blob> {
  if (image && image.step !== clip.range.anchor) throw Error('截图与导出反馈位置不匹配');
  const payload = image
    ? { ...clip, image: { step: image.step, runId: image.runId, iteration: image.iteration, renderSerial: image.renderSerial,
      properties: image.properties, base64: pngBase64(image) } }
    : clip;
  const digest = async (content: string) => btoa(String.fromCharCode(...new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content)),
  )));
  const [scriptHash, styleHash] = await Promise.all([digest(player), digest(style)]);
  const html = new Blob([`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'sha256-${styleHash}'; img-src data:; base-uri 'none'; form-action 'none'">
<link rel="icon" href="data:,">
<title>GodotAI 试玩回放</title>
<style>${style}</style>
</head>
<body>
<header><h1>GodotAI 试玩回放</h1><p id="location"></p></header>
<p id="notice" role="status"></p>
<main id="viewer" hidden>
  <section id="feedback-panel" hidden><h2>反馈</h2><p id="feedback"></p><p id="feedback-location"></p><button id="feedback-step">回到反馈</button></section>
  <section aria-label="时间线">
    <div class="controls"><button id="previous">上一步</button><button id="play">播放</button><button id="next">下一步</button>
    <button id="stop" title="停止并回到可见起点">停止</button><select id="rate" aria-label="播放速度">
      <option value="0">0×</option><option value="0.25">0.25×</option><option value="0.5">0.5×</option><option value="1" selected>1×</option>
      <option value="2">2×</option><option value="4">4×</option><option value="5">5×</option>
    </select>
    <output id="step-number" for="step-slider"></output><output id="time" for="step-slider"></output></div>
    <input type="range" id="step-slider" aria-label="逻辑步">
    <p id="frame-owner"></p>
    <figure id="screen" hidden><img id="png" alt="反馈步截图"><figcaption id="screen-caption"></figcaption></figure>
    <p id="no-screen">此步没有截图</p>
  </section>
  <div class="grid">
    <section><h2>输入与按键</h2><pre id="input"></pre></section>
    <section><h2>玩法状态</h2><pre id="store"></pre></section>
    <section><h2>原生状态（项目采集）</h2><pre id="native"></pre></section>
    <section><h2>玩法断言</h2><pre id="assertions"></pre></section>
  </div>
  <details id="probe-details" hidden><summary>截图时的原生属性</summary><pre id="probe"></pre></details>
  <details><summary>构建与记录</summary><p id="record-status"></p><dl><dt>构建</dt><dd id="build"></dd><dt>产物</dt><dd id="artifact"></dd>
  <dt>引擎</dt><dd id="release"></dd><dt>原录制</dt><dd id="recording"></dd></dl><pre id="clock"></pre></details>
</main>
<script type="application/json" id="record">`, playtestExcerptJSON(payload), `</script>
<script>${player}</script>
</body>
</html>`], { type: 'text/html;charset=utf-8' });
  if (html.size > MAX_PLAYTEST_EXCERPT_BYTES) throw Error('回放 HTML 超过 8 MiB，请缩短区间或去掉图片');
  return html;
}
