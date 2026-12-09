import type { Logger } from '@qqbot/sdk'
import { describe, expect, it, vi } from 'vitest'
import { LIMITS, type ProtocolId } from '../config/types.js'
import { bytesToBase64 } from '../media.js'
import type { TransportOptions } from '../transport.js'
import {
  executeExternalEditImage,
  executeExternalGenerateImage,
  executeExternalSpeak,
  executeExternalTranscribe,
  geminiModelActionUrl,
  openAIMultimodalUrl,
  resolveOpenAIImageSize,
} from './multimodal.js'
import type { Target } from './types.js'

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} }

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01])
const PNG_B64 = bytesToBase64(PNG_BYTES)
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
const JPEG_B64 = bytesToBase64(JPEG_BYTES)
const WAV_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20,
])
const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x01, 0x02])

function makeTarget(protocol: ProtocolId, model: string, baseUrl: string): Target {
  return {
    provider: {
      id: `prov-${protocol}`,
      name: protocol,
      protocol,
      base_url: baseUrl,
      api_key: 'sk-test-key',
      enabled: true,
    },
    model: {
      alias: 'm-alias',
      provider: `prov-${protocol}`,
      model,
      enabled: true,
    },
  }
}

function makeTransport(fetchImpl: typeof fetch, target: Target): TransportOptions {
  return {
    fetch: fetchImpl,
    logger,
    context: {
      provider: target.provider.id,
      alias: target.model.alias,
      timeoutMs: 10000,
      apiKey: target.provider.api_key,
    },
    timeoutMs: 10000,
    maxRetries: 0,
  }
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('多模态端点 URL 归一化', () => {
  it('openAIMultimodalUrl 自动剥离 chat/completions 与 responses 后缀并保留查询串', () => {
    expect(openAIMultimodalUrl('https://api.test/v1/chat/completions', '/images/generations'))
      .toBe('https://api.test/v1/images/generations')
    expect(openAIMultimodalUrl('https://api.test/v1/responses?tenant=1', '/audio/speech'))
      .toBe('https://api.test/v1/audio/speech?tenant=1')
  })

  it('geminiModelActionUrl 正确生成 generateContent / predict 端点，并剥离尾部 /models 与 ?alt=sse（P1-5）', () => {
    expect(geminiModelActionUrl('https://generativelanguage.googleapis.com/v1beta', 'models/imagen-3.0-generate-002', 'predict'))
      .toBe('https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict')
    expect(geminiModelActionUrl('https://generativelanguage.googleapis.com/v1beta/models', 'imagen-3.0-generate-002', 'predict'))
      .toBe('https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict')
    expect(geminiModelActionUrl('https://gem.test/v1beta/models/old:generateContent?key=k', 'gemini-2.5-flash-image', 'generateContent'))
      .toBe('https://gem.test/v1beta/models/gemini-2.5-flash-image:generateContent?key=k')
    expect(geminiModelActionUrl('https://gem.test/v1beta/models/old:streamGenerateContent?alt=sse&key=k', 'gemini-2.5-flash-image', 'generateContent'))
      .toBe('https://gem.test/v1beta/models/gemini-2.5-flash-image:generateContent?key=k')
    expect(geminiModelActionUrl('https://gem.test/v1beta/models/?alt=sse', 'gemini-2.5-flash-image', 'generateContent'))
      .toBe('https://gem.test/v1beta/models/gemini-2.5-flash-image:generateContent')
  })
})

describe('OpenAI 兼容协议（openai & openai-responses）', () => {
  it.each([
    ['openai', 'https://api.test/v1'],
    ['openai-responses', 'https://api.test/v1/responses'],
  ] as const)('%s generateImage：POST /images/generations（b64_json）', async (protocol, baseUrl) => {
    const target = makeTarget(protocol, 'dall-e-3', baseUrl)
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: [{ b64_json: PNG_B64, revised_prompt: 'a fluffy cat in sunlight' }],
      }),
    )

    const result = await executeExternalGenerateImage(
      target,
      { prompt: 'a cat', size: '1024x1024', n: 1, quality: 'hd', style: 'vivid' },
      makeTransport(fetchMock, target),
      Date.now(),
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.test/v1/images/generations')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk-test-key')
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'dall-e-3',
      prompt: 'a cat',
      n: 1,
      size: '1024x1024',
      quality: 'hd',
      style: 'vivid',
      response_format: 'b64_json',
    })
    expect(result).toMatchObject({
      base64: PNG_B64,
      contentType: 'image/png',
      byteSize: PNG_BYTES.byteLength,
      revised_prompt: 'a fluffy cat in sunlight',
      images: [{ base64: PNG_B64, contentType: 'image/png', byteSize: PNG_BYTES.byteLength, revised_prompt: 'a fluffy cat in sunlight' }],
      alias: 'm-alias',
      provider: target.provider.id,
      model: 'dall-e-3',
    })
  })

  it('gpt-image-1 自动跳过 response_format 字段', async () => {
    const target = makeTarget('openai', 'gpt-image-1', 'https://api.openai.com/v1')
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))

    await executeExternalGenerateImage(target, { prompt: 'robot' }, makeTransport(fetchMock, target), Date.now())

    const sent = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<string, unknown>
    expect(sent['model']).toBe('gpt-image-1')
    expect('response_format' in sent).toBe(false)
  })

  it.each([
    ['gpt-image-1', '16:9', '1536x1024'],
    ['gpt-image-1', '3:2', '1536x1024'],
    ['gpt-image-1', '4:3', '1536x1024'],
    ['gpt-image-1', '9:16', '1024x1536'],
    ['gpt-image-1', '2:3', '1024x1536'],
    ['gpt-image-1', '3:4', '1024x1536'],
    ['gpt-image-1', '1:1', '1024x1024'],
    ['dall-e-3', '16:9', '1792x1024'],
    ['dall-e-3', '9:16', '1024x1792'],
    ['dall-e-3', '1:1', '1024x1024'],
    ['dall-e-2', '16:9', '1024x1024'],
    ['dall-e-2', '9:16', '1024x1024'],
    ['flux-pro', '16:9', '1344x768'],
  ] as const)('OpenAI generateImage & editImage 按模型映射 aspect_ratio（%s + %s -> %s，P0-7）', async (model, aspect_ratio, expectedSize) => {
    const target = makeTarget('openai', model, 'https://api.openai.com/v1')
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))

    await executeExternalGenerateImage(target, { prompt: 'cat', aspect_ratio }, makeTransport(fetchMock, target), Date.now())
    const genSent = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<string, unknown>
    expect(genSent['size']).toBe(expectedSize)

    await executeExternalEditImage(target, { prompt: 'cat', image: PNG_BYTES, aspect_ratio }, makeTransport(fetchMock, target), Date.now())
    const editForm = fetchMock.mock.calls[1]![1]?.body as FormData
    expect(editForm.get('size')).toBe(expectedSize)
  })

  it('显式 request.size 优先于 aspect_ratio 映射（P0-7）', async () => {
    const target = makeTarget('openai', 'gpt-image-1', 'https://api.openai.com/v1')
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))

    await executeExternalGenerateImage(
      target,
      { prompt: 'cat', size: 'auto', aspect_ratio: '16:9' },
      makeTransport(fetchMock, target),
      Date.now(),
    )
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))['size']).toBe('auto')
  })

  it('上游 HTTP 400 拒绝 response_format 时自动剥离并重试成功', async () => {
    const target = makeTarget('openai', 'custom-img-model', 'https://api.test/v1')
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ error: { param: 'response_format', message: "Unknown parameter: 'response_format'" } }, 400),
      )
      .mockResolvedValueOnce(jsonResponse({ data: [{ b64_json: JPEG_B64 }] }))

    const result = await executeExternalGenerateImage(target, { prompt: 'mountain' }, makeTransport(fetchMock, target), Date.now())

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const first = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<string, unknown>
    const second = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)) as Record<string, unknown>
    expect(first['response_format']).toBe('b64_json')
    expect('response_format' in second).toBe(false)
    expect(result.contentType).toBe('image/jpeg')
  })

  it('上游返回公网 HTTPS url 时经 SSRF 校验下载并转为 Base64', async () => {
    const target = makeTarget('openai', 'dall-e-3', 'https://api.test/v1')
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ data: [{ url: 'https://cdn.example.com/out.jpg', revised_prompt: 'bright' }] }))
      .mockResolvedValueOnce(new Response(JPEG_BYTES, { status: 200, headers: { 'content-type': 'application/octet-stream' } }))

    const result = await executeExternalGenerateImage(target, { prompt: 'sun' }, makeTransport(fetchMock, target), Date.now())

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://cdn.example.com/out.jpg')
    expect(result).toMatchObject({
      base64: JPEG_B64,
      contentType: 'image/jpeg',
      byteSize: JPEG_BYTES.byteLength,
      revised_prompt: 'bright',
    })
  })

  it.each([
    'https://127.0.0.1/internal.png',
    'https://169.254.169.254/latest/meta-data/',
    'http://example.com/plain.png',
  ])('上游返回不安全图片 url（%s）时立即拦截且不发起下载请求', async (badUrl) => {
    const target = makeTarget('openai', 'dall-e-3', 'https://api.test/v1')
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({ data: [{ url: badUrl }] }))

    await expect(
      executeExternalGenerateImage(target, { prompt: 'test' }, makeTransport(fetchMock, target), Date.now()),
    ).rejects.toMatchObject({ code: 'bad_request' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('editImage：POST /images/edits 发送 multipart/form-data（含 model/prompt/image/mask 且不强设 application/json）', async () => {
    const target = makeTarget('openai-responses', 'dall-e-2', 'https://api.test/v1/responses')
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))

    const result = await executeExternalEditImage(
      target,
      {
        prompt: 'add sunglasses',
        image: PNG_BYTES,
        mask: JPEG_BYTES,
        size: '512x512',
        n: 1,
      },
      makeTransport(fetchMock, target),
      Date.now(),
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.test/v1/images/edits')
    const headers = new Headers(init?.headers)
    expect(headers.get('content-type')).toBeNull()
    expect(headers.get('authorization')).toBe('Bearer sk-test-key')

    expect(init?.body).toBeInstanceOf(FormData)
    const form = init?.body as FormData
    expect(form.get('model')).toBe('dall-e-2')
    expect(form.get('prompt')).toBe('add sunglasses')
    expect(form.get('size')).toBe('512x512')
    expect(form.get('n')).toBe('1')
    expect(form.get('response_format')).toBe('b64_json')
    const imgField = form.get('image')
    const maskField = form.get('mask')
    expect(imgField).toBeInstanceOf(Blob)
    expect(maskField).toBeInstanceOf(Blob)
    expect((imgField as unknown as Blob).type).toBe('image/png')
    expect((maskField as unknown as Blob).type).toBe('image/jpeg')

    expect(result).toMatchObject({ base64: PNG_B64, contentType: 'image/png', byteSize: PNG_BYTES.byteLength })
  })

  it('editImage：400 拒绝 response_format 时重发会一并剥离 extra_body.response_format，且不重复追加 n/size（P1-6）', async () => {
    const target = makeTarget('openai', 'gpt-image-1', 'https://api.test/v1')
    const seenForms: FormData[] = []
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      seenForms.push(init?.body as FormData)
      if (seenForms.length === 1) {
        return jsonResponse({ error: { param: 'response_format', message: "Unknown parameter: 'response_format'" } }, 400)
      }
      return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
    })

    await executeExternalEditImage(
      target,
      {
        prompt: 'add hat',
        image: PNG_BYTES,
        n: 2,
        size: '1024x1024',
        extra_body: { response_format: 'b64_json', n: 4, size: '512x512', user: 'u1' },
      },
      makeTransport(fetchMock, target),
      Date.now(),
    )

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(seenForms[0]!.get('response_format')).toBe('b64_json')
    expect(seenForms[1]!.get('response_format')).toBeNull()
    expect(seenForms[1]!.getAll('n')).toEqual(['2'])
    expect(seenForms[1]!.getAll('size')).toEqual(['1024x1024'])
    expect(seenForms[1]!.get('user')).toBe('u1')
  })

  it('transcribe：已发出的 language/prompt/temperature 不会被 extra_body 重复追加（P1-6）', async () => {
    const target = makeTarget('openai', 'whisper-1', 'https://api.test/v1')
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ text: 'ok' }))

    await executeExternalTranscribe(
      target,
      {
        audio: { bytes: WAV_BYTES, filename: 'clip' },
        language: 'zh',
        prompt: 'top prompt',
        temperature: 0.2,
        extra_body: { language: 'en', prompt: 'dup', temperature: 0.9, response_format: 'verbose_json' },
      },
      makeTransport(fetchMock, target),
      Date.now(),
    )

    const form = fetchMock.mock.calls[0]![1]?.body as FormData
    expect(form.getAll('language')).toEqual(['zh'])
    expect(form.getAll('prompt')).toEqual(['top prompt'])
    expect(form.getAll('temperature')).toEqual(['0.2'])
    expect(form.get('response_format')).toBe('verbose_json')
    const file = form.get('file') as unknown as { name?: string }
    expect(file.name).toBe('clip.wav')
  })

  it('transcribe：POST /audio/transcriptions 发送 multipart/form-data 并解析 text / language / duration / segments', async () => {
    const target = makeTarget('openai', 'whisper-1', 'https://api.test/v1')
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        text: '测试语音识别',
        language: 'zh',
        duration: 3.2,
        segments: [
          { id: 0, start: 0, end: 1.5, text: '测试' },
          { id: 1, start: 1.5, end: 3.2, text: '语音识别' },
        ],
      }),
    )

    const result = await executeExternalTranscribe(
      target,
      { audio: WAV_BYTES, language: 'zh', prompt: '上下文提示', temperature: 0 },
      makeTransport(fetchMock, target),
      Date.now(),
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.test/v1/audio/transcriptions')
    expect(new Headers(init?.headers).get('content-type')).toBeNull()
    expect(init?.body).toBeInstanceOf(FormData)
    const form = init?.body as FormData
    expect(form.get('model')).toBe('whisper-1')
    expect(form.get('language')).toBe('zh')
    expect(form.get('prompt')).toBe('上下文提示')
    expect(form.get('temperature')).toBe('0')
    const fileField = form.get('file')
    expect(fileField).toBeInstanceOf(Blob)
    expect((fileField as unknown as Blob).type).toBe('audio/wav')

    expect(result).toMatchObject({
      text: '测试语音识别',
      language: 'zh',
      duration: 3.2,
      segments: [
        { id: 0, start: 0, end: 1.5, text: '测试' },
        { id: 1, start: 1.5, end: 3.2, text: '语音识别' },
      ],
      alias: 'm-alias',
      provider: target.provider.id,
      model: 'whisper-1',
    })
  })

  it('speak：POST /audio/speech 返回大体积二进制时分块转 Base64 并按魔数嗅探 contentType', async () => {
    const target = makeTarget('openai', 'tts-1', 'https://api.test/v1')
    // 构造 >70 KB MP3 负载，验证分块 Base64 与魔数嗅探（即使响应头为 octet-stream）
    const audioPayload = new Uint8Array(72 * 1024)
    audioPayload.set(MP3_BYTES, 0)
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(audioPayload, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    )

    const result = await executeExternalSpeak(
      target,
      { text: 'hello world', voice: 'nova', format: 'mp3', speed: 1.1 },
      makeTransport(fetchMock, target),
      Date.now(),
    )

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.test/v1/audio/speech')
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'tts-1',
      input: 'hello world',
      voice: 'nova',
      response_format: 'mp3',
      speed: 1.1,
    })
    expect(result.contentType).toBe('audio/mpeg')
    expect(result.byteSize).toBe(audioPayload.byteLength)
    expect(result.base64).toBe(bytesToBase64(audioPayload))
  })

  it('speak：音频响应超过 6 MiB 上限时拒绝并返回 bad_response', async () => {
    const target = makeTarget('openai', 'tts-1', 'https://api.test/v1')
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array(16), {
        status: 200,
        headers: {
          'content-type': 'audio/mpeg',
          'content-length': String(LIMITS.media_max_bytes + 1),
        },
      }),
    )

    await expect(
      executeExternalSpeak(target, { text: 'too big' }, makeTransport(fetchMock, target), Date.now()),
    ).rejects.toMatchObject({ code: 'bad_response' })
  })
})

