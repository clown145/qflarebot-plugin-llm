/**
 * 多模态二进制媒体工具：安全分块 Base64、魔数嗅探、大小上限与严格 SSRF 远程拉取。
 *
 * 不依赖 R2：图片/音频以纯 Base64 或内存字节在内存里流转，
 * 严格卡死单次 6 MiB 上限，避免 Workers 内存超限或递归展开爆栈。
 */

import type { BinaryInput } from './contract.js'
import { LIMITS } from './config/types.js'
import { isMetadataHost, isPrivateHost, parseIpv6Groups } from './config/validate.js'
import { LLMError, errorMessage, isAbortError } from './errors.js'
import { createAbortHandle, safeDetail, urlSecrets } from './http.js'

export const MAX_MEDIA_BYTES = LIMITS.media_max_bytes
const MAX_REDIRECTS = 3
const BASE64_CHUNK = 0x8000

/** 面向任意 WxH 图像后端（如 Workers AI SDXL / Flux）的宽高比参考分辨率；OpenAI 模型走独立白名单尺寸映射 */
const ASPECT_DIMENSIONS: Record<string, [number, number]> = {
  '1:1': [1024, 1024],
  '16:9': [1344, 768],
  '9:16': [768, 1344],
  '4:3': [1152, 896],
  '3:4': [896, 1152],
  '3:2': [1248, 832],
  '2:3': [832, 1248],
}

export interface ResolvedBinary {
  bytes: Uint8Array
  base64: string
  contentType: string
  byteSize: number
  filename: string
}

/** 分块编码 Base64：避免 `String.fromCharCode(...bytes)` 在 >64 KB 媒体上触发栈溢出 */
export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return ''
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK) {
    const slice = bytes.subarray(offset, Math.min(offset + BASE64_CHUNK, bytes.byteLength))
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(''))
}

export function parseDataUri(raw: string): { contentType?: string; base64: string } | undefined {
  const match = /^data:([^;,]+)?(?:;[^;,]*)*;base64,([\s\S]*)$/i.exec(raw.trim())
  if (!match) return undefined
  const contentType = match[1]?.trim() || undefined
  const base64 = (match[2] ?? '').trim()
  return { ...(contentType ? { contentType } : {}), base64 }
}

/**
 * 解码 Base64 / Data URI 为字节数组，解码前先按长度估算提前拦截超限输入。
 */
export function base64ToBytes(
  raw: string,
  maxBytes = MAX_MEDIA_BYTES,
  errorCode: 'bad_request' | 'bad_response' = 'bad_request',
): { bytes: Uint8Array; base64: string; contentType?: string } {
  const trimmed = raw.trim()
  if (!trimmed) throw new LLMError(errorCode, '媒体 Base64 内容不能为空')
  const dataUri = parseDataUri(trimmed)
  const cleaned = (dataUri ? dataUri.base64 : trimmed).replace(/\s+/g, '')
  if (!cleaned) throw new LLMError(errorCode, '媒体 Base64 内容不能为空')

  // 预估解码后字节数，在 atob 分配大字符串之前提前拦截 DoS 载荷
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  const estimated = Math.floor((cleaned.length * 3) / 4) - padding
  if (estimated > maxBytes) {
    throw new LLMError(errorCode, `媒体大小超过 ${Math.round(maxBytes / 1024 / 1024)} MiB 上限`)
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
    throw new LLMError(errorCode, '媒体内容不是合法的 Base64 编码')
  }

  let binary: string
  try {
    binary = atob(cleaned)
  } catch {
    throw new LLMError(errorCode, '媒体内容不是合法的 Base64 编码')
  }
  if (binary.length === 0) throw new LLMError(errorCode, '媒体内容为空')
  if (binary.length > maxBytes) {
    throw new LLMError(errorCode, `媒体大小超过 ${Math.round(maxBytes / 1024 / 1024)} MiB 上限`)
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return {
    bytes,
    base64: cleaned,
    ...(dataUri?.contentType ? { contentType: dataUri.contentType } : {}),
  }
}

/** 按文件头魔数嗅探常见图片与音频 MIME 类型；识别不出时退回 fallback */
export function sniffContentType(bytes: Uint8Array, fallback: string): string {
  if (bytes.byteLength >= 4) {
    // PNG: 89 50 4E 47
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
    // GIF: GIF87a / GIF89a
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
    // RIFF....WEBP / WAVE
    if (
      bytes.byteLength >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46
    ) {
      if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
      if (bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) return 'audio/wav'
    }
    // OGG: OggS
    if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return 'audio/ogg'
    // FLAC: fLaC
    if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return 'audio/flac'
    // WebM / EBML: 1A 45 DF A3
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'audio/webm'
    // MP3: ID3 tag；frame sync 与 ADTS AAC 需区分（raw PCM 跳过 frame sync 嗅探避免 0xFF 采样误判）
    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return 'audio/mpeg'
    const fallbackMime = fallback.split(';')[0]?.trim().toLowerCase() ?? ''
    if (fallbackMime !== 'audio/pcm' && bytes[0] === 0xff) {
      const b1 = bytes[1]!
      // ADTS AAC: 12-bit sync (0xFFF) + MPEG ID (bit 3) + layer=00 (bits 2..1)
      if ((b1 & 0xf6) === 0xf0) return 'audio/aac'
      // MP3 frame sync: 11-bit sync (0xFFE) + version != reserved (01) + layer != reserved (00)
      if ((b1 & 0xe0) === 0xe0 && (b1 & 0x18) !== 0x08 && (b1 & 0x06) !== 0x00) return 'audio/mpeg'
    }
    // ISO BMFF (....ftyp)：按 major brand 区分 HEIC / AVIF 与 MP4 / M4A 音频
    if (
      bytes.byteLength >= 8 &&
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70
    ) {
      if (bytes.byteLength >= 12) {
        const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!).toLowerCase()
        if (brand === 'avif' || brand === 'avis') return 'image/avif'
        if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'hevx') return 'image/heic'
        if (brand === 'mif1' || brand === 'msf1') {
          return fallbackMime.startsWith('image/') ? fallback : 'image/heif'
        }
      }
      return 'audio/mp4'
    }
  }
  return fallback
}

