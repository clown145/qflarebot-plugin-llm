import { describe, expect, it } from 'vitest'
import { createDefaultConfig } from './config/defaults.js'
import { normalizeConfig } from './config/normalize.js'
import { listModels, resolveAnyTarget, resolveTarget } from './config/resolve.js'
import { mergeSecrets, toPublicConfig } from './config/secrets.js'
import { modelKindOf, type StoredConfig } from './config/types.js'
import { validateConfig, isPrivateHost, checkBaseUrl, isMetadataHost } from './config/validate.js'
import { validateChatRequest } from './request.js'

function sample(): StoredConfig {
  const config = createDefaultConfig()
  config.providers = [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'openai',
      base_url: 'https://api.deepseek.com/v1',
      api_key: 'sk-test',
      enabled: true,
    },
  ]
  config.models = [{ alias: 'chat', provider: 'deepseek', model: 'deepseek-chat', enabled: true }]
  config.default_model = 'chat'
  return config
}

describe('normalizeConfig', () => {
  it('补默认值、去尾部斜杠，并丢掉页面专用的 api_key_set', () => {
    const config = normalizeConfig({
      providers: [{ id: 'x', protocol: 'anthropic', base_url: 'https://x.test/v1/', api_key_set: true }],
      models: [{ alias: 'a', provider: 'x', model: 'm' }],
      default_model: 'a',
    })
    expect(config.schema_version).toBe(1)
    expect(config.providers[0]?.base_url).toBe('https://x.test/v1')
    expect(config.providers[0]?.api_key).toBeUndefined()
    expect(config.models[0]?.enabled).toBe(true)
    expect(config.request_timeout_ms).toBe(15000)
  })

  it('坏值退回默认结构，不抛错', () => {
    const config = normalizeConfig('bad')
    expect(config.providers).toEqual([])
    expect(config.version).toBe(1)
  })

  it('reasoning_effort 保留；非法值也保留下来交给校验层报错（不静默抹掉）', () => {
    const good = normalizeConfig({
      providers: [{ id: 'p', protocol: 'openai', base_url: 'https://api.test/v1' }],
      models: [{ alias: 'a', provider: 'p', model: 'm', reasoning_effort: ' high ' }],
    })
    expect(good.models[0]?.reasoning_effort).toBe('high')
    const bad = normalizeConfig({
      providers: [{ id: 'p', protocol: 'openai', base_url: 'https://api.test/v1' }],
      models: [{ alias: 'a', provider: 'p', model: 'm', reasoning_effort: 'highest' }],
    })
    expect(bad.models[0]?.reasoning_effort).toBe('highest')
    const empty = normalizeConfig({
      providers: [{ id: 'p', protocol: 'openai', base_url: 'https://api.test/v1' }],
      models: [{ alias: 'a', provider: 'p', model: 'm', reasoning_effort: '   ' }],
    })
    expect(empty.models[0]?.reasoning_effort).toBeUndefined()
  })

  it('模型元数据字段保留，能力去重并补 text', () => {
    const config = normalizeConfig({
      providers: [{ id: 'p', protocol: 'openai', base_url: 'https://api.test/v1' }],
      models: [{
        alias: 'a',
        provider: 'p',
        model: 'm',
        context_window: 128000,
        max_output_tokens: 8192,
        capabilities: ['image', 'tools', 'image'],
      }],
    })
    expect(config.models[0]).toMatchObject({
      context_window: 128000,
      max_output_tokens: 8192,
      capabilities: ['text', 'image', 'tools'],
    })
  })
})

