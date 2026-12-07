import type { ActionHandler, ActionResult } from '../types/action.js'
import type { ActionExecution } from '../types/action.js'
import type { LocationService } from './location.js'

export interface OrderMcpProviderConfig {
  enabled: boolean
  endpoint: string
  token: string
}

export interface OrderMcpConfig {
  luckin: OrderMcpProviderConfig
  mcd: OrderMcpProviderConfig
}

export interface OrderMcpLogger {
  info(msg: string, ...args: unknown[]): void
  warn(msg: string, ...args: unknown[]): void
}

export interface OrderMcpService {
  initialize(): Promise<void>
  availableActions(): string[]
  toolSchemas(): Array<{ action: string; description: string; inputSchema: Record<string, unknown> }>
  describeActions(): string[]
  execute(action: string, args: Record<string, unknown>): Promise<{ message: string; data?: ActionResult['data'] }>
  luckinCancellationHandler(): ActionHandler | undefined
  mcdCancellationHandler(): ActionHandler | undefined
  dispose(): void
}

interface McpTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  annotations?: { readOnlyHint?: boolean }
}

function validCancellationTool(tool: McpTool | undefined, provider: 'luckin' | 'mcd'): tool is McpTool {
  if (!tool || tool.annotations?.readOnlyHint === true || !tool.inputSchema || typeof tool.inputSchema !== 'object' || Array.isArray(tool.inputSchema)) return false
  const schema = tool.inputSchema
  const properties = schema.properties
  if (schema.type !== 'object' || (schema.additionalProperties !== false && (provider !== 'mcd' || schema.additionalProperties !== undefined)) || !properties || typeof properties !== 'object' || Array.isArray(properties)) return false
  const expected = provider === 'luckin' ? ['orderId'] : ['cancelReasonCode', 'orderId']
  const keys = Object.keys(properties).sort()
  if (keys.length !== expected.length || keys.some((key, i) => key !== expected[i]) || !Array.isArray(schema.required) || schema.required.length !== expected.length || [...schema.required].sort().some((key, i) => key !== expected[i])) return false
  return expected.every(key => {
    const property = (properties as Record<string, unknown>)[key]
    return !!property && typeof property === 'object' && !Array.isArray(property) && (property as Record<string, unknown>).type === 'string'
  })
}

interface ProviderToolSpec {
  prefix: string
  actions: Record<string, { tool: string; description: string; input: string }>
}

