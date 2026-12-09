/**
 * 可选依赖 `workers-ai` 插件的桥接层（零跨插件源码导入）。
 *
 * 按 QFlareBot 插件规范，不能 npm import `qflarebot-plugin-workers-ai`，
 * 这里只声明最小结构化契约类型，通过 `ctx.service<WorkersAIService>('workers-ai')`
 * 在运行时按需对接。
 */

import type {
  BinaryInput,
  Capability,
  ChatRequest,
  ChatResult,
  FinishReason,
  ImageEditRequest,
  ImageGenRequest,
  ImageGenResult,
  ModelKind,
  PingResult,
  SpeakRequest,
  SpeakResult,
  StreamEvent,
  ToolCall,
  TranscribeRequest,
  TranscribeResult,
  Usage,
} from './contract.js'
import type { WorkersAIBinding } from './config/types.js'
import { LLMError, errorMessage, withErrorAttribution } from './errors.js'
import { safeDetail } from './http.js'
import { isRecord } from './json.js'
import { normalizeImageDimensions } from './media.js'
import { mapHistoryToolNames, mapRequestToolNames, mapResultToolNames, toolNameMapFor } from './toolNames.js'

export type WorkersAIModelCategory = 'chat' | 'image' | 'image-edit' | 'stt' | 'tts' | 'embedding'

export type WorkersAIErrorCode =
  | 'unbound'
  | 'disabled'
  | 'unknown_model'
  | 'bad_request'
  | 'unsupported'
  | 'upstream'
  | 'bad_response'
  | 'timeout'
  | 'ssrf_blocked'

export interface WorkersAIModelInfo {
  alias: string
  modelId: string
  category: WorkersAIModelCategory
  adapter: string
  label: string
  description?: string
  capabilities: string[]
  defaultParams?: Record<string, unknown>
  isDefault: boolean
  isPreset: boolean
}

export interface WorkersAIStatus {
  bound: boolean
  enabled: boolean
  allowArbitraryModels: boolean
  defaultTimeoutMs: number
  defaults: Record<WorkersAIModelCategory, string>
  enabledCount: Record<WorkersAIModelCategory, number>
  totalEnabled: number
}

export interface WorkersAIChatRequest {
  model?: string
  messages: ChatRequest['messages']
  tools?: ChatRequest['tools']
  tool_choice?: ChatRequest['tool_choice']
  temperature?: number
  max_tokens?: number
  top_p?: number
  json?: boolean
  timeout_ms?: number
  extra_body?: Record<string, unknown>
}

export interface WorkersAIChatResult {
  text: string
  reasoning?: string
  tool_calls?: ToolCall[]
  finish_reason?: FinishReason
  alias: string
  model: string
  usage?: Usage
  latency_ms: number
}

export interface WorkersAIImageRequest {
  model?: string
  prompt: string
  negative_prompt?: string
  width?: number
  height?: number
  steps?: number
  guidance?: number
  seed?: number
  timeout_ms?: number
  extra_body?: Record<string, unknown>
}

export interface WorkersAIImageEditRequest {
  model?: string
  prompt: string
  image: BinaryInput
  mask?: BinaryInput
  negative_prompt?: string
  strength?: number
  width?: number
  height?: number
  steps?: number
  guidance?: number
  seed?: number
  timeout_ms?: number
  extra_body?: Record<string, unknown>
}

export interface WorkersAIImageResult {
  base64: string
  contentType: string
  byteSize: number
  alias: string
  model: string
  latency_ms: number
}

export interface WorkersAITranscribeRequest {
  model?: string
  audio: BinaryInput
  language?: string
  prompt?: string
  initial_prompt?: string
  vad_filter?: boolean
  timeout_ms?: number
  extra_body?: Record<string, unknown>
}

export interface WorkersAITranscribeResult {
  text: string
  language?: string
  word_count?: number
  segments?: Array<{ id?: number; start?: number; end?: number; text: string }>
  alias: string
  model: string
  latency_ms: number
}

export interface WorkersAISpeakRequest {
  model?: string
  text: string
  lang?: string
  speaker?: string
  voice?: string
  encoding?: string
  timeout_ms?: number
  extra_body?: Record<string, unknown>
}

export interface WorkersAISpeakResult {
  base64: string
  contentType: string
  byteSize: number
  alias: string
  model: string
  latency_ms: number
}

export interface WorkersAIPingResult {
  ok: boolean
  category: WorkersAIModelCategory
  alias?: string
  model?: string
  latency_ms: number
  detail?: string
  error?: string
  code?: WorkersAIErrorCode
}

