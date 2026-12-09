import type { ContentPart, FinishReason, MessageContent, Usage } from '../contract.js'
import { asNumber, isRecord } from '../json.js'

/** 所有协议统一受管的请求头：由适配器按 API Key 或请求体生成，禁止用户自定义头覆盖或拼出重复值 */
export const MANAGED_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'host',
  'content-length',
  'content-type',
])

/**
 * 将用户自定义请求头合并进基础头集合：
 * 1. 按大小写不敏感过滤受管头；
 * 2. 写入前删除已有大小写不同的同名键，防止 Fetch `Headers` 将 `anthropic-version` / `Anthropic-Version`
 *    或 `accept` / `Accept` 合并拼接成 `"2023-06-01, 2024-01-01"`。
 */
export function mergeCustomHeaders(
  baseHeaders: Record<string, string>,
  extraHeaders: Record<string, string> | undefined,
  managedHeaders: ReadonlySet<string> = MANAGED_HEADERS,
): Record<string, string> {
  const out: Record<string, string> = { ...baseHeaders }
  if (!extraHeaders) return out
  for (const [rawKey, value] of Object.entries(extraHeaders)) {
    const key = rawKey.trim()
    if (!key) continue
    const lower = key.toLowerCase()
    if (managedHeaders.has(lower)) continue
    for (const existing of Object.keys(out)) {
      if (existing.toLowerCase() === lower) delete out[existing]
    }
    out[key] = value
  }
  return out
}

