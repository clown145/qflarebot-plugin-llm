/**
 * 外部 HTTP 供应商的多模态协议适配：文生图、改图、语音识别（STT）、语音合成（TTS）。
 *
 * - OpenAI 兼容（含 `openai` 与 `openai-responses` 供应商）：
 *   - `POST /images/generations`
 *   - `POST /images/edits` (multipart/form-data)
 *   - `POST /audio/transcriptions` (multipart/form-data)
 *   - `POST /audio/speech` (binary -> 分块 Base64)
 * - Google Gemini 原生：
 *   - Gemini 多模态生图/改图：`POST /models/{model}:generateContent` (`responseModalities: ['TEXT', 'IMAGE']`)
 *   - Imagen 文生图：`POST /models/{model}:predict`
 *   - STT / TTS：显式抛 `LLMError('unsupported', ...)`
 * - Anthropic：四类多模态生成/语音接口一律显式抛 `LLMError('unsupported', ...)`
 */

import type {
  GeneratedImage,
  ImageEditRequest,
  ImageGenRequest,
  ImageGenResult,
  SpeakRequest,
  SpeakResult,
  TranscribeRequest,
  TranscribeResult,
  TranscribeSegment,
} from '../contract.js'
import { LIMITS, type ProviderConfig } from '../config/types.js'
import { LLMError, withErrorAttribution } from '../errors.js'
import { safeDetail } from '../http.js'
import { asArray, asNumber, asString, isRecord } from '../json.js'
import {
  MAX_MEDIA_BYTES,
  aspectRatioOrientation,
  base64ToBytes,
  bytesToBase64,
  fetchSafeMediaUrl,
  mimeForAudioFormat,
  normalizeImageDimensions,
  resolveBinaryInput,
  sniffContentType,
} from '../media.js'
import { fetchBinary, fetchJson, type TransportOptions } from '../transport.js'
import { secretList, streamError, type UpstreamContext } from '../upstream.js'
import { openAIHeaders } from './openai.js'
import { endpointUrl, mergeCustomHeaders } from './shared.js'
import type { BuiltRequest, Target } from './types.js'

const OPENAI_STRIP_RE = /\/(?:chat\/completions|responses|images\/generations|images\/edits|audio\/transcriptions|audio\/speech)\/*$/

export function openAIMultimodalUrl(
  baseUrl: string,
  endpoint: '/images/generations' | '/images/edits' | '/audio/transcriptions' | '/audio/speech',
): string {
  const base = baseUrl.trim()
  const split = base.search(/[?#]/)
  const path = split < 0 ? base : base.slice(0, split)
  const suffix = split < 0 ? '' : base.slice(split)
  return endpointUrl(path.replace(OPENAI_STRIP_RE, '') + suffix, endpoint)
}

export function geminiModelActionUrl(baseUrl: string, model: string, action: 'generateContent' | 'predict'): string {
  const url = new URL(baseUrl.trim())
  const cleanModel = model.trim().replace(/^models\//, '')
  const stripped = url.pathname
    .replace(/\/+$/, '')
    .replace(/:(?:streamGenerateContent|generateContent|predict)$/i, '')
    .replace(/\/models(?:\/[^/]+)?$/, '')
  url.pathname = `${stripped}/models/${encodeURIComponent(cleanModel)}:${action}`
  if (url.searchParams.get('alt')?.toLowerCase() === 'sse') {
    url.searchParams.delete('alt')
  }
  return url.toString()
}

function geminiHeaders(provider: ProviderConfig, base: Record<string, string>): Record<string, string> {
  const headers = mergeCustomHeaders(base, provider.headers)
  if (provider.api_key) headers['x-goog-api-key'] = provider.api_key
  return headers
}

export function isImagenModel(model: string): boolean {
  const clean = model.trim().replace(/^models\//, '').toLowerCase()
  return clean.startsWith('imagen-')
}

function withTargetAttribution<T>(target: Target, fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    if (err instanceof LLMError) throw withErrorAttribution(err, target.provider.id, target.model.alias)
    throw err
  }
}

async function withTargetAttributionAsync<T>(target: Target, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof LLMError) throw withErrorAttribution(err, target.provider.id, target.model.alias)
    throw err
  }
}

function requireRemainingMs(deadline: number, transport: TransportOptions, target: Target): number {
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    throw new LLMError('timeout', `上游响应超时（${transport.timeoutMs}ms）`, {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  return remaining
}

function normalizedModelBase(model: string): string {
  const clean = model.trim().toLowerCase()
  const slash = clean.lastIndexOf('/')
  return slash >= 0 ? clean.slice(slash + 1) : clean
}

function isGptImageModel(model: string): boolean {
  const base = normalizedModelBase(model)
  return base.startsWith('gpt-image') || base.startsWith('chatgpt-image')
}

/**
 * 为 OpenAI `/images/generations` 与 `/images/edits` 解析模型合法的 `size`：
 * - 优先尊重调用方显式传入的 `size`（或 `width`+`height`）；
 * - `aspect_ratio` 按模型族映射到 OpenAI 实际接受的固定尺寸档位（避免 SDXL 尺寸触发 400）；
 * - 其余兼容网关上的任意 WxH 模型（如 SDXL / Flux）回退到 `normalizeImageDimensions`。
 */
