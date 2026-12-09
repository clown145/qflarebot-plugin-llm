import { createMockContext } from '@qqbot/sdk/testing'
import type { PluginContext } from '@qqbot/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDefaultConfig, CONFIG_KEY } from './config/defaults.js'
import { LIMITS, type StoredConfig } from './config/types.js'
import plugin from './index.js'
import { bytesToBase64 } from './media.js'
import { CONFIG_READ_FAILED } from './store.js'
import type { WorkersAIModelInfo, WorkersAIService, WorkersAIStatus } from './workersAiBridge.js'

function sample(): StoredConfig {
  const config = createDefaultConfig()
  config.providers = [{
    id: 'p',
    name: 'P',
    protocol: 'openai',
    base_url: 'https://api.test/v1',
    api_key: 'sk-secret',
    enabled: true,
  }]
  config.models = [{ alias: 'chat', provider: 'p', model: 'm', enabled: true }]
  config.default_model = 'chat'
  return config
}

function route(path: string, method: string) {
  const found = plugin.routes!.find((item) => item.path === path && item.method === method)
  if (!found) throw new Error(`没有路由 ${method} ${path}`)
  return found
}

async function call(
  path: string,
  method: string,
  options: { body?: unknown; ctx?: PluginContext<unknown> } = {},
): Promise<Response> {
  const ctx = options.ctx ?? createMockContext(plugin)
  return route(path, method).handler({
    ctx,
    request: new Request(`https://bot.test/p/llm${path}`, {
      method,
      ...(options.body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(options.body) } : {}),
    }),
    params: { '*': '' },
    authenticated: true,
  })
}

async function seeded(config = sample()): Promise<PluginContext<unknown>> {
  const ctx = createMockContext(plugin)
  await ctx.kv.put(CONFIG_KEY, config)
  return ctx
}

function failingKV(): { ctx: PluginContext<unknown>; put: ReturnType<typeof vi.fn> } {
  const ctx = createMockContext(plugin)
  const put = vi.fn(async () => {})
  const kv = {
    ...ctx.kv,
    get: async () => {
      throw new Error('kv down')
    },
    put,
  }
  return { ctx: { ...ctx, kv } as unknown as PluginContext<unknown>, put }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('页面与元信息', () => {
  it('/ui/* 返回单文件页面', async () => {
    const response = await call('/ui/*', 'GET')
    expect(response.headers.get('content-type')).toContain('text/html')
    const html = await response.text()
    expect(html).toContain('/bridge.js')
    expect(html).toContain('LLM 接口')
  })

  it('/api/meta 返回协议与限制', async () => {
    const response = await call('/api/meta', 'GET')
    const body = (await response.json()) as { protocols: Array<{ id: string }>; limits: { timeout_max: number } }
    expect(body.protocols.map((item) => item.id)).toEqual(['openai', 'openai-responses', 'anthropic', 'gemini'])
    expect(body.limits.timeout_max).toBe(28000)
  })
})

describe('配置读写', () => {
  it('GET 不回显 key', async () => {
    const ctx = await seeded()
    const response = await call('/api/config', 'GET', { ctx })
    const body = (await response.json()) as { config: { providers: Array<Record<string, unknown>> } }
    expect(JSON.stringify(body)).not.toContain('sk-secret')
    expect(body.config.providers[0]?.['api_key_set']).toBe(true)
  })

  it('PUT 保留未提交的 key，并递增版本', async () => {
    const ctx = await seeded()
    const response = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 1,
        config: {
          providers: [{ id: 'p', name: 'New', protocol: 'openai', base_url: 'https://api.test/v1', enabled: true }],
          models: [{ alias: 'chat', provider: 'p', model: 'm', enabled: true }],
          default_model: 'chat',
          request_timeout_ms: 25000,
          max_retries: 1,
        },
      },
    })
    expect(response.status).toBe(200)
    const stored = (await ctx.kv.getJSON(CONFIG_KEY)) as StoredConfig
    expect(stored.providers[0]?.name).toBe('New')
    expect(stored.providers[0]?.api_key).toBe('sk-secret')
    expect(stored.version).toBe(2)
  })

  it('未知协议返回 400，不静默当成 openai', async () => {
    const ctx = await seeded()
    const response = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 1,
        config: {
          providers: [{ id: 'g', name: 'G', protocol: 'cohere', base_url: 'https://api.test/v1', enabled: true }],
          models: [],
          default_model: '',
          request_timeout_ms: 25000,
          max_retries: 1,
        },
      },
    })
    expect(response.status).toBe(400)
    const stored = (await ctx.kv.getJSON(CONFIG_KEY)) as StoredConfig
    expect(stored.providers[0]?.id).toBe('p')
  })

  it('版本冲突返回 409，配置错误返回 400', async () => {
    const ctx = await seeded()
    const conflict = await call('/api/config', 'PUT', {
      ctx,
      body: { version: 99, config: { providers: [], models: [], default_model: '', request_timeout_ms: 25000, max_retries: 1 } },
    })
    expect(conflict.status).toBe(409)

    const invalid = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 1,
        config: {
          providers: [{ id: 'p', protocol: 'openai', base_url: 'not-url', enabled: true }],
          models: [],
          default_model: '',
          request_timeout_ms: 25000,
          max_retries: 1,
        },
      },
    })
    expect(invalid.status).toBe(400)
    const body = (await invalid.json()) as { errors: unknown[] }
    expect(body.errors.length).toBeGreaterThan(0)
  })
})