export interface WorkersAIService {
  readonly contractVersion: 1
  status(): Promise<WorkersAIStatus>
  listModels(category?: WorkersAIModelCategory): Promise<WorkersAIModelInfo[]>
  resolve(category: WorkersAIModelCategory, aliasOrModel?: string): Promise<WorkersAIModelInfo>
  chat(req: WorkersAIChatRequest): Promise<WorkersAIChatResult>
  generateImage(req: WorkersAIImageRequest): Promise<WorkersAIImageResult>
  editImage(req: WorkersAIImageEditRequest): Promise<WorkersAIImageResult>
  transcribe(req: WorkersAITranscribeRequest): Promise<WorkersAITranscribeResult>
  speak(req: WorkersAISpeakRequest): Promise<WorkersAISpeakResult>
  ping(opts?: { category?: WorkersAIModelCategory; model?: string }): Promise<WorkersAIPingResult>
}

export interface WorkersAIAvailability {
  service: WorkersAIService | null
  reason?: string
}

/**
 * 安全探测可选依赖 `workers-ai`。
 * 框架在可选依赖未安装或已停用时会直接抛错，这里统一收口，绝不影响外部供应商主链路。
 */
export function tryGetWorkersAI(
  ctx: { service?: <T>(name: string) => T } | undefined,
): WorkersAIAvailability {
  if (!ctx?.service) return { service: null, reason: '未安装或未启用 workers-ai 插件' }
  try {
    const svc = ctx.service<WorkersAIService>('workers-ai')
    if (!svc || typeof svc.status !== 'function') {
      return { service: null, reason: 'workers-ai 服务不可用' }
    }
    return { service: svc }
  } catch (err) {
    return { service: null, reason: safeDetail(errorMessage(err), [], 200) }
  }
}

export function isSupportedWorkersAICategory(category: string): category is ModelKind {
  return category === 'chat' || category === 'image' || category === 'image-edit' || category === 'stt' || category === 'tts'
}

/** 把 workers-ai 的能力名映射到 llm 契约词汇（特别是 vision -> image，确保 agent 识别识图模型） */
export function mapWorkersAICapabilities(raw: ReadonlyArray<string> | undefined, kind: ModelKind): Capability[] {
  if (kind !== 'chat') return []
  const out: Capability[] = ['text']
  const push = (cap: Capability) => {
    if (!out.includes(cap)) out.push(cap)
  }
  for (const item of raw ?? []) {
    if (item === 'vision' || item === 'image') push('image')
    else if (item === 'audio') push('audio')
    else if (item === 'tools') push('tools')
    else if (item === 'json') push('json')
    else if (item === 'reasoning') push('reasoning')
  }
  return out
}

/**
 * 跨插件错误映射：不能用 `instanceof WorkersAIError`，按结构化 `.code` 映射为 `LLMError`。
 */
export function mapWorkersAIError(err: unknown, context: { alias?: string } = {}): LLMError {
  if (err instanceof LLMError) return withErrorAttribution(err, 'workers-ai', context.alias)
  const record = isRecord(err) ? err : undefined
  const code = typeof record?.['code'] === 'string' ? record['code'] : undefined
  const rawMessage =
    err instanceof Error ? err.message : typeof record?.['message'] === 'string' ? record['message'] : String(err)
  const message = safeDetail(rawMessage, [], 400) || 'Workers AI 调用失败'
  const status = typeof record?.['status'] === 'number' ? record['status'] : undefined
  const rawDetail = typeof record?.['detail'] === 'string' ? record['detail'] : undefined
  const detail = rawDetail ? safeDetail(rawDetail, [], 400) : undefined
  const options = {
    provider: 'workers-ai',
    ...(context.alias ? { alias: context.alias } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(detail ? { detail } : {}),
    cause: err,
  }
  switch (code) {
    case 'unbound':
    case 'disabled':
      return new LLMError('config', message, options)
    case 'unknown_model':
      return new LLMError('unknown_model', message, options)
    case 'bad_request':
    case 'ssrf_blocked':
      return new LLMError('bad_request', message, options)
    case 'unsupported':
      return new LLMError('unsupported', message, options)
    case 'timeout':
      return new LLMError('timeout', message, options)
    case 'bad_response':
      return new LLMError('bad_response', message, options)
    case 'upstream':
      return new LLMError('upstream', message, options)
    default:
      return new LLMError('upstream', `Workers AI 调用失败：${message}`, options)
  }
}

function assertNotAborted(signal: AbortSignal | undefined, alias: string): void {
  if (signal?.aborted) {
    throw new LLMError('aborted', '请求已取消', { provider: 'workers-ai', alias })
  }
}

async function raceAbort<T>(run: () => Promise<T>, signal: AbortSignal | undefined, alias: string): Promise<T> {
  assertNotAborted(signal, alias)
  const promise = run()
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    throw new LLMError('aborted', '请求已取消', { provider: 'workers-ai', alias })
  }
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      // 取消后若底层异步调用继续 reject，吞掉游离拒绝避免 UnhandledPromiseRejection
      promise.catch(() => {})
      reject(new LLMError('aborted', '请求已取消', { provider: 'workers-ai', alias }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) return
        settled = true
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) return
        settled = true
        reject(err)
      },
    )
  })
}

