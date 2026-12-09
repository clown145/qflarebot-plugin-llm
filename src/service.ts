import type { Logger, PluginContext } from '@qqbot/sdk'
import type {
  ChatRequest,
  ChatResult,
  FinishReason,
  ImageEditRequest,
  ImageGenRequest,
  ImageGenResult,
  LLMService,
  ListModelsOptions,
  ModelInfo,
  ModelKind,
  PingResult,
  ReasoningSignature,
  ResolvedModel,
  SpeakRequest,
  SpeakResult,
  StreamEvent,
  ThoughtSignature,
  ToolCall,
  TranscribeRequest,
  TranscribeResult,
  Usage,
} from './contract.js'
import type { ModelConfig, ProviderConfig, StoredConfig } from './config/types.js'
import { LIMITS, defaultAliasForKind, modelKindOf } from './config/types.js'
import {
  listModels as listConfiguredModels,
  resolveAnyTarget,
  resolveProvider,
  toResolvedModel,
  type ResolvedAnyTarget,
  type ResolvedTarget,
} from './config/resolve.js'
import { withDefaultModel } from './commands/switch.js'
import { LLMError, errorFields, errorMessage, isAbortError, withErrorAttribution } from './errors.js'
import { mergeUsage } from './protocols/shared.js'
import { adapterFor } from './protocols/registry.js'
import {
  executeExternalEditImage,
  executeExternalGenerateImage,
  executeExternalSpeak,
  executeExternalTranscribe,
  isImagenModel,
} from './protocols/multimodal.js'
import type { BuiltRequest, ParsedResponse, ProtocolAdapter } from './protocols/types.js'
import { validateChatRequest } from './request.js'
import { isMetadataHost } from './config/validate.js'
import { mapHistoryToolNames, mapRequestToolNames, mapResultToolNames, toolNameMapFor, type ToolNameMap } from './toolNames.js'
import { CONFIG_READ_FAILED, createConfigStore, type ConfigStore, type LoadedConfig } from './store.js'
import { fetchJson, openStream, type TransportOptions } from './transport.js'
import { fetchError, secretList, type UpstreamContext } from './upstream.js'
import { safeDetail, urlSecrets } from './http.js'
import { normalizeImageDimensions } from './media.js'
import { isRecord } from './json.js'
import * as thinking from './protocols/thinking.js'
import {
  bridgeWorkersAIChat,
  bridgeWorkersAIEditImage,
  bridgeWorkersAIGenerateImage,
  bridgeWorkersAIPing,
  bridgeWorkersAISpeak,
  bridgeWorkersAITranscribe,
  synthesizeStreamEvents,
  tryGetWorkersAI,
  type WorkersAIService,
} from './workersAiBridge.js'

const streamEncoder = new TextEncoder()

export interface LLMOptions {
  store: ConfigStore
  logger: Logger
  fetch?: typeof fetch
  /** 可选注入的 workers-ai 服务；省略时视为未安装 */
  workersAi?: WorkersAIService | null
}

/**
 * 用插件的 KV、logger 与可选的 workers-ai 依赖构造服务实例。
 *
 * 命令层、路由层和 `services` 工厂共用这一处，不要再写成 `ctx.service<LLM>('llm')`：
 * 本插件只在 `depends` 里声明了可选的 `workers-ai`，没有（也不该）声明自己提供的 `llm` 服务；
 * `tryGetWorkersAI` 会捕获可选依赖未安装/未启用时的抛错，确保主链路始终不受影响。
 */
export function createLLM(
  ctx: Pick<PluginContext, 'kv' | 'logger'> & { service?: PluginContext['service'] },
): LLM {
  const { service: workersAi } = tryGetWorkersAI(ctx)
  return new LLM({ store: createConfigStore(ctx), logger: ctx.logger, workersAi })
}

interface Prepared {
  config: StoredConfig
  provider: ProviderConfig
  model: ModelConfig
  adapter: ProtocolAdapter
  request: ChatRequest
  /** 内部工具名 ↔ 上游 wire 名；单次调用有效 */
  toolNames: ToolNameMap
  timeoutMs: number
  maxRetries: number
}

/** 提供 llm 服务：解析别名、拼协议请求、处理超时/重试/流式；不执行工具、不存会话 */
export class LLM implements LLMService {
  readonly contractVersion: 1 = 1
  private readonly store: ConfigStore
  private readonly logger: Logger
  private readonly fetchImpl: typeof fetch
  private readonly workersAi: WorkersAIService | null
  private configPromise?: Promise<LoadedConfig>
  private workersAiReadyPromise?: Promise<boolean>

  constructor(options: LLMOptions) {
    this.store = options.store
    this.logger = options.logger
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.workersAi = options.workersAi ?? null
  }

  async listModels(opts?: ListModelsOptions): Promise<ModelInfo[]> {
    const loaded = await this.load()
    if (loaded.readFailed) throw new LLMError('config', CONFIG_READ_FAILED)
    // 配置损坏时和 chat/resolve 保持一致：抛 config，而不是让调用方以为「没有模型」
    if (loaded.corrupt) throw new LLMError('config', '配置损坏；请打开面板的「LLM 接口」页面重新保存')
    const hasBindings = Boolean(loaded.config.workers_ai_models?.some((item) => item.enabled))
    const includeWorkersAI = hasBindings ? await this.isWorkersAIReady() : false
    return listConfiguredModels(loaded.config, { ...opts, includeWorkersAI })
  }

  async resolve(alias?: string, opts?: { kind?: ModelKind }): Promise<ResolvedModel> {
    const config = await this.requireConfig()
    const target =
      opts?.kind === 'image-edit'
        ? resolveEditTarget(config, alias)
        : resolveAnyTarget(config, alias, opts)
    if (target.source === 'workers-ai') {
      this.requireWorkersAI(target.binding.alias)
      if (!(await this.isWorkersAIReady())) {
        throw new LLMError(
          'config',
          `模型别名 ${target.binding.alias} 依赖 workers-ai 插件，但 workers-ai 当前未就绪（请检查是否已启用并绑定 AI）`,
          { alias: target.binding.alias, provider: 'workers-ai' },
        )
      }
    }
    return toResolvedModel(target)
  }