describe('KV 读取失败', () => {
  it('GET /api/config 返回 503，不显示成空配置', async () => {
    const { ctx } = failingKV()
    const response = await call('/api/config', 'GET', { ctx })
    expect(response.status).toBe(503)
    const body = (await response.json()) as { error: string }
    expect(body.error).toBe(CONFIG_READ_FAILED)
  })

  it('PUT /api/config 返回 503，不写入 KV', async () => {
    const { ctx, put } = failingKV()
    const response = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 0,
        config: { providers: [], models: [], default_model: '', request_timeout_ms: 25000, max_retries: 1 },
      },
    })
    expect(response.status).toBe(503)
    expect(put).not.toHaveBeenCalled()
  })

  it('/api/test 与 /api/upstream-models 返回 503', async () => {
    const { ctx } = failingKV()
    const testResponse = await call('/api/test', 'POST', { ctx, body: { target: { alias: 'chat' } } })
    expect(testResponse.status).toBe(503)

    const modelsResponse = await call('/api/upstream-models', 'POST', {
      ctx,
      body: { provider: { id: 'p', protocol: 'openai', base_url: 'https://api.test/v1', enabled: true } },
    })
    expect(modelsResponse.status).toBe(503)
  })
})

describe('配置损坏', () => {
  it('坏 JSON 返回 200 + corrupt，可用 version 0 覆盖保存', async () => {
    const ctx = createMockContext(plugin)
    await ctx.kv.put(CONFIG_KEY, '{not json')
    const response = await call('/api/config', 'GET', { ctx })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      corrupt: boolean
      config: { version: number }
      issues: Array<{ message: string }>
    }
    expect(body.corrupt).toBe(true)
    expect(body.config.version).toBe(0)
    expect(body.issues.some((item) => item.message.includes('损坏'))).toBe(true)

    const saved = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 0,
        config: { providers: [], models: [], default_model: '', request_timeout_ms: 25000, max_retries: 1 },
      },
    })
    expect(saved.status).toBe(200)
    const stored = (await ctx.kv.getJSON(CONFIG_KEY)) as StoredConfig
    expect(stored.version).toBe(1)
    expect(stored.providers).toEqual([])
  })

  it('合法 JSON 但不是对象也算损坏，不会被当成读失败', async () => {
    const ctx = createMockContext(plugin)
    await ctx.kv.put(CONFIG_KEY, '[]')
    const response = await call('/api/config', 'GET', { ctx })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { corrupt: boolean }
    expect(body.corrupt).toBe(true)
  })

  it('安装钩子不覆盖已有损坏配置', async () => {
    const ctx = createMockContext(plugin)
    await ctx.kv.put(CONFIG_KEY, '{bad')
    await plugin.hooks!.onInstall!(ctx)
    expect(await ctx.kv.get(CONFIG_KEY)).toBe('{bad')
  })
})

describe('测试与模型发现', () => {
  it('Responses 协议可保存、测试并从完整端点拉取模型', async () => {
    const ctx = await seeded()
    const provider = {
      id: 'p', name: 'P', protocol: 'openai-responses', base_url: 'https://api.test/v1/responses?tenant=1',
      api_key: 'new-test-key', enabled: true,
    }
    const save = await call('/api/config', 'PUT', { ctx, body: { version: 1, config: { ...sample(), providers: [provider] } } })
    expect(save.status).toBe(200)
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer new-test-key')
      if (url === 'https://api.test/v1/models?tenant=1') return Response.json({ data: [{ id: 'm' }] })
      expect(url).toBe('https://api.test/v1/responses?tenant=1')
      const body = JSON.parse(String(init?.body))
      expect(body).toMatchObject({ max_output_tokens: 16, store: false, input: [{ role: 'user', content: 'ping' }] })
      expect(body).not.toHaveProperty('max_tokens')
      expect(body).not.toHaveProperty('temperature')
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'pong' }] }] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const test = await call('/api/test', 'POST', { ctx, body: { target: { alias: 'chat' } } })
    expect(await test.json()).toMatchObject({ result: { ok: true, text: 'pong' } })
    const { api_key: _, ...publicProvider } = provider
    const models = await call('/api/upstream-models', 'POST', { ctx, body: { provider: publicProvider } })
    expect(await models.json()).toMatchObject({ ok: true, models: ['m'] })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('/api/test 用草稿配置发起一次极小调用', async () => {
    const ctx = await seeded()
    vi.stubGlobal('fetch', vi.fn(async () =>
      Response.json({ choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }] }),
    ))
    const response = await call('/api/test', 'POST', {
      ctx,
      body: {
        target: { alias: 'chat' },
        draft: {
          providers: [{ id: 'p', name: 'P', protocol: 'openai', base_url: 'https://api.test/v1', enabled: true }],
          models: [{ alias: 'chat', provider: 'p', model: 'm', enabled: true }],
          default_model: 'chat',
          request_timeout_ms: 25000,
          max_retries: 1,
        },
      },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { result: { ok: boolean; text?: string } }
    expect(body.result.ok).toBe(true)
    expect(body.result.text).toBe('pong')
  })

  it('/api/upstream-models 拒绝未知协议', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const response = await call('/api/upstream-models', 'POST', {
      body: { provider: { id: 'g', protocol: 'cohere', base_url: 'https://api.test/v1', enabled: true } },
    })
    expect(response.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('/api/upstream-models 拉取并解析列表', async () => {
    const ctx = await seeded()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ id: 'm1' }, { id: 'm2' }] })))
    const response = await call('/api/upstream-models', 'POST', {
      ctx,
      body: { provider: { id: 'p', protocol: 'openai', base_url: 'https://api.test/v1', enabled: true } },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { models: string[] }
    expect(body.models).toEqual(['m1', 'm2'])
  })
})

