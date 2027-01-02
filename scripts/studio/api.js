import {grantFor,captureNotes} from './capture.mjs';
// Only the creator origin can read this session. Never give game frames a URL token or a cookie.
let pairing;
const storageKey = 'godotai.studio.session';
async function session(signal) {
  const cached = sessionStorage.getItem(storageKey);
  if (cached) {
    const current=JSON.parse(cached);
    let live;
    try { live=await (await fetch('/instance',{cache:'no-store',redirect:'error',signal})).json(); }
    catch { signal?.throwIfAborted(); throw Object.assign(Error('本机服务未连接'),{code:'unavailable'}); }
    if (live.instance===current.instance && current.origin===location.origin) return current;
    sessionStorage.removeItem(storageKey);
  }
  if (pairing) return pairing;
  pairing = new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.style.padding='28px';
    dialog.innerHTML = '<h2>连接本机工程</h2><p>请选取启动终端中列出的 studio-access.json 文件。在文件选择器按 Ctrl+L 可粘贴完整路径。它只用于授权此标签页，切勿分享。</p><input id="studio-access" aria-label="选择授权文件" type="file" accept=".json"><p role="alert"></p>';
    document.body.append(dialog);
    dialog.addEventListener('cancel', e=>e.preventDefault());
    dialog.querySelector('input').onchange = async event => {
      try {
        const file = event.target.files[0];
        if (!file) return;
        let info;
        try { info = JSON.parse(await file.text()); } catch {}
        if (!info?.token || !info.origin || !info.instance)
          throw Error('文件为空或格式不对，请重新选择本次启动的 studio-access.json。');
        const probe = await (await fetch('/instance',{cache:'no-store'})).json();
        if (info.origin !== location.origin || info.instance !== probe.instance)
          throw Error('授权文件不匹配。请核对本次启动的工程和地址。');
        sessionStorage.setItem(storageKey,JSON.stringify(info));
        dialog.close();
        dialog.remove();
        resolve(info);
      } catch(error) {
        dialog.querySelector('[role=alert]').textContent=error.message;
        event.target.value='';
      }
    };
    dialog.showModal();
  }).finally(()=>{pairing=null;});
  return pairing;
}
async function post(endpoint,body,signal) {
  const current = await session(signal);
  let reply;
  try {
    reply = await fetch(endpoint,{method:'POST',headers:{'X-Studio-Session':current.token},
      body,signal,credentials:'omit',redirect:'error',cache:'no-store'});
  } catch { signal?.throwIfAborted(); throw Object.assign(Error('本机服务未连接'),{code:'unavailable'}); }
  if (reply.status===401) {
    sessionStorage.removeItem(storageKey);
    throw Object.assign(Error('请重新连接本机服务'),{code:'unavailable'});
  }
  if (reply.ok && endpoint==='/replay') return new File([await reply.blob()],'delivered.godotrecord');
  const data = await reply.json();
  if (!reply.ok) throw Object.assign(Error(data.message),data);
  return data;
}
export const call = (q,signal) => post('/call',JSON.stringify(q),signal);
export const playerBase = async (versionId,signal) => (await call({kind:'player',versionId},signal)).base;
export const bindCapture=runtime=>grantFor(runtime,call);
export function upload(file,notes,grant) {
  const header = new TextEncoder().encode(JSON.stringify(captureNotes(notes,grant)));
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0,header.length);
  return post('/archive',new Blob([len,header,file]));
}
export const fetchReplay=({feedbackId,revisionId},signal)=>post('/replay',JSON.stringify({feedbackId,revisionId}),signal);
