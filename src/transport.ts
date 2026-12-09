import type { Logger } from '@qqbot/sdk'
import { LLMError, errorMessage, withErrorAttribution } from './errors.js'
import { createAbortHandle, readJsonLimited, safeDetail, sleep, type AbortHandle } from './http.js'
import { LIMITS } from './config/types.js'
import { readBytesLimited } from './media.js'
import type { BuiltRequest } from './protocols/types.js'
import { fetchError, retryDelay, secretList, shouldRetryStatus, upstreamError, type AbortState, type UpstreamContext } from './upstream.js'

/** 非流式响应体上限；再大基本是上游故障，按 §9 的 CPU/内存预算不值得整个读进来 */
export const MAX_RESPONSE_BYTES = LIMITS.response_max_bytes

export interface TransportOptions {
  fetch: typeof fetch
  logger: Logger
  context: UpstreamContext
  timeoutMs: number
  maxRetries: number
  signal?: AbortSignal
  /** 覆写本次请求的响应体字节上限（例如文生图/改图 JSON 响应携带 Base64 载荷时放宽到 12 MiB） */
  maxResponseBytes?: number
}

function logRetry(options: TransportOptions, attempt: number, status: number | undefined, delay: number): void {
  options.logger.warn('llm.retry', {
    provider: options.context.provider,
    alias: options.context.alias,
    attempt: attempt + 1,
    ...(status !== undefined ? { status } : {}),
    delay_ms: delay,
  })
}

function timeout(options: TransportOptions): LLMError {
  return new LLMError('timeout', `上游响应超时（${options.timeoutMs}ms）`, {
    provider: options.context.provider,
    alias: options.context.alias,
  })
}

/**
 * 退避等待。取消必须映射成 LLMError('aborted')，不能把原始 DOMException 漏给调用方：
 * README 约定跨插件读 `err.code`，而 DOMException 的 code 是数字 20，调用方识别不出来。
 * `sleep()` 会 reject，所以这里必须自己 catch 再映射——旧实现把它放在 catch 块里，
 * 异常直接穿透出了 fetchJson/openStream。
 */
async function backoff(delay: number, options: TransportOptions, state: AbortState): Promise<void> {
  try {
    await sleep(delay, options.signal)
  } catch (err) {
    throw fetchError(err, options.context, state.timedOut(), state.parentAborted())
  }
}

/** 非流式：读完 JSON 才返回；重试只发生在拿到响应之前 */
export async function fetchJson(built: BuiltRequest, options: TransportOptions): Promise<unknown> {
  const deadline = Date.now() + options.timeoutMs
  let current = built
  let attempt = 0
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw timeout(options)
    const handle = createAbortHandle(remaining, options.signal)
    try {
      const fetchImpl = options.fetch
      // redirect:'manual'：跨域 302 不会带走 x-api-key（Anthropic 唯一凭据）/Authorization；3xx 按上游错误处理
      const response = await fetchImpl(current.url, { ...current.init, signal: handle.signal, redirect: 'manual' })
      if (!response.ok) {
        const { error, rejection } = await upstreamError(response, options.context, handle)
        const corrected = response.status === 400 && !handle.signal.aborted ? current.onBadRequest?.(rejection) : undefined
        if (corrected) {
          current = corrected
          continue
        }
        if (attempt < options.maxRetries && shouldRetryStatus(response.status) && deadline - Date.now() > 1500) {
          const delay = retryDelay(response.headers.get('retry-after'), attempt, deadline - Date.now())
          logRetry(options, attempt, response.status, delay)
          await backoff(delay, options, handle)
          attempt += 1
          continue
        }
        throw error
      }
      try {
        return await readJsonLimited(response, options.maxResponseBytes ?? MAX_RESPONSE_BYTES)
      } catch (err) {
        if (handle.timedOut() || handle.parentAborted()) {
          throw fetchError(err, options.context, handle.timedOut(), handle.parentAborted())
        }
        if (err instanceof LLMError) {
          throw withErrorAttribution(err, options.context.provider, options.context.alias)
        }
        throw new LLMError('bad_response', `读取上游响应失败：${safeDetail(errorMessage(err), secretList(options.context), 200)}`, {
          provider: options.context.provider,
          alias: options.context.alias,
          cause: err,
        })
      }
    } catch (err) {
      if (err instanceof LLMError) throw err
      const mapped = fetchError(err, options.context, handle.timedOut(), handle.parentAborted())
      if (mapped.code === 'network' && attempt < options.maxRetries && deadline - Date.now() > 1500) {
        const delay = retryDelay(null, attempt, deadline - Date.now())
        logRetry(options, attempt, undefined, delay)
        await backoff(delay, options, handle)
        attempt += 1
        continue
      }
      throw mapped
    } finally {
      handle.cleanup()
    }
  }
}