export async function bridgeWorkersAIChat(
  workersAi: WorkersAIService,
  binding: WorkersAIBinding,
  request: ChatRequest,
  timeoutMs: number,
): Promise<ChatResult> {
  assertNotAborted(request.signal, binding.alias)
  const toolNames = toolNameMapFor(request, 'openai')
  const wireRequest = mapHistoryToolNames(mapRequestToolNames(request, toolNames), toolNames)
  try {
    const res = await raceAbort(
      () =>
        workersAi.chat({
          model: binding.target,
          messages: wireRequest.messages,
          ...(wireRequest.tools?.length ? { tools: wireRequest.tools } : {}),
          ...(wireRequest.tool_choice !== undefined ? { tool_choice: wireRequest.tool_choice } : {}),
          ...(wireRequest.temperature !== undefined ? { temperature: wireRequest.temperature } : {}),
          ...(wireRequest.max_tokens !== undefined ? { max_tokens: wireRequest.max_tokens } : {}),
          ...(wireRequest.top_p !== undefined ? { top_p: wireRequest.top_p } : {}),
          ...(wireRequest.json !== undefined ? { json: wireRequest.json } : {}),
          timeout_ms: timeoutMs,
          ...(wireRequest.extra_body ? { extra_body: wireRequest.extra_body } : {}),
        }),
      request.signal,
      binding.alias,
    )
    const mapped = mapResultToolNames(res.tool_calls, undefined, toolNames)
    const toolCalls = mapped.toolCalls?.length ? mapped.toolCalls : undefined
    return {
      text: res.text,
      ...(res.reasoning !== undefined ? { reasoning: res.reasoning } : {}),
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
      ...(res.finish_reason ? { finish_reason: res.finish_reason } : {}),
      alias: binding.alias,
      provider: 'workers-ai',
      model: res.model || binding.target,
      ...(res.usage ? { usage: res.usage } : {}),
      latency_ms: res.latency_ms,
    }
  } catch (err) {
    throw mapWorkersAIError(err, { alias: binding.alias })
  }
}

/** 将非流式 ChatResult 优雅合成为流式事件序列，保证 stream() 调用方无缝兼容 Workers AI */
export async function* synthesizeStreamEvents(result: ChatResult): AsyncGenerator<StreamEvent> {
  if (result.reasoning) {
    yield { type: 'reasoning_delta', text: result.reasoning }
  }
  if (result.text) {
    yield { type: 'text_delta', text: result.text }
  }
  if (result.tool_calls?.length) {
    for (let index = 0; index < result.tool_calls.length; index += 1) {
      const call = result.tool_calls[index]!
      yield {
        type: 'tool_call_delta',
        index,
        id: call.id,
        name: call.name,
        arguments_delta: call.arguments,
      }
    }
  }
  yield { type: 'done', result }
}

export async function bridgeWorkersAIGenerateImage(
  workersAi: WorkersAIService,
  binding: WorkersAIBinding,
  request: ImageGenRequest,
  timeoutMs: number,
): Promise<ImageGenResult> {
  try {
    const dims = normalizeImageDimensions(request)
    const res = await raceAbort(
      () =>
        workersAi.generateImage({
          model: binding.target,
          prompt: request.prompt,
          ...(request.negative_prompt ? { negative_prompt: request.negative_prompt } : {}),
          ...(dims.width !== undefined ? { width: dims.width } : {}),
          ...(dims.height !== undefined ? { height: dims.height } : {}),
          ...(request.steps !== undefined ? { steps: request.steps } : {}),
          ...(request.guidance !== undefined ? { guidance: request.guidance } : {}),
          ...(request.seed !== undefined ? { seed: request.seed } : {}),
          timeout_ms: timeoutMs,
          ...(request.extra_body ? { extra_body: request.extra_body } : {}),
        }),
      request.signal,
      binding.alias,
    )
    const image = { base64: res.base64, contentType: res.contentType, byteSize: res.byteSize }
    return {
      ...image,
      images: [image],
      alias: binding.alias,
      provider: 'workers-ai',
      model: res.model || binding.target,
      latency_ms: res.latency_ms,
    }
  } catch (err) {
    throw mapWorkersAIError(err, { alias: binding.alias })
  }
}

