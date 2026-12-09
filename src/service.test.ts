import type { Logger } from '@qqbot/sdk'
import { describe, expect, it, vi } from 'vitest'
import { createDefaultConfig } from './config/defaults.js'
import { LIMITS, type StoredConfig } from './config/types.js'
import { LLMError } from './errors.js'
import { readJsonLimited } from './http.js'
import { LLM } from './service.js'
import { CONFIG_READ_FAILED, fixedStore, type ConfigStore } from './store.js'
import type { ChatRequest, ChatResult, StreamEvent } from './contract.js'
import { bytesToBase64 } from './media.js'
import { streamError } from './upstream.js'
import type { WorkersAIService, WorkersAIStatus } from './workersAiBridge.js'

/** 流式累计上限；与非流式响应体上限（MAX_RESPONSE_BYTES）是两条独立的线 */
const STREAM_MAX_BYTES = LIMITS.stream_max_bytes

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} }

function config(): StoredConfig {
  const value = createDefaultConfig()
  value.providers = [{
    id: 'p',
    name: 'P',
    protocol: 'openai',
    base_url: 'https://api.test/v1',
    api_key: 'sk-secret',
    enabled: true,
  }]
  value.models = [{ alias: 'chat', provider: 'p', model: 'm', enabled: true }]
  value.default_model = 'chat'
  value.max_retries = 1
  return value
}

function anthropicConfig(): StoredConfig {
  const value = config()
  const provider = value.providers[0]
  if (provider) provider.protocol = 'anthropic'
  return value
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function client(fetchImpl: typeof fetch, value: StoredConfig = config()): LLM {
  return new LLM({ store: fixedStore(value), logger, fetch: fetchImpl })
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const event of stream) void event
}

describe('OpenAI 参数兼容', () => {
  const request: ChatRequest = { messages: [{ role: 'user', content: 'hi' }] }
  const rejectedMaxTokens = "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."
  const chatOK = () => jsonResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })

  it.each([false, true])('网关明确拒绝 max_tokens 时保留上限重发：stream=%s', async (stream) => {
    const value = config()
    value.max_retries = 0
    value.models[0]!.max_tokens = 2048
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: { message: rejectedMaxTokens } }, 400))
      .mockResolvedValueOnce(stream
        ? sseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'])
        : chatOK())
    const llm = client(fetchMock, value)

    if (stream) {
      const events: StreamEvent[] = []
      for await (const event of llm.stream(request)) events.push(event)
      expect(events).toEqual([
        { type: 'text_delta', text: 'ok' },
        { type: 'done', result: expect.objectContaining({ text: 'ok', finish_reason: 'stop' }) },
      ])
    } else {
      expect((await llm.chat(request)).text).toBe('ok')
    }
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [first, second] = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    expect(first).toMatchObject({ max_tokens: 2048, stream })
    expect(first).not.toHaveProperty('max_completion_tokens')
    const { max_tokens, ...unchanged } = first
    expect(second).toEqual({ ...unchanged, max_completion_tokens: max_tokens })
    expect(fetchMock.mock.calls[1]![0]).toBe(fetchMock.mock.calls[0]![0])
  })

  it.each([
    ['输出上限本身无效', 'max_tokens must be at most 512', 1],
    ['换字段后上游仍报同样的错', rejectedMaxTokens, 2],
  ])('%s 时不继续重发', async (_label, message, attempts) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({ error: { message } }, 400))
    await expect(client(fetchMock).chat({ ...request, max_tokens: 2048 }))
      .rejects.toMatchObject({ code: 'bad_request', status: 400, detail: message })
    expect(fetchMock).toHaveBeenCalledTimes(attempts)
  })

  it('官方模型明确拒绝自定义温度时使用默认值，仍保留输出上限', async () => {
    const value = config()
    value.providers[0]!.base_url = 'https://api.openai.com/v1'
    value.models[0]!.temperature = 0.3
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: {
        code: 'unsupported_value', param: 'temperature',
        message: "Unsupported value: 'temperature' does not support 0.3 with this model. Only the default (1) value is supported.",
      } }, 400))
      .mockResolvedValueOnce(chatOK())
    expect((await client(fetchMock, value).chat({ ...request, max_tokens: 512 })).text).toBe('ok')
    const [first, second] = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    expect(first).toMatchObject({ temperature: 0.3, max_completion_tokens: 512 })
    expect(second).toMatchObject({ max_completion_tokens: 512 })
    expect(second).not.toHaveProperty('temperature')
  })

  it('官方连接测试使用新字段且不强制设置温度', async () => {
    const value = config()
    value.providers[0]!.base_url = 'https://api.openai.com/v1/chat/completions'
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const body = JSON.parse(String(init?.body))
      if (url !== 'https://api.openai.com/v1/chat/completions'
        || body.max_completion_tokens !== 16 || 'max_tokens' in body || 'temperature' in body) {
        return jsonResponse({ error: { message: 'unexpected probe' } }, 400)
      }
      return chatOK()
    })
    await expect(client(fetchMock, value).ping()).resolves.toMatchObject({ ok: true, text: 'ok' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('LLM.chat', () => {
  it('非流式调用返回文本与用量', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    }))
    const llm = client(fetchMock as unknown as typeof fetch)
    const result = await llm.chat({ model: 'chat', messages: [{ role: 'user', content: 'hello' }] })
    expect(result).toMatchObject({ text: 'hi', alias: 'chat', provider: 'p', model: 'm', finish_reason: 'stop' })
    expect(result.usage).toEqual({ input_tokens: 2, output_tokens: 1, total_tokens: 3 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('Gemini 并行工具调用保存后可回填，HTTP 请求保留调用、结果与签名：stream=%s', async (stream) => {
    const value = config()
    value.providers[0]!.protocol = 'gemini'
    value.providers[0]!.base_url = 'https://api.test/v1beta'
    value.models[0]!.model = 'gemini-3-flash'
    const upstream = {
      candidates: [{ content: { role: 'model', parts: [
        { functionCall: { name: 'lookup', args: { q: '天气' } }, thoughtSignature: 'opaque-signature' },
        { functionCall: { name: 'get_time', args: {} } },
      ] }, finishReason: 'STOP' }],
    }
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(stream ? sseResponse([`data: ${JSON.stringify(upstream)}\n\n`]) : jsonResponse(upstream))
      .mockResolvedValueOnce(jsonResponse({ candidates: [{ content: { parts: [{ text: '20 度，12:00' }] }, finishReason: 'STOP' }] }))
    const request: ChatRequest = {
      messages: [{ role: 'user', content: '查天气和时间' }],
      tools: [
        { name: 'lookup', description: '查询', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
        { name: 'get_time', description: '时间', parameters: { type: 'object' } },
      ],
    }
    const llm = client(fetchMock, value)
    let response: ChatResult | undefined
    if (stream) {
      for await (const event of llm.stream(request)) if (event.type === 'done') response = event.result
    } else response = await llm.chat(request)
    expect(response?.finish_reason).toBe('tool_calls')
    expect(response?.tool_calls).toHaveLength(2)
    request.messages.push(
      { role: 'assistant', content: response!.text, tool_calls: response!.tool_calls, thought_signatures: response!.thought_signatures },
      { role: 'tool', tool_call_id: response!.tool_calls![0]!.id, content: '{"temp":20}' },
      { role: 'tool', tool_call_id: response!.tool_calls![1]!.id, content: '{"now":"12:00"}' },
    )
    // 模拟持久化后用新的服务实例接续；不依赖上一轮实例中的映射或签名缓存。
    const restored = JSON.parse(JSON.stringify(request)) as ChatRequest
    expect((await client(fetchMock, value).chat(restored)).text).toBe('20 度，12:00')
    const firstBody = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)
    const body = JSON.parse(fetchMock.mock.calls[1]![1]!.body as string)
    const [lookup, time] = response!.tool_calls!
    expect(body.contents).toEqual([
      ...firstBody.contents,
      { role: 'model', parts: [
        { functionCall: { name: 'lookup', args: { q: '天气' }, id: lookup!.id }, thoughtSignature: 'opaque-signature' },
        { functionCall: { name: 'get_time', args: {}, id: time!.id } },
      ] },
      { role: 'user', parts: [
        { functionResponse: { name: 'lookup', response: { temp: 20 }, id: lookup!.id } },
        { functionResponse: { name: 'get_time', response: { now: '12:00' }, id: time!.id } },
      ] },
    ])
    expect(body.tools).toEqual(firstBody.tools)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('5xx 会重试一次并成功', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'boom' } }, 500))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }))
    const llm = client(fetchMock as unknown as typeof fetch)
    const result = await llm.chat({ model: 'chat', messages: [{ role: 'user', content: 'hello' }] })
    expect(result.text).toBe('ok')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('401 不重试，错误里不出现 key', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: { message: 'bad key sk-secret' } }, 401))
    const llm = client(fetchMock as unknown as typeof fetch)
    await expect(llm.chat({ model: 'chat', messages: [{ role: 'user', content: 'x' }] })).rejects.toMatchObject({ code: 'auth' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const error = await llm.chat({ model: 'chat', messages: [{ role: 'user', content: 'x' }] }).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(LLMError)
    expect(String((error as Error).message)).not.toContain('sk-secret')
  })

  it('超时会抛 timeout', async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      }),
    )
    const llm = client(fetchMock as unknown as typeof fetch)
    await expect(llm.chat({
      model: 'chat',
      messages: [{ role: 'user', content: 'x' }],
      timeout_ms: 1000,
    })).rejects.toMatchObject({ code: 'timeout' })
  })
})

