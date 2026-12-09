import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderSettings, resetSettingsDraft } from './settings.js'
import { state } from '../state.js'
import { updateConfig } from '../save.js'
import { clearPending } from '../pending.js'

vi.mock('../save.js', () => ({ updateConfig: vi.fn(async () => false) }))

beforeEach(() => {
  vi.mocked(updateConfig).mockReset().mockResolvedValue(false)
  document.body.replaceChildren()
  clearPending()
  resetSettingsDraft()
  state.config = {
    providers: [],
    models: [],
    default_model: '',
    request_timeout_ms: 15000,
    max_retries: 0,
  }
  state.saved = structuredClone(state.config)
  state.busy = false
})

afterEach(() => {
  resetSettingsDraft()
  clearPending()
  document.body.replaceChildren()
})

describe('默认设置的保存', () => {
  it('保存失败后即使页面重绘，输入和错误提示仍保留，允许再次保存', async () => {
    const root = document.createElement('div')
    document.body.append(root)
    const render = () => {
      root.replaceChildren()
      renderSettings(root, render)
    }
    render()

    const timeout = root.querySelector<HTMLInputElement>('input[type="number"]')!
    timeout.value = '20000'
    timeout.dispatchEvent(new Event('input'))
    vi.mocked(updateConfig).mockImplementationOnce(async () => {
      render()
      return false
    })
    const save = [...root.querySelectorAll('button')].find((el) => el.textContent === '保存设置')!
    save.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(root.querySelector('.form-error')?.textContent).toContain('修改已保留')
    expect(root.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('20000')
    expect([...root.querySelectorAll('button')].find((el) => el.textContent === '保存设置')?.disabled).toBe(false)
  })

  it('按模型类型列出外部与 Workers AI 别名，并保存多模态默认模型', async () => {
    state.config = {
      providers: [
        { id: 'p1', name: 'P1', protocol: 'openai', base_url: 'https://api.test/v1', enabled: true, api_key_set: true },
      ],
      models: [
        { alias: 'chat-ext', provider: 'p1', model: 'gpt-4o', enabled: true },
        { alias: 'img-ext', provider: 'p1', model: 'gpt-image-1', kind: 'image', enabled: true },
        { alias: 'stt-off', provider: 'p1', model: 'whisper-1', kind: 'stt', enabled: false },
      ],
      workers_ai_models: [
        { alias: 'wai-chat', target: 'llama', kind: 'chat', enabled: true },
        { alias: 'wai-edit', target: 'inpaint', kind: 'image-edit', enabled: true },
        { alias: 'wai-tts', target: 'melotts', kind: 'tts', enabled: true },
      ],
      default_model: 'chat-ext',
      request_timeout_ms: 15000,
      max_retries: 1,
    }
    state.saved = structuredClone(state.config)

    const root = document.createElement('div')
    document.body.append(root)
    renderSettings(root)

    const selectByLabel = (labelText: string): HTMLSelectElement => {
      const label = [...root.querySelectorAll('label')].find((el) => el.textContent === labelText)!
      return document.getElementById(label.getAttribute('for')!) as HTMLSelectElement
    }

    const chatSelect = selectByLabel('默认模型别名')
    expect([...chatSelect.options].map((o) => o.textContent)).toEqual([
      '（不设置，调用方必须传 model）',
      'chat-ext',
      'wai-chat（Workers AI）',
    ])

    const imgSelect = selectByLabel('默认文生图别名')
    const editSelect = selectByLabel('默认改图别名')
    const sttSelect = selectByLabel('默认语音识别别名')
    const ttsSelect = selectByLabel('默认语音合成别名')

    expect([...imgSelect.options].map((o) => o.value)).toEqual(['', 'img-ext'])
    expect([...editSelect.options].map((o) => o.textContent)).toContain('wai-edit（Workers AI）')
    expect([...sttSelect.options].map((o) => o.textContent)).toContain('stt-off（已停用）')
    expect([...ttsSelect.options].map((o) => o.textContent)).toContain('wai-tts（Workers AI）')

    imgSelect.value = 'img-ext'
    imgSelect.dispatchEvent(new Event('change'))
    editSelect.value = 'wai-edit'
    editSelect.dispatchEvent(new Event('change'))
    ttsSelect.value = 'wai-tts'
    ttsSelect.dispatchEvent(new Event('change'))

    vi.mocked(updateConfig).mockImplementationOnce(async (mutate) => {
      mutate(state.config!)
      return true
    })

    const save = [...root.querySelectorAll('button')].find((el) => el.textContent === '保存设置')!
    expect(save.disabled).toBe(false)
    save.click()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(state.config.default_image_model).toBe('img-ext')
    expect(state.config.default_image_edit_model).toBe('wai-edit')
    expect(state.config.default_stt_model).toBeUndefined()
    expect(state.config.default_tts_model).toBe('wai-tts')
  })
})