describe('toPublicConfig / mergeSecrets', () => {
  it('公开视图不含 key，只保留 api_key_set', () => {
    const view = toPublicConfig(sample())
    expect('api_key' in view.providers[0]!).toBe(false)
    expect(view.providers[0]?.api_key_set).toBe(true)
  })

  it('省略 api_key 保留旧值，版本 +1', () => {
    const current = sample()
    const next = mergeSecrets({ ...toPublicConfig(current), providers: [{ ...toPublicConfig(current).providers[0]!, name: '新名字' }] }, current)
    expect(next.providers[0]?.api_key).toBe('sk-test')
    expect(next.providers[0]?.name).toBe('新名字')
    expect(next.version).toBe(current.version + 1)
  })

  it('字符串替换、null 清除', () => {
    const current = sample()
    const replaced = mergeSecrets({ ...toPublicConfig(current), providers: [{ ...toPublicConfig(current).providers[0]!, api_key: 'sk-new' }] }, current)
    expect(replaced.providers[0]?.api_key).toBe('sk-new')

    const cleared = mergeSecrets({ ...toPublicConfig(current), providers: [{ ...toPublicConfig(current).providers[0]!, api_key: null }] }, current)
    expect(cleared.providers[0]?.api_key).toBeUndefined()
  })

  it('提交 id 带空白时清除/替换意图不被静默丢弃（id 按 trim 后匹配）', () => {
    const current = sample()
    const view = toPublicConfig(current)
    // 直接调 API 的调用方可能传未 trim 的 id；normalize 后 provider.id 是 'deepseek'
    const cleared = mergeSecrets(
      { ...view, providers: [{ ...view.providers[0]!, id: ' deepseek ', api_key: null }] },
      current,
    )
    expect(cleared.providers[0]?.api_key).toBeUndefined()

    const replaced = mergeSecrets(
      { ...view, providers: [{ ...view.providers[0]!, id: ' deepseek ', api_key: 'sk-new' }] },
      current,
    )
    expect(replaced.providers[0]?.api_key).toBe('sk-new')
  })
})

describe('validateConfig', () => {
  it('正常配置没有 error', () => {
    expect(validateConfig(sample()).filter((item) => item.level === 'error')).toEqual([])
  })

  it('重复别名、供应商不存在、默认模型不存在都是 error', () => {
    const config = sample()
    config.models.push({ ...config.models[0]! })
    config.models.push({ alias: 'other', provider: 'missing', model: 'm', enabled: true })
    config.default_model = 'nope'
    const errors = validateConfig(config).filter((item) => item.level === 'error')
    expect(errors.some((item) => item.message.includes('重复'))).toBe(true)
    expect(errors.some((item) => item.message.includes('不存在'))).toBe(true)
  })

  it('非法 base_url 与超时范围报错', () => {
    const config = sample()
    config.providers[0]!.base_url = 'not-a-url'
    config.request_timeout_ms = 999
    const errors = validateConfig(config).filter((item) => item.level === 'error')
    expect(errors.some((item) => item.path.endsWith('base_url'))).toBe(true)
    expect(errors.some((item) => item.path === 'request_timeout_ms')).toBe(true)
  })

  it('模型上下文、输出上限和能力都会校验', () => {
    const config = sample()
    config.models[0] = {
      ...config.models[0]!,
      context_window: 0,
      max_output_tokens: 0,
      capabilities: ['vision' as never],
    }
    const errors = validateConfig(config).filter((item) => item.level === 'error')
    expect(errors.some((item) => item.path.endsWith('context_window'))).toBe(true)
    expect(errors.some((item) => item.path.endsWith('max_output_tokens'))).toBe(true)
    expect(errors.some((item) => item.path.endsWith('capabilities'))).toBe(true)
  })
  it('受管请求头包含 x-goog-api-key（P2-3）', () => {
    const config = sample()
    config.providers[0]!.headers = { 'X-Goog-Api-Key': 'AIza-secret' }
    const errors = validateConfig(config).filter((item) => item.level === 'error')
    expect(errors).toContainEqual(expect.objectContaining({ path: 'providers.0.headers' }))
  })
})

describe('validateConfig：思考等级', () => {
  it('非法等级报 error（会被保存前拦截）', () => {
    const config = sample()
    config.models[0]!.reasoning_effort = 'highest' as never
    const issues = validateConfig(config)
    expect(issues).toContainEqual(
      expect.objectContaining({ level: 'error', path: 'models.0.reasoning_effort' }),
    )
  })

  it('合法等级不报 error', () => {
    const config = sample()
    config.models[0]!.reasoning_effort = 'medium'
    const issues = validateConfig(config).filter((item) => item.path === 'models.0.reasoning_effort')
    expect(issues.filter((item) => item.level === 'error')).toEqual([])
  })

  it('OpenAI 模型没声明 reasoning 能力时只提醒，不拦', () => {
    const config = sample()
    config.models[0]!.reasoning_effort = 'high'
    const issues = validateConfig(config).filter((item) => item.path === 'models.0.reasoning_effort')
    expect(issues.every((item) => item.level === 'warn')).toBe(true)
  })
})