export function resolveOpenAIImageSize(
  model: string,
  request: Pick<ImageGenRequest, 'size' | 'width' | 'height' | 'aspect_ratio'>,
): string | undefined {
  const dims = normalizeImageDimensions({
    ...(request.size !== undefined ? { size: request.size } : {}),
    ...(request.width !== undefined ? { width: request.width } : {}),
    ...(request.height !== undefined ? { height: request.height } : {}),
  })
  const explicitSize = request.size?.trim()
  if (explicitSize) return explicitSize
  if (dims.width !== undefined && dims.height !== undefined) return `${dims.width}x${dims.height}`

  const orientation = aspectRatioOrientation(request.aspect_ratio)
  if (!orientation) return undefined

  const base = normalizedModelBase(model)
  if (base.startsWith('gpt-image') || base.startsWith('chatgpt-image')) {
    if (orientation === 'landscape') return '1536x1024'
    if (orientation === 'portrait') return '1024x1536'
    return '1024x1024'
  }
  if (base === 'dall-e-3' || base.startsWith('dall-e-3-')) {
    if (orientation === 'landscape') return '1792x1024'
    if (orientation === 'portrait') return '1024x1792'
    return '1024x1024'
  }
  if (base === 'dall-e-2' || base.startsWith('dall-e-2-')) {
    return '1024x1024'
  }
  return normalizeImageDimensions(request).size
}

function appendExtraFormFields(
  form: FormData,
  extra: Record<string, unknown> | undefined,
  blocked: ReadonlySet<string>,
): void {
  if (!extra) return
  for (const [key, value] of Object.entries(extra)) {
    if (blocked.has(key) || value === undefined || value === null) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      form.append(key, String(value))
    }
  }
}

