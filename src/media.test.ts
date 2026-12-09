import { describe, expect, it, vi } from 'vitest'
import { LLMError } from './errors.js'
import {
  MAX_IMAGE_DIMENSION,
  assertSafePublicHttpsUrl,
  base64ToBytes,
  bytesToBase64,
  fetchSafeMediaUrl,
  normalizeImageDimensions,
  parsePositiveDimension,
  resolveBinaryInput,
  sniffContentType,
} from './media.js'

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const MP3_ID3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00])

function makeStreamResponse(chunks: Uint8Array[], headers: Record<string, string> = {}, status = 200): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    }),
    { status, headers },
  )
}

describe('bytesToBase64 / base64ToBytes', () => {
  it('分块编码 >100 KB Uint8Array 不触发调用栈溢出，并可完整往返解码', () => {
    const size = 140 * 1024 + 37 // 跨多个 32 KB 分块且非 3 的倍数
    const original = new Uint8Array(size)
    for (let i = 0; i < size; i += 1) {
      original[i] = (i * 31 + 17) & 0xff
    }

    const encoded = bytesToBase64(original)
    expect(encoded.length).toBeGreaterThan(180_000)

    const decoded = base64ToBytes(encoded)
    expect(decoded.base64).toBe(encoded)
    expect(decoded.bytes.byteLength).toBe(original.byteLength)
    expect(decoded.bytes).toEqual(original)
  })

  it('空 Uint8Array 编码为空串', () => {
    expect(bytesToBase64(new Uint8Array(0))).toBe('')
  })

  it('支持 Data URI、额外参数与空白换行', () => {
    const rawB64 = bytesToBase64(PNG_BYTES)
    const spaced = `${rawB64.slice(0, 4)}\n  ${rawB64.slice(4)}\r\n`
    const fromDataUri = base64ToBytes(`  data:image/png;charset=utf-8;base64,${spaced}  `)
    expect(fromDataUri.contentType).toBe('image/png')
    expect(fromDataUri.base64).toBe(rawB64)
    expect(fromDataUri.bytes).toEqual(PNG_BYTES)

    const fromPlain = base64ToBytes(spaced)
    expect(fromPlain.contentType).toBeUndefined()
    expect(fromPlain.bytes).toEqual(PNG_BYTES)
  })

  it('空输入、空 Data URI 与非法 Base64 抛 LLMError', () => {
    for (const bad of ['', '   ', 'data:image/png;base64,   ', 'not@base64!', 'abcde', 'A===']) {
      expect(() => base64ToBytes(bad), bad).toThrow(LLMError)
      try {
        base64ToBytes(bad)
      } catch (err) {
        expect((err as LLMError).code).toBe('bad_request')
      }
    }
  })

  it('超限 Base64 在调用 atob 完整解码前就提前拒绝', () => {
    const atobSpy = vi.spyOn(globalThis, 'atob')
    try {
      // 1024 字节限制下，2000 字符 Base64 约等于 1500 字节，应直接预估拦截
      const oversized = 'A'.repeat(2000)
      expect(() => base64ToBytes(oversized, 1024, 'bad_request')).toThrow(LLMError)
      expect(() => base64ToBytes(oversized, 1024, 'bad_response')).toThrow(
        expect.objectContaining({ code: 'bad_response' }),
      )
      expect(atobSpy).not.toHaveBeenCalled()
    } finally {
      atobSpy.mockRestore()
    }
  })
})

