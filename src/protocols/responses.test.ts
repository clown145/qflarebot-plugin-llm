import type { Logger } from '@qqbot/sdk'
import { describe, expect, it, vi } from 'vitest'
import { createDefaultConfig } from '../config/defaults.js'
import type { ChatRequest, ChatResult, StreamEvent } from '../contract.js'
import { LLM } from '../service.js'
import { fixedStore } from '../store.js'

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const provider = {
  id: 'p', name: 'Responses', protocol: 'openai-responses' as const,
  base_url: 'https://api.test/v1/chat/completions/?tenant=/responses', api_key: 'relay-test-key', enabled: true,
}

function client(fetch: typeof globalThis.fetch): LLM {
  const config = createDefaultConfig()
  config.providers = [provider]
  config.models = [{ alias: 'chat', provider: 'p', model: 'm', enabled: true, max_tokens: 1024 }]
  config.default_model = 'chat'
  config.max_retries = 0
  return new LLM({ store: fixedStore(config), logger, fetch })
}

function sse(...events: Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function collect(llm: LLM, request: ChatRequest): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of llm.stream(request)) events.push(event)
  return events
}

const greeting: ChatRequest = { messages: [{ role: 'user', content: 'hi' }] }
const outputMessage = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })

describe('OpenAI Responses', () => {
  it('把公共聊天请求转换成 Responses JSON，并解析文本和用量', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      status: 'completed', output: [outputMessage('{"answer":'), outputMessage('1}')],
      usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 },
    }))
    const result = await client(fetch).chat({
      messages: [
        { role: 'system', content: '请输出 JSON' },
        { role: 'user', content: [
          { type: 'text', text: '看图和文档' },
          { type: 'image', data: 'abc', media_type: 'image/png' },
          { type: 'file', data: 'def', media_type: 'application/pdf', filename: 'test.pdf' },
          { type: 'file', url: 'https://files.test/reference.pdf' },
        ] },
      ],
      max_tokens: 512, reasoning_effort: 'low', json: true,
      extra_body: { store: true, previous_response_id: 'other', background: true, reasoning: { summary: 'auto' }, text: { verbosity: 'low' } },
    })
    expect(result).toMatchObject({ text: '{"answer":1}', finish_reason: 'stop', usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 } })
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe('https://api.test/v1/responses?tenant=/responses')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer relay-test-key')
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'm', stream: false, store: false, max_output_tokens: 512,
      reasoning: { effort: 'low', summary: 'auto' }, text: { format: { type: 'json_object' }, verbosity: 'low' },
      input: [
        { role: 'system', content: '请输出 JSON' },
        { role: 'user', content: [
          { type: 'input_text', text: '看图和文档' },
          { type: 'input_image', image_url: 'data:image/png;base64,abc', detail: 'auto' },
          { type: 'input_file', file_data: 'data:application/pdf;base64,def', filename: 'test.pdf' },
          { type: 'input_file', file_url: 'https://files.test/reference.pdf' },
        ] },
      ],
    })
  })

  it.each([false, true])('并行工具及推理项保存后可原样接续：stream=%s', async (stream) => {
    const reason = { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque', summary: [{ type: 'summary_text', text: '查两项' }] }
    const first = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather_lookup', arguments: '{"city":"烟台"}', status: 'completed' }
    const second = { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'time_now', arguments: '{}', status: 'completed' }
    const turn = { status: 'completed', output: [reason, first, second], usage: { input_tokens: 9, output_tokens: 7, total_tokens: 16 } }
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(stream ? sse(
        { type: 'response.reasoning_summary_text.delta', delta: '查两项' },
        { type: 'response.output_item.added', output_index: 1, item: { ...first, arguments: '', status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 2, item: { ...second, arguments: '', status: 'in_progress' } },
        { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"city":' },
        { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{}' },
        { type: 'response.function_call_arguments.delta', output_index: 1, delta: '"烟台"}' },
        { type: 'response.output_item.done', output_index: 1, item: first },
        { type: 'response.output_item.done', output_index: 2, item: second },
        { type: 'response.completed', response: turn },
      ) : Response.json(turn))
      .mockResolvedValueOnce(Response.json({ status: 'completed', output: [outputMessage('烟台 20 度，12:00')] }))
    const request: ChatRequest = {
      messages: [{ role: 'user', content: '烟台天气和时间' }],
      tools: [
        { name: 'weather.lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
        { name: 'time.now', parameters: { type: 'object', properties: {} } },
      ],
      tool_choice: { name: 'weather.lookup' },
    }
    let result: ChatResult | undefined
    if (stream) {
      const events = await collect(client(fetch), request)
      expect(events).toContainEqual({ type: 'tool_call_delta', index: 0, arguments_delta: '{"city":' })
      expect(events).toContainEqual({ type: 'tool_call_delta', index: 1, id: 'call_2', name: 'time.now' })
      const last = events.at(-1)
      result = last?.type === 'done' ? last.result : undefined
    } else result = await client(fetch).chat(request)
    expect(result).toMatchObject({
      reasoning: '查两项', finish_reason: 'tool_calls', usage: { input_tokens: 9, output_tokens: 7, total_tokens: 16 },
      tool_calls: [
        { id: 'call_1', name: 'weather.lookup', arguments: '{"city":"烟台"}' },
        { id: 'call_2', name: 'time.now', arguments: '{}' },
      ],
    })
    request.messages.push(
      { role: 'assistant', tool_calls: result!.tool_calls!, reasoning_signatures: result!.reasoning_signatures! },
      { role: 'tool', tool_call_id: 'call_1', content: '{"temperature":20}' },
      { role: 'tool', tool_call_id: 'call_2', content: '{"time":"12:00"}' },
    )
    // 模拟 Agent 把一轮工具状态持久化后，再从独立的服务实例恢复。
    const restored = JSON.parse(JSON.stringify(request)) as ChatRequest
    expect((await client(fetch).chat(restored)).text).toBe('烟台 20 度，12:00')
    const [sent, followUp] = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    expect(sent).toMatchObject({
      tools: [{ type: 'function', name: 'weather_lookup', strict: false }, { type: 'function', name: 'time_now', strict: false }],
      tool_choice: { type: 'function', name: 'weather_lookup' }, include: ['reasoning.encrypted_content'],
    })
    expect(followUp.input).toEqual([
      ...sent.input,
      reason,
      { type: 'function_call', call_id: 'call_1', name: 'weather_lookup', arguments: '{"city":"烟台"}' },
      { type: 'function_call', call_id: 'call_2', name: 'time_now', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"temperature":20}' },
      { type: 'function_call_output', call_id: 'call_2', output: '{"time":"12:00"}' },
    ])
  })

  it('文本增量不与完成帧重复，截断后的半条工具调用不进入最终结果', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sse(
      { type: 'response.output_text.delta', delta: '截' },
      { type: 'response.output_text.delta', delta: '断' },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'call_1', name: 'test' } },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"city":' },
      { type: 'response.incomplete', response: { output: [outputMessage('截断')], incomplete_details: { reason: 'max_output_tokens' } } },
    ))
    const events = await collect(client(fetch), greeting)
    expect(events.filter((event) => event.type === 'text_delta')).toEqual([{ type: 'text_delta', text: '截' }, { type: 'text_delta', text: '断' }])
    expect(events.at(-1)).toMatchObject({ type: 'done', result: { text: '截断', finish_reason: 'length' } })
    expect(events.at(-1)).not.toHaveProperty('result.tool_calls')
  })

  it('流断开而未收到终止事件时，不把半截文本当作成功', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(sse({ type: 'response.output_text.delta', delta: 'partial' }))
    await expect(collect(client(fetch), greeting)).rejects.toMatchObject({ code: 'bad_response' })
  })

  it.each([false, true])('HTTP 200 的失败也归一成脱敏异常：stream=%s', async (stream) => {
    const failed = { status: 'failed', error: { code: 'rate_limit_exceeded', message: 'too many calls: relay-test-key' }, output: [] }
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(stream
      ? sse({ type: 'response.failed', response: failed }) : Response.json(failed))
    const llm = client(fetch)
    const result = stream ? collect(llm, greeting) : llm.chat(greeting)
    await expect(result).rejects.toMatchObject({ code: 'rate_limit', provider: 'p', alias: 'chat' })
    await expect(result).rejects.not.toThrow('relay-test-key')
  })

  it('低于官方最小输出上限时在发送前给出清楚的错误', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    await expect(client(fetch).chat({ ...greeting, max_tokens: 8 })).rejects.toThrow('至少为 16 tokens')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('解析 input_tokens_details.cached_tokens，并仅在官方 api.openai.com 透传 prompt_cache_key', async () => {
    const relayFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      status: 'completed',
      output: [outputMessage('ok')],
      usage: {
        input_tokens: 400,
        output_tokens: 10,
        total_tokens: 410,
        input_tokens_details: { cached_tokens: 320 },
      },
    }))
    const relayResult = await client(relayFetch).chat({ ...greeting, cache_key: 'group:g1' })
    expect(relayResult.usage).toEqual({
      input_tokens: 400,
      output_tokens: 10,
      total_tokens: 410,
      cached_tokens: 320,
    })
    expect(JSON.parse(relayFetch.mock.calls[0]![1]!.body as string)).not.toHaveProperty('prompt_cache_key')

    const officialConfig = createDefaultConfig()
    officialConfig.providers = [{ ...provider, base_url: 'https://api.openai.com/v1' }]
    officialConfig.models = [{ alias: 'chat', provider: 'p', model: 'm', enabled: true, max_tokens: 1024 }]
    officialConfig.default_model = 'chat'
    officialConfig.max_retries = 0
    const officialFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      status: 'completed',
      output: [outputMessage('ok')],
      usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
    }))
    const officialLlm = new LLM({ store: fixedStore(officialConfig), logger, fetch: officialFetch })
    await officialLlm.chat({ ...greeting, cache_key: 'group:g1' })
    expect(JSON.parse(officialFetch.mock.calls[0]![1]!.body as string).prompt_cache_key).toBe('group:g1')
  })

  it('屏蔽 X-Goog-Api-Key 受管头，并对大小写不同的 Accept 去重（P1-10）', async () => {
    const customConfig = createDefaultConfig()
    customConfig.providers = [{
      ...provider,
      headers: { 'X-Goog-Api-Key': 'evil', Accept: 'application/vnd.responses+json' },
    }]
    customConfig.models = [{ alias: 'chat', provider: 'p', model: 'm', enabled: true, max_tokens: 1024 }]
    customConfig.default_model = 'chat'
    customConfig.max_retries = 0
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      status: 'completed',
      output: [outputMessage('ok')],
    }))
    const llm = new LLM({ store: fixedStore(customConfig), logger, fetch: fetchMock })
    await llm.chat(greeting)
    const headers = new Headers(fetchMock.mock.calls[0]![1]!.headers)
    expect(headers.get('x-goog-api-key')).toBeNull()
    expect(headers.get('accept')).toBe('application/vnd.responses+json')
  })
})
