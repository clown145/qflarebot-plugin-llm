import { describe, expect, it, vi } from 'vitest'
import type { ChatResult, StreamEvent } from './contract.js'
import type { WorkersAIBinding } from './config/types.js'
import { LLMError } from './errors.js'
import {
  bridgeWorkersAIChat,
  bridgeWorkersAIEditImage,
  bridgeWorkersAIGenerateImage,
  bridgeWorkersAIPing,
  bridgeWorkersAISpeak,
  bridgeWorkersAITranscribe,
  isSupportedWorkersAICategory,
  mapWorkersAICapabilities,
  mapWorkersAIError,
  synthesizeStreamEvents,
  tryGetWorkersAI,
  type WorkersAIErrorCode,
  type WorkersAIService,
} from './workersAiBridge.js'

function mockService(overrides: Partial<WorkersAIService> = {}): WorkersAIService {
  return {
    contractVersion: 1,
    status: vi.fn(async () => ({
      bound: true,
      enabled: true,
      allowArbitraryModels: true,
      defaultTimeoutMs: 15000,
      defaults: { chat: '', image: '', 'image-edit': '', stt: '', tts: '', embedding: '' },
      enabledCount: { chat: 1, image: 0, 'image-edit': 0, stt: 0, tts: 0, embedding: 0 },
      totalEnabled: 1,
    })),
    listModels: vi.fn(async () => []),
    resolve: vi.fn<WorkersAIService['resolve']>(async () => ({
      alias: 'llama',
      modelId: '@cf/meta/llama-3.3-70b',
      category: 'chat',
      adapter: 'default',
      label: 'Llama',
      capabilities: ['text'],
      isDefault: true,
      isPreset: true,
    })),
    chat: vi.fn(async () => ({
      text: 'ok',
      alias: 'llama',
      model: '@cf/meta/llama-3.3-70b',
      latency_ms: 20,
    })),
    generateImage: vi.fn(async () => ({
      base64: 'AAAA',
      contentType: 'image/png',
      byteSize: 3,
      alias: 'flux',
      model: '@cf/black-forest-labs/flux-1-schnell',
      latency_ms: 50,
    })),
    editImage: vi.fn(async () => ({
      base64: 'AAAA',
      contentType: 'image/png',
      byteSize: 3,
      alias: 'inpaint',
      model: '@cf/runwayml/sd-inpainting',
      latency_ms: 50,
    })),
    transcribe: vi.fn(async () => ({
      text: 'hi',
      alias: 'whisper',
      model: '@cf/openai/whisper',
      latency_ms: 30,
    })),
    speak: vi.fn(async () => ({
      base64: 'AAAA',
      contentType: 'audio/mpeg',
      byteSize: 3,
      alias: 'melotts',
      model: '@cf/myshell-ai/melotts',
      latency_ms: 30,
    })),
    ping: vi.fn<WorkersAIService['ping']>(async () => ({
      ok: true,
      category: 'chat',
      alias: 'llama',
      model: '@cf/meta/llama-3.3-70b',
      latency_ms: 10,
      detail: 'pong',
    })),
    ...overrides,
  }
}

describe('tryGetWorkersAI', () => {
  it('ctx 缺失或缺少 service() 时安全返回 null', () => {
    expect(tryGetWorkersAI(undefined)).toEqual({ service: null, reason: '未安装或未启用 workers-ai 插件' })
    expect(tryGetWorkersAI({})).toEqual({ service: null, reason: '未安装或未启用 workers-ai 插件' })
  })

  it('ctx.service 抛错时捕获并返回 reason', () => {
    const res = tryGetWorkersAI({
      service() {
        throw new Error('插件 workers-ai 未安装')
      },
    })
    expect(res.service).toBeNull()
    expect(res.reason).toContain('workers-ai 未安装')
  })

  it('ctx.service 返回不合规对象时返回 null，返回有效服务时原样透出', () => {
    const broken = tryGetWorkersAI({
      service<T>(): T {
        return {} as T
      },
    })
    expect(broken).toEqual({ service: null, reason: 'workers-ai 服务不可用' })

    const svc = mockService()
    const ok = tryGetWorkersAI({
      service<T>(name: string): T {
        expect(name).toBe('workers-ai')
        return svc as unknown as T
      },
    })
    expect(ok).toEqual({ service: svc })
  })
})

