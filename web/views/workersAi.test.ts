import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkersAIStatusResponse } from '../../src/apiTypes.js'
import type { AppConfigDraft } from '../types.js'

const { mockState } = vi.hoisted(() => ({
  mockState: {
    config: {} as AppConfigDraft,
    saved: {} as AppConfigDraft,
    meta: null,
    busy: false,
    version: 1,
    updatedAt: '',
    issues: [],
    corrupt: false,
    activeTab: 'workers-ai',
  },
}))

vi.mock('../api.js', () => ({
  api: {
    workersAi: vi.fn(),
  },
  toast: vi.fn(async () => {}),
}))

vi.mock('../save.js', () => ({
  updateConfig: vi.fn(async (mutate: (config: AppConfigDraft) => void) => {
    mutate(mockState.config)
    return true
  }),
}))

vi.mock('../state.js', () => ({
  state: mockState,
  onSavedApplied: vi.fn(),
  subscribe: vi.fn(),
  emit: vi.fn(),
}))

import { api } from '../api.js'
import { updateConfig } from '../save.js'
import { renderWorkersAI, resetWorkersAIState } from './workersAi.js'

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function installedResponse(overrides: Partial<WorkersAIStatusResponse> = {}): WorkersAIStatusResponse {
  return {
    ok: true,
    installed: true,
    ready: true,
    status: {
      bound: true,
      enabled: true,
      allowArbitraryModels: true,
      defaultTimeoutMs: 15000,
      defaults: { chat: 'llama', image: 'flux', 'image-edit': 'inpaint', stt: 'whisper', tts: 'melotts', embedding: 'bge' },
      enabledCount: { chat: 2, image: 1, 'image-edit': 1, stt: 1, tts: 1, embedding: 1 },
      totalEnabled: 7,
    },
    models: [
      {
        alias: 'llama-vision',
        modelId: '@cf/meta/llama-3.2-11b-vision-instruct',
        category: 'chat',
        adapter: 'chat',
        label: 'Llama 3.2 Vision',
        capabilities: ['text', 'vision', 'tools'],
        isDefault: false,
        isPreset: true,
      },
      {
        alias: 'flux',
        modelId: '@cf/black-forest-labs/flux-1-schnell',
        category: 'image',
        adapter: 'image',
        label: 'FLUX.1 Schnell',
        capabilities: ['image'],
        isDefault: true,
        isPreset: true,
      },
      {
        alias: 'whisper',
        modelId: '@cf/openai/whisper-large-v3-turbo',
        category: 'stt',
        adapter: 'stt',
        label: 'Whisper Turbo',
        capabilities: ['audio'],
        isDefault: true,
        isPreset: true,
      },
      {
        alias: 'bge',
        modelId: '@cf/baai/bge-m3',
        category: 'embedding',
        adapter: 'embedding',
        label: 'BGE M3',
        capabilities: ['embedding'],
        isDefault: true,
        isPreset: true,
      },
    ],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetWorkersAIState()
  document.body.replaceChildren()
  mockState.config = {
    providers: [
      { id: 'p1', name: 'P1', protocol: 'openai', base_url: 'https://api.test/v1', enabled: true, api_key_set: true },
    ],
    models: [{ alias: 'flux', provider: 'p1', model: 'gpt-image-1', kind: 'image', enabled: true }],
    default_model: '',
    request_timeout_ms: 15000,
    max_retries: 1,
  }
  mockState.saved = structuredClone(mockState.config)
  mockState.busy = false
})

afterEach(() => {
  resetWorkersAIState()
  document.body.replaceChildren()
})

function mount(): { root: HTMLDivElement; rerender: () => void } {
  const root = document.createElement('div')
  document.body.append(root)
  const rerender = () => {
    root.replaceChildren()
    renderWorkersAI(root, rerender)
  }
  rerender()
  return { root, rerender }
}

