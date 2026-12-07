import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { platform } from 'node:os'
import type { ActionHandler, ActionResult } from '../types/action.js'
import type { ActionExecution } from '../types/action.js'
import type { CarapaceLocationConfig } from '../config.js'

export interface LocationFix {
  latitude: number
  longitude: number
  accuracyMeters: number
}

/** Coordinates are held only in this in-memory service and are never returned in ActionResult. */
export interface LocationSnapshot extends LocationFix {
  capturedAt: number
  expiresAt: number
}

export interface ReverseGeocodeResult {
  displayName: string
  address?: Record<string, string>
}

export interface LocationService {
  getCurrent(): Promise<LocationSnapshot>
  reverseGeocode(snapshot?: LocationSnapshot): Promise<ReverseGeocodeResult | undefined>
  getLatest(): LocationSnapshot | undefined
  clear(): void
}

type LocationReader = (timeoutMs: number) => Promise<LocationFix>

const WINDOWS_LOCATION_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction Stop
  $null = [Windows.Devices.Geolocation.Geolocator,Windows.Devices.Geolocation,ContentType=WindowsRuntime]
  $geolocator = [Windows.Devices.Geolocation.Geolocator]::new()
  $geolocator.DesiredAccuracy = [Windows.Devices.Geolocation.PositionAccuracy]::Default
  $operation = $geolocator.GetGeopositionAsync()
  $method = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters().Count -eq 1 } |
    Select-Object -First 1
  if ($null -eq $method) { throw 'Windows Runtime async bridge unavailable' }
  $closed = $method.MakeGenericMethod([Windows.Devices.Geolocation.Geoposition])
  $task = $closed.Invoke($null, @($operation))
  if (-not $task.Wait(__TIMEOUT_MS__)) { throw 'Windows Runtime location request timed out' }
  $position = $task.Result
  if ($null -eq $position -or $null -eq $position.Coordinate) {
    $payload = @{ status = 'no-data' }
  } else {
    $point = $position.Coordinate.Point.Position
    $payload = @{
      status = 'ok'
      latitude = [double]$point.Latitude
      longitude = [double]$point.Longitude
      accuracyMeters = [double]$position.Coordinate.Accuracy
    }
  }
} catch {
  $message = $_.Exception.Message
  if ($message -match 'denied|unauthorized|access') {
    $payload = @{ status = 'permission-denied' }
  } elseif ($message -match 'timed out|timeout') {
    $payload = @{ status = 'timeout' }
  } else {
    $payload = @{ status = 'unavailable' }
  }
}
[Console]::Out.Write(($payload | ConvertTo-Json -Compress))
`

async function readWindowsLocation(timeoutMs: number): Promise<LocationFix> {
  if (platform() !== 'win32') throw new Error('当前系统不支持 Windows 定位服务')

  const windowsRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const windowsPowerShell = resolve(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const executable = existsSync(windowsPowerShell) ? windowsPowerShell : 'pwsh.exe'
  const script = WINDOWS_LOCATION_SCRIPT.replace('__TIMEOUT_MS__', String(timeoutMs))
  const encodedCommand = Buffer.from(script, 'utf16le').toString('base64')
  const stdout = await new Promise<string>((resolveOutput, reject) => {
    execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs + 3_000,
      maxBuffer: 8 * 1024,
    }, (error, output) => {
      if (error) {
        reject(new Error('Windows 定位服务无法启动或未能及时响应'))
        return
      }
      resolveOutput(output)
    })
  })

  let result: Record<string, unknown>
  try {
    result = JSON.parse(stdout.trim()) as Record<string, unknown>
  } catch {
    throw new Error('Windows 定位服务返回了无法识别的结果')
  }
  if (result.status === 'permission-denied') {
    throw new Error('Windows Runtime 定位未开启或未授予权限。请在系统隐私设置中启用定位后重试。')
  }
  if (result.status === 'no-data') {
    throw new Error('Windows Runtime 定位当前没有可用的位置数据。请打开系统定位并重试。')
  }
  if (result.status === 'timeout') throw new Error('Windows Runtime 定位请求超时，请稍后重试。')
  if (result.status !== 'ok') throw new Error('Windows Runtime 定位服务不可用，请检查系统定位服务后重试。')
  return {
    latitude: Number(result.latitude),
    longitude: Number(result.longitude),
    accuracyMeters: Number(result.accuracyMeters),
  }
}

function validFix(fix: LocationFix): boolean {
  return Number.isFinite(fix.latitude) && fix.latitude >= -90 && fix.latitude <= 90
    && Number.isFinite(fix.longitude) && fix.longitude >= -180 && fix.longitude <= 180
    && Number.isFinite(fix.accuracyMeters) && fix.accuracyMeters >= 0
}

function outOfChina(latitude: number, longitude: number): boolean {
  return longitude < 72.004 || longitude > 137.8347 || latitude < 0.8293 || latitude > 55.8271
}

function transformLatitude(x: number, y: number): number {
  let ret = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
  ret += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3
  ret += (20 * Math.sin(y * Math.PI) + 40 * Math.sin(y / 3 * Math.PI)) * 2 / 3
  ret += (160 * Math.sin(y / 12 * Math.PI) + 320 * Math.sin(y * Math.PI / 30)) * 2 / 3
  return ret
}

function transformLongitude(x: number, y: number): number {
  let ret = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
  ret += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3
  ret += (20 * Math.sin(x * Math.PI) + 40 * Math.sin(x / 3 * Math.PI)) * 2 / 3
  ret += (150 * Math.sin(x / 12 * Math.PI) + 300 * Math.sin(x / 30 * Math.PI)) * 2 / 3
  return ret
}

function wgs84ToGcj02(latitude: number, longitude: number): { latitude: number; longitude: number } {
  if (outOfChina(latitude, longitude)) return { latitude, longitude }
  const dLat = transformLatitude(longitude - 105, latitude - 35)
  const dLon = transformLongitude(longitude - 105, latitude - 35)
  const radLat = latitude / 180 * Math.PI
  const magic = 1 - 0.00669342162296594323 * Math.sin(radLat) ** 2
  const sqrtMagic = Math.sqrt(magic)
  return {
    latitude: latitude + (dLat * 180) / ((6335552.717000426 * (1 - 0.00669342162296594323)) / (magic * sqrtMagic) * Math.PI),
    longitude: longitude + (dLon * 180) / (6378245 / sqrtMagic * Math.cos(radLat) * Math.PI),
  }
}

export function createLocationService(
  config: CarapaceLocationConfig,
  options: { read?: LocationReader; now?: () => number; reverseGeocode?: (snapshot: LocationSnapshot) => Promise<ReverseGeocodeResult | undefined> } = {},
): LocationService {
  const read = options.read ?? readWindowsLocation
  const now = options.now ?? Date.now
  const timeoutMs = Math.min(Math.max(config.timeoutMs || 10_000, 1_000), 30_000)
  const cacheTtlMs = Math.min(Math.max(config.cacheTtlMs || 5 * 60_000, 1_000), 15 * 60_000)
  const reverseGeocodeTimeoutMs = Math.min(Math.max(config.reverseGeocodeTimeoutMs || 5_000, 1_000), 15_000)
  const reverseGeocode = options.reverseGeocode ?? (async (snapshot: LocationSnapshot) => {
    if (!config.reverseGeocodeEnabled) return undefined
    const endpoint = config.reverseGeocodeEndpoint?.trim()
    if (!endpoint || typeof fetch !== 'function') return undefined
    const url = new URL(endpoint)
    if (config.reverseGeocodeProvider === 'amap') {
      const key = config.reverseGeocodeKey.trim()
      if (!key) return undefined
      const coordinate = wgs84ToGcj02(snapshot.latitude, snapshot.longitude)
      url.searchParams.set('key', key)
      url.searchParams.set('location', `${coordinate.longitude},${coordinate.latitude}`)
      url.searchParams.set('extensions', 'base')
      url.searchParams.set('output', 'JSON')
    } else {
      url.searchParams.set('lat', String(snapshot.latitude))
      url.searchParams.set('lon', String(snapshot.longitude))
      url.searchParams.set('format', 'jsonv2')
      url.searchParams.set('addressdetails', '1')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), reverseGeocodeTimeoutMs)
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { accept: 'application/json', 'user-agent': 'Project-CARAPACE/0.7 reverse-geocoder' },
      })
      if (!response.ok) return undefined
      const payload = await response.json() as {
        display_name?: unknown
        address?: unknown
        status?: unknown
        regeocode?: { formatted_address?: unknown; addressComponent?: Record<string, unknown> }
      }
      if (config.reverseGeocodeProvider === 'amap') {
        const displayName = payload.regeocode?.formatted_address
        if (payload.status !== '1' || typeof displayName !== 'string' || !displayName.trim()) return undefined
        const address = payload.regeocode?.addressComponent
        return { displayName: displayName.trim(), address: address as Record<string, string> | undefined }
      }
      if (typeof payload.display_name !== 'string' || !payload.display_name.trim()) return undefined
      const address = payload.address && typeof payload.address === 'object'
        ? Object.fromEntries(Object.entries(payload.address as Record<string, unknown>).filter(([, value]) => typeof value === 'string')) as Record<string, string>
        : undefined
      return { displayName: payload.display_name.trim(), address }
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  })
  let latest: LocationSnapshot | undefined

  return {
    async getCurrent() {
      latest = undefined
      const fix = await read(timeoutMs)
      if (!validFix(fix)) throw new Error('定位服务返回的坐标或精度无效。')
      const capturedAt = now()
      latest = { ...fix, capturedAt, expiresAt: capturedAt + cacheTtlMs }
      return { ...latest }
    },
    async reverseGeocode(snapshot = latest) {
      if (!snapshot || now() >= snapshot.expiresAt) return undefined
      return reverseGeocode(snapshot)
    },
    getLatest() {
      if (!latest || now() >= latest.expiresAt) {
        latest = undefined
        return undefined
      }
      return { ...latest }
    },
    clear() { latest = undefined },
  }
}

function parseNoArguments(reason: string): boolean {
  const trimmed = reason.trim()
  if (!trimmed) return true
  try {
    const args: unknown = JSON.parse(trimmed)
    return typeof args === 'object' && args !== null && !Array.isArray(args) && Object.keys(args).length === 0
  } catch {
    // The legacy /act protocol carries a human-readable reason instead of an
    // arguments object. location.current has no parameters, so that form is
    // valid as long as it is not a JSON value that contains arguments.
    return !/^[\[{"\d-]|^(?:true|false|null)\b/u.test(trimmed)
  }
}

export function createCurrentLocationHandler(location: LocationService): ActionHandler {
  return {
    name: 'location.current',
    action: 'location.current',
    llmDescription: '获取本机当前定位，并在逆地理服务可用时返回人类可读地址、纬度和经度，供后续附近查询使用。只在用户请求涉及当前位置或附近地点时调用；无参数，JSON 参数为 {}。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(decision: ActionExecution): Promise<ActionResult> {
      if (!parseNoArguments(decision.reason)) {
        return {
          success: false,
          action: decision.action,
          decisionId: decision.decisionId,
          sourceEventId: decision.eventId,
          error: 'location.current 不接受参数',
          errorInfo: { code: 'INVALID_ARGUMENT', retryable: true, message: 'location.current 不接受参数' },
          message: '读取当前位置的参数格式无效。',
          executedAt: Date.now(),
        }
      }

      try {
        const snapshot = await location.getCurrent()
        const ttlMinutes = Math.max(1, Math.round((snapshot.expiresAt - snapshot.capturedAt) / 60_000))
        let reverseGeocode: ReverseGeocodeResult | undefined
        try {
          reverseGeocode = await location.reverseGeocode(snapshot)
        } catch {
          reverseGeocode = undefined
        }
        const addressMessage = reverseGeocode?.displayName
          ? `，大致位置：${reverseGeocode.displayName}`
          : '，暂未取得人类可读地址'
        return {
          success: true,
          action: decision.action,
          decisionId: decision.decisionId,
          sourceEventId: decision.eventId,
          message: `已获取本机当前位置${addressMessage}；纬度 ${snapshot.latitude}，经度 ${snapshot.longitude}；定位精度约 ${Math.round(snapshot.accuracyMeters)} 米，有效期约 ${ttlMinutes} 分钟。`,
          data: { kind: 'location-fix', values: { latitude: snapshot.latitude, longitude: snapshot.longitude, accuracyMeters: Math.round(snapshot.accuracyMeters), capturedAt: snapshot.capturedAt, expiresAt: snapshot.expiresAt, ...(reverseGeocode ? { displayName: reverseGeocode.displayName, address: reverseGeocode.address } : {}) } },
          metadata: { latitude: snapshot.latitude, longitude: snapshot.longitude, accuracyMeters: Math.round(snapshot.accuracyMeters), capturedAt: snapshot.capturedAt, expiresAt: snapshot.expiresAt, ...(reverseGeocode ? { displayName: reverseGeocode.displayName, address: reverseGeocode.address } : {}) },
          executedAt: Date.now(),
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : '定位服务不可用'
        return {
          success: false,
          action: decision.action,
          decisionId: decision.decisionId,
          sourceEventId: decision.eventId,
          error: detail,
          errorInfo: { code: /超时|timeout/i.test(detail) ? 'TIMEOUT' : /权限|permission/i.test(detail) ? 'AUTH_FAILED' : 'TOOL_UNAVAILABLE', retryable: /超时|timeout/i.test(detail), message: detail },
          message: detail,
          executedAt: Date.now(),
        }
      }
    },
  }
}