describe('isSupportedWorkersAICategory & mapWorkersAICapabilities', () => {
  it('仅接受五种 llm 支持的任务类型，排除 embedding 等其它分类', () => {
    for (const kind of ['chat', 'image', 'image-edit', 'stt', 'tts']) {
      expect(isSupportedWorkersAICategory(kind)).toBe(true)
    }
    expect(isSupportedWorkersAICategory('embedding')).toBe(false)
    expect(isSupportedWorkersAICategory('unknown')).toBe(false)
  })

  it('对话模型把 vision 映射为 image，并保留 tools/json/reasoning/audio 且去重', () => {
    expect(mapWorkersAICapabilities(['vision', 'tools', 'json', 'reasoning', 'audio', 'image'], 'chat')).toEqual([
      'text',
      'image',
      'tools',
      'json',
      'reasoning',
      'audio',
    ])
    expect(mapWorkersAICapabilities(undefined, 'chat')).toEqual(['text'])
    expect(mapWorkersAICapabilities(['unknown-cap'], 'chat')).toEqual(['text'])
  })

  it('非对话类型统一返回空能力数组', () => {
    expect(mapWorkersAICapabilities(['vision', 'tools'], 'image')).toEqual([])
    expect(mapWorkersAICapabilities(['vision'], 'image-edit')).toEqual([])
    expect(mapWorkersAICapabilities(['audio'], 'stt')).toEqual([])
    expect(mapWorkersAICapabilities(['audio'], 'tts')).toEqual([])
  })
})

describe('mapWorkersAIError', () => {
  it.each<readonly [WorkersAIErrorCode, LLMError['code']]>([
    ['unbound', 'config'],
    ['disabled', 'config'],
    ['unknown_model', 'unknown_model'],
    ['bad_request', 'bad_request'],
    ['ssrf_blocked', 'bad_request'],
    ['unsupported', 'unsupported'],
    ['timeout', 'timeout'],
    ['bad_response', 'bad_response'],
    ['upstream', 'upstream'],
  ])('WorkersAIErrorCode=%s 映射为 LLMErrorCode=%s 并保留元数据', (waiCode, llmCode) => {
    const raw = Object.assign(new Error(`err:${waiCode}`), {
      code: waiCode,
      status: 422,
      detail: `detail:${waiCode}`,
    })
    const mapped = mapWorkersAIError(raw, { alias: 'wai-chat' })
    expect(mapped).toBeInstanceOf(LLMError)
    expect(mapped.code).toBe(llmCode)
    expect(mapped.message).toBe(`err:${waiCode}`)
    expect(mapped.provider).toBe('workers-ai')
    expect(mapped.alias).toBe('wai-chat')
    expect(mapped.status).toBe(422)
    expect(mapped.detail).toBe(`detail:${waiCode}`)
  })

  it('未知错误码 / 普通 Error / 字符串兜底为 upstream，已是 LLMError 直接透传', () => {
    const unknown = mapWorkersAIError(new Error('boom'), { alias: 'wai-chat' })
    expect(unknown).toMatchObject({
      code: 'upstream',
      provider: 'workers-ai',
      alias: 'wai-chat',
    })
    expect(unknown.message).toContain('Workers AI 调用失败：boom')

    const customCode = mapWorkersAIError({ code: 'future_code', message: 'strange' })
    expect(customCode.code).toBe('upstream')

    const existing = new LLMError('aborted', '已取消', { provider: 'workers-ai', alias: 'a' })
    expect(mapWorkersAIError(existing)).toBe(existing)
  })

  it('脱敏 message 与 detail 中的预签名 URL 查询串、token 与 API Key（P1-3）', () => {
    const raw = Object.assign(
      new Error('fetch failed for https://cdn.example/img.png?X-Amz-Signature=deadbeef123456&token=tok_secret_99999 with sk-leak-1234567890'),
      {
        code: 'upstream',
        detail: 'echoed https://r2.example/a?key=mykey12345678&sig=sas_secret_7777 and Bearer eyJhbGciOiJIUzI1NiJ9.payload',
      },
    )
    const mapped = mapWorkersAIError(raw, { alias: 'wai-img' })
    expect(mapped.code).toBe('upstream')
    expect(mapped.message).toContain('https://cdn.example/img.png')
    expect(mapped.message).not.toContain('deadbeef123456')
    expect(mapped.message).not.toContain('tok_secret_99999')
    expect(mapped.message).not.toContain('sk-leak-1234567890')
    expect(mapped.detail).toContain('https://r2.example/a')
    expect(mapped.detail).not.toContain('mykey12345678')
    expect(mapped.detail).not.toContain('sas_secret_7777')
    expect(mapped.detail).not.toContain('eyJhbGciOiJIUzI1NiJ9')

    // 非 Error 纯对象同样脱敏 message 与 detail
    const plain = mapWorkersAIError({
      code: 'bad_request',
      message: 'blocked https://s3.example/x?X-Amz-Signature=plainSig999999&key=plainKey999999',
      detail: 'api_key=sk-plain-secret-abcdef12',
    })
    expect(plain.code).toBe('bad_request')
    expect(plain.message).toContain('https://s3.example/x')
    expect(plain.message).not.toContain('plainSig999999')
    expect(plain.message).not.toContain('plainKey999999')
    expect(plain.detail).not.toContain('sk-plain-secret-abcdef12')
  })
})

