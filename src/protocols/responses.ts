import type { ChatMessage, ChatRequest, ContentPart, FinishReason, ReasoningSignature, ToolCall, Usage } from '../contract.js'
import { LLMError } from '../errors.js'
import { asArray, asNumber, asString, isRecord } from '../json.js'
import { readSSE } from '../sse.js'
import { streamError } from '../upstream.js'
import { openai, openAIHeaders, withoutRejectedSampling } from './openai.js'
import { openAIEndpointUrl, partUrl, toParts } from './shared.js'
import { effectiveEffort } from './thinking.js'
import type { BuildHooks, BuiltRequest, ParsedResponse, ParsedStreamEvent, ProtocolAdapter, StreamContext, Target } from './types.js'

type Item = Record<string, unknown>

function inputPart(part: ContentPart): Item {
  if (part.type === 'text') return { type: 'input_text', text: part.text }
  if (part.type === 'audio') throw new LLMError('unsupported', 'OpenAI Responses 不支持此音频输入，请使用支持音频的 Chat Completions 模型')
  const url = partUrl(part)
  if (!url) throw new LLMError('bad_request', `OpenAI Responses 的 ${part.type} 片段缺少 url 或 data`)
  if (part.type === 'image') return { type: 'input_image', image_url: url, detail: part.detail ?? 'auto' }
  return url.startsWith('data:')
    ? { type: 'input_file', file_data: url, filename: part.filename ?? 'document.pdf' }
    : { type: 'input_file', file_url: url, ...(part.filename ? { filename: part.filename } : {}) }
}

function mapInput(messages: ChatMessage[]): Item[] {
  return messages.flatMap((message): Item[] => {
    const parts = toParts(message.content)
    if (message.role === 'tool') {
      // 工具结果是独立的输入项，按 call_id 和对应的调用配对。
      const output = parts.every((part) => part.type === 'text')
        ? parts.map((part) => part.text).join('')
        : parts.map(inputPart)
      return [{ type: 'function_call_output', call_id: message.tool_call_id, output }]
    }
    if (message.role !== 'assistant') {
      return [{ role: message.role, content: typeof message.content === 'string' ? message.content : parts.map(inputPart) }]
    }
    if (!parts.every((part) => part.type === 'text')) throw new LLMError('unsupported', 'OpenAI Responses 的 assistant 历史只支持文本与工具调用')
    const text = parts.map((part) => part.text).join('')
    const items: Item[] = text ? [{ role: 'assistant', content: text }] : []
    for (const call of message.tool_calls ?? []) {
      items.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.arguments || '{}' })
    }
    const reasoning = (message.reasoning_signatures ?? []).filter((item) => item.block_type === 'responses_reasoning')
    for (const item of reasoning.sort((a, b) => a.part_index - b.part_index)) {
      items.splice(item.part_index, 0, {
        type: 'reasoning', id: item.id, encrypted_content: item.data,
        summary: (item.summary ?? []).map((text) => ({ type: 'summary_text', text })),
      })
    }
    return items
  })
}

function buildChat(target: Target, request: ChatRequest, stream: boolean, hooks?: BuildHooks): BuiltRequest {
  if (request.stop !== undefined) throw new LLMError('unsupported', 'OpenAI Responses API 不支持 stop 参数')
  const url = openAIEndpointUrl(target.provider.base_url, '/responses')
  const official = new URL(url).origin === 'https://api.openai.com'
  const headers = openAIHeaders(target.provider, {
    'content-type': 'application/json',
    accept: stream ? 'text/event-stream' : 'application/json',
  })
  const body: Item = {
    ...request.extra_body,
    model: target.model.model,
    input: mapInput(request.messages),
    stream,
    store: false,
  }
  // 对话由调用方管理；不允许 extra_body 混入另一个会话或异步任务。
  for (const key of ['background', 'conversation', 'previous_response_id']) delete body[key]
  const maxTokens = request.max_tokens ?? body['max_output_tokens']
  if (typeof maxTokens === 'number' && maxTokens < 16) {
    throw new LLMError('bad_request', 'OpenAI Responses 的输出上限至少为 16 tokens')
  }
  if (maxTokens !== undefined) body['max_output_tokens'] = maxTokens
  if (request.temperature !== undefined) body['temperature'] = request.temperature
  if (request.top_p !== undefined) body['top_p'] = request.top_p
  if (request.json) body['text'] = { ...(isRecord(body['text']) ? body['text'] : {}), format: { type: 'json_object' } }
  const effort = effectiveEffort(request, target.model)
  if (effort) {
    const reasoning = isRecord(body['reasoning']) ? body['reasoning'] : {}
    body['reasoning'] = { effort, ...reasoning }
  }
  if (request.tools?.length) {
    body['tools'] = request.tools.map((tool) => ({
      type: 'function', name: tool.name, description: tool.description ?? '', parameters: tool.parameters, strict: false,
    }))
    const choice = request.tool_choice
    if (choice) body['tool_choice'] = typeof choice === 'string' ? choice : { type: 'function', name: choice.name }
    // 较旧的 Responses 上游需要显式 include，才能无状态地回放工具调用前的推理。
    body['include'] = [...new Set([...asArray(body['include']), 'reasoning.encrypted_content'])]
  }
  if (official && request.cache_key && body['prompt_cache_key'] === undefined) {
    body['prompt_cache_key'] = request.cache_key
  }

  function build(params: Item): BuiltRequest {
    return {
      url,
      init: { method: 'POST', headers, body: JSON.stringify(params) },
      onBadRequest(rejection) {
        if (
          params['prompt_cache_key'] !== undefined
          && (rejection.param === 'prompt_cache_key' || /prompt_cache_key/i.test(rejection.message))
        ) {
          const { prompt_cache_key: _dropped, ...rest } = params
          hooks?.warn?.('OpenAI Responses 上游不支持 prompt_cache_key，已移除并重试')
          return build(rest)
        }
        const next = withoutRejectedSampling(params, rejection, hooks)
        return next ? build(next) : undefined
      },
    }
  }
  return build(body)
}