describe('isPrivateHost / checkBaseUrl', () => {
  it('拦截 IPv6 家族（映射回环/元数据、ULA、链路本地、组播、未指定）与内网域名/CGNAT/多重尾点（P1-2）', () => {
    const blocked = [
      '[::ffff:7f00:1]', '[::ffff:a9fe:a9fe]', '[::ffff:a00:5]', '[::ffff:c0a8:101]',
      '[::ffff:100.100.100.200]', '[64:ff9b::169.254.169.254]', '[2002:a9fe:a9fe::1]',
      '[fd00::1]', '[fe80::1]', '[ff00::1]', '[ff02::1]', '[::]', '[::1]',
      'localhost', 'LOCALHOST', 'localhost.', 'localhost..', 'api.localhost', 'api.localhost..',
      'printer.local', 'db.internal', 'db.internal..', 'host.localdomain',
      '127.0.0.1', '10.0.0.5', '192.168.1.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
      '100.64.0.1', '100.100.100.200', '100.127.255.254', '224.0.0.1', '240.0.0.1', '255.255.255.255',
      '0.0.0.0', '0.0.0.1', '[0:0:0:0:0:0:0:1]', '[::ffff:127.0.0.1]', '[fe80::1%25eth0]', '[fd12:3456::]',
    ]
    for (const host of blocked) expect(isPrivateHost(host), host).toBe(true)
  })

  it('放行公网 IPv6/IPv4/域名（含尾点域名与映射公网 IPv4）', () => {
    const allowed = [
      '[2606:4700::6810:85e5]', '[2001:db8::1]', '[::ffff:8.8.8.8]', 'api.openai.com',
      '8.8.8.8', '1.1.1.1', '172.32.0.1', '[64:ff9b::8.8.8.8]', 'example.com.', '[2a01::1]',
    ]
    for (const host of allowed) expect(isPrivateHost(host), host).toBe(false)
  })

  it('checkBaseUrl 对 IPv6 绕过向量报 error', () => {
    const issues: { level: string; path: string; message: string }[] = []
    for (const url of ['https://[::ffff:127.0.0.1]/v1', 'https://[::ffff:169.254.169.254]/v1', 'https://[fd00::1]/v1', 'https://localhost./v1', 'https://0.0.0.1/v1']) {
      checkBaseUrl(url, 'providers.0.base_url', issues as never)
    }
    expect(issues.filter((item) => item.level === 'error')).toHaveLength(5)
  })
})

describe('resolveTarget', () => {
  it('按别名解析，缺省用 default_model', () => {
    const config = sample()
    expect(resolveTarget(config).model.alias).toBe('chat')
    expect(resolveTarget(config, 'chat').provider.id).toBe('deepseek')
  })

  it('未知、重复、停用都抛出可读错误', () => {
    const config = sample()
    expect(() => resolveTarget(config, 'nope')).toThrow(/不存在/)
    config.models.push({ ...config.models[0]! })
    expect(() => resolveTarget(config, 'chat')).toThrow(/重复/)
    config.models = [config.models[0]!]
    config.providers[0]!.enabled = false
    expect(() => resolveTarget(config, 'chat')).toThrow(/已停用/)
  })

  it('模型信息带上上下文、输出上限和能力', () => {
    const config = sample()
    config.models[0] = {
      ...config.models[0]!,
      context_window: 200000,
      max_output_tokens: 8192,
      capabilities: ['text', 'image', 'reasoning'],
    }
    expect(resolveTarget(config, 'chat').info).toMatchObject({
      context_window: 200000,
      max_output_tokens: 8192,
      capabilities: ['text', 'image', 'reasoning'],
    })
  })
})