  async chat(request: ChatRequest): Promise<ChatResult> {
    validateChatRequest(request)
    const config = await this.requireConfig()
    const resolved = resolveAnyTarget(config, request.model, { kind: 'chat' })
    const startedAt = Date.now()

    if (resolved.source === 'workers-ai') {
      const workersAi = this.requireWorkersAI(resolved.binding.alias)
      const timeoutMs = this.resolveTimeout(request.timeout_ms, undefined, config.request_timeout_ms)
      try {
        const result = await bridgeWorkersAIChat(workersAi, resolved.binding, request, timeoutMs)
        this.logger.info('llm.chat', {
          provider: result.provider,
          alias: result.alias,
          model: result.model,
          ms: result.latency_ms,
          ...(result.finish_reason ? { finish: result.finish_reason } : {}),
          ...(result.usage?.input_tokens !== undefined ? { input_tokens: result.usage.input_tokens } : {}),
          ...(result.usage?.output_tokens !== undefined ? { output_tokens: result.usage.output_tokens } : {}),
        })
        return result
      } catch (err) {
        this.logger.warn('llm.chat', {
          provider: 'workers-ai',
          alias: resolved.binding.alias,
          model: resolved.binding.target,
          ms: Date.now() - startedAt,
          ...errorFields(err),
        })
        throw err
      }
    }

    const prepared = this.prepareExternal(config, resolved, request)
    const built = this.build(prepared, false)

    let json: unknown
    try {
      json = await fetchJson(built, this.transport(prepared))
    } catch (err) {
      this.logError('llm.chat', prepared, startedAt, err)
      throw err
    }

    let parsed: ParsedResponse
    try {
      parsed = prepared.adapter.parseResponse(json, this.upstreamContext(prepared))
    } catch (err) {
      const error = err instanceof LLMError
        ? withErrorAttribution(err, prepared.provider.id, prepared.model.alias)
        : new LLMError('bad_response', `解析上游响应失败：${safeDetail(errorMessage(err), secretList(this.upstreamContext(prepared)), 200)}`, {
            provider: prepared.provider.id,
            alias: prepared.model.alias,
            cause: err,
          })
      this.logError('llm.chat', prepared, startedAt, error)
      throw error
    }

    if (!parsed.text && !parsed.toolCalls?.length && !parsed.reasoning && !parsed.finishReason) {
      const error = new LLMError('bad_response', '上游没有返回内容', {
        provider: prepared.provider.id,
        alias: prepared.model.alias,
      })
      this.logError('llm.chat', prepared, startedAt, error)
      throw error
    }

    const result = this.result(prepared, parsed, startedAt)
    this.logSuccess('llm.chat', prepared, result)
    return result
  }

  async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    validateChatRequest(request)
    const config = await this.requireConfig()
    const resolved = resolveAnyTarget(config, request.model, { kind: 'chat' })
    const startedAt = Date.now()

    if (resolved.source === 'workers-ai') {
      const workersAi = this.requireWorkersAI(resolved.binding.alias)
      const timeoutMs = this.resolveTimeout(request.timeout_ms, undefined, config.request_timeout_ms)
      let result: ChatResult
      try {
        result = await bridgeWorkersAIChat(workersAi, resolved.binding, request, timeoutMs)
      } catch (err) {
        this.logger.warn('llm.stream', {
          provider: 'workers-ai',
          alias: resolved.binding.alias,
          model: resolved.binding.target,
          ms: Date.now() - startedAt,
          ...errorFields(err),
        })
        throw err
      }
      this.logger.info('llm.stream', {
        provider: result.provider,
        alias: result.alias,
        model: result.model,
        ms: result.latency_ms,
        synthesized: true,
      })
      yield* synthesizeStreamEvents(result)
      return
    }

    const prepared = this.prepareExternal(config, resolved, request)
    const built = this.build(prepared, true)

    let opened: Awaited<ReturnType<typeof openStream>>
    try {
      opened = await openStream(built, this.transport(prepared))
    } catch (err) {
      this.logError('llm.stream', prepared, startedAt, err)
      throw err
    }

    const { response, handle } = opened
    const body = response.body
    if (!body) {
      handle.cleanup()
      const error = new LLMError('bad_response', '上游没有返回响应体', {
        provider: prepared.provider.id,
        alias: prepared.model.alias,
      })
      this.logError('llm.stream', prepared, startedAt, error)
      throw error
    }

    let text = ''
    let reasoning = ''
    let hasReasoning = false
    let ended = false
    /** Gemini 思考签名集合（文本与工具调用 part）；调用方要保存并在下一轮回传 */
    const thoughtSignatures: ThoughtSignature[] = []
    /** Anthropic 思考签名集合（thinking / redacted_thinking）；多轮工具调用必须回传 */
    const reasoningSignatures: ReasoningSignature[] = []
    const calls: (ToolCall | undefined)[] = []
    let usage: Usage | undefined
    let finishReason: FinishReason | undefined
    let streamedBytes = 0

    const count = (value: string | undefined): void => {
      if (!value) return
      streamedBytes += streamEncoder.encode(value).byteLength
      if (streamedBytes > LIMITS.stream_max_bytes) {
        throw new LLMError('bad_response', `上游流式内容超过 ${LIMITS.stream_max_bytes / 1024 / 1024} MB 上限`, {
          provider: prepared.provider.id,
          alias: prepared.model.alias,
        })
      }
    }