function functionCall(item: Item): ToolCall | undefined {
  if (item['type'] !== 'function_call' || item['status'] === 'incomplete' || item['status'] === 'in_progress') return undefined
  const id = asString(item['call_id'])
  const name = asString(item['name'])
  if (!id || !name) return undefined
  return { id, name, arguments: asString(item['arguments']) || '{}' }
}

function responseUsage(raw: unknown): Usage | undefined {
  if (!isRecord(raw)) return undefined
  const usage: Usage = {}
  for (const key of ['input_tokens', 'output_tokens', 'total_tokens'] as const) {
    const count = asNumber(raw[key])
    if (count !== undefined) usage[key] = count
  }
  const details = isRecord(raw['input_tokens_details']) ? raw['input_tokens_details'] : undefined
  const cached = asNumber(details?.['cached_tokens']) ?? asNumber(raw['cached_tokens'])
  if (cached !== undefined) usage.cached_tokens = cached
  return Object.keys(usage).length ? usage : undefined
}

function responseError(error: unknown, ctx?: StreamContext): LLMError {
  return streamError(isRecord(error) ? error : { message: 'OpenAI Responses 请求失败' }, {
    provider: '', alias: '', timeoutMs: 0, ...ctx,
  })
}

function parseResponse(json: unknown, ctx?: StreamContext): ParsedResponse {
  if (!isRecord(json)) throw new Error('上游返回的不是 JSON 对象')
  const status = json['status']
  if (status === 'failed' || status === 'cancelled' || isRecord(json['error'])) throw responseError(json['error'], ctx)
  if (status !== undefined && status !== 'completed' && status !== 'incomplete') throw new Error('上游尚未完成 Responses 请求')
  const output = json['output']
  if (!Array.isArray(output)) throw new Error('上游没有返回 Responses output')
  let text = ''
  let refused = false
  const summaries: string[] = []
  const reasoningSignatures: ReasoningSignature[] = []
  const toolCalls: ToolCall[] = []
  for (const [index, item] of output.entries()) {
    if (!isRecord(item)) continue
    if (item['type'] === 'message') {
      for (const part of asArray(item['content'])) {
        if (!isRecord(part)) continue
        if (part['type'] === 'output_text') text += asString(part['text'])
        if (part['type'] === 'refusal') {
          refused = true
          text += asString(part['refusal'])
        }
      }
    } else if (item['type'] === 'reasoning') {
      const summary = asArray(item['summary']).flatMap((part) => isRecord(part) && part['type'] === 'summary_text' ? [asString(part['text'])] : [])
      summaries.push(...summary)
      const id = asString(item['id'])
      const data = asString(item['encrypted_content'])
      if (id && data) reasoningSignatures.push({ part_index: index, block_type: 'responses_reasoning', id, data, summary })
    } else if (status !== 'incomplete') {
      const call = functionCall(item)
      if (call) toolCalls.push(call)
    }
  }
  const incomplete = isRecord(json['incomplete_details']) ? json['incomplete_details']['reason'] : undefined
  const finishReason: FinishReason = status === 'incomplete'
    ? incomplete === 'max_output_tokens' ? 'length' : incomplete === 'content_filter' ? 'content_filter' : 'other'
    : toolCalls.length ? 'tool_calls' : refused ? 'content_filter' : 'stop'
  const usage = responseUsage(json['usage'])
  return {
    text,
    ...(summaries.length ? { reasoning: summaries.join('') } : {}),
    ...(reasoningSignatures.length ? { reasoningSignatures } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    finishReason,
    ...(usage ? { usage } : {}),
  }
}

interface StreamCall { index: number; id?: string; name?: string; arguments: string }

async function* parseStream(body: ReadableStream<Uint8Array>, ctx?: StreamContext): AsyncGenerator<ParsedStreamEvent> {
  const calls = new Map<number, StreamCall>()
  let hasText = false
  let hasReasoning = false
  const slot = (outputIndex: number): StreamCall => {
    let call = calls.get(outputIndex)
    if (!call) {
      call = { index: calls.size, arguments: '' }
      calls.set(outputIndex, call)
    }
    return call
  }

  function* completeCall(outputIndex: number, item: Item): Generator<ParsedStreamEvent> {
    const full = functionCall(item)
    if (!full) return
    const call = slot(outputIndex)
    if (!full.arguments.startsWith(call.arguments)) throw new Error('Responses 工具参数与流式增量不一致')
    const delta = full.arguments.slice(call.arguments.length)
    if (!call.id || !call.name || delta) {
      yield { type: 'tool_call_delta', index: call.index, id: full.id, name: full.name, argumentsDelta: delta }
    }
    Object.assign(call, full)
  }

  for await (const message of readSSE(body)) {
    // Responses 以语义终止事件为准；单独的 [DONE] 不代表请求完成。
    if (message.data.trim() === '[DONE]') return
    let json: unknown
    try { json = JSON.parse(message.data) }
    catch { throw new Error('上游流式数据不是合法 JSON') }
    if (!isRecord(json)) continue
    const type = asString(json['type']) || message.event
    const delta = asString(json['delta'])
    const outputIndex = asNumber(json['output_index'])
    const item = isRecord(json['item']) ? json['item'] : undefined
    const response = isRecord(json['response']) ? json['response'] : undefined
    if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
      if (delta) { hasText = true; yield { type: 'text_delta', text: delta } }
    } else if (type === 'response.reasoning_summary_text.delta') {
      if (delta) { hasReasoning = true; yield { type: 'reasoning_delta', text: delta } }
    } else if (type === 'response.output_item.added' && item?.['type'] === 'function_call' && outputIndex !== undefined) {
      const call = slot(outputIndex)
      const id = asString(item['call_id'])
      const name = asString(item['name'])
      if (id && name) {
        call.id = id
        call.name = name
        yield { type: 'tool_call_delta', index: call.index, id, name }
      }
    } else if (type === 'response.function_call_arguments.delta' && outputIndex !== undefined && delta) {
      const call = slot(outputIndex)
      call.arguments += delta
      yield { type: 'tool_call_delta', index: call.index, argumentsDelta: delta }
    } else if (type === 'response.output_item.done' && item && outputIndex !== undefined) {
      yield* completeCall(outputIndex, item)
    } else if (type === 'error' || type === 'response.failed' || type === 'response.cancelled' || isRecord(json['error'])) {
      throw responseError(response?.['error'] ?? json['error'] ?? json, ctx)
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      if (!response) throw new Error('Responses 终止事件缺少 response')
      const incomplete = type === 'response.incomplete'
      const parsed = parseResponse({ ...response, status: incomplete ? 'incomplete' : 'completed' }, ctx)
      if (!hasText && parsed.text) yield { type: 'text_delta', text: parsed.text }
      if (!hasReasoning && parsed.reasoning) yield { type: 'reasoning_delta', text: parsed.reasoning }
      if (!incomplete) {
        for (const [index, output] of asArray(response['output']).entries()) {
          if (isRecord(output)) yield* completeCall(index, output)
        }
      }
      for (const signature of parsed.reasoningSignatures ?? []) yield { type: 'reasoning_signature', ...signature }
      if (parsed.usage) yield { type: 'usage', usage: parsed.usage }
      yield { type: 'finish', reason: parsed.finishReason ?? 'other', ...(incomplete ? { discardToolCalls: true } : {}) }
      yield { type: 'end' }
      return
    }
  }
}

export const responses: ProtocolAdapter = {
  id: 'openai-responses',
  label: 'OpenAI Responses',
  capabilities: ['tools', 'json'],
  defaultBaseUrl: 'https://api.openai.com/v1',
  baseUrlHint: '填写 /v1 或完整的 /v1/responses 地址；中转须支持 Responses API',
  buildChat,
  parseResponse,
  parseStream,
  buildListModels: openai.buildListModels,
  parseListModels: openai.parseListModels,
}
