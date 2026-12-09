import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderOverview } from './overview.js'
import { state } from '../state.js'
import { api, toast } from '../api.js'
import { showTestResult } from '../dialogs.js'

vi.mock('../api.js', () => ({
  api: {
    test: vi.fn(async () => ({ result: { provider: 'p', ok: true, latency_ms: 1 } })),
    testMedia: vi.fn(),
  },
  toast: vi.fn(),
}))
vi.mock('../dialogs.js', () => ({ showTestResult: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  document.body.replaceChildren()
  state.saved = {
    providers: [
      { id: 'p', name: 'Saved', protocol: 'openai', base_url: 'https://saved.example/v1', enabled: true, api_key_set: false },
    ],
    models: [],
    default_model: '',
    request_timeout_ms: 15000,
    max_retries: 0,
  }
  state.config = structuredClone(state.saved)
  state.busy = false
  state.issues = []
})

afterEach(() => {
  document.body.replaceChildren()
})

describe('概览页快速测试', () => {
  it('请求使用已保存配置，结果标明配置来源与接口地址', async () => {
    state.config!.providers[0]!.base_url = 'https://draft.example/v1'
    const root = document.createElement('div')
    document.body.append(root)
    renderOverview(root, vi.fn())

    const test = [...root.querySelectorAll('button')].find((el) => el.textContent === '测试已保存配置')!
    test.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(vi.mocked(api.test).mock.calls[0]?.[0].draft?.providers?.[0]?.base_url).toBe('https://saved.example/v1')
    expect(showTestResult).toHaveBeenCalledWith(expect.anything(), {
      source: '已保存配置',
      baseUrl: 'https://saved.example/v1',
    })
  })
})

describe('概览页多模态测试', () => {
  it('文生图测试渲染安全内联图片预览与元信息，拒绝非法 MIME', async () => {
    state.saved!.models = [
      { alias: 'draw', provider: 'p', model: 'gpt-image-1', kind: 'image', enabled: true },
    ]
    state.saved!.default_image_model = 'draw'
    state.config = structuredClone(state.saved)
    vi.mocked(api.testMedia).mockResolvedValueOnce({
      ok: true,
      kind: 'image',
      result: {
        base64: 'AAAA',
        contentType: 'image/png',
        byteSize: 123,
        images: [{ base64: 'AAAA', contentType: 'image/png', byteSize: 123 }],
        revised_prompt: 'an orange cat',
        alias: 'draw',
        provider: 'p',
        model: 'gpt-image-1',
        latency_ms: 210,
      },
    })

    const root = document.createElement('div')
    document.body.append(root)
    renderOverview(root, vi.fn())

    const promptInput = [...root.querySelectorAll('label')]
      .find((l) => l.textContent === '提示词')
      ?.getAttribute('for')
    const prompt = document.getElementById(promptInput!) as HTMLInputElement
    prompt.value = 'orange cat'
    const submit = [...root.querySelectorAll('button')].find((b) => b.textContent === '生成图片')!
    submit.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(api.testMedia).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'image', prompt: 'orange cat' }),
    )
    const img = root.querySelector<HTMLImageElement>('img.media-preview')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    expect(root.textContent).toContain('an orange cat')

    // 非法 MIME（如 text/html、image/svg+xml）与非法 Base64 字符不应渲染 <img>（P1-1）
    for (const bad of [
      { contentType: 'text/html', base64: 'PHNjcmlwdD4=' },
      { contentType: 'image/svg+xml', base64: 'PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+' },
      { contentType: 'image/png', base64: 'AAAA"><script>alert(1)</script>' },
    ]) {
      vi.mocked(api.testMedia).mockResolvedValueOnce({
        ok: true,
        kind: 'image',
        result: {
          base64: bad.base64,
          contentType: bad.contentType,
          byteSize: 10,
          images: [{ base64: bad.base64, contentType: bad.contentType, byteSize: 10 }],
          alias: 'draw',
          provider: 'p',
          model: 'gpt-image-1',
          latency_ms: 50,
        },
      })
      submit.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(root.querySelector('img.media-preview'), `${bad.contentType}`).toBeNull()
      expect(root.textContent).toContain('不支持预览')
    }

    // 白名单内的 image/avif 正常渲染预览
    vi.mocked(api.testMedia).mockResolvedValueOnce({
      ok: true,
      kind: 'image',
      result: {
        base64: 'AAAA',
        contentType: 'image/avif',
        byteSize: 12,
        images: [{ base64: 'AAAA', contentType: 'image/avif', byteSize: 12 }],
        alias: 'draw',
        provider: 'p',
        model: 'gpt-image-1',
        latency_ms: 40,
      },
    })
    submit.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(root.querySelector<HTMLImageElement>('img.media-preview')?.getAttribute('src')).toBe('data:image/avif;base64,AAAA')
  })

  it('语音合成测试渲染安全 audio 控件，语音识别纯文本展示不注入 HTML', async () => {
    state.saved!.workers_ai_models = [
      { alias: 'wai-tts', target: 'melotts', kind: 'tts', enabled: true },
      { alias: 'wai-stt', target: 'whisper', kind: 'stt', enabled: true },
    ]
    state.config = structuredClone(state.saved)
    vi.mocked(api.testMedia).mockResolvedValueOnce({
      ok: true,
      kind: 'tts',
      result: {
        base64: 'SUQz',
        contentType: 'audio/mpeg',
        byteSize: 2048,
        alias: 'wai-tts',
        provider: 'workers-ai',
        model: '@cf/myshell-ai/melotts',
        latency_ms: 180,
      },
    })

    const root = document.createElement('div')
    document.body.append(root)
    renderOverview(root, vi.fn())

    const ttsBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === '语音合成')!
    ttsBtn.click()
    const textLabel = [...root.querySelectorAll('label')].find((l) => l.textContent === '合成文本')!
    const textInput = document.getElementById(textLabel.getAttribute('for')!) as HTMLInputElement
    textInput.value = '你好世界'
    const speakBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === '生成语音')!
    speakBtn.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const audio = root.querySelector<HTMLAudioElement>('audio.media-audio')
    expect(audio).not.toBeNull()
    expect(audio?.getAttribute('src')).toBe('data:audio/mpeg;base64,SUQz')
    expect(audio?.hasAttribute('controls')).toBe(true)

    // 非白名单音频 MIME 或非法 Base64 不应渲染 <audio>（P1-1）
    for (const bad of [
      { contentType: 'audio/x-evil', base64: 'SUQz' },
      { contentType: 'audio/mpeg', base64: 'SUQz" onerror="alert(1)' },
    ]) {
      vi.mocked(api.testMedia).mockResolvedValueOnce({
        ok: true,
        kind: 'tts',
        result: {
          base64: bad.base64,
          contentType: bad.contentType,
          byteSize: 10,
          alias: 'wai-tts',
          provider: 'workers-ai',
          model: '@cf/myshell-ai/melotts',
          latency_ms: 30,
        },
      })
      speakBtn.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(root.querySelector('audio.media-audio'), bad.contentType).toBeNull()
      expect(root.textContent).toContain('不支持预览')
    }

    // 切换到语音识别：验证纯文本渲染，不会执行或注入 HTML 标签
    vi.mocked(api.testMedia).mockResolvedValueOnce({
      ok: true,
      kind: 'stt',
      result: {
        text: '<img src=x onerror=alert(1)> 你好',
        language: 'zh',
        alias: 'wai-stt',
        provider: 'workers-ai',
        model: '@cf/openai/whisper-large-v3-turbo',
        latency_ms: 150,
      },
    })
    const sttBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === '语音识别')!
    sttBtn.click()
    const urlLabel = [...root.querySelectorAll('label')].find((l) => l.textContent === '或音频 HTTPS 地址')!
    const urlInput = document.getElementById(urlLabel.getAttribute('for')!) as HTMLInputElement
    urlInput.value = 'https://example.com/a.mp3'
    const runStt = [...root.querySelectorAll('button')].find((b) => b.textContent === '开始识别')!
    runStt.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(root.querySelector('img')).toBeNull()
    expect(root.querySelector('pre')?.textContent).toBe('<img src=x onerror=alert(1)> 你好')
  })

  it('预览归一化 MIME 参数、允许 image/jpg 与含空白 Base64，仍严格拦截带参数的 image/svg+xml（P1-11）', async () => {
    state.saved!.models = [
      { alias: 'draw', provider: 'p', model: 'gpt-image-1', kind: 'image', enabled: true },
      { alias: 'tts', provider: 'p', model: 'tts-1', kind: 'tts', enabled: true },
    ]
    state.saved!.default_image_model = 'draw'
    state.saved!.default_tts_model = 'tts'
    state.config = structuredClone(state.saved)

    const root = document.createElement('div')
    document.body.append(root)
    renderOverview(root, vi.fn())

    const promptId = [...root.querySelectorAll('label')].find((l) => l.textContent === '提示词')!.getAttribute('for')!
    const prompt = document.getElementById(promptId) as HTMLInputElement
    prompt.value = 'test'
    const submit = [...root.querySelectorAll('button')].find((b) => b.textContent === '生成图片')!

    // 1. 带参数 MIME + 含换行空格的 Base64
    vi.mocked(api.testMedia).mockResolvedValueOnce({
      ok: true,
      kind: 'image',
      result: {
        base64: ' AA\nAA \r\n',
        contentType: 'image/png; charset=binary',
        byteSize: 4,
        images: [
          { base64: ' AA\nAA \r\n', contentType: 'image/png; charset=binary', byteSize: 4 },
          { base64: ' BB\tBB ', contentType: 'IMAGE/JPG; foo=bar', byteSize: 4 },
        ],
        alias: 'draw',
        provider: 'p',
        model: 'gpt-image-1',
        latency_ms: 20,
      },
    })
    submit.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const imgs = [...root.querySelectorAll<HTMLImageElement>('img.media-preview')]
    expect(imgs).toHaveLength(2)
    expect(imgs[0]?.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    expect(imgs[1]?.getAttribute('src')).toBe('data:image/jpg;base64,BBBB')

    // 2. image/svg+xml 带参数仍然严格拦截
    vi.mocked(api.testMedia).mockResolvedValueOnce({
      ok: true,
      kind: 'image',
      result: {
        base64: 'PHN2Zz48L3N2Zz4=',
        contentType: 'image/svg+xml; charset=utf-8',
        byteSize: 11,
        images: [{ base64: 'PHN2Zz48L3N2Zz4=', contentType: 'image/svg+xml; charset=utf-8', byteSize: 11 }],
        alias: 'draw',
        provider: 'p',
        model: 'gpt-image-1',
        latency_ms: 15,
      },
    })
    submit.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(root.querySelector('img.media-preview')).toBeNull()
    expect(root.textContent).toContain('不支持预览')

    // 3. 音频带参数 MIME + 含空白 Base64
    const ttsBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === '语音合成')!
    ttsBtn.click()
    const textId = [...root.querySelectorAll('label')].find((l) => l.textContent === '合成文本')!.getAttribute('for')!
    ;(document.getElementById(textId) as HTMLInputElement).value = 'hi'
    const speakBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === '生成语音')!
    vi.mocked(api.testMedia).mockResolvedValueOnce({
      ok: true,
      kind: 'tts',
      result: {
        base64: ' SU\nQz ',
        contentType: 'audio/ogg; codecs=opus',
        byteSize: 3,
        alias: 'tts',
        provider: 'p',
        model: 'tts-1',
        latency_ms: 25,
      },
    })
    speakBtn.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(root.querySelector<HTMLAudioElement>('audio.media-audio')?.getAttribute('src')).toBe('data:audio/ogg;base64,SUQz')
  })

  it('多模态测试切换页签后丢弃过期在途请求的结果与报错，不污染新页签（P2-12）', async () => {
    state.saved!.models = [
      { alias: 'draw', provider: 'p', model: 'gpt-image-1', kind: 'image', enabled: true },
      { alias: 'tts', provider: 'p', model: 'tts-1', kind: 'tts', enabled: true },
    ]
    state.config = structuredClone(state.saved)

    type Deferred = { resolve: (value: any) => void; reject: (err: unknown) => void }
    const deferreds: Deferred[] = []
    vi.mocked(api.testMedia).mockImplementation(
      () => new Promise((resolve, reject) => { deferreds.push({ resolve, reject }) }),
    )

    const root = document.createElement('div')
    document.body.append(root)
    renderOverview(root, vi.fn())

    // 发起文生图请求（挂起中）
    const promptId = [...root.querySelectorAll('label')].find((l) => l.textContent === '提示词')!.getAttribute('for')!
    ;(document.getElementById(promptId) as HTMLInputElement).value = 'slow cat'
    const genBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === '生成图片')!
    genBtn.click()
    expect(deferreds).toHaveLength(1)

    // 切到语音合成页签，再让旧文生图请求成功返回
    const ttsTab = [...root.querySelectorAll('button')].find((b) => b.textContent === '语音合成')!
    ttsTab.click()
    deferreds[0]!.resolve({
      ok: true,
      kind: 'image',
      result: {
        base64: 'AAAA',
        contentType: 'image/png',
        byteSize: 4,
        images: [{ base64: 'AAAA', contentType: 'image/png', byteSize: 4 }],
        alias: 'draw',
        provider: 'p',
        model: 'gpt-image-1',
        latency_ms: 100,
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(root.querySelector('img.media-preview')).toBeNull()

    // 在语音合成页签发起挂起请求，切换到语音识别后让旧请求 reject -> 不应渲染报错也不弹 toast
    const textId = [...root.querySelectorAll('label')].find((l) => l.textContent === '合成文本')!.getAttribute('for')!
    ;(document.getElementById(textId) as HTMLInputElement).value = 'hello'
    const speakBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === '生成语音')!
    speakBtn.click()
    expect(deferreds).toHaveLength(2)

    const sttTab = [...root.querySelectorAll('button')].find((b) => b.textContent === '语音识别')!
    sttTab.click()
    deferreds[1]!.reject(new Error('stale tts failure'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(root.querySelector('.issue.error')).toBeNull()
    expect(toast).not.toHaveBeenCalled()
  })

  it('切换顶层标签页卸载概览 DOM 后，在途多模态与快速测试不再弹过期 toast 或改写已卸载节点（P2-6）', async () => {
    state.saved!.models = [
      { alias: 'draw', provider: 'p', model: 'gpt-image-1', kind: 'image', enabled: true },
      { alias: 'edit', provider: 'p', model: 'gpt-image-1', kind: 'image-edit', enabled: true },
      { alias: 'stt', provider: 'p', model: 'whisper-1', kind: 'stt', enabled: true },
      { alias: 'tts', provider: 'p', model: 'tts-1', kind: 'tts', enabled: true },
    ]
    state.config = structuredClone(state.saved)

    type Deferred = { resolve: (value: any) => void; reject: (err: unknown) => void }

    const scenarios: Array<{
      name: string
      setup: (root: HTMLElement) => void
      settle: (d: Deferred) => void
    }> = [
      {
        name: 'image reject',
        setup: (root) => {
          const promptId = [...root.querySelectorAll('label')].find((l) => l.textContent === '提示词')!.getAttribute('for')!
          ;(document.getElementById(promptId) as HTMLInputElement).value = 'cat'
          ;[...root.querySelectorAll('button')].find((b) => b.textContent === '生成图片')!.click()
        },
        settle: (d) => d.reject(new Error('stale image err')),
      },
      {
        name: 'image-edit reject',
        setup: (root) => {
          ;[...root.querySelectorAll('button')].find((b) => b.textContent === '改图')!.click()
          const promptId = [...root.querySelectorAll('label')].find((l) => l.textContent === '改图提示词')!.getAttribute('for')!
          const urlId = [...root.querySelectorAll('label')].find((l) => l.textContent === '或源图片 HTTPS 地址')!.getAttribute('for')!
          ;(document.getElementById(promptId) as HTMLInputElement).value = 'snow'
          ;(document.getElementById(urlId) as HTMLInputElement).value = 'https://example.com/a.png'
          ;[...root.querySelectorAll('button')].find((b) => b.textContent === '执行改图')!.click()
        },
        settle: (d) => d.reject(new Error('stale edit err')),
      },
      {
        name: 'stt reject',
        setup: (root) => {
          ;[...root.querySelectorAll('button')].find((b) => b.textContent === '语音识别')!.click()
          const urlId = [...root.querySelectorAll('label')].find((l) => l.textContent === '或音频 HTTPS 地址')!.getAttribute('for')!
          ;(document.getElementById(urlId) as HTMLInputElement).value = 'https://example.com/a.mp3'
          ;[...root.querySelectorAll('button')].find((b) => b.textContent === '开始识别')!.click()
        },
        settle: (d) => d.reject(new Error('stale stt err')),
      },
      {
        name: 'tts reject',
        setup: (root) => {
          ;[...root.querySelectorAll('button')].find((b) => b.textContent === '语音合成')!.click()
          const textId = [...root.querySelectorAll('label')].find((l) => l.textContent === '合成文本')!.getAttribute('for')!
          ;(document.getElementById(textId) as HTMLInputElement).value = 'hi'
          ;[...root.querySelectorAll('button')].find((b) => b.textContent === '生成语音')!.click()
        },
        settle: (d) => d.reject(new Error('stale tts err')),
      },
      {
        name: 'image resolve',
        setup: (root) => {
          const promptId = [...root.querySelectorAll('label')].find((l) => l.textContent === '提示词')!.getAttribute('for')!
          ;(document.getElementById(promptId) as HTMLInputElement).value = 'cat'
          ;[...root.querySelectorAll('button')].find((b) => b.textContent === '生成图片')!.click()
        },
        settle: (d) =>
          d.resolve({
            ok: true,
            kind: 'image',
            result: {
              base64: 'AAAA',
              contentType: 'image/png',
              byteSize: 4,
              images: [{ base64: 'AAAA', contentType: 'image/png', byteSize: 4 }],
              alias: 'draw',
              provider: 'p',
              model: 'gpt-image-1',
              latency_ms: 20,
            },
          }),
      },
    ]

    for (const scenario of scenarios) {
      vi.clearAllMocks()
      let deferred!: Deferred
      vi.mocked(api.testMedia).mockImplementationOnce(
        () => new Promise((resolve, reject) => { deferred = { resolve, reject } }),
      )
      const root = document.createElement('div')
      document.body.append(root)
      renderOverview(root, vi.fn())
      scenario.setup(root)
      // 模拟切走顶层标签页：整个视图容器从文档卸载
      root.remove()
      scenario.settle(deferred)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(toast, scenario.name).not.toHaveBeenCalled()
      expect(root.querySelector('.issue.error'), scenario.name).toBeNull()
      expect(root.querySelector('img.media-preview'), scenario.name).toBeNull()
    }

    // 快速测试同样在卸载后不弹结果框与错误 toast
    vi.clearAllMocks()
    let quickDeferred!: Deferred
    vi.mocked(api.test).mockImplementationOnce(
      () => new Promise((resolve, reject) => { quickDeferred = { resolve, reject } }),
    )
    const root2 = document.createElement('div')
    document.body.append(root2)
    renderOverview(root2, vi.fn())
    ;[...root2.querySelectorAll('button')].find((b) => b.textContent === '测试已保存配置')!.click()
    root2.remove()
    quickDeferred.reject(new Error('stale quick test'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(toast).not.toHaveBeenCalled()
    expect(showTestResult).not.toHaveBeenCalled()
  })

  it('改图测试区下拉包含兼任改图的外部文生图模型，并准确展示默认回退标签（P1-4）', async () => {
    state.saved = {
      providers: [
        { id: 'oai', name: 'OpenAI', protocol: 'openai', base_url: 'https://oai.test/v1', enabled: true, api_key_set: true },
        { id: 'resp', name: 'OpenAI Responses', protocol: 'openai-responses', base_url: 'https://resp.test/v1', enabled: true, api_key_set: true },
        { id: 'gem', name: 'Gemini', protocol: 'gemini', base_url: 'https://gem.test/v1beta', enabled: true, api_key_set: true },
        { id: 'ant', name: 'Anthropic', protocol: 'anthropic', base_url: 'https://ant.test/v1', enabled: true, api_key_set: true },
        { id: 'off-prov', name: 'Off', protocol: 'openai', base_url: 'https://off.test/v1', enabled: false, api_key_set: true },
      ],
      models: [
        { alias: 'chat', provider: 'oai', model: 'gpt-4o', enabled: true },
        { alias: 'explicit-edit', provider: 'oai', model: 'gpt-image-1', kind: 'image-edit', enabled: true },
        { alias: 'gpt-img', provider: 'oai', model: 'gpt-image-1', kind: 'image', enabled: true },
        { alias: 'resp-img', provider: 'resp', model: 'gpt-image-1', kind: 'image', enabled: true },
        { alias: 'gem-img', provider: 'gem', model: 'gemini-2.5-flash-image', kind: 'image', enabled: true },
        { alias: 'imagen', provider: 'gem', model: 'imagen-3.0-generate-002', kind: 'image', enabled: true },
        { alias: 'imagen-prefixed', provider: 'gem', model: 'models/imagen-4.0-generate-001', kind: 'image', enabled: true },
        { alias: 'ant-img', provider: 'ant', model: 'claude-3-7-sonnet', kind: 'image', enabled: true },
        { alias: 'disabled-img', provider: 'oai', model: 'gpt-image-1', kind: 'image', enabled: false },
        { alias: 'disabled-prov-img', provider: 'off-prov', model: 'gpt-image-1', kind: 'image', enabled: true },
      ],
      workers_ai_models: [
        { alias: 'wai-img', target: 'flux', kind: 'image', enabled: true },
        { alias: 'wai-edit', target: 'inpaint', kind: 'image-edit', enabled: true },
      ],
      default_model: 'chat',
      default_image_model: 'gpt-img',
      request_timeout_ms: 15000,
      max_retries: 0,
    }
    state.config = structuredClone(state.saved)

    const getEditSelect = (root: HTMLElement): HTMLSelectElement => {
      ;[...root.querySelectorAll('button')].find((b) => b.textContent === '改图')!.click()
      const label = [...root.querySelectorAll('label')].find((l) => l.textContent === '目标别名')!
      return document.getElementById(label.getAttribute('for')!) as HTMLSelectElement
    }

    // 1. default_image_edit_model 为空且 default_image_model 为兼任改图模型 -> 展示复用默认文生图，并列出兼任改图选项
    const root1 = document.createElement('div')
    document.body.append(root1)
    renderOverview(root1, vi.fn())
    const select1 = getEditSelect(root1)
    expect([...select1.options].map((o) => ({ value: o.value, text: o.textContent }))).toEqual([
      { value: '', text: '默认改图模型（复用默认文生图：gpt-img）' },
      { value: 'explicit-edit', text: 'explicit-edit' },
      { value: 'gpt-img', text: 'gpt-img（兼任改图）' },
      { value: 'resp-img', text: 'resp-img（兼任改图）' },
      { value: 'gem-img', text: 'gem-img（兼任改图）' },
      { value: 'wai-edit', text: 'wai-edit（Workers AI）' },
    ])

    // 选中兼任改图模型提交，携带对应 alias
    vi.mocked(api.testMedia).mockResolvedValueOnce({
      ok: true,
      kind: 'image-edit',
      result: {
        base64: 'AAAA',
        contentType: 'image/png',
        byteSize: 4,
        images: [{ base64: 'AAAA', contentType: 'image/png', byteSize: 4 }],
        alias: 'gem-img',
        provider: 'gem',
        model: 'gemini-2.5-flash-image',
        latency_ms: 35,
      },
    })
    select1.value = 'gem-img'
    const promptId = [...root1.querySelectorAll('label')].find((l) => l.textContent === '改图提示词')!.getAttribute('for')!
    const urlId = [...root1.querySelectorAll('label')].find((l) => l.textContent === '或源图片 HTTPS 地址')!.getAttribute('for')!
    ;(document.getElementById(promptId) as HTMLInputElement).value = '加彩虹'
    ;(document.getElementById(urlId) as HTMLInputElement).value = 'https://example.com/in.png'
    ;[...root1.querySelectorAll('button')].find((b) => b.textContent === '执行改图')!.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(api.testMedia).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'image-edit', alias: 'gem-img', prompt: '加彩虹', image: 'https://example.com/in.png' }),
    )
    root1.remove()

    // 2. default_image_edit_model 为空但 default_image_model 指向 imagen / anthropic / workers-ai -> 保持普通默认标签
    for (const nonDualDefault of ['imagen', 'ant-img', 'wai-img', 'disabled-img', 'disabled-prov-img']) {
      state.saved!.default_image_model = nonDualDefault
      delete state.saved!.default_image_edit_model
      const root = document.createElement('div')
      document.body.append(root)
      renderOverview(root, vi.fn())
      const sel = getEditSelect(root)
      expect(sel.options[0]?.textContent, nonDualDefault).toBe('（使用默认模型）')
      root.remove()
    }

    // 3. 显式配置了 default_image_edit_model 时，优先展示显式默认改图模型
    state.saved!.default_image_model = 'gpt-img'
    state.saved!.default_image_edit_model = 'explicit-edit'
    const root3 = document.createElement('div')
    document.body.append(root3)
    renderOverview(root3, vi.fn())
    const select3 = getEditSelect(root3)
    expect(select3.options[0]?.textContent).toBe('（使用默认模型：explicit-edit）')
    root3.remove()
  })
})