export function extensionForContentType(contentType: string): string {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  switch (mime) {
    case 'image/png':
      return 'png'
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg'
    case 'image/webp':
      return 'webp'
    case 'image/gif':
      return 'gif'
    case 'image/avif':
      return 'avif'
    case 'image/heic':
      return 'heic'
    case 'image/heif':
      return 'heif'
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'mp3'
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return 'wav'
    case 'audio/ogg':
    case 'audio/opus':
      return 'ogg'
    case 'audio/flac':
    case 'audio/x-flac':
      return 'flac'
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
      return 'm4a'
    case 'audio/aac':
      return 'aac'
    case 'audio/webm':
      return 'webm'
    default:
      return 'bin'
  }
}

export function mimeForAudioFormat(format: string | undefined): string {
  switch (format?.trim().toLowerCase()) {
    case 'wav':
      return 'audio/wav'
    case 'opus':
    case 'ogg':
      return 'audio/ogg'
    case 'flac':
      return 'audio/flac'
    case 'aac':
      return 'audio/aac'
    case 'pcm':
      return 'audio/pcm'
    case 'mp3':
    default:
      return 'audio/mpeg'
  }
}

function isRestrictedIpv4(a: number, b: number, c: number): boolean {
  return (
    (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
    (a === 192 && b === 0 && c === 0) || // IETF 协议保留段 192.0.0.0/24
    (a === 198 && (b === 18 || b === 19)) || // 基准测试段 198.18.0.0/15
    a >= 224 // 组播/保留段 224.0.0.0/3
  )
}

function isRestrictedHost(hostname: string): boolean {
  if (isMetadataHost(hostname) || isPrivateHost(hostname)) return true
  if (hostname.startsWith('[')) {
    if (!hostname.endsWith(']')) return true
    const groups = parseIpv6Groups(hostname.slice(1, -1))
    if (!groups || groups.length !== 8) return true
    // 组播、已弃用站点本地与 IPv6 过渡/兼容前缀（NAT64、IPv4 翻译、IPv4 兼容、6to4、Teredo）一律禁止远程拉取
    const isSiteLocal = (groups[0]! & 0xffc0) === 0xfec0 // fec0::/10（已弃用站点本地地址）
    const isMulticast = (groups[0]! & 0xff00) === 0xff00 // ff00::/8
    const isNat64WellKnown =
      groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 // 64:ff9b::/96
    const isNat64Local = groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001 // 64:ff9b:1::/48
    const isIpv4Translated =
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0 // ::ffff:0:0:0/96
    const isIpv4Compatible =
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 // ::/96
    const is6to4 = groups[0] === 0x2002 // 2002::/16
    const isTeredo = groups[0] === 0x2001 && groups[1] === 0x0000 // 2001::/32（Teredo）
    if (
      isSiteLocal ||
      isMulticast ||
      isNat64WellKnown ||
      isNat64Local ||
      isIpv4Translated ||
      isIpv4Compatible ||
      is6to4 ||
      isTeredo
    ) {
      return true
    }
    // IPv4 映射地址 ::ffff:0:0/96：按内嵌 IPv4 再过一遍扩展受限网段
    if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
      const hi = groups[6]!
      const lo = groups[7]!
      return isRestrictedIpv4((hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff)
    }
    return false
  }
  const cleaned = hostname.replace(/\.+$/, '').toLowerCase()
  if (
    cleaned === 'localhost' ||
    cleaned.endsWith('.localhost') ||
    cleaned.endsWith('.local') ||
    cleaned.endsWith('.internal') ||
    cleaned === 'localdomain' ||
    cleaned.endsWith('.localdomain') ||
    cleaned === 'metadata' ||
    cleaned === 'metadata.goog' ||
    cleaned.endsWith('.metadata.goog')
  ) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(cleaned)
  if (ipv4) {
    return isRestrictedIpv4(Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]))
  }
  return false
}