interface ProviderSpec {
  label: string
  endpoint: string
  token: string
  enabled: boolean
  tools: Record<string, { action: string; tool: string; description: string; input: string }>
  fixedArgs?: (action: string, input: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>
}

const PROVIDER_ACTIONS: Record<'luckin' | 'mcd', ProviderToolSpec> = {
  luckin: {
    prefix: 'luckin.coffee',
    actions: {
      'luckin.coffee.queryShopList': { tool: 'queryShopList', description: '查询当前位置附近的瑞幸门店。先通过 location.current 获取本机位置，不询问用户索取坐标。', input: '{"deptName":"城市或门店关键词（可选）"}' },
      'luckin.coffee.searchProductForMcp': { tool: 'searchProductForMcp', description: '按门店查询瑞幸商品。', input: '{"deptId":门店ID,"query":"商品关键词"}' },
      'luckin.coffee.queryProductDetailInfo': { tool: 'queryProductDetailInfo', description: '查询瑞幸单个商品详情。', input: '{"deptId":门店ID,"productId":商品ID}' },
      'luckin.coffee.previewOrder': { tool: 'previewOrder', description: '只试算瑞幸订单，不创建订单。', input: '{"deptId":门店ID,"productList":[{"amount":数量,"productId":商品ID,"skuCode":"规格码"}]}' },
      'luckin.coffee.queryOrderDetailInfo': { tool: 'queryOrderDetailInfo', description: '查询瑞幸订单状态。', input: '{"orderId":"订单号"}' },
    },
  },
  mcd: {
    prefix: 'mcdonalds',
    actions: {
      'mcdonalds.query-nearby-stores': { tool: 'query-nearby-stores', description: '按城市和地标查询麦当劳到店门店。', input: '{"beType":1或5,"city":"城市","keyword":"地标或区域"}' },
      'mcdonalds.query-meals': { tool: 'query-meals', description: '查询指定麦当劳门店菜单。', input: '{"storeCode":"门店码","beType":1或2或5或6,"orderType":1或2,"beCode":"按实时 schema 需要时填写"}' },
      'mcdonalds.query-meal-detail': { tool: 'query-meal-detail', description: '查询麦当劳餐品详情。', input: '{"storeCode":"门店码","beType":... ,"orderType":... ,"code":"餐品码"}' },
      'mcdonalds.calculate-price': { tool: 'calculate-price', description: '只试算麦当劳价格，不创建订单。', input: '{"storeCode":"门店码","beType":... ,"orderType":... ,"items":[{"productCode":"餐品码","quantity":数量}]}' },
      'mcdonalds.query-order': { tool: 'query-order', description: '查询麦当劳订单状态。', input: '{"orderId":"订单号"}' },
      'mcdonalds.query-store-coupons': { tool: 'query-store-coupons', description: '查询指定门店可用优惠，不领取或兑换。', input: '{"storeCode":"门店码","beType":... ,"orderType":...}' },
      'mcdonalds.now-time-info': { tool: 'now-time-info', description: '查询麦当劳服务端当前时间。', input: '{}' },
    },
  },
}

const CHINESE_LABELS: Record<string, string> = {
  deptName: '门店', storeName: '门店', store_name: '门店', name: '名称',
  deptId: '门店ID', storeCode: '门店码', beCode: '业务码', productName: '商品',
  product_name: '商品', productId: '商品ID', productCode: '商品码', skuCode: '规格码',
  price: '价格', totalPrice: '总价', payableAmount: '应付', status: '状态',
  orderStatus: '订单状态', orderId: '订单号', distance: '距离', isOpen: '营业中',
  openStatus: '营业状态', categoryName: '分类', message: '说明', success: '成功',
  businessStatus: '营业中', businessStartTime: '营业开始', businessEndTime: '营业结束',
  reservation: '支持预约', reservationOptionText: '预约时段', date: '日期', today: '今天',
  code: '状态码', total: '数量', count: '数量', description: '说明',
}

const STORE_ADDRESS_ACTIONS = new Set(['luckin.coffee.queryShopList', 'mcdonalds.query-nearby-stores'])

function validateAgainstSchema(value: unknown, schemaValue: unknown, path = 'arguments'): string | null {
  if (typeof schemaValue !== 'object' || schemaValue === null || Array.isArray(schemaValue)) return `${path}: invalid server schema`
  const schema = schemaValue as Record<string, unknown>
  const type = schema.type
  if (schema.enum && Array.isArray(schema.enum) && !schema.enum.some((x) => Object.is(x, value))) return `${path}: value not in allowed enum`
  if (type === 'object' || (!type && schema.properties)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return `${path}: expected object`
    const obj = value as Record<string, unknown>
    const properties = (schema.properties && typeof schema.properties === 'object') ? schema.properties as Record<string, unknown> : {}
    const required = Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === 'string') : []
    for (const key of required) if (!(key in obj)) return `${path}.${key}: required`
    if (schema.additionalProperties === false) for (const key of Object.keys(obj)) if (!(key in properties)) return `${path}.${key}: unexpected property`
    for (const [key, child] of Object.entries(obj)) {
      if (!(key in properties)) continue
      const error = validateAgainstSchema(child, properties[key], `${path}.${key}`)
      if (error) return error
    }
    return null
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return `${path}: expected array`
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return `${path}: too few items`
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return `${path}: too many items`
    if (schema.items !== undefined) for (let i = 0; i < value.length; i++) {
      const error = validateAgainstSchema(value[i], schema.items, `${path}[${i}]`)
      if (error) return error
    }
    return null
  }
  if (type === 'string' && typeof value !== 'string') return `${path}: expected string`
  if (type === 'integer' && !Number.isInteger(value)) return `${path}: expected integer`
  if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return `${path}: expected number`
  if (type === 'boolean' && typeof value !== 'boolean') return `${path}: expected boolean`
  return null
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (typeof value === 'object' && value !== null) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`
  return JSON.stringify(value)
}

function parseRpcResponse(raw: string): Record<string, unknown> {
  const dataLine = raw.split(/\r?\n/).find((line) => line.startsWith('data:'))
  const body = dataLine ? dataLine.slice(5).trim() : raw.trim()
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error()
    return parsed as Record<string, unknown>
  } catch { throw new Error('MCP returned an invalid JSON-RPC response') }
}

function extractJsonPayload(text: string): unknown | undefined {
  const start = text.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === '{') depth++
    if (char === '}') depth--
    if (depth === 0) { try { return JSON.parse(text.slice(start, i + 1)) } catch { return undefined } }
  }
  return undefined
}

function formatResult(action: string, content: unknown): string {
  const chunks = Array.isArray(content) ? content : []
  const texts = chunks.flatMap((item) => typeof item === 'object' && item !== null && typeof (item as { text?: unknown }).text === 'string' ? [(item as { text: string }).text] : [])
  if (!texts.length) return '查询已完成，但服务未返回可展示的数据。'
  const summaries: string[] = []
  const plainTexts: string[] = []
  for (const text of texts) {
    const parsed = extractJsonPayload(text)
    if (parsed === undefined) {
      const cleaned = text.replace(/\r/g, '').split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 16).join('\n')
      if (cleaned && !cleaned.startsWith('{') && !cleaned.startsWith('[')) plainTexts.push(cleaned.slice(0, 1_500))
      continue
    }
    const allowed = new Set(Object.keys(CHINESE_LABELS))
    if (STORE_ADDRESS_ACTIONS.has(action)) allowed.add('address')
    const lines: string[] = []
    const visit = (node: unknown, depth: number) => {
      if (depth > 5 || lines.length >= 45) return
      if (Array.isArray(node)) { for (const item of node.slice(0, 8)) visit(item, depth + 1); return }
      if (typeof node !== 'object' || node === null) return
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (allowed.has(key) && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) lines.push(`${CHINESE_LABELS[key] ?? key}：${String(value).slice(0, 160)}`)
        else if (typeof value === 'object' && value !== null) visit(value, depth + 1)
      }
    }
    visit(parsed, 0)
    if (lines.length) summaries.push([...new Set(lines)].slice(0, 24).join('\n'))
  }
  if (!summaries.length && plainTexts.length) return plainTexts.join('\n').slice(0, 1_500)
  if (!summaries.length) return '查询已返回，但响应结构暂未识别；为避免展示未经整理的原始报文，暂不展开内容。'
  return summaries.join('\n\n').slice(0, 3_500)
}

function extractStructuredData(action: string, content: unknown): ActionResult['data'] | undefined {
  const allowed = new Set(['deptId', 'deptName', 'storeCode', 'storeName', 'productId', 'productName', 'productCode', 'skuCode', 'distance', 'address', 'isOpen', 'price', 'totalPrice', 'status', 'orderId'])
  const values: Record<string, unknown> = {}
  const visit = (node: unknown, depth = 0) => {
    if (depth > 6 || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const item of node.slice(0, 20)) visit(item, depth + 1); return }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (allowed.has(key) && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) { if (!(key in values)) values[key] = value }
      else visit(value, depth + 1)
    }
  }
  for (const block of Array.isArray(content) ? content : []) {
    if (typeof block !== 'object' || block === null || typeof (block as { text?: unknown }).text !== 'string') continue
    const parsed = extractJsonPayload((block as { text: string }).text)
    if (parsed !== undefined) visit(parsed)
  }
  if (!Object.keys(values).length) return undefined
  return { kind: action.includes('queryShopList') || action.includes('query-nearby-stores') ? 'store-list' : action.includes('query-meals') ? 'menu' : 'provider-query', values }
}

class ProviderClient {
  private tools = new Map<string, McpTool>()
  private signatures = new Map<string, string>()
  private requestId = 1
  private sessionId: string | undefined
  private initialized = false
  private disposed = false
  private activeActions = new Set<string>()
  constructor(private readonly spec: ProviderSpec, private readonly logger?: OrderMcpLogger) {}

  async initialize(): Promise<void> {
    if (!this.spec.enabled || !this.spec.token) return
    const init = await this.post('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'carapace-order-actions', version: '1.0.0' } })
    const result = init.result as Record<string, unknown> | undefined
    if (!result || typeof result.protocolVersion !== 'string') throw new Error(`${this.spec.label}: invalid initialize result`)
    await this.post('notifications/initialized')
    await this.refreshTools()
    this.initialized = true
    this.logger?.info('[order-mcp:%s] 已核验只读工具 schema（%d 项）', this.spec.label, this.tools.size)
  }
  actions(): string[] { return this.initialized && !this.disposed ? [...this.activeActions] : [] }
  getToolSchema(name: string): McpTool | undefined { return this.tools.get(name) }

  async call(action: string, input: Record<string, unknown>): Promise<{ message: string; data?: ActionResult['data'] }> {
    if (!this.initialized || this.disposed) throw new Error('该点餐 MCP 服务未就绪')
    const mapping = this.spec.tools[action]
    if (!mapping || !this.activeActions.has(action)) throw new Error('官方服务当前未提供此只读工具')
    const args = await (this.spec.fixedArgs?.(action, input) ?? input)
    await this.refreshTools()
    const tool = this.tools.get(mapping.tool)
    if (!this.activeActions.has(action) || !tool) throw new Error('官方服务当前未提供此只读工具')
    const validation = validateAgainstSchema(args, tool.inputSchema)
    if (validation) throw new Error(`查询参数未通过官方 schema 校验：${validation}`)
    const response = await this.post('tools/call', { name: mapping.tool, arguments: args })
    const result = response.result as Record<string, unknown> | undefined
    if (!result || result.isError === true) throw new Error('官方服务未能完成只读查询')
    const structured = result.structuredContent
    if (structured !== undefined) {
      if (typeof structured !== 'object' || structured === null || Array.isArray(structured)) throw new Error('官方服务返回无效的结构化结果')
      if ((structured as Record<string, unknown>).success === false) throw new Error('官方服务返回业务失败状态')
    }
    if (Array.isArray(result.content)) for (const block of result.content) {
      if (typeof block !== 'object' || block === null || typeof (block as { text?: unknown }).text !== 'string') continue
      const payload = extractJsonPayload((block as { text: string }).text)
      if (typeof payload === 'object' && payload !== null && !Array.isArray(payload) && (payload as Record<string, unknown>).success === false) throw new Error('官方服务返回业务失败状态')
    }
    if (action === 'mcdonalds.calculate-price') {
      if (structured === undefined) throw new Error('麦当劳试算未返回有效结构化结果')
      const data = (structured as Record<string, unknown>).data as Record<string, unknown> | undefined
      const price = data?.price
      if ((structured as Record<string, unknown>).success !== true || typeof price !== 'number' || !Number.isSafeInteger(price) || price < 0) throw new Error('麦当劳试算未返回有效应付金额')
      const products = (Array.isArray(data?.productList) ? data.productList : []).slice(0, 8).flatMap(item => {
        const name = item?.productName
        const quantity = item?.quantity
        return typeof name === 'string' && Number.isSafeInteger(quantity) && quantity > 0 ? [`${name.replace(/[\r\n]/g, ' ').slice(0, 120)} × ${quantity}`] : []
      })
      const yuan = `${Math.floor(price / 100)}.${String(price % 100).padStart(2, '0')}`
      return { message: [`麦当劳试算应付：¥${yuan}（未下单）`, ...products].join('\n'), data: { kind: 'provider-query', values: { totalMinorUnits: price, currency: 'CNY' } } }
    }
    const content = structured === undefined ? result.content : [{ type: 'text', text: JSON.stringify(structured) }]
    return { message: formatResult(action, content), data: extractStructuredData(action, content) }
  }

  cancellationHandler(provider: 'luckin' | 'mcd'): ActionHandler | undefined {
    const action = `order.${provider}.cancel`
    const toolName = provider === 'luckin' ? 'cancelOrder' : 'cancel-order'
    const brand = provider === 'luckin' ? '瑞幸' : '麦当劳'
    if (!this.initialized || this.disposed || !validCancellationTool(this.tools.get(toolName), provider)) return undefined
    const client = this
    return {
      name: `${provider}-cancel`, action, requiresConfirmation: true,
      llmDescription: `取消指定${brand}订单。用户须明确发送“取消${brand}订单 <订单号>”；需再次确认。参数：{"orderId":"完整订单号"}。`,
      async execute(input) { return { success: false, action, decisionId: input.decisionId, error: 'CONFIRMATION_REQUIRED', executedAt: Date.now() } },
      async prepareConfirmation(input, identity) {
        if (!identity.sessionId.startsWith('dashboard:') && !identity.sessionId.startsWith('qq:')) throw new Error('owner channel required')
        const orderId = input.arguments?.orderId
        if (Object.keys(input.arguments ?? {}).length !== 1 || typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(orderId)) throw new Error('invalid order id')
        const request = (provider === 'luckin'
          ? /^(?:请\s*)?(?:帮我\s*)?(?:取消|撤销)\s*瑞幸\s*订单(?:号)?[:：]?\s*([A-Za-z0-9_-]{1,100})[。！!]?$/u
          : /^(?:请\s*)?(?:帮我\s*)?(?:取消|撤销)\s*麦当劳\s*订单(?:号)?[:：]?\s*([A-Za-z0-9_-]{1,100})[。！!]?$/u).exec(identity.text.trim())
          ?? (provider === 'luckin' ? /^(?:please\s+)?cancel\s+luckin\s+order\s+([A-Za-z0-9_-]{1,100})[.!]?$/i : /^(?:please\s+)?cancel\s+mcdonalds\s+order\s+([A-Za-z0-9_-]{1,100})[.!]?$/i).exec(identity.text.trim())
        if (request?.[1] !== orderId) throw new Error('explicit request required')
        const args = provider === 'luckin' ? { orderId } : { orderId, cancelReasonCode: '1' }
        await client.refreshTools()
        const tool = client.tools.get(toolName)
        if (!validCancellationTool(tool, provider) || validateAgainstSchema(args, tool.inputSchema)) throw new Error('cancel tool unavailable')
        const signature = stableJson(tool.inputSchema)
        const expiresAt = Date.now() + 60_000
        let consumed = false
        return {
          summary: `取消${brand}${provider === 'mcd' ? '非商城' : ''}订单 ${orderId}${provider === 'mcd' ? '，取消原因：改主意了' : ''}。取消后可能无法恢复`, expiresAt,
          async execute() {
            const base = { action, decisionId: input.decisionId, sourceEventId: input.sourceEventId ?? input.eventId, executedAt: Date.now() }
            if (consumed) return { ...base, success: false, error: 'CONFIRMATION_REQUIRED' }
            consumed = true
            try {
              if (!client.initialized || client.disposed) throw new Error('unavailable')
              await client.refreshTools()
              const current = client.tools.get(toolName)
              if (client.disposed || Date.now() >= expiresAt || !validCancellationTool(current, provider) || stableJson(current.inputSchema) !== signature || validateAgainstSchema(args, current.inputSchema)) throw new Error('schema changed or preview expired')
            } catch { return { ...base, success: false, error: 'CANCEL_TOOL_UNAVAILABLE', message: `取消未提交：${brand}服务或工具定义不可用。` } }
            try {
              const response = await client.post('tools/call', { name: toolName, arguments: args })
              const result = response.result as { isError?: unknown; content?: unknown } | undefined
              if (!result || result.isError === true || !Array.isArray(result.content)) throw new Error('unknown')
              const block = result.content.length === 1 ? result.content[0] as { type?: unknown; text?: unknown } | null : undefined
              if (block?.type !== 'text' || typeof block.text !== 'string') throw new Error('unknown')
              const payload: unknown = JSON.parse(block.text)
              if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('unknown')
              const reply = payload as Record<string, unknown>
              if (reply.success !== true) throw new Error('unknown')
              if (provider === 'mcd') {
                const data = reply.data as { cancelResult?: unknown; orderId?: unknown } | undefined
                if (reply.code !== 200 || !data || (data.orderId != null && data.orderId !== '' && data.orderId !== orderId)) throw new Error('unknown')
                if (data.cancelResult === false) return { ...base, success: false, error: 'ORDER_CANCEL_REJECTED', message: '麦当劳返回取消失败，请查询订单状态。' }
                if (data.cancelResult !== true) throw new Error('unknown')
              }
              return { ...base, success: true, message: `${brand}订单 ${orderId} 的取消请求已成功，建议查询订单状态确认。` }
            } catch { return { ...base, success: false, error: 'ORDER_STATUS_UNKNOWN', errorInfo: { code: 'UNKNOWN_RESULT', retryable: false, message: '取消结果未知，请先查询订单状态。' }, message: '取消结果未知，请先查询订单状态，不要重复提交。' } }
          },
        }
      },
    }
  }

  dispose(): void { this.disposed = true; this.tools.clear(); this.signatures.clear(); this.activeActions.clear() }

  private async refreshTools(): Promise<void> {
    const response = await this.post('tools/list', {})
    const result = response.result as Record<string, unknown> | undefined
    const tools = result?.tools
    if (!Array.isArray(tools)) throw new Error(`${this.spec.label}: invalid tools/list response`)
    const next = new Map<string, McpTool>()
    for (const raw of tools) {
      if (typeof raw !== 'object' || raw === null) continue
      const tool = raw as McpTool
      if (typeof tool.name === 'string') next.set(tool.name, tool)
    }
    this.activeActions.clear()
    const valid = new Map<string, McpTool>()
    for (const [action, mapping] of Object.entries(this.spec.tools)) {
      const tool = next.get(mapping.tool)
      if (!tool) {
        this.logger?.warn('[order-mcp:%s] tools/list 未提供 Action 对应工具：%s', this.spec.label, mapping.tool)
        continue
      }
      if (typeof tool.inputSchema !== 'object' || tool.inputSchema === null || tool.annotations?.readOnlyHint === false) {
        this.logger?.warn('[order-mcp:%s] 工具不可作为只读 Action 注册：%s', this.spec.label, mapping.tool)
        continue
      }
      const signature = stableJson(tool.inputSchema)
      const previous = this.signatures.get(mapping.tool)
      if (previous && previous !== signature) {
        this.logger?.warn('[order-mcp:%s] schema changed，暂不注册工具：%s', this.spec.label, mapping.tool)
        continue
      }
      this.signatures.set(mapping.tool, signature)
      valid.set(mapping.tool, tool)
      this.activeActions.add(action)
    }
    this.tools = next
  }

  private async post(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = method.startsWith('notifications/') ? undefined : this.requestId++
    const body = JSON.stringify(id === undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params })
    const headers: Record<string, string> = { Authorization: `Bearer ${this.spec.token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-03-26' }
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId
    let response: Response
    try { response = await fetch(this.spec.endpoint, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(20_000) }) }
    catch { throw new Error(`${this.spec.label}: MCP connection failed`) }
    const sessionId = response.headers.get('Mcp-Session-Id')
    if (sessionId) this.sessionId = sessionId
    if (!response.ok) throw new Error(`${this.spec.label}: MCP HTTP ${response.status}`)
    if (id === undefined) return {}
    const rpc = parseRpcResponse(await response.text())
    if (rpc.jsonrpc !== '2.0' || rpc.id !== id || rpc.error) throw new Error(`${this.spec.label}: MCP request failed`)
    return rpc
  }
}