    try {
      // 把完整上游上下文传给适配器：流内 error / 安全拦截事件需要脱敏与归因
      for await (const event of prepared.adapter.parseStream(body, this.upstreamContext(prepared))) {
        if (event.type === 'text_delta') {
          count(event.text)
          text += event.text
          yield { type: 'text_delta', text: event.text }
        } else if (event.type === 'reasoning_delta') {
          hasReasoning = true
          count(event.text)
          reasoning += event.text
          yield { type: 'reasoning_delta', text: event.text }
        } else if (event.type === 'tool_call_delta') {
          if (event.index < 0 || event.index > 63) {
            throw new LLMError('bad_response', `工具调用索引 ${event.index} 超出支持范围（0–63）`, {
              provider: prepared.provider.id,
              alias: prepared.model.alias,
            })
          }
          count(event.id)
          count(event.name)
          count(event.argumentsDelta)
          // 上游给的是 wire 名，对外一律换成内部名：调用方拿它去自己的工具表里查，
          // 拿到 `time_now` 会查不到（插件定义的是 `time.now`）。
          const internalName = event.name ? prepared.toolNames.toInternal(event.name) : undefined
          const current: ToolCall = calls[event.index] ?? { id: '', name: '', arguments: '' }
          if (event.id) current.id = event.id
          if (internalName) current.name = internalName
          if (event.argumentsDelta) current.arguments += event.argumentsDelta
          calls[event.index] = current
          yield {
            type: 'tool_call_delta',
            index: event.index,
            ...(event.id ? { id: event.id } : {}),
            ...(internalName ? { name: internalName } : {}),
            ...(event.argumentsDelta ? { arguments_delta: event.argumentsDelta } : {}),
          }
        } else if (event.type === 'thought_signature') {
          const { type: _type, ...signature } = event
          count(signature.signature)
          // 签名里若带 tool_name，那是上游名；对外统一用内部名，
          // 这样调用方保存后下一轮回传时与非流式路径的字段口径一致
          const mappedSignature =
            signature.tool_name === undefined
              ? signature
              : { ...signature, tool_name: prepared.toolNames.toInternal(signature.tool_name) }
          thoughtSignatures.push(mappedSignature)
          yield { type: 'thought_signature', ...mappedSignature }
        } else if (event.type === 'reasoning_signature') {
          const { type: _type, ...signature } = event
          count(signature.thinking)
          count(signature.signature)
          count(signature.data)
          count(signature.id)
          for (const part of signature.summary ?? []) count(part)
          reasoningSignatures.push(signature)
          yield { type: 'reasoning_signature', ...signature }
        } else if (event.type === 'usage') {
          usage = mergeUsage(usage, event.usage)
        } else if (event.type === 'finish') {
          finishReason = event.reason
          if (event.discardToolCalls) calls.length = 0
        } else if (event.type === 'end') {
          ended = true
        }
      }
      // EOF 只代表连接关闭；没有协议结束标记或 finish reason 时不能提交残缺结果。
      if (!ended && !finishReason) {
        throw new LLMError('bad_response', '上游流式响应提前结束，未收到完成标记', {
          provider: prepared.provider.id,
          alias: prepared.model.alias,
        })
      }
    } catch (err) {
      let error: LLMError
      if (handle.timedOut() || handle.parentAborted()) {
        error = fetchError(err, this.upstreamContext(prepared), handle.timedOut(), handle.parentAborted())
      } else if (err instanceof LLMError) {
        error = withErrorAttribution(err, prepared.provider.id, prepared.model.alias)
      } else if (isAbortError(err)) {
        error = fetchError(err, this.upstreamContext(prepared), handle.timedOut(), handle.parentAborted())
      } else {
        error = new LLMError(
          'bad_response',
          `读取上游流失败：${safeDetail(errorMessage(err), secretList(this.upstreamContext(prepared)), 200)}`,
          {
            provider: prepared.provider.id,
            alias: prepared.model.alias,
            cause: err,
          },
        )
      }
      this.logError('llm.stream', prepared, startedAt, error)
      throw error
    } finally {
      handle.cleanup()
      handle.abort()
      await body.cancel().catch(() => {})
    }

    const toolCalls = calls.flatMap((call, index) => {
      if (!call?.name) return []
      return [{ id: call.id || `call_${index}`, name: call.name, arguments: call.arguments || '{}' }]
    })
    if (!text && !toolCalls.length && !reasoning && !finishReason) {
      const error = new LLMError('bad_response', '上游没有返回内容', {
        provider: prepared.provider.id,
        alias: prepared.model.alias,
      })
      this.logError('llm.stream', prepared, startedAt, error)
      throw error
    }

