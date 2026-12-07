import type { InfoAgent, InfoResult } from '../types.js'

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown, max: number): string => typeof value === 'string' ? value.trim().slice(0, max) : ''
const fail = (code: string, message: string, retryable = false): InfoResult<never> => ({ ok: false, error: { code, message, retryable } })

async function json(fetcher: typeof fetch, url: string | URL, init: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetcher(url, { ...init, redirect: 'error' })
  if (!response.ok || !response.body) throw new Error('Provider request failed')
  let bytes = 0
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let body = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > 512 * 1024) { await reader.cancel(); throw new Error('Provider response too large') }
    body += decoder.decode(value, { stream: true })
  }
  return object(JSON.parse(body + decoder.decode()))
}

export function createWebSearchAgent(apiKey: string, fetcher: typeof fetch = fetch): InfoAgent {
  return {
    meta: {
      name: 'web.search', description: '搜索公开网页，仅返回标题、链接和搜索摘要', backend: 'remote-http', timeoutMs: 12_000,
      inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } }, outputSchema: { type: 'object' },
    },
    async execute(req, deps) {
      const started = Date.now()
      const query = text(object(req.input).query, 301)
      if (!query || query.length > 300) return fail('BAD_INPUT', '查询长度须为 1–300 字符')
      try {
        const result = await json(fetcher, 'https://google.serper.dev/search', {
          method: 'POST', headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ q: query, num: 5 }), signal: deps.signal,
        })
        if (result.organic !== undefined && !Array.isArray(result.organic)) return fail('BAD_OUTPUT', '搜索返回格式不正确')
        const results = (Array.isArray(result.organic) ? result.organic : []).slice(0, 5).flatMap(raw => {
          const row = object(raw)
          const title = text(row.title, 180)
          const link = text(row.link, 2049)
          if (!title || link.length > 2048) return []
          try {
            const url = new URL(link)
            if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return []
          } catch { return [] }
          return [{ title, url: link, snippet: text(row.snippet, 400) }]
        })
        return { ok: true, data: { results }, source: 'serper', tookMs: Date.now() - started }
      } catch { return fail('PROVIDER_FAILED', '搜索服务暂时不可用', true) }
    },
  }
}

export function createWeatherAgent(fetcher: typeof fetch = fetch): InfoAgent {
  return {
    meta: {
      name: 'weather.forecast', description: '按城市查询当地今天起最多 7 天的天气预报', backend: 'remote-http', timeoutMs: 12_000,
      inputSchema: { type: 'object', required: ['city'], properties: { city: { type: 'string' }, days: { type: 'integer' }, countryCode: { type: 'string' } } },
      outputSchema: { type: 'object' },
    },
    async execute(req, deps) {
      const started = Date.now()
      const input = object(req.input)
      const city = text(input.city, 81)
      const countryCode = text(input.countryCode, 3).toUpperCase()
      const days = input.days ?? 2
      if (city.length < 2 || city.length > 80 || !Number.isInteger(days) || Number(days) < 1 || Number(days) > 7 || (input.countryCode !== undefined && !/^[A-Z]{2}$/.test(countryCode))) return fail('BAD_INPUT', '需要城市名、可选国家代码及 1–7 天')
      try {
        const geo = new URL('https://geocoding-api.open-meteo.com/v1/search')
        geo.search = new URLSearchParams({ name: city, count: '5', language: 'zh', ...(countryCode ? { countryCode } : {}) }).toString()
        const found = await json(fetcher, geo, { signal: deps.signal })
        const place = object(Array.isArray(found.results) ? found.results[0] : undefined)
        const latitude = place.latitude
        const longitude = place.longitude
        if (typeof latitude !== 'number' || !Number.isFinite(latitude) || Math.abs(latitude) > 90 || typeof longitude !== 'number' || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return fail('LOCATION_NOT_FOUND', '未找到该城市')
        const forecast = new URL('https://api.open-meteo.com/v1/forecast')
        forecast.search = new URLSearchParams({ latitude: String(latitude), longitude: String(longitude), timezone: 'auto', forecast_days: String(days), daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' }).toString()
        const data = await json(fetcher, forecast, { signal: deps.signal })
        const daily = object(data.daily)
        const at = (key: string, i: number): number | null => {
          const values = daily[key]
          const value = Array.isArray(values) ? values[i] : undefined
          return typeof value === 'number' && Number.isFinite(value) ? value : null
        }
        const dates = daily.time
        if (!Array.isArray(dates) || dates.length !== days || !dates.every(date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))) return fail('BAD_OUTPUT', '天气返回格式不正确')
        const forecastDays = dates.map((date, i) => ({ date, weatherCode: at('weather_code', i), maxC: at('temperature_2m_max', i), minC: at('temperature_2m_min', i), precipitationPercent: at('precipitation_probability_max', i) }))
        if (forecastDays.some(day => day.maxC === null || day.minC === null)) return fail('BAD_OUTPUT', '天气数据缺失')
        return { ok: true, data: { city: text(place.name, 100) || city, region: text(place.admin1, 100), countryCode: text(place.country_code, 2), timezone: text(data.timezone, 80), days: forecastDays }, source: 'open-meteo', tookMs: Date.now() - started }
      } catch { return fail('PROVIDER_FAILED', '天气服务暂时不可用', true) }
    },
  }
}
