const body = document.body

const container = document.createElement('div')
container.innerHTML = `<canvas class="y2k-canvas" id="y2kCanvas" aria-hidden="true"></canvas>
<div class="y2k-crystal-field" id="y2kCrystalField" aria-hidden="true">
  <i class="y2k-crystal"></i><i class="y2k-crystal"></i><i class="y2k-crystal"></i><i class="y2k-crystal"></i><i class="y2k-crystal"></i>
  <i class="y2k-crystal"></i><i class="y2k-crystal"></i><i class="y2k-crystal"></i><i class="y2k-crystal"></i><i class="y2k-crystal"></i>
  <i class="y2k-cross"></i><i class="y2k-trace"></i>
</div>
`
const fragment = document.createDocumentFragment()
while (container.firstChild) fragment.appendChild(container.firstChild)
document.body.insertBefore(fragment, document.getElementById('underwaterCanvas').nextSibling)
document.querySelector('.hero-title').insertAdjacentHTML('beforeend', `<svg class="y2k-wordmark" viewBox="0 0 400 64" aria-hidden="true" focusable="false"><path fill-rule="evenodd" d="M17 0h58l17 17v30L75 64H17L0 47V17ZM24 14l-9 9v18l9 9h44l9-9V23l-9-9Z"/><path fill-rule="evenodd" d="M105 0h73l14 14v15l-12 12h-12l29 23h-23l-29-23h-25v23h-15Zm15 14v13h50l7-6v-1l-6-6Z"/><path d="M219 0h64v14h-57l-10 10v16l10 10h57v14h-64l-18-18V18Z"/><path fill-rule="evenodd" d="M328 0h38l34 64h-17l-8-15h-55l-8 15h-17Zm8 14-9 21h41l-11-21Z"/></svg>`)

const field = document.getElementById('y2kCrystalField')
const canvas = document.getElementById('y2kCanvas')
const insert = (selector, where, html) => document.querySelector(selector).insertAdjacentHTML(where, html)
insert('.snap-viewport', 'beforebegin', `<header class="y2k-only y2k-mast"><div class="y2k-imprint"><i aria-hidden="true"></i> CARAPACE <span>/ INTERFACE LAB</span></div><nav class="y2k-nav" aria-label="仪表盘页面">${[['overview','总览'],['conversation','对话'],['runtime','运行详情']].map(([view,label], i) => `<button type="button" data-y2k-view="${view}"><small>0${i+1}</small>${label}</button>`).join('')}</nav></header>`)
insert('.hero-identity', 'afterbegin', `<div class="y2k-only y2k-edition"><b>RUNTIME API</b><span data-read="version">—</span></div>`)
insert('.hero-sub', 'afterend', `<div class="y2k-only y2k-caption"><span>晶体阵列</span><i></i> CRYSTAL ARRAY</div>
<section class="y2k-only y2k-readout" aria-label="运行快照"><header><span>运行快照</span><small>RUNTIME SNAPSHOT</small><b data-read="mode">—</b></header><dl><div><dt>信息源</dt><dd data-read="agents">—</dd></div><div><dt>执行中</dt><dd data-read="tasks">—</dd></div><div><dt>记忆条目</dt><dd data-read="memory">—</dd></div></dl><p data-read="focus">等待读取运行状态…</p></section>`)
insert('.hero', 'beforeend', `<div class="y2k-only y2k-sight" aria-hidden="true"><i></i><span>FIG. A &nbsp; / &nbsp; REFRACTION</span></div>`)
insert('#heroChat', 'afterbegin', `<div class="y2k-only y2k-port"><span>02 / COMMAND INPUT</span><b>对话输入</b></div>`)
insert('.runtime-grid', 'beforebegin', `<div class="y2k-only y2k-sheet"><small>03 / RUNTIME OBSERVATION</small><h2>运行观测</h2></div>`)
insert('.sbar-l','afterend',`<div class="y2k-only y2k-footer"><span>待处理 <b data-read="queue">—</b></span><span>状态请求 <b data-read="latency">—</b></span><span>最近采样 <b data-read="sample">—</b></span></div>`)
insert('.hero','beforeend', `<aside class="y2k-only y2k-monitor" aria-label="认知核心状态"><i aria-hidden="true"></i><div><small>COGNITION CORE</small><strong data-read="core">等待读取</strong></div></aside>`)
const readouts = Object.fromEntries([...document.querySelectorAll('[data-read]')].map(el => [el.dataset.read, el]))
const time = new Intl.DateTimeFormat('zh-CN', {hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false})
document.addEventListener('carapace:state-latency', ({ detail }) => {
  readouts.latency.textContent = detail == null ? '不可用' : `${detail} ms`
  if (detail == null) readouts.mode.textContent = '上次快照'
})
document.addEventListener('carapace:runtime-state', ({ detail: state }) => {
  const values = {version: state.version == null ? null : `V${state.version}`, mode: state.mode?.toUpperCase(), agents: state.agents?.length, tasks: state.tasks?.active, memory: state.memory?.total,
    core: state.cognition?.active ? '思考中' : state.cognitionCoreReady ? '已就绪' : '未就绪',
    focus: state.focus?.label, queue: state.tasks?.pendingAttention, sample: Number.isFinite(state.updatedAt) ? time.format(state.updatedAt) : null}
  for (const [key, value] of Object.entries(values)) readouts[key].textContent = value ?? '—'
})