export async function bridgeWorkersAIEditImage(
  workersAi: WorkersAIService,
  binding: WorkersAIBinding,
  request: ImageEditRequest,
  timeoutMs: number,
): Promise<ImageGenResult> {
  try {
    const dims = normalizeImageDimensions(request)
    const res = await raceAbort(
      () =>
        workersAi.editImage({
          model: binding.target,
          prompt: request.prompt,
          image: request.image,
          ...(request.mask !== undefined ? { mask: request.mask } : {}),
          ...(request.negative_prompt ? { negative_prompt: request.negative_prompt } : {}),
          ...(request.strength !== undefined ? { strength: request.strength } : {}),
          ...(dims.width !== undefined ? { width: dims.width } : {}),
          ...(dims.height !== undefined ? { height: dims.height } : {}),
          ...(request.steps !== undefined ? { steps: request.steps } : {}),
          ...(request.guidance !== undefined ? { guidance: request.guidance } : {}),
          ...(request.seed !== undefined ? { seed: request.seed } : {}),
          timeout_ms: timeoutMs,
          ...(request.extra_body ? { extra_body: request.extra_body } : {}),
        }),
      request.signal,
      binding.alias,
    )
    const image = { base64: res.base64, contentType: res.contentType, byteSize: res.byteSize }
    return {
      ...image,
      images: [image],
      alias: binding.alias,
      provider: 'workers-ai',
      model: res.model || binding.target,
      latency_ms: res.latency_ms,
    }
  } catch (err) {
    throw mapWorkersAIError(err, { alias: binding.alias })
  }
}

export async function bridgeWorkersAITranscribe(
  workersAi: WorkersAIService,
  binding: WorkersAIBinding,
  request: TranscribeRequest,
  timeoutMs: number,
): Promise<TranscribeResult> {
  try {
    const res = await raceAbort(
      () =>
        workersAi.transcribe({
          model: binding.target,
          audio: request.audio,
          ...(request.language ? { language: request.language } : {}),
          ...(request.prompt ? { prompt: request.prompt } : {}),
          ...(request.vad_filter !== undefined ? { vad_filter: request.vad_filter } : {}),
          timeout_ms: timeoutMs,
          ...(request.extra_body ? { extra_body: request.extra_body } : {}),
        }),
      request.signal,
      binding.alias,
    )
    return {
      text: res.text,
      ...(res.language ? { language: res.language } : {}),
      ...(res.segments?.length ? { segments: res.segments } : {}),
      alias: binding.alias,
      provider: 'workers-ai',
      model: res.model || binding.target,
      latency_ms: res.latency_ms,
    }
  } catch (err) {
    throw mapWorkersAIError(err, { alias: binding.alias })
  }
}

export async function bridgeWorkersAISpeak(
  workersAi: WorkersAIService,
  binding: WorkersAIBinding,
  request: SpeakRequest,
  timeoutMs: number,
): Promise<SpeakResult> {
  try {
    const res = await raceAbort(
      () =>
        workersAi.speak({
          model: binding.target,
          text: request.text,
          ...(request.lang ? { lang: request.lang } : {}),
          ...(request.voice ? { voice: request.voice, speaker: request.voice } : {}),
          ...(request.format ? { encoding: request.format } : {}),
          timeout_ms: timeoutMs,
          ...(request.extra_body ? { extra_body: request.extra_body } : {}),
        }),
      request.signal,
      binding.alias,
    )
    return {
      base64: res.base64,
      contentType: res.contentType,
      byteSize: res.byteSize,
      alias: binding.alias,
      provider: 'workers-ai',
      model: res.model || binding.target,
      latency_ms: res.latency_ms,
    }
  } catch (err) {
    throw mapWorkersAIError(err, { alias: binding.alias })
  }
}

export async function bridgeWorkersAIPing(
  workersAi: WorkersAIService,
  binding: WorkersAIBinding,
): Promise<PingResult> {
  try {
    const res = await workersAi.ping({ category: binding.kind, model: binding.target })
    return {
      ok: res.ok,
      latency_ms: res.latency_ms,
      alias: binding.alias,
      provider: 'workers-ai',
      model: res.model || binding.target,
      ...(res.detail ? { text: res.detail } : {}),
      ...(res.error ? { error: safeDetail(res.error, [], 400) } : {}),
    }
  } catch (err) {
    const mapped = mapWorkersAIError(err, { alias: binding.alias })
    return {
      ok: false,
      latency_ms: 0,
      alias: binding.alias,
      provider: 'workers-ai',
      model: binding.target,
      error: mapped.message,
    }
  }
}
