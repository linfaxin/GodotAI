export const $ = id => document.getElementById(id)
export const el = (tag, className, ...children) => {
  const node=document.createElement(tag)
  if (className) node.className=className
  node.append(...children.filter(v=>v!=null))
  return node
}
export const row = (...children)=>el('div','row',...children)
export const para = (text,cls)=>el('p',cls,text)
export const note = text=>para(text,'quiet')
export function details(title, value) {
  return el('details',null,el('summary',null,title),el('pre',null,
    typeof value==='string'?value:JSON.stringify(value,null,2)))
}
export function textArea(content='',placeholder='补充意见') {
  const box=el('textarea')
  box.placeholder=placeholder
  box.setAttribute('aria-label',placeholder)
  box.value=content
  box.maxLength=2048
  return box
}
const messages={
  stale_feedback:'这条意见已变化，请重新核对。',
  stale_review:'另一页已经修改评价或提案，请重新核对。',
  stale_base:'已采纳版本发生变化，请重新查看版本记录。',
  impact_changed:'这项操作影响的批次或评价已变化，请重新确认。',
  unavailable:'暂时无法连接项目服务。',
  busy:'另一项任务正在运行，请稍后再试。',
  op_conflict:'操作编号与已保存内容不符，请保留本机内容并核对。',
  invalid_anchor:'该位置无法使用，请重新选择。',
  denied:'没有访问权限，请重新授权。',
}
export function explain(error) { return messages[error?.code] || error?.message || String(error) }
let toastTimer
export function toast(message) {
  clearTimeout(toastTimer)
  $('toast').textContent=message
  $('toast').hidden=false
  toastTimer=setTimeout(()=>$('toast').hidden=true,3200)
}
export function problem(error) {
  const message=explain(error)
  if (!$('modal').open) {toast(message);return}
  $('actionError').hidden=false
  $('actionError').textContent=message
}
export function bind(button,handler) {
  button.onclick = async event=>{
    if (button.dataset.busy) return
    button.dataset.busy='1'
    try { await handler(event) }
    catch (error) {problem(error)}
    finally {delete button.dataset.busy}
  }
  return button
}
export function action(label,handler,cls='') {
  return bind(el('button',cls,label),handler)
}
export function closeModal() { $('modal').close() }
export function modal(title,content,actions=[],dismiss=closeModal) {
  bind($('dismiss'),dismiss)
  $('modal').oncancel=event=>{event.preventDefault();$('dismiss').click()}
  $('heading').textContent=title
  $('actionError').hidden=true
  $('content').replaceChildren(...content.filter(Boolean))
  $('actions').replaceChildren(...actions)
  if (!$('modal').open) $('modal').showModal()
  $('content').scrollTop=0
  $('dismiss').focus({preventScroll:true})
}
export function confirm(title,children,label,handler,danger=false) {
  modal(title,children,[action('取消',closeModal,'flat'),action(label,handler,danger?'danger':'primary')])
}
export const clock=seconds=>[Math.floor(seconds/60),Math.floor(seconds%60)].map(n=>String(n).padStart(2,'0')).join(':')
const icons = {
  record:'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0 M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  link:'M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2',
  history:'M3 4v6h6M3 10a9 9 0 1 1 2 8m7-11v5l3 2',
  play:'M6 4v16l13-8Z', pause:'M8 5v14m8-14v14',stop:'M5 5h14v14H5Z',
  pin:'M6 21V4h12v17l-6-4Z',send:'M21 3 3 10l8 3 3 8Z M11 13 21 3',
  bubble:'M5 4h14q2 0 2 2v10q0 2-2 2H9l-6 4V6q0-2 2-2Z M8 10h8 M8 14h5',
  close:'M6 6l12 12M6 18 18 6',plus:'M12 4v16M4 12h16',
}
export function icon(button,name) {
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg')
  const path=document.createElementNS(svg.namespaceURI,'path')
  for (const [k,v] of Object.entries({viewBox:'0 0 24 24','aria-hidden':true,fill:'none',stroke:'currentColor','stroke-width':1.8,'stroke-linejoin':'round','stroke-linecap':'round'}))svg.setAttribute(k,v)
  path.setAttribute('d',icons[name])
  svg.append(path)
  button.prepend(svg)
}
export function initWidgets() {
  for (const button of document.querySelectorAll('[data-icon]')) icon(button,button.dataset.icon)
  // Never pass typing shortcuts or IME confirmation into editor-wide handlers.
  document.addEventListener('keydown',e=>{
    if (e.target.matches?.('textarea,input,select')) e.stopPropagation()
    if (e.target.matches?.('button') && e.repeat && ['Enter',' '].includes(e.key)) e.preventDefault()
  })
}