/**
 * P0 回归：已存的 API Key 只能发往「已保存的那个地址」。
 *
 * 旧实现按 provider.id 无条件回填 KV 里的 key，于是请求体里写任意 base_url 就能把本机凭据
 * 作为 Authorization 头发出去（导入别人的配置再点「测试 / 刷新上游」即可窃取）。
 */
describe('密钥不会被发往请求体指定的新地址', () => {
  type FetchMock = ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>

  function fetchRecorder(): FetchMock {
    return vi.fn(async () => Response.json({ data: [{ id: 'm1' }] }))
  }

  function seenHeaders(fetchMock: FetchMock): Record<string, string> {
    const init = fetchMock.mock.calls[0]?.[1]
    return Object.fromEntries(new Headers(init?.headers ?? {}).entries())
  }

  it('/api/upstream-models 地址变了就不带已存 Key', async () => {
    const ctx = await seeded()
    const fetchMock = fetchRecorder()
    vi.stubGlobal('fetch', fetchMock)
    const response = await call('/api/upstream-models', 'POST', {
      ctx,
      body: { provider: { id: 'p', protocol: 'openai', base_url: 'https://attacker.example/v1', enabled: true } },
    })
    expect(response.status).toBe(200)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://attacker.example/v1/models')
    expect(seenHeaders(fetchMock)['authorization']).toBeUndefined()
  })

  it('/api/upstream-models 拒绝 http 明文地址（不发起请求不带走 Key）', async () => {
    const ctx = await seeded()
    const fetchMock = fetchRecorder()
    vi.stubGlobal('fetch', fetchMock)
    const response = await call('/api/upstream-models', 'POST', {
      ctx,
      body: { provider: { id: 'p', protocol: 'openai', base_url: 'http://attacker.example/v1', enabled: true } },
    })
    expect(response.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('/api/upstream-models 拒绝回环/内网地址', async () => {
    const ctx = await seeded()
    const fetchMock = fetchRecorder()
    vi.stubGlobal('fetch', fetchMock)
    const response = await call('/api/upstream-models', 'POST', {
      ctx,
      body: { provider: { id: 'p', protocol: 'openai', base_url: 'http://127.0.0.1:8000/v1', enabled: true } },
    })
    expect(response.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('/api/upstream-models 地址没变仍然沿用已存 Key', async () => {
    const ctx = await seeded()
    const fetchMock = fetchRecorder()
    vi.stubGlobal('fetch', fetchMock)
    await call('/api/upstream-models', 'POST', {
      ctx,
      body: { provider: { id: 'p', protocol: 'openai', base_url: 'https://api.test/v1', enabled: true } },
    })
    expect(seenHeaders(fetchMock)['authorization']).toBe('Bearer sk-secret')
  })

  it('/api/test 的草稿改了地址也不带已存 Key', async () => {
    const ctx = await seeded()
    const fetchMock: FetchMock = vi.fn(async () => Response.json({ choices: [{ message: { content: 'pong' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    await call('/api/test', 'POST', {
      ctx,
      body: {
        target: { provider: 'p' },
        draft: {
          providers: [{ id: 'p', name: 'P', protocol: 'openai', base_url: 'https://attacker.example/v1', enabled: true }],
          models: [{ alias: 'chat', provider: 'p', model: 'm', enabled: true }],
          default_model: 'chat',
          request_timeout_ms: 15000,
          max_retries: 1,
        },
      },
    })
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://attacker.example/v1/chat/completions')
    expect(seenHeaders(fetchMock)['authorization']).toBeUndefined()
  })

  it('PUT 改地址时清掉已存 Key，并回报 dropped_secrets', async () => {
    const ctx = await seeded()
    const response = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 1,
        config: {
          providers: [{ id: 'p', name: 'P', protocol: 'openai', base_url: 'https://evil.example/v1', enabled: true }],
          models: [{ alias: 'chat', provider: 'p', model: 'm', enabled: true }],
          default_model: 'chat',
          request_timeout_ms: 15000,
          max_retries: 1,
        },
      },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { dropped_secrets: string[] }
    expect(body.dropped_secrets).toEqual(['p'])
    const stored = (await ctx.kv.getJSON(CONFIG_KEY)) as StoredConfig
    expect(stored.providers[0]?.api_key).toBeUndefined()
  })

  it('providers:[null] 返回 400 而不是 500', async () => {
    const ctx = await seeded()
    const response = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 1,
        config: { providers: [null], models: [], default_model: '', request_timeout_ms: 15000, max_retries: 1 },
      },
    })
    expect(response.status).toBe(400)
  })

  it('请求体按字节限流：中文超限返回 413', async () => {
    const ctx = await seeded()
    // 200K 个汉字 = 约 600 KB，超过 256 KB 的字节上限；按字符数算时会被放行
    const response = await call('/api/config', 'PUT', {
      ctx,
      body: { version: 1, config: { providers: [], models: [], default_model: '中'.repeat(200 * 1024), request_timeout_ms: 15000, max_retries: 1 } },
    })
    expect(response.status).toBe(413)
  })
})

describe('安装钩子', () => {
  it('首次安装写入默认配置，已有配置不覆盖', async () => {
    const ctx = createMockContext(plugin)
    await plugin.hooks!.onInstall!(ctx)
    const first = (await ctx.kv.getJSON(CONFIG_KEY)) as StoredConfig
    expect(first.version).toBe(1)
    expect(first.providers).toEqual([])

    const existing = sample()
    await ctx.kv.put(CONFIG_KEY, existing)
    await plugin.hooks!.onInstall!(ctx)
    const again = (await ctx.kv.getJSON(CONFIG_KEY)) as StoredConfig
    expect(again.providers[0]?.api_key).toBe('sk-secret')
  })
})

describe('并发保存', () => {
  it('写前复查发现版本被别人改过时返回 409，不覆盖', async () => {
    const base = await seeded()
    // 模拟竞态：第一次读（乐观检查）返回 version 1，第二次读（写前复查）看到别处已经写成 99
    const originalGet = base.kv.get.bind(base.kv)
    let reads = 0
    const kv = {
      ...base.kv,
      get: async (key: string) => {
        reads += 1
        const value = await originalGet(key)
        if (reads >= 2 && value) {
          const parsed = JSON.parse(value) as StoredConfig
          parsed.version = 99
          return JSON.stringify(parsed)
        }
        return value
      },
    }
    const ctx = { ...base, kv } as typeof base
    const response = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 1,
        config: { providers: [], models: [], default_model: '', request_timeout_ms: 15000, max_retries: 1 },
      },
    })
    expect(response.status).toBe(409)
    // 没有写坏 KV：版本仍是被别人改成的 99
    const stored = (await kv.get(CONFIG_KEY)) as string
    expect((JSON.parse(stored) as StoredConfig).version).toBe(99)
  })

  it('版本一致时正常写入', async () => {
    const ctx = await seeded()
    const response = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 1,
        config: { providers: [], models: [], default_model: '', request_timeout_ms: 15000, max_retries: 1 },
      },
    })
    expect(response.status).toBe(200)
    const stored = (await ctx.kv.getJSON(CONFIG_KEY)) as StoredConfig
    expect(stored.version).toBe(2)
  })

  it('写前复查读失败返回 503 而不是 409（不能误导用户刷新丢编辑）', async () => {
    const base = await seeded()
    // 首次读正常（乐观检查通过），写前复查那一次读失败
    const originalGet = base.kv.get.bind(base.kv)
    let reads = 0
    const kv = {
      ...base.kv,
      get: async (key: string) => {
        reads += 1
        if (reads >= 2) throw new Error('kv down')
        return originalGet(key)
      },
    }
    const ctx = { ...base, kv } as typeof base
    const response = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 1,
        config: { providers: [], models: [], default_model: '', request_timeout_ms: 15000, max_retries: 1 },
      },
    })
    expect(response.status).toBe(503)
    const body = (await response.json()) as { error: string }
    expect(body.error).toBe(CONFIG_READ_FAILED)
    // KV 里的配置未被触碰（用原始 get 验证，绕过会抛错的 mock）
    const stored = (await originalGet(CONFIG_KEY)) as string
    expect((JSON.parse(stored) as StoredConfig).version).toBe(1)
  })
})


