(() => {
const titles = [
  ['system', 'SYSTEM', '系统总览', '系统模式、信息源与最近活动'],
  ['operations', 'OPERATIONS', '认知与任务', '认知核心和注意力调度'],
  ['memory', 'MEMORY', '记忆库', '按库浏览记忆归档和更新时间'],
  ['modules', 'MODULES', '功能模块', '信息源与运行时插件'],
  ['environment', 'ENVIRONMENT', '运行环境', '本机运行服务与连接状态'],
  ['runtime', 'RUNTIME', '运行记录', '按类型查看最近的运行事件'],
]
const memories = { projects: '项目记忆', preferences: '偏好记忆', knowledge: '知识记忆', experiences: '经历记忆' }
const modes = { idle: '待命', attention: '待关注', cognition: '思考中', acting: '执行中', waiting: '等待中' }
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const stamp = value => Number.isFinite(value) ? time.format(value) : '—'
const stepAngle = 2 * Math.PI / titles.length
const wrap = (n, size = titles.length) => ((n % size) + size) % size
const two = n => String(n).padStart(2, '0')
const valueOrDash = value => value == null || value === '' ? '—' : String(value)
const escape = value => valueOrDash(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])
const smooth = p => p * p * (3 - 2 * p)
const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

function rows(title, items, empty = '暂无记录') {
  const [zh, code = ''] = title.split(' / ')
  const head = `<h3><span>${zh}</span><i></i><em>${code}${code ? ' · ' : ''}${two(items.length)}</em></h3>`
  return `<section class="ys-group">${head}${items.length ? `<div class="ys-rows">${items.map(([name, meta, detail]) => {
    const contents = `<span>${escape(name)}</span><b>${escape(meta)}</b>`
    return detail ? `<details><summary>${contents}</summary><p>${escape(detail)}</p></details>` : `<div class="ys-row">${contents}</div>`
  }).join('')}</div>` : `<p class="ys-empty">${empty}</p>`}</section>`
}

function eventRows(events) {
  return events.map(event => [event.summary ?? event.type, stamp(event.at), [event.type, event.source].filter(Boolean).join(' / ')])
}

function mountSpatial(stage, optics, { enabled = () => true, showRuntime = false } = {}) {
  const layer = document.createElement('section')
  layer.className = 'y2k-only ys-spatial'
  layer.setAttribute('aria-label', '系统浏览')
  layer.innerHTML = `<section class="ys-reading" tabindex="0" aria-label="当前模块读数">
    <header><span>CARAPACE / RUNTIME</span><span class="ys-reading-code"></span></header>
    <h2 class="ys-reading-title"></h2><p class="ys-summary"></p>
    <dl class="ys-metrics"></dl><div class="ys-details"></div>
  </section>
  <svg class="ys-fallback" aria-hidden="true"><path class="ys-fallback-shadow"/><path class="ys-fallback-line"/></svg>
  <nav class="ys-orbit" aria-label="空间导航"></nav>
  <div class="ys-controls" aria-label="模块切换">
    <button type="button" class="ys-prev" aria-label="上一个模块" title="上一个模块">‹</button>
    <output class="ys-counter" aria-live="polite"></output>
    <button type="button" class="ys-next" aria-label="下一个模块" title="下一个模块">›</button>
  </div>`
  stage.prepend(layer)
  const pick = selector => layer.querySelector(selector)
  const makeFilter = document.createElement('select')
  makeFilter.setAttribute('aria-label', '事件类型')
  makeFilter.innerHTML = '<option value="all">全部事件</option><option value="message">消息</option><option value="cognition">认知</option><option value="action">执行</option><option value="runtime">系统</option>'
  const orbit = pick('.ys-orbit'), details = pick('.ys-details'), reader = pick('.ys-reading')
  const buttons = titles.map(([id, name, label], i) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'ys-station'
    button.setAttribute('aria-label', `${label} ${name}`)
    const pips = titles.map((_, n) => `<i${n === i ? ' class="on"' : ''}></i>`).join('')
    button.innerHTML = `<small><b>SYS / ${two(i + 1)}</b><span class="ys-pips" aria-hidden="true">${pips}</span></small><strong>${name}</strong><span>${label}</span>`
    button.addEventListener('click', () => {
      if (i === active && !raf) reader.focus({ preventScroll: true })
      else select(target + wrap(i - target + 3) - 3)
    })
    orbit.append(button)
    return button
  })
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  let state, services, latency, events, eventFilter = 'all'
  let position = 0, target = 0, velocity = 0, active = 0, raf = 0, last = 0, overshoot = 0, leg = null
  let lastWheel = -Infinity, wheelSum = 0, wheelSign = 0
  let hasProjection = false, focusStation = false, currentDetails = '', firstMount = true
  let projectFallback
  const boxes = buttons.map(() => ({}))

  function updateData() {
    const s = state ?? {}, mode = modes[s.mode] ?? s.mode, focus = s.focus ?? {}, tasks = s.tasks ?? {}, memory = s.memory ?? {}
    const agents = s.agents ?? [], layers = memory.layers ?? [], plugins = s.plugins ?? []
    const serviceRows = Object.entries(services ?? {}).map(([id, service]) => [id === 'carapace' ? 'Carapace Runtime' : id === 'infoReceiver' ? '信息接收服务' : id, service.reachable ? '在线' : '不可达', Number.isFinite(service.port) ? `本机端口 ${service.port}` : null])
    const recent = s.recentEvents ?? [], record = events ?? recent
    const [id, name, label, summary] = titles[active]
    let stats = [], content = ''
    if (id === 'system') {
      stats = [['运行模式', mode], ['运行核心', s.cognitionCoreReady == null ? null : s.cognitionCoreReady ? '就绪' : '未就绪'], ['信息源', state && agents.length], ['记忆条目', memory.total]]
      content = rows('最近活动 / ACTIVITY', eventRows(recent)) + rows('运行快照 / STATUS', [['当前焦点', focus.label], ['最近采样', stamp(s.updatedAt)]])
    } else if (id === 'operations') {
      stats = [['运行模式', mode], ['认知核心', s.cognitionCoreReady == null ? null : s.cognitionCoreReady ? '就绪' : '未就绪'], ['认知运行', tasks.active], ['待调度', tasks.pendingAttention]]
      content = rows('当前工作 / FOCUS', [['焦点', focus.label], ['来源', focus.source], ['触发原因', focus.reason]]) + rows('调度记录 / DISPATCH', eventRows(record.filter(e => /^(attention|action|cognition)\./.test(e.type)).slice(0, 4)))
    } else if (id === 'memory') {
      stats = [['记忆条目', memory.total], ['记忆库', state && layers.length]]
      content = rows('归档目录 / LIBRARIES', layers.map(item => [memories[item.id] ?? item.id, `${item.count} 条`, `最近更新：${stamp(item.updatedAt)}`]), '等待记忆库快照')
    } else if (id === 'modules') {
      stats = [['信息源', state && agents.length], ['已注册插件', s.plugins ? plugins.filter(item => item.registered).length : null]]
      content = rows('信息源 / INFOAGENTS', agents.map(item => [item.id, item.status === 'online' ? '在线' : item.status, item.capabilities?.join(' · ')])) + rows('运行时插件 / PLUGINS', plugins.map(item => [item.id, item.registered ? '已注册' : '未注册']), '插件清单不可用')
    } else if (id === 'environment') {
      stats = [['展示接口', s.version == null ? null : `V${s.version}`], ['采样延迟', Number.isFinite(latency) ? `${latency} ms` : null]]
      content = rows('本机服务 / SERVICES', serviceRows, '等待服务状态') + rows('采样 / SAMPLE', [['最近快照', stamp(s.updatedAt)], ['状态请求', latency === null ? '暂不可用' : Number.isFinite(latency) ? '可用' : '等待采样']])
    } else {
      stats = [['最近事件', events || state ? record.length : null], ['采样延迟', Number.isFinite(latency) ? `${latency} ms` : null]]
      content = rows('事件缓冲 / EVENTS', eventRows(record.filter(e => eventFilter === 'all' || e.type?.startsWith(`${eventFilter}.`)).slice(0, 12)))
    }
    pick('.ys-reading-code').textContent = `SYS / ${two(active + 1)}`
    const heading = pick('.ys-reading-title'), code = document.createElement('small')
    code.textContent = name
    heading.textContent = label
    heading.append(code)
    pick('.ys-summary').textContent = summary
    pick('.ys-metrics').innerHTML = stats.map(([label, value]) => `<div><dt>${label}</dt><dd>${escape(value)}</dd></div>`).join('')
    if (id === 'runtime') details.before(makeFilter)
    else makeFilter.remove()
    if (content !== currentDetails) { currentDetails = content; details.innerHTML = content }
    if (showRuntime && (id === 'runtime' || id === 'memory')) {
      if (!layer.querySelector('.ys-full')) details.insertAdjacentHTML('beforeend', '<button type="button" class="ys-full" data-y2k-view="runtime">打开运行详情 ↗</button>')
    }
    layer.dataset.module = id
    buttons.forEach((button, i) => {
      if (i === active) button.setAttribute('aria-current', 'true')
      else button.removeAttribute('aria-current')
    })
    pick('.ys-counter').textContent = `${two(active + 1)} / ${two(titles.length)}`
  }

  function place(project, extent) {
    if (!enabled()) return
    // Only labels in the front sector exist in the tab order.
    const phase = wrap(position)
    buttons.forEach((button, i) => {
      const angle = wrap(i - phase + 3) * stepAngle - Math.PI
      const ratio = Math.abs(angle) / extent
      const visible = ratio < 1
      const cache = boxes[i]
      if (cache.visible !== visible) { button.hidden = !visible; cache.visible = visible }
      const tabIndex = i === wrap(target) && visible ? 0 : -1
      if (cache.tabIndex !== tabIndex) { cache.tabIndex = tabIndex; button.tabIndex = tabIndex }
      if (!visible) return
      const [x, y] = project(angle)
      const scale = 1 - .28 * smooth(ratio)
      const turn = angle * 180 / Math.PI * .58
      const alpha = smooth(clamp((1 - ratio) / .3, 0, 1))
      const transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0) translate(-50%,-100%) perspective(520px) rotateY(${turn.toFixed(2)}deg) scale(${scale.toFixed(3)})`
      if (cache.transform !== transform) { button.style.transform = transform; cache.transform = transform }
      if (cache.alpha !== alpha) { button.style.opacity = alpha; cache.alpha = alpha }
      button.style.zIndex = String(100 - Math.round(ratio * 50))
    })
  }

  const focusY = () => stage.clientWidth < 740 ? .43 : .75
  function resize() {
    const {clientWidth: w, clientHeight: h} = stage
    if (!w || !h) return
    const mobile = w < 740, extent = Math.PI / (mobile ? 6 : 4)
    const centerX = w * (mobile ? .50 : .70), centerY = h * focusY()
    const point = (angle, lift = 0) => [centerX + Math.sin(angle) * w * (mobile ? .75 : .43), centerY - (1 - Math.cos(angle)) * h * .34 - lift]
    const path = lift => Array.from({length: 41}, (_, i) => `${i ? 'L' : 'M'}${point(extent * (i / 20 - 1), lift).join(' ')}`).join(' ')
    pick('.ys-fallback-shadow').setAttribute('d', path(-8))
    pick('.ys-fallback-line').setAttribute('d', path(0))
    projectFallback = () => place(point, extent)
    if (!hasProjection) projectFallback()
  }
  optics.orbit = {
    chat: false, focusY,
    project(fn, extent) {
      if (!hasProjection) { hasProjection = true; layer.classList.add('ys-webgl') }
      layer.dataset.arc = String(Math.round(extent * 360 / Math.PI))
      place(fn, extent)
    },
  }

  function setPosition(next) {
    position = next
    optics.orbitAngle = reduced.matches ? 0 : -position * stepAngle
    stage.style.setProperty('--ys-turn', `${-position * 24}deg`)
    if (!hasProjection) projectFallback?.()
    else optics.orbit.invalidate?.()
  }

  function settle() {
    if (raf) cancelAnimationFrame(raf)
    raf = 0
    leg = null
    velocity = 0
    setPosition(target)
    active = wrap(target)
    updateData()
    layer.classList.remove('ys-indexing')
    if (focusStation && enabled()) buttons[active].focus({ preventScroll: true })
    focusStation = false
  }

  function select(next) {
    if (!enabled() || next === target) return
    focusStation ||= buttons.includes(document.activeElement)
    target = next
    if (reduced.matches) { settle(); return }
    const distance = target - position
    overshoot = Math.sign(distance) * .011
    // Preserve momentum mid-turn; the final segment seats the rotor without a bounce.
    leg = { from: position, to: target + overshoot, startSpeed: velocity, duration: clamp(.48 + Math.abs(distance) * .12, .52, .86), age: 0, seat: false }
    layer.classList.add('ys-indexing')
    if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame) }
  }

  function frame(now) {
    const dt = clamp((now - last) / 1000, .001, .08)
    last = now
    leg.age += dt
    const t = Math.min(leg.age / leg.duration, 1)
    const old = position
    const start = clamp(leg.startSpeed * leg.duration, -1.25, 1.25)
    setPosition(leg.from + (leg.to - leg.from) * smooth(t) + start * t * (1 - t) ** 2)
    velocity = (position - old) / dt
    const near = Math.abs(target - position)
    if (near < .15 && active !== wrap(target)) {
      active = wrap(target)
      reader.scrollTop = 0
      updateData()
      reader.animate([{ opacity: .68, transform: 'translateY(5px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 180, easing: 'ease-out' })
    }
    if (t === 1 && !leg.seat) leg = { from: position, to: target, startSpeed: 0, duration: .115, age: 0, seat: true }
    else if (t === 1) { settle(); return }
    raf = requestAnimationFrame(frame)
  }

  pick('.ys-prev').addEventListener('click', () => select(target - 1))
  pick('.ys-next').addEventListener('click', () => select(target + 1))
  makeFilter.addEventListener('change', () => { eventFilter = makeFilter.value; updateData() })
  stage.addEventListener('wheel', event => {
    if (!enabled() || event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY) || !event.deltaY || event.target.closest('.ys-reading,.ys-composer,#heroChat')) return
    event.preventDefault()
    const direction = Math.sign(event.deltaY), now = performance.now()
    if (now - lastWheel > 180 || direction !== wheelSign) wheelSum = 0
    wheelSign = direction
    lastWheel = now
    if (!Number.isFinite(wheelSum)) return
    wheelSum += Math.abs(event.deltaY) * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 90 : 1)
    if (wheelSum >= 38) { wheelSum = Infinity; select(target + direction) }
  }, { passive: false })
  document.addEventListener('keydown', event => {
    if (!enabled() || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.target.closest('input,textarea,select,[contenteditable],.ys-reading')) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    select(target + (event.key === 'ArrowRight' ? 1 : -1))
  })
  reduced.addEventListener('change', () => { if (reduced.matches) settle() })
  new ResizeObserver(resize).observe(stage)
  resize()
  updateData()
  return {
    layer,
    update(data) {
      if ('state' in data) state = data.state
      if ('services' in data) services = data.services
      if ('latency' in data) latency = data.latency
      if ('events' in data) events = data.events
      if (enabled()) updateData()
    },
    sync(chat) {
      optics.orbit.chat = chat
      optics.orbit.invalidate?.()
      if (!enabled()) { if (raf) settle(); return }
      resize(); updateData()
      if (firstMount) { firstMount = false; layer.classList.add('ys-intro') }
    },
  }
}
window.CarapaceSpatial = { mount: mountSpatial }
})()