describe('Workers AI 标签页', () => {
  it('未安装 workers-ai 时展示未连接状态，并仍可管理已保存绑定', async () => {
    mockState.config.workers_ai_models = [
      { alias: 'wai-chat', target: 'llama', kind: 'chat', label: 'Llama', enabled: true },
    ]
    mockState.config.default_model = 'wai-chat'
    vi.mocked(api.workersAi).mockResolvedValueOnce({
      ok: true,
      installed: false,
      ready: false,
      status: null,
      models: [],
    })

    const { root } = mount()
    await flush()

    expect(root.textContent).toContain('未连接')
    expect(root.textContent).toContain('未检测到已启用的 workers-ai 插件')
    expect(root.textContent).toContain('wai-chat')

    const unbind = [...root.querySelectorAll('button')].find((b) => b.textContent === '取消接入')!
    unbind.click()
    await flush()

    expect(updateConfig).toHaveBeenCalled()
    expect(mockState.config.workers_ai_models).toBeUndefined()
    expect(mockState.config.default_model).toBe('')
  })

  it('已安装时按分类展示模型、隐藏 embedding，一键接入时映射 vision -> image 并回填默认别名', async () => {
    vi.mocked(api.workersAi).mockResolvedValueOnce(installedResponse())

    const { root } = mount()
    await flush()

    expect(root.textContent).toContain('已就绪')
    expect(root.textContent).toContain('已绑定')
    expect(root.textContent).toContain('对话（Chat）')
    expect(root.textContent).toContain('文生图（Image）')
    expect(root.textContent).toContain('语音识别（STT）')
    // embedding 不出现在可接入行里
    expect(root.textContent).not.toContain('BGE M3')
    expect(root.textContent).not.toContain('@cf/baai/bge-m3')

    // flux 已被外部模型占用，自动推荐不冲突的 flux-2
    const rows = [...root.querySelectorAll('.wai-row')]
    const visionRow = rows.find((row) => row.textContent?.includes('Llama 3.2 Vision'))!
    const fluxRow = rows.find((row) => row.textContent?.includes('FLUX.1 Schnell'))!
    expect(fluxRow.querySelector<HTMLInputElement>('input.wai-alias-input')?.value).toBe('flux-2')

    // 点击接入视觉对话模型：vision 应映射为 image，并自动填为 default_model
    const bindVision = [...visionRow.querySelectorAll('button')].find((b) => b.textContent === '接入')!
    bindVision.click()
    await flush()

    expect(mockState.config.workers_ai_models).toEqual([
      expect.objectContaining({
        alias: 'llama-vision',
        target: 'llama-vision',
        kind: 'chat',
        capabilities: ['text', 'image', 'tools'],
        enabled: true,
      }),
    ])
    expect(mockState.config.default_model).toBe('llama-vision')
    expect(root.textContent).toContain('已接入：llama-vision')

    // 再点击接入文生图模型：不带 chat capabilities，且自动填为 default_image_model
    const fluxRowAfter = [...root.querySelectorAll('.wai-row')].find((row) => row.textContent?.includes('FLUX.1 Schnell'))!
    const bindFlux = [...fluxRowAfter.querySelectorAll('button')].find((b) => b.textContent === '接入')!
    bindFlux.click()
    await flush()

    const fluxBinding = mockState.config.workers_ai_models?.find((item) => item.alias === 'flux-2')
    expect(fluxBinding).toMatchObject({ alias: 'flux-2', target: 'flux', kind: 'image', enabled: true })
    expect(fluxBinding).not.toHaveProperty('capabilities')
    expect(mockState.config.default_image_model).toBe('flux-2')

    // 取消接入 flux-2 时清空 default_image_model
    const boundFluxRow = [...root.querySelectorAll('.wai-row')].find((row) => row.textContent?.includes('已接入：flux-2'))!
    const unbindFlux = [...boundFluxRow.querySelectorAll('button')].find((b) => b.textContent === '取消接入')!
    unbindFlux.click()
    await flush()

    expect(mockState.config.workers_ai_models?.some((item) => item.alias === 'flux-2')).toBe(false)
    expect(mockState.config.default_image_model).toBeUndefined()
  })

  it('未就绪时显示警告条，allowArbitraryModels=false 时隐藏自定义模型接入区', async () => {
    vi.mocked(api.workersAi).mockResolvedValueOnce(
      installedResponse({
        ready: false,
        status: {
          bound: false,
          enabled: true,
          allowArbitraryModels: false,
          defaultTimeoutMs: 15000,
          defaults: { chat: '', image: '', 'image-edit': '', stt: '', tts: '', embedding: '' },
          enabledCount: { chat: 0, image: 0, 'image-edit': 0, stt: 0, tts: 0, embedding: 0 },
          totalEnabled: 0,
        },
        models: [],
      }),
    )

    const { root } = mount()
    await flush()

    expect(root.textContent).toContain('未就绪')
    expect(root.textContent).toContain('未绑定')
    expect(root.textContent).toContain('这里只列出已在 Workers AI 插件页面启用的模型')
    expect(root.textContent).toContain('请先到 Workers AI 插件页启用并保存')
    expect(root.querySelector('.issue.warn')?.textContent).toContain('ctx.ai')
    expect(root.querySelector('details.advanced')).toBeNull()
  })

  it('切走顶层标签页卸载 DOM 后，在途 loadStatus 不触发过期 rerender；留在页内点击刷新仍正常重绘（P2-6）', async () => {
    type Deferred = { resolve: (v: WorkersAIStatusResponse) => void; reject: (e: unknown) => void }
    const deferreds: Deferred[] = []
    vi.mocked(api.workersAi).mockImplementation(
      () => new Promise((resolve, reject) => { deferreds.push({ resolve, reject }) }),
    )

    // 1. 首次加载在途时切走顶层标签页（容器从 DOM 卸载）
    const root1 = document.createElement('div')
    document.body.append(root1)
    const rerender1 = vi.fn()
    renderWorkersAI(root1, rerender1)
    expect(deferreds).toHaveLength(1)

    root1.remove()
    deferreds[0]!.resolve(installedResponse())
    await flush()
    expect(rerender1).not.toHaveBeenCalled()

    // 2. 切回 Workers AI 标签页并点击「刷新状态」：模拟 main.ts 每次 rerender 替换整个 .tab-content 容器
    let currentContainer = document.createElement('div')
    document.body.append(currentContainer)
    const mainLikeRerender = vi.fn(() => {
      currentContainer.remove()
      currentContainer = document.createElement('div')
      document.body.append(currentContainer)
      renderWorkersAI(currentContainer, mainLikeRerender)
    })
    renderWorkersAI(currentContainer, mainLikeRerender)
    expect(currentContainer.textContent).toContain('已就绪')

    const refreshBtn = [...currentContainer.querySelectorAll('button')].find((b) => b.textContent === '刷新状态')!
    refreshBtn.click()
    expect(deferreds).toHaveLength(2)
    // 点击刷新立即触发一次重绘进入「刷新中…」
    expect(mainLikeRerender).toHaveBeenCalledTimes(1)
    expect(currentContainer.textContent).toContain('刷新中…')

    // 留在当前页内完成刷新 -> 应再次触发 rerender 更新结果
    deferreds[1]!.resolve(installedResponse({ ready: false }))
    await flush()
    expect(mainLikeRerender).toHaveBeenCalledTimes(2)
    expect(currentContainer.textContent).toContain('未就绪')

    // 3. 再次点击刷新并在完成前卸载容器 -> 完成（或报错）后绝不再触发 rerender
    const refreshBtn2 = [...currentContainer.querySelectorAll('button')].find((b) => b.textContent === '刷新状态')!
    refreshBtn2.click()
    expect(deferreds).toHaveLength(3)
    expect(mainLikeRerender).toHaveBeenCalledTimes(3)
    currentContainer.remove()
    deferreds[2]!.reject(new Error('network gone'))
    await flush()
    expect(mainLikeRerender).toHaveBeenCalledTimes(3)
  })
})
