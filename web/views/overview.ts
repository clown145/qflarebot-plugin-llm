import type { ImageGenResult, ModelKind, SpeakResult, TranscribeResult } from '../../src/contract.js'
import { defaultFieldForKind, modelKindOf } from '../../src/config/types.js'
import { api, toast } from '../api.js'
import { showTestResult } from '../dialogs.js'
import { clear, field, fieldError, formatTime, h } from '../dom.js'
import { state } from '../state.js'
import type { AppConfigDraft, Tab } from '../types.js'
import { dualPurposeImageEditFallback, isDualPurposeImageModel, toInput } from '../types.js'

type MediaMode = Exclude<ModelKind, 'chat'>

const MEDIA_MODES: ReadonlyArray<{ id: MediaMode; label: string }> = [
  { id: 'image', label: '文生图' },
  { id: 'image-edit', label: '改图' },
  { id: 'stt', label: '语音识别' },
  { id: 'tts', label: '语音合成' },
]

const MAX_MEDIA_BYTES = 6 * 1024 * 1024
/** 仅允许光栅图片 MIME，禁止 image/svg+xml 等可携带脚本的矢量格式 */
const SAFE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
])
const SAFE_AUDIO_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/ogg',
  'audio/opus',
  'audio/flac',
  'audio/x-flac',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/webm',
])
const SAFE_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

function normalizeMime(raw: string | undefined): string {
  return (raw ?? '').split(';')[0]!.trim().toLowerCase()
}

function normalizeBase64(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, '') : ''
}

