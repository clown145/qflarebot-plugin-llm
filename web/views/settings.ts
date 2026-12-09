import type { ModelKind } from '../../src/contract.js'
import { defaultFieldForKind, modelKindOf, type DefaultModelField } from '../../src/config/types.js'
import { badge, field, fieldError, h } from '../dom.js'
import { timeoutHint, timeoutLimits } from '../limits.js'
import { setPending } from '../pending.js'
import { rebaseSettingsDraft, type SettingsDraftLike } from '../rebase.js'
import { updateConfig } from '../save.js'
import { onSavedApplied, state } from '../state.js'
import type { AppConfigDraft } from '../types.js'
import { clone, dualPurposeImageEditFallback } from '../types.js'

type SettingsDraft = SettingsDraftLike

const MULTIMODAL_DEFAULTS: ReadonlyArray<{
  kind: Exclude<ModelKind, 'chat'>
  field: Exclude<DefaultModelField, 'default_model'>
  label: string
}> = [
  { kind: 'image', field: 'default_image_model', label: '默认文生图别名' },
  { kind: 'image-edit', field: 'default_image_edit_model', label: '默认改图别名' },
  { kind: 'stt', field: 'default_stt_model', label: '默认语音识别别名' },
  { kind: 'tts', field: 'default_tts_model', label: '默认语音合成别名' },
]

interface AliasChoice {
  alias: string
  enabled: boolean
  source: 'provider' | 'workers-ai'
}

let draft: SettingsDraft | null = null
let touched = false
let saveError = ''
let mountedError: HTMLElement | null = null

function extractSettings(config: AppConfigDraft): SettingsDraft {
  return {
    default_model: config.default_model,
    default_image_model: config.default_image_model ?? '',
    default_image_edit_model: config.default_image_edit_model ?? '',
    default_stt_model: config.default_stt_model ?? '',
    default_tts_model: config.default_tts_model ?? '',
    request_timeout_ms: config.request_timeout_ms,
    max_retries: config.max_retries,
  }
}

function settingsOf(): SettingsDraft | null {
  return state.config ? extractSettings(state.config) : null
}

function choicesForKind(config: AppConfigDraft, kind: ModelKind): AliasChoice[] {
  const out: AliasChoice[] = []
  for (const model of config.models) {
    if (modelKindOf(model) !== kind) continue
    out.push({ alias: model.alias, enabled: model.enabled, source: 'provider' })
  }
  for (const binding of config.workers_ai_models ?? []) {
    if (modelKindOf(binding) !== kind) continue
    out.push({ alias: binding.alias, enabled: binding.enabled, source: 'workers-ai' })
  }
  return out
}

function formatChoiceLabel(choice: AliasChoice): string {
  let label = choice.alias
  if (choice.source === 'workers-ai') label += '（Workers AI）'
  if (!choice.enabled) label += '（已停用）'
  return label
}

function dirty(): boolean {
  const current = settingsOf()
  if (!current || !draft) return false
  return (
    draft.default_model !== current.default_model ||
    (draft.default_image_model ?? '') !== (current.default_image_model ?? '') ||
    (draft.default_image_edit_model ?? '') !== (current.default_image_edit_model ?? '') ||
    (draft.default_stt_model ?? '') !== (current.default_stt_model ?? '') ||
    (draft.default_tts_model ?? '') !== (current.default_tts_model ?? '') ||
    draft.request_timeout_ms !== current.request_timeout_ms ||
    draft.max_retries !== current.max_retries
  )
}

function syncPending(): void {
  setPending('settings', dirty())
}

export function resetSettingsDraft(): void {
  draft = null
  touched = false
  saveError = ''
  setPending('settings', false)
}

/**
 * 别处保存后把草稿 rebase 到最新已保存值：用户改过的字段保留，没改过的跟随。
 * 没有未保存编辑时（`touched === false`）整体刷新，保持原有行为。
 */
onSavedApplied((previous, next) => {
  if (!draft) return
  if (!touched) {
    draft = extractSettings(next)
    setPending('settings', false)
    return
  }
  const before = previous ? extractSettings(previous) : null
  draft = rebaseSettingsDraft(draft, before, extractSettings(next))
  syncPending()
})

interface DefaultControl {
  kind: ModelKind
  fieldName: DefaultModelField
  select: HTMLSelectElement
  hint: HTMLElement
  refreshHint: () => void
}