    const result = this.result(
      prepared,
      {
        text,
        ...(hasReasoning ? { reasoning } : {}),
        ...(thoughtSignatures.length ? { thoughtSignatures } : {}),
        ...(reasoningSignatures.length ? { reasoningSignatures } : {}),
        ...(toolCalls.length ? { toolCalls } : {}),
        ...(finishReason ? { finishReason } : {}),
        ...(usage ? { usage } : {}),
      },
      startedAt,
    )
    this.logSuccess('llm.stream', prepared, result)
    yield { type: 'done', result }
  }

  async generateImage(request: ImageGenRequest): Promise<ImageGenResult> {
    if (!request || typeof request.prompt !== 'string' || !request.prompt.trim()) {
      throw new LLMError('bad_request', 'prompt 不能为空')
    }
    if (request.n !== undefined && (!Number.isInteger(request.n) || request.n < 1 || request.n > 4)) {
      throw new LLMError('bad_request', 'n 必须是 1–4 之间的整数')
    }
    normalizeImageDimensions(request)
    const config = await this.requireConfig()
    const resolved = resolveAnyTarget(config, request.model, { kind: 'image' })
    const startedAt = Date.now()

    if (resolved.source === 'workers-ai') {
      const workersAi = this.requireWorkersAI(resolved.binding.alias)
      const timeoutMs = this.resolveTimeout(request.timeout_ms, undefined, config.request_timeout_ms)
      try {
        const result = await bridgeWorkersAIGenerateImage(workersAi, resolved.binding, request, timeoutMs)
        this.logger.info('llm.generateImage', {
          provider: result.provider,
          alias: result.alias,
          model: result.model,
          ms: result.latency_ms,
          bytes: result.byteSize,
        })
        return result
      } catch (err) {
        this.logger.warn('llm.generateImage', {
          provider: 'workers-ai',
          alias: resolved.binding.alias,
          model: resolved.binding.target,
          ms: Date.now() - startedAt,
          ...errorFields(err),
        })
        throw err
      }
    }

    assertNotMetadataHost(resolved.provider.base_url, resolved.provider.id, resolved.model.alias)
    const transport = this.externalTransport(config, resolved, request.timeout_ms, request.signal)
    try {
      const result = await executeExternalGenerateImage(resolved, request, transport, startedAt)
      this.logger.info('llm.generateImage', {
        provider: result.provider,
        alias: result.alias,
        model: result.model,
        ms: result.latency_ms,
        count: result.images.length,
        bytes: result.byteSize,
      })
      return result
    } catch (err) {
      const error = this.normalizeExternalError(err, transport.context)
      this.logger.warn('llm.generateImage', {
        provider: resolved.provider.id,
        alias: resolved.model.alias,
        model: resolved.model.model,
        ms: Date.now() - startedAt,
        ...errorFields(error),
      })
      throw error
    }
  }

  async editImage(request: ImageEditRequest): Promise<ImageGenResult> {
    if (!request || typeof request.prompt !== 'string' || !request.prompt.trim()) {
      throw new LLMError('bad_request', 'prompt 不能为空')
    }
    if (request.image === undefined || request.image === null) {
      throw new LLMError('bad_request', 'image 不能为空')
    }
    if (request.n !== undefined && (!Number.isInteger(request.n) || request.n < 1 || request.n > 4)) {
      throw new LLMError('bad_request', 'n 必须是 1–4 之间的整数')
    }
    normalizeImageDimensions(request)
    const config = await this.requireConfig()
    const resolved = resolveEditTarget(config, request.model)
    const startedAt = Date.now()

    if (resolved.source === 'workers-ai') {
      const workersAi = this.requireWorkersAI(resolved.binding.alias)
      const timeoutMs = this.resolveTimeout(request.timeout_ms, undefined, config.request_timeout_ms)
      try {
        const result = await bridgeWorkersAIEditImage(workersAi, resolved.binding, request, timeoutMs)
        this.logger.info('llm.editImage', {
          provider: result.provider,
          alias: result.alias,
          model: result.model,
          ms: result.latency_ms,
          bytes: result.byteSize,
        })
        return result
      } catch (err) {
        this.logger.warn('llm.editImage', {
          provider: 'workers-ai',
          alias: resolved.binding.alias,
          model: resolved.binding.target,
          ms: Date.now() - startedAt,
          ...errorFields(err),
        })
        throw err
      }
    }

    assertNotMetadataHost(resolved.provider.base_url, resolved.provider.id, resolved.model.alias)
    const transport = this.externalTransport(config, resolved, request.timeout_ms, request.signal)
    try {
      const result = await executeExternalEditImage(resolved, request, transport, startedAt)
      this.logger.info('llm.editImage', {
        provider: result.provider,
        alias: result.alias,
        model: result.model,
        ms: result.latency_ms,
        count: result.images.length,
        bytes: result.byteSize,
      })
      return result
    } catch (err) {
      const error = this.normalizeExternalError(err, transport.context)
      this.logger.warn('llm.editImage', {
        provider: resolved.provider.id,
        alias: resolved.model.alias,
        model: resolved.model.model,
        ms: Date.now() - startedAt,
        ...errorFields(error),
      })
      throw error
    }
  }

  async transcribe(request: TranscribeRequest): Promise<TranscribeResult> {
    if (!request || request.audio === undefined || request.audio === null) {
      throw new LLMError('bad_request', 'audio 不能为空')
    }
    const config = await this.requireConfig()
    const resolved = resolveAnyTarget(config, request.model, { kind: 'stt' })
    const startedAt = Date.now()

    if (resolved.source === 'workers-ai') {
      const workersAi = this.requireWorkersAI(resolved.binding.alias)
      const timeoutMs = this.resolveTimeout(request.timeout_ms, undefined, config.request_timeout_ms)
      try {
        const result = await bridgeWorkersAITranscribe(workersAi, resolved.binding, request, timeoutMs)
        this.logger.info('llm.transcribe', {
          provider: result.provider,
          alias: result.alias,
          model: result.model,
          ms: result.latency_ms,
        })
        return result
      } catch (err) {
        this.logger.warn('llm.transcribe', {
          provider: 'workers-ai',
          alias: resolved.binding.alias,
          model: resolved.binding.target,
          ms: Date.now() - startedAt,
          ...errorFields(err),
        })
        throw err
      }
    }

    assertNotMetadataHost(resolved.provider.base_url, resolved.provider.id, resolved.model.alias)
    const transport = this.externalTransport(config, resolved, request.timeout_ms, request.signal)
    try {
      const result = await executeExternalTranscribe(resolved, request, transport, startedAt)
      this.logger.info('llm.transcribe', {
        provider: result.provider,
        alias: result.alias,
        model: result.model,
        ms: result.latency_ms,
      })
      return result
    } catch (err) {
      const error = this.normalizeExternalError(err, transport.context)
      this.logger.warn('llm.transcribe', {
        provider: resolved.provider.id,
        alias: resolved.model.alias,
        model: resolved.model.model,
        ms: Date.now() - startedAt,
        ...errorFields(error),
      })
      throw error
    }
  }

  async speak(request: SpeakRequest): Promise<SpeakResult> {
    if (!request || typeof request.text !== 'string' || !request.text.trim()) {
      throw new LLMError('bad_request', 'text 不能为空')
    }
    if (request.speed !== undefined && (!Number.isFinite(request.speed) || request.speed < 0.25 || request.speed > 4)) {
      throw new LLMError('bad_request', 'speed 应在 0.25–4.0 之间')
    }
    const config = await this.requireConfig()
    const resolved = resolveAnyTarget(config, request.model, { kind: 'tts' })
    const startedAt = Date.now()

    if (resolved.source === 'workers-ai') {
      const workersAi = this.requireWorkersAI(resolved.binding.alias)
      const timeoutMs = this.resolveTimeout(request.timeout_ms, undefined, config.request_timeout_ms)
      try {
        const result = await bridgeWorkersAISpeak(workersAi, resolved.binding, request, timeoutMs)
        this.logger.info('llm.speak', {
          provider: result.provider,
          alias: result.alias,
          model: result.model,
          ms: result.latency_ms,
          bytes: result.byteSize,
        })
        return result
      } catch (err) {
        this.logger.warn('llm.speak', {
          provider: 'workers-ai',
          alias: resolved.binding.alias,
          model: resolved.binding.target,
          ms: Date.now() - startedAt,
          ...errorFields(err),
        })
        throw err
      }
    }

    assertNotMetadataHost(resolved.provider.base_url, resolved.provider.id, resolved.model.alias)
    const transport = this.externalTransport(config, resolved, request.timeout_ms, request.signal)
    try {
      const result = await executeExternalSpeak(resolved, request, transport, startedAt)
      this.logger.info('llm.speak', {
        provider: result.provider,
        alias: result.alias,
        model: result.model,
        ms: result.latency_ms,
        bytes: result.byteSize,
      })
      return result
    } catch (err) {
      const error = this.normalizeExternalError(err, transport.context)
      this.logger.warn('llm.speak', {
        provider: resolved.provider.id,
        alias: resolved.model.alias,
        model: resolved.model.model,
        ms: Date.now() - startedAt,
        ...errorFields(error),
      })
      throw error
    }
  }

  async ping(options: { alias?: string; provider?: string } = {}): Promise<PingResult> {
    let alias = options.alias?.trim() ?? ''
    let providerId = options.provider?.trim() ?? ''
    let secrets: Array<string | undefined> = []
    try {
      const config = await this.requireConfig()
      if (!alias && providerId === 'workers-ai') {
        const enabledBindings = (config.workers_ai_models ?? []).filter((item) => item.enabled)
        const defaultWaiChat = config.default_model
          ? enabledBindings.find((item) => item.alias === config.default_model && modelKindOf(item) === 'chat')
          : undefined
        const picked =
          defaultWaiChat ??
          enabledBindings.find((item) => modelKindOf(item) === 'chat') ??
          enabledBindings[0]
        if (!picked) {
          return {
            ok: false,
            latency_ms: 0,
            provider: 'workers-ai',
            error: '还没有启用的 Workers AI 模型别名',
          }
        }
        alias = picked.alias
      } else if (!alias && providerId) {
        alias = resolveProvider(config, providerId).model.alias
      } else if (!alias) {
        alias = config.default_model
      }
      if (!alias) return { ok: false, latency_ms: 0, ...(providerId ? { provider: providerId } : {}), error: '没有可测试的模型别名' }

      const target = resolveAnyTarget(config, alias)
      if (target.source === 'workers-ai') {
        providerId = 'workers-ai'
        const workersAi = this.requireWorkersAI(target.binding.alias)
        return await bridgeWorkersAIPing(workersAi, target.binding)
      }

      providerId = target.provider.id
      const headerSecrets = Object.values(target.provider.headers ?? {}).filter(
        (v): v is string => typeof v === 'string' && v.length > 0,
      )
      secrets = [target.provider.api_key, ...headerSecrets, ...urlSecrets(target.provider.base_url)]
      const configured = target.provider.timeout_ms ?? config.request_timeout_ms
      // 健康检查只需要极小的一次往返；上限再收一档，别让它吃掉事件预算
      const timeout = Math.min(configured, 10000)
      const kind = modelKindOf(target.model)

      if (kind === 'tts') {
        const res = await this.speak({ model: alias, text: 'ping', timeout_ms: timeout })
        return {
          ok: true,
          latency_ms: res.latency_ms,
          alias,
          provider: res.provider,
          model: res.model,
          text: `语音合成正常（${res.contentType}，${res.byteSize} B）`,
        }
      }
      if (kind === 'image') {
        const res = await this.generateImage({
          model: alias,
          prompt: 'a tiny blue dot on a white background',
          timeout_ms: Math.min(configured, LIMITS.call_timeout_max),
        })
        return {
          ok: true,
          latency_ms: res.latency_ms,
          alias,
          provider: res.provider,
          model: res.model,
          text: `文生图正常（${res.contentType}，${res.byteSize} B）`,
        }
      }
      if (kind === 'image-edit' || kind === 'stt') {
        assertNotMetadataHost(target.provider.base_url, target.provider.id, alias)
        if (target.provider.protocol === 'anthropic') {
          throw new LLMError('unsupported', 'Anthropic 协议不支持该多模态能力', { provider: providerId, alias })
        }
        if (target.provider.protocol === 'gemini' && kind === 'stt') {
          throw new LLMError('unsupported', 'Google Gemini 协议不支持语音识别接口', { provider: providerId, alias })
        }
        if (target.provider.protocol === 'gemini' && kind === 'image-edit' && isImagenModel(target.model.model)) {
          return {
            ok: false,
            latency_ms: 0,
            alias,
            provider: target.provider.id,
            model: target.model.model,
            error: 'Imagen 仅支持文生图，不支持改图',
          }
        }
        return {
          ok: true,
          latency_ms: 0,
          alias,
          provider: target.provider.id,
          model: target.model.model,
          text: '配置有效；该类型需要在多模态测试区上传图片或音频进行真实调用',
        }
      }

      // **ping 的极小请求体也要服从思考字段的硬约束。**
      //
      // 过去这里硬编码 `max_tokens: 16` + `temperature: 0`：
      // - Anthropic 开了思考时，`budget_tokens`（≥1024）必须严格小于 `max_tokens`，
      //   16 直接 400「max_tokens must be greater than budget_tokens」；
      //   而且思考开启时 `temperature` 只能是 1，0 同样 400。
      // - Gemini 2.5 的 `maxOutputTokens` 必须大于 `thinkingBudget`，16 < 8192 也 400。
      //
      // 所以先按与 chat 完全相同的规则算出合法的输出上限，再决定要不要带 temperature。
      const effort = thinking.effectiveEffort({}, target.model)
      const anthropicPlan = target.provider.protocol === 'anthropic'
        ? thinking.planAnthropicOutput({ effort, requestedMaxTokens: 16, outputCap: target.model.max_output_tokens })
        : undefined
      const geminiPlan = target.provider.protocol === 'gemini'
        ? thinking.planGeminiOutput({
            effort,
            model: target.model.model,
            requestedMaxTokens: 16,
            outputCap: target.model.max_output_tokens,
          })
        : undefined
      const maxTokens = anthropicPlan?.maxTokens ?? geminiPlan?.maxTokens ?? 16
      // OpenAI 的部分模型不接受 temperature: 0；让测试连接使用常规聊天的设置。
      // Anthropic 开启思考时也不指定探测温度，其余情况维持 0。
      const thinkingOn = Boolean(anthropicPlan?.thinking)
      const temperature = target.provider.protocol === 'openai' || target.provider.protocol === 'openai-responses' || thinkingOn ? undefined : 0
      const result = await this.chat({
        model: alias,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: maxTokens,
        ...(temperature !== undefined ? { temperature } : {}),
        timeout_ms: timeout,
      })
      return {
        ok: true,
        latency_ms: result.latency_ms,
        alias,
        provider: result.provider,
        model: result.model,
        ...(result.text ? { text: result.text } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      }
    } catch (err) {
      return {
        ok: false,
        latency_ms: 0,
        ...(alias ? { alias } : {}),
        // 只有解析出供应商时才带上；早期错误（配置读失败）没有供应商
        ...(providerId ? { provider: providerId } : {}),
        error: safeDetail(errorMessage(err), secrets, 400),
      }
    }
  }

  /**
   * 当前默认模型的别名。
   *
   * 仅返回配置里显式设置的 `default_model`（未设置时为空串），与 `resolveAnyTarget`
   * 行为一致；不退回 `models[0]`，避免 `/llm` 误标首个模型为激活或让 `/llm use 1` 误判 noop。
   */
  async currentModel(): Promise<string> {
    const config = await this.requireConfig()
    return config.default_model.trim()
  }

  async setDefaultModel(alias: string): Promise<void> {
    const config = await this.requireConfig()
    const models = await this.listModels({ kind: 'chat' })
    if (!models.some((model) => model.alias === alias)) {
      throw new LLMError('config', `没有名为 ${alias} 的可用模型`)
    }

    const next = withDefaultModel(config, alias)
    const outcome = this.store.compareAndWrite
      ? await this.store.compareAndWrite(next, config.version)
      : (await this.store.write(next), 'written' as const)
    this.configPromise = undefined
    if (outcome === 'read-failed') throw new LLMError('config', CONFIG_READ_FAILED)
    if (outcome === 'conflict') {
      throw new LLMError('config', '配置刚被别处修改，请重试 /llm use（面板刷新后再试更稳妥）')
    }
  }

  private async isWorkersAIReady(): Promise<boolean> {
    if (!this.workersAi) return false
    this.workersAiReadyPromise ??= this.workersAi
      .status()
      .then((status) => Boolean(status.bound && status.enabled))
      .catch(() => false)
    return this.workersAiReadyPromise
  }

  private requireWorkersAI(alias: string): WorkersAIService {
    if (!this.workersAi) {
      throw new LLMError(
        'config',
        `模型别名 ${alias} 依赖 workers-ai 插件，但当前未安装或未启用 workers-ai`,
        { alias, provider: 'workers-ai' },
      )
    }
    return this.workersAi
  }

  private resolveTimeout(reqTimeout: number | undefined, providerTimeout: number | undefined, configTimeout: number): number {
    const configured = reqTimeout ?? providerTimeout ?? configTimeout
    return Math.min(
      Math.max(Number.isFinite(configured) ? configured : 15000, LIMITS.timeout_min),
      LIMITS.call_timeout_max,
    )
  }

  private resolveRetries(configRetries: number): number {
    const retries = Number.isFinite(configRetries) ? configRetries : 1
    return Math.min(Math.max(Math.trunc(retries), 0), LIMITS.max_retries)
  }

  private externalTransport(
    config: StoredConfig,
    target: ResolvedTarget,
    reqTimeout: number | undefined,
    signal: AbortSignal | undefined,
  ): TransportOptions {
    const timeoutMs = this.resolveTimeout(reqTimeout, target.provider.timeout_ms, config.request_timeout_ms)
    const maxRetries = this.resolveRetries(config.max_retries)
    const headerSecrets = Object.entries(target.provider.headers ?? {})
      .map(([, value]) => value)
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
    const secrets = [...headerSecrets, ...urlSecrets(target.provider.base_url)]
    const context: UpstreamContext = {
      provider: target.provider.id,
      alias: target.model.alias,
      timeoutMs,
      ...(target.provider.api_key ? { apiKey: target.provider.api_key } : {}),
      ...(secrets.length ? { secrets } : {}),
    }
    return {
      fetch: this.fetchImpl,
      logger: this.logger,
      context,
      timeoutMs,
      maxRetries,
      ...(signal ? { signal } : {}),
    }
  }

  private load(): Promise<LoadedConfig> {
    this.configPromise ??= this.store.read()
    return this.configPromise
  }

  private async requireConfig(): Promise<StoredConfig> {
    const loaded = await this.load()
    if (loaded.readFailed) throw new LLMError('config', CONFIG_READ_FAILED)
    if (loaded.corrupt) {
      throw new LLMError('config', '配置损坏；请打开面板的「LLM 接口」页面重新保存')
    }
    return loaded.config
  }

  private prepareExternal(config: StoredConfig, target: ResolvedTarget, request: ChatRequest): Prepared {
    const adapter = adapterFor(target.provider.protocol)

    if (request.tools?.length && !adapter.capabilities.includes('tools')) {
      throw new LLMError('unsupported', `${adapter.label} 不支持工具调用`, {
        provider: target.provider.id,
        alias: target.model.alias,
      })
    }
    if (request.json && !adapter.capabilities.includes('json')) {
      throw new LLMError('unsupported', `${adapter.label} 不支持 JSON 输出`, {
        provider: target.provider.id,
        alias: target.model.alias,
      })
    }

    const timeoutMs = this.resolveTimeout(request.timeout_ms, target.provider.timeout_ms, config.request_timeout_ms)
    const maxRetries = this.resolveRetries(config.max_retries)

    const effective: ChatRequest = { ...request, model: target.model.alias }
    const temperature = target.model.temperature
    if (effective.temperature === undefined && temperature !== undefined && temperature >= 0 && temperature <= 2) {
      effective.temperature = temperature
    }
    const maxTokens = target.model.max_tokens
    if (effective.max_tokens === undefined && maxTokens !== undefined && Number.isInteger(maxTokens) && maxTokens > 0) {
      effective.max_tokens = maxTokens
    }
    if (effective.reasoning_effort === undefined && target.model.reasoning_effort !== undefined) {
      effective.reasoning_effort = target.model.reasoning_effort
    }

    const toolNames = toolNameMapFor(effective, target.provider.protocol)

    return {
      config,
      provider: target.provider,
      model: target.model,
      adapter,
      request: effective,
      toolNames,
      timeoutMs,
      maxRetries,
    }
  }

  private upstreamContext(prepared: Prepared): UpstreamContext {
    // 自定义请求头里可能放凭据（如 Azure 的 api-key）；一并加入脱敏列表，避免上游回显时泄漏。
    // base_url 的查询串/片段同样可能带 key（自建网关的 `?key=…`），也收进来——
    // 网络错误的 message 常带整条 URL（见 upstream.ts 的 fetchError）。
    const headerSecrets = Object.entries(prepared.provider.headers ?? {}).map(([, value]) => value).filter((v): v is string => typeof v === 'string' && v.length > 0)
    const secrets = [...headerSecrets, ...urlSecrets(prepared.provider.base_url)]
    return {
      provider: prepared.provider.id,
      alias: prepared.model.alias,
      timeoutMs: prepared.timeoutMs,
      ...(prepared.provider.api_key ? { apiKey: prepared.provider.api_key } : {}),
      ...(secrets.length ? { secrets } : {}),
    }
  }

  private transport(prepared: Prepared): TransportOptions {
    return {
      fetch: this.fetchImpl,
      logger: this.logger,
      context: this.upstreamContext(prepared),
      timeoutMs: prepared.timeoutMs,
      maxRetries: prepared.maxRetries,
      ...(prepared.request.signal ? { signal: prepared.request.signal } : {}),
    }
  }

  private normalizeExternalError(err: unknown, ctx: UpstreamContext): LLMError {
    if (err instanceof LLMError) {
      return withErrorAttribution(err, ctx.provider, ctx.alias)
    }
    return new LLMError(
      'upstream',
      safeDetail(errorMessage(err), secretList(ctx), 200) || '调用失败',
      { provider: ctx.provider, alias: ctx.alias, cause: err },
    )
  }

  private build(prepared: Prepared, stream: boolean): BuiltRequest {
    try {
      // 发出去之前再过一道元数据地址检查。
      //
      // 保存时已经校验过（`checkBaseUrl`），这里是纵深防御：配置可能来自导入、
      // 手工改 KV、或未来某条绕过校验的新路径。元数据地址能拿到实例凭证，
      // 值得在真正发请求前再拦一次——**即使这个供应商开着 allow_http**。
      assertNotMetadataHost(prepared.provider.base_url, prepared.provider.id, prepared.model.alias)
      // 发出去的名字必须是 wire 名：tools 列表、tool_choice、以及历史里回填的 tool_calls。
      // 三者都用同一个映射，保证「这一轮发的名字」与「上一轮回填的名字」对得上。
      const wireRequest = mapHistoryToolNames(mapRequestToolNames(prepared.request, prepared.toolNames), prepared.toolNames)
      return prepared.adapter.buildChat({ provider: prepared.provider, model: prepared.model }, wireRequest, stream, {
        // 适配器的结构性告警（如 Anthropic 思考下 tool_choice 被降级）落到插件日志
        warn: (message, data) => this.logger.warn('llm.request', { message, ...(isRecord(data) ? data : { data }) }),
      })
    } catch (err) {
      if (err instanceof LLMError) throw withErrorAttribution(err, prepared.provider.id, prepared.model.alias)
      throw new LLMError(
        'bad_request',
        `构造上游请求失败：${safeDetail(errorMessage(err), secretList(this.upstreamContext(prepared)), 200)}`,
        {
          provider: prepared.provider.id,
          alias: prepared.model.alias,
          cause: err,
        },
      )
    }
  }

  private result(prepared: Prepared, parsed: ParsedResponse, startedAt: number): ChatResult {
    // 上游给的是 wire 名，调用方只认自己定义的名字：这里换回去（含 Gemini 签名里的 tool_name）
    const mapped = mapResultToolNames(parsed.toolCalls, parsed.thoughtSignatures, prepared.toolNames)
    const toolCalls = mapped.toolCalls?.length ? mapped.toolCalls : undefined
    const finish = parsed.finishReason ?? (toolCalls ? 'tool_calls' : undefined)
    const reasoningSignatures = parsed.reasoningSignatures?.length ? parsed.reasoningSignatures : undefined
    return {
      text: parsed.text,
      ...(parsed.reasoning !== undefined ? { reasoning: parsed.reasoning } : {}),
      ...(mapped.thoughtSignatures?.length ? { thought_signatures: mapped.thoughtSignatures } : {}),
      ...(reasoningSignatures ? { reasoning_signatures: reasoningSignatures } : {}),
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
      ...(finish ? { finish_reason: finish } : {}),
      alias: prepared.model.alias,
      provider: prepared.provider.id,
      model: prepared.model.model,
      ...(parsed.usage ? { usage: parsed.usage } : {}),
      latency_ms: Date.now() - startedAt,
    }
  }

  private logSuccess(event: string, prepared: Prepared, result: ChatResult): void {
    this.logger.info(event, {
      provider: result.provider,
      alias: result.alias,
      model: result.model,
      ms: result.latency_ms,
      ...(result.finish_reason ? { finish: result.finish_reason } : {}),
      ...(result.usage?.input_tokens !== undefined ? { input_tokens: result.usage.input_tokens } : {}),
      ...(result.usage?.cached_tokens !== undefined ? { cached_tokens: result.usage.cached_tokens } : {}),
      ...(result.usage?.output_tokens !== undefined ? { output_tokens: result.usage.output_tokens } : {}),
    })
  }

  private logError(event: string, prepared: Prepared, startedAt: number, err: unknown): void {
    this.logger.warn(event, {
      provider: prepared.provider.id,
      alias: prepared.model.alias,
      model: prepared.model.model,
      ms: Date.now() - startedAt,
      ...errorFields(err),
    })
  }
}

