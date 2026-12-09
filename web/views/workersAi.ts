import type { ModelKind } from '../../src/contract.js'
import type { WorkersAIStatusResponse } from '../../src/apiTypes.js'
import { MODEL_KINDS, MODEL_KIND_LABELS, defaultFieldForKind, type WorkersAIBinding } from '../../src/config/types.js'
import { mapWorkersAICapabilities, type WorkersAIModelInfo } from '../../src/workersAiBridge.js'
import { api, toast } from '../api.js'
import { badge, field, fieldError, h } from '../dom.js'
import { aliasBase } from '../providerDraft.js'
import { updateConfig } from '../save.js'
import { state } from '../state.js'
import { clone, uniqueAliasAcross } from '../types.js'

const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/

const CATEGORY_GROUPS: ReadonlyArray<{ kind: ModelKind; title: string }> = [
  { kind: 'chat', title: '对话（Chat）' },
  { kind: 'image', title: '文生图（Image）' },
  { kind: 'image-edit', title: '改图（Image Edit）' },
  { kind: 'stt', title: '语音识别（STT）' },
  { kind: 'tts', title: '语音合成（TTS）' },
]

const CAP_LABELS: Record<string, string> = {
  text: '文本',
  vision: '视觉',
  image: '图片',
  audio: '音频',
  tools: '工具',
  json: 'JSON',
  reasoning: '推理',
}

interface WorkersAIViewState {
  loaded: boolean
  loading: boolean
  error: string
  data: WorkersAIStatusResponse | null
}

const wai: WorkersAIViewState = {
  loaded: false,
  loading: false,
  error: '',
  data: null,
}

let loadSeq = 0
let activeContainer: HTMLElement | null = null

export function resetWorkersAIState(): void {
  loadSeq += 1
  activeContainer = null
  wai.loaded = false
  wai.loading = false
  wai.error = ''
  wai.data = null
}

async function loadStatus(rerender: () => void): Promise<void> {
  const seq = ++loadSeq
  wai.loading = true
  wai.error = ''
  try {
    const data = await api.workersAi()
    if (seq !== loadSeq) return
    wai.data = data
    wai.loaded = true
  } catch (err) {
    if (seq !== loadSeq) return
    wai.error = err instanceof Error ? err.message : String(err)
    wai.loaded = true
  } finally {
    if (seq === loadSeq) {
      wai.loading = false
      if (activeContainer?.isConnected) rerender()
    }
  }
}

function switchInput(checked: boolean, onChange: (next: boolean) => void, label: string): HTMLElement {
  const box = h('input', { type: 'checkbox', checked, aria: { label } })
  box.addEventListener('change', () => onChange(box.checked))
  return h('label', { class: 'switch' }, box, h('span', { class: 'switch-track' }))
}

function stat(label: string, value: string): HTMLElement {
  return h('div', {}, h('div', { class: 'small muted', text: label }), h('div', { class: 'value mono', text: value }))
}

function isAliasTaken(alias: string): boolean {
  const config = state.config
  if (!config) return false
  return (
    config.models.some((item) => item.alias === alias) ||
    (config.workers_ai_models ?? []).some((item) => item.alias === alias)
  )
}

async function bindModel(binding: WorkersAIBinding, rerender: () => void): Promise<boolean> {
  const ok = await updateConfig(
    (target) => {
      const list = [...(target.workers_ai_models ?? [])]
      list.push(clone(binding))
      target.workers_ai_models = list
      const df = defaultFieldForKind(binding.kind)
      if (!target[df]) target[df] = binding.alias
    },
    { success: `已接入 ${binding.alias}` },
  )
  if (ok && activeContainer?.isConnected) rerender()
  return ok
}

async function toggleBinding(alias: string, next: boolean, rerender: () => void): Promise<void> {
  if (state.busy) return
  const ok = await updateConfig((target) => {
    const found = (target.workers_ai_models ?? []).find((item) => item.alias === alias)
    if (found) found.enabled = next
  })
  if (ok && activeContainer?.isConnected) rerender()
}