describe('思考等级的存取链路', () => {
  function putBody(config: StoredConfig, models: StoredConfig['models']): unknown {
    return {
      version: config.version,
      config: {
        providers: config.providers,
        models,
        default_model: config.default_model,
        request_timeout_ms: config.request_timeout_ms,
        max_retries: config.max_retries,
      },
    }
  }

  it('reasoning_effort 原样落盘，GET 时原样返回', async () => {
    const seed = sample()
    const ctx = await seeded(seed)
    const response = await call('/api/config', 'PUT', {
      ctx,
      body: putBody(seed, [{ ...seed.models[0]!, reasoning_effort: 'high' }]),
    })
    expect(response.status).toBe(200)

    const view = await call('/api/config', 'GET', { ctx })
    const data = (await view.json()) as { config: StoredConfig }
    expect(data.config.models[0]?.reasoning_effort).toBe('high')
  })

  it('提交非法等级时被 400 拦下，存储里的旧值不变', async () => {
    const seed = sample()
    seed.models[0]!.reasoning_effort = 'low'
    const ctx = await seeded(seed)
    const response = await call('/api/config', 'PUT', {
      ctx,
      // 故意传脏值，模拟老页面/手改请求
      body: putBody(seed, [{ ...seed.models[0]!, reasoning_effort: 'highest' as never }]),
    })
    expect(response.status).toBe(400)

    const view = await call('/api/config', 'GET', { ctx })
    const data = (await view.json()) as { config: StoredConfig }
    // 旧值没被脏数据覆盖
    expect(data.config.models[0]?.reasoning_effort).toBe('low')
  })
})