describe('Google Gemini 原生协议（Gemini 图像 + Imagen）', () => {
  it('Gemini generateImage 走 :generateContent，发送 responseModalities + aspectRatio 并提取 inlineData 与伴随文本', async () => {
    const target = makeTarget('gemini', 'gemini-2.5-flash-image', 'https://generativelanguage.googleapis.com/v1beta')
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                { text: 'internal reasoning', thought: true },
                { text: '这是为你生成的风景图' },
                { inlineData: { mimeType: 'image/png', data: PNG_B64 } },
              ],
            },
          },
        ],
      }),
    )

    const result = await executeExternalGenerateImage(
      target,
      { prompt: 'alpine lake', aspect_ratio: '16:9' },
      makeTransport(fetchMock, target),
      Date.now(),
    )

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent')
    expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('sk-test-key')
    expect(JSON.parse(String(init?.body))).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'alpine lake' }] }],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        imageConfig: { aspectRatio: '16:9' },
      },
    })
    expect(result).toMatchObject({
      base64: PNG_B64,
      contentType: 'image/png',
      byteSize: PNG_BYTES.byteLength,
      text: '这是为你生成的风景图',
      images: [{ base64: PNG_B64, contentType: 'image/png', byteSize: PNG_BYTES.byteLength }],
    })
  })

  it('Gemini editImage 走 :generateContent，附带原图与可选遮罩 inlineData 并解析返回图', async () => {
    const target = makeTarget('gemini', 'gemini-2.5-flash-image', 'https://generativelanguage.googleapis.com/v1beta')
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                { text: '已替换背景' },
                { inline_data: { mime_type: 'image/jpeg', data: JPEG_B64 } },
              ],
            },
          },
        ],
      }),
    )

    const result = await executeExternalEditImage(
      target,
      { prompt: 'make sky starry', image: PNG_BYTES, mask: JPEG_BYTES, aspect_ratio: '1:1' },
      makeTransport(fetchMock, target),
      Date.now(),
    )

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent')
    const sent = JSON.parse(String(init?.body)) as {
      contents: Array<{ role: string; parts: unknown[] }>
      generationConfig: Record<string, unknown>
    }
    expect(sent.contents[0]?.parts).toEqual([
      { text: 'make sky starry' },
      { inlineData: { mimeType: 'image/png', data: PNG_B64 } },
      { inlineData: { mimeType: 'image/jpeg', data: JPEG_B64 } },
    ])
    expect(sent.generationConfig).toEqual({
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio: '1:1' },
    })
    expect(result).toMatchObject({
      base64: JPEG_B64,
      contentType: 'image/jpeg',
      byteSize: JPEG_BYTES.byteLength,
      text: '已替换背景',
    })
  })

  it('Imagen 模型（imagen-3.0-generate-002）generateImage 走 :predict 并解析 predictions[].bytesBase64Encoded', async () => {
    const target = makeTarget('gemini', 'imagen-3.0-generate-002', 'https://generativelanguage.googleapis.com/v1beta')
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        predictions: [
          { bytesBase64Encoded: PNG_B64, mimeType: 'image/png' },
          { bytesBase64Encoded: JPEG_B64, mimeType: 'image/jpeg' },
        ],
      }),
    )

    const result = await executeExternalGenerateImage(
      target,
      { prompt: 'cyberpunk city', n: 2, aspect_ratio: '16:9', negative_prompt: 'blurry', seed: 42 },
      makeTransport(fetchMock, target),
      Date.now(),
    )

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict')
    expect(JSON.parse(String(init?.body))).toEqual({
      instances: [{ prompt: 'cyberpunk city' }],
      parameters: {
        sampleCount: 2,
        aspectRatio: '16:9',
        negativePrompt: 'blurry',
        seed: 42,
        addWatermark: false,
      },
    })
    expect(result.images).toHaveLength(2)
    expect(result).toMatchObject({
      base64: PNG_B64,
      contentType: 'image/png',
      byteSize: PNG_BYTES.byteLength,
    })
    expect(result.images[1]).toMatchObject({ base64: JPEG_B64, contentType: 'image/jpeg' })
  })

  it('Imagen :predict 未传 n 时不覆盖 extra_body.parameters.sampleCount，且尊重显式 addWatermark（P1-5）', async () => {
    const target = makeTarget('gemini', 'imagen-3.0-generate-002', 'https://generativelanguage.googleapis.com/v1beta')
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ predictions: [{ bytesBase64Encoded: PNG_B64, mimeType: 'image/png' }] }),
    )

    await executeExternalGenerateImage(
      target,
      {
        prompt: 'forest',
        seed: 7,
        extra_body: { parameters: { sampleCount: 3, addWatermark: true } },
      },
      makeTransport(fetchMock, target),
      Date.now(),
    )
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({
      instances: [{ prompt: 'forest' }],
      parameters: { sampleCount: 3, seed: 7, addWatermark: true },
    })

    // 未传 n 且无 extra_body 时不强塞 sampleCount
    await executeExternalGenerateImage(target, { prompt: 'ocean' }, makeTransport(fetchMock, target), Date.now())
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
      instances: [{ prompt: 'ocean' }],
      parameters: {},
    })
  })

  it('Gemini :generateContent 与 Imagen :predict 清晰暴露 error / blockReason / finishReason / raiFilteredReason（P1-5）', async () => {
    const gemTarget = makeTarget('gemini', 'gemini-2.5-flash-image', 'https://generativelanguage.googleapis.com/v1beta')
    const imagenTarget = makeTarget('gemini', 'imagen-3.0-generate-002', 'https://generativelanguage.googleapis.com/v1beta')

    // 1. Gemini HTTP 200 内嵌 json.error
    const errFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: { code: 429, message: 'quota exhausted for sk-test-key', status: 'RESOURCE_EXHAUSTED' } }),
    )
    const errRes = await executeExternalGenerateImage(gemTarget, { prompt: 'a' }, makeTransport(errFetch, gemTarget), Date.now())
      .catch((e: unknown) => e)
    expect(errRes).toMatchObject({ code: 'rate_limit', provider: gemTarget.provider.id })
    expect(String((errRes as Error).message)).not.toContain('sk-test-key')

    // 2. promptFeedback.blockReason
    const blockFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT', blockReasonMessage: 'policy violation' } }),
    )
    await expect(
      executeExternalGenerateImage(gemTarget, { prompt: 'a' }, makeTransport(blockFetch, gemTarget), Date.now()),
    ).rejects.toMatchObject({ code: 'bad_response', detail: 'PROHIBITED_CONTENT', message: expect.stringContaining('PROHIBITED_CONTENT') })

    // 3. candidate.finishReason (IMAGE_SAFETY / SAFETY / NO_IMAGE)
    for (const reason of ['IMAGE_SAFETY', 'SAFETY', 'PROHIBITED_CONTENT', 'NO_IMAGE']) {
      const finFetch = vi.fn<typeof fetch>(async () =>
        jsonResponse({ candidates: [{ finishReason: reason, content: { parts: [] } }] }),
      )
      await expect(
        executeExternalGenerateImage(gemTarget, { prompt: 'a' }, makeTransport(finFetch, gemTarget), Date.now()),
      ).rejects.toMatchObject({ code: 'bad_response', detail: reason, message: expect.stringContaining(reason) })
    }

    // 4. Imagen predictions[].raiFilteredReason
    const raiFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ predictions: [{ raiFilteredReason: 'Filtered due to safety policy' }] }),
    )
    await expect(
      executeExternalGenerateImage(imagenTarget, { prompt: 'a' }, makeTransport(raiFetch, imagenTarget), Date.now()),
    ).rejects.toMatchObject({ code: 'bad_response', message: expect.stringContaining('Filtered due to safety policy') })

    // 5. Imagen HTTP 200 内嵌 json.error
    const imgErrFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: { code: 400, message: 'seed requires addWatermark=false' } }),
    )
    await expect(
      executeExternalGenerateImage(imagenTarget, { prompt: 'a' }, makeTransport(imgErrFetch, imagenTarget), Date.now()),
    ).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('addWatermark') })
  })

  it('Imagen editImage、Gemini transcribe 与 Gemini speak 均抛 unsupported', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const imagenTarget = makeTarget('gemini', 'imagen-3.0-generate-002', 'https://generativelanguage.googleapis.com/v1beta')
    const geminiTarget = makeTarget('gemini', 'gemini-2.5-flash', 'https://generativelanguage.googleapis.com/v1beta')

    await expect(
      executeExternalEditImage(imagenTarget, { prompt: 'edit', image: PNG_BYTES }, makeTransport(fetchMock, imagenTarget), Date.now()),
    ).rejects.toMatchObject({ code: 'unsupported' })

    await expect(
      executeExternalTranscribe(geminiTarget, { audio: MP3_BYTES }, makeTransport(fetchMock, geminiTarget), Date.now()),
    ).rejects.toMatchObject({ code: 'unsupported' })

    await expect(
      executeExternalSpeak(geminiTarget, { text: 'hello' }, makeTransport(fetchMock, geminiTarget), Date.now()),
    ).rejects.toMatchObject({ code: 'unsupported' })

    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('Anthropic 协议', () => {
  it('四类多模态接口全部显式抛 LLMError(unsupported) 且不发起请求', async () => {
    const target = makeTarget('anthropic', 'claude-sonnet-4-5', 'https://api.anthropic.com/v1')
    const fetchMock = vi.fn<typeof fetch>()
    const transport = makeTransport(fetchMock, target)

    await expect(executeExternalGenerateImage(target, { prompt: 'cat' }, transport, Date.now()))
      .rejects.toMatchObject({ code: 'unsupported', provider: target.provider.id, alias: 'm-alias' })
    await expect(executeExternalEditImage(target, { prompt: 'cat', image: PNG_BYTES }, transport, Date.now()))
      .rejects.toMatchObject({ code: 'unsupported', provider: target.provider.id, alias: 'm-alias' })
    await expect(executeExternalTranscribe(target, { audio: MP3_BYTES }, transport, Date.now()))
      .rejects.toMatchObject({ code: 'unsupported', provider: target.provider.id, alias: 'm-alias' })
    await expect(executeExternalSpeak(target, { text: 'hi' }, transport, Date.now()))
      .rejects.toMatchObject({ code: 'unsupported', provider: target.provider.id, alias: 'm-alias' })

    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('Round-2 回归：多模态错误归因、snake_case、OpenAI 200 error、头去重、尺寸与超时（P1-8 / P1-10 / P1-12 / P2-11 / P2-12）', () => {
  it('media.ts 抛出的错误在 multimodal.ts 中均附带 provider 与 alias（P1-8）', async () => {
    const oaiTarget = makeTarget('openai', 'gpt-image-1', 'https://api.test/v1')
    const gemTarget = makeTarget('gemini', 'gemini-2.5-flash-image', 'https://gem.test/v1beta')

    // 1. OpenAI 返回非法 b64_json -> base64ToBytes 错误带 provider/alias
    const badB64Fetch = vi.fn<typeof fetch>(async () => jsonResponse({ data: [{ b64_json: 'not@valid!b64' }] }))
    await expect(
      executeExternalGenerateImage(oaiTarget, { prompt: 'cat' }, makeTransport(badB64Fetch, oaiTarget), Date.now()),
    ).rejects.toMatchObject({ code: 'bad_response', provider: oaiTarget.provider.id, alias: 'm-alias' })

    // 2. OpenAI 返回私网 url -> fetchSafeMediaUrl SSRF 错误带 provider/alias
    const ssrfUrlFetch = vi.fn<typeof fetch>(async () => jsonResponse({ data: [{ url: 'https://127.0.0.1/img.png' }] }))
    await expect(
      executeExternalGenerateImage(oaiTarget, { prompt: 'cat' }, makeTransport(ssrfUrlFetch, oaiTarget), Date.now()),
    ).rejects.toMatchObject({ code: 'bad_request', provider: oaiTarget.provider.id, alias: 'm-alias' })

    // 3. Gemini 返回非法 inlineData.data -> base64ToBytes 错误带 provider/alias
    const badGemB64 = vi.fn<typeof fetch>(async () =>
      jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'bad!b64' } }] } }] }),
    )
    await expect(
      executeExternalGenerateImage(gemTarget, { prompt: 'cat' }, makeTransport(badGemB64, gemTarget), Date.now()),
    ).rejects.toMatchObject({ code: 'bad_response', provider: gemTarget.provider.id, alias: 'm-alias' })

    // 4. editImage / transcribe 输入解析失败（resolveBinaryInput）-> 带 provider/alias
    const unusedFetch = vi.fn<typeof fetch>()
    await expect(
      executeExternalEditImage(oaiTarget, { prompt: 'edit', image: 'not@base64!' }, makeTransport(unusedFetch, oaiTarget), Date.now()),
    ).rejects.toMatchObject({ code: 'bad_request', provider: oaiTarget.provider.id, alias: 'm-alias' })
    await expect(
      executeExternalTranscribe(oaiTarget, { audio: 'http://127.0.0.1/a.mp3' }, makeTransport(unusedFetch, oaiTarget), Date.now()),
    ).rejects.toMatchObject({ code: 'bad_request', provider: oaiTarget.provider.id, alias: 'm-alias' })
  })

  it('Gemini 图像响应兼容 snake_case 的 prompt_feedback / finish_reason（P1-12）', async () => {
    const gemTarget = makeTarget('gemini', 'gemini-2.5-flash-image', 'https://gem.test/v1beta')

    const blockFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        prompt_feedback: { block_reason: 'PROHIBITED_CONTENT', block_reason_message: 'Policy violation' },
      }),
    )
    await expect(
      executeExternalGenerateImage(gemTarget, { prompt: 'x' }, makeTransport(blockFetch, gemTarget), Date.now()),
    ).rejects.toMatchObject({
      code: 'bad_response',
      provider: gemTarget.provider.id,
      alias: 'm-alias',
      detail: 'PROHIBITED_CONTENT',
      message: expect.stringContaining('Policy violation'),
    })

    const finishFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        candidates: [{ finish_reason: 'IMAGE_SAFETY', finish_message: 'Blocked output image', content: { parts: [] } }],
      }),
    )
    await expect(
      executeExternalGenerateImage(gemTarget, { prompt: 'x' }, makeTransport(finishFetch, gemTarget), Date.now()),
    ).rejects.toMatchObject({
      code: 'bad_response',
      detail: 'IMAGE_SAFETY',
      message: expect.stringContaining('Blocked output image'),
    })
  })

  it('OpenAI 图像与 STT 解析在 HTTP 200 内嵌 json.error 时正确映射错误码并脱敏（P2-11）', async () => {
    const target = makeTarget('openai', 'gpt-image-1', 'https://api.test/v1')
    const sttTarget = makeTarget('openai', 'whisper-1', 'https://api.test/v1')

    const imgErrFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: { type: 'insufficient_quota', message: 'quota exceeded for sk-test-key' } }),
    )
    const imgErr = await executeExternalGenerateImage(target, { prompt: 'cat' }, makeTransport(imgErrFetch, target), Date.now())
      .catch((err: unknown) => err)
    expect(imgErr).toMatchObject({ code: 'rate_limit', provider: target.provider.id, alias: 'm-alias' })
    expect((imgErr as Error).message).not.toContain('sk-test-key')

    const editErrFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: { type: 'invalid_api_key', message: 'rejected sk-test-key' } }),
    )
    const editErr = await executeExternalEditImage(target, { prompt: 'edit', image: PNG_BYTES }, makeTransport(editErrFetch, target), Date.now())
      .catch((err: unknown) => err)
    expect(editErr).toMatchObject({ code: 'auth', provider: target.provider.id, alias: 'm-alias' })
    expect((editErr as Error).message).not.toContain('sk-test-key')

    const sttErrFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: { type: 'rate_limit_error', message: 'slow down sk-test-key' } }),
    )
    const sttErr = await executeExternalTranscribe(sttTarget, { audio: MP3_BYTES }, makeTransport(sttErrFetch, sttTarget), Date.now())
      .catch((err: unknown) => err)
    expect(sttErr).toMatchObject({ code: 'rate_limit', provider: sttTarget.provider.id, alias: 'm-alias' })
    expect((sttErr as Error).message).not.toContain('sk-test-key')
  })

  it('多模态请求自定义头过滤 X-Goog-Api-Key 并对 Accept 大小写去重（P1-10）', async () => {
    const oaiTarget = makeTarget('openai', 'gpt-image-1', 'https://api.test/v1')
    oaiTarget.provider.headers = { 'X-Goog-Api-Key': 'evil', Accept: 'application/vnd.img+json' }
    const oaiFetch = vi.fn<typeof fetch>(async () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
    await executeExternalGenerateImage(oaiTarget, { prompt: 'cat' }, makeTransport(oaiFetch, oaiTarget), Date.now())
    const oaiHeaders = new Headers(oaiFetch.mock.calls[0]?.[1]?.headers)
    expect(oaiHeaders.get('x-goog-api-key')).toBeNull()
    expect(oaiHeaders.get('accept')).toBe('application/vnd.img+json')

    const gemTarget = makeTarget('gemini', 'gemini-2.5-flash-image', 'https://gem.test/v1beta')
    gemTarget.provider.headers = { Accept: 'application/vnd.gem+json', 'X-Goog-Api-Key': 'evil' }
    const gemFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG_B64 } }] } }] }),
    )
    await executeExternalGenerateImage(gemTarget, { prompt: 'cat' }, makeTransport(gemFetch, gemTarget), Date.now())
    const gemHeaders = new Headers(gemFetch.mock.calls[0]?.[1]?.headers)
    expect(gemHeaders.get('accept')).toBe('application/vnd.gem+json')
    expect(gemHeaders.get('x-goog-api-key')).toBe('sk-test-key')
  })

  it('resolveOpenAIImageSize 拒绝非正数、小于 1 的小数、size: 00x00 与超上限宽高（P2-12 / P2-5）', async () => {
    for (const bad of [
      { width: 0 },
      { height: 0 },
      { width: -64 },
      { width: 0.5, height: 100 },
      { height: 0.9 },
      { width: 1e20 },
      { size: '00x00' },
      { size: '99999x99999' },
    ]) {
      expect(() => resolveOpenAIImageSize('flux', bad)).toThrow(expect.objectContaining({ code: 'bad_request' }))
    }
    expect(resolveOpenAIImageSize('gpt-image-1', { size: 'auto' })).toBe('auto')
    const target = makeTarget('openai', 'flux', 'https://api.test/v1')
    const fetchMock = vi.fn<typeof fetch>()
    await expect(
      executeExternalGenerateImage(target, { prompt: 'cat', width: 0.5, height: 512 }, makeTransport(fetchMock, target), Date.now()),
    ).rejects.toMatchObject({ code: 'bad_request', provider: target.provider.id, alias: 'm-alias' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('executeExternalSpeak 拦截 HTTP 200 JSON 响应（含 { error } 映射与非错误 JSON 报错，P2-4）', async () => {
    const ttsTarget = makeTarget('openai', 'tts-1', 'https://api.test/v1')

    // 1. application/json 内嵌 { error } -> 映射为对应错误码并脱敏 apiKey
    const jsonErrFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: { type: 'insufficient_quota', message: 'quota exceeded for sk-test-key' } }),
    )
    const jsonErr = await executeExternalSpeak(ttsTarget, { text: 'hi' }, makeTransport(jsonErrFetch, ttsTarget), Date.now())
      .catch((err: unknown) => err)
    expect(jsonErr).toMatchObject({ code: 'rate_limit', provider: ttsTarget.provider.id, alias: 'm-alias' })
    expect((jsonErr as Error).message).not.toContain('sk-test-key')

    // 2. application/problem+json 内嵌 { error } -> 映射为 auth
    const problemJsonFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ error: { code: 401, message: 'bad key sk-test-key' } }), {
        status: 200,
        headers: { 'content-type': 'application/problem+json; charset=utf-8' },
      }),
    )
    const problemErr = await executeExternalSpeak(ttsTarget, { text: 'hi' }, makeTransport(problemJsonFetch, ttsTarget), Date.now())
      .catch((err: unknown) => err)
    expect(problemErr).toMatchObject({ code: 'auth', provider: ttsTarget.provider.id, alias: 'm-alias' })
    expect((problemErr as Error).message).not.toContain('sk-test-key')

    // 3. application/json 但无 error 字段 -> 不应 Base64 编码当成音频，应抛 bad_response
    const plainJsonFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ status: 'ok', message: 'no audio generated' }),
    )
    await expect(
      executeExternalSpeak(ttsTarget, { text: 'hi' }, makeTransport(plainJsonFetch, ttsTarget), Date.now()),
    ).rejects.toMatchObject({
      code: 'bad_response',
      provider: ttsTarget.provider.id,
      alias: 'm-alias',
      message: '上游返回了 JSON 而非音频数据',
    })

    // 4. application/json 但内容不是合法 JSON -> 仍抛 bad_response
    const brokenJsonFetch = vi.fn<typeof fetch>(async () =>
      new Response('{not-json', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    await expect(
      executeExternalSpeak(ttsTarget, { text: 'hi' }, makeTransport(brokenJsonFetch, ttsTarget), Date.now()),
    ).rejects.toMatchObject({
      code: 'bad_response',
      provider: ttsTarget.provider.id,
      alias: 'm-alias',
      message: '上游返回了 JSON 而非音频数据',
    })
  })

  it('已过期 deadline 不向上钳制为 1000ms，立即抛 timeout 且不发起后续拉取（P2-12）', async () => {
    const target = makeTarget('openai', 'gpt-image-1', 'https://api.test/v1')
    const unusedFetch = vi.fn<typeof fetch>()

    // 1. editImage 初始 timeoutMs <= 0 -> 立即抛 timeout，不调用 fetch
    await expect(
      executeExternalEditImage(
        target,
        { prompt: 'edit', image: 'https://cdn.example.com/a.png' },
        { ...makeTransport(unusedFetch, target), timeoutMs: 0 },
        Date.now(),
      ),
    ).rejects.toMatchObject({ code: 'timeout', provider: target.provider.id, alias: 'm-alias' })
    expect(unusedFetch).not.toHaveBeenCalled()

    // 2. transcribe 初始 timeoutMs <= 0 -> 立即抛 timeout，不调用 fetch
    const sttTarget = makeTarget('openai', 'whisper-1', 'https://api.test/v1')
    await expect(
      executeExternalTranscribe(
        sttTarget,
        { audio: 'https://cdn.example.com/a.mp3' },
        { ...makeTransport(unusedFetch, sttTarget), timeoutMs: -10 },
        Date.now(),
      ),
    ).rejects.toMatchObject({ code: 'timeout', provider: sttTarget.provider.id, alias: 'm-alias' })
    expect(unusedFetch).not.toHaveBeenCalled()

    // 3. editImage 下载 image 耗尽 deadline 后，不发起 mask 下载直接抛 timeout
    const slowImageFetch = vi.fn<typeof fetch>(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60))
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } })
    })
    await expect(
      executeExternalEditImage(
        target,
        {
          prompt: 'edit',
          image: 'https://cdn.example.com/image.png',
          mask: 'https://cdn.example.com/mask.png',
        },
        { ...makeTransport(slowImageFetch, target), timeoutMs: 30 },
        Date.now(),
      ),
    ).rejects.toMatchObject({ code: 'timeout', provider: target.provider.id, alias: 'm-alias' })
    // 只有 image 发起了一次 fetch，mask 绝不会被拉取
    expect(slowImageFetch).toHaveBeenCalledTimes(1)
  })
})
