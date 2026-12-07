import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Context } from '@deepseek-ai/cordis'
import type { CarapaceConfig } from '../config.js'
import type { EventBus } from '../services/eventBus.js'

interface NotificationRecord { id: number; appId: string; appName: string; texts: string[]; ts: string }
type BridgeMessage = { kind: 'snapshot'; items: NotificationRecord[] } | ({ kind: 'added' } & NotificationRecord) | { kind: 'removed'; id: number; appId: string; appName?: string; ts: string }
/** 测试钩子：platform 覆盖平台判断，spawn 注入假子进程，restartDelayMs 缩短重启间隔。 */
export interface WindowsNotificationTestHooks { platform?: NodeJS.Platform; spawn?: typeof spawn; restartDelayMs?: number }

/**
 * appId / 应用显示名 → channelType 映射（小写匹配，可扩展）。
 * canonicalAppId 用于判断该应用是否在 CARAPACE_WINNOTIF_IM_APPS 中：真实 AUMID 常与默认值不同，按显示名兜底。
 */
const APP_CHANNELS: Array<{ channelType: string; canonicalAppId: string; appIds: string[]; appNames: string[] }> = [
  { channelType: 'qq', canonicalAppId: 'com.tencent.qq', appIds: ['com.tencent.qq'], appNames: ['qq'] },
  { channelType: 'wechat', canonicalAppId: 'com.tencent.wechat', appIds: ['com.tencent.wechat'], appNames: ['微信', 'wechat', 'weixin'] },
  { channelType: 'feishu-local', canonicalAppId: 'com.larksuit.feishu', appIds: ['com.larksuit.feishu'], appNames: ['飞书', 'feishu', 'lark'] },
  { channelType: 'email', canonicalAppId: 'microsoft.outlookforwindows', appIds: ['microsoft.outlookforwindows'], appNames: ['outlook'] },
]
const MAX_SEEN = 5000
const SEEN_TTL_MS = 5 * 60_000
const MAX_RESTARTS = 3
const RESTART_DELAY_MS = 2000

/**
 * 按 appId（精确或 AUMID 前缀 `<id>_` / `<id>!`）或显示名匹配已知通道。
 * @param appId 通知来源 AppUserModelId
 * @param appName 通知来源显示名
 */
function matchChannel(appId: string, appName: string) {
  const id = appId.toLowerCase()
  const name = appName.trim().toLowerCase()
  return APP_CHANNELS.find(entry => entry.appIds.some(known => id === known || id.startsWith(`${known}_`) || id.startsWith(`${known}!`)) || entry.appNames.includes(name))
}

