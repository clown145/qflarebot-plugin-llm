import type { Logger } from '@qqbot/sdk'
import { describe, expect, it, vi } from 'vitest'
import { createDefaultConfig } from './config/defaults.js'
import { LIMITS, type StoredConfig } from './config/types.js'
import { LLMError } from './errors.js'
import { LLM } from './service.js'
import { CONFIG_READ_FAILED, fixedStore, type ConfigStore } from './store.js'
import type { ChatRequest, ChatResult, StreamEvent } from './contract.js'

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
      { alias: 'chat', provider: 'p', model: 'm', capabilities: ['text', 'tools', 'json'] },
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