async function unbindModel(alias: string, rerender: () => void): Promise<void> {
  if (state.busy) return
  const ok = await updateConfig(
    (target) => {
      const remaining = (target.workers_ai_models ?? []).filter((item) => item.alias !== alias)
      if (remaining.length) target.workers_ai_models = remaining
      else delete target.workers_ai_models
      if (target.default_model === alias) target.default_model = ''
      for (const kind of MODEL_KINDS) {
        if (kind === 'chat') continue
        const df = defaultFieldForKind(kind)
        if (target[df] === alias) delete target[df]
      }
    },
    { success: `已取消接入 ${alias}` },
  )
  if (ok && activeContainer?.isConnected) rerender()
}

function capabilityBadges(raw: string[]): HTMLElement | null {
  const filtered = raw.filter((item) => Boolean(item) && item !== 'text')
  if (!filtered.length) return null
  return h('div', { class: 'cap-list' }, ...filtered.map((cap) => badge(CAP_LABELS[cap] ?? cap, '')))
}

function savedBindingRow(binding: WorkersAIBinding, rerender: () => void): HTMLElement {
  const toggle = switchInput(
    binding.enabled,
    (next) => void toggleBinding(binding.alias, next, rerender),
    `启用 Workers AI 别名 ${binding.alias}`,
  )
  const remove = h('button', { class: 'qb-btn qb-btn--danger qb-btn--sm', text: '取消接入', type: 'button' })
  remove.disabled = state.busy
  remove.addEventListener('click', () => void unbindModel(binding.alias, rerender))

  return h(
    'div',
    { class: 'wai-row' },
    h(
      'div',
      { class: 'wai-main' },
      h(
        'div',
        { class: 'model-title' },
        h('span', { class: 'model-alias mono', text: binding.alias }),
        badge(MODEL_KIND_LABELS[binding.kind], ''),
        binding.label ? h('span', { class: 'small muted', text: binding.label }) : null,
        !binding.enabled ? badge('已停用', '') : null,
      ),
      h('div', { class: 'model-sub' }, h('span', { class: 'mono small muted', text: binding.target })),
    ),
    h(
      'div',
      { class: 'wai-actions' },
      h('span', { class: 'small muted', text: binding.enabled ? '启用' : '停用' }),
      toggle,
      remove,
    ),
  )
}

