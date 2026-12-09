import type { ChatMessage, ChatRequest, ToolCall, ToolDefinition, ToolChoice } from '../contract.js'
import type { ProviderConfig } from '../config/types.js'
import { LLMError } from '../errors.js'
import { asArray, asNumber, asString, isRecord } from '../json.js'
import { readSSE } from '../sse.js'
import { streamError, type UpstreamContext, type UpstreamRejection } from '../upstream.js'
import * as thinking from './thinking.js'
import type { BuildHooks, BuiltRequest, ParsedResponse, ParsedStreamEvent, ProtocolAdapter, StreamContext, Target } from './types.js'
import {
  modelsUrl,
  openAIEndpointUrl,
  openAIFinish,
  openAIUsage,
  partUrl,
  toParts,
} from './shared.js'

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (isRecord(part) && part['type'] === 'text' ? asString(part['text']) : ''))
    .join('')
}

/** DeepSeek 用 `reasoning_content`，部分兼容网关用 `reasoning` */
function reasoningText(raw: Record<string, unknown>): string | undefined {
  // 空字符串也是上游明确返回的推理字段，工具回填时仍需保留。
  if (typeof raw['reasoning_content'] === 'string') return raw['reasoning_content']
  return typeof raw['reasoning'] === 'string' ? raw['reasoning'] : undefined
}

/**
 * 并行工具调用可能不带 id（部分本地/中转网关）。用递增计数器兜底，
 * 不能按下标——同一批里两条无 id 的调用会得到同一个 `call_0`，调用方回传结果时上游分不清。
 */
function mapToolCalls(raw: unknown, counter: { n: number }): ToolCall[] {
  return asArray(raw).flatMap((item) => {
    if (!isRecord(item)) return []
    const fn = isRecord(item['function']) ? item['function'] : {}
    const name = asString(fn['name'])
    if (!name) return []
    const id = asString(item['id']) || `call_${counter.n++}`
    return [{
      id,
      name,
      arguments: asString(fn['arguments']) || '{}',
    }]
  })
}

/**
 * 把契约里的 `ContentPart[]` 转成 OpenAI Chat Completions 的 content 数组。
 * 不支持的类型抛 `unsupported`，别把图片悄悄丢掉让调用方以为是模型没看图。
 */
function mapContent(content: ChatMessage['content'], where: string): unknown {
  if (content === undefined) return ''
  if (typeof content === 'string') return content
  const parts = toParts(content)
  if (parts.length === 1 && parts[0]?.type === 'text') return parts[0].text
  return parts.map((part) => {
    if (part.type === 'text') return { type: 'text', text: part.text }
    if (part.type === 'image') {
      const url = partUrl(part)
      if (!url) throw new LLMError('bad_request', `${where} 的图片片段缺少 url 或 data`)
      return { type: 'image_url', image_url: { url, ...(part.detail ? { detail: part.detail } : {}) } }
    }
    if (part.type === 'audio') {
      // OpenAI 的 input_audio 只接受 base64 + format，不接受 URL
      if (!part.data) throw new LLMError('unsupported', `${where} 的音频片段需要 base64 data 与 format`)
      return { type: 'input_audio', input_audio: { data: part.data, format: part.format ?? 'wav' } }
    }
    throw new LLMError('unsupported', 'OpenAI 兼容协议不支持 file 片段')
  })
}

function mapMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  const counter = { n: 0 }
  return messages.map((message, index) => {
    const where = `messages[${index}]`
    if (message.role === 'assistant') {
      const toolCalls = message.tool_calls ?? []
      const content = mapContent(message.content, where)
      return {
        role: 'assistant',
        // 有工具调用又没有文本时 content 得是 null，否则部分上游会报错
        content: content === '' && toolCalls.length ? null : content,
        ...(message.reasoning !== undefined ? { reasoning_content: message.reasoning } : {}),
        ...(toolCalls.length
          ? {
              tool_calls: toolCalls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: call.arguments },
              })),
            }
          : {}),
      }
    }
    if (message.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: message.tool_call_id ?? '',
        content: mapContent(message.content, where),
      }
    }
    return { role: message.role, content: mapContent(message.content, where) }
  })
}