/** Read-only toast observer. Notifications are untrusted observations, never authenticated messages. */
export function createWindowsNotificationAdapter(ctx: Context, options: { enabled: boolean; bridgePath: string; pollIntervalMs: number; imApps: string[] }, hooks: WindowsNotificationTestHooks = {}) {
  const bus = ctx.eventBus as EventBus | undefined
  const logger = ctx.logger
  const seen = new Map<string, number>()
  const imApps = new Set(options.imApps.map(value => value.toLowerCase()))
  let child: ChildProcessWithoutNullStreams | undefined
  let disposed = false
  let attempts = 0
  let generation = 0
  let snapshotReceived = false
  let addedBeforeSnapshot: NotificationRecord[] = []
  let restartTimer: ReturnType<typeof setTimeout> | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined
  let snapshotTimer: ReturnType<typeof setTimeout> | undefined
  let resolveSnapshot: (() => void) | undefined

  function publishAdded(record: NotificationRecord, kind: 'added' | 'snapshot'): void {
    if (!Number.isSafeInteger(record.id) || typeof record.appId !== 'string' || record.appId.length > 512 || !Array.isArray(record.texts)) return
    const now = Date.now()
    for (const [key, timestamp] of seen) if (timestamp + SEEN_TTL_MS <= now) seen.delete(key)
    const key = `${record.appId}:${record.id}`
    if (kind === 'snapshot') { if (seen.size >= MAX_SEEN) seen.delete(seen.keys().next().value!); seen.set(key, now); return }
    if (seen.has(key)) return
    if (seen.size >= MAX_SEEN) seen.delete(seen.keys().next().value!)
    seen.set(key, now)
    const texts = record.texts.filter(value => typeof value === 'string').map(value => value.slice(0, 2048)).slice(0, 16)
    const appId = record.appId.slice(0, 512)
    const appName = typeof record.appName === 'string' ? record.appName.slice(0, 256) : ''
    const matched = matchChannel(appId, appName)
    const appChannel = matched?.channelType
    const isIm = imApps.has(appId.toLowerCase()) || (matched !== undefined && imApps.has(matched.canonicalAppId))
    const timestamp = Number.isFinite(Date.parse(record.ts)) ? Date.parse(record.ts) : now
    if (isIm) {
      const channelType = appChannel ?? 'im'
      const sender = texts[0] ?? 'unknown'
      const channelSessionId = `windows-notification:${channelType}:${sender}`
      const envelope = { messageId: String(record.id), source: `im.${channelType}`, direction: 'in' as const, trustedSender: false, senderId: sender, conversationId: channelSessionId, timestamp, content: texts.slice(1).join(' ').slice(0, 4096), metadata: { senderName: sender, appId, appName, channelType } }
      bus?.publish({ source: 'windows-notification', type: 'im.notification.glimpsed', timestamp, priority: 0, sessionId: channelSessionId, data: { channelType, channelSessionId, sender, text: envelope.content, envelope, notificationId: record.id, appId, appName, timestamp, readOnly: true, trustedSender: false } })
    } else bus?.publish({ source: 'windows-notification', type: 'system.notification.received', timestamp, priority: 0, data: { channelType: 'system', appId, appName, texts, timestamp, readOnly: true, trustedSender: false } })
  }

  function handleLine(line: string, childGeneration: number): void {
    if (childGeneration !== generation || line.length > 256 * 1024) return
    let message: BridgeMessage
    try { message = JSON.parse(line) as BridgeMessage } catch { logger.warn('[windows-notification] ignoring malformed bridge JSON line'); return }
    if (!message || typeof message !== 'object' || !['snapshot', 'added', 'removed'].includes((message as { kind?: string }).kind ?? '')) return
    if (message.kind === 'snapshot') {
      if (!Array.isArray(message.items) || message.items.length > MAX_SEEN) return
      for (const item of message.items) publishAdded(item, 'snapshot')
      snapshotReceived = true
      // 只有成功输出 snapshot 才视为稳定启动并重置重启计数，避免启动即崩溃时无限重启。
      attempts = 0
      if (snapshotTimer) clearTimeout(snapshotTimer)
      snapshotTimer = undefined
      resolveSnapshot?.()
      resolveSnapshot = undefined
      const queued = addedBeforeSnapshot
      addedBeforeSnapshot = []
      for (const item of queued) publishAdded(item, 'added')
      return
    }
    if (message.kind === 'added') {
      if (!snapshotReceived) { if (addedBeforeSnapshot.length < MAX_SEEN) addedBeforeSnapshot.push(message); return }
      publishAdded(message, 'added')
      return
    }
    if (!Number.isSafeInteger(message.id) || typeof message.appId !== 'string') return
    const timestamp = Number.isFinite(Date.parse(message.ts)) ? Date.parse(message.ts) : Date.now()
    const matched = matchChannel(message.appId, message.appName ?? '')
    const isIm = imApps.has(message.appId.toLowerCase()) || (matched !== undefined && imApps.has(matched.canonicalAppId))
    const channelType = isIm ? (matched?.channelType ?? 'im') : 'system'
    bus?.publish({ source: 'windows-notification', type: 'notification.removed', timestamp, priority: 0, data: { notificationId: message.id, appId: message.appId.slice(0, 512), appName: message.appName ?? '', channelType, isIm, readOnly: true, trustedSender: false } })
  }

  /** 子进程退出或 spawn 失败后按固定间隔重启；连续 MAX_RESTARTS 次仍未稳定则停止并记 error。 */
  function scheduleRestart(): void {
    if (disposed || restartTimer) return
    if (attempts >= MAX_RESTARTS) { logger.error('[windows-notification] bridge restart limit (%d) reached; adapter stopped', MAX_RESTARTS); return }
    attempts++
    restartTimer = setTimeout(() => { restartTimer = undefined; startProcess() }, hooks.restartDelayMs ?? RESTART_DELAY_MS)
  }
  function startProcess(): void {
    if (disposed || child || !options.bridgePath) return
    snapshotReceived = false
    addedBeforeSnapshot = []
    const currentGeneration = ++generation
    let active: ChildProcessWithoutNullStreams
    try { active = (hooks.spawn ?? spawn)(options.bridgePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) }
    catch (error) { logger.error('[windows-notification] bridge spawn failed: %s', error instanceof Error ? error.message : String(error)); scheduleRestart(); return }
    child = active
    const lines = createInterface({ input: active.stdout, crlfDelay: Infinity })
    lines.on('line', line => handleLine(line, currentGeneration))
    active.stderr.on('data', chunk => logger.warn('[windows-notification] bridge: %s', Buffer.from(chunk).toString('utf8').slice(0, 2048).trim()))
    active.once('error', error => logger.error('[windows-notification] bridge process error: %s', error.message))
    active.once('exit', (code, signal) => {
      lines.close()
      if (child !== active) return
      child = undefined
      if (snapshotTimer) clearTimeout(snapshotTimer)
      snapshotTimer = undefined
      if (!disposed) { logger.warn('[windows-notification] bridge exited code=%s signal=%s', String(code), String(signal)); scheduleRestart() }
    })
    snapshotTimer = setTimeout(() => { snapshotTimer = undefined; if (!disposed && currentGeneration === generation && !snapshotReceived) { logger.warn('[windows-notification] bridge did not provide a startup snapshot'); resolveSnapshot?.() } }, 5000)
    snapshotTimer.unref?.()
  }

  if (options.enabled) {
    if (!bus) logger.warn('[windows-notification] EventBus unavailable; adapter disabled')
    else if ((hooks.platform ?? process.platform) !== 'win32') logger.warn('[windows-notification] Windows notification bridge only runs on Windows')
    else if (!options.bridgePath) logger.warn('[windows-notification] CARAPACE_WINNOTIF_BRIDGE_PATH is empty; adapter disabled')
    else startProcess()
  }
  return () => {
    disposed = true
    generation++
    if (restartTimer) clearTimeout(restartTimer)
    if (snapshotTimer) clearTimeout(snapshotTimer)
    if (killTimer) clearTimeout(killTimer)
    const active = child
    child = undefined
    if (active && !active.killed) {
      try { active.stdin.write(`${JSON.stringify({ cmd: 'exit' })}\n`) } catch { /* process may already be closed */ }
      killTimer = setTimeout(() => { if (active.exitCode === null) active.kill() }, 3000)
      active.once('exit', () => { if (killTimer) clearTimeout(killTimer) })
    }
  }
}

export function windowsNotificationAdapter(ctx: Context, config: CarapaceConfig) {
  return createWindowsNotificationAdapter(ctx, config.runtime.windowsNotification ?? { enabled: false, bridgePath: '', pollIntervalMs: 3000, imApps: [] })
}
windowsNotificationAdapter.inject = ['eventBus']