describe('sniffContentType', () => {
  it('按文件头魔数识别所有常见图片与音频格式，无法识别时回退 fallback', () => {
    const cases: ReadonlyArray<[string, Uint8Array, string]> = [
      ['PNG', PNG_BYTES, 'image/png'],
      ['JPEG', JPEG_BYTES, 'image/jpeg'],
      ['GIF87a', new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]), 'image/gif'],
      ['GIF89a', new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), 'image/gif'],
      ['WebP', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]), 'image/webp'],
      ['WAV', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), 'audio/wav'],
      ['OGG', new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00]), 'audio/ogg'],
      ['FLAC', new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00]), 'audio/flac'],
      ['MP3 ID3', MP3_ID3_BYTES, 'audio/mpeg'],
      ['MP3 frame sync', new Uint8Array([0xff, 0xfb, 0x90, 0x00]), 'audio/mpeg'],
      ['WebM', new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f]), 'audio/webm'],
      ['M4A / MP4 ftyp', new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41]), 'audio/mp4'],
      ['未知字节回退', new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]), 'application/octet-stream'],
      ['短于 4 字节回退', new Uint8Array([0x89, 0x50, 0x4e]), 'image/png'],
    ]

    for (const [label, bytes, expected] of cases) {
      expect(sniffContentType(bytes, label === '短于 4 字节回退' ? 'image/png' : 'application/octet-stream'), label)
        .toBe(expected)
    }
  })

  it('区分 ADTS AAC 与合法 MP3 帧同步，跳过 audio/pcm 嗅探，且不把 HEIC/AVIF 误判为 audio/mp4（P1-4）', () => {
    // ADTS AAC (MPEG-4 / MPEG-2)
    expect(sniffContentType(new Uint8Array([0xff, 0xf1, 0x50, 0x80]), 'application/octet-stream')).toBe('audio/aac')
    expect(sniffContentType(new Uint8Array([0xff, 0xf9, 0x50, 0x80]), 'application/octet-stream')).toBe('audio/aac')
    // 合法 MP3 frame sync (MPEG-1 Layer III / MPEG-2 Layer III)
    expect(sniffContentType(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), 'application/octet-stream')).toBe('audio/mpeg')
    expect(sniffContentType(new Uint8Array([0xff, 0xf3, 0x40, 0x00]), 'application/octet-stream')).toBe('audio/mpeg')
    // 非法 MPEG 版本(01) 或非法层(00)：不应误判为 MP3
    expect(sniffContentType(new Uint8Array([0xff, 0xe8, 0x00, 0x00]), 'application/octet-stream')).toBe('application/octet-stream')
    expect(sniffContentType(new Uint8Array([0xff, 0xe0, 0x00, 0x00]), 'application/octet-stream')).toBe('application/octet-stream')
    // raw PCM 跳过 frame-sync 嗅探
    expect(sniffContentType(new Uint8Array([0xff, 0xfb, 0xff, 0xff]), 'audio/pcm')).toBe('audio/pcm')
    expect(sniffContentType(new Uint8Array([0xff, 0xf1, 0x00, 0x00]), 'audio/pcm')).toBe('audio/pcm')
    // ISO BMFF major brand 区分 HEIC / AVIF 与 M4A
    const ftyp = (brand: string) =>
      new Uint8Array([
        0x00, 0x00, 0x00, 0x18,
        0x66, 0x74, 0x79, 0x70,
        brand.charCodeAt(0), brand.charCodeAt(1), brand.charCodeAt(2), brand.charCodeAt(3),
      ])
    expect(sniffContentType(ftyp('heic'), 'application/octet-stream')).toBe('image/heic')
    expect(sniffContentType(ftyp('heix'), 'application/octet-stream')).toBe('image/heic')
    expect(sniffContentType(ftyp('mif1'), 'application/octet-stream')).toBe('image/heif')
    expect(sniffContentType(ftyp('mif1'), 'image/heic')).toBe('image/heic')
    expect(sniffContentType(ftyp('avif'), 'application/octet-stream')).toBe('image/avif')
    expect(sniffContentType(ftyp('avis'), 'application/octet-stream')).toBe('image/avif')
    expect(sniffContentType(ftyp('M4A '), 'application/octet-stream')).toBe('audio/mp4')
    expect(sniffContentType(ftyp('isom'), 'application/octet-stream')).toBe('audio/mp4')
  })
})