describe('allow_http：上游只能用 IP 时的口子', () => {
  const check = (url: string, allowHttp?: boolean) => {
    const issues: { level: string; path: string; message: string }[] = []
    checkBaseUrl(url, 'providers.0.base_url', issues as never, allowHttp === undefined ? {} : { allowHttp })
    return issues
  }

  it('默认拒绝 http', () => {
    const issues = check('http://1.2.3.4:8000/v1')
    expect(issues.some((i) => i.level === 'error' && i.message.includes('https'))).toBe(true)
  })

  it('打开后允许 http 的公网 IP（这正是本功能的用途）', () => {
    expect(check('http://1.2.3.4:8000/v1', true)).toEqual([])
  })

  it('打开后也允许 http 的内网地址（自建推理服务的正当场景）', () => {
    expect(check('http://192.168.1.10:8000/v1', true)).toEqual([])
    expect(check('http://localhost:8000/v1', true)).toEqual([])
  })

  it('不打开时仍然拒绝内网地址', () => {
    const issues = check('https://192.168.1.10/v1')
    expect(issues.some((i) => i.level === 'error')).toBe(true)
  })

  it('即使打开 allow_http，云元数据地址永远拒绝（含阿里云/GCP/NAT64/IPv6内嵌，P1-2）', () => {
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://169.254.169.254/v1',
      'http://100.100.100.200/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/v1',
      'http://[::ffff:100.100.100.200]/v1',
      'http://[64:ff9b::169.254.169.254]/v1',
      'http://[64:ff9b::100.100.100.200]/v1',
      'http://[::ffff:0:169.254.169.254]/v1',
      'http://[::169.254.169.254]/v1',
      'http://[2002:a9fe:a9fe::1]/v1',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/computeMetadata/v1/',
      'http://metadata.goog../computeMetadata/v1/',
      'http://[fd00:ec2::254]/v1',
      'https://169.254.169.254/v1',
    ]) {
      const issues = check(url, true)
      expect(issues.some((i) => i.level === 'error' && i.message.includes('元数据')), url).toBe(true)
    }
  })

  it('非 http/https 协议即使打开开关也拒绝（不能是 ftp: file: 之类）', () => {
    expect(check('ftp://example.com/v1', true).some((i) => i.level === 'error')).toBe(true)
    expect(check('file:///etc/passwd', true).some((i) => i.level === 'error')).toBe(true)
  })

  it('isMetadataHost 只认元数据/链路本地段，不误伤普通内网', () => {
    expect(isMetadataHost('169.254.169.254')).toBe(true)
    expect(isMetadataHost('169.254.1.1')).toBe(true)
    expect(isMetadataHost('100.100.100.200')).toBe(true)
    expect(isMetadataHost('[::ffff:100.100.100.200]')).toBe(true)
    expect(isMetadataHost('[64:ff9b::169.254.169.254]')).toBe(true)
    expect(isMetadataHost('metadata.google.internal')).toBe(true)
    expect(isMetadataHost('metadata.goog')).toBe(true)
    expect(isMetadataHost('metadata.goog..')).toBe(true)
    expect(isMetadataHost('100.100.100.201')).toBe(false)
    expect(isMetadataHost('192.168.1.1')).toBe(false)
    expect(isMetadataHost('10.0.0.5')).toBe(false)
    expect(isMetadataHost('[fd00:ec2::254]')).toBe(true)
    expect(isMetadataHost('[fd00::1]')).toBe(false)
    expect(isMetadataHost('[64:ff9b::8.8.8.8]')).toBe(false)
  })
})