function buildDefaultSelector(
  config: AppConfigDraft,
  kind: ModelKind,
  fieldName: DefaultModelField,
  value: string,
  emptyLabel: string,
  emptyHint: string | (() => string),
  validHint: string,
): DefaultControl {
  const choices = choicesForKind(config, kind)
  const options: Array<{ value: string; label: string }> = [
    { value: '', label: emptyLabel },
    ...choices.map((choice) => ({
      value: choice.alias,
      label: formatChoiceLabel(choice),
    })),
  ]
  if (value && !choices.some((item) => item.alias === value)) {
    options.push({ value, label: `${value}（已不存在）` })
  }
  const select = h('select')
  for (const option of options) {
    select.append(h('option', { value: option.value, text: option.label, selected: option.value === value }))
  }
  const hint = h('span', { class: 'desc' })
  const refreshHint = () => {
    const alias = select.value.trim()
    if (!alias) {
      hint.textContent = typeof emptyHint === 'function' ? emptyHint() : emptyHint
      hint.className = 'desc'
      return
    }
    const found = choices.find((item) => item.alias === alias)
    if (!found) {
      hint.textContent = '这个别名不存在，保存会被拦下。'
      hint.className = 'desc danger-text'
      return
    }
    if (!found.enabled) {
      hint.textContent = '这个别名已停用，调用会失败。'
      hint.className = 'desc warn-text'
      return
    }
    hint.textContent = validHint
    hint.className = 'desc'
  }
  return { kind, fieldName, select, hint, refreshHint }
}