function mapTools(tools: ToolDefinition[]): Record<string, unknown>[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters,
    },
  }))
}

function mapToolChoice(choice: ToolChoice): unknown {
  if (choice === 'auto' || choice === 'none' || choice === 'required') return choice
  return { type: 'function', function: { name: choice.name } }
}

/**
 * 用户自定义头。受管头（Authorization / x-api-key / content-type 等）一律丢掉：
 * 保存时已被 validateConfig 拦成 error，但 KV 里可能还有历史遗留配置，
 * 而 `Headers` 对大小写不同的同名键会**合并**成 `"Bearer a, Bearer b"` 这种坏值。
 */
function applyHeaders(headers: Record<string, string>, custom: Record<string, string> | undefined): void {
  for (const [key, value] of Object.entries(custom ?? {})) {
    if (MANAGED_HEADERS.has(key.toLowerCase())) continue
    headers[key] = value
  }
}

const MANAGED_HEADERS = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'host', 'content-length', 'content-type'])

export function openAIHeaders(provider: ProviderConfig, headers: Record<string, string>): Record<string, string> {
  applyHeaders(headers, provider.headers)
  if (provider.api_key) headers['authorization'] = `Bearer ${provider.api_key}`
  return headers
}

export function withoutRejectedSampling(
  params: Record<string, unknown>, rejection: UpstreamRejection, hooks?: BuildHooks,
): Record<string, unknown> | undefined {
  const param = rejection.param
  if ((param !== 'temperature' && param !== 'top_p') || params[param] === undefined) return undefined
  if (rejection.code !== 'unsupported_parameter'
    && !(rejection.code === 'unsupported_value' && /only the default/i.test(rejection.message))) return undefined
  const next = { ...params }
  delete next[param]
  hooks?.warn?.('OpenAI 模型不支持设置此采样参数，使用上游默认值', { param })
  return next
}

