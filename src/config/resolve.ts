import type { ListModelsOptions, ModelInfo, ModelKind, ResolvedModel } from '../contract.js'
import { LLMError } from '../errors.js'
import {
  MODEL_KIND_LABELS,
  capabilitiesOf,
  defaultAliasForKind,
  modelKindOf,
  type ModelConfig,
  type ProviderConfig,
  type StoredConfig,
  type WorkersAIBinding,
} from './types.js'

export interface ResolvedTarget {
  source?: 'provider'
  provider: ProviderConfig
  model: ModelConfig
  info: ModelInfo
}

export interface ResolvedWorkersAITarget {
  source: 'workers-ai'
  binding: WorkersAIBinding
  info: ModelInfo
}

export type ResolvedAnyTarget = (ResolvedTarget & { source: 'provider' }) | ResolvedWorkersAITarget

export function modelInfo(provider: ProviderConfig, model: ModelConfig): ModelInfo {
  const kind = modelKindOf(model)
  const capabilities =
    kind === 'chat'
      ? (() => {
          const configured = model.capabilities?.length ? model.capabilities : capabilitiesOf(provider.protocol)
          return configured.includes('text') ? configured : (['text', ...configured] as ModelInfo['capabilities'])
        })()
      : (model.capabilities ?? [])
  return {
    alias: model.alias,
    provider: provider.id,
    model: model.model,
    kind,
    capabilities,
    ...(model.context_window !== undefined ? { context_window: model.context_window } : {}),
    ...(model.max_output_tokens !== undefined ? { max_output_tokens: model.max_output_tokens } : {}),
    ...(model.max_tokens !== undefined ? { max_tokens: model.max_tokens } : {}),
    ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
    ...(model.reasoning_effort !== undefined ? { reasoning_effort: model.reasoning_effort } : {}),
  }
}

export function workersAIBindingInfo(binding: WorkersAIBinding): ModelInfo {
  const kind = modelKindOf(binding)
  const capabilities =
    kind === 'chat'
      ? binding.capabilities?.length
        ? binding.capabilities.includes('text')
          ? binding.capabilities
          : (['text', ...binding.capabilities] as ModelInfo['capabilities'])
        : (['text'] as ModelInfo['capabilities'])
      : (binding.capabilities ?? [])
  return {
    alias: binding.alias,
    provider: 'workers-ai',
    model: binding.target,
    kind,
    source: 'workers-ai',
    capabilities,
  }
}

/** 仅解析外部 HTTP 供应商目标（保留既有导出签名与单测兼容） */
export function resolveTarget(config: StoredConfig, alias?: string): ResolvedTarget {
  const resolved = resolveAnyTarget(config, alias)
  if (resolved.source === 'workers-ai') {
    throw new LLMError('config', `模型别名 ${resolved.binding.alias} 绑定了 Workers AI，需要通过服务实例调用`, {
      alias: resolved.binding.alias,
      provider: 'workers-ai',
    })
  }
  return resolved
}

/**
 * 统一解析外部供应商别名与 Workers AI 桥接别名。
 *
 * - `alias` 为空时，按 `expectedKind`（默认 `'chat'`）查对应默认字段（`default_model` / `default_image_model` / ...）；
 * - `expectedKind` 指定时，检查解析到的模型类型是否匹配，避免拿画图别名调 chat 或拿对话别名调 generateImage。
 */