function enabledModelRow(
  model: WorkersAIModelInfo,
  kind: ModelKind,
  bound: WorkersAIBinding | undefined,
  rerender: () => void,
): HTMLElement {
  const config = state.config!
  const capsEl = capabilityBadges(model.capabilities)

  const main = h(
    'div',
    { class: 'wai-main' },
    h(
      'div',
      { class: 'model-title' },
      h('span', { class: 'wai-label', text: model.label || model.alias }),
      h('span', { class: 'badge mono', text: model.alias }),
      bound ? badge(`已接入：${bound.alias}`, 'ok') : null,
      bound && !bound.enabled ? badge('已停用', '') : null,
    ),
    h(
      'div',
      { class: 'model-sub' },
      h('span', { class: 'mono small muted', text: model.modelId }),
      capsEl ? h('span', { class: 'model-sep', text: '·' }) : null,
      capsEl,
    ),
    model.description ? h('p', { class: 'small subtle', text: model.description }) : null,
  )

  const actions = h('div', { class: 'wai-actions' })
  if (bound) {
    const toggle = switchInput(
      bound.enabled,
      (next) => void toggleBinding(bound.alias, next, rerender),
      `启用 Workers AI 别名 ${bound.alias}`,
    )
    const unbind = h('button', { class: 'qb-btn qb-btn--danger qb-btn--sm', text: '取消接入', type: 'button' })
    unbind.disabled = state.busy
    unbind.addEventListener('click', () => void unbindModel(bound.alias, rerender))
    actions.append(h('span', { class: 'small muted', text: bound.enabled ? '启用' : '停用' }), toggle, unbind)
  } else {
    const suggested = uniqueAliasAcross(config.models, config.workers_ai_models, aliasBase(model.alias || model.modelId))
    const aliasInput = h('input', {
      class: 'wai-alias-input',
      value: suggested,
      placeholder: '接入别名',
      aria: { label: `${model.label || model.alias} 接入后的别名` },
    })
    const bindBtn = h('button', { class: 'qb-btn qb-btn--primary qb-btn--sm', text: '接入', type: 'button' })
    bindBtn.disabled = state.busy
    bindBtn.addEventListener('click', async () => {
      const nextAlias = aliasInput.value.trim()
      if (!nextAlias) {
        fieldError(aliasInput, '请填写别名')
        return
      }
      if (!ALIAS_PATTERN.test(nextAlias)) {
        fieldError(aliasInput, '别名需以字母或数字开头，只能用字母、数字、.、_、:、-，最多 40 个字符')
        return
      }
      if (isAliasTaken(nextAlias)) {
        fieldError(aliasInput, `模型别名 ${nextAlias} 已存在`)
        return
      }
      const mappedCaps = mapWorkersAICapabilities(model.capabilities, kind)
      const binding: WorkersAIBinding = {
        alias: nextAlias,
        target: model.alias || model.modelId,
        kind,
        ...(model.label ? { label: model.label } : {}),
        ...(mappedCaps.length ? { capabilities: mappedCaps } : {}),
        enabled: true,
      }
      bindBtn.disabled = true
      aliasInput.disabled = true
      try {
        await bindModel(binding, rerender)
      } finally {
        if (bindBtn.isConnected) {
          bindBtn.disabled = false
          aliasInput.disabled = false
        }
      }
    })
    actions.append(aliasInput, bindBtn)
  }

  return h('div', { class: 'wai-row' }, main, actions)
}

function customBindingSection(rerender: () => void): HTMLElement {
  const kindSelect = h('select')
  for (const group of CATEGORY_GROUPS) {
    kindSelect.append(h('option', { value: group.kind, text: group.title }))
  }
  const targetInput = h('input', { placeholder: '例如 @cf/meta/llama-3.3-70b-instruct-fp8-fast' })
  const aliasInput = h('input', { placeholder: '留空自动生成' })
  const labelInput = h('input', { placeholder: '可选显示备注' })
  const submit = h('button', { class: 'qb-btn qb-btn--primary qb-btn--sm', text: '接入自定义模型', type: 'button' })
  submit.disabled = state.busy

  submit.addEventListener('click', async () => {
    const config = state.config
    if (!config) return
    const target = targetInput.value.trim()
    if (!target) {
      fieldError(targetInput, '请填写 Workers AI 模型 ID')
      return
    }
    if (!/^@(?:cf|hf)\//.test(target)) {
      fieldError(targetInput, '模型 ID 需以 @cf/ 或 @hf/ 开头')
      return
    }
    if (target.length > 160) {
      fieldError(targetInput, '模型 ID 最多 160 个字符')
      return
    }
    let nextAlias = aliasInput.value.trim()
    if (!nextAlias) {
      nextAlias = uniqueAliasAcross(config.models, config.workers_ai_models, aliasBase(target))
      aliasInput.value = nextAlias
    }
    if (!ALIAS_PATTERN.test(nextAlias)) {
      fieldError(aliasInput, '别名需以字母或数字开头，只能用字母、数字、.、_、:、-，最多 40 个字符')
      return
    }
    if (isAliasTaken(nextAlias)) {
      fieldError(aliasInput, `模型别名 ${nextAlias} 已存在`)
      return
    }
    const kind = kindSelect.value as ModelKind
    const label = labelInput.value.trim()
    const binding: WorkersAIBinding = {
      alias: nextAlias,
      target,
      kind,
      ...(label ? { label } : {}),
      ...(kind === 'chat' ? { capabilities: ['text'] } : {}),
      enabled: true,
    }
    submit.disabled = true
    try {
      const ok = await bindModel(binding, rerender)
      if (!ok && submit.isConnected) await toast('接入失败，请检查配置后重试', 'error')
    } finally {
      if (submit.isConnected) submit.disabled = false
    }
  })

  return h(
    'div',
    { class: 'qb-card' },
    h(
      'details',
      { class: 'advanced', style: 'margin-top:0;padding-top:0;border-top:0' },
      h('summary', { text: '接入自定义 Workers AI 模型 ID（@cf/... 或 @hf/...）' }),
      h(
        'div',
        { class: 'grid', style: 'margin-top:8px' },
        field('模型类型', kindSelect),
        field('模型 ID', targetInput, '仅在 workers-ai 允许任意模型 ID 时可用'),
        field('接入别名', aliasInput, '留空按模型 ID 自动生成，全局唯一'),
        field('备注名称（可选）', labelInput),
      ),
      h('div', { class: 'actions', style: 'margin-top:12px' }, submit),
    ),
  )
}