// Interaction carries only an optical state, never input content.
const input = { hover: false, focus: false, lastInput: -Infinity }
const active = () => body.dataset.theme === 'y2k'
const motion = matchMedia('(prefers-reduced-motion: reduce)')
const fields = [...document.querySelectorAll('.cmd-field')]
function syncInput() {
  const visible = fields.filter(el => !el.closest('.page')?.inert && el.getClientRects().length)
  input.hover = active() && visible.some(el => el.matches(':hover'))
  input.focus = active() && visible.some(el => el.contains(document.activeElement))
  body.dataset.y2kLens = input.focus ? 'focus' : input.hover ? 'hover' : 'idle'
}
let pulseTimer
for (const el of fields) {
  for (const event of ['pointerenter','pointerleave','focusin','focusout']) el.addEventListener(event, () => queueMicrotask(syncInput))
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'y2k-only y2k-send'
  button.setAttribute('aria-label', '发送消息')
  button.title = '发送消息'
  button.textContent = '↗'
  const text = el.querySelector('.cmd-input')
  const toggleSend = () => { button.disabled = !text.value.trim() }
  text.setAttribute('aria-label', '消息')
  toggleSend()
  el.append(button)
  button.addEventListener('click', () => { text.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', bubbles:true })); toggleSend() })
  el.addEventListener('keydown', () => queueMicrotask(toggleSend))
  el.addEventListener('input', () => {
    toggleSend()
    if (!active() || motion.matches) return
    input.lastInput = performance.now()
    body.classList.add('y2k-input-pulse')
    clearTimeout(pulseTimer)
    pulseTimer = setTimeout(() => body.classList.remove('y2k-input-pulse'), 460)
  })
}
window.addEventListener('pointermove', e => {
  if (!active() || body.classList.contains('y2k-webgl-ready') || motion.matches || e.pointerType !== 'mouse') return
  field.style.setProperty('--px', `${(e.clientX / innerWidth - .5) * 34}px`)
  field.style.setProperty('--py', `${(e.clientY / innerHeight - .5) * 22}px`)
}, {passive:true})
let rendererAttempted = false
async function activate() {
  syncInput()
  if (!active() || rendererAttempted) return
  rendererAttempted = true
  try {
    const {mountCrystal} = await import('./crystal-burst.js')
    if (!active()) { rendererAttempted = false; return }
    window.__carapaceY2KDispose = mountCrystal(canvas, input)
    body.classList.add('y2k-webgl-ready')
  } catch (error) { console.warn('Y2K: using CSS crystal field.', error) }
}
new MutationObserver(activate).observe(body, {attributes:true, attributeFilter:['data-theme','data-dashboard-page']})
activate()