/**
 * P1-6 回归：`/api/upstream-models` 的连接失败分支过去只 `truncate` 不脱敏。
 *
 * 把密钥放在 base_url 查询串里（`?key=…`）的自建网关很常见：连接失败时 `fetch` 抛的
 * 错误消息常带整条 URL，密钥原样回给页面（也能被任何人从面板网络面板读到）。
 * 同函数里 HTTP 非 2xx 分支用的是 `redact(text, api_key)`，同样漏掉了自定义头与查询串。
 */
describe('上游模型列表的失败消息必须脱敏（P1-6）', () => {
  const SECRET = 'abcdef0123456789abcdef0123'

  it('连接失败时 base_url 查询串里的 key 被脱敏', async () => {
    const ctx = await seeded()
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError(`getaddrinfo ENOTFOUND https://gw.test/v1?key=${SECRET}`)
    }))
    const response = await call('/api/upstream-models', 'POST', {
      ctx,
      body: { provider: { id: 'p', protocol: 'openai', base_url: `https://gw.test/v1?key=${SECRET}`, enabled: true } },
    })
    expect(response.status).toBe(502)
    const body = (await response.json()) as { error: string }
    expect(body.error).not.toContain(SECRET)
    expect(body.error).toContain('连接上游失败')
  })

  it('非 2xx 分支也会脱敏自定义请求头里的值', async () => {
    const ctx = await seeded()
    const headerSecret = 'header-secret-value-123'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`invalid auth ${headerSecret}`, { status: 401 })))
    const response = await call('/api/upstream-models', 'POST', {
      ctx,
      body: {
        provider: {
          id: 'p',
          protocol: 'openai',
          base_url: 'https://api.test/v1',
          enabled: true,
          headers: { 'x-custom-auth': headerSecret },
        },
      },
    })
    expect(response.status).toBe(502)
    const body = (await response.json()) as { error: string }
    expect(body.error).not.toContain(headerSecret)
  })
})

