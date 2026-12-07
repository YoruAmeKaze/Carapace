export function intentionWakeTime(text: string, now = Date.now()): number | undefined {
  const relative = text.match(/(?:在|再|过)?\s*(\d+(?:\.\d+)?)\s*(秒钟?|分钟|小时|seconds?|minutes?|hours?)\s*(?:后|later|from now)/iu)
  if (relative) {
    const unit = relative[2]!.toLowerCase()
    const multiplier = /^(秒|second)/u.test(unit) ? 1000 : /^(分钟|minute)/u.test(unit) ? 60_000 : 3_600_000
    const result = now + Number(relative[1]) * multiplier
    return Number.isFinite(result) && result > now ? result : undefined
  }
  const absolute = text.match(/\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)/u)
  if (absolute) {
    const result = Date.parse(absolute[0])
    return Number.isFinite(result) && result > now ? result : undefined
  }
  const tomorrow = /明天|tomorrow/iu.test(text)
  const clock = text.match(/(?:(早上|上午|中午|下午|晚上)\s*)?(\d{1,2})(?:点|:)(?:(\d{1,2})(?:分)?)?/u)
  if (!clock || (!tomorrow && !/今天|today/iu.test(text))) return undefined
  let hour = Number(clock[2])
  const minute = Number(clock[3] ?? 0)
  if (hour > 23 || minute > 59) return undefined
  if (clock[1] && ['下午', '晚上', '中午'].includes(clock[1]) && hour < 12) hour += 12
  const target = new Date(now)
  if (tomorrow) target.setDate(target.getDate() + 1)
  target.setHours(hour, minute, 0, 0)
  return target.getTime() > now ? target.getTime() : undefined
}