/** 媒体远程拉取专用 SSRF 防线：仅允许公网 HTTPS，禁凭据、禁内网/回环/元数据/内网域名 */
export function assertSafePublicHttpsUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim()
  if (!trimmed || /\s/.test(trimmed)) {
    throw new LLMError('bad_request', '媒体 URL 格式非法')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new LLMError('bad_request', '媒体 URL 格式非法')
  }
  if (parsed.protocol !== 'https:') {
    throw new LLMError('bad_request', '媒体 URL 只支持公网 HTTPS 地址')
  }
  if (parsed.username || parsed.password) {
    throw new LLMError('bad_request', '媒体 URL 不能包含用户名或密码')
  }
  if (isRestrictedHost(parsed.hostname)) {
    throw new LLMError('bad_request', '媒体 URL 指向内网、回环或元数据地址，已拒绝')
  }
  return parsed
}

/** 流式读取响应字节并在超过 maxBytes 时立即中断，避免内存暴涨 */
export async function readBytesLimited(
  response: Response,
  maxBytes = MAX_MEDIA_BYTES,
  errorCode: 'bad_request' | 'bad_response' = 'bad_response',
): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new LLMError(errorCode, `媒体大小超过 ${Math.round(maxBytes / 1024 / 1024)} MiB 上限`)
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new LLMError(errorCode, `媒体大小超过 ${Math.round(maxBytes / 1024 / 1024)} MiB 上限`)
    }
    return buf
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new LLMError(errorCode, `媒体大小超过 ${Math.round(maxBytes / 1024 / 1024)} MiB 上限`)
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // ignore
    }
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export interface FetchMediaOptions {
  fetch: typeof fetch
  timeoutMs: number
  signal?: AbortSignal
  maxBytes?: number
  fallbackContentType: string
  errorCodeOnLimit?: 'bad_request' | 'bad_response'
}