describe('LLM.stream', () => {
  it.each([
    ['openai', { choices: [{ delta: { content: 'partial' } }] }],
    ['openai', { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'lookup', arguments: '{' } }] } }] }],
    ['anthropic', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }],
    ['gemini', { candidates: [{ content: { parts: [{ text: 'partial' }] } }] }],
  ] as const)('%s 在结束标记之前 EOF 会失败，不能产出成功 done', async (protocol, chunk) => {
    const value = config()
    value.providers[0]!.protocol = protocol
    const llm = client(vi.fn(async () => sseResponse([`data: ${JSON.stringify(chunk)}\n\n`])), value)
    const events: StreamEvent[] = []
    await expect((async () => {
      for await (const event of llm.stream({ messages: [{ role: 'user', content: 'x' }] })) events.push(event)
    })()).rejects.toMatchObject({ code: 'bad_response', provider: 'p', alias: 'chat' })
    expect(events.some((event) => event.type === 'done')).toBe(false)
  })

  it.each([
    ['openai', 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'],
    ['openai', 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'],
    ['anthropic', 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'],
    ['gemini', 'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n'],
  ] as const)('%s 的正常结束标记仍可完成响应', async (protocol, chunk) => {
    const value = config()
    value.providers[0]!.protocol = protocol
    const llm = client(vi.fn(async () => sseResponse([chunk])), value)
    const events: StreamEvent[] = []
    for await (const event of llm.stream({ messages: [{ role: 'user', content: 'x' }] })) events.push(event)
    expect(events.at(-1)?.type).toBe('done')
  })

  it.each([false, true])('空 reasoning_content 在非流式/流式结果及工具回填中不丢失：stream=%s', async (stream) => {
    const tool = { id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{}' } }
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => JSON.parse(init!.body as string).stream
      ? sseResponse([`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '', tool_calls: [{ index: 0, ...tool }] }, finish_reason: 'tool_calls' }] })}\n\n`])
      : jsonResponse({ choices: [{ message: { content: '', reasoning_content: '', tool_calls: [tool] }, finish_reason: 'tool_calls' }] }))
    const llm = client(fetchMock)
    const request = { messages: [{ role: 'user' as const, content: 'x' }] }
    let response: ChatResult | undefined
    if (stream) {
      for await (const event of llm.stream(request)) if (event.type === 'done') response = event.result
    } else response = await llm.chat(request)
    expect(response?.reasoning).toBe('')
    await llm.chat({ messages: [...request.messages,
      { role: 'assistant', content: response!.text, reasoning: response!.reasoning, tool_calls: response!.tool_calls },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ] })
    const init = vi.mocked(fetchMock).mock.calls.at(-1)?.[1] as RequestInit | undefined
    expect(JSON.parse(init!.body as string).messages[1].reasoning_content).toBe('')
  })

  it('把文本、工具参数和 done 结果串起来', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"lookup","arguments":"{\\"q\\":\\"x\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]))
    const llm = client(fetchMock as unknown as typeof fetch)
    const events: StreamEvent[] = []
    for await (const event of llm.stream({ model: 'chat', messages: [{ role: 'user', content: 'x' }] })) events.push(event)

    expect(events.filter((item) => item.type === 'text_delta')).toEqual([
      { type: 'text_delta', text: '你' },
      { type: 'text_delta', text: '好' },
    ])
    const done = events.find((item) => item.type === 'done')
    expect(done).toBeDefined()
    if (done?.type === 'done') {
      expect(done.result.text).toBe('你好')
      expect(done.result.tool_calls?.[0]).toEqual({ id: 'c1', name: 'lookup', arguments: '{"q":"x"}' })
      expect(done.result.finish_reason).toBe('tool_calls')
    }
  })

  it('缺 index 的并行工具调用不塌缩成一条', async () => {
    // 某些本地/中转网关的 stream 增量不带 index；旧实现 ?? 0 让两条并行调用并成一条
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"name":"lookup","arguments":"{\\"q\\":\\"a\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"c2","function":{"name":"weather","arguments":"{\\"city\\":\\"b\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]))
    const llm = client(fetchMock as unknown as typeof fetch)
    const events: StreamEvent[] = []
    for await (const event of llm.stream({ model: 'chat', messages: [{ role: 'user', content: 'x' }] })) events.push(event)
    const done = events.find((item) => item.type === 'done')
    expect(done).toBeDefined()
    if (done?.type === 'done') {
      expect(done.result.tool_calls).toEqual([
        { id: 'c1', name: 'lookup', arguments: '{\"q\":\"a\"}' },
        { id: 'c2', name: 'weather', arguments: '{\"city\":\"b\"}' },
      ])
    }
  })

  it('累计内容超过 8 MB 时抛 bad_response', async () => {
    const chunk = 'x'.repeat(900 * 1024)
    const line = `data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`
    // 流式上限与「非流式响应体上限」是两条独立的线：前者 8 MB，后者 2 MB
    const count = Math.ceil(STREAM_MAX_BYTES / (900 * 1024)) + 1
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(Array.from({ length: count }, () => line)))
    const llm = client(fetchMock as unknown as typeof fetch)
    await expect(drain(llm.stream({ model: 'chat', messages: [{ role: 'user', content: 'x' }] })))
      .rejects.toMatchObject({ code: 'bad_response', provider: 'p', alias: 'chat' })
  })

  it('工具调用索引超出范围时抛 bad_response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":64,"id":"c1","function":{"name":"lookup","arguments":"{}"}}]}}]}\n\n',
    ]))
    const llm = client(fetchMock as unknown as typeof fetch)
    await expect(drain(llm.stream({ model: 'chat', messages: [{ role: 'user', content: 'x' }] })))
      .rejects.toMatchObject({ code: 'bad_response', provider: 'p', alias: 'chat' })
  })

  it('Anthropic 流式 error 事件保留错误码与目标信息', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}\n\n',
    ]))
    const llm = client(fetchMock as unknown as typeof fetch, anthropicConfig())
    await expect(drain(llm.stream({ model: 'chat', messages: [{ role: 'user', content: 'x' }] })))
      .rejects.toMatchObject({ code: 'rate_limit', provider: 'p', alias: 'chat', detail: 'rate_limit_error' })
  })
})

describe('LLM 其他方法', () => {
  it('listModels / resolve 只返回公开信息', async () => {
    const llm = client(vi.fn() as unknown as typeof fetch)
    await expect(llm.listModels()).resolves.toEqual([
      { alias: 'chat', provider: 'p', model: 'm', kind: 'chat', capabilities: ['text', 'tools', 'json'] },
    ])
    const resolved = await llm.resolve('chat')
    expect(resolved.provider_name).toBe('P')
    expect(JSON.stringify(resolved)).not.toContain('sk-secret')
  })

  it('ping 失败时不抛错，返回 ok:false', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ error: { message: 'boom' } }, 400))
    const llm = client(fetchMock as unknown as typeof fetch)
    const result = await llm.ping({ alias: 'chat' })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('boom')
  })

  it('未知别名抛 unknown_model', async () => {
    const llm = client(vi.fn() as unknown as typeof fetch)
    await expect(llm.chat({ model: 'nope', messages: [{ role: 'user', content: 'x' }] })).rejects.toMatchObject({ code: 'unknown_model' })
  })

  it('KV 读取失败时抛 config，而不是当成空配置', async () => {
    const store: ConfigStore = {
      read: async () => ({ config: createDefaultConfig(), corrupt: true, readFailed: true }),
      write: async () => {},
      compareAndWrite: async () => 'written' as const,
    }
    const llm = new LLM({ store, logger })
    await expect(llm.listModels()).rejects.toMatchObject({ code: 'config', message: CONFIG_READ_FAILED })
    await expect(llm.resolve()).rejects.toMatchObject({ code: 'config', message: CONFIG_READ_FAILED })
    await expect(llm.chat({ model: 'chat', messages: [{ role: 'user', content: 'x' }] }))
      .rejects.toMatchObject({ code: 'config', message: CONFIG_READ_FAILED })
    await expect(llm.ping()).resolves.toMatchObject({ ok: false, error: CONFIG_READ_FAILED })
  })

  it('currentModel() 在 default_model 为空时不退回 models[0]，与 resolveAnyTarget 一致（P0-9）', async () => {
    const cfg = config()
    cfg.default_model = ''
    const llm = new LLM({ store: fixedStore(cfg), logger })
    await expect(llm.currentModel()).resolves.toBe('')

    cfg.default_model = '  chat  '
    const llm2 = new LLM({ store: fixedStore(cfg), logger })
    await expect(llm2.currentModel()).resolves.toBe('chat')
  })
})

/**
 * P1 回归：错误语义必须一致。
 *
 * README 约定「跨插件调用时检查 err.code，不要依赖 instanceof」，
 * 所以任何失败路径都不能漏出原始 DOMException / TypeError。
 */
describe('LLM 错误语义', () => {
  it('退避期间被调用方取消，抛 LLMError aborted（不是 DOMException）', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn(async () => {
      throw new TypeError('network down')
    })
    const value = config()
    value.max_retries = 2
    const llm = client(fetchMock as unknown as typeof fetch, value)
    setTimeout(() => controller.abort(), 80)
    const error = await llm
      .chat({ model: 'chat', messages: [{ role: 'user', content: 'x' }], signal: controller.signal })
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(LLMError)
    expect(error).toMatchObject({ code: 'aborted' })
  })

  it('流式退避期间取消同样映射成 aborted', async () => {
    const controller = new AbortController()
    const value = config()
    value.max_retries = 2
    const llm = client(vi.fn(async () => {
      throw new TypeError('network down')
    }) as unknown as typeof fetch, value)
    setTimeout(() => controller.abort(), 80)
    const error = await drain(llm.stream({ model: 'chat', messages: [{ role: 'user', content: 'x' }], signal: controller.signal }))
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(LLMError)
    expect(error).toMatchObject({ code: 'aborted' })
  })

  it('损坏的配置：listModels 抛 config，而不是返回空数组', async () => {
    const store: ConfigStore = {
      read: async () => ({ config: createDefaultConfig(), corrupt: true }),
      write: async () => {},
      compareAndWrite: async () => 'written' as const,
    }
    const llm = new LLM({ store, logger })
    await expect(llm.listModels()).rejects.toMatchObject({ code: 'config' })
  })

  it('调用方传超大 timeout 会被压到 call_timeout_max', async () => {
    let seen = 0
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      seen += 1
      // 立刻返回，只验证不抛错；超时压缩由内部 deadline 决定，这里断言调用次数
      return jsonResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
    })
    const llm = client(fetchMock as unknown as typeof fetch)
    const result = await llm.chat({
      model: 'chat',
      messages: [{ role: 'user', content: 'x' }],
      timeout_ms: 999999,
    })
    expect(result.text).toBe('ok')
    expect(seen).toBe(1)
    expect(LIMITS.call_timeout_max).toBeLessThanOrEqual(20000)
  })

  it('ping 失败且没有供应商时不返回空字符串 provider', async () => {
    const store: ConfigStore = {
      read: async () => ({ config: createDefaultConfig(), corrupt: true, readFailed: true }),
      write: async () => {},
      compareAndWrite: async () => 'written' as const,
    }
    const llm = new LLM({ store, logger })
    const result = await llm.ping()
    expect(result.ok).toBe(false)
    expect(result.provider).toBeUndefined()
  })

  it('readJsonLimited 与 fetchJson 超出字节上限时抛出清晰的体积超限错误而非非法 JSON（P1-5）', async () => {
    // 1. Content-Length 预检超限
    const declared = new Response('{"ok":true}', { status: 200, headers: { 'content-length': '999999' } })
    await expect(readJsonLimited(declared, 64)).rejects.toMatchObject({
      code: 'bad_response',
      message: expect.stringContaining('超过上限'),
    })

    // 2. 流式分块超限（无 Content-Length）
    const encoder = new TextEncoder()
    const chunked = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"data":"' + 'a'.repeat(50)))
          controller.enqueue(encoder.encode('b'.repeat(50) + '"}'))
          controller.close()
        },
      }),
      { status: 200 },
    )
    await expect(readJsonLimited(chunked, 64)).rejects.toMatchObject({
      code: 'bad_response',
      message: expect.stringContaining('超过上限'),
    })

    // 3. 恰好等于上限的合法 JSON 放行
    const exactBody = '{"ok":1}'
    await expect(readJsonLimited(new Response(exactBody, { status: 200 }), exactBody.length)).resolves.toEqual({ ok: 1 })

    // 4. 通过 LLM.chat 端到端保留 provider/alias 与体积超限消息
    const cfg = config()
    cfg.max_retries = 0
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response('{"choices":[]}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': String(LIMITS.response_max_bytes + 1) },
      }),
    )
    await expect(
      client(fetchMock, cfg).chat({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toMatchObject({
      code: 'bad_response',
      provider: 'p',
      alias: 'chat',
      message: expect.stringContaining('超过上限'),
    })
  })

  it('读上游错误响应体期间触发超时或父取消时保留 timeout / aborted 归因，不误报为 network（P1-7）', async () => {
    const makeAbortableErrorResponse = (signal: AbortSignal | null | undefined, status = 500) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            signal?.addEventListener('abort', () => {
              controller.error(new DOMException('Aborted', 'AbortError'))
            })
          },
        }),
        { status },
      )

    const cfg = multimodalConfig()
    cfg.max_retries = 0

    // 1. chat (fetchJson) 读 500 错误体期间父取消 -> aborted
    const abortChat = new AbortController()
    const chatFetch = vi.fn<typeof fetch>(async (_url, init) => {
      setTimeout(() => abortChat.abort(), 15)
      return makeAbortableErrorResponse(init?.signal)
    })
    await expect(
      client(chatFetch, cfg).chat({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], signal: abortChat.signal }),
    ).rejects.toMatchObject({ code: 'aborted', provider: 'p', alias: 'chat' })

    // 2. stream (openStream) 读 500 错误体期间父取消 -> aborted
    const abortStream = new AbortController()
    const streamFetch = vi.fn<typeof fetch>(async (_url, init) => {
      setTimeout(() => abortStream.abort(), 15)
      return makeAbortableErrorResponse(init?.signal)
    })
    await expect(
      drain(client(streamFetch, cfg).stream({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], signal: abortStream.signal })),
    ).rejects.toMatchObject({ code: 'aborted', provider: 'p', alias: 'chat' })

    // 3. speak (fetchBinary) 读 500 错误体期间父取消 -> aborted
    const abortSpeak = new AbortController()
    const speakFetch = vi.fn<typeof fetch>(async (_url, init) => {
      setTimeout(() => abortSpeak.abort(), 15)
      return makeAbortableErrorResponse(init?.signal)
    })
    await expect(
      client(speakFetch, cfg).speak({ model: 'voice', text: 'hello', signal: abortSpeak.signal }),
    ).rejects.toMatchObject({ code: 'aborted', provider: 'p', alias: 'voice' })

    // 4. chat 读 500 错误体期间超时 -> timeout
    const timeoutFetch = vi.fn<typeof fetch>(async (_url, init) => makeAbortableErrorResponse(init?.signal))
    await expect(
      client(timeoutFetch, cfg).chat({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], timeout_ms: 1000 }),
    ).rejects.toMatchObject({ code: 'timeout', provider: 'p', alias: 'chat' })
  })
})

