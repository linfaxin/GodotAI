// Installed after the fixture has parked at a verified checkpoint. Observe existing messages
// without holding a frame, changing the Worker queue or starting a second solver.
export function observeTakeover(cut) {
  const now = () => performance.timeOrigin + performance.now();
  const sample = globalThis.playtestTakeoverTiming = { cut };
  document.querySelector('#playtest-takeover').addEventListener('pointerup', () => {
    sample.released = now();
  }, { once:true, capture:true });
  const status = document.querySelector('#playtest-status');
  const observer = new MutationObserver(() => {
    if (!status.textContent.includes('分支已就绪')) return;
    sample.ready = now();
    observer.disconnect();
  });
  observer.observe(status, {childList:true, characterData:true, subtree:true});

  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function(message, ...args) {
    if (message?.op === 'fork-and-append-first' && message.cut === cut) {
      sample.firstWrite ??= now();
      sample.requests = (sample.requests ?? 0) + 1;
      const ack = event => {
        const receipt = event.data;
        if (receipt?.id !== message.id || receipt.progress !== undefined) return;
        this.removeEventListener('message', ack);
        if (receipt.error) return;
        sample.committed ??= now();
        sample.branch = receipt.value?.path;
        sample.through = receipt.value?.through;
        Worker.prototype.postMessage = post;
      };
      this.addEventListener('message', ack);
    }
    return post.call(this, message, ...args);
  };
}

// Both keyboard input and frame publication happen in the embedded preview. Observe the
// frame before it crosses to the editor, which may immediately persist it. timeOrigin
// converts both monotonic clocks to a common time base without Playwright IPC delays.
export function observePreviewTakeover(canvas, cut) {
  const now = () => performance.timeOrigin + performance.now();
  const sample = globalThis.playtestPreviewTiming = {};
  canvas.ownerDocument.defaultView.addEventListener('keydown', event => {
    if (event.code === 'Space' && !event.repeat) sample.input ??= now();
  }, { capture:true });
  const send = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function(message, ...args) {
    if (message?.type === 'project' && message.data?.channel === 'godotai.playtest/1') {
      const { kind, command, captureId, frame } = message.data;
      if (kind === 'ack' && command === 'takeover') {
        sample.captureId = captureId;
        sample.runId = message.runId;
      }
      if (kind === 'frame' && frame?.step === cut + 1 && message.runId === sample.runId) {
        sample.effective = now();
        sample.step = frame.step;
        sample.count = frame.store.count;
        MessagePort.prototype.postMessage = send;
      }
    }
    return send.call(this, message, ...args);
  };
}

export function takeoverDurations(sample) {
  const { released, ready, input, effective, firstWrite, committed } = sample;
  if (![released, ready, input, effective, firstWrite, committed].every(Number.isFinite)
    || !(released <= ready && ready <= input && input <= effective && effective <= firstWrite && firstWrite <= committed)
    || !sample.runId || !Number.isSafeInteger(sample.captureId) || sample.captureId <= 0
    || !Number.isSafeInteger(sample.cut) || sample.cut < 1 || sample.step !== sample.cut + 1
    || !sample.branch || sample.through !== sample.step || sample.count !== 2 || sample.requests !== 1)
    throw Error('Invalid checkpoint takeover sample ' + JSON.stringify(sample));
  return { releaseToReadyMs:ready - released, inputToEffectMs:effective - input, effectToReceiptMs:committed - effective };
}