/** 流式：拿到 2xx 就把 response 与仍在计时的 handle 交给调用方，读完再 cleanup/abort */
export async function openStream(
  built: BuiltRequest,
  options: TransportOptions,
): Promise<{ response: Response; handle: AbortHandle }> {
  const deadline = Date.now() + options.timeoutMs
  let current = built
  let attempt = 0
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw timeout(options)
    const handle = createAbortHandle(remaining, options.signal)
    // 成功拿到 2xx 时把 handle 交给调用方，其余路径一律在这里收尾，避免定时器泄漏
    let handedOff = false
    try {
      const fetchImpl = options.fetch
      // redirect:'manual'：跨域 302 不会带走 x-api-key（Anthropic 唯一凭据）/Authorization；3xx 按上游错误处理
      const response = await fetchImpl(current.url, { ...current.init, signal: handle.signal, redirect: 'manual' })
      if (!response.ok) {
        const { error, rejection } = await upstreamError(response, options.context, handle)
        const corrected = response.status === 400 && !handle.signal.aborted ? current.onBadRequest?.(rejection) : undefined
        if (corrected) {
          current = corrected
          continue
        }
        if (attempt < options.maxRetries && shouldRetryStatus(response.status) && deadline - Date.now() > 1500) {
          const delay = retryDelay(response.headers.get('retry-after'), attempt, deadline - Date.now())
          logRetry(options, attempt, response.status, delay)
          // 退避期间 handle 仍然活着，取消才会被映射成 aborted 而不是原始 DOMException
          await backoff(delay, options, handle)
          attempt += 1
          continue
        }
        throw error
      }
      if (!response.body) {
        throw new LLMError('bad_response', '上游没有返回响应体', {
          provider: options.context.provider,
          alias: options.context.alias,
        })
      }
      handedOff = true
      return { response, handle }
    } catch (err) {
      if (err instanceof LLMError) throw err
      const mapped = fetchError(err, options.context, handle.timedOut(), handle.parentAborted())
      if (mapped.code === 'network' && attempt < options.maxRetries && deadline - Date.now() > 1500) {
        const delay = retryDelay(null, attempt, deadline - Date.now())
        logRetry(options, attempt, undefined, delay)
        await backoff(delay, options, handle)
        attempt += 1
        continue
      }
      throw mapped
    } finally {
      if (!handedOff) handle.cleanup()
    }
  }
}

/** 非流式二进制响应（例如 OpenAI /audio/speech）：复用同一套超时、重试、redirect:'manual' 与脱敏逻辑 */
export async function fetchBinary(
  built: BuiltRequest,
  options: TransportOptions,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const deadline = Date.now() + options.timeoutMs
  const maxBytes = options.maxResponseBytes ?? LIMITS.media_max_bytes
  let current = built
  let attempt = 0
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw timeout(options)
    const handle = createAbortHandle(remaining, options.signal)
    try {
      const fetchImpl = options.fetch
      const response = await fetchImpl(current.url, { ...current.init, signal: handle.signal, redirect: 'manual' })
      if (!response.ok) {
        const { error, rejection } = await upstreamError(response, options.context, handle)
        const corrected = response.status === 400 && !handle.signal.aborted ? current.onBadRequest?.(rejection) : undefined
        if (corrected) {
          current = corrected
          continue
        }
        if (attempt < options.maxRetries && shouldRetryStatus(response.status) && deadline - Date.now() > 1500) {
          const delay = retryDelay(response.headers.get('retry-after'), attempt, deadline - Date.now())
          logRetry(options, attempt, response.status, delay)
          await backoff(delay, options, handle)
          attempt += 1
          continue
        }
        throw error
      }
      try {
        const bytes = await readBytesLimited(response, maxBytes, 'bad_response')
        const contentType = response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
        return { bytes, contentType }
      } catch (err) {
        if (handle.timedOut() || handle.parentAborted()) {
          throw fetchError(err, options.context, handle.timedOut(), handle.parentAborted())
        }
        if (err instanceof LLMError) {
          throw withErrorAttribution(err, options.context.provider, options.context.alias)
        }
        throw new LLMError('bad_response', `读取上游二进制响应失败：${safeDetail(errorMessage(err), secretList(options.context), 200)}`, {
          provider: options.context.provider,
          alias: options.context.alias,
          cause: err,
        })
      }
    } catch (err) {
      if (err instanceof LLMError) throw err
      const mapped = fetchError(err, options.context, handle.timedOut(), handle.parentAborted())
      if (mapped.code === 'network' && attempt < options.maxRetries && deadline - Date.now() > 1500) {
        const delay = retryDelay(null, attempt, deadline - Date.now())
        logRetry(options, attempt, undefined, delay)
        await backoff(delay, options, handle)
        attempt += 1
        continue
      }
      throw mapped
    } finally {
      handle.cleanup()
    }
  }
}