async function parseOpenAIImageResponse(
  json: unknown,
  target: Target,
  options: { fetch: typeof fetch; deadline: number; signal?: AbortSignal; context: UpstreamContext },
): Promise<GeneratedImage[]> {
  if (!isRecord(json)) {
    throw new LLMError('bad_response', '上游图像接口返回的不是 JSON 对象', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  throwIfUpstreamJsonError(json, options.context)
  const items = asArray(json['data'])
  if (items.length === 0) {
    throw new LLMError('bad_response', '上游图像接口未返回任何图片数据', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  const images: GeneratedImage[] = []
  for (const raw of items) {
    if (!isRecord(raw)) continue
    const revisedPrompt = asString(raw['revised_prompt']) || undefined
    const b64 = asString(raw['b64_json'])
    if (b64) {
      const decoded = withTargetAttribution(target, () => base64ToBytes(b64, MAX_MEDIA_BYTES, 'bad_response'))
      const contentType = sniffContentType(decoded.bytes, decoded.contentType ?? 'image/png')
      images.push({
        base64: decoded.base64,
        contentType,
        byteSize: decoded.bytes.byteLength,
        ...(revisedPrompt ? { revised_prompt: revisedPrompt } : {}),
      })
      continue
    }
    const url = asString(raw['url'])
    if (url) {
      const remaining = options.deadline - Date.now()
      if (remaining <= 0) {
        throw new LLMError('timeout', '下载上游生成的图片超时', {
          provider: target.provider.id,
          alias: target.model.alias,
        })
      }
      const fetched = await withTargetAttributionAsync(target, () =>
        fetchSafeMediaUrl(url, {
          fetch: options.fetch,
          timeoutMs: remaining,
          ...(options.signal ? { signal: options.signal } : {}),
          maxBytes: MAX_MEDIA_BYTES,
          fallbackContentType: 'image/png',
          errorCodeOnLimit: 'bad_response',
        }),
      )
      images.push({
        base64: bytesToBase64(fetched.bytes),
        contentType: fetched.contentType,
        byteSize: fetched.bytes.byteLength,
        ...(revisedPrompt ? { revised_prompt: revisedPrompt } : {}),
      })
    }
  }
  if (images.length === 0) {
    throw new LLMError('bad_response', '上游图像接口返回的 data 中不含 b64_json 或 url', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  return images
}

function buildOpenAIGenerateImage(target: Target, request: ImageGenRequest): BuiltRequest {
  const url = openAIMultimodalUrl(target.provider.base_url, '/images/generations')
  const headers = openAIHeaders(target.provider, {
    'content-type': 'application/json',
    accept: 'application/json',
  })
  const size = resolveOpenAIImageSize(target.model.model, request)
  const extra = request.extra_body ?? {}
  const body: Record<string, unknown> = {
    ...extra,
    model: target.model.model,
    prompt: request.prompt,
  }
  if (request.n !== undefined) body['n'] = request.n
  if (size && (request.size !== undefined || body['size'] === undefined)) body['size'] = size
  if (request.quality) body['quality'] = request.quality
  if (request.style) body['style'] = request.style
  if (extra['response_format'] === undefined && !isGptImageModel(target.model.model)) {
    body['response_format'] = 'b64_json'
  }

  function build(params: Record<string, unknown>): BuiltRequest {
    return {
      url,
      init: { method: 'POST', headers, body: JSON.stringify(params) },
      onBadRequest(rejection) {
        if (
          params['response_format'] !== undefined &&
          (rejection.param === 'response_format' || /response_format/i.test(rejection.message))
        ) {
          const { response_format: _dropped, ...rest } = params
          return build(rest)
        }
        return undefined
      },
    }
  }
  return build(body)
}

function throwIfUpstreamJsonError(json: Record<string, unknown>, context: UpstreamContext): void {
  const err = json['error']
  if (typeof err === 'string') {
    if (err.trim()) throw streamError({ message: err }, context)
    return
  }
  if (!isRecord(err)) return
  // 优先保留上游原始 type / 数值 code（如 Gemini 429/401/400）；仅当两者都缺失时才按 status 兜底
  const hasTypeOrCode =
    (typeof err['type'] === 'string' && err['type'].length > 0) ||
    typeof err['code'] === 'number' ||
    (typeof err['code'] === 'string' && err['code'].length > 0)
  let normalized: Record<string, unknown> = err
  if (!hasTypeOrCode && typeof err['status'] === 'string' && err['status']) {
    const statusMap: Record<string, string> = {
      RESOURCE_EXHAUSTED: 'rate_limit',
      UNAUTHENTICATED: 'invalid_api_key',
      PERMISSION_DENIED: 'permission_denied',
      INVALID_ARGUMENT: 'invalid_request',
      NOT_FOUND: 'not_found',
      DEADLINE_EXCEEDED: 'timeout',
    }
    normalized = { ...err, type: statusMap[err['status'].toUpperCase()] ?? err['status'] }
  }
  throw streamError(normalized, context)
}

function parseGeminiGenerateContentImages(
  json: unknown,
  target: Target,
  context: UpstreamContext,
): { images: GeneratedImage[]; text?: string } {
  if (!isRecord(json)) {
    throw new LLMError('bad_response', 'Gemini 图像接口返回的不是 JSON 对象', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  throwIfUpstreamJsonError(json, context)
  const promptFeedback = isRecord(json['promptFeedback'])
    ? json['promptFeedback']
    : isRecord(json['prompt_feedback'])
      ? json['prompt_feedback']
      : undefined
  const blockReason = asString(promptFeedback?.['blockReason']) || asString(promptFeedback?.['block_reason'])
  const blockMessage =
    asString(promptFeedback?.['blockReasonMessage']) || asString(promptFeedback?.['block_reason_message'])
  const candidates = asArray(json['candidates'])
  const images: GeneratedImage[] = []
  const texts: string[] = []
  let finishReason = ''
  let finishMessage = ''
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue
    if (!finishReason) {
      finishReason = asString(candidate['finishReason']) || asString(candidate['finish_reason'])
      finishMessage = asString(candidate['finishMessage']) || asString(candidate['finish_message'])
    }
    const content = isRecord(candidate['content']) ? candidate['content'] : undefined
    const parts = asArray(content?.['parts'])
    for (const part of parts) {
      if (!isRecord(part)) continue
      if (part['thought'] === true) continue
      const partText = asString(part['text'])
      if (partText) texts.push(partText)
      const inline = isRecord(part['inlineData'])
        ? part['inlineData']
        : isRecord(part['inline_data'])
          ? part['inline_data']
          : undefined
      if (!inline) continue
      const mime = asString(inline['mimeType']) || asString(inline['mime_type']) || 'image/png'
      const data = asString(inline['data'])
      if (!data || !mime.toLowerCase().startsWith('image/')) continue
      const decoded = withTargetAttribution(target, () => base64ToBytes(data, MAX_MEDIA_BYTES, 'bad_response'))
      const contentType = sniffContentType(decoded.bytes, mime)
      images.push({
        base64: decoded.base64,
        contentType,
        byteSize: decoded.bytes.byteLength,
      })
    }
  }
  const text = texts.join('').trim() || undefined
  const secrets = secretList(context)
  if (images.length === 0) {
    if (blockReason) {
      throw new LLMError(
        'bad_response',
        `Gemini 拒绝生成图片（${blockReason}${blockMessage ? `：${safeDetail(blockMessage, secrets, 160)}` : ''}）`,
        { provider: target.provider.id, alias: target.model.alias, detail: blockReason },
      )
    }
    if (finishReason && finishReason !== 'STOP') {
      const extra = finishMessage
        ? `：${safeDetail(finishMessage, secrets, 160)}`
        : text
          ? `：${safeDetail(text, secrets, 160)}`
          : ''
      throw new LLMError(
        'bad_response',
        `Gemini 未返回图片（${finishReason}${extra}）`,
        { provider: target.provider.id, alias: target.model.alias, detail: finishReason },
      )
    }
    throw new LLMError(
      'bad_response',
      text ? `Gemini 未返回图片，返回文本：${safeDetail(text, secrets, 160)}` : 'Gemini 响应中不包含图片数据',
      { provider: target.provider.id, alias: target.model.alias },
    )
  }
  return { images, ...(text ? { text } : {}) }
}

function parseImagenPredictImages(json: unknown, target: Target, context: UpstreamContext): GeneratedImage[] {
  if (!isRecord(json)) {
    throw new LLMError('bad_response', 'Imagen 接口返回的不是 JSON 对象', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  throwIfUpstreamJsonError(json, context)
  const predictions = asArray(json['predictions'])
  const images: GeneratedImage[] = []
  const filteredReasons: string[] = []
  for (const item of predictions) {
    if (!isRecord(item)) continue
    const data = asString(item['bytesBase64Encoded'])
    if (!data) {
      const filtered = asString(item['raiFilteredReason'])
      if (filtered) filteredReasons.push(filtered)
      continue
    }
    const mime = asString(item['mimeType']) || 'image/png'
    const decoded = withTargetAttribution(target, () => base64ToBytes(data, MAX_MEDIA_BYTES, 'bad_response'))
    const contentType = sniffContentType(decoded.bytes, mime)
    images.push({
      base64: decoded.base64,
      contentType,
      byteSize: decoded.bytes.byteLength,
    })
  }
  if (images.length === 0) {
    if (filteredReasons.length > 0) {
      const secrets = secretList(context)
      throw new LLMError(
        'bad_response',
        `Imagen 过滤了生成的图片：${safeDetail(filteredReasons.join('；'), secrets, 240)}`,
        { provider: target.provider.id, alias: target.model.alias, detail: safeDetail(filteredReasons[0]!, secrets, 160) },
      )
    }
    throw new LLMError('bad_response', 'Imagen 响应中不包含图片数据', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  return images
}

function buildGeminiImageGenerationConfig(
  request: Pick<ImageGenRequest, 'aspect_ratio' | 'extra_body'>,
): Record<string, unknown> {
  const extraGen = isRecord(request.extra_body?.['generationConfig'])
    ? (request.extra_body?.['generationConfig'] as Record<string, unknown>)
    : {}
  const extraImageConfig = isRecord(extraGen['imageConfig'])
    ? (extraGen['imageConfig'] as Record<string, unknown>)
    : {}
  const imageConfig: Record<string, unknown> = {
    ...extraImageConfig,
    ...(request.aspect_ratio ? { aspectRatio: request.aspect_ratio } : {}),
  }
  return {
    ...extraGen,
    responseModalities: ['TEXT', 'IMAGE'],
    ...(Object.keys(imageConfig).length ? { imageConfig } : {}),
  }
}

export async function executeExternalGenerateImage(
  target: Target,
  request: ImageGenRequest,
  transport: TransportOptions,
  startedAt: number,
): Promise<ImageGenResult> {
  const protocol = target.provider.protocol
  if (protocol === 'anthropic') {
    throw new LLMError('unsupported', 'Anthropic 协议不支持文生图能力', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }

  const deadline = Date.now() + transport.timeoutMs
  const mediaTransport: TransportOptions = { ...transport, maxResponseBytes: LIMITS.media_json_max_bytes }

  if (protocol === 'openai' || protocol === 'openai-responses') {
    const built = withTargetAttribution(target, () => buildOpenAIGenerateImage(target, request))
    const json = await fetchJson(built, mediaTransport)
    const images = await parseOpenAIImageResponse(json, target, {
      fetch: transport.fetch,
      deadline,
      ...(transport.signal ? { signal: transport.signal } : {}),
      context: transport.context,
    })
    const primary = images[0]!
    return {
      base64: primary.base64,
      contentType: primary.contentType,
      byteSize: primary.byteSize,
      images,
      ...(primary.revised_prompt ? { revised_prompt: primary.revised_prompt } : {}),
      alias: target.model.alias,
      provider: target.provider.id,
      model: target.model.model,
      latency_ms: Date.now() - startedAt,
    }
  }

  if (protocol === 'gemini') {
    const headers = geminiHeaders(target.provider, {
      'content-type': 'application/json',
      accept: 'application/json',
    })
    if (isImagenModel(target.model.model)) {
      const extraParams = isRecord(request.extra_body?.['parameters'])
        ? (request.extra_body?.['parameters'] as Record<string, unknown>)
        : {}
      const parameters: Record<string, unknown> = {
        ...extraParams,
        ...(request.n !== undefined ? { sampleCount: request.n } : {}),
        ...(request.aspect_ratio ? { aspectRatio: request.aspect_ratio } : {}),
        ...(request.negative_prompt ? { negativePrompt: request.negative_prompt } : {}),
        ...(request.seed !== undefined
          ? {
              seed: request.seed,
              ...(extraParams['addWatermark'] === undefined ? { addWatermark: false } : {}),
            }
          : {}),
      }
      const body = {
        instances: [{ prompt: request.prompt }],
        parameters,
      }
      const json = await fetchJson(
        {
          url: geminiModelActionUrl(target.provider.base_url, target.model.model, 'predict'),
          init: { method: 'POST', headers, body: JSON.stringify(body) },
        },
        mediaTransport,
      )
      const images = parseImagenPredictImages(json, target, transport.context)
      const primary = images[0]!
      return {
        base64: primary.base64,
        contentType: primary.contentType,
        byteSize: primary.byteSize,
        images,
        alias: target.model.alias,
        provider: target.provider.id,
        model: target.model.model,
        latency_ms: Date.now() - startedAt,
      }
    }

    const extraRest = request.extra_body ? { ...request.extra_body } : {}
    delete extraRest['generationConfig']
    delete extraRest['contents']
    const body: Record<string, unknown> = {
      ...extraRest,
      contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
      generationConfig: buildGeminiImageGenerationConfig(request),
    }
    const json = await fetchJson(
      {
        url: geminiModelActionUrl(target.provider.base_url, target.model.model, 'generateContent'),
        init: { method: 'POST', headers, body: JSON.stringify(body) },
      },
      mediaTransport,
    )
    const parsed = parseGeminiGenerateContentImages(json, target, transport.context)
    const primary = parsed.images[0]!
    return {
      base64: primary.base64,
      contentType: primary.contentType,
      byteSize: primary.byteSize,
      images: parsed.images,
      ...(parsed.text ? { text: parsed.text } : {}),
      alias: target.model.alias,
      provider: target.provider.id,
      model: target.model.model,
      latency_ms: Date.now() - startedAt,
    }
  }

  throw new LLMError('unsupported', `协议 ${protocol} 不支持文生图能力`, {
    provider: target.provider.id,
    alias: target.model.alias,
  })
}

export async function executeExternalEditImage(
  target: Target,
  request: ImageEditRequest,
  transport: TransportOptions,
  startedAt: number,
): Promise<ImageGenResult> {
  const protocol = target.provider.protocol
  if (protocol === 'anthropic') {
    throw new LLMError('unsupported', 'Anthropic 协议不支持改图能力', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  if (protocol === 'gemini' && isImagenModel(target.model.model)) {
    throw new LLMError('unsupported', 'Imagen :predict 接口暂不支持改图，请改用 Gemini 原生图像模型', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }

  const deadline = Date.now() + transport.timeoutMs
  const image = await withTargetAttributionAsync(target, () =>
    resolveBinaryInput(request.image, {
      fetch: transport.fetch,
      timeoutMs: requireRemainingMs(deadline, transport, target),
      ...(transport.signal ? { signal: transport.signal } : {}),
      defaultContentType: 'image/png',
      defaultFilenameBase: 'image',
    }),
  )
  const mask = request.mask !== undefined
    ? await withTargetAttributionAsync(target, () =>
        resolveBinaryInput(request.mask!, {
          fetch: transport.fetch,
          timeoutMs: requireRemainingMs(deadline, transport, target),
          ...(transport.signal ? { signal: transport.signal } : {}),
          defaultContentType: 'image/png',
          defaultFilenameBase: 'mask',
        }),
      )
    : undefined

  const remaining = requireRemainingMs(deadline, transport, target)
  const mediaTransport: TransportOptions = {
    ...transport,
    timeoutMs: remaining,
    maxResponseBytes: LIMITS.media_json_max_bytes,
  }

  if (protocol === 'openai' || protocol === 'openai-responses') {
    const url = openAIMultimodalUrl(target.provider.base_url, '/images/edits')
    const headers = openAIHeaders(target.provider, { accept: 'application/json' })
    const size = withTargetAttribution(target, () => resolveOpenAIImageSize(target.model.model, request))
    const sentResponseFormatInitially =
      !isGptImageModel(target.model.model) || request.extra_body?.['response_format'] !== undefined
    const buildForm = (includeResponseFormat: boolean): FormData => {
      const form = new FormData()
      const blocked = new Set(['model', 'prompt', 'image', 'mask'])
      form.append('model', target.model.model)
      form.append('prompt', request.prompt)
      form.append('image', new Blob([image.bytes], { type: image.contentType }), image.filename)
      if (mask) form.append('mask', new Blob([mask.bytes], { type: mask.contentType }), mask.filename)
      if (request.n !== undefined) {
        form.append('n', String(request.n))
        blocked.add('n')
      }
      if (size) {
        form.append('size', size)
        blocked.add('size')
      }
      if (!includeResponseFormat) {
        blocked.add('response_format')
      } else if (request.extra_body?.['response_format'] === undefined && !isGptImageModel(target.model.model)) {
        form.append('response_format', 'b64_json')
        blocked.add('response_format')
      }
      appendExtraFormFields(form, request.extra_body, blocked)
      return form
    }

    const buildReq = (includeResponseFormat: boolean): BuiltRequest => ({
      url,
      init: { method: 'POST', headers, body: buildForm(includeResponseFormat) },
      onBadRequest(rejection) {
        if (
          includeResponseFormat &&
          sentResponseFormatInitially &&
          (rejection.param === 'response_format' || /response_format/i.test(rejection.message))
        ) {
          return buildReq(false)
        }
        return undefined
      },
    })

    const json = await fetchJson(buildReq(true), mediaTransport)
    const images = await parseOpenAIImageResponse(json, target, {
      fetch: transport.fetch,
      deadline,
      ...(transport.signal ? { signal: transport.signal } : {}),
      context: transport.context,
    })
    const primary = images[0]!
    return {
      base64: primary.base64,
      contentType: primary.contentType,
      byteSize: primary.byteSize,
      images,
      ...(primary.revised_prompt ? { revised_prompt: primary.revised_prompt } : {}),
      alias: target.model.alias,
      provider: target.provider.id,
      model: target.model.model,
      latency_ms: Date.now() - startedAt,
    }
  }

  if (protocol === 'gemini') {
    const headers = geminiHeaders(target.provider, {
      'content-type': 'application/json',
      accept: 'application/json',
    })
    const parts: Record<string, unknown>[] = [
      { text: request.prompt },
      { inlineData: { mimeType: image.contentType, data: image.base64 } },
    ]
    if (mask) {
      parts.push({ inlineData: { mimeType: mask.contentType, data: mask.base64 } })
    }
    const extraRest = request.extra_body ? { ...request.extra_body } : {}
    delete extraRest['generationConfig']
    delete extraRest['contents']
    const body: Record<string, unknown> = {
      ...extraRest,
      contents: [{ role: 'user', parts }],
      generationConfig: buildGeminiImageGenerationConfig(request),
    }
    const json = await fetchJson(
      {
        url: geminiModelActionUrl(target.provider.base_url, target.model.model, 'generateContent'),
        init: { method: 'POST', headers, body: JSON.stringify(body) },
      },
      mediaTransport,
    )
    const parsed = parseGeminiGenerateContentImages(json, target, transport.context)
    const primary = parsed.images[0]!
    return {
      base64: primary.base64,
      contentType: primary.contentType,
      byteSize: primary.byteSize,
      images: parsed.images,
      ...(parsed.text ? { text: parsed.text } : {}),
      alias: target.model.alias,
      provider: target.provider.id,
      model: target.model.model,
      latency_ms: Date.now() - startedAt,
    }
  }

  throw new LLMError('unsupported', `协议 ${protocol} 不支持改图能力`, {
    provider: target.provider.id,
    alias: target.model.alias,
  })
}

export async function executeExternalTranscribe(
  target: Target,
  request: TranscribeRequest,
  transport: TransportOptions,
  startedAt: number,
): Promise<TranscribeResult> {
  const protocol = target.provider.protocol
  if (protocol !== 'openai' && protocol !== 'openai-responses') {
    throw new LLMError('unsupported', `${protocol === 'anthropic' ? 'Anthropic' : 'Google Gemini'} 协议不支持语音识别接口`, {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }

  const deadline = Date.now() + transport.timeoutMs
  const audio = await withTargetAttributionAsync(target, () =>
    resolveBinaryInput(request.audio, {
      fetch: transport.fetch,
      timeoutMs: requireRemainingMs(deadline, transport, target),
      ...(transport.signal ? { signal: transport.signal } : {}),
      defaultContentType: 'audio/mpeg',
      defaultFilenameBase: 'audio',
    }),
  )

  const remaining = requireRemainingMs(deadline, transport, target)

  const url = openAIMultimodalUrl(target.provider.base_url, '/audio/transcriptions')
  const headers = openAIHeaders(target.provider, { accept: 'application/json' })
  const form = new FormData()
  const blocked = new Set(['file', 'model'])
  form.append('file', new Blob([audio.bytes], { type: audio.contentType }), audio.filename)
  form.append('model', target.model.model)
  if (request.language) {
    form.append('language', request.language)
    blocked.add('language')
  }
  if (request.prompt) {
    form.append('prompt', request.prompt)
    blocked.add('prompt')
  }
  if (request.temperature !== undefined) {
    form.append('temperature', String(request.temperature))
    blocked.add('temperature')
  }
  appendExtraFormFields(form, request.extra_body, blocked)

  const json = await fetchJson(
    { url, init: { method: 'POST', headers, body: form } },
    { ...transport, timeoutMs: remaining },
  )
  if (!isRecord(json)) {
    throw new LLMError('bad_response', '上游语音识别接口返回的不是 JSON 对象', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  throwIfUpstreamJsonError(json, transport.context)
  const text = typeof json['text'] === 'string' ? json['text'] : undefined
  if (text === undefined) {
    throw new LLMError('bad_response', '上游语音识别响应缺少 text 字段', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  const language = asString(json['language']) || undefined
  const duration = asNumber(json['duration'])
  const rawSegments = asArray(json['segments'])
  const segments: TranscribeSegment[] = []
  for (const seg of rawSegments) {
    if (!isRecord(seg)) continue
    const segText = asString(seg['text'])
    if (!segText) continue
    const id = asNumber(seg['id'])
    const start = asNumber(seg['start'])
    const end = asNumber(seg['end'])
    segments.push({
      ...(id !== undefined ? { id } : {}),
      ...(start !== undefined ? { start } : {}),
      ...(end !== undefined ? { end } : {}),
      text: segText,
    })
  }
  return {
    text,
    ...(language ? { language } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(segments.length ? { segments } : {}),
    alias: target.model.alias,
    provider: target.provider.id,
    model: target.model.model,
    latency_ms: Date.now() - startedAt,
  }
}

export async function executeExternalSpeak(
  target: Target,
  request: SpeakRequest,
  transport: TransportOptions,
  startedAt: number,
): Promise<SpeakResult> {
  const protocol = target.provider.protocol
  if (protocol !== 'openai' && protocol !== 'openai-responses') {
    throw new LLMError('unsupported', `${protocol === 'anthropic' ? 'Anthropic' : 'Google Gemini'} 协议不支持语音合成接口`, {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }

  const url = openAIMultimodalUrl(target.provider.base_url, '/audio/speech')
  const headers = openAIHeaders(target.provider, {
    'content-type': 'application/json',
    accept: 'audio/*, application/octet-stream',
  })
  const extra = request.extra_body ?? {}
  const body: Record<string, unknown> = {
    ...extra,
    model: target.model.model,
    input: request.text,
    voice: request.voice?.trim() || (typeof extra['voice'] === 'string' && extra['voice'].trim() ? extra['voice'] : 'alloy'),
  }
  if (request.format) body['response_format'] = request.format
  if (request.speed !== undefined) body['speed'] = request.speed

  const res = await fetchBinary(
    { url, init: { method: 'POST', headers, body: JSON.stringify(body) } },
    { ...transport, maxResponseBytes: MAX_MEDIA_BYTES },
  )
  if (res.bytes.byteLength === 0) {
    throw new LLMError('bad_response', '上游语音合成返回内容为空', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  const normalizedContentType = res.contentType.trim().toLowerCase()
  if (
    normalizedContentType === 'application/json' ||
    normalizedContentType === 'text/json' ||
    normalizedContentType.endsWith('+json')
  ) {
    const JSON_ERROR_MAX_BYTES = 64 * 1024
    const slice = res.bytes.byteLength > JSON_ERROR_MAX_BYTES ? res.bytes.subarray(0, JSON_ERROR_MAX_BYTES) : res.bytes
    let parsed: unknown = null
    try {
      parsed = JSON.parse(new TextDecoder().decode(slice))
    } catch {
      parsed = null
    }
    if (isRecord(parsed)) {
      throwIfUpstreamJsonError(parsed, transport.context)
    }
    throw new LLMError('bad_response', '上游返回了 JSON 而非音频数据', {
      provider: target.provider.id,
      alias: target.model.alias,
    })
  }
  const fallbackMime =
    res.contentType && res.contentType !== 'application/octet-stream'
      ? res.contentType
      : mimeForAudioFormat(request.format)
  const contentType = sniffContentType(res.bytes, fallbackMime)
  return {
    base64: bytesToBase64(res.bytes),
    contentType,
    byteSize: res.bytes.byteLength,
    alias: target.model.alias,
    provider: target.provider.id,
    model: target.model.model,
    latency_ms: Date.now() - startedAt,
  }
}