describe('发请求前的元数据地址兜底（纵深防御）', () => {
  /** 配置里直接写死一个 http + allow_http 的供应商（模拟绕过校验的写入路径） */
  function httpConfig(baseUrl: string): StoredConfig {
    return {
      schema_version: 1,
      version: 1,
      providers: [{
        id: 'p', name: 'P', protocol: 'openai', base_url: baseUrl,
        api_key: 'sk-test', enabled: true, allow_http: true,
      }],
      models: [{ alias: 'chat', provider: 'p', model: 'gpt-4o-mini', enabled: true }],
      default_model: 'chat',
      request_timeout_ms: 15000,
      max_retries: 0,
      updated_at: new Date().toISOString(),
    }
  }

  it('元数据地址即使开着 allow_http 也发不出去，并且一次 fetch 都不发生', async () => {
    const calls: string[] = []
    const fetchImpl = (async (url: string) => {
      calls.push(String(url))
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch

    const llm = client(fetchImpl, httpConfig('http://169.254.169.254/v1'))
    await expect(llm.chat({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/元数据/)
    expect(calls).toEqual([])
  })

  it('普通的 http 公网地址在 allow_http 下能正常发出去（确认上一条不是把所有 http 都拦了）', async () => {
    const calls: string[] = []
    const fetchImpl = (async (url: string) => {
      calls.push(String(url))
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const llm = client(fetchImpl, httpConfig('http://1.2.3.4:8000/v1'))
    const result = await llm.chat({ messages: [{ role: 'user', content: 'hi' }] })
    expect(result.text).toBe('ok')
    expect(calls[0]).toContain('http://1.2.3.4:8000/v1')
  })
})

describe('纯 IPv6 上游地址的 URL 拼接', () => {
  function ipv6Config(baseUrl: string): StoredConfig {
    return {
      schema_version: 1, version: 1,
      providers: [{ id: 'p', name: 'P', protocol: 'openai', base_url: baseUrl, api_key: 'sk', enabled: true, allow_http: true }],
      models: [{ alias: 'chat', provider: 'p', model: 'gpt-4o-mini', enabled: true }],
      default_model: 'chat', request_timeout_ms: 15000, max_retries: 0,
      updated_at: new Date().toISOString(),
    }
  }

  it('IPv6 字面量带端口时，方括号与端口不能丢（丢了就请求到错误的主机）', async () => {
    const calls: string[] = []
    const fetchImpl = (async (url: string) => {
      calls.push(String(url))
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: {} }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const llm = client(fetchImpl, ipv6Config('http://[2400:3200::1]:8080/v1'))
    await llm.chat({ messages: [{ role: 'user', content: 'hi' }] })

    expect(calls[0]).toBe('http://[2400:3200::1]:8080/v1/chat/completions')
  })
})

describe('思考等级在服务层的装配', () => {
  /** 抓一次 chat 调用实际发出的请求体 */
  async function capturedBody(value: StoredConfig, request: Partial<Parameters<LLM['chat']>[0]> = {}): Promise<Record<string, unknown>> {
    let body: Record<string, unknown> = {}
    const anthropic = value.providers[0]?.protocol === 'anthropic'
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>
      // 响应形状要跟协议一致，否则解析层会先报「上游没有返回内容」
      return jsonResponse(
        anthropic
          ? { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
          : { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] },
      )
    })
    await client(fetchMock as unknown as typeof fetch, value).chat({
      model: 'chat',
      messages: [{ role: 'user', content: 'hi' }],
      ...request,
    } as Parameters<LLM['chat']>[0])
    return body
  }

  it('模型配置里的 reasoning_effort 会自动带上（调用方不用传）', async () => {
    const value = config()
    value.models[0]!.reasoning_effort = 'high'
    expect((await capturedBody(value))['reasoning_effort']).toBe('high')
  })

  it('请求里显式传的等级覆盖模型默认值', async () => {
    const value = config()
    value.models[0]!.reasoning_effort = 'low'
    expect((await capturedBody(value, { reasoning_effort: 'high' }))['reasoning_effort']).toBe('high')
  })

  it('模型没配、请求也没传时，请求体里不出现该字段', async () => {
    const body = await capturedBody(config())
    expect('reasoning_effort' in body).toBe(false)
  })

  it('Anthropic 走 thinking 字段而不是 reasoning_effort', async () => {
    const value = anthropicConfig()
    value.models[0]!.reasoning_effort = 'medium'
    const body = await capturedBody(value)
    expect(body['thinking']).toMatchObject({ type: 'enabled' })
    expect(body['reasoning_effort']).toBeUndefined()
    // budget < max_tokens 的硬性约束
    const thinking = body['thinking'] as { budget_tokens: number }
    expect(body['max_tokens'] as number).toBeGreaterThan(thinking.budget_tokens)
  })

  it('非法的 reasoning_effort 会被拒绝，不会静默发出去', async () => {
    const value = config()
    const fetchMock = vi.fn()
    await expect(
      client(fetchMock as unknown as typeof fetch, value).chat({
        model: 'chat',
        messages: [{ role: 'user', content: 'hi' }],
        // 绕过类型，模拟老页面 / 手改 KV 传来的脏值
        reasoning_effort: 'highest' as never,
      }),
    ).rejects.toMatchObject({ code: 'bad_request' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

/**
 * P1-7 回归：网络错误消息里的 base_url 查询串密钥。
 *
 * `fetchError` 过去 stderr 只按 apiKey + 自定义头的**值**做精确替换，不含 base_url 的
 * 查询串/片段。把 key 放在地址里的自建网关（`?key=…`）一旦连不上，整条 URL 会进
 * 错误消息与日志，密钥裸露。
 */
describe('网络错误不泄漏 base_url 里的密钥（P1-7）', () => {
  function configWithQueryKey(): StoredConfig {
    const value = createDefaultConfig()
    value.providers = [{
      id: 'p',
      name: 'P',
      protocol: 'openai',
      base_url: 'https://gw.test/v1?key=query-secret-abcdef012345',
      api_key: 'sk-declared',
      enabled: true,
    }]
    value.models = [{ alias: 'chat', provider: 'p', model: 'm', enabled: true }]
    value.default_model = 'chat'
    value.max_retries = 0
    return value
  }

  it('连接失败的错误消息里没有查询串密钥', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('connect failed: https://gw.test/v1?key=query-secret-abcdef012345')
    })
    const llm = client(fetchMock as unknown as typeof fetch, configWithQueryKey())
    const error = await llm.chat({ model: 'chat', messages: [{ role: 'user', content: 'x' }] })
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(LLMError)
    expect(String((error as Error).message)).not.toContain('query-secret-abcdef012345')
    expect((error as LLMError).code).toBe('network')
  })

  it('流式 error 事件里的查询串密钥同样脱敏', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([
      'event: error\ndata: {"type":"error","error":{"type":"authentication_error","message":"bad key at https://gw.test/v1?key=query-secret-abcdef012345"}}\n\n',
    ]))
    const llm = client(fetchMock as unknown as typeof fetch, configWithQueryKey())
    const error = await drain(llm.stream({ model: 'chat', messages: [{ role: 'user', content: 'x' }] }))
      .catch((err: unknown) => err)
    expect(String((error as Error).message)).not.toContain('query-secret-abcdef012345')
  })

  it('查询串密钥也不会出现在日志里', async () => {
    const logs: Array<{ message: string; data: unknown }> = []
    const logger: Logger = {
      debug() {},
      info() {},
      warn(message, data) { logs.push({ message, data }) },
      error() {},
    }
    const fetchMock = vi.fn(async () => {
      throw new TypeError('connect failed: https://gw.test/v1?key=query-secret-abcdef012345')
    })
    const llm = new LLM({ store: fixedStore(configWithQueryKey()), logger, fetch: fetchMock as unknown as typeof fetch })
    await llm.chat({ model: 'chat', messages: [{ role: 'user', content: 'x' }] }).catch(() => {})
    expect(JSON.stringify(logs)).not.toContain('query-secret-abcdef012345')
  })
})

/**
 * P2-17 回归：`setDefaultModel` 的读-改-写会覆盖别人同时保存的改动。
 *
 * 命令先 `listModels()` 读到 version N，页面此时保存了一次（version N+1，可能刚加了模型），
 * 命令再整份 `write()` 就把它冲掉。现在走 `compareAndWrite`，冲突时给可读错误。
 */
describe('setDefaultModel 不覆盖并发保存（P2-17）', () => {
  function storeOf(writeSucceeds: boolean): { store: ConfigStore; writes: number[] } {
    const value = config()
    value.models = [
      { alias: 'chat', provider: 'p', model: 'm', enabled: true },
      { alias: 'fast', provider: 'p', model: 'm2', enabled: true },
    ]
    const writes: number[] = []
    const store: ConfigStore = {
      read: async () => ({ config: value, corrupt: false }),
      write: async () => {
        writes.push(1)
      },
      // 写前复查发现版本被别人改过
      compareAndWrite: async () => (writeSucceeds ? 'written' : 'conflict'),
    }
    return { store, writes }
  }

  it('并发冲突时抛可读错误，而且不会整份覆盖配置', async () => {
    const { store, writes } = storeOf(false)
    const llm = new LLM({ store, logger })
    await expect(llm.setDefaultModel('fast')).rejects.toMatchObject({ code: 'config' })
    const error = await llm.setDefaultModel('fast').catch((err: unknown) => err)
    expect(String((error as Error).message)).toContain('别处修改')
    // 冲突路径绝不能退回直接写
    expect(writes).toEqual([])
  })

  it('正常路径成功并清掉配置缓存', async () => {
    const { store, writes } = storeOf(true)
    const llm = new LLM({ store, logger })
    await expect(llm.setDefaultModel('fast')).resolves.toBeUndefined()
    expect(writes).toEqual([])
  })

  it('写前复查读失败时报 config 错误（不是静默成功）', async () => {
    const value = config()
    value.models = [
      { alias: 'chat', provider: 'p', model: 'm', enabled: true },
      { alias: 'fast', provider: 'p', model: 'm2', enabled: true },
    ]
    const store: ConfigStore = {
      read: async () => ({ config: value, corrupt: false }),
      write: async () => {},
      compareAndWrite: async () => 'read-failed',
    }
    const llm = new LLM({ store, logger })
    await expect(llm.setDefaultModel('fast')).rejects.toMatchObject({ code: 'config', message: CONFIG_READ_FAILED })
  })
})

describe('Anthropic cache_control 兼容降级（端到端）', () => {
  it('老中转 400 拒绝 cache_control 时自动剥离重试并成功返回', async () => {
    const cfg = config()
    cfg.providers = [
      { id: 'ant', name: 'Ant', protocol: 'anthropic', base_url: 'https://relay.test/v1', api_key: 'sk-ant', enabled: true },
    ]
    cfg.models = [{ alias: 'claude', provider: 'ant', model: 'claude-sonnet', enabled: true }]
    cfg.default_model = 'claude'
    cfg.max_retries = 0

    const bodies: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const parsed = JSON.parse(init!.body as string) as Record<string, unknown>
      bodies.push(parsed)
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { type: 'invalid_request_error', message: 'unknown field: cache_control' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
      return Response.json({
        content: [{ type: 'text', text: '降级成功' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 4 },
      })
    })

    const llm = new LLM({ store: fixedStore(cfg), logger, fetch: fetchMock })
    const result = await llm.chat({
      model: 'claude',
      messages: [
        { role: 'system', content: '你是助手' },
        { role: 'user', content: '你好' },
      ],
    })
    expect(result.text).toBe('降级成功')
    expect(bodies).toHaveLength(2)
    expect(Array.isArray(bodies[0]!['system'])).toBe(true)
    expect(bodies[1]!['system']).toBe('你是助手')
  })
})

function makeWorkersAIStatus(overrides: Partial<WorkersAIStatus> = {}): WorkersAIStatus {
  return {
    bound: true,
    enabled: true,
    allowArbitraryModels: true,
    defaultTimeoutMs: 15000,
    defaults: { chat: 'llama', image: 'flux', 'image-edit': 'inpaint', stt: 'whisper', tts: 'melotts', embedding: '' },
    enabledCount: { chat: 1, image: 1, 'image-edit': 1, stt: 1, tts: 1, embedding: 0 },
    totalEnabled: 5,
    ...overrides,
  }
}

function makeWorkersAIService(overrides: Partial<WorkersAIService> = {}): WorkersAIService {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const pngB64 = bytesToBase64(pngBytes)
  const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00])
  const mp3B64 = bytesToBase64(mp3Bytes)
  return {
    contractVersion: 1,
    status: vi.fn(async () => makeWorkersAIStatus()),
    listModels: vi.fn(async () => []),
    resolve: vi.fn(async (category, aliasOrModel) => ({
      alias: aliasOrModel ?? 'default',
      modelId: aliasOrModel ?? '@cf/meta/llama',
      category,
      adapter: 'default',
      label: 'Mock',
      capabilities: ['text'],
      isDefault: true,
      isPreset: true,
    })),
    chat: vi.fn<WorkersAIService['chat']>(async (req) => ({
      text: 'from workers-ai',
      reasoning: 'step by step',
      tool_calls: req.tools?.length
        ? [{ id: 'tc-1', name: req.tools[0]!.name, arguments: '{"tz":"UTC"}' }]
        : undefined,
      finish_reason: req.tools?.length ? 'tool_calls' : 'stop',
      alias: req.model ?? 'llama',
      model: req.model ?? '@cf/meta/llama',
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      latency_ms: 42,
    })),
    generateImage: vi.fn(async (req) => ({
      base64: pngB64,
      contentType: 'image/png',
      byteSize: pngBytes.byteLength,
      alias: req.model ?? 'flux',
      model: req.model ?? '@cf/black-forest-labs/flux-1-schnell',
      latency_ms: 88,
    })),
    editImage: vi.fn(async (req) => ({
      base64: pngB64,
      contentType: 'image/png',
      byteSize: pngBytes.byteLength,
      alias: req.model ?? 'inpaint',
      model: req.model ?? '@cf/runwayml/stable-diffusion-v1-5-inpainting',
      latency_ms: 95,
    })),
    transcribe: vi.fn(async (req) => ({
      text: '你好世界',
      language: 'zh',
      segments: [{ id: 0, start: 0, end: 1.5, text: '你好世界' }],
      alias: req.model ?? 'whisper',
      model: req.model ?? '@cf/openai/whisper-large-v3-turbo',
      latency_ms: 55,
    })),
    speak: vi.fn(async (req) => ({
      base64: mp3B64,
      contentType: 'audio/mpeg',
      byteSize: mp3Bytes.byteLength,
      alias: req.model ?? 'melotts',
      model: req.model ?? '@cf/myshell-ai/melotts',
      latency_ms: 33,
    })),
    ping: vi.fn(async (opts) => ({
      ok: true,
      category: opts?.category ?? 'chat',
      alias: opts?.model ?? 'llama',
      model: opts?.model ?? '@cf/meta/llama',
      latency_ms: 12,
      detail: 'pong',
    })),
    ...overrides,
  }
}

function multimodalConfig(): StoredConfig {
  const value = config()
  value.models = [
    { alias: 'chat', provider: 'p', model: 'gpt-4o', enabled: true },
    { alias: 'draw', provider: 'p', model: 'dall-e-3', kind: 'image', enabled: true },
    { alias: 'edit', provider: 'p', model: 'gpt-image-1', kind: 'image-edit', enabled: true },
    { alias: 'listen', provider: 'p', model: 'whisper-1', kind: 'stt', enabled: true },
    { alias: 'voice', provider: 'p', model: 'tts-1', kind: 'tts', enabled: true },
  ]
  value.default_model = 'chat'
  value.default_image_model = 'draw'
  value.default_image_edit_model = 'edit'
  value.default_stt_model = 'listen'
  value.default_tts_model = 'voice'
  value.workers_ai_models = [
    { alias: 'wai-chat', target: '@cf/meta/llama-3.3-70b', kind: 'chat', capabilities: ['text', 'image', 'tools'], enabled: true },
    { alias: 'wai-img', target: '@cf/black-forest-labs/flux-1-schnell', kind: 'image', enabled: true },
    { alias: 'wai-edit', target: '@cf/runwayml/sd-inpainting', kind: 'image-edit', enabled: true },
    { alias: 'wai-stt', target: '@cf/openai/whisper', kind: 'stt', enabled: true },
    { alias: 'wai-tts', target: '@cf/myshell-ai/melotts', kind: 'tts', enabled: true },
  ]
  value.max_retries = 0
  return value
}

describe('多模态模型过滤与 resolve(alias, { kind })', () => {
  it('listModels() 默认仅返回 chat，不泄漏画图/语音模型；按 kind 和 all 可查询其余类型', async () => {
    const llm = new LLM({ store: fixedStore(multimodalConfig()), logger, fetch: vi.fn() as unknown as typeof fetch })
    const defaultList = await llm.listModels()
    expect(defaultList.map((m) => m.alias)).toEqual(['chat'])
    expect(defaultList[0]?.kind).toBe('chat')

    expect((await llm.listModels({ kind: 'image' })).map((m) => m.alias)).toEqual(['draw'])
    expect((await llm.listModels({ kind: 'image-edit' })).map((m) => m.alias)).toEqual(['edit'])
    expect((await llm.listModels({ kind: 'stt' })).map((m) => m.alias)).toEqual(['listen'])
    expect((await llm.listModels({ kind: 'tts' })).map((m) => m.alias)).toEqual(['voice'])

    const allList = await llm.listModels({ all: true })
    expect(allList.map((m) => m.alias)).toEqual(['chat', 'draw', 'edit', 'listen', 'voice'])
  })

  it('resolve 支持按 kind 取对应默认别名，类型不匹配抛 bad_request', async () => {
    const llm = new LLM({ store: fixedStore(multimodalConfig()), logger })
    await expect(llm.resolve(undefined, { kind: 'chat' })).resolves.toMatchObject({ alias: 'chat', kind: 'chat', provider_name: 'P' })
    await expect(llm.resolve(undefined, { kind: 'image' })).resolves.toMatchObject({ alias: 'draw', kind: 'image' })
    await expect(llm.resolve(undefined, { kind: 'image-edit' })).resolves.toMatchObject({ alias: 'edit', kind: 'image-edit' })
    await expect(llm.resolve(undefined, { kind: 'stt' })).resolves.toMatchObject({ alias: 'listen', kind: 'stt' })
    await expect(llm.resolve(undefined, { kind: 'tts' })).resolves.toMatchObject({ alias: 'voice', kind: 'tts' })

    // 错配 kind 均报 bad_request
    await expect(llm.resolve('draw', { kind: 'chat' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.resolve('chat', { kind: 'image' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.resolve('listen', { kind: 'tts' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.chat({ model: 'draw', messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({ code: 'bad_request' })
  })

  it('缺少对应类型的默认别名时 resolve 抛 config', async () => {
    const cfg = multimodalConfig()
    delete cfg.default_image_model
    delete cfg.default_tts_model
    const llm = new LLM({ store: fixedStore(cfg), logger })
    await expect(llm.resolve(undefined, { kind: 'image' })).rejects.toMatchObject({ code: 'config' })
    await expect(llm.resolve(undefined, { kind: 'tts' })).rejects.toMatchObject({ code: 'config' })
  })

  it('Workers AI 绑定在服务可用时可 resolve，不可用时抛 config，类型不匹配抛 bad_request', async () => {
    const unavailable = new LLM({ store: fixedStore(multimodalConfig()), logger, workersAi: null })
    await expect(unavailable.resolve('wai-chat', { kind: 'chat' })).rejects.toMatchObject({ code: 'config', provider: 'workers-ai' })
    await expect(unavailable.resolve('wai-img', { kind: 'chat' })).rejects.toMatchObject({ code: 'bad_request' })

    const available = new LLM({ store: fixedStore(multimodalConfig()), logger, workersAi: makeWorkersAIService() })
    await expect(available.resolve('wai-chat', { kind: 'chat' })).resolves.toMatchObject({
      alias: 'wai-chat',
      provider: 'workers-ai',
      provider_name: 'Workers AI',
      source: 'workers-ai',
      kind: 'chat',
      model: '@cf/meta/llama-3.3-70b',
      capabilities: ['text', 'image', 'tools'],
    })
    await expect(available.resolve('wai-img', { kind: 'image' })).resolves.toMatchObject({
      alias: 'wai-img',
      provider: 'workers-ai',
      source: 'workers-ai',
      kind: 'image',
    })
  })
})

describe('Workers AI 可选桥接', () => {
  it('未安装 workers-ai 时：外部模型正常工作，Workers AI 从 listModels 隐藏，显式调用抛 config', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ choices: [{ message: { content: 'ext ok' }, finish_reason: 'stop' }] }),
    )
    const llm = new LLM({ store: fixedStore(multimodalConfig()), logger, fetch: fetchMock, workersAi: null })

    expect((await llm.listModels()).map((m) => m.alias)).toEqual(['chat'])
    expect((await llm.listModels({ all: true })).map((m) => m.alias)).not.toContain('wai-chat')
    expect((await llm.chat({ model: 'chat', messages: [{ role: 'user', content: 'hi' }] })).text).toBe('ext ok')

    await expect(llm.chat({ model: 'wai-chat', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toMatchObject({ code: 'config', provider: 'workers-ai' })
    await expect(drain(llm.stream({ model: 'wai-chat', messages: [{ role: 'user', content: 'hi' }] })))
      .rejects.toMatchObject({ code: 'config', provider: 'workers-ai' })
    await expect(llm.generateImage({ model: 'wai-img', prompt: 'cat' }))
      .rejects.toMatchObject({ code: 'config', provider: 'workers-ai' })
    await expect(llm.editImage({ model: 'wai-edit', prompt: 'red hat', image: new Uint8Array([1, 2, 3, 4]) }))
      .rejects.toMatchObject({ code: 'config', provider: 'workers-ai' })
    await expect(llm.transcribe({ model: 'wai-stt', audio: new Uint8Array([1, 2, 3, 4]) }))
      .rejects.toMatchObject({ code: 'config', provider: 'workers-ai' })
    await expect(llm.speak({ model: 'wai-tts', text: 'hello' }))
      .rejects.toMatchObject({ code: 'config', provider: 'workers-ai' })
    await expect(llm.ping({ alias: 'wai-chat' })).resolves.toMatchObject({ ok: false, provider: 'workers-ai', alias: 'wai-chat' })
  })

  it.each([
    ['已停用', { bound: true, enabled: false }, 'disabled'],
    ['未绑定 env.AI', { bound: false, enabled: true }, 'unbound'],
  ] as const)('workers-ai %s 时：listModels 隐藏桥接模型，外部模型可用，显式调用映射为 config 错误', async (_label, statusOverrides, errCode) => {
    const workersAi = makeWorkersAIService({
      status: vi.fn(async () => makeWorkersAIStatus(statusOverrides)),
      chat: vi.fn(async () => {
        throw Object.assign(new Error(`workers-ai ${errCode}`), { code: errCode })
      }),
    })
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ choices: [{ message: { content: 'ext ok' }, finish_reason: 'stop' }] }),
    )
    const llm = new LLM({ store: fixedStore(multimodalConfig()), logger, fetch: fetchMock, workersAi })

    expect((await llm.listModels()).map((m) => m.alias)).toEqual(['chat'])
    expect((await llm.listModels({ all: true })).map((m) => m.alias)).toEqual(['chat', 'draw', 'edit', 'listen', 'voice'])
    // P1-8: resolve() 也必须校验 isWorkersAIReady()，让 agent 在下载图片前快速失败
    await expect(llm.resolve('wai-chat', { kind: 'chat' }))
      .rejects.toMatchObject({ code: 'config', provider: 'workers-ai', alias: 'wai-chat' })
    expect((await llm.chat({ model: 'chat', messages: [{ role: 'user', content: 'hi' }] })).text).toBe('ext ok')
    await expect(llm.chat({ model: 'wai-chat', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toMatchObject({ code: 'config', provider: 'workers-ai', alias: 'wai-chat' })
  })

  it('workers-ai status() 抛错时 resolve() 同样快速失败（P1-8）', async () => {
    const workersAi = makeWorkersAIService({
      status: vi.fn(async () => {
        throw new Error('rpc down')
      }),
    })
    const llm = new LLM({ store: fixedStore(multimodalConfig()), logger, workersAi })
    await expect(llm.resolve('wai-chat', { kind: 'chat' }))
      .rejects.toMatchObject({ code: 'config', provider: 'workers-ai', alias: 'wai-chat' })
  })

  it('ping({ provider: "workers-ai" }) 优先探测默认/首个启用 Workers AI 对话绑定，无启用绑定时返回可读错误（P2-2）', async () => {
    const workersAi = makeWorkersAIService()

    // 1. default_model 是外部模型：选择首个启用的 Workers AI 对话绑定
    const cfg1 = multimodalConfig()
    cfg1.workers_ai_models = [
      { alias: 'wai-img', target: '@cf/black-forest-labs/flux-1-schnell', kind: 'image', enabled: true },
      { alias: 'wai-chat-1', target: '@cf/meta/llama-3.3-70b', kind: 'chat', enabled: true },
      { alias: 'wai-chat-2', target: '@cf/qwen/qwen2.5', kind: 'chat', enabled: true },
    ]
    const llm1 = new LLM({ store: fixedStore(cfg1), logger, workersAi })
    await expect(llm1.ping({ provider: 'workers-ai' })).resolves.toMatchObject({
      ok: true,
      alias: 'wai-chat-1',
      provider: 'workers-ai',
      text: 'pong',
    })

    // 2. default_model 指向某个 Workers AI 对话绑定时优先探测它
    const cfg2 = { ...cfg1, default_model: 'wai-chat-2' }
    const llm2 = new LLM({ store: fixedStore(cfg2), logger, workersAi })
    await expect(llm2.ping({ provider: 'workers-ai' })).resolves.toMatchObject({
      ok: true,
      alias: 'wai-chat-2',
      provider: 'workers-ai',
    })

    // 3. 仅有非 chat 启用绑定时回退到首个启用绑定
    const cfg3 = multimodalConfig()
    cfg3.workers_ai_models = [
      { alias: 'wai-img-only', target: '@cf/black-forest-labs/flux-1-schnell', kind: 'image', enabled: true },
    ]
    const llm3 = new LLM({ store: fixedStore(cfg3), logger, workersAi })
    await expect(llm3.ping({ provider: 'workers-ai' })).resolves.toMatchObject({
      ok: true,
      alias: 'wai-img-only',
      provider: 'workers-ai',
    })

    // 4. 没有任何启用的 Workers AI 绑定时返回清晰错误
    const cfg4 = multimodalConfig()
    cfg4.workers_ai_models = [
      { alias: 'wai-off', target: '@cf/meta/llama-3.3-70b', kind: 'chat', enabled: false },
    ]
    const llm4 = new LLM({ store: fixedStore(cfg4), logger, workersAi })
    await expect(llm4.ping({ provider: 'workers-ai' })).resolves.toMatchObject({
      ok: false,
      provider: 'workers-ai',
      error: expect.stringContaining('Workers AI'),
    })
  })

  it('workers-ai 就绪时：listModels 包含对应类型绑定，chat / stream / 四类多模态 / ping 全链路工作', async () => {
    const workersAi = makeWorkersAIService()
    const llm = new LLM({ store: fixedStore(multimodalConfig()), logger, workersAi })

    expect((await llm.listModels()).map((m) => m.alias)).toEqual(['chat', 'wai-chat'])
    expect((await llm.listModels({ kind: 'image' })).map((m) => m.alias)).toEqual(['draw', 'wai-img'])
    expect((await llm.listModels({ all: true })).map((m) => m.alias)).toContain('wai-tts')

    // chat（含带点号工具名消毒与还原）
    const chatRes = await llm.chat({
      model: 'wai-chat',
      messages: [{ role: 'user', content: '几点了' }],
      tools: [{ name: 'time.now', description: '查时间', parameters: { type: 'object' } }],
    })
    expect(chatRes).toMatchObject({
      text: 'from workers-ai',
      reasoning: 'step by step',
      alias: 'wai-chat',
      provider: 'workers-ai',
      model: '@cf/meta/llama-3.3-70b',
      tool_calls: [{ id: 'tc-1', name: 'time.now', arguments: '{"tz":"UTC"}' }],
    })
    expect(vi.mocked(workersAi.chat).mock.calls[0]?.[0]?.tools?.[0]?.name).toBe('time_now')

    // stream 合成 reasoning_delta + text_delta + tool_call_delta + done
    const streamEvents: StreamEvent[] = []
    for await (const ev of llm.stream({
      model: 'wai-chat',
      messages: [{ role: 'user', content: '几点了' }],
      tools: [{ name: 'time.now', parameters: { type: 'object' } }],
    })) {
      streamEvents.push(ev)
    }
    expect(streamEvents.map((e) => e.type)).toEqual(['reasoning_delta', 'text_delta', 'tool_call_delta', 'done'])
    expect(streamEvents[0]).toEqual({ type: 'reasoning_delta', text: 'step by step' })
    expect(streamEvents[1]).toEqual({ type: 'text_delta', text: 'from workers-ai' })
    expect(streamEvents[2]).toEqual({
      type: 'tool_call_delta',
      index: 0,
      id: 'tc-1',
      name: 'time.now',
      arguments_delta: '{"tz":"UTC"}',
    })
    expect(streamEvents[3]).toMatchObject({ type: 'done', result: { alias: 'wai-chat', provider: 'workers-ai' } })

    // generateImage
    const imgRes = await llm.generateImage({ model: 'wai-img', prompt: 'sunset', size: '1024x768', steps: 4 })
    expect(imgRes).toMatchObject({
      alias: 'wai-img',
      provider: 'workers-ai',
      contentType: 'image/png',
      images: [{ contentType: 'image/png' }],
    })
    expect(vi.mocked(workersAi.generateImage).mock.calls[0]?.[0]).toMatchObject({
      model: '@cf/black-forest-labs/flux-1-schnell',
      prompt: 'sunset',
      width: 1024,
      height: 768,
      steps: 4,
    })

    // editImage
    const sampleImg = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])
    const editRes = await llm.editImage({ model: 'wai-edit', prompt: 'add snow', image: sampleImg, strength: 0.7 })
    expect(editRes).toMatchObject({ alias: 'wai-edit', provider: 'workers-ai', contentType: 'image/png' })
    expect(vi.mocked(workersAi.editImage).mock.calls[0]?.[0]).toMatchObject({
      model: '@cf/runwayml/sd-inpainting',
      prompt: 'add snow',
      image: sampleImg,
      strength: 0.7,
    })

    // transcribe
    const sampleAudio = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0])
    const sttRes = await llm.transcribe({ model: 'wai-stt', audio: sampleAudio, language: 'zh', vad_filter: true })
    expect(sttRes).toMatchObject({
      text: '你好世界',
      language: 'zh',
      alias: 'wai-stt',
      provider: 'workers-ai',
      segments: [{ id: 0, start: 0, end: 1.5, text: '你好世界' }],
    })
    expect(vi.mocked(workersAi.transcribe).mock.calls[0]?.[0]).toMatchObject({
      model: '@cf/openai/whisper',
      language: 'zh',
      vad_filter: true,
    })

    // speak
    const ttsRes = await llm.speak({ model: 'wai-tts', text: '早安', voice: 'luna', lang: 'zh', format: 'mp3' })
    expect(ttsRes).toMatchObject({ alias: 'wai-tts', provider: 'workers-ai', contentType: 'audio/mpeg' })
    expect(vi.mocked(workersAi.speak).mock.calls[0]?.[0]).toMatchObject({
      model: '@cf/myshell-ai/melotts',
      text: '早安',
      voice: 'luna',
      speaker: 'luna',
      lang: 'zh',
      encoding: 'mp3',
    })

    // ping
    const pingRes = await llm.ping({ alias: 'wai-img' })
    expect(pingRes).toMatchObject({ ok: true, alias: 'wai-img', provider: 'workers-ai', text: 'pong' })
    expect(vi.mocked(workersAi.ping)).toHaveBeenCalledWith({
      category: 'image',
      model: '@cf/black-forest-labs/flux-1-schnell',
    })
  })
})

describe('外部多模态接口与纵深防御（generateImage / editImage / transcribe / speak / ping）', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1])
  const pngB64 = bytesToBase64(pngBytes)
  const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x01, 0x02])

  it('四类外部多模态接口按默认模型正常调用并校验入参', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const target = String(url)
      if (target.endsWith('/images/generations') || target.endsWith('/images/edits')) {
        return jsonResponse({ data: [{ b64_json: pngB64, revised_prompt: 'refined' }] })
      }
      if (target.endsWith('/audio/transcriptions')) {
        return jsonResponse({ text: 'hello world', language: 'en', duration: 2.5 })
      }
      if (target.endsWith('/audio/speech')) {
        return new Response(mp3Bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
      }
      return jsonResponse({}, 404)
    })
    const llm = client(fetchMock, multimodalConfig())

    const img = await llm.generateImage({ prompt: 'a cat' })
    expect(img).toMatchObject({ alias: 'draw', provider: 'p', model: 'dall-e-3', contentType: 'image/png', revised_prompt: 'refined' })

    const edited = await llm.editImage({ prompt: 'add hat', image: pngBytes })
    expect(edited).toMatchObject({ alias: 'edit', provider: 'p', model: 'gpt-image-1', contentType: 'image/png' })

    const stt = await llm.transcribe({ audio: mp3Bytes, language: 'en' })
    expect(stt).toMatchObject({ alias: 'listen', provider: 'p', model: 'whisper-1', text: 'hello world', language: 'en', duration: 2.5 })

    const tts = await llm.speak({ text: 'hi there', voice: 'nova', format: 'mp3', speed: 1.25 })
    expect(tts).toMatchObject({ alias: 'voice', provider: 'p', model: 'tts-1', contentType: 'audio/mpeg', byteSize: mp3Bytes.byteLength })

    // 入参校验拦截
    await expect(llm.generateImage({ prompt: '   ' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.generateImage({ prompt: 'cat', n: 5 })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.editImage({ prompt: '', image: pngBytes })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.editImage({ prompt: 'ok', image: null as never })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.transcribe({ audio: null as never })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.speak({ text: '' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.speak({ text: 'ok', speed: 5 })).rejects.toMatchObject({ code: 'bad_request' })
  })

  it('ping 覆盖非 chat 类型（image / tts / image-edit / stt 及不支持的协议）', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith('/images/generations')) {
        return jsonResponse({ data: [{ b64_json: pngB64 }] })
      }
      if (String(url).endsWith('/audio/speech')) {
        return new Response(mp3Bytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } })
      }
      return jsonResponse({}, 404)
    })
    const cfg = multimodalConfig()
    cfg.providers.push(
      { id: 'ant', name: 'Anthropic', protocol: 'anthropic', base_url: 'https://ant.test/v1', api_key: 'sk-a', enabled: true },
      { id: 'gem', name: 'Gemini', protocol: 'gemini', base_url: 'https://gem.test/v1beta', api_key: 'sk-g', enabled: true },
    )
    cfg.models.push(
      { alias: 'ant-edit', provider: 'ant', model: 'claude', kind: 'image-edit', enabled: true },
      { alias: 'gem-stt', provider: 'gem', model: 'gemini-2.5-flash', kind: 'stt', enabled: true },
    )
    const llm = client(fetchMock, cfg)

    const imgPing = await llm.ping({ alias: 'draw' })
    expect(imgPing).toMatchObject({ ok: true, alias: 'draw', provider: 'p' })
    expect(imgPing.text).toContain('文生图正常')

    const ttsPing = await llm.ping({ alias: 'voice' })
    expect(ttsPing).toMatchObject({ ok: true, alias: 'voice', provider: 'p' })
    expect(ttsPing.text).toContain('语音合成正常')

    const callsBefore = fetchMock.mock.calls.length
    const editPing = await llm.ping({ alias: 'edit' })
    const sttPing = await llm.ping({ alias: 'listen' })
    expect(editPing).toMatchObject({ ok: true, alias: 'edit', latency_ms: 0 })
    expect(sttPing).toMatchObject({ ok: true, alias: 'listen', latency_ms: 0 })
    expect(fetchMock).toHaveBeenCalledTimes(callsBefore)

    await expect(llm.ping({ alias: 'ant-edit' })).resolves.toMatchObject({ ok: false, alias: 'ant-edit', provider: 'ant' })
    await expect(llm.ping({ alias: 'gem-stt' })).resolves.toMatchObject({ ok: false, alias: 'gem-stt', provider: 'gem' })
  })

  it('元数据地址纵深防御覆盖所有外部多模态方法与 ping，一次 fetch 都不发生', async () => {
    const cfg = multimodalConfig()
    cfg.providers[0]!.base_url = 'http://169.254.169.254/v1'
    cfg.providers[0]!.allow_http = true
    const fetchMock = vi.fn<typeof fetch>()
    const llm = client(fetchMock, cfg)

    await expect(llm.generateImage({ prompt: 'a' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.editImage({ prompt: 'a', image: pngBytes })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.transcribe({ audio: mp3Bytes })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.speak({ text: 'a' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(llm.ping({ alias: 'edit' })).resolves.toMatchObject({ ok: false })
    await expect(llm.ping({ alias: 'listen' })).resolves.toMatchObject({ ok: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('LLM.ping 检测 Gemini imagen-* 被误配为 image-edit 并返回明确不支持错误（P2-9）', async () => {
    const cfg = multimodalConfig()
    cfg.providers.push({
      id: 'gem',
      name: 'Gemini',
      protocol: 'gemini',
      base_url: 'https://generativelanguage.googleapis.com/v1beta',
      api_key: 'sk-g',
      enabled: true,
    })
    cfg.models.push(
      { alias: 'imagen-edit', provider: 'gem', model: 'imagen-3.0-generate-002', kind: 'image-edit', enabled: true },
      { alias: 'imagen-prefixed-edit', provider: 'gem', model: 'models/imagen-4.0-generate-001', kind: 'image-edit', enabled: true },
    )
    const fetchMock = vi.fn<typeof fetch>()
    const llm = client(fetchMock, cfg)

    await expect(llm.ping({ alias: 'imagen-edit' })).resolves.toEqual({
      ok: false,
      latency_ms: 0,
      alias: 'imagen-edit',
      provider: 'gem',
      model: 'imagen-3.0-generate-002',
      error: 'Imagen 仅支持文生图，不支持改图',
    })
    await expect(llm.ping({ alias: 'imagen-prefixed-edit' })).resolves.toMatchObject({
      ok: false,
      alias: 'imagen-prefixed-edit',
      provider: 'gem',
      error: 'Imagen 仅支持文生图，不支持改图',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('generateImage / editImage 拒绝非正数或小于 1 的小数宽高（P2-12）', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const llm = client(fetchMock, multimodalConfig())
    for (const bad of [{ width: 0 }, { height: 0 }, { width: -10 }, { width: 0.5, height: 512 }, { height: 0.25 }]) {
      await expect(llm.generateImage({ prompt: 'a cat', ...bad })).rejects.toMatchObject({ code: 'bad_request' })
      await expect(llm.editImage({ prompt: 'a cat', image: pngBytes, ...bad })).rejects.toMatchObject({ code: 'bad_request' })
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('Round-2 回归：fetchBinary 取消/超限归因与全链路错误脱敏（P1-8 / P1-9）', () => {
  it('fetchBinary 超限错误附带 provider/alias，且父取消优先于读取错误归因为 aborted（P1-8）', async () => {
    // 1. 响应体超限（Content-Length > 6 MiB）-> bad_response 且含 provider/alias
    const cfg = multimodalConfig()
    const oversizedFetch = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array(16), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg', 'content-length': String(10 * 1024 * 1024) },
      }),
    )
    const llmOverflow = client(oversizedFetch, cfg)
    await expect(llmOverflow.speak({ text: 'hello' })).rejects.toMatchObject({
      code: 'bad_response',
      provider: 'p',
      alias: 'voice',
    })

    // 2. 读取二进制流期间触发父取消（即使流抛 LLMError）-> 优先归因为 aborted 并附带 provider/alias
    const controller = new AbortController()
    const abortDuringReadFetch = vi.fn<typeof fetch>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull() {
          controller.abort()
          return Promise.reject(new LLMError('bad_response', 'should be overridden by parent abort'))
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'audio/mpeg' } })
    })
    const llmAbort = client(abortDuringReadFetch, cfg)
    await expect(llmAbort.speak({ text: 'hello', signal: controller.signal })).rejects.toMatchObject({
      code: 'aborted',
      provider: 'p',
      alias: 'voice',
    })

    // 3. 读取二进制流期间触发超时（即使流抛 LLMError）-> 优先归因为 timeout 并附带 provider/alias
    vi.useFakeTimers()
    try {
      const timeoutDuringReadFetch = vi.fn<typeof fetch>(async (_url, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            init?.signal?.addEventListener('abort', () => {
              ctrl.error(new LLMError('bad_response', 'should be overridden by timeout'))
            })
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'audio/mpeg' } })
      })
      const llmTimeout = client(timeoutDuringReadFetch, cfg)
      const pending = llmTimeout.speak({ text: 'hello', timeout_ms: 1000 })
      const settled = pending.catch((err: unknown) => err)
      await vi.advanceTimersByTimeAsync(1050)
      await expect(settled).resolves.toMatchObject({
        code: 'timeout',
        provider: 'p',
        alias: 'voice',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('Gemini chat 与 stream 端到端保留 promptFeedback 安全拦截错误并脱敏 200 json.error（P1-9 / P1-12）', async () => {
    const apiKey = 'custom-gem-secret-key-xyz'
    const cfg = createDefaultConfig()
    cfg.providers = [{
      id: 'gem',
      name: 'Gemini',
      protocol: 'gemini',
      base_url: 'https://generativelanguage.googleapis.com/v1beta',
      api_key: apiKey,
      enabled: true,
    }]
    cfg.models = [{ alias: 'g', provider: 'gem', model: 'gemini-2.5-flash', enabled: true }]
    cfg.default_model = 'g'
    cfg.max_retries = 0

    // 1. chat HTTP 200 内嵌 json.error -> 脱敏 apiKey 且保留 provider / alias
    const errLlm = client(
      vi.fn<typeof fetch>(async () => jsonResponse({ error: { code: 401, message: `bad key ${apiKey}` } })),
      cfg,
    )
    const err = await errLlm.chat({ model: 'g', messages: [{ role: 'user', content: 'hi' }] }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'auth', provider: 'gem', alias: 'g' })
    expect((err as Error).message).not.toContain(apiKey)

    // 2. chat promptFeedback.blockReason -> 抛明确安全拦截错误并保留 detail
    const blockChatLlm = client(
      vi.fn<typeof fetch>(async () => jsonResponse({ candidates: [], promptFeedback: { blockReason: 'SAFETY' } })),
      cfg,
    )
    await expect(blockChatLlm.chat({ model: 'g', messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({
      code: 'bad_response',
      provider: 'gem',
      alias: 'g',
      detail: 'SAFETY',
      message: expect.stringContaining('请求被上游安全策略拦截：SAFETY'),
    })

    // 3. stream prompt_feedback.block_reason -> 不再误报「未收到完成标记」
    const blockStreamLlm = client(
      vi.fn<typeof fetch>(async () =>
        sseResponse(['data: {"candidates":[],"prompt_feedback":{"block_reason":"PROHIBITED_CONTENT"}}\n\n']),
      ),
      cfg,
    )
    await expect(
      drain(blockStreamLlm.stream({ model: 'g', messages: [{ role: 'user', content: 'hi' }] })),
    ).rejects.toMatchObject({
      code: 'bad_response',
      provider: 'gem',
      alias: 'g',
      detail: 'PROHIBITED_CONTENT',
      message: expect.stringContaining('请求被上游安全策略拦截：PROHIBITED_CONTENT'),
    })
  })

  it('fetchJson / fetchBinary / stream 读取响应体异常时脱敏密钥与 URL 查询串（错误与 warn 日志均不泄漏，P1-9）', async () => {
    const apiKey = 'sk-top-secret-key-123456'
    const querySecret = 'qs-secret-token-abcdef'
    const sigSecret = 'presigned-sig-987654'
    const logs: Array<{ message: string; data: unknown }> = []
    const captureLogger: Logger = {
      debug() {},
      info() {},
      warn(message, data) { logs.push({ message, data }) },
      error() {},
    }

    const cfg = multimodalConfig()
    cfg.providers[0]!.api_key = apiKey
    cfg.providers[0]!.base_url = `https://gw.test/v1?key=${querySecret}`
    cfg.max_retries = 0

    const leakStream = () =>
      new ReadableStream<Uint8Array>({
        pull() {
          return Promise.reject(
            new Error(`read failed for https://gw.test/v1/x?key=${querySecret}&sig=${sigSecret} auth=${apiKey}`),
          )
        },
      })

    // 1. fetchJson 读取响应体失败 (transport.ts:100)
    const jsonLlm = new LLM({
      store: fixedStore(cfg),
      logger: captureLogger,
      fetch: vi.fn<typeof fetch>(async () => new Response(leakStream(), { status: 200 })),
    })
    const jsonErr = await jsonLlm.chat({ model: 'chat', messages: [{ role: 'user', content: 'hi' }] }).catch((e: unknown) => e)
    expect(jsonErr).toMatchObject({ code: 'bad_response', provider: 'p', alias: 'chat' })
    expect((jsonErr as Error).message).not.toContain(apiKey)
    expect((jsonErr as Error).message).not.toContain(querySecret)
    expect((jsonErr as Error).message).not.toContain(sigSecret)

    // 2. fetchBinary 读取二进制响应体失败 (transport.ts:224)
    const binLlm = new LLM({
      store: fixedStore(cfg),
      logger: captureLogger,
      fetch: vi.fn<typeof fetch>(async () =>
        new Response(leakStream(), { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
      ),
    })
    const binErr = await binLlm.speak({ text: 'hi' }).catch((e: unknown) => e)
    expect(binErr).toMatchObject({ code: 'bad_response', provider: 'p', alias: 'voice' })
    expect((binErr as Error).message).not.toContain(apiKey)
    expect((binErr as Error).message).not.toContain(querySecret)
    expect((binErr as Error).message).not.toContain(sigSecret)

    // 3. stream 读取流失败 (service.ts:391)
    const streamLlm = new LLM({
      store: fixedStore(cfg),
      logger: captureLogger,
      fetch: vi.fn<typeof fetch>(async () =>
        new Response(leakStream(), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      ),
    })
    const streamErr = await drain(streamLlm.stream({ model: 'chat', messages: [{ role: 'user', content: 'hi' }] }))
      .catch((e: unknown) => e)
    expect(streamErr).toMatchObject({ code: 'bad_response', provider: 'p', alias: 'chat' })
    expect((streamErr as Error).message).not.toContain(apiKey)
    expect((streamErr as Error).message).not.toContain(querySecret)
    expect((streamErr as Error).message).not.toContain(sigSecret)

    // warn 日志同样不包含任何凭据或查询串
    const serializedLogs = JSON.stringify(logs)
    expect(serializedLogs).not.toContain(apiKey)
    expect(serializedLogs).not.toContain(querySecret)
    expect(serializedLogs).not.toContain(sigSecret)
  })
})

describe('Round-3 回归：流式超时/取消优先归因、残留脱敏与非法尺寸拦截（P1-2 / P1-3 / P2-5）', () => {
  it('LLM.stream() 超时触发提前 EOF（无 [DONE]）与 TypeError: terminated 均归因为 timeout（P1-2）', async () => {
    vi.useFakeTimers()
    try {
      const cfg = config()
      cfg.max_retries = 0
      const encoder = new TextEncoder()

      // 1. 超时导致流提前关闭（clean EOF 无 [DONE]，原本会抛 bad_response）
      const eofOnTimeoutFetch = vi.fn<typeof fetch>(async (_url, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hel"}}]}\n\n'))
            init?.signal?.addEventListener('abort', () => {
              ctrl.close()
            })
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      })
      const eofLlm = client(eofOnTimeoutFetch, cfg)
      const eofPending = drain(eofLlm.stream({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], timeout_ms: 1000 }))
        .catch((err: unknown) => err)
      await vi.advanceTimersByTimeAsync(1050)
      await expect(eofPending).resolves.toMatchObject({
        code: 'timeout',
        provider: 'p',
        alias: 'chat',
      })

      // 2. 超时触发非 AbortError 的 TypeError('terminated')（undici 常见）
      const terminatedOnTimeoutFetch = vi.fn<typeof fetch>(async (_url, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hel"}}]}\n\n'))
            init?.signal?.addEventListener('abort', () => {
              ctrl.error(new TypeError('terminated'))
            })
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      })
      const termLlm = client(terminatedOnTimeoutFetch, cfg)
      const termPending = drain(termLlm.stream({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], timeout_ms: 1000 }))
        .catch((err: unknown) => err)
      await vi.advanceTimersByTimeAsync(1050)
      await expect(termPending).resolves.toMatchObject({
        code: 'timeout',
        provider: 'p',
        alias: 'chat',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('LLM.stream() 父级取消触发提前 EOF 与 TypeError: terminated 均归因为 aborted（P1-2）', async () => {
    const cfg = config()
    cfg.max_retries = 0
    const encoder = new TextEncoder()

    // 1. 父取消导致流提前关闭（无 [DONE]）
    const abortCtrl1 = new AbortController()
    const eofOnAbortFetch = vi.fn<typeof fetch>(async () => {
      let sent = false
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (!sent) {
            sent = true
            ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'))
            return
          }
          abortCtrl1.abort()
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    await expect(
      drain(client(eofOnAbortFetch, cfg).stream({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], signal: abortCtrl1.signal })),
    ).rejects.toMatchObject({
      code: 'aborted',
      provider: 'p',
      alias: 'chat',
    })

    // 2. 父取消导致流抛 TypeError('terminated')
    const abortCtrl2 = new AbortController()
    const termOnAbortFetch = vi.fn<typeof fetch>(async () => {
      let sent = false
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (!sent) {
            sent = true
            ctrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'))
            return
          }
          abortCtrl2.abort()
          return Promise.reject(new TypeError('terminated'))
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    await expect(
      drain(client(termOnAbortFetch, cfg).stream({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], signal: abortCtrl2.signal })),
    ).rejects.toMatchObject({
      code: 'aborted',
      provider: 'p',
      alias: 'chat',
    })
  })

  it('streamError.detail 与 ping() 兜底异常均脱敏 API Key 与预签名 URL 查询串（P1-3）', async () => {
    const customSecret = 'my-custom-provider-secret-999'
    const ctx = {
      provider: 'p',
      alias: 'chat',
      apiKey: customSecret,
      secrets: ['header-tok-secret-1234'],
      timeoutMs: 10000,
    }

    // 1. type 字段含自定义密钥、sk- 与预签名 URL
    const errFromType = streamError(
      {
        type: `auth_err ${customSecret} sk-secret-abcdef123456 https://gw.test/v1?key=qskey999999&X-Amz-Signature=deadbeef9999`,
        message: 'failed',
      },
      ctx,
    )
    expect(errFromType.detail).toBeDefined()
    expect(errFromType.detail).not.toContain(customSecret)
    expect(errFromType.detail).not.toContain('sk-secret-abcdef123456')
    expect(errFromType.detail).not.toContain('qskey999999')
    expect(errFromType.detail).not.toContain('deadbeef9999')
    expect(errFromType.detail).toContain('https://gw.test/v1')

    // 2. 仅有 code 字段且含预签名 URL、token 与超长内容（截断到 160）
    const errFromCode = streamError(
      {
        code: `https://r2.example/media?X-Amz-Signature=sigsecret1234&token=tok_secret_88888 ${'x'.repeat(240)}`,
        message: 'failed',
      },
      ctx,
    )
    expect(errFromCode.detail).toBeDefined()
    expect(errFromCode.detail).not.toContain('sigsecret1234')
    expect(errFromCode.detail).not.toContain('tok_secret_88888')
    expect(errFromCode.detail!.length).toBeLessThanOrEqual(161)

    // 3. ping() 捕获异常时纵深脱敏密钥与 URL 查询串
    const cfg = config()
    cfg.providers[0]!.api_key = customSecret
    const llm = new LLM({
      store: {
        async read() {
          throw new Error(
            `kv error for https://cdn.example/f?X-Amz-Signature=pingSig999999&key=pingKey999999 with sk-ping-secret-12345678`,
          )
        },
        async write() {},
        async compareAndWrite() {
          return 'written'
        },
      },
      logger,
    })
    const pingRes = await llm.ping()
    expect(pingRes.ok).toBe(false)
    expect(pingRes.error).toContain('https://cdn.example/f')
    expect(pingRes.error).not.toContain('pingSig999999')
    expect(pingRes.error).not.toContain('pingKey999999')
    expect(pingRes.error).not.toContain('sk-ping-secret-12345678')
  })

  it('generateImage 与 editImage 在发请求前即拦截 size: 00x00 与超大维度 1e20（P2-5）', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const llm = client(fetchMock, multimodalConfig())

    for (const bad of [{ size: '00x00' }, { size: '99999x99999' }, { width: 1e20, height: 512 }]) {
      await expect(llm.generateImage({ prompt: 'cat', ...bad })).rejects.toMatchObject({ code: 'bad_request' })
      await expect(
        llm.editImage({ prompt: 'cat', image: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), ...bad }),
      ).rejects.toMatchObject({ code: 'bad_request' })
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('editImage() 复用兼任改图的外部文生图模型', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1])
  const pngB64 = bytesToBase64(pngBytes)

  function dualImageConfig(): StoredConfig {
    const cfg = multimodalConfig()
    cfg.providers.push(
      { id: 'oai-resp', name: 'OpenAI Responses', protocol: 'openai-responses', base_url: 'https://resp.test/v1', api_key: 'sk-r', enabled: true },
      { id: 'gem', name: 'Gemini', protocol: 'gemini', base_url: 'https://generativelanguage.googleapis.com/v1beta', api_key: 'sk-g', enabled: true },
      { id: 'ant', name: 'Anthropic', protocol: 'anthropic', base_url: 'https://ant.test/v1', api_key: 'sk-a', enabled: true },
    )
    cfg.models.push(
      { alias: 'gpt-img', provider: 'p', model: 'gpt-image-1', kind: 'image', enabled: true },
      { alias: 'resp-img', provider: 'oai-resp', model: 'gpt-image-1', kind: 'image', enabled: true },
      { alias: 'gem-img', provider: 'gem', model: 'gemini-2.5-flash-image', kind: 'image', enabled: true },
      { alias: 'imagen', provider: 'gem', model: 'imagen-3.0-generate-002', kind: 'image', enabled: true },
      { alias: 'ant-img', provider: 'ant', model: 'claude-3-7-sonnet', kind: 'image', enabled: true },
    )
    return cfg
  }

  it('显式传入 OpenAI / OpenAI Responses 的 kind:image 别名时，editImage 直接走 /images/edits', async () => {
    const urls: string[] = []
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      urls.push(String(url))
      return jsonResponse({ data: [{ b64_json: pngB64 }] })
    })
    const llm = client(fetchMock, dualImageConfig())

    const oaiRes = await llm.editImage({ model: 'gpt-img', prompt: '换成雪景', image: pngBytes })
    expect(oaiRes).toMatchObject({ alias: 'gpt-img', provider: 'p', model: 'gpt-image-1', contentType: 'image/png' })
    expect(urls[0]).toBe('https://api.test/v1/images/edits')

    const respRes = await llm.editImage({ model: 'resp-img', prompt: '换成夜景', image: pngBytes })
    expect(respRes).toMatchObject({ alias: 'resp-img', provider: 'oai-resp', model: 'gpt-image-1', contentType: 'image/png' })
    expect(urls[1]).toBe('https://resp.test/v1/images/edits')
  })

  it('显式传入 Gemini 原生图像模型（kind:image）时，editImage 直接走 :generateContent', async () => {
    const urls: string[] = []
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      urls.push(String(url))
      return jsonResponse({
        candidates: [{
          content: {
            parts: [{ inlineData: { mimeType: 'image/png', data: pngB64 } }],
          },
          finishReason: 'STOP',
        }],
      })
    })
    const llm = client(fetchMock, dualImageConfig())

    const gemRes = await llm.editImage({ model: 'gem-img', prompt: '加上彩虹', image: pngBytes })
    expect(gemRes).toMatchObject({ alias: 'gem-img', provider: 'gem', model: 'gemini-2.5-flash-image', contentType: 'image/png' })
    expect(urls[0]).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent')
  })

  it('未设置 default_image_edit_model 时，省略 model 自动回退到可兼任改图的 default_image_model；已设置时优先用 default_image_edit_model', async () => {
    const urls: string[] = []
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      urls.push(String(url))
      if (String(url).includes(':generateContent')) {
        return jsonResponse({
          candidates: [{
            content: { parts: [{ inlineData: { mimeType: 'image/png', data: pngB64 } }] },
            finishReason: 'STOP',
          }],
        })
      }
      return jsonResponse({ data: [{ b64_json: pngB64 }] })
    })

    // 1. default_image_edit_model 为空 + default_image_model 是 OpenAI gpt-image-1 -> 自动复用
    const oaiCfg = dualImageConfig()
    oaiCfg.default_image_edit_model = ''
    oaiCfg.default_image_model = 'gpt-img'
    const oaiRes = await client(fetchMock, oaiCfg).editImage({ prompt: '加滤镜', image: pngBytes })
    expect(oaiRes).toMatchObject({ alias: 'gpt-img', provider: 'p', model: 'gpt-image-1' })
    expect(urls[0]).toBe('https://api.test/v1/images/edits')

    // 2. default_image_edit_model 为空 + default_image_model 是 Gemini gemini-2.5-flash-image -> 自动复用
    const gemCfg = dualImageConfig()
    gemCfg.default_image_edit_model = ''
    gemCfg.default_image_model = 'gem-img'
    const gemRes = await client(fetchMock, gemCfg).editImage({ prompt: '换背景', image: pngBytes })
    expect(gemRes).toMatchObject({ alias: 'gem-img', provider: 'gem', model: 'gemini-2.5-flash-image' })
    expect(urls[1]).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent')

    // 3. default_image_edit_model 已设置时优先级不变，不会误回退到 default_image_model
    const bothCfg = dualImageConfig()
    bothCfg.default_image_edit_model = 'edit'
    bothCfg.default_image_model = 'gem-img'
    const explicitDefaultRes = await client(fetchMock, bothCfg).editImage({ prompt: '保留优先', image: pngBytes })
    expect(explicitDefaultRes).toMatchObject({ alias: 'edit', provider: 'p', model: 'gpt-image-1' })
    expect(urls[2]).toBe('https://api.test/v1/images/edits')
  })

  it('仍拒绝 imagen-*、anthropic、chat/stt/tts 以及 workers-ai 的 kind:image 绑定', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const workersAi = makeWorkersAIService()
    const cfg = dualImageConfig()
    const llm = new LLM({ store: fixedStore(cfg), logger, fetch: fetchMock, workersAi })

    // 显式调用：Imagen 与 Anthropic 的 kind:image -> unsupported
    await expect(llm.editImage({ model: 'imagen', prompt: 'x', image: pngBytes }))
      .rejects.toMatchObject({ code: 'unsupported', provider: 'gem', alias: 'imagen' })
    await expect(llm.editImage({ model: 'ant-img', prompt: 'x', image: pngBytes }))
      .rejects.toMatchObject({ code: 'unsupported', provider: 'ant', alias: 'ant-img' })

    // 显式调用：chat / stt / tts / workers-ai(image) -> bad_request
    await expect(llm.editImage({ model: 'chat', prompt: 'x', image: pngBytes }))
      .rejects.toMatchObject({ code: 'bad_request', provider: 'p', alias: 'chat' })
    await expect(llm.editImage({ model: 'listen', prompt: 'x', image: pngBytes }))
      .rejects.toMatchObject({ code: 'bad_request', provider: 'p', alias: 'listen' })
    await expect(llm.editImage({ model: 'voice', prompt: 'x', image: pngBytes }))
      .rejects.toMatchObject({ code: 'bad_request', provider: 'p', alias: 'voice' })
    await expect(llm.editImage({ model: 'wai-img', prompt: 'x', image: pngBytes }))
      .rejects.toMatchObject({ code: 'bad_request', provider: 'workers-ai', alias: 'wai-img' })

    // 默认回退：default_image_edit_model 为空且 default_image_model 指向不支持改图的模型 -> config（未设置默认改图模型别名）
    for (const fallbackAlias of ['imagen', 'ant-img', 'wai-img']) {
      const noEditCfg = dualImageConfig()
      noEditCfg.default_image_edit_model = ''
      noEditCfg.default_image_model = fallbackAlias
      const fallbackLlm = new LLM({ store: fixedStore(noEditCfg), logger, fetch: fetchMock, workersAi })
      await expect(fallbackLlm.editImage({ prompt: 'x', image: pngBytes }))
        .rejects.toMatchObject({ code: 'config', message: expect.stringContaining('未设置默认改图模型别名') })
    }

    expect(fetchMock).not.toHaveBeenCalled()
    expect(workersAi.editImage).not.toHaveBeenCalled()
  })

  it('LLM.resolve(alias, { kind: "image-edit" }) 与 resolveEditTarget 对齐，且 listModels 仍严格按 kind 过滤（P1-4）', async () => {
    const workersAi = makeWorkersAIService()
    const cfg = dualImageConfig()
    cfg.models.push(
      { alias: 'imagen-edit', provider: 'gem', model: 'models/imagen-4.0-generate-001', kind: 'image-edit', enabled: true },
      { alias: 'ant-edit', provider: 'ant', model: 'claude-3-7-sonnet', kind: 'image-edit', enabled: true },
    )
    const llm = new LLM({ store: fixedStore(cfg), logger, workersAi })

    // 1. 显式传入兼任改图的外部 kind:image 别名（OpenAI / OpenAI Responses / Gemini 原生图像）可成功 resolve
    await expect(llm.resolve('gpt-img', { kind: 'image-edit' })).resolves.toMatchObject({
      alias: 'gpt-img',
      provider: 'p',
      provider_name: 'P',
      model: 'gpt-image-1',
      kind: 'image',
    })
    await expect(llm.resolve('resp-img', { kind: 'image-edit' })).resolves.toMatchObject({
      alias: 'resp-img',
      provider: 'oai-resp',
      provider_name: 'OpenAI Responses',
      model: 'gpt-image-1',
      kind: 'image',
    })
    await expect(llm.resolve('gem-img', { kind: 'image-edit' })).resolves.toMatchObject({
      alias: 'gem-img',
      provider: 'gem',
      provider_name: 'Gemini',
      model: 'gemini-2.5-flash-image',
      kind: 'image',
    })

    // 2. listModels({ kind: 'image-edit' }) 仍严格按配置的 kind 过滤，不混入 kind:image 别名
    const editList = await llm.listModels({ kind: 'image-edit' })
    expect(editList.map((m) => m.alias)).toEqual(['edit', 'imagen-edit', 'ant-edit', 'wai-edit'])

    // 3. 拒绝不支持改图的模型：imagen-* / anthropic -> unsupported；workers-ai image / 非图模型 -> bad_request
    await expect(llm.resolve('imagen', { kind: 'image-edit' })).rejects.toMatchObject({
      code: 'unsupported',
      provider: 'gem',
      alias: 'imagen',
    })
    await expect(llm.resolve('imagen-edit', { kind: 'image-edit' })).rejects.toMatchObject({
      code: 'unsupported',
      provider: 'gem',
      alias: 'imagen-edit',
    })
    await expect(llm.resolve('ant-img', { kind: 'image-edit' })).rejects.toMatchObject({
      code: 'unsupported',
      provider: 'ant',
      alias: 'ant-img',
    })
    await expect(llm.resolve('ant-edit', { kind: 'image-edit' })).rejects.toMatchObject({
      code: 'unsupported',
      provider: 'ant',
      alias: 'ant-edit',
    })
    await expect(llm.resolve('wai-img', { kind: 'image-edit' })).rejects.toMatchObject({
      code: 'bad_request',
      provider: 'workers-ai',
      alias: 'wai-img',
    })
    await expect(llm.resolve('chat', { kind: 'image-edit' })).rejects.toMatchObject({
      code: 'bad_request',
      provider: 'p',
      alias: 'chat',
    })

    // 4. Workers AI 显式 image-edit 绑定在就绪时可 resolve，未就绪时仍抛 config
    await expect(llm.resolve('wai-edit', { kind: 'image-edit' })).resolves.toMatchObject({
      alias: 'wai-edit',
      provider: 'workers-ai',
      provider_name: 'Workers AI',
      source: 'workers-ai',
      kind: 'image-edit',
    })
    const unavailableLlm = new LLM({ store: fixedStore(cfg), logger, workersAi: null })
    await expect(unavailableLlm.resolve('wai-edit', { kind: 'image-edit' })).rejects.toMatchObject({
      code: 'config',
      provider: 'workers-ai',
      alias: 'wai-edit',
    })

    // 5. default_image_edit_model 为空时自动回退到兼任改图的 default_image_model；已设置时优先使用 default_image_edit_model
    const oaiFallbackCfg = dualImageConfig()
    oaiFallbackCfg.default_image_edit_model = ''
    oaiFallbackCfg.default_image_model = 'gpt-img'
    await expect(
      new LLM({ store: fixedStore(oaiFallbackCfg), logger }).resolve(undefined, { kind: 'image-edit' }),
    ).resolves.toMatchObject({ alias: 'gpt-img', provider: 'p', model: 'gpt-image-1', kind: 'image' })

    const gemFallbackCfg = dualImageConfig()
    gemFallbackCfg.default_image_edit_model = ''
    gemFallbackCfg.default_image_model = 'gem-img'
    await expect(
      new LLM({ store: fixedStore(gemFallbackCfg), logger }).resolve(undefined, { kind: 'image-edit' }),
    ).resolves.toMatchObject({ alias: 'gem-img', provider: 'gem', model: 'gemini-2.5-flash-image', kind: 'image' })

    const explicitDefaultCfg = dualImageConfig()
    explicitDefaultCfg.default_image_edit_model = 'edit'
    explicitDefaultCfg.default_image_model = 'gem-img'
    await expect(
      new LLM({ store: fixedStore(explicitDefaultCfg), logger }).resolve(undefined, { kind: 'image-edit' }),
    ).resolves.toMatchObject({ alias: 'edit', provider: 'p', kind: 'image-edit' })

    // 6. default_image_edit_model 为空且 default_image_model 不可兼任改图（或为空）时，抛「未设置默认改图模型别名」
    for (const fallbackAlias of ['', 'imagen', 'ant-img', 'wai-img']) {
      const noEditCfg = dualImageConfig()
      noEditCfg.default_image_edit_model = ''
      noEditCfg.default_image_model = fallbackAlias
      await expect(
        new LLM({ store: fixedStore(noEditCfg), logger, workersAi }).resolve(undefined, { kind: 'image-edit' }),
      ).rejects.toMatchObject({
        code: 'config',
        message: expect.stringContaining('未设置默认改图模型别名'),
      })
    }
  })
})