describe('bridgeWorkersAIChat', () => {
  const binding: WorkersAIBinding = {
    alias: 'cf-llama',
    target: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    kind: 'chat',
    enabled: true,
  }

  it('工具名消毒（time.now -> time_now -> time.now），覆盖 tools、tool_choice、历史与回包', async () => {
    const chatMock = vi.fn<WorkersAIService['chat']>(async (req) => ({
      text: '',
      tool_calls: [{ id: 'call_1', name: 'time_now', arguments: '{"tz":"Asia/Shanghai"}' }],
      finish_reason: 'tool_calls',
      alias: 'llama',
      model: req.model ?? binding.target,
      usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
      latency_ms: 35,
    }))
    const svc = mockService({ chat: chatMock })

    const result = await bridgeWorkersAIChat(
      svc,
      binding,
      {
        messages: [
          { role: 'user', content: '查时间' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'prev_1', name: 'time.now', arguments: '{}' }],
          },
          { role: 'tool', tool_call_id: 'prev_1', content: '12:00' },
        ],
        tools: [{ name: 'time.now', description: '获取当前时间', parameters: { type: 'object' } }],
        tool_choice: { name: 'time.now' },
        temperature: 0.2,
        max_tokens: 256,
        json: true,
      },
      10000,
    )

    const sent = chatMock.mock.calls[0]![0]
    expect(sent.model).toBe(binding.target)
    expect(sent.tools?.[0]?.name).toBe('time_now')
    expect(sent.tools?.[0]?.description).toContain('Internal tool name: time.now.')
    expect(sent.tool_choice).toEqual({ name: 'time_now' })
    expect(sent.messages[1]?.tool_calls?.[0]?.name).toBe('time_now')
    expect(sent.timeout_ms).toBe(10000)

    expect(result).toEqual({
      text: '',
      tool_calls: [{ id: 'call_1', name: 'time.now', arguments: '{"tz":"Asia/Shanghai"}' }],
      finish_reason: 'tool_calls',
      alias: 'cf-llama',
      provider: 'workers-ai',
      model: binding.target,
      usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
      latency_ms: 35,
    })
  })

  it('请求前已取消时不调用 workersAi.chat，直接抛 aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const svc = mockService()

    await expect(
      bridgeWorkersAIChat(svc, binding, { messages: [{ role: 'user', content: 'hi' }], signal: controller.signal }, 5000),
    ).rejects.toMatchObject({ code: 'aborted', provider: 'workers-ai', alias: 'cf-llama' })
    expect(svc.chat).not.toHaveBeenCalled()
  })

  it('调用进行中触发 signal.abort() 时立即 reject 为 aborted', async () => {
    const controller = new AbortController()
    const svc = mockService({
      chat: vi.fn<WorkersAIService['chat']>(() => new Promise(() => {})),
    })

    const promise = bridgeWorkersAIChat(
      svc,
      binding,
      { messages: [{ role: 'user', content: 'hi' }], signal: controller.signal },
      5000,
    )
    setTimeout(() => controller.abort(), 15)

    await expect(promise).rejects.toMatchObject({ code: 'aborted', provider: 'workers-ai', alias: 'cf-llama' })
  })

  it('workersAi.chat 抛错通过 mapWorkersAIError 统一映射', async () => {
    const svc = mockService({
      chat: vi.fn(async () => {
        throw Object.assign(new Error('rate limited'), { code: 'timeout' })
      }),
    })
    await expect(
      bridgeWorkersAIChat(svc, binding, { messages: [{ role: 'user', content: 'hi' }] }, 5000),
    ).rejects.toMatchObject({ code: 'timeout', provider: 'workers-ai', alias: 'cf-llama' })
  })
})