/** 安全下载远程媒体：手工跟进最多 3 次重定向，每一跳都重新做公网 HTTPS + SSRF 校验 */
export async function fetchSafeMediaUrl(
  rawUrl: string,
  options: FetchMediaOptions,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new LLMError('timeout', '下载远程媒体超时')
  }
  const deadline = Date.now() + options.timeoutMs
  let current = assertSafePublicHttpsUrl(rawUrl)
  const secrets = new Set<string>(urlSecrets(rawUrl))

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new LLMError('timeout', '下载远程媒体超时')
    const handle = createAbortHandle(remaining, options.signal)
    try {
      const response = await options.fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: handle.signal,
      })
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {})
        const location = response.headers.get('location')
        if (!location || hop === MAX_REDIRECTS) {
          throw new LLMError('bad_response', '远程媒体重定向次数过多或缺少 Location')
        }
        let nextUrl: string
        try {
          nextUrl = new URL(location, current).toString()
        } catch {
          throw new LLMError('bad_response', '远程媒体重定向地址非法')
        }
        for (const secret of urlSecrets(nextUrl)) secrets.add(secret)
        current = assertSafePublicHttpsUrl(nextUrl)
        continue
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new LLMError('upstream', `下载远程媒体失败（HTTP ${response.status}）`, { status: response.status })
      }
      const bytes = await readBytesLimited(response, maxBytes, options.errorCodeOnLimit ?? 'bad_request')
      if (bytes.byteLength === 0) {
        throw new LLMError('bad_response', '远程媒体返回内容为空')
      }
      const headerMime = response.headers.get('content-type')?.split(';')[0]?.trim()
      const fallback = headerMime && headerMime !== 'application/octet-stream' ? headerMime : options.fallbackContentType
      const contentType = sniffContentType(bytes, fallback)
      return { bytes, contentType }
    } catch (err) {
      if (handle.parentAborted()) throw new LLMError('aborted', '请求已取消', { cause: err })
      if (handle.timedOut()) throw new LLMError('timeout', '下载远程媒体超时', { cause: err })
      if (err instanceof LLMError) throw err
      if (isAbortError(err)) throw new LLMError('timeout', '下载远程媒体超时', { cause: err })
      throw new LLMError('upstream', `下载远程媒体失败：${safeDetail(errorMessage(err), [...secrets], 200)}`, { cause: err })
    } finally {
      handle.cleanup()
    }
  }
  throw new LLMError('bad_response', '远程媒体重定向次数过多')
}

export interface ResolveBinaryOptions {
  fetch: typeof fetch
  timeoutMs: number
  signal?: AbortSignal
  maxBytes?: number
  defaultContentType: string
  defaultFilenameBase: string
}

function normalizeBytes(raw: Uint8Array | ArrayBuffer, maxBytes: number): Uint8Array {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
  if (bytes.byteLength === 0) throw new LLMError('bad_request', '媒体字节不能为空')
  if (bytes.byteLength > maxBytes) {
    throw new LLMError('bad_request', `媒体大小超过 ${Math.round(maxBytes / 1024 / 1024)} MiB 上限`)
  }
  return bytes
}

function isUrlString(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value.trim())
}

function normalizeFilename(filenameHint: string, defaultBase: string, contentType: string): string {
  const ext = extensionForContentType(contentType)
  if (!filenameHint) return `${defaultBase}.${ext}`
  if (/\.([a-z0-9]{1,8})$/i.test(filenameHint)) return filenameHint
  const base = filenameHint.replace(/\.+$/, '') || defaultBase
  return `${base}.${ext}`
}

/** 将 BinaryInput 统一解析为带校验、魔数 MIME、文件名和纯 Base64 的结构 */
export async function resolveBinaryInput(
  input: BinaryInput,
  options: ResolveBinaryOptions,
): Promise<ResolvedBinary> {
  const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES

  if (input instanceof Uint8Array || input instanceof ArrayBuffer) {
    const bytes = normalizeBytes(input, maxBytes)
    const contentType = sniffContentType(bytes, options.defaultContentType)
    return {
      bytes,
      base64: bytesToBase64(bytes),
      contentType,
      byteSize: bytes.byteLength,
      filename: `${options.defaultFilenameBase}.${extensionForContentType(contentType)}`,
    }
  }

  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) throw new LLMError('bad_request', '媒体输入不能为空')
    if (isUrlString(trimmed)) {
      const fetched = await fetchSafeMediaUrl(trimmed, {
        fetch: options.fetch,
        timeoutMs: options.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
        maxBytes,
        fallbackContentType: options.defaultContentType,
        errorCodeOnLimit: 'bad_request',
      })
      return {
        bytes: fetched.bytes,
        base64: bytesToBase64(fetched.bytes),
        contentType: fetched.contentType,
        byteSize: fetched.bytes.byteLength,
        filename: `${options.defaultFilenameBase}.${extensionForContentType(fetched.contentType)}`,
      }
    }
    const decoded = base64ToBytes(trimmed, maxBytes, 'bad_request')
    const contentType = sniffContentType(decoded.bytes, decoded.contentType ?? options.defaultContentType)
    return {
      bytes: decoded.bytes,
      base64: decoded.base64,
      contentType,
      byteSize: decoded.bytes.byteLength,
      filename: `${options.defaultFilenameBase}.${extensionForContentType(contentType)}`,
    }
  }

  if (typeof input === 'object' && input !== null) {
    const filenameHint = 'filename' in input && typeof input.filename === 'string' ? input.filename.trim() : ''
    const mimeHint = 'contentType' in input && typeof input.contentType === 'string' ? input.contentType.trim() : ''

    if ('url' in input && typeof input.url === 'string') {
      const fetched = await fetchSafeMediaUrl(input.url, {
        fetch: options.fetch,
        timeoutMs: options.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
        maxBytes,
        fallbackContentType: mimeHint || options.defaultContentType,
        errorCodeOnLimit: 'bad_request',
      })
      const contentType = sniffContentType(fetched.bytes, mimeHint || fetched.contentType)
      return {
        bytes: fetched.bytes,
        base64: bytesToBase64(fetched.bytes),
        contentType,
        byteSize: fetched.bytes.byteLength,
        filename: normalizeFilename(filenameHint, options.defaultFilenameBase, contentType),
      }
    }

    if ('base64' in input && typeof input.base64 === 'string') {
      const decoded = base64ToBytes(input.base64, maxBytes, 'bad_request')
      const contentType = sniffContentType(decoded.bytes, mimeHint || decoded.contentType || options.defaultContentType)
      return {
        bytes: decoded.bytes,
        base64: decoded.base64,
        contentType,
        byteSize: decoded.bytes.byteLength,
        filename: normalizeFilename(filenameHint, options.defaultFilenameBase, contentType),
      }
    }

    if ('bytes' in input && (input.bytes instanceof Uint8Array || input.bytes instanceof ArrayBuffer)) {
      const bytes = normalizeBytes(input.bytes, maxBytes)
      const contentType = sniffContentType(bytes, mimeHint || options.defaultContentType)
      return {
        bytes,
        base64: bytesToBase64(bytes),
        contentType,
        byteSize: bytes.byteLength,
        filename: normalizeFilename(filenameHint, options.defaultFilenameBase, contentType),
      }
    }
  }

  throw new LLMError('bad_request', '不支持的媒体输入格式')
}