describe('纯 IPv6 地址（不只是 isPrivateHost，要过完整 checkBaseUrl）', () => {
  const run = (url: string, allowHttp = false) => {
    const issues: { level: string; path: string; message: string }[] = []
    checkBaseUrl(url, 'providers.0.base_url', issues as never, { allowHttp })
    return issues
  }

  it('公网 IPv6 + https 通过（带端口也行）', () => {
    for (const url of [
      'https://[2606:4700::6810:85e5]/v1',
      'https://[2001:db8::1]/v1',
      'https://[2a01:4f8::1]:8000/v1',
    ]) {
      expect(run(url), url).toEqual([])
    }
  })

  it('公网 IPv6 + http 在 allow_http 下通过（上游是 IPv6 字面量时的唯一形态）', () => {
    for (const url of ['http://[2400:3200::1]:8080/v1', 'http://[2606:4700:4700::1111]/v1']) {
      expect(run(url, true), url).toEqual([])
    }
  })

  it('公网 IPv6 + http 在没打开 allow_http 时仍拒绝', () => {
    expect(run('http://[2400:3200::1]:8080/v1').some((i) => i.level === 'error')).toBe(true)
  })

  it('内网/回环/链路本地 IPv6 始终拒绝（即使开了 allow_http 的回环仍需元数据无关时也拒）', () => {
    for (const url of ['https://[::1]/v1', 'https://[fd00::1]/v1', 'https://[fe80::1]/v1']) {
      // 默认拒绝
      expect(run(url).some((i) => i.level === 'error'), url).toBe(true)
    }
  })

  it('IPv6 元数据/链路本地在 allow_http 下也拒绝', () => {
    for (const url of ['http://[fd00:ec2::254]/v1', 'http://[fe80::1]/v1', 'http://[::ffff:169.254.169.254]/v1']) {
      expect(run(url, true).some((i) => i.level === 'error' && i.message.includes('元数据')), url).toBe(true)
    }
  })
})

/**
 * P1-3 的入参校验：`reasoning_signatures` 是调用方原样回传的数据，
 * 形状明显不对时应该在发请求前报 bad_request，而不是静默丢掉或发出去吃上游 400。
 */
describe('reasoning_signatures 的形状校验', () => {
  const base = () => ({
    model: 'chat',
    messages: [
      { role: 'user' as const, content: 'x' },
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [{ id: 'c1', name: 't', arguments: '{}' }],
      },
    ],
  })

  it('合法的 thinking 签名通过', () => {
    expect(() => validateChatRequest({
      ...base(),
      messages: [
        { role: 'user', content: 'x' },
        {
          role: 'assistant',
          reasoning_signatures: [{ part_index: 0, block_type: 'thinking', thinking: '想', signature: 'sig' }],
          tool_calls: [{ id: 'c1', name: 't', arguments: '{}' }],
        },
      ],
    })).not.toThrow()
  })

  it('redacted_thinking 需要 data', () => {
    expect(() => validateChatRequest({
      ...base(),
      messages: [
        { role: 'user', content: 'x' },
        {
          role: 'assistant',
          reasoning_signatures: [{ part_index: 0, block_type: 'redacted_thinking' } as never],
          tool_calls: [{ id: 'c1', name: 't', arguments: '{}' }],
        },
      ],
    })).toThrow(/data 必填/)
  })

  it('block_type 必须是两种之一', () => {
    expect(() => validateChatRequest({
      ...base(),
      messages: [
        { role: 'user', content: 'x' },
        {
          role: 'assistant',
          reasoning_signatures: [{ part_index: 0, block_type: 'other', data: 'x' } as never],
          tool_calls: [{ id: 'c1', name: 't', arguments: '{}' }],
        },
      ],
    })).toThrow(/block_type/)
  })

  it('part_index 必须是非负整数', () => {
    expect(() => validateChatRequest({
      ...base(),
      messages: [
        { role: 'user', content: 'x' },
        {
          role: 'assistant',
          reasoning_signatures: [{ part_index: -1, block_type: 'thinking', thinking: '', signature: 's' }],
          tool_calls: [{ id: 'c1', name: 't', arguments: '{}' }],
        },
      ],
    })).toThrow(/part_index/)
  })
})