describe('Workers AI 多模态桥接取消语义（P0-10）', () => {
  it('预先已取消的 AbortSignal 绝不触发四个多模态后端调用，也不产生未处理拒绝', async () => {
    const controller = new AbortController()
    controller.abort()
    const svc = mockService({
      generateImage: vi.fn(async () => Promise.reject(new Error('should not run'))),
      editImage: vi.fn(async () => Promise.reject(new Error('should not run'))),
      transcribe: vi.fn(async () => Promise.reject(new Error('should not run'))),
      speak: vi.fn(async () => Promise.reject(new Error('should not run'))),
    })

    await expect(
      bridgeWorkersAIGenerateImage(
        svc,
        { alias: 'wai-img', target: 'flux', kind: 'image', enabled: true },
        { prompt: 'cat', signal: controller.signal },
        5000,
      ),
    ).rejects.toMatchObject({ code: 'aborted', provider: 'workers-ai', alias: 'wai-img' })
    expect(svc.generateImage).not.toHaveBeenCalled()

    await expect(
      bridgeWorkersAIEditImage(
        svc,
        { alias: 'wai-edit', target: 'inpaint', kind: 'image-edit', enabled: true },
        { prompt: 'cat', image: new Uint8Array([1, 2, 3, 4]), signal: controller.signal },
        5000,
      ),
    ).rejects.toMatchObject({ code: 'aborted', provider: 'workers-ai', alias: 'wai-edit' })
    expect(svc.editImage).not.toHaveBeenCalled()

    await expect(
      bridgeWorkersAITranscribe(
        svc,
        { alias: 'wai-stt', target: 'whisper', kind: 'stt', enabled: true },
        { audio: new Uint8Array([1, 2, 3, 4]), signal: controller.signal },
        5000,
      ),
    ).rejects.toMatchObject({ code: 'aborted', provider: 'workers-ai', alias: 'wai-stt' })
    expect(svc.transcribe).not.toHaveBeenCalled()

    await expect(
      bridgeWorkersAISpeak(
        svc,
        { alias: 'wai-tts', target: 'melotts', kind: 'tts', enabled: true },
        { text: 'hello', signal: controller.signal },
        5000,
      ),
    ).rejects.toMatchObject({ code: 'aborted', provider: 'workers-ai', alias: 'wai-tts' })
    expect(svc.speak).not.toHaveBeenCalled()
  })

  it('调用进行中取消且底层 promise 稍后 reject 时，安全收口且不泄漏 UnhandledPromiseRejection', async () => {
    const nodeProcess = (
      globalThis as unknown as {
        process?: {
          on(event: string, listener: (reason: unknown) => void): void
          off(event: string, listener: (reason: unknown) => void): void
        }
      }
    ).process
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    nodeProcess?.on('unhandledRejection', onUnhandled)
    try {
      const controller = new AbortController()
      let rejectLater: ((err: unknown) => void) | undefined
      const svc = mockService({
        generateImage: vi.fn<WorkersAIService['generateImage']>(
          () =>
            new Promise((_, reject) => {
              rejectLater = reject
            }),
        ),
      })

      const pending = bridgeWorkersAIGenerateImage(
        svc,
        { alias: 'wai-img', target: 'flux', kind: 'image', enabled: true },
        { prompt: 'cat', signal: controller.signal },
        5000,
      )
      controller.abort()
      await expect(pending).rejects.toMatchObject({ code: 'aborted', provider: 'workers-ai', alias: 'wai-img' })

      // 底层 promise 在取消后延迟 reject，不应触发 unhandledRejection
      rejectLater?.(new Error('late upstream failure'))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
    } finally {
      nodeProcess?.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('synthesizeStreamEvents & bridgeWorkersAIPing', () => {
  it('synthesizeStreamEvents 按 reasoning_delta -> text_delta -> tool_call_delta -> done 顺序合成事件', async () => {
    const fullResult: ChatResult = {
      text: '答案是 42',
      reasoning: '先思考一下',
      tool_calls: [
        { id: 'c1', name: 'time.now', arguments: '{}' },
        { id: 'c2', name: 'weather.get', arguments: '{"city":"BJ"}' },
      ],
      finish_reason: 'tool_calls',
      alias: 'cf-llama',
      provider: 'workers-ai',
      model: '@cf/meta/llama',
      latency_ms: 15,
    }
    const events: StreamEvent[] = []
    for await (const ev of synthesizeStreamEvents(fullResult)) events.push(ev)

    expect(events).toEqual([
      { type: 'reasoning_delta', text: '先思考一下' },
      { type: 'text_delta', text: '答案是 42' },
      { type: 'tool_call_delta', index: 0, id: 'c1', name: 'time.now', arguments_delta: '{}' },
      { type: 'tool_call_delta', index: 1, id: 'c2', name: 'weather.get', arguments_delta: '{"city":"BJ"}' },
      { type: 'done', result: fullResult },
    ])

    // 空推理/空工具调用时只产出 text_delta 与 done
    const minimal: ChatResult = {
      text: 'hi',
      alias: 'cf-llama',
      provider: 'workers-ai',
      model: '@cf/meta/llama',
      latency_ms: 5,
    }
    const minEvents: StreamEvent[] = []
    for await (const ev of synthesizeStreamEvents(minimal)) minEvents.push(ev)
    expect(minEvents).toEqual([
      { type: 'text_delta', text: 'hi' },
      { type: 'done', result: minimal },
    ])
  })

  it('bridgeWorkersAIPing 透传结果并在抛错时降级为 ok:false', async () => {
    const binding: WorkersAIBinding = { alias: 'cf-flux', target: '@cf/black-forest-labs/flux-1-schnell', kind: 'image', enabled: true }
    const okSvc = mockService({
      ping: vi.fn<WorkersAIService['ping']>(async () => ({
        ok: true,
        category: 'image',
        model: binding.target,
        latency_ms: 77,
        detail: 'ready',
      })),
    })
    await expect(bridgeWorkersAIPing(okSvc, binding)).resolves.toEqual({
      ok: true,
      latency_ms: 77,
      alias: 'cf-flux',
      provider: 'workers-ai',
      model: binding.target,
      text: 'ready',
    })

    const errSvc = mockService({
      ping: vi.fn(async () => {
        throw Object.assign(new Error('AI 未绑定'), { code: 'unbound' })
      }),
    })
    await expect(bridgeWorkersAIPing(errSvc, binding)).resolves.toEqual({
      ok: false,
      latency_ms: 0,
      alias: 'cf-flux',
      provider: 'workers-ai',
      model: binding.target,
      error: 'AI 未绑定',
    })

    // res.error 中的预签名 URL 与密钥也必须脱敏（P1-3）
    const leakPingSvc = mockService({
      ping: vi.fn<WorkersAIService['ping']>(async () => ({
        ok: false,
        category: 'image',
        model: binding.target,
        latency_ms: 12,
        error: 'failed https://r2.example/test.png?X-Amz-Signature=secretSig99999&token=secretTok88888 sk-secret-abcdef1234',
      })),
    })
    const pingRes = await bridgeWorkersAIPing(leakPingSvc, binding)
    expect(pingRes.ok).toBe(false)
    expect(pingRes.error).toContain('https://r2.example/test.png')
    expect(pingRes.error).not.toContain('secretSig99999')
    expect(pingRes.error).not.toContain('secretTok88888')
    expect(pingRes.error).not.toContain('sk-secret-abcdef1234')
  })
})