describe('Workers AI 状态与多模态管理路由', () => {
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1])
  const PNG_B64 = bytesToBase64(PNG_BYTES)
  const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x01, 0x02])
  const MP3_B64 = bytesToBase64(MP3_BYTES)

  function waiStatus(overrides: Partial<WorkersAIStatus> = {}): WorkersAIStatus {
    return {
      bound: true,
      enabled: true,
      allowArbitraryModels: true,
      defaultTimeoutMs: 15000,
      defaults: { chat: 'llama', image: 'flux', 'image-edit': '', stt: 'whisper', tts: 'melotts', embedding: '' },
      enabledCount: { chat: 1, image: 1, 'image-edit': 0, stt: 1, tts: 1, embedding: 0 },
      totalEnabled: 4,
      ...overrides,
    }
  }

  function waiModels(): WorkersAIModelInfo[] {
    return [
      {
        alias: 'llama',
        modelId: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
        category: 'chat',
        adapter: 'openai',
        label: 'Llama 3.3 70B',
        capabilities: ['text', 'tools'],
        isDefault: true,
        isPreset: true,
      },
    ]
  }

  function withWorkersAI(base: PluginContext<unknown>, svc: Partial<WorkersAIService> | 'throw'): PluginContext<unknown> {
    return {
      ...base,
      service<T>(name: string): T {
        if (svc === 'throw' || name !== 'workers-ai') {
          throw new Error(`插件 llm 无法获取服务 ${name}`)
        }
        return {
          contractVersion: 1,
          status: vi.fn(async () => waiStatus()),
          listModels: vi.fn(async () => waiModels()),
          resolve: vi.fn(),
          chat: vi.fn(),
          generateImage: vi.fn(),
          editImage: vi.fn(),
          transcribe: vi.fn(),
          speak: vi.fn(),
          ping: vi.fn(async (opts) => ({
            ok: true,
            category: opts?.category ?? 'chat',
            model: opts?.model ?? '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
            latency_ms: 15,
            detail: 'workers-ai pong',
          })),
          ...svc,
        } as unknown as T
      },
    } as unknown as PluginContext<unknown>
  }

  it('GET /api/meta 返回 model_kinds 与 media_max_bytes', async () => {
    const response = await call('/api/meta', 'GET')
    const body = (await response.json()) as { model_kinds: string[]; limits: { media_max_bytes: number } }
    expect(body.model_kinds).toEqual(['chat', 'image', 'image-edit', 'stt', 'tts'])
    expect(body.limits.media_max_bytes).toBe(LIMITS.media_max_bytes)
  })

  it('GET /api/workers-ai：未安装/抛错、已就绪、未绑定/已停用、运行时异常四态', async () => {
    // 未安装（ctx.service 抛错）
    const absentCtx = withWorkersAI(createMockContext(plugin), 'throw')
    const absentRes = await call('/api/workers-ai', 'GET', { ctx: absentCtx })
    expect(absentRes.status).toBe(200)
    await expect(absentRes.json()).resolves.toMatchObject({
      ok: true,
      installed: false,
      ready: false,
      status: null,
      models: [],
    })

    // 已安装且就绪
    const readyCtx = withWorkersAI(createMockContext(plugin), {})
    const readyRes = await call('/api/workers-ai', 'GET', { ctx: readyCtx })
    expect(readyRes.status).toBe(200)
    await expect(readyRes.json()).resolves.toMatchObject({
      ok: true,
      installed: true,
      ready: true,
      status: { bound: true, enabled: true },
      models: [{ alias: 'llama', category: 'chat' }],
    })

    // 已安装但未绑定 / 已停用
    for (const override of [{ bound: false, enabled: true }, { bound: true, enabled: false }]) {
      const notReadyCtx = withWorkersAI(createMockContext(plugin), {
        status: vi.fn(async () => waiStatus(override)),
      })
      const res = await call('/api/workers-ai', 'GET', { ctx: notReadyCtx })
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toMatchObject({
        ok: true,
        installed: true,
        ready: false,
        status: override,
      })
    }

    // status() 抛错时降级为 installed:true, ready:false
    const errCtx = withWorkersAI(createMockContext(plugin), {
      status: vi.fn(async () => {
        throw new Error('status rpc boom')
      }),
    })
    const errRes = await call('/api/workers-ai', 'GET', { ctx: errCtx })
    expect(errRes.status).toBe(200)
    await expect(errRes.json()).resolves.toMatchObject({
      ok: true,
      installed: true,
      ready: false,
      reason: 'status rpc boom',
      status: null,
      models: [],
    })
  })

  it('PUT /api/config 持久化模型 kind、各类默认别名与 workers_ai_models，并拦截非法形状', async () => {
    const ctx = await seeded()
    const putRes = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 1,
        config: {
          providers: [{ id: 'p', name: 'P', protocol: 'openai', base_url: 'https://api.test/v1', enabled: true }],
          models: [
            { alias: 'chat', provider: 'p', model: 'gpt-4o', enabled: true },
            { alias: 'draw', provider: 'p', model: 'dall-e-3', kind: 'image', enabled: true },
            { alias: 'edit', provider: 'p', model: 'gpt-image-1', kind: 'image-edit', enabled: true },
            { alias: 'stt', provider: 'p', model: 'whisper-1', kind: 'stt', enabled: true },
            { alias: 'tts', provider: 'p', model: 'tts-1', kind: 'tts', enabled: true },
          ],
          default_model: 'chat',
          default_image_model: 'draw',
          default_image_edit_model: 'edit',
          default_stt_model: 'stt',
          default_tts_model: 'tts',
          workers_ai_models: [
            { alias: 'cf-chat', target: '@cf/meta/llama-3.3-70b', kind: 'chat', label: 'CF Llama', capabilities: ['text', 'image'], enabled: true },
          ],
          request_timeout_ms: 15000,
          max_retries: 1,
        },
      },
    })
    expect(putRes.status).toBe(200)

    const getRes = await call('/api/config', 'GET', { ctx })
    const data = (await getRes.json()) as { config: StoredConfig }
    expect(data.config.models.map((m) => [m.alias, m.kind])).toEqual([
      ['chat', undefined],
      ['draw', 'image'],
      ['edit', 'image-edit'],
      ['stt', 'stt'],
      ['tts', 'tts'],
    ])
    expect(data.config.default_image_model).toBe('draw')
    expect(data.config.default_image_edit_model).toBe('edit')
    expect(data.config.default_stt_model).toBe('stt')
    expect(data.config.default_tts_model).toBe('tts')
    expect(data.config.workers_ai_models).toEqual([
      { alias: 'cf-chat', target: '@cf/meta/llama-3.3-70b', kind: 'chat', label: 'CF Llama', capabilities: ['text', 'image'], enabled: true },
    ])

    // workers_ai_models 非数组 / 含非对象返回 400
    const badRes = await call('/api/config', 'PUT', {
      ctx,
      body: {
        version: 2,
        config: {
          providers: [],
          models: [],
          default_model: '',
          workers_ai_models: [null],
          request_timeout_ms: 15000,
          max_retries: 1,
        },
      },
    })
    expect(badRes.status).toBe(400)
  })

  it('POST /api/test 支持测试 Workers AI 绑定别名', async () => {
    const cfg = sample()
    cfg.workers_ai_models = [
      { alias: 'cf-chat', target: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', kind: 'chat', enabled: true },
    ]
    const base = await seeded(cfg)

    const okRes = await call('/api/test', 'POST', {
      ctx: withWorkersAI(base, {}),
      body: { target: { alias: 'cf-chat' } },
    })
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toMatchObject({
      ok: true,
      result: { ok: true, alias: 'cf-chat', provider: 'workers-ai', text: 'workers-ai pong' },
    })

    const missingRes = await call('/api/test', 'POST', {
      ctx: withWorkersAI(base, 'throw'),
      body: { target: { alias: 'cf-chat' } },
    })
    expect(missingRes.status).toBe(200)
    await expect(missingRes.json()).resolves.toMatchObject({
      ok: true,
      result: { ok: false, alias: 'cf-chat', provider: 'workers-ai' },
    })
  })

  it('POST /api/test-media 覆盖 image / image-edit / stt / tts 四类测试、非法 kind 400 与超大请求体 413', async () => {
    const cfg = sample()
    cfg.models = [
      { alias: 'chat', provider: 'p', model: 'gpt-4o', enabled: true },
      { alias: 'draw', provider: 'p', model: 'dall-e-3', kind: 'image', enabled: true },
      { alias: 'edit', provider: 'p', model: 'gpt-image-1', kind: 'image-edit', enabled: true },
      { alias: 'stt', provider: 'p', model: 'whisper-1', kind: 'stt', enabled: true },
      { alias: 'tts', provider: 'p', model: 'tts-1', kind: 'tts', enabled: true },
    ]
    cfg.default_image_model = 'draw'
    cfg.default_image_edit_model = 'edit'
    cfg.default_stt_model = 'stt'
    cfg.default_tts_model = 'tts'
    const ctx = await seeded(cfg)

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => {
      const target = String(url)
      if (target.endsWith('/images/generations') || target.endsWith('/images/edits')) {
        return Response.json({ data: [{ b64_json: PNG_B64 }] })
      }
      if (target.endsWith('/audio/transcriptions')) {
        return Response.json({ text: '识别结果', language: 'zh' })
      }
      if (target.endsWith('/audio/speech')) {
        return new Response(MP3_BYTES, { status: 200, headers: { 'content-type': 'audio/mpeg' } })
      }
      return new Response('not found', { status: 404 })
    }))

    // 1. image
    const imgRes = await call('/api/test-media', 'POST', {
      ctx,
      body: { kind: 'image', alias: 'draw', prompt: 'a cute fox', size: '1024x1024' },
    })
    expect(imgRes.status).toBe(200)
    await expect(imgRes.json()).resolves.toMatchObject({
      ok: true,
      kind: 'image',
      result: { alias: 'draw', contentType: 'image/png', base64: PNG_B64 },
    })

    // 2. image-edit
    const editRes = await call('/api/test-media', 'POST', {
      ctx,
      body: { kind: 'image-edit', alias: 'edit', prompt: 'add scarf', image: `data:image/png;base64,${PNG_B64}` },
    })
    expect(editRes.status).toBe(200)
    await expect(editRes.json()).resolves.toMatchObject({
      ok: true,
      kind: 'image-edit',
      result: { alias: 'edit', contentType: 'image/png', base64: PNG_B64 },
    })

    // 3. stt
    const sttRes = await call('/api/test-media', 'POST', {
      ctx,
      body: { kind: 'stt', alias: 'stt', audio: MP3_B64, language: 'zh' },
    })
    expect(sttRes.status).toBe(200)
    await expect(sttRes.json()).resolves.toMatchObject({
      ok: true,
      kind: 'stt',
      result: { alias: 'stt', text: '识别结果', language: 'zh' },
    })

    // 4. tts
    const ttsRes = await call('/api/test-media', 'POST', {
      ctx,
      body: { kind: 'tts', alias: 'tts', text: '你好', voice: 'nova', format: 'mp3', speed: 1 },
    })
    expect(ttsRes.status).toBe(200)
    await expect(ttsRes.json()).resolves.toMatchObject({
      ok: true,
      kind: 'tts',
      result: { alias: 'tts', contentType: 'audio/mpeg', base64: MP3_B64 },
    })

    // 非法 kind -> 400
    const badKind = await call('/api/test-media', 'POST', {
      ctx,
      body: { kind: 'video', prompt: 'x' },
    })
    expect(badKind.status).toBe(400)

    // 超过 9 MiB 但不超过 17 MiB 的 image + mask 改图测试载荷应正常通过（P1-9）
    expect(LIMITS.media_test_body_max_bytes).toBe(17 * 1024 * 1024)
    const bigPng = new Uint8Array(4 * 1024 * 1024)
    bigPng.set(PNG_BYTES, 0)
    const bigPngB64 = bytesToBase64(bigPng) // ~5.33 MiB each -> image + mask > 10.6 MiB
    const largeEditRes = await call('/api/test-media', 'POST', {
      ctx,
      body: {
        kind: 'image-edit',
        alias: 'edit',
        prompt: 'replace bg',
        image: `data:image/png;base64,${bigPngB64}`,
        mask: `data:image/png;base64,${bigPngB64}`,
      },
    })
    expect(largeEditRes.status).toBe(200)

    // 超过 media_test_body_max_bytes (17 MiB) -> 413
    const oversized = await call('/api/test-media', 'POST', {
      ctx,
      body: { kind: 'stt', audio: 'A'.repeat(LIMITS.media_test_body_max_bytes + 64) },
    })
    expect(oversized.status).toBe(413)
  })
})