describe('多模态配置与 Workers AI 绑定（向后兼容 / 归一化 / 校验 / 解析）', () => {
  it('老 KV 配置（无 kind / 无 workers_ai_models / 无 default_*_model）零迁移兼容', () => {
    const legacyRaw = {
      schema_version: 1,
      version: 3,
      providers: [
        { id: 'openai', name: 'OpenAI', protocol: 'openai', base_url: 'https://api.openai.com/v1', api_key: 'sk-old', enabled: true },
      ],
      models: [{ alias: 'chat', provider: 'openai', model: 'gpt-4o', enabled: true }],
      default_model: 'chat',
      request_timeout_ms: 15000,
      max_retries: 1,
      updated_at: '2026-01-01T00:00:00.000Z',
    }
    const normalized = normalizeConfig(legacyRaw)
    expect(normalized.models[0]?.kind).toBeUndefined()
    expect(modelKindOf(normalized.models[0])).toBe('chat')
    expect(normalized.workers_ai_models).toBeUndefined()
    expect(normalized.default_image_model).toBeUndefined()
    expect(normalized.default_stt_model).toBeUndefined()
    expect(validateConfig(normalized).filter((i) => i.level === 'error')).toEqual([])
    expect(listModels(normalized)).toEqual([
      { alias: 'chat', provider: 'openai', model: 'gpt-4o', kind: 'chat', capabilities: ['text', 'tools', 'json'] },
    ])
  })

  it('normalizeConfig 与 toPublicConfig 往返保留 kind、各类默认别名与 workers_ai_models', () => {
    const raw = {
      version: 2,
      providers: [
        { id: 'p', name: 'P', protocol: 'openai', base_url: 'https://api.test/v1', api_key: 'sk-123', enabled: true },
      ],
      models: [
        { alias: 'chat', provider: 'p', model: 'gpt-4o', kind: 'chat', enabled: true },
        { alias: 'draw', provider: 'p', model: 'dall-e-3', kind: 'image', enabled: true },
        { alias: 'edit', provider: 'p', model: 'gpt-image-1', kind: 'image-edit', enabled: true },
        { alias: 'stt', provider: 'p', model: 'whisper-1', kind: 'stt', enabled: true },
        { alias: 'tts', provider: 'p', model: 'tts-1', kind: 'tts', enabled: true },
        { alias: 'bad-kind', provider: 'p', model: 'm', kind: 'video', enabled: true },
      ],
      default_model: 'chat',
      default_image_model: ' draw ',
      default_image_edit_model: 'edit',
      default_stt_model: 'stt',
      default_tts_model: 'tts',
      workers_ai_models: [
        { alias: ' cf-chat ', target: ' @cf/meta/llama ', kind: 'chat', label: 'Llama', capabilities: ['image', 'tools'], enabled: true },
        { alias: 'cf-img', target: '@cf/flux', kind: 'image', capabilities: ['image'], enabled: true },
      ],
    }

    const stored = normalizeConfig(raw)
    // chat 默认省略 kind，非 chat 与非法字符串保留给校验层
    expect(stored.models[0]?.kind).toBeUndefined()
    expect(stored.models[1]?.kind).toBe('image')
    expect(stored.models[5]?.kind).toBe('video')
    expect(stored.default_image_model).toBe('draw')
    expect(stored.default_image_edit_model).toBe('edit')
    expect(stored.default_stt_model).toBe('stt')
    expect(stored.default_tts_model).toBe('tts')
    expect(stored.workers_ai_models).toEqual([
      { alias: 'cf-chat', target: '@cf/meta/llama', kind: 'chat', label: 'Llama', capabilities: ['text', 'image', 'tools'], enabled: true },
      { alias: 'cf-img', target: '@cf/flux', kind: 'image', capabilities: ['image'], enabled: true },
    ])

    const pub = toPublicConfig(stored)
    expect('api_key' in pub.providers[0]!).toBe(false)
    expect(pub.providers[0]?.api_key_set).toBe(true)
    expect(pub.default_image_model).toBe('draw')
    expect(pub.default_image_edit_model).toBe('edit')
    expect(pub.default_stt_model).toBe('stt')
    expect(pub.default_tts_model).toBe('tts')
    expect(pub.workers_ai_models).toEqual(stored.workers_ai_models)
  })

  it('validateConfig：跨 models 与 workers_ai_models 校验全局别名唯一、非法 kind 与错配默认别名', () => {
    const cfg = sample()
    cfg.models.push(
      { alias: 'draw', provider: 'deepseek', model: 'dall-e-3', kind: 'image', enabled: true },
      { alias: 'bad-ext', provider: 'deepseek', model: 'm', kind: 'video' as never, enabled: true },
    )
    cfg.workers_ai_models = [
      { alias: 'chat', target: '@cf/meta/llama', kind: 'chat', enabled: true }, // 与外部 models[0] 撞名
      { alias: 'cf-bad', target: '@cf/x', kind: 'embedding' as never, enabled: true },
    ]
    cfg.default_model = 'draw' // image 不能当默认 chat
    cfg.default_image_model = 'chat' // chat 不能当默认 image
    cfg.default_stt_model = 'missing-stt'

    const errors = validateConfig(cfg).filter((i) => i.level === 'error')
    expect(errors).toContainEqual(expect.objectContaining({ path: 'workers_ai_models.0.alias' }))
    expect(errors).toContainEqual(expect.objectContaining({ path: 'models.2.kind' }))
    expect(errors).toContainEqual(expect.objectContaining({ path: 'workers_ai_models.1.kind' }))
    expect(errors).toContainEqual(expect.objectContaining({ path: 'default_model' }))
    expect(errors).toContainEqual(expect.objectContaining({ path: 'default_image_model' }))
    expect(errors).toContainEqual(expect.objectContaining({ path: 'default_stt_model' }))
  })

  it('validateConfig：Anthropic 四类多模态报 warn；Gemini 仅对 stt/tts 报 warn', () => {
    const cfg = createDefaultConfig()
    cfg.providers = [
      { id: 'ant', name: 'Anthropic', protocol: 'anthropic', base_url: 'https://api.anthropic.com/v1', api_key: 'sk-a', enabled: true },
      { id: 'gem', name: 'Gemini', protocol: 'gemini', base_url: 'https://generativelanguage.googleapis.com/v1beta', api_key: 'sk-g', enabled: true },
    ]
    cfg.models = [
      { alias: 'ant-chat', provider: 'ant', model: 'claude', enabled: true },
      { alias: 'ant-img', provider: 'ant', model: 'claude', kind: 'image', enabled: true },
      { alias: 'ant-tts', provider: 'ant', model: 'claude', kind: 'tts', enabled: true },
      { alias: 'gem-img', provider: 'gem', model: 'gemini-2.5-flash-image', kind: 'image', enabled: true },
      { alias: 'gem-edit', provider: 'gem', model: 'gemini-2.5-flash-image', kind: 'image-edit', enabled: true },
      { alias: 'gem-stt', provider: 'gem', model: 'gemini-2.5-flash', kind: 'stt', enabled: true },
      { alias: 'gem-tts', provider: 'gem', model: 'gemini-2.5-flash', kind: 'tts', enabled: true },
    ]
    cfg.default_model = 'ant-chat'

    const issues = validateConfig(cfg)
    expect(issues.filter((i) => i.level === 'error')).toEqual([])
    const kindWarns = issues.filter((i) => i.level === 'warn' && i.path.endsWith('.kind')).map((i) => i.path)
    expect(kindWarns).toEqual(['models.1.kind', 'models.2.kind', 'models.5.kind', 'models.6.kind'])
  })

  it('validateConfig：仅配置 Workers AI 绑定且无外部供应商时不误报「还没有供应商」或「没有可用的模型别名」', () => {
    const cfg = createDefaultConfig()
    cfg.providers = []
    cfg.models = []
    cfg.workers_ai_models = [
      { alias: 'cf-chat', target: '@cf/meta/llama-3.3-70b', kind: 'chat', enabled: true },
      { alias: 'cf-draw', target: '@cf/black-forest-labs/flux-1-schnell', kind: 'image', enabled: true },
    ]
    cfg.default_model = 'cf-chat'
    cfg.default_image_model = 'cf-draw'

    const issues = validateConfig(cfg)
    expect(issues).toEqual([])
  })

  it('resolveAnyTarget 与 listModels 按 kind / all / includeWorkersAI 精确过滤', () => {
    const cfg = sample()
    cfg.models.push(
      { alias: 'draw', provider: 'deepseek', model: 'dall-e-3', kind: 'image', enabled: true },
      { alias: 'disabled-tts', provider: 'deepseek', model: 'tts-1', kind: 'tts', enabled: false },
    )
    cfg.default_image_model = 'draw'
    cfg.workers_ai_models = [
      { alias: 'wai-chat', target: '@cf/meta/llama', kind: 'chat', enabled: true },
      { alias: 'wai-tts', target: '@cf/myshell-ai/melotts', kind: 'tts', enabled: true },
      { alias: 'wai-off', target: '@cf/off', kind: 'chat', enabled: false },
    ]
    cfg.default_tts_model = 'wai-tts'

    expect(listModels(cfg).map((m) => m.alias)).toEqual(['chat'])
    expect(listModels(cfg, { includeWorkersAI: true }).map((m) => m.alias)).toEqual(['chat', 'wai-chat'])
    expect(listModels(cfg, { kind: 'tts', includeWorkersAI: true }).map((m) => m.alias)).toEqual(['wai-tts'])
    expect(listModels(cfg, { all: true, includeWorkersAI: true }).map((m) => m.alias)).toEqual(['chat', 'draw', 'wai-chat', 'wai-tts'])

    expect(resolveAnyTarget(cfg, undefined, { kind: 'image' })).toMatchObject({ source: 'provider', info: { alias: 'draw', kind: 'image' } })
    expect(resolveAnyTarget(cfg, undefined, { kind: 'tts' })).toMatchObject({ source: 'workers-ai', info: { alias: 'wai-tts', kind: 'tts', source: 'workers-ai' } })
    expect(() => resolveAnyTarget(cfg, 'draw', { kind: 'chat' })).toThrow(/文生图/)
    expect(() => resolveAnyTarget(cfg, 'wai-off', { kind: 'chat' })).toThrow(/已停用/)
    // 旧导出 resolveTarget 遇到 Workers AI 别名给出明确 config 错误
    expect(() => resolveTarget(cfg, 'wai-chat')).toThrow(/Workers AI/)
  })

  it('SSRF/元数据校验对齐：192.0.0.192、裸 metadata/localdomain、64:ff9b:1::/48 与无方括号 IPv6（P2-7）', () => {
    // Oracle IMDS 与裸 metadata：即使开启 allowHttp 也必须拒绝
    for (const host of [
      '192.0.0.192',
      '[::ffff:192.0.0.192]',
      '::ffff:192.0.0.192',
      '[64:ff9b::192.0.0.192]',
      '64:ff9b::192.0.0.192',
      'metadata',
      'METADATA.',
      'fd00:ec2::254',
      'fe80::1',
      '::ffff:169.254.169.254',
      '64:ff9b:1:a9fe:a9fe::',
    ]) {
      expect(isMetadataHost(host), `isMetadataHost(${host})`).toBe(true)
    }
    expect(isMetadataHost('2606:4700::6810:85e5')).toBe(false)

    for (const url of [
      'http://192.0.0.192/opc/v2/instance/',
      'http://metadata/computeMetadata/v1/',
      'http://[::ffff:192.0.0.192]/v1',
    ]) {
      const issues: { level: string; message: string }[] = []
      checkBaseUrl(url, 'providers.0.base_url', issues as never, { allowHttp: true })
      expect(issues.some((i) => i.level === 'error' && i.message.includes('元数据')), url).toBe(true)
    }

    // 裸 localdomain、64:ff9b:1::/48（与 media.ts 对齐）及无方括号私网 IPv6
    for (const host of [
      'localdomain',
      'localdomain.',
      'metadata',
      '192.0.0.192',
      '[64:ff9b:1::8.8.8.8]',
      '64:ff9b:1::8.8.8.8',
      '::1',
      'fe80::1',
      'fec0::1',
      '[fec0::1]',
      'fedf::1',
      '[feff:ffff::1]',
      'fd00::1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isPrivateHost(host), `isPrivateHost(${host})`).toBe(true)
    }
    expect(isPrivateHost('2606:4700::6810:85e5')).toBe(false)
    expect(isPrivateHost('2001:4860:4860::8888')).toBe(false)
    expect(isPrivateHost('[64:ff9b::8.8.8.8]')).toBe(false)
  })

  it('保留供应商 ID workers-ai，禁止外部供应商冲突占用（P2-10）', () => {
    const cfg = sample()
    cfg.providers = [
      { id: 'workers-ai', name: 'Fake', protocol: 'openai', base_url: 'https://api.example.com/v1', api_key: 'sk-1', enabled: true },
    ]
    cfg.models = [{ alias: 'chat', provider: 'workers-ai', model: 'm', enabled: true }]
    const issues = validateConfig(cfg)
    expect(issues).toContainEqual(
      expect.objectContaining({ level: 'error', path: 'providers.0.id', message: expect.stringContaining('workers-ai') }),
    )
  })
})