function wantsCompletionTokens({ code, param, message }: UpstreamRejection): boolean {
  const rejectsLegacy = (code === 'unsupported_parameter' && param === 'max_tokens')
    || /^Unsupported parameter:\s*['"`]?max_tokens['"`]?\s/i.test(message)
  return rejectsLegacy && /\buse\s+['"`]?max_completion_tokens['"`]?\s+instead\b/i.test(message)
}

function buildChat(target: Target, request: ChatRequest, stream: boolean, hooks?: BuildHooks): BuiltRequest {
  const url = openAIEndpointUrl(target.provider.base_url, '/chat/completions')
  const official = new URL(url).origin === 'https://api.openai.com'
  const headers = openAIHeaders(target.provider, {
    'content-type': 'application/json',
    accept: stream ? 'text/event-stream' : 'application/json',
  })

  const body: Record<string, unknown> = {
    ...(request.extra_body ?? {}),
    model: target.model.model,
    messages: mapMessages(request.messages),
    stream,
  }
  if (request.temperature !== undefined) body['temperature'] = request.temperature
  // 服务契约仍用 max_tokens。官方接口用新字段，兼容网关默认保留旧字段，二者不能同时发送。
  const tokenField = official || body['max_completion_tokens'] !== undefined ? 'max_completion_tokens' : 'max_tokens'
  const tokenLimit = request.max_tokens ?? body['max_completion_tokens'] ?? body['max_tokens']
  delete body[tokenField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens']
  if (tokenLimit !== undefined) body[tokenField] = tokenLimit
  if (request.top_p !== undefined) body['top_p'] = request.top_p
  if (request.stop !== undefined) body['stop'] = request.stop
  if (request.json) body['response_format'] = { type: 'json_object' }
  // 思考等级：只在**显式配了**才发，没配就完全不出现这个字段。
  //
  // 这样对「不认 reasoning_effort 的兼容网关」保持零影响——它们有的静默忽略、
  // 有的直接 400，不发送就等于什么都没改。
  // 若调用方已通过 extra_body 自己写了 reasoning_effort，以调用方为准（它更具体）。
  const effortValue = thinking.openAIReasoningEffort(thinking.effectiveEffort(request, target.model))
  if (effortValue !== undefined && body['reasoning_effort'] === undefined) {
    body['reasoning_effort'] = effortValue
  }
  if (request.tools?.length) {
    body['tools'] = mapTools(request.tools)
    if (request.tool_choice) body['tool_choice'] = mapToolChoice(request.tool_choice)
  }
  // 仅对 OpenAI 官方端点注入 prompt_cache_key，避免严格校验的兼容中转报未知字段 400
  if (official && request.cache_key && body['prompt_cache_key'] === undefined) {
    body['prompt_cache_key'] = request.cache_key
  }
  // 流式模式请求返回最终 usage（含 cached_tokens）；不认 stream_options 的中转在 onBadRequest 降级
  if (stream && body['stream_options'] === undefined) {
    body['stream_options'] = { include_usage: true }
  }

  function build(params: Record<string, unknown>): BuiltRequest {
    return {
      url,
      init: { method: 'POST', headers, body: JSON.stringify(params) },
      onBadRequest(rejection) {
        if (params['max_tokens'] !== undefined && wantsCompletionTokens(rejection)) {
          const { max_tokens, ...rest } = params
          return build({ ...rest, max_completion_tokens: max_tokens })
        }
        if (
          params['stream_options'] !== undefined
          && (rejection.param === 'stream_options' || /stream_options|include_usage/i.test(rejection.message))
        ) {
          const { stream_options: _dropped, ...rest } = params
          hooks?.warn?.('上游不支持 stream_options，已移除并重试')
          return build(rest)
        }
        if (
          params['prompt_cache_key'] !== undefined
          && (rejection.param === 'prompt_cache_key' || /prompt_cache_key/i.test(rejection.message))
        ) {
          const { prompt_cache_key: _dropped, ...rest } = params
          hooks?.warn?.('上游不支持 prompt_cache_key，已移除并重试')
          return build(rest)
        }
        // 官方推理模型可能拒绝采样设置。只撤掉上游点名拒绝的字段，并记录降级。
        const next = official ? withoutRejectedSampling(params, rejection, hooks) : undefined
        return next ? build(next) : undefined
      },
    }
  }
  return build(body)
}

function parseResponse(json: unknown): ParsedResponse {
  if (!isRecord(json)) throw new Error('上游返回的不是 JSON 对象')
  const choices = asArray(json['choices'])
  const choice = isRecord(choices[0]) ? choices[0] : null
  if (!choice) throw new Error('上游没有返回 choices')
  const message = isRecord(choice['message']) ? choice['message'] : {}
  const text = contentText(message['content'])
  const toolCalls = mapToolCalls(message['tool_calls'], { n: 0 })
  const reasoning = reasoningText(message)
  const finishReason = openAIFinish(choice['finish_reason'])
  const usage = openAIUsage(json['usage'])
  return {
    text,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(usage ? { usage } : {}),
  }
}

/** 上游上下文；适配器用它给流内 error 的 message 脱敏 */
function upstreamOf(ctx: StreamContext | undefined, target?: Target): UpstreamContext {
  return {
    provider: target?.provider.id ?? '',
    alias: target?.model.alias ?? '',
    timeoutMs: 0,
    ...(ctx?.apiKey ? { apiKey: ctx.apiKey } : {}),
    ...(ctx?.secrets?.length ? { secrets: ctx.secrets } : {}),
  }
}

async function* parseStream(
  body: ReadableStream<Uint8Array>,
  ctx?: StreamContext,
): AsyncGenerator<ParsedStreamEvent> {
  const upstream = upstreamOf(ctx)
  // 流式工具调用的分组键：标准 OpenAI 会带 index（同一工具的增量段共用同一 index，首段带 id/name）。
  // 问题出在缺 index 的本地/中转网关：旧实现 ?? 0 让同批并行调用全部塌缩到 0，被下游并成一条。
  // 这里对缺 index 的增量分配自增槽位；带 index 的按原样透传，保留下游 0–63 的越界检查。
  const slotByKey = new Map<string, number>()
  const usedRaw = new Set<number>()
  let nextSlot = 0
  let lastSlot = -1
  const promiseAllocate = (): number => {
    while (usedRaw.has(nextSlot)) nextSlot++
    const s = nextSlot++
    lastSlot = s
    return s
  }
  const slotFor = (upIndex: number | undefined, key: string | undefined): number => {
    if (upIndex !== undefined) {
      usedRaw.add(upIndex)
      lastSlot = upIndex
      return upIndex
    }
    if (key) {
      let s = slotByKey.get(key)
      if (s === undefined) { s = promiseAllocate(); slotByKey.set(key, s) }
      lastSlot = s
      return s
    }
    // 无 index 也无辨识信息（纯参数增量）：并入最近打开的槽位
    return lastSlot >= 0 ? lastSlot : promiseAllocate()
  }
  for await (const message of readSSE(body)) {
    // trim：部分代理会给 [DONE] 帧带上尾随空白，严格相等会漏判、落入 JSON.parse 失败
    if (message.data.trim() === '[DONE]') {
      yield { type: 'end' }
      return
    }
    let json: unknown
    try {
      json = JSON.parse(message.data)
    } catch {
      throw new Error('上游流式数据不是合法 JSON')
    }
    if (!isRecord(json)) continue

    // HTTP 200 的流里也可能下发错误（OpenRouter、各类中转、vLLM 的配额/鉴权失败都这么干）。
    // 旧实现忽略它，流正常结束，最后误报成「上游没有返回内容」，真实原因全被吞掉。
    const error = json['error']
    if (isRecord(error) || typeof error === 'string') {
      throw streamError(isRecord(error) ? error : { message: error }, upstream)
    }

    const usage = openAIUsage(json['usage'])
    if (usage) yield { type: 'usage', usage }

    const choices = asArray(json['choices'])
    for (const raw of choices) {
      if (!isRecord(raw)) continue
      const delta = isRecord(raw['delta']) ? raw['delta'] : {}

      const text = contentText(delta['content'])
      if (text) yield { type: 'text_delta', text }

      const reasoning = reasoningText(delta)
      if (reasoning !== undefined) yield { type: 'reasoning_delta', text: reasoning }

      for (const item of asArray(delta['tool_calls'])) {
        if (!isRecord(item)) continue
        const fn = isRecord(item['function']) ? item['function'] : {}
        const upIndex = asNumber(item['index'])
        const id = asString(item['id'])
        const name = asString(fn['name'])
        const inputArgs = asString(fn['arguments'])
        // 首段带 id/name 时可用它辨识；纯增量段（无 index 无 id/name）并入最近打开的槽位
        const key = id ? (`id:${id}`) : name ? (`name:${name}`) : undefined
        const index = slotFor(upIndex, key)
        yield {
          type: 'tool_call_delta',
          index,
          ...(id ? { id } : {}),
          ...(name ? { name } : {}),
          ...(inputArgs ? { argumentsDelta: inputArgs } : {}),
        }
      }

      const reason = openAIFinish(raw['finish_reason'])
      if (reason) yield { type: 'finish', reason }
    }
  }
}

function buildListModels(provider: ProviderConfig): BuiltRequest {
  const headers = openAIHeaders(provider, { accept: 'application/json' })
  return { url: modelsUrl(provider.base_url), init: { method: 'GET', headers } }
}

function parseListModels(json: unknown): string[] {
  const list = isRecord(json) ? (asArray(json['data']).length ? asArray(json['data']) : asArray(json['models'])) : asArray(json)
  const out = new Set<string>()
  for (const item of list) {
    const id = typeof item === 'string' ? item : isRecord(item) ? asString(item['id']) : ''
    if (id) out.add(id)
  }
  return [...out]
}

export const openai: ProtocolAdapter = {
  id: 'openai',
  label: 'OpenAI 兼容（Chat Completions）',
  capabilities: ['tools', 'json'],
  defaultBaseUrl: 'https://api.openai.com/v1',
  baseUrlHint: '以 /v1 结尾，例如 https://api.deepseek.com/v1',
  buildChat,
  parseResponse,
  parseStream,
  buildListModels,
  parseListModels,
}