function stat(label: string, value: string): HTMLElement {
  return h('div', {}, h('div', { class: 'small muted', text: label }), h('div', { class: 'value mono', text: value }))
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function readFileAsDataUrl(file: File): Promise<string> {
  const limit = state.meta?.limits.media_max_bytes ?? MAX_MEDIA_BYTES
  if (file.size > limit) {
    return Promise.reject(new Error(`文件大小超过 ${Math.round(limit / (1024 * 1024))} MiB 上限`))
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error('读取文件失败'))
    }
    reader.onerror = () => reject(new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

function testOptions(): HTMLSelectElement {
  const select = h('select')
  select.append(h('option', { value: '', text: '默认模型' }))
  const aliases = h('optgroup', { attrs: { label: '模型别名' } })
  for (const model of state.saved?.models ?? []) {
    if (modelKindOf(model) !== 'chat') continue
    aliases.append(h('option', { value: `alias:${model.alias}`, text: model.alias || '(未命名)' }))
  }
  if (aliases.childElementCount) select.append(aliases)
  const waiAliases = h('optgroup', { attrs: { label: 'Workers AI 对话别名' } })
  for (const binding of state.saved?.workers_ai_models ?? []) {
    if (modelKindOf(binding) !== 'chat') continue
    waiAliases.append(h('option', { value: `alias:${binding.alias}`, text: `${binding.alias}（Workers AI）` }))
  }
  if (waiAliases.childElementCount) select.append(waiAliases)
  const providers = h('optgroup', { attrs: { label: '供应商（第一个可用模型）' } })
  for (const provider of state.saved?.providers ?? []) {
    providers.append(h('option', { value: `provider:${provider.id}`, text: provider.name || provider.id }))
  }
  if (providers.childElementCount) select.append(providers)
  return select
}

function mediaAliasSelect(config: AppConfigDraft, mode: MediaMode): HTMLSelectElement {
  const select = h('select')
  const defaultAlias = (config[defaultFieldForKind(mode)] ?? '').trim()
  const fallbackAlias = mode === 'image-edit' && !defaultAlias ? dualPurposeImageEditFallback(config) : ''
  const defaultLabel = defaultAlias
    ? `（使用默认模型：${defaultAlias}）`
    : fallbackAlias
      ? `默认改图模型（复用默认文生图：${fallbackAlias}）`
      : '（使用默认模型）'
  select.append(
    h('option', {
      value: '',
      text: defaultLabel,
    }),
  )
  const seenAliases = new Set<string>()
  for (const model of config.models) {
    if (modelKindOf(model) !== mode) continue
    seenAliases.add(model.alias)
    select.append(
      h('option', {
        value: model.alias,
        text: model.enabled ? model.alias : `${model.alias}（已停用）`,
      }),
    )
  }
  if (mode === 'image-edit') {
    for (const model of config.models) {
      if (seenAliases.has(model.alias)) continue
      if (!isDualPurposeImageModel(model, config.providers)) continue
      seenAliases.add(model.alias)
      select.append(
        h('option', {
          value: model.alias,
          text: `${model.alias}（兼任改图）`,
        }),
      )
    }
  }
  for (const binding of config.workers_ai_models ?? []) {
    if (modelKindOf(binding) !== mode) continue
    const suffix = binding.enabled ? '（Workers AI）' : '（Workers AI）（已停用）'
    select.append(h('option', { value: binding.alias, text: `${binding.alias}${suffix}` }))
  }
  return select
}

function renderImageResult(box: HTMLElement, res: ImageGenResult): void {
  clear(box)
  const meta = h(
    'div',
    { class: 'media-meta' },
    h('span', { class: 'mono', text: `别名：${res.alias}` }),
    h('span', { class: 'mono', text: `来源：${res.provider}` }),
    h('span', { class: 'mono', text: `模型：${res.model}` }),
    h('span', { text: `耗时：${res.latency_ms} ms` }),
    h('span', { text: `大小：${formatBytes(res.byteSize)}` }),
  )
  const wrap = h('div', { class: 'media-result' }, meta)

  const items = res.images?.length ? res.images : [{ base64: res.base64, contentType: res.contentType, byteSize: res.byteSize }]
  for (const item of items) {
    const mime = normalizeMime(item.contentType)
    const base64 = normalizeBase64(item.base64)
    if (SAFE_IMAGE_MIMES.has(mime) && SAFE_BASE64.test(base64)) {
      wrap.append(
        h('img', {
          class: 'media-preview',
          attrs: { src: `data:${mime};base64,${base64}`, alt: '生成结果' },
        }),
      )
    } else {
      wrap.append(h('div', { class: 'issue warn', text: `返回的图片 MIME 类型或数据不支持预览：${mime || '未知'}` }))
    }
  }
  if (res.revised_prompt) {
    wrap.append(h('p', { class: 'small muted', text: `修订提示词：${res.revised_prompt}` }))
  }
  if (res.text) {
    wrap.append(h('p', { class: 'small muted', text: `说明：${res.text}` }))
  }
  box.append(wrap)
}

function renderTranscribeResult(box: HTMLElement, res: TranscribeResult): void {
  clear(box)
  const meta = h(
    'div',
    { class: 'media-meta' },
    h('span', { class: 'mono', text: `别名：${res.alias}` }),
    h('span', { class: 'mono', text: `来源：${res.provider}` }),
    h('span', { class: 'mono', text: `模型：${res.model}` }),
    res.language ? h('span', { text: `语言：${res.language}` }) : null,
    res.duration !== undefined ? h('span', { text: `时长：${res.duration.toFixed(1)} s` }) : null,
    h('span', { text: `耗时：${res.latency_ms} ms` }),
  )
  box.append(
    h(
      'div',
      { class: 'media-result' },
      meta,
      h('pre', { text: res.text || '（识别结果为空）' }),
    ),
  )
}

function renderSpeakResult(box: HTMLElement, res: SpeakResult): void {
  clear(box)
  const meta = h(
    'div',
    { class: 'media-meta' },
    h('span', { class: 'mono', text: `别名：${res.alias}` }),
    h('span', { class: 'mono', text: `来源：${res.provider}` }),
    h('span', { class: 'mono', text: `模型：${res.model}` }),
    h('span', { text: `格式：${res.contentType}` }),
    h('span', { text: `大小：${formatBytes(res.byteSize)}` }),
    h('span', { text: `耗时：${res.latency_ms} ms` }),
  )
  const wrap = h('div', { class: 'media-result' }, meta)
  const mime = normalizeMime(res.contentType)
  const base64 = normalizeBase64(res.base64)
  if (SAFE_AUDIO_MIMES.has(mime) && SAFE_BASE64.test(base64)) {
    wrap.append(
      h('audio', {
        class: 'media-audio',
        attrs: { controls: '', src: `data:${mime};base64,${base64}` },
      }),
    )
  } else {
    wrap.append(h('div', { class: 'issue warn', text: `返回的音频 MIME 类型或数据不支持预览：${mime || '未知'}` }))
  }
  box.append(wrap)
}

function buildMultimodalTesterCard(config: AppConfigDraft): HTMLElement {
  let mode: MediaMode = 'image'
  let requestSeq = 0
  const modeBar = h('div', { class: 'segmented mode-bar', attrs: { role: 'group', 'aria-label': '多模态测试类型' } })
  const formHost = h('div', { style: 'margin-top:12px' })
  const resultHost = h('div')

  const renderModeButtons = () => {
    clear(modeBar)
    for (const item of MEDIA_MODES) {
      const btn = h('button', {
        class: `segment${mode === item.id ? ' active' : ''}`,
        type: 'button',
        text: item.label,
        aria: { pressed: String(mode === item.id) },
      })
      btn.addEventListener('click', () => {
        if (mode === item.id) return
        mode = item.id
        renderModeButtons()
        renderForm()
      })
      modeBar.append(btn)
    }
  }

  const showError = async (err: unknown) => {
    if (!resultHost.isConnected) return
    const message = err instanceof Error ? err.message : String(err)
    clear(resultHost)
    resultHost.append(h('div', { class: 'issue error', style: 'margin-top:12px', text: message }))
    await toast(message, 'error')
  }

  const renderForm = () => {
    requestSeq += 1
    clear(formHost)
    clear(resultHost)
    const saved = state.saved ?? config
    const aliasSelect = mediaAliasSelect(saved, mode)

    if (mode === 'image') {
      const promptInput = h('input', { placeholder: '例如 a cute orange cat in watercolor style' })
      const sizeInput = h('input', { placeholder: '可选，如 1024x1024' })
      const aspectInput = h('input', { placeholder: '可选，如 1:1 / 16:9' })
      const submit = h('button', { class: 'qb-btn qb-btn--primary', text: '生成图片', type: 'button' })
      submit.addEventListener('click', async () => {
        if (!state.saved) return
        const prompt = promptInput.value.trim()
        if (!prompt) {
          fieldError(promptInput, '请输入提示词')
          return
        }
        const alias = aliasSelect.value.trim()
        const size = sizeInput.value.trim()
        const aspectRatio = aspectInput.value.trim()
        const seq = ++requestSeq
        submit.disabled = true
        submit.textContent = '生成中…'
        try {
          const data = await api.testMedia({
            kind: 'image',
            ...(alias ? { alias } : {}),
            prompt,
            ...(size ? { size } : {}),
            ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
            draft: toInput(state.saved),
          })
          if (seq !== requestSeq || !resultHost.isConnected) return
          if (data.kind === 'image') renderImageResult(resultHost, data.result)
        } catch (err) {
          if (seq !== requestSeq || !resultHost.isConnected) return
          await showError(err)
        } finally {
          if (seq === requestSeq && submit.isConnected) {
            submit.disabled = false
            submit.textContent = '生成图片'
          }
        }
      })
      formHost.append(
        h(
          'div',
          { class: 'grid' },
          field('目标别名', aliasSelect),
          field('提示词', promptInput),
          field('尺寸（可选）', sizeInput, 'OpenAI 风格，如 1024x1024'),
          field('宽高比（可选）', aspectInput, 'Gemini 等支持，如 16:9'),
        ),
        h('div', { class: 'actions', style: 'margin-top:12px' }, submit),
      )
      return
    }

    if (mode === 'image-edit') {
      const imageFile = h('input', { type: 'file', attrs: { accept: 'image/*' } })
      const imageUrl = h('input', { placeholder: 'https://example.com/photo.png' })
      const maskFile = h('input', { type: 'file', attrs: { accept: 'image/*' } })
      const promptInput = h('input', { placeholder: '例如 把背景换成雪山日出' })
      const submit = h('button', { class: 'qb-btn qb-btn--primary', text: '执行改图', type: 'button' })
      submit.addEventListener('click', async () => {
        if (!state.saved) return
        const prompt = promptInput.value.trim()
        if (!prompt) {
          fieldError(promptInput, '请输入改图提示词')
          return
        }
        const file = imageFile.files?.[0]
        const url = imageUrl.value.trim()
        if (!file && !url) {
          fieldError(imageUrl, '请上传源图片文件或填写 HTTPS 地址')
          return
        }
        const seq = ++requestSeq
        submit.disabled = true
        submit.textContent = '处理中…'
        try {
          const image = file ? await readFileAsDataUrl(file) : url
          if (seq !== requestSeq || !resultHost.isConnected) return
          const maskInput = maskFile.files?.[0]
          const mask = maskInput ? await readFileAsDataUrl(maskInput) : undefined
          if (seq !== requestSeq || !resultHost.isConnected) return
          const alias = aliasSelect.value.trim()
          const data = await api.testMedia({
            kind: 'image-edit',
            ...(alias ? { alias } : {}),
            prompt,
            image,
            ...(mask ? { mask } : {}),
            draft: toInput(state.saved),
          })
          if (seq !== requestSeq || !resultHost.isConnected) return
          if (data.kind === 'image-edit') renderImageResult(resultHost, data.result)
        } catch (err) {
          if (seq !== requestSeq || !resultHost.isConnected) return
          await showError(err)
        } finally {
          if (seq === requestSeq && submit.isConnected) {
            submit.disabled = false
            submit.textContent = '执行改图'
          }
        }
      })
      formHost.append(
        h(
          'div',
          { class: 'grid' },
          field('目标别名', aliasSelect),
          field('改图提示词', promptInput),
          field('源图片文件（≤ 6 MiB）', imageFile),
          field('或源图片 HTTPS 地址', imageUrl, '上传文件与 URL 二选一；优先使用上传文件'),
          field('遮罩图文件（可选，≤ 6 MiB）', maskFile),
        ),
        h('div', { class: 'actions', style: 'margin-top:12px' }, submit),
      )
      return
    }

    if (mode === 'stt') {
      const audioFile = h('input', { type: 'file', attrs: { accept: 'audio/*' } })
      const audioUrl = h('input', { placeholder: 'https://example.com/voice.mp3' })
      const langInput = h('input', { placeholder: '可选，如 zh / en' })
      const submit = h('button', { class: 'qb-btn qb-btn--primary', text: '开始识别', type: 'button' })
      submit.addEventListener('click', async () => {
        if (!state.saved) return
        const file = audioFile.files?.[0]
        const url = audioUrl.value.trim()
        if (!file && !url) {
          fieldError(audioUrl, '请上传音频文件或填写 HTTPS 地址')
          return
        }
        const seq = ++requestSeq
        submit.disabled = true
        submit.textContent = '识别中…'
        try {
          const audio = file ? await readFileAsDataUrl(file) : url
          if (seq !== requestSeq || !resultHost.isConnected) return
          const alias = aliasSelect.value.trim()
          const language = langInput.value.trim()
          const data = await api.testMedia({
            kind: 'stt',
            ...(alias ? { alias } : {}),
            audio,
            ...(language ? { language } : {}),
            draft: toInput(state.saved),
          })
          if (seq !== requestSeq || !resultHost.isConnected) return
          if (data.kind === 'stt') renderTranscribeResult(resultHost, data.result)
        } catch (err) {
          if (seq !== requestSeq || !resultHost.isConnected) return
          await showError(err)
        } finally {
          if (seq === requestSeq && submit.isConnected) {
            submit.disabled = false
            submit.textContent = '开始识别'
          }
        }
      })
      formHost.append(
        h(
          'div',
          { class: 'grid' },
          field('目标别名', aliasSelect),
          field('语言代码（可选）', langInput, 'ISO-639-1，如 zh / en'),
          field('音频文件（≤ 6 MiB）', audioFile),
          field('或音频 HTTPS 地址', audioUrl, '上传文件与 URL 二选一；优先使用上传文件'),
        ),
        h('div', { class: 'actions', style: 'margin-top:12px' }, submit),
      )
      return
    }

    const textInput = h('input', { placeholder: '例如 你好，欢迎使用 QFlareBot。' })
    const voiceInput = h('input', { placeholder: '可选，如 alloy / luna' })
    const langInput = h('input', { placeholder: '可选，如 zh / en' })
    const formatInput = h('input', { placeholder: '可选，如 mp3 / wav / opus' })
    const submit = h('button', { class: 'qb-btn qb-btn--primary', text: '生成语音', type: 'button' })
    submit.addEventListener('click', async () => {
      if (!state.saved) return
      const text = textInput.value.trim()
      if (!text) {
        fieldError(textInput, '请输入要合成的文本')
        return
      }
      const alias = aliasSelect.value.trim()
      const voice = voiceInput.value.trim()
      const lang = langInput.value.trim()
      const format = formatInput.value.trim()
      const seq = ++requestSeq
      submit.disabled = true
      submit.textContent = '合成中…'
      try {
        const data = await api.testMedia({
          kind: 'tts',
          ...(alias ? { alias } : {}),
          text,
          ...(voice ? { voice } : {}),
          ...(lang ? { lang } : {}),
          ...(format ? { format } : {}),
          draft: toInput(state.saved),
        })
        if (seq !== requestSeq || !resultHost.isConnected) return
        if (data.kind === 'tts') renderSpeakResult(resultHost, data.result)
      } catch (err) {
        if (seq !== requestSeq || !resultHost.isConnected) return
        await showError(err)
      } finally {
        if (seq === requestSeq && submit.isConnected) {
          submit.disabled = false
          submit.textContent = '生成语音'
        }
      }
    })
    formHost.append(
      h(
        'div',
        { class: 'grid' },
        field('目标别名', aliasSelect),
        field('合成文本', textInput),
        field('音色 / 说话人（可选）', voiceInput),
        field('语言（可选）', langInput),
        field('输出格式（可选）', formatInput, '如 mp3 / wav / opus'),
      ),
      h('div', { class: 'actions', style: 'margin-top:12px' }, submit),
    )
  }

  renderModeButtons()
  renderForm()

  return h(
    'div',
    { class: 'qb-card' },
    h(
      'div',
      { class: 'card-head' },
      h(
        'div',
        {},
        h('h2', { text: '多模态测试' }),
        h('p', { class: 'hint', text: '使用已保存配置实测文生图、改图、语音识别与语音合成；支持外部供应商与 Workers AI 别名。' }),
      ),
      modeBar,
    ),
    formHost,
    resultHost,
  )
}

export function renderOverview(container: HTMLElement, goTab: (tab: Tab) => void): void {
  const config = state.saved
  if (!config) return

  const enabledProviders = config.providers.filter((item) => item.enabled).length
  const waiBindings = config.workers_ai_models ?? []
  const enabledModels = config.models.filter((item) => item.enabled).length + waiBindings.filter((item) => item.enabled).length
  const totalModels = config.models.length + waiBindings.length
  container.append(
    h(
      'div',
      { class: 'qb-card' },
      h('div', { class: 'card-head' }, h('div', {}, h('h2', { text: '概览' }), h('p', { class: 'hint', text: '配置保存在插件自己的 KV 里；保存后其他插件下一次调用就会读到。' }))),
      h(
        'div',
        { class: 'kv' },
        stat('默认模型', config.default_model || '未设置'),
        stat('供应商', `${enabledProviders} / ${config.providers.length}`),
        stat('模型别名', `${enabledModels} / ${totalModels}`),
        stat('配置版本', String(state.version)),
      ),
      h('p', { class: 'small subtle', text: `最后更新：${formatTime(state.updatedAt)}` }),
    ),
  )

  const issues = state.issues
  const issuesCard = h(
    'div',
    { class: 'qb-card' },
    h('div', { class: 'card-head' }, h('div', {}, h('h2', { text: '配置问题' }), h('p', { class: 'hint', text: '错误会阻止保存；警告不影响保存，但可能导致调用失败。' }))),
  )
  if (issues.length === 0) {
    issuesCard.append(h('p', { class: 'small muted', text: '没有发现配置问题。' }))
  } else {
    const list = h('ul', { class: 'issue-list' })
    for (const item of issues) {
      list.append(
        h(
          'li',
          { class: `issue ${item.level === 'error' ? 'error' : 'warn'}` },
          item.path ? h('span', { class: 'mono small', text: `${item.path}：` }) : null,
          item.message,
        ),
      )
    }
    issuesCard.append(list)
  }
  if (state.corrupt) issuesCard.append(h('p', { class: 'small muted', text: '存储里的配置损坏；保存一次就会覆盖成当前页面上的内容。' }))
  container.append(issuesCard)

  const select = testOptions()
  const button = h('button', { class: 'qb-btn qb-btn--primary', text: '测试已保存配置', type: 'button' })
  button.addEventListener('click', async () => {
    if (!state.saved) return
    const value = select.value
    const target = value.startsWith('alias:')
      ? { alias: value.slice(6) }
      : value.startsWith('provider:')
        ? { provider: value.slice(9) }
        : {}
    button.disabled = true
    button.textContent = '测试中…'
    try {
      const saved = toInput(state.saved)
      const data = await api.test({ target, draft: saved })
      if (!button.isConnected) return
      const baseUrl =
        data.result.provider === 'workers-ai'
          ? 'Workers AI（ctx.ai）'
          : saved.providers?.find((item) => item.id === data.result.provider)?.base_url
      showTestResult(data.result, { source: '已保存配置', baseUrl })
    } catch (err) {
      if (!button.isConnected) return
      await toast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      if (button.isConnected) {
        button.disabled = false
        button.textContent = '测试已保存配置'
      }
    }
  })

  container.append(
    h(
      'div',
      { class: 'qb-card' },
      h('div', { class: 'card-head' }, h('div', {}, h('h2', { text: '快速测试' }), h('p', { class: 'hint', text: '会产生一次极小的真实调用；用的是已保存配置；未保存的供应商或模型草稿不会参与。' }))),
      h('div', { class: 'grid' }, field('测试目标', select), h('div', { class: 'field' }, h('label', { text: ' ' }), h('div', {}, button))),
    ),
  )

  container.append(buildMultimodalTesterCard(config))

  const usageCard = h(
    'div',
    { class: 'qb-card' },
    h('div', { class: 'card-head' }, h('div', {}, h('h2', { text: '给其他插件用' }), h('p', { class: 'hint', text: '调用方在 depends 里声明 llm，然后 ctx.service("llm")。' }))),
  )
  usageCard.append(
    h('p', { class: 'small muted', text: '模型别名是唯一入口：换供应商、换模型只需要改这里。工具定义会透传，执行由调用方负责。' }),
    h('button', { class: 'qb-btn', text: '查看用法与示例', type: 'button', on: { click: () => goTab('usage') } }),
  )
  container.append(usageCard)
}