export function createOrderMcpService(config: OrderMcpConfig, logger?: OrderMcpLogger, location?: Pick<LocationService, 'getLatest'>): OrderMcpService {
  const luckin = new ProviderClient({
    label: '瑞幸', endpoint: config.luckin.endpoint, token: config.luckin.token, enabled: config.luckin.enabled,
    tools: Object.fromEntries(Object.entries(PROVIDER_ACTIONS.luckin.actions).map(([action, item]) => [action, { ...item, action, input: item.input }])),
    fixedArgs: (action, input) => {
      if (action === 'luckin.coffee.queryShopList') {
        const hasLatitude = Number.isFinite(input.latitude)
        const hasLongitude = Number.isFinite(input.longitude)
        if (hasLatitude !== hasLongitude) throw new Error('瑞幸门店查询的 latitude 和 longitude 必须同时提供。')
        if (hasLatitude && hasLongitude) return input
        const current = location?.getLatest()
        if (!current) throw new Error('没有有效的本机定位；请先通过 location.current 获取当前位置，或传入 latitude 和 longitude。')
        return { ...input, longitude: current.longitude, latitude: current.latitude }
      }
      return input
    },
  }, logger)
  const mcd = new ProviderClient({
    label: '麦当劳', endpoint: config.mcd.endpoint, token: config.mcd.token, enabled: config.mcd.enabled,
    tools: Object.fromEntries(Object.entries(PROVIDER_ACTIONS.mcd.actions).map(([action, item]) => [action, { ...item, action, input: item.input }])),
    fixedArgs: (action, input) => {
      if (action === 'mcdonalds.query-nearby-stores') {
        if (typeof input.city !== 'string' || !input.city.trim() || typeof input.keyword !== 'string' || !input.keyword.trim()) throw new Error('麦当劳门店查询需要城市和地标/区域')
        return { ...input, searchType: 2 }
      }
      if (['mcdonalds.query-meals', 'mcdonalds.query-meal-detail', 'mcdonalds.calculate-price', 'mcdonalds.query-store-coupons'].includes(action)) {
        const beType = input.beType
        const orderType = input.orderType
        if (![1, 2, 5, 6].includes(Number(beType))) throw new Error('麦当劳履约类型无效')
        const requiredOrderType = beType === 1 || beType === 5 ? 1 : 2
        if (orderType !== requiredOrderType) throw new Error('麦当劳履约类型与订单类型不匹配')
        if ((beType === 2 || beType === 5 || beType === 6) && (typeof input.beCode !== 'string' || !input.beCode)) throw new Error('当前麦当劳履约类型需要服务返回的 beCode')
        if (beType === 1 && input.beCode !== undefined) throw new Error('到店自取不可传 beCode')
      }
      return input
    },
  }, logger)
  const clients = { luckin, mcd }
  const providerFor = (action: string) => action.startsWith('luckin.coffee.') || action === 'luckin.coffee.cancel' ? luckin : action.startsWith('mcdonalds.') ? mcd : undefined
  const allMappings = { ...Object.fromEntries(Object.entries(PROVIDER_ACTIONS.luckin.actions).map(([action, item]) => [action, { ...item, action, input: item.input }])), ...Object.fromEntries(Object.entries(PROVIDER_ACTIONS.mcd.actions).map(([action, item]) => [action, { ...item, action, input: item.input }])) }
  return {
    async initialize() {
      if (config.luckin.enabled && !config.luckin.token) logger?.warn('[order-mcp:瑞幸] 已启用但未配置 LUCKIN_COFFEE_TOKEN')
      if (config.mcd.enabled && !config.mcd.token) logger?.warn('[order-mcp:麦当劳] 已启用但未配置 MCDONALD_TOKEN')
      const results = await Promise.allSettled([config.luckin.enabled && config.luckin.token ? luckin.initialize() : Promise.resolve(), config.mcd.enabled && config.mcd.token ? mcd.initialize() : Promise.resolve()])
      results.forEach((result, i) => { if (result.status === 'rejected') logger?.warn('[order-mcp:%s] 服务未启用：%s', i === 0 ? '瑞幸' : '麦当劳', result.reason instanceof Error ? result.reason.message : '连接失败') })
    },
    luckinCancellationHandler: () => luckin.cancellationHandler('luckin'),
    mcdCancellationHandler: () => mcd.cancellationHandler('mcd'),
    availableActions: () => [...clients.luckin.actions(), ...clients.mcd.actions()],
    toolSchemas: () => [...clients.luckin.actions(), ...clients.mcd.actions()].flatMap(action => { const mapping = allMappings[action]; if (!mapping) return []; const tool = (action.startsWith('luckin.coffee.') ? luckin : mcd).getToolSchema(mapping.tool); return tool ? [{ action, description: mapping.description, inputSchema: tool.inputSchema }] : [] }),
    describeActions: () => describeOrderActions({ availableActions: () => [...clients.luckin.actions(), ...clients.mcd.actions()] } as OrderMcpService),
    async execute(action, args) { const client = providerFor(action); if (!client) throw new Error('未知点餐 Action'); return client.call(action, args) },
    dispose: () => { luckin.dispose(); mcd.dispose() },
  }
}
export interface OrderActionDeps { service: OrderMcpService; logger?: OrderMcpLogger }