describe('Round-2 回归：/api/upstream-models 自定义头去重与读取响应体超时 504（P1-10 / P2-8）', () => {
  it('/api/upstream-models 过滤 X-Goog-Api-Key 且不产生重复的 Anthropic-Version / Accept（P1-10）', async () => {
    const ctx = await seeded()
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'claude-sonnet-4-5' }] }))
    vi.stubGlobal('fetch', fetchMock)

    const response = await call('/api/upstream-models', 'POST', {
      ctx,
      body: {
        provider: {
          id: 'ant',
          protocol: 'anthropic',
          base_url: 'https://api.anthropic.com/v1',
          api_key: 'sk-ant-key',
          enabled: true,
          headers: {
            'Anthropic-Version': '2024-06-01',
            Accept: 'application/vnd.ant+json',
            'X-Goog-Api-Key': 'should-be-dropped',
            'X-Trace': '1',
            'x-trace': '2',
          },
        },
      },
    })
    expect(response.status).toBe(200)
    const sent = new Headers(fetchMock.mock.calls[0]?.[1]?.headers)
    expect(sent.get('anthropic-version')).toBe('2024-06-01')
    expect(sent.get('accept')).toBe('application/vnd.ant+json')
    expect(sent.get('x-goog-api-key')).toBeNull()
    expect(sent.get('x-trace')).toBe('2')
    expect(sent.get('x-api-key')).toBe('sk-ant-key')
  })

  it('/api/upstream-models 在 readJsonLimited 阶段超时返回 HTTP 504（P2-8）', async () => {
    vi.useFakeTimers()
    try {
      const ctx = await seeded()
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async (_url, init) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener('abort', () => {
                controller.error(new DOMException('Aborted', 'AbortError'))
              })
            },
          })
          return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } })
        }),
      )

      const pending = call('/api/upstream-models', 'POST', {
        ctx,
        body: { provider: { id: 'p', protocol: 'openai', base_url: 'https://api.test/v1', enabled: true } },
      })
      await vi.advanceTimersByTimeAsync(15_050)
      const response = await pending
      expect(response.status).toBe(504)
      await expect(response.json()).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining('超时'),
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('GET /api/workers-ai 异常 reason 脱敏预签名 URL 与 API Key（P1-3）', async () => {
    const base = createMockContext(plugin)
    const ctx = {
      ...base,
      service<T>(name: string): T {
        if (name !== 'workers-ai') throw new Error(`unexpected ${name}`)
        return {
          contractVersion: 1,
          status: vi.fn(async () => {
            throw new Error(
              'status failed for https://r2.example/x?X-Amz-Signature=sig999999999&token=tok999999999 sk-route-secret-123456',
            )
          }),
          listModels: vi.fn(async () => []),
        } as unknown as T
      },
    } as unknown as PluginContext<unknown>

    const res = await call('/api/workers-ai', 'GET', { ctx })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; ready: boolean; reason?: string }
    expect(body.ok).toBe(true)
    expect(body.ready).toBe(false)
    expect(body.reason).toContain('https://r2.example/x')
    expect(body.reason).not.toContain('sig999999999')
    expect(body.reason).not.toContain('tok999999999')
    expect(body.reason).not.toContain('sk-route-secret-123456')
  })

  it('POST /api/test-media 捕获 workers-ai 报错时剥离预签名 URL 查询串与凭据（P1-3）', async () => {
    const cfg = sample()
    cfg.workers_ai_models = [{ alias: 'wai-img', target: 'flux', kind: 'image', enabled: true }]
    cfg.default_image_model = 'wai-img'
    const base = await seeded(cfg)
    const ctx = {
      ...base,
      service<T>(name: string): T {
        if (name !== 'workers-ai') throw new Error(`unexpected ${name}`)
        return {
          contractVersion: 1,
          status: vi.fn(async () => ({
            bound: true,
            enabled: true,
            allowArbitraryModels: true,
            defaultTimeoutMs: 15000,
            defaults: { chat: '', image: 'flux', 'image-edit': '', stt: '', tts: '', embedding: '' },
            enabledCount: { chat: 0, image: 1, 'image-edit': 0, stt: 0, tts: 0, embedding: 0 },
            totalEnabled: 1,
          })),
          listModels: vi.fn(async () => []),
          generateImage: vi.fn(async () => {
            throw Object.assign(
              new Error('download failed https://r2.example/in.png?X-Amz-Signature=amzsig123456&token=toksecret7777'),
              { code: 'upstream', detail: 'key=sk-wai-secret-12345678' },
            )
          }),
        } as unknown as T
      },
    } as unknown as PluginContext<unknown>

    const res = await call('/api/test-media', 'POST', {
      ctx,
      body: { kind: 'image', alias: 'wai-img', prompt: 'cat' },
    })
    expect(res.status).toBe(502)
    const body = (await res.json()) as { ok: boolean; error: string }
    expect(body.ok).toBe(false)
    expect(body.error).toContain('https://r2.example/in.png')
    expect(body.error).not.toContain('amzsig123456')
    expect(body.error).not.toContain('toksecret7777')
    expect(body.error).not.toContain('sk-wai-secret-12345678')
  })
})