/**
 * 判断一个外部文生图模型是否天然兼任改图。
 *
 * OpenAI（`gpt-image-1`、`dall-e-2` 及兼容网关）与 Gemini 原生图像模型（`gemini-2.5-flash-image` 等）
 * 的同一个模型名同时支持文生图与改图；允许在 `editImage()` 中直接复用 `kind: 'image'` 别名，
 * 避免用户为同一外部模型重复配置两遍。
 *
 * Workers AI 的 `image` 与 `image-edit` 对应独立适配器与启用槽位，不适用此复用；
 * Anthropic 与 Gemini `imagen-*` 均不支持改图，同样排除。
 */
export function supportsDualImageEdit(target: ResolvedAnyTarget): boolean {
  if (target.source !== 'provider') return false
  if (modelKindOf(target.model) !== 'image') return false
  const protocol = target.provider.protocol
  return (
    protocol === 'openai' ||
    protocol === 'openai-responses' ||
    (protocol === 'gemini' && !isImagenModel(target.model.model))
  )
}

function assertExternalEditSupported(target: ResolvedAnyTarget): ResolvedAnyTarget {
  if (target.source === 'provider') {
    if (target.provider.protocol === 'anthropic') {
      throw new LLMError('unsupported', 'Anthropic 协议不支持改图能力', {
        provider: target.provider.id,
        alias: target.model.alias,
      })
    }
    if (target.provider.protocol === 'gemini' && isImagenModel(target.model.model)) {
      throw new LLMError('unsupported', 'Imagen :predict 接口暂不支持改图，请改用 Gemini 原生图像模型', {
        provider: target.provider.id,
        alias: target.model.alias,
      })
    }
  }
  return target
}