export type AspectOrientation = 'landscape' | 'portrait' | 'square'

/** 识别宽高比字符串的方向（横图 / 竖图 / 方图），供 OpenAI 等按固定档位选择尺寸的后端使用 */
export function aspectRatioOrientation(aspectRatio: string | undefined): AspectOrientation | undefined {
  const raw = aspectRatio?.trim()
  if (!raw) return undefined
  const match = /^(\d+)\s*:\s*(\d+)$/.exec(raw)
  if (!match) return undefined
  const w = Number(match[1])
  const h = Number(match[2])
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return undefined
  if (w > h) return 'landscape'
  if (w < h) return 'portrait'
  return 'square'
}

export interface NormalizedDimensions {
  width?: number
  height?: number
  size?: string
  aspectRatio?: string
}

export const MAX_IMAGE_DIMENSION = 16384

/** 校验图片宽高：传值时必须是 1–16384 的有限正数，拒绝 <=0 / 小于 1 的小数 / 超上限 / NaN / Infinity */
export function parsePositiveDimension(value: number | undefined, name: 'width' | 'height'): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > MAX_IMAGE_DIMENSION) {
    throw new LLMError('bad_request', `${name} 必须是 1–${MAX_IMAGE_DIMENSION} 之间的正数`)
  }
  return Math.floor(value)
}

/** 统一解析 size ('1024x1024') / width+height / aspect_ratio ('16:9') */
export function normalizeImageDimensions(input: {
  size?: string
  width?: number
  height?: number
  aspect_ratio?: string
}): NormalizedDimensions {
  let width = parsePositiveDimension(input.width, 'width')
  let height = parsePositiveDimension(input.height, 'height')
  const rawSize = input.size?.trim()
  const aspectRatio = input.aspect_ratio?.trim() || undefined

  if (rawSize) {
    const match = /^(-?\d+)\s*[xX×]\s*(-?\d+)$/.exec(rawSize)
    if (match) {
      const parsedWidth = parsePositiveDimension(Number(match[1]), 'width')
      const parsedHeight = parsePositiveDimension(Number(match[2]), 'height')
      width ??= parsedWidth
      height ??= parsedHeight
    }
  }
  if (width === undefined && height === undefined && aspectRatio && ASPECT_DIMENSIONS[aspectRatio]) {
    const [w, h] = ASPECT_DIMENSIONS[aspectRatio]!
    width = w
    height = h
  }
  const size = rawSize || (width && height ? `${width}x${height}` : undefined)
  return {
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(size ? { size } : {}),
    ...(aspectRatio ? { aspectRatio } : {}),
  }
}