export function renderWorkersAI(container: HTMLElement, rerender: () => void): void {
  const config = state.config
  if (!config) return
  activeContainer = container

  if (!wai.loaded) {
    container.append(
      h(
        'div',
        { class: 'qb-card' },
        h('div', { class: 'card-head' }, h('div', {}, h('h2', { text: 'Workers AI' }), h('p', { class: 'hint', text: '正在检测 workers-ai 插件状态…' }))),
      ),
    )
    if (!wai.loading) void loadStatus(rerender)
    return
  }

  const refreshBtn = h('button', {
    class: 'qb-btn qb-btn--sm',
    text: wai.loading ? '刷新中…' : '刷新状态',
    type: 'button',
  })
  refreshBtn.disabled = wai.loading
  refreshBtn.addEventListener('click', () => {
    void loadStatus(rerender)
    rerender()
  })

  if (wai.error || !wai.data) {
    container.append(
      h(
        'div',
        { class: 'qb-card' },
        h(
          'div',
          { class: 'card-head' },
          h('div', {}, h('div', { class: 'title-with-badge' }, h('h2', { text: 'Workers AI' }), badge('检测失败', 'err'))),
          h('div', { class: 'actions' }, refreshBtn),
        ),
        h('div', { class: 'issue error', text: wai.error || '无法读取 Workers AI 状态' }),
      ),
    )
    return
  }

  const data = wai.data
  const savedBindings = config.workers_ai_models ?? []

  if (!data.installed) {
    container.append(
      h(
        'div',
        { class: 'qb-card' },
        h(
          'div',
          { class: 'card-head' },
          h(
            'div',
            {},
            h('div', { class: 'title-with-badge' }, h('h2', { text: 'Workers AI' }), badge('未连接', '')),
            h('p', {
              class: 'hint',
              text: '未检测到已启用的 workers-ai 插件。安装并启用 qflarebot-plugin-workers-ai 后，可在此将 Cloudflare Workers AI 模型一键接入 llm 统一别名。',
            }),
          ),
          h('div', { class: 'actions' }, refreshBtn),
        ),
      ),
    )
    if (savedBindings.length) {
      container.append(
        h(
          'div',
          { class: 'qb-card wai-group' },
          h(
            'div',
            { class: 'card-head' },
            h(
              'div',
              {},
              h('h3', { text: `已保存的 Workers AI 绑定（${savedBindings.length}）` }),
              h('p', { class: 'hint', text: '插件当前未连接，调用这些别名会报错；你可以停用或取消接入。' }),
            ),
          ),
          h('div', { class: 'wai-list' }, ...savedBindings.map((binding) => savedBindingRow(binding, rerender))),
        ),
      )
    }
    return
  }

  const statusCard = h(
    'div',
    { class: 'qb-card' },
    h(
      'div',
      { class: 'card-head' },
      h(
        'div',
        {},
        h(
          'div',
          { class: 'title-with-badge' },
          h('h2', { text: 'Workers AI' }),
          data.ready ? badge('已就绪', 'ok') : badge('未就绪', 'warn'),
        ),
        h('p', {
          class: 'hint',
          text: '这里只列出已在 Workers AI 插件页面启用的模型；如需添加更多 Cloudflare 官方模型，请先到 Workers AI 插件页启用并保存，再一键接入为 llm 统一别名。',
        }),
      ),
      h('div', { class: 'actions' }, refreshBtn),
    ),
    h(
      'div',
      { class: 'kv' },
      stat('连接状态', '已连接'),
      stat('ctx.ai 绑定', data.status?.bound ? '已绑定' : '未绑定'),
      stat('插件开关', data.status?.enabled ? '已启用' : '已停用'),
      stat('已接入别名', String(savedBindings.length)),
    ),
  )

  if (!data.ready) {
    const reason =
      data.reason ||
      (!data.status?.bound
        ? 'workers-ai 插件尚未检测到 ctx.ai 绑定，请在部署环境中配置 Cloudflare AI 绑定。'
        : 'workers-ai 插件当前处于停用状态，请先在其插件页启用。')
    statusCard.append(h('div', { class: 'issue warn', style: 'margin-top:12px', text: reason }))
  }
  container.append(statusCard)

  const matchedBindingAliases = new Set<string>()
  let renderedGroupCount = 0

  for (const group of CATEGORY_GROUPS) {
    const models = data.models.filter((item) => item.category === group.kind)
    if (!models.length) continue
    renderedGroupCount += 1
    const rows = models.map((model) => {
      const bound = savedBindings.find(
        (binding) => binding.kind === group.kind && (binding.target === model.alias || binding.target === model.modelId),
      )
      if (bound) matchedBindingAliases.add(bound.alias)
      return enabledModelRow(model, group.kind, bound, rerender)
    })
    container.append(
      h(
        'div',
        { class: 'qb-card wai-group' },
        h(
          'div',
          { class: 'card-head' },
          h('div', {}, h('h3', { text: group.title }), h('p', { class: 'hint', text: `共 ${models.length} 个可用模型` })),
        ),
        h('div', { class: 'wai-list' }, ...rows),
      ),
    )
  }

  if (renderedGroupCount === 0) {
    container.append(
      h(
        'div',
        { class: 'qb-card' },
        h('p', {
          class: 'small muted',
          text: '这里只列出已在 Workers AI 插件页面启用的模型；当前暂无可接入的对话或多模态模型，如需添加更多 Cloudflare 官方模型，请先到 Workers AI 插件页启用并保存，然后点击右上角「刷新状态」。',
        }),
      ),
    )
  }

  const unmatchedBindings = savedBindings.filter((binding) => !matchedBindingAliases.has(binding.alias))
  if (unmatchedBindings.length) {
    container.append(
      h(
        'div',
        { class: 'qb-card wai-group' },
        h(
          'div',
          { class: 'card-head' },
          h(
            'div',
            {},
            h('h3', { text: `自定义 / 其他已接入绑定（${unmatchedBindings.length}）` }),
            h('p', { class: 'hint', text: '通过自定义模型 ID 接入或当前未在 Workers AI 插件页启用的别名。' }),
          ),
        ),
        h('div', { class: 'wai-list' }, ...unmatchedBindings.map((binding) => savedBindingRow(binding, rerender))),
      ),
    )
  }

  if (data.status?.allowArbitraryModels) {
    container.append(customBindingSection(rerender))
  }

  container.append(
    h('p', {
      class: 'small subtle',
      text: '注：Embedding 模型不通过 llm 服务暴露，如需向量化请直接调用 workers-ai 服务。',
    }),
  )
}