export function resolveAnyTarget(
  config: StoredConfig,
  alias?: string,
  opts: { kind?: ModelKind } = {},
): ResolvedAnyTarget {
  const expectedKind = opts.kind
  const defaultKind: ModelKind = expectedKind ?? 'chat'
  const requested = (alias?.trim() || defaultAliasForKind(config, defaultKind)).trim()
  if (!requested) {
    const label = defaultKind === 'chat' ? '默认模型别名' : `默认${MODEL_KIND_LABELS[defaultKind]}模型别名`
    throw new LLMError('config', `未设置${label}；请在「LLM 接口」页面配置`)
  }

  const extMatches = config.models.filter((model) => model.alias === requested)
  const waiMatches = (config.workers_ai_models ?? []).filter((binding) => binding.alias === requested)
  const totalMatches = extMatches.length + waiMatches.length
  if (totalMatches === 0) {
    throw new LLMError('unknown_model', `模型别名 ${requested} 不存在或未配置`, { alias: requested })
  }
  if (totalMatches > 1) {
    throw new LLMError('config', `模型别名 ${requested} 重复；请在配置页删掉多余的一项`, { alias: requested })
  }

  if (waiMatches.length === 1) {
    const binding = waiMatches[0]!
    if (!binding.enabled) {
      throw new LLMError('config', `模型别名 ${requested} 已停用`, { alias: requested, provider: 'workers-ai' })
    }
    const actualKind = modelKindOf(binding)
    if (expectedKind && actualKind !== expectedKind) {
      throw new LLMError(
        'bad_request',
        `模型别名 ${requested} 的类型是${MODEL_KIND_LABELS[actualKind]}，不能用于${MODEL_KIND_LABELS[expectedKind]}`,
        { alias: requested, provider: 'workers-ai' },
      )
    }
    return { source: 'workers-ai', binding, info: workersAIBindingInfo(binding) }
  }

  const model = extMatches[0]!
  if (!model.enabled) {
    throw new LLMError('config', `模型别名 ${requested} 已停用`, { alias: requested })
  }
  const provider = config.providers.find((item) => item.id === model.provider)
  if (!provider) {
    throw new LLMError('config', `模型别名 ${requested} 指向的供应商 ${model.provider} 不存在`, { alias: requested })
  }
  if (!provider.enabled) {
    throw new LLMError('config', `供应商 ${provider.name} 已停用`, { alias: requested, provider: provider.id })
  }
  const actualKind = modelKindOf(model)
  if (expectedKind && actualKind !== expectedKind) {
    throw new LLMError(
      'bad_request',
      `模型别名 ${requested} 的类型是${MODEL_KIND_LABELS[actualKind]}，不能用于${MODEL_KIND_LABELS[expectedKind]}`,
      { alias: requested, provider: provider.id },
    )
  }
  return { source: 'provider', provider, model, info: modelInfo(provider, model) }
}

/** 按供应商取第一个可用的模型（优先对话模型），给页面「测试供应商」用 */
export function resolveProvider(config: StoredConfig, providerId: string): ResolvedTarget {
  const provider = config.providers.find((item) => item.id === providerId)
  if (!provider) throw new LLMError('config', `供应商 ${providerId} 不存在`, { provider: providerId })
  if (!provider.enabled) throw new LLMError('config', `供应商 ${provider.name} 已停用`, { provider: providerId })
  const enabledModels = config.models.filter((item) => item.provider === providerId && item.enabled)
  const model = enabledModels.find((item) => modelKindOf(item) === 'chat') ?? enabledModels[0]
  if (!model) throw new LLMError('config', `供应商 ${provider.name} 还没有可用的模型别名`, { provider: providerId })
  return { source: 'provider', provider, model, info: modelInfo(provider, model) }
}

export function listModels(
  config: StoredConfig,
  opts: ListModelsOptions & { includeWorkersAI?: boolean } = {},
): ModelInfo[] {
  const filterKind: ModelKind | undefined = opts.all ? undefined : (opts.kind ?? 'chat')
  // 一次建索引，避免 O(n²)：供应商多、别名多时这段在热路径上（调用方每次 listModels 都会走）
  const providers = new Map(config.providers.map((provider) => [provider.id, provider]))
  const out: ModelInfo[] = []
  for (const model of config.models) {
    if (!model.enabled) continue
    const provider = providers.get(model.provider)
    if (!provider?.enabled) continue
    if (filterKind && modelKindOf(model) !== filterKind) continue
    out.push(modelInfo(provider, model))
  }
  if (opts.includeWorkersAI) {
    for (const binding of config.workers_ai_models ?? []) {
      if (!binding.enabled) continue
      if (filterKind && modelKindOf(binding) !== filterKind) continue
      out.push(workersAIBindingInfo(binding))
    }
  }
  return out
}

export function toResolvedModel(target: ResolvedTarget | ResolvedAnyTarget): ResolvedModel {
  if (target.source === 'workers-ai') {
    return { ...target.info, provider_name: 'Workers AI' }
  }
  return { ...target.info, provider_name: target.provider.name }
}