describe('assertSafePublicHttpsUrl', () => {
  it('拦截非 HTTPS、凭据、内网、回环、元数据、CGNAT、内网后缀与 IPv6 绕过地址', () => {
    const blocked = [
      '',
      'not a url',
      'https://example.com/a b.png',
      'http://example.com/a.png',
      'ftp://example.com/a.png',
      'https://user:pass@example.com/a.png',
      'https://token@example.com/a.png',
      'https://localhost/a.png',
      'https://localhost./a.png',
      'https://localhost../a.png',
      'https://sub.localhost/a.png',
      'https://foo.local/a.png',
      'https://foo.internal/a.png',
      'https://foo.internal../a.png',
      'https://foo.localdomain/a.png',
      'https://metadata.google.internal/a.png',
      'https://metadata.goog/a.png',
      'https://metadata.goog../a.png',
      'https://127.0.0.1/a.png',
      'https://10.0.0.1/a.png',
      'https://172.16.0.1/a.png',
      'https://192.168.1.1/a.png',
      'https://192.0.0.1/a.png',
      'https://198.18.0.1/a.png',
      'https://198.19.255.254/a.png',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/a.png',
      'https://100.100.100.200/latest/meta-data/',
      'https://192.0.0.192/opc/v2/instance/',
      'https://metadata/computeMetadata/v1/',
      'https://localdomain/a.png',
      'https://[::ffff:192.0.0.192]/a.png',
      'https://100.127.255.254/a.png',
      'https://224.0.0.1/a.png',
      'https://0.0.0.0/a.png',
      'https://[::1]/a.png',
      'https://[::8.8.8.8]/a.png',
      'https://[::ffff:127.0.0.1]/a.png',
      'https://[::ffff:169.254.169.254]/a.png',
      'https://[::ffff:100.64.0.1]/a.png',
      'https://[::ffff:192.0.0.1]/a.png',
      'https://[::ffff:198.18.0.1]/a.png',
      'https://[::ffff:224.0.0.1]/a.png',
      'https://[::ffff:0:8.8.8.8]/a.png',
      'https://[64:ff9b::8.8.8.8]/a.png',
      'https://[64:ff9b::169.254.169.254]/a.png',
      'https://[64:ff9b:1::8.8.8.8]/a.png',
      'https://[2002:0808:0808::1]/a.png',
      'https://[2001::1]/a.png',
      'https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/a.png',
      'https://[2001:0:0808:0808:0:0:f7f7:f7f7]/a.png',
      'https://[ff02::1]/a.png',
      'https://[fd00:ec2::254]/a.png',
      'https://[fe80::1]/a.png',
      'https://[fec0::1]/a.png',
      'https://[feff::1]/a.png',
      'https://[fd00::1]/a.png',
    ]

    for (const url of blocked) {
      expect(() => assertSafePublicHttpsUrl(url), url).toThrow(expect.objectContaining({ code: 'bad_request' }))
    }
  })

  it('放行公网 HTTPS 地址（域名与公网 IPv4/IPv6）', () => {
    expect(assertSafePublicHttpsUrl('https://example.com/a.png').href).toBe('https://example.com/a.png')
    expect(assertSafePublicHttpsUrl('https://1.1.1.1/img.jpg?v=1').hostname).toBe('1.1.1.1')
    expect(assertSafePublicHttpsUrl('https://[2606:4700::6810:85e5]/pic.webp').protocol).toBe('https:')
    expect(assertSafePublicHttpsUrl('https://[2001:4860:4860::8888]/pic.webp').protocol).toBe('https:')
  })
})