function resolveEditTarget(config: StoredConfig, alias?: string): ResolvedAnyTarget {
  const explicit = alias?.trim() ?? ''
  if (explicit) {
    try {
      return assertExternalEditSupported(resolveAnyTarget(config, explicit, { kind: 'image-edit' }))
    } catch (err) {
      if (!(err instanceof LLMError) || err.code !== 'bad_request') throw err
      const candidate = resolveAnyTarget(config, explicit)
      if (supportsDualImageEdit(candidate)) return candidate
      if (candidate.source === 'provider' && modelKindOf(candidate.model) === 'image') {
        assertExternalEditSupported(candidate)
      }
      throw err
    }
  }

  const defaultEdit = defaultAliasForKind(config, 'image-edit')
  if (defaultEdit) {
    return assertExternalEditSupported(resolveAnyTarget(config, undefined, { kind: 'image-edit' }))
  }

  const defaultImage = defaultAliasForKind(config, 'image')
  if (defaultImage) {
    try {
      const candidate = resolveAnyTarget(config, defaultImage, { kind: 'image' })
      if (supportsDualImageEdit(candidate)) return candidate
    } catch {
      // 默认文生图别名无效/已停用/不兼容时，保持原有的「未设置默认改图模型别名」配置错误
    }
  }

  return resolveAnyTarget(config, undefined, { kind: 'image-edit' })
}

/**
 * 发请求前的元数据地址兜底检查（纵深防御）。
 *
 * 保存路径的 `checkBaseUrl` 已经拦过，但配置也可能来自导入或手工改 KV。
 * 这里再判一次，避免任何一条路径把请求送到云元数据服务上——
 * 那个地址能换到实例凭证，`allow_http` 也不该放行它。
 */
function assertNotMetadataHost(baseUrl: string, providerId: string, alias?: string): void {
  let hostname: string
  try {
    hostname = new URL(baseUrl).hostname
  } catch {
    return // 地址本身非法会在 buildChat 里报出来，这里不重复处理
  }
  if (isMetadataHost(hostname)) {
    throw new LLMError('bad_request', `供应商 ${providerId} 的接口地址指向云元数据服务，已拒绝`, {
      provider: providerId,
      ...(alias ? { alias } : {}),
    })
  }
}