function classifyOrderError(message: string): NonNullable<ActionResult['errorInfo']> {
  const code = /schema|required|unexpected|校验|参数/u.test(message) ? 'SCHEMA_MISMATCH' : /未就绪|unavailable|未提供|不可用/u.test(message) ? 'TOOL_UNAVAILABLE' : /timeout|超时/u.test(message) ? 'TIMEOUT' : 'REMOTE_BUSINESS_ERROR'
  return { code, retryable: code === 'TIMEOUT', message }
}

function fail(decision: ActionExecution, message: string): ActionResult {
  return { success: false, action: decision.action, decisionId: decision.decisionId, sourceEventId: decision.eventId, error: message, errorInfo: classifyOrderError(message), message: `这次查询没有完成：${message}`.slice(0, 800), executedAt: Date.now() }
}

export function createOrderActionHandlers(deps: OrderActionDeps): ActionHandler[] {
  return deps.service.availableActions().map((action): ActionHandler => ({
    action, name: `${action}-readonly`, llmDescription: describeAction(action), parameters: deps.service.toolSchemas().find(item => item.action === action)?.inputSchema,
    async execute(decision) {
      const startedAt = Date.now()
      deps.logger?.info('[order-action] 查询开始 action=%s decisionId=%s', action, decision.decisionId)
      try {
        const args: unknown = decision.arguments ?? JSON.parse(decision.reason)
        if (typeof args !== 'object' || args === null || Array.isArray(args)) return fail(decision, '查询参数必须是 JSON 对象')
        const result = await deps.service.execute(action, args as Record<string, unknown>)
        deps.logger?.info('[order-action] 查询结束 action=%s decisionId=%s success=true durationMs=%d', action, decision.decisionId, Date.now() - startedAt)
        return { success: true, action: decision.action, decisionId: decision.decisionId, sourceEventId: decision.eventId, message: result.message, data: result.data, executedAt: Date.now() }
      } catch (err) {
        const detail = err instanceof Error ? err.message : '查询失败'
        deps.logger?.warn('[order-action] 查询结束 action=%s decisionId=%s success=false durationMs=%d reason=%s', action, decision.decisionId, Date.now() - startedAt, detail.slice(0, 120))
        return fail(decision, detail)
      }
    },
  }))
}

function describeAction(action: string): string {
  const item = (PROVIDER_ACTIONS.luckin.actions as Record<string, { description: string; input: string }>)[action] ?? (PROVIDER_ACTIONS.mcd.actions as Record<string, { description: string; input: string }>)[action]
  return item ? `${item.description} 参数 JSON：${item.input}。仅执行当前注册的只读供应商查询；实际参数以本次 MCP schema 校验为准，不创建订单。` : '当前供应商只读查询。参数以运行时 MCP schema 为准。'
}

export function describeOrderActions(service: OrderMcpService): string[] {
  return service.availableActions().map((action) => {
    const item = (PROVIDER_ACTIONS.luckin.actions as Record<string, { description: string; input: string }>)[action] ?? (PROVIDER_ACTIONS.mcd.actions as Record<string, { description: string; input: string }>)[action]
    return item ? `- ${action}: ${item.description} 参数 JSON: ${item.input}` : `- ${action}`
  })
}