describe('fetchSafeMediaUrl', () => {
  it('跟进合法的公网 HTTPS 重定向（含相对路径）并嗅探 MIME', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/hop1' } }))
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: '/assets/final.bin' } }))
      .mockResolvedValueOnce(new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'application/octet-stream' } }))

    const result = await fetchSafeMediaUrl('https://example.com/start', {
      fetch: fetchMock,
      timeoutMs: 5000,
      fallbackContentType: 'image/jpeg',
    })

    expect(result.bytes).toEqual(PNG_BYTES)
    expect(result.contentType).toBe('image/png')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('manual')
    expect(fetchMock.mock.calls[2]?.[0]).toBe('https://cdn.example.com/assets/final.bin')
  })

  it.each([
    ['私网 IP', 'https://127.0.0.1/secret'],
    ['云元数据', 'https://169.254.169.254/latest/meta-data/'],
    ['降级明文 HTTP', 'http://example.com/plain.png'],
  ])('重定向到%s时立即拦截且不请求跳转目标', async (_label, target) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: target } }),
    )

    await expect(
      fetchSafeMediaUrl('https://example.com/img.png', {
        fetch: fetchMock,
        timeoutMs: 5000,
        fallbackContentType: 'image/png',
      }),
    ).rejects.toMatchObject({ code: 'bad_request' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('超过 3 次重定向或缺少 Location 时抛 bad_response', async () => {
    const loopFetch = vi.fn<typeof fetch>(async () =>
      new Response(null, { status: 302, headers: { location: 'https://example.com/next' } }),
    )
    await expect(
      fetchSafeMediaUrl('https://example.com/0', {
        fetch: loopFetch,
        timeoutMs: 5000,
        fallbackContentType: 'image/png',
      }),
    ).rejects.toMatchObject({ code: 'bad_response' })
    expect(loopFetch).toHaveBeenCalledTimes(4)

    const noLocationFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 302 }))
    await expect(
      fetchSafeMediaUrl('https://example.com/0', {
        fetch: noLocationFetch,
        timeoutMs: 5000,
        fallbackContentType: 'image/png',
      }),
    ).rejects.toMatchObject({ code: 'bad_response' })
  })

  it('响应体超过 maxBytes 时立即中断（覆盖 Content-Length 预检与流式分块超限）', async () => {
    const declaredBig = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array(2048), { status: 200, headers: { 'content-length': '2048' } }),
    )
    await expect(
      fetchSafeMediaUrl('https://example.com/big.png', {
        fetch: declaredBig,
        timeoutMs: 5000,
        maxBytes: 1024,
        fallbackContentType: 'image/png',
        errorCodeOnLimit: 'bad_response',
      }),
    ).rejects.toMatchObject({ code: 'bad_response' })

    const streamedBig = vi.fn<typeof fetch>(async () =>
      makeStreamResponse([new Uint8Array(600), new Uint8Array(600)], { 'content-type': 'image/png' }),
    )
    await expect(
      fetchSafeMediaUrl('https://example.com/stream-big.png', {
        fetch: streamedBig,
        timeoutMs: 5000,
        maxBytes: 1024,
        fallbackContentType: 'image/png',
      }),
    ).rejects.toMatchObject({ code: 'bad_request' })
  })

  it('非 2xx、空响应体与主动取消按契约映射错误码', async () => {
    await expect(
      fetchSafeMediaUrl('https://example.com/404', {
        fetch: vi.fn(async () => new Response('not found', { status: 404 })),
        timeoutMs: 5000,
        fallbackContentType: 'image/png',
      }),
    ).rejects.toMatchObject({ code: 'upstream', status: 404 })

    await expect(
      fetchSafeMediaUrl('https://example.com/empty', {
        fetch: vi.fn(async () => new Response(new Uint8Array(0), { status: 200 })),
        timeoutMs: 5000,
        fallbackContentType: 'image/png',
      }),
    ).rejects.toMatchObject({ code: 'bad_response' })

    const controller = new AbortController()
    controller.abort()
    await expect(
      fetchSafeMediaUrl('https://example.com/cancel', {
        fetch: vi.fn<typeof fetch>((_u, init) => new Promise<Response>((_res, rej) => {
          if (init?.signal?.aborted) rej(new DOMException('Aborted', 'AbortError'))
        })),
        timeoutMs: 5000,
        signal: controller.signal,
        fallbackContentType: 'image/png',
      }),
    ).rejects.toMatchObject({ code: 'aborted' })
  })

  it('网络错误剥离预签名 URL 查询串与凭据，不泄漏 ?sig= / ?key=（P1-9）', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError(
        'fetch failed for https://cdn.example.com/img.png?X-Amz-Signature=deadbeef123456&sig=secret-sas-val&key=my-key-999999',
      )
    })
    const err = await fetchSafeMediaUrl(
      'https://cdn.example.com/img.png?X-Amz-Signature=deadbeef123456&sig=secret-sas-val&key=my-key-999999',
      { fetch: fetchMock, timeoutMs: 5000, fallbackContentType: 'image/png' },
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LLMError)
    const message = (err as LLMError).message
    expect(message).toContain('https://cdn.example.com/img.png')
    expect(message).not.toContain('deadbeef123456')
    expect(message).not.toContain('secret-sas-val')
    expect(message).not.toContain('my-key-999999')
  })

  it('timeoutMs <= 0 立即抛 timeout，不向上钳制为 1000ms（P2-12）', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    for (const ms of [0, -50, Number.NaN]) {
      await expect(
        fetchSafeMediaUrl('https://example.com/a.png', {
          fetch: fetchMock,
          timeoutMs: ms,
          fallbackContentType: 'image/png',
        }),
      ).rejects.toMatchObject({ code: 'timeout' })
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('resolveBinaryInput', () => {
  const baseOpts = (fetchImpl: typeof fetch = vi.fn() as unknown as typeof fetch) => ({
    fetch: fetchImpl,
    timeoutMs: 5000,
    defaultContentType: 'image/png',
    defaultFilenameBase: 'upload',
  })

  it('支持 Uint8Array、ArrayBuffer、Base64 字符串、Data URI 与公网 HTTPS URL', async () => {
    const fromU8 = await resolveBinaryInput(PNG_BYTES, baseOpts())
    expect(fromU8).toMatchObject({
      contentType: 'image/png',
      byteSize: PNG_BYTES.byteLength,
      filename: 'upload.png',
      base64: bytesToBase64(PNG_BYTES),
    })

    const ab = JPEG_BYTES.buffer.slice(JPEG_BYTES.byteOffset, JPEG_BYTES.byteOffset + JPEG_BYTES.byteLength)
    const fromAb = await resolveBinaryInput(ab, baseOpts())
    expect(fromAb).toMatchObject({
      contentType: 'image/jpeg',
      byteSize: JPEG_BYTES.byteLength,
      filename: 'upload.jpg',
    })

    const fromB64 = await resolveBinaryInput(bytesToBase64(MP3_ID3_BYTES), {
      ...baseOpts(),
      defaultContentType: 'audio/mpeg',
      defaultFilenameBase: 'clip',
    })
    expect(fromB64).toMatchObject({ contentType: 'audio/mpeg', filename: 'clip.mp3' })

    const fromDataUri = await resolveBinaryInput(`data:image/jpeg;base64,${bytesToBase64(JPEG_BYTES)}`, baseOpts())
    expect(fromDataUri).toMatchObject({ contentType: 'image/jpeg', filename: 'upload.jpg' })

    const fetchMock = vi.fn<typeof fetch>(async () => new Response(PNG_BYTES, { status: 200 }))
    const fromUrl = await resolveBinaryInput('https://example.com/photo', baseOpts(fetchMock))
    expect(fromUrl).toMatchObject({ contentType: 'image/png', byteSize: PNG_BYTES.byteLength, filename: 'upload.png' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('支持 { base64 } / { bytes } / { url } 显式对象及文件名、MIME 提示', async () => {
    const rawUnknown = new Uint8Array([0x01, 0x02, 0x03, 0x04])
    const fromObjB64 = await resolveBinaryInput(
      { base64: bytesToBase64(rawUnknown), contentType: 'audio/ogg', filename: 'voice.ogg' },
      baseOpts(),
    )
    expect(fromObjB64).toMatchObject({ contentType: 'audio/ogg', filename: 'voice.ogg', byteSize: 4 })

    const fromObjBytes = await resolveBinaryInput(
      { bytes: PNG_BYTES, filename: 'custom.png' },
      baseOpts(),
    )
    expect(fromObjBytes).toMatchObject({ contentType: 'image/png', filename: 'custom.png', byteSize: PNG_BYTES.byteLength })

    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JPEG_BYTES, { status: 200 }))
    const fromObjUrl = await resolveBinaryInput(
      { url: 'https://example.com/a.jpg', filename: 'pic.jpg' },
      baseOpts(fetchMock),
    )
    expect(fromObjUrl).toMatchObject({ contentType: 'image/jpeg', filename: 'pic.jpg' })
  })

  it('无后缀 filenameHint 自动按识别出的 MIME 补齐扩展名，已有扩展名保持不变（P1-6）', async () => {
    const noExtAudio = await resolveBinaryInput(
      { bytes: MP3_ID3_BYTES, filename: 'voice' },
      { ...baseOpts(), defaultContentType: 'audio/mpeg', defaultFilenameBase: 'audio' },
    )
    expect(noExtAudio.filename).toBe('voice.mp3')

    const noExtB64 = await resolveBinaryInput(
      { base64: bytesToBase64(PNG_BYTES), filename: 'avatar' },
      baseOpts(),
    )
    expect(noExtB64.filename).toBe('avatar.png')

    const trailingDot = await resolveBinaryInput(
      { bytes: JPEG_BYTES, filename: 'photo.' },
      baseOpts(),
    )
    expect(trailingDot.filename).toBe('photo.jpg')

    const fetchMock = vi.fn<typeof fetch>(async () => new Response(PNG_BYTES, { status: 200 }))
    const noExtUrl = await resolveBinaryInput(
      { url: 'https://example.com/raw', filename: 'remote-img' },
      baseOpts(fetchMock),
    )
    expect(noExtUrl.filename).toBe('remote-img.png')

    const upperExt = await resolveBinaryInput(
      { bytes: PNG_BYTES, filename: 'PHOTO.PNG' },
      baseOpts(),
    )
    expect(upperExt.filename).toBe('PHOTO.PNG')
  })

  it('拒绝空字符串、空字节与非法对象形态', async () => {
    await expect(resolveBinaryInput('   ', baseOpts())).rejects.toMatchObject({ code: 'bad_request' })
    await expect(resolveBinaryInput(new Uint8Array(0), baseOpts())).rejects.toMatchObject({ code: 'bad_request' })
    await expect(resolveBinaryInput({} as never, baseOpts())).rejects.toMatchObject({ code: 'bad_request' })
  })
})

describe('normalizeImageDimensions', () => {
  it('解析 size（支持 x / X / ×）、width/height 与 aspect_ratio', () => {
    expect(normalizeImageDimensions({ size: '1024x1024' })).toEqual({
      width: 1024,
      height: 1024,
      size: '1024x1024',
    })
    expect(normalizeImageDimensions({ size: '512 × 768' })).toEqual({
      width: 512,
      height: 768,
      size: '512 × 768',
    })
    expect(normalizeImageDimensions({ width: 800.9, height: 600.2 })).toEqual({
      width: 800,
      height: 600,
      size: '800x600',
    })
    expect(normalizeImageDimensions({ aspect_ratio: '16:9' })).toEqual({
      width: 1344,
      height: 768,
      size: '1344x768',
      aspectRatio: '16:9',
    })
    expect(normalizeImageDimensions({ aspect_ratio: '21:9' })).toEqual({
      aspectRatio: '21:9',
    })
    // 显式宽高优先于 aspect_ratio 映射
    expect(normalizeImageDimensions({ width: 512, height: 512, aspect_ratio: '16:9' })).toEqual({
      width: 512,
      height: 512,
      size: '512x512',
      aspectRatio: '16:9',
    })
  })

  it('拒绝 <=0、小于 1 的小数、NaN、Infinity、size: 00x00 与超过上限的宽高（P2-12 / P2-5）', () => {
    for (const bad of [
      { width: 0 },
      { height: 0 },
      { width: -100 },
      { height: -1 },
      { width: 0.5, height: 512 },
      { width: 512, height: 0.99 },
      { width: Number.NaN },
      { height: Number.POSITIVE_INFINITY },
      { width: MAX_IMAGE_DIMENSION + 1 },
      { height: MAX_IMAGE_DIMENSION + 1 },
      { width: 1e20 },
      { height: 1e20 },
      { size: '00x00' },
      { size: '0x0' },
      { size: '00x512' },
      { size: '512x00' },
      { size: '-512x512' },
      { size: `${MAX_IMAGE_DIMENSION + 1}x1024` },
      { size: '99999x99999' },
      { size: '00x00', width: 512, height: 512 },
    ]) {
      expect(() => normalizeImageDimensions(bad), JSON.stringify(bad)).toThrow(
        expect.objectContaining({ code: 'bad_request' }),
      )
    }

    expect(() => parsePositiveDimension(1e20, 'width')).toThrow(expect.objectContaining({ code: 'bad_request' }))
    expect(parsePositiveDimension(MAX_IMAGE_DIMENSION, 'width')).toBe(MAX_IMAGE_DIMENSION)
    expect(normalizeImageDimensions({ size: `${MAX_IMAGE_DIMENSION}x${MAX_IMAGE_DIMENSION}` })).toEqual({
      width: MAX_IMAGE_DIMENSION,
      height: MAX_IMAGE_DIMENSION,
      size: `${MAX_IMAGE_DIMENSION}x${MAX_IMAGE_DIMENSION}`,
    })
    expect(normalizeImageDimensions({ size: 'auto' })).toEqual({ size: 'auto' })
  })
})