export function renderSettings(container: HTMLElement, rerender?: () => void): void {
  const config = state.config
  if (!config) return
  if (!touched) {
    draft = settingsOf()
    setPending('settings', false)
  }
  if (!draft) return
  const current = draft
  const limits = timeoutLimits()

  /**
   * 默认模型用**下拉**而不是可输入框。
   *
   * `select` 里保留两类特殊项：
   * - 「（不设置）」：留空是合法配置，调用方必须显式传 model；
   * - 已停用的别名：老配置可能正指着它，直接不显示会让下拉对不上当前值，
   *   标成「已停用」并允许选中，靠下面的提示说明后果。
   */
  const chatControl = buildDefaultSelector(
    config,
    'chat',
    'default_model',
    current.default_model,
    '（不设置，调用方必须传 model）',
    '留空允许，但调用方必须显式传模型名。',
    '调用方不传 model 时使用。',
  )

  const imageEditEmptyHint = (): string => {
    const fallback = dualPurposeImageEditFallback(config, current.default_image_model ?? '')
    if (fallback) {
      return `留空时 editImage 会自动复用当前默认文生图「${fallback}」（兼任改图的外部 OpenAI / Gemini 图像模型）；否则需由调用方显式指定别名。`
    }
    return '留空允许：若默认文生图是兼任改图的外部 OpenAI / Gemini 图像模型，editImage 会自动复用；否则调用方需显式指定别名。'
  }

  const multimodalControls = MULTIMODAL_DEFAULTS.map((spec) => ({
    spec,
    control: buildDefaultSelector(
      config,
      spec.kind,
      spec.field,
      current[spec.field] ?? '',
      '（不设置）',
      spec.kind === 'image-edit' ? imageEditEmptyHint : '留空允许，调用方需显式指定别名。',
      '调用对应多模态接口且不传 model 时使用。',
    ),
  }))

  const allDefaultControls: DefaultControl[] = [
    chatControl,
    ...multimodalControls.map((item) => item.control),
  ]

  const timeout = h('input', {
    type: 'number',
    attrs: { min: String(limits.min), max: String(limits.max), step: '1000' },
    value: current.request_timeout_ms,
  })
  const retries = h('input', {
    type: 'number',
    attrs: { min: '0', max: '2', step: '1' },
    value: current.max_retries,
  })

  const dirtyBadge = badge('未保存', 'warn')
  const save = h('button', { class: 'qb-btn qb-btn--primary', text: '保存设置', type: 'button' })
  const errorSummary = h('p', { class: 'form-error', text: saveError, attrs: { role: 'alert' } })
  mountedError = errorSummary
  const reset = h('button', { class: 'qb-btn qb-btn--ghost', text: '放弃修改', type: 'button' })

  const updateLocal = () => {
    const changed = dirty()
    dirtyBadge.style.display = changed ? '' : 'none'
    save.disabled = !changed || state.busy
    reset.disabled = !changed || state.busy
    for (const item of allDefaultControls) item.refreshHint()
  }

  for (const item of allDefaultControls) {
    const onSelect = () => {
      current[item.fieldName] = item.select.value
      touched = true
      syncPending()
      updateLocal()
    }
    item.select.addEventListener('input', onSelect)
    item.select.addEventListener('change', onSelect)
  }

  timeout.addEventListener('input', () => {
    current.request_timeout_ms = timeout.value.trim() ? Number(timeout.value) : 0
    touched = true
    syncPending()
    updateLocal()
  })
  retries.addEventListener('input', () => {
    current.max_retries = retries.value.trim() ? Number(retries.value) : 0
    touched = true
    syncPending()
    updateLocal()
  })

  const formControls: Array<HTMLInputElement | HTMLSelectElement | HTMLButtonElement> = [
    ...allDefaultControls.map((item) => item.select),
    timeout,
    retries,
    reset,
  ]

  save.addEventListener('click', async () => {
    const next = clone(current)
    const live = timeoutLimits()
    if (!Number.isFinite(next.request_timeout_ms) || next.request_timeout_ms < live.min || next.request_timeout_ms > live.max) {
      fieldError(timeout, `超时应在 ${live.min}–${live.max} 毫秒之间`)
      return
    }
    if (!Number.isInteger(next.max_retries) || next.max_retries < 0 || next.max_retries > 2) {
      fieldError(retries, '重试次数应为 0–2 的整数')
      return
    }
    const liveConfig = state.config
    if (liveConfig) {
      for (const item of allDefaultControls) {
        const chosen = (next[item.fieldName] ?? '').trim()
        if (!chosen) continue
        if (!choicesForKind(liveConfig, item.kind).some((choice) => choice.alias === chosen)) {
          fieldError(item.select, '模型别名已不存在，请重新选择')
          return
        }
      }
    }
    saveError = ''
    errorSummary.textContent = ''
    for (const control of formControls) control.disabled = true
    save.disabled = true
    save.textContent = '保存中…'
    const ok = await updateConfig(
      (target) => {
        target.default_model = next.default_model.trim()
        for (const spec of MULTIMODAL_DEFAULTS) {
          const df = defaultFieldForKind(spec.kind)
          const value = (next[df] ?? '').trim()
          if (value) target[df] = value
          else delete target[df]
        }
        target.request_timeout_ms = next.request_timeout_ms
        target.max_retries = next.max_retries
      },
      { success: '默认设置已保存' },
    )
    save.textContent = '保存设置'
    for (const control of formControls) control.disabled = false
    if (!ok) {
      saveError = '保存失败，修改已保留，请重试。'
      if (mountedError) mountedError.textContent = saveError
      updateLocal()
      return
    }
    touched = false
    draft = settingsOf()
    syncPending()
    rerender?.()
  })
  reset.addEventListener('click', () => {
    saveError = ''
    touched = false
    draft = settingsOf()
    syncPending()
    rerender?.()
  })

  updateLocal()

  const card = h(
    'div',
    { class: 'qb-card' },
    h(
      'div',
      { class: 'card-head' },
      h(
        'div',
        {},
        h('div', { class: 'title-with-badge' }, h('h2', { text: '默认设置' }), dirtyBadge),
        h('p', { class: 'hint', text: '调用方不传 model / timeout 时用这里的值；改完需要保存。' }),
      ),
      h('div', { class: 'actions' }, reset, save),
    ),
    h(
      'div',
      { class: 'grid grid-3' },
      h('div', {}, field('默认模型别名', chatControl.select), chatControl.hint),
      field('默认超时（毫秒）', timeout, `${timeoutHint(limits)}；默认 ${limits.defaultMs}`),
      field('失败重试次数', retries, '0–2；只对限流、5xx、网络错误重试'),
    ),
    h(
      'p',
      {
        class: 'small subtle',
        text: `配置允许填到 ${limits.max} 毫秒，但单次调用实际压到 ${limits.callMax} 毫秒：一次 QQ 事件里所有插件合计只有 30 秒，剩下的留给调用方收尾。`,
      },
    ),
    h(
      'div',
      { class: 'settings-subhead' },
      h('h3', { text: '多模态默认模型' }),
      h('p', { class: 'small muted', text: '各多模态任务单独配置默认别名，同时支持外部供应商与 Workers AI 接入别名。' }),
    ),
    h(
      'div',
      { class: 'grid' },
      ...multimodalControls.map(({ spec, control }) => h('div', {}, field(spec.label, control.select), control.hint)),
    ),
  )

  card.append(errorSummary)
  container.append(card)

  const protocols = state.meta?.protocols ?? []
  const protocolList = h('div', { class: 'issue-list' })
  for (const item of protocols) {
    protocolList.append(
      h(
        'div',
        { class: 'small muted' },
        h('span', { class: 'mono', text: item.id }),
        ' · ',
        item.label,
        ' · ',
        ...item.capabilities.map((cap) => badge(cap, '')),
      ),
    )
  }

  container.append(
    h(
      'div',
      { class: 'qb-card' },
      h('div', { class: 'card-head' }, h('div', {}, h('h2', { text: '服务信息' }), h('p', { class: 'hint', text: '其他插件通过 ctx.service("llm") 取这个服务。' }))),
      h(
        'div',
        { class: 'kv' },
        h('div', {}, h('div', { class: 'small muted', text: '插件版本' }), h('div', { class: 'value mono', text: state.meta?.plugin.version ?? '—' })),
        h('div', {}, h('div', { class: 'small muted', text: '服务名' }), h('div', { class: 'value mono', text: state.meta?.service.name ?? 'llm' })),
        h('div', {}, h('div', { class: 'small muted', text: '契约版本' }), h('div', { class: 'value mono', text: String(state.meta?.service.contractVersion ?? 1) })),
        h('div', {}, h('div', { class: 'small muted', text: '配置存储' }), h('div', { class: 'value', text: '插件 KV' })),
      ),
      h('div', { style: 'margin-top:12px' }, h('div', { class: 'small muted', text: '协议能力' }), protocolList),
      h('p', { class: 'small subtle', text: 'KV 是最终一致的：保存后其他边缘节点可能最多约一分钟才看到，和框架自己的配置快照一致。' }),
    ),
  )
}