/** 去掉尾部斜杠；如果用户已经写到了具体端点，就不再重复拼。`?` 与 `#` 之后的部分原样保留 */
export function endpointUrl(baseUrl: string, endpoint: string): string {
  const base = baseUrl.trim()
  // 查询串本身可能以 /responses 或 /chat/completions 结尾，只检查路径。
  const split = base.search(/[?#]/)
  const path = (split < 0 ? base : base.slice(0, split)).replace(/\/+$/, '')
  const suffix = split < 0 ? '' : base.slice(split)
  return `${path.endsWith(endpoint) ? path : path + endpoint}${suffix}`
}

/** 切换两种 OpenAI 协议时，完整端点地址也能继续使用。 */
export function openAIEndpointUrl(baseUrl: string, endpoint: '/chat/completions' | '/responses'): string {
  const base = baseUrl.trim()
  const split = base.search(/[?#]/)
  const path = split < 0 ? base : base.slice(0, split)
  const suffix = split < 0 ? '' : base.slice(split)
  return endpointUrl(path.replace(/\/(?:chat\/completions|responses)\/*$/, '') + suffix, endpoint)
}

/** 非文本片段的 url：`data` + `media_type` 拼成 data URI；只有 url 时原样返回 */
export function partUrl(part: Exclude<ContentPart, { type: 'text' }>): string {
  if (part.url) return part.url
  if (!part.data) return ''
  const mediaType = part.media_type ?? 'application/octet-stream'
  return `data:${mediaType};base64,${part.data}`
}

/** 把消息内容统一成片段数组；字符串视为单个 text 片段（空字符串得到空数组） */
export function toParts(content: MessageContent | undefined): ContentPart[] {
  if (content === undefined) return []
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  return content
}

/** 内容里所有 text 片段拼起来的纯文本 */
export function textOf(content: MessageContent | undefined): string {
  if (content === undefined) return ''
  if (typeof content === 'string') return content
  return content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
}

/** 拉模型列表用：如果 base_url 写到了 chat 端点，退回到它的上一级 */
export function modelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim()
  let splitAt = -1
  for (const mark of ['?', '#']) {
    const at = trimmed.indexOf(mark)
    if (at >= 0 && (splitAt < 0 || at < splitAt)) splitAt = at
  }
  let path = splitAt >= 0 ? trimmed.slice(0, splitAt) : trimmed
  const suffix = splitAt >= 0 ? trimmed.slice(splitAt) : ''
  path = path.replace(/\/+$/, '')
  for (const endpoint of ['/chat/completions', '/responses', '/messages']) {
    if (path.endsWith(endpoint)) {
      path = path.slice(0, -endpoint.length)
      break
    }
  }
  return `${path}/models${suffix}`
}

export function openAIUsage(raw: unknown): Usage | undefined {
  if (!isRecord(raw)) return undefined
  const usage: Usage = {}
  const input = asNumber(raw['prompt_tokens'])
  const output = asNumber(raw['completion_tokens'])
  const total = asNumber(raw['total_tokens'])
  const details = isRecord(raw['prompt_tokens_details']) ? raw['prompt_tokens_details'] : undefined
  // OpenAI / OpenRouter 放在 prompt_tokens_details.cached_tokens，DeepSeek 放在 prompt_cache_hit_tokens
  const cached =
    asNumber(details?.['cached_tokens'])
    ?? asNumber(raw['prompt_cache_hit_tokens'])
    ?? asNumber(raw['cached_tokens'])
  if (input !== undefined) usage.input_tokens = input
  if (output !== undefined) usage.output_tokens = output
  if (total !== undefined) usage.total_tokens = total
  if (cached !== undefined) usage.cached_tokens = cached
  return Object.keys(usage).length ? usage : undefined
}

export function anthropicUsage(raw: unknown): Usage | undefined {
  if (!isRecord(raw)) return undefined
  const rawInput = asNumber(raw['input_tokens'])
  const cacheCreation = asNumber(raw['cache_creation_input_tokens'])
  const cacheRead = asNumber(raw['cache_read_input_tokens'])
  const output = asNumber(raw['output_tokens'])
  // Anthropic 的 input_tokens 仅含缓存断点后的未缓存部分；总输入必须加上读写缓存的 token，
  // 才能与 OpenAI / Gemini / Responses 保持同一口径（且保证 cached_tokens <= input_tokens）。
  const hasInput = rawInput !== undefined || cacheCreation !== undefined || cacheRead !== undefined
  const input = hasInput ? (rawInput ?? 0) + (cacheCreation ?? 0) + (cacheRead ?? 0) : undefined
  const usage: Usage = {}
  if (input !== undefined) usage.input_tokens = input
  if (output !== undefined) usage.output_tokens = output
  if (input !== undefined || output !== undefined) usage.total_tokens = (input ?? 0) + (output ?? 0)
  if (cacheRead !== undefined) usage.cached_tokens = cacheRead
  if (cacheCreation !== undefined) usage.cache_creation_input_tokens = cacheCreation
  return Object.keys(usage).length ? usage : undefined
}

export function mergeUsage(previous: Usage | undefined, next: Usage | undefined): Usage | undefined {
  if (!previous) return next
  if (!next) return previous
  // Anthropic 的 message_delta.usage 是**累计值**，不是增量；而且它给的 total 只覆盖本次 delta
  // （message_start 给 input，message_delta 只带 output）。所以不能信 next.total_tokens——
  // 信了就会把 {input:2, output:3} 算成 total 3。统一用合并后的 input+output 重算。
  const input = next.input_tokens ?? previous.input_tokens
  const output = next.output_tokens ?? previous.output_tokens
  const cached = next.cached_tokens ?? previous.cached_tokens
  const cacheCreation = next.cache_creation_input_tokens ?? previous.cache_creation_input_tokens
  const total = input !== undefined || output !== undefined ? (input ?? 0) + (output ?? 0) : previous.total_tokens
  return {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(total !== undefined ? { total_tokens: total } : {}),
    ...(cached !== undefined ? { cached_tokens: cached } : {}),
    ...(cacheCreation !== undefined ? { cache_creation_input_tokens: cacheCreation } : {}),
  }
}

export function openAIFinish(reason: unknown): FinishReason | undefined {
  switch (reason) {
    case 'stop':
      return 'stop'
    case 'length':
      return 'length'
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls'
    case 'content_filter':
      return 'content_filter'
    case undefined:
    case null:
      return undefined
    default:
      return typeof reason === 'string' ? 'other' : undefined
  }
}

export function anthropicFinish(reason: unknown): FinishReason | undefined {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop'
    case 'max_tokens':
      return 'length'
    case 'tool_use':
      return 'tool_calls'
    case undefined:
    case null:
      return undefined
    default:
      return 'other'
  }
}
