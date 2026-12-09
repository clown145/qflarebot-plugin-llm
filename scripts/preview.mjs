#!/usr/bin/env node
/**
 * 本地预览配置页：起一个静态服务器，用假的 /bridge.js 和内存配置，
 * 不连机器人、不读 KV。只用于看页面和点交互；真实路由以插件构建产物为准。
 *
 * 预览尽量贴近真实运行时，好让安全边界与错误路径也能点出来：
 * - `auth: 'admin'` 的页面带 `Content-Security-Policy: sandbox`，与线上一样是 opaque origin；
 * - 路由挂在 `/p/llm/api/*` 下（与线上 `/p/<插件名>/` 前缀一致），`/api/*` 只是别名；
 * - `?fail=409` / `?fail=503` / `?corrupt=1` 可以复现保存冲突、KV 读失败、配置损坏三条路径。
 */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const port = Number(process.env.PORT ?? 4173)

const generated = await readFile(path.join(root, 'src/page.generated.ts'), 'utf8')
const page = JSON.parse(generated.slice(generated.indexOf('=') + 1))

/** 与 packages/runtime/src/routes.ts 的 ADMIN_PAGE_CSP 一致 */
const ADMIN_PAGE_CSP = 'sandbox allow-scripts allow-forms allow-popups allow-downloads'

async function readTokens() {
  const explicit = process.env.TOKENS_CSS
  if (explicit) return await readFile(explicit, 'utf8')
  for (const dir of ['../QFlareBot', '../qqbot-workers']) {
    try {
      return await readFile(path.resolve(root, dir, 'packages/ui-bridge/src/tokens.css'), 'utf8')
    } catch {
      // 换下一个常见的同级目录名
    }
  }
  throw new Error('找不到 QFlareBot 的 tokens.css：把框架仓库放在本仓库旁边的 QFlareBot 或 qqbot-workers，或设置 TOKENS_CSS')
}
const tokens = await readTokens()

const bridge = String.raw`
let config = {
  schema_version: 1,
  version: 1,
  providers: [
    { id: 'deepseek', name: 'DeepSeek', protocol: 'openai', base_url: 'https://api.deepseek.com/v1', headers: {}, timeout_ms: 25000, enabled: true, api_key_set: true },
    { id: 'anthropic', name: 'Anthropic', protocol: 'anthropic', base_url: 'https://api.anthropic.com/v1', headers: {}, timeout_ms: 25000, enabled: true, api_key_set: false }
  ],
  models: [
    {
      alias: 'chat', provider: 'deepseek', model: 'deepseek-chat', max_tokens: 2048, temperature: 0.7, enabled: true,
      context_window: 128000, max_output_tokens: 8192, capabilities: ['text', 'tools', 'json']
    },
    {
      alias: 'reasoner', provider: 'deepseek', model: 'deepseek-reasoner', enabled: true,
      context_window: 128000, max_output_tokens: 64000, capabilities: ['text', 'tools', 'json', 'reasoning']
    },
    {
      alias: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-5', enabled: true,
      context_window: 200000, max_output_tokens: 64000, capabilities: ['text', 'image', 'tools', 'reasoning']
    }
  ],
  default_model: 'chat',
  request_timeout_ms: 15000,
  max_retries: 1,
  updated_at: new Date().toISOString()
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
}

function toast(message) {
  const el = document.createElement('div')
  el.textContent = message
  el.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:var(--qb-surface);color:var(--qb-fg);border:1px solid var(--qb-border);border-radius:999px;padding:8px 16px;box-shadow:var(--qb-shadow);z-index:99;font-size:13px'
  document.body.append(el)
  setTimeout(() => el.remove(), 2200)
}

export async function createBridge() {
  const params = new URLSearchParams(location.search)
  const theme = params.get('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  const fail = params.get('fail') || ''
  const corrupt = params.get('corrupt') === '1'
  const waiOff = params.get('wai') === 'off'
  document.documentElement.dataset.theme = theme
  let version = config.version
  return {
    embedded: false,
    plugin: 'llm',
    base: '/p/llm',
    theme,
    async fetch(input, init) {
      // 与真实 @qqbot/ui-bridge 一致：相对路径按插件路由根解析（/api/x → /p/llm/api/x）
      const raw = String(input)
      const path = raw.startsWith('/api/') ? '/p/llm' + raw : new URL(raw, location.origin).pathname
      if (fail === '503') {
        return json({ ok: false, error: '读取配置失败，请稍后重试' }, 503)
      }
      if (path.endsWith('/api/meta')) {
        return json({
          ok: true,
          plugin: { name: 'llm', version: '0.1.0' },
          service: { name: 'llm', contractVersion: 1 },
          protocols: [
            { id: 'openai', label: 'OpenAI 兼容（Chat Completions）', capabilities: ['tools', 'json'], default_base_url: 'https://api.openai.com/v1', base_url_hint: '以 /v1 结尾，例如 https://api.deepseek.com/v1' },
            { id: 'openai-responses', label: 'OpenAI Responses', capabilities: ['tools', 'json'], default_base_url: 'https://api.openai.com/v1', base_url_hint: '填写 /v1 或完整的 /v1/responses 地址；中转须支持 Responses API' },
            { id: 'anthropic', label: 'Anthropic Messages', capabilities: ['tools'], default_base_url: 'https://api.anthropic.com/v1', base_url_hint: '以 /v1 结尾，例如 https://api.anthropic.com/v1' },
            { id: 'gemini', label: 'Google Gemini', capabilities: ['tools', 'json'], default_base_url: 'https://generativelanguage.googleapis.com/v1beta', base_url_hint: '以 /v1beta 结尾，例如 https://generativelanguage.googleapis.com/v1beta' }
          ],
          model_kinds: ['chat', 'image', 'image-edit', 'stt', 'tts'],
          limits: { timeout_min: 1000, timeout_max: 28000, call_timeout_max: 20000, max_retries: 2, max_tokens_max: 131072, body_max_bytes: 262144, response_max_bytes: 2097152, stream_max_bytes: 8388608, media_max_bytes: 6291456 }
        })
      }
      if (path.endsWith('/api/config')) {
        if (init?.method === 'PUT') {
          if (fail === '409') {
            return json({ ok: false, error: '配置已经被修改，请刷新页面后再保存', config }, 409)
          }
          const body = JSON.parse(init.body)
          if (body.version !== version) {
            return json({ ok: false, error: '配置已经被修改，请刷新页面后再保存', config }, 409)
          }
          const next = JSON.parse(JSON.stringify(body.config))
          next.schema_version = 1
          version += 1
          next.version = version
          next.updated_at = new Date().toISOString()
          next.providers = next.providers.map((p) => {
            const key = p.api_key
            const previous = config.providers.find((item) => item.id === p.id)
            delete p.api_key
            p.api_key_set = key === null ? false : typeof key === 'string' && key.trim() ? true : Boolean(previous?.api_key_set)
            return p
          })
          config = next
          return json({ ok: true, config, issues: [], dropped_secrets: [] })
        }
        return json({ ok: true, config, issues: [], corrupt })
      }
      if (path.endsWith('/api/test')) {
        const body = JSON.parse(init.body)
        const alias = body?.target?.alias || config.default_model || 'chat'
        return json({ ok: true, result: { ok: true, latency_ms: 168, provider: 'deepseek', model: 'deepseek-chat', alias, text: 'pong', usage: { input_tokens: 12, output_tokens: 2 } } })
      }
      if (path.endsWith('/api/test-media')) {
        const body = JSON.parse(init.body)
        const kind = body?.kind
        // 1x1 像素透明 PNG 与极短静音 WAV，用于本地预览演示
        const samplePng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
        const sampleWav = 'UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA'
        if (kind === 'image' || kind === 'image-edit') {
          const alias =
            body?.alias ||
            (kind === 'image' ? config.default_image_model : config.default_image_edit_model) ||
            (kind === 'image' ? 'flux-schnell' : 'flux-2-klein-edit')
          const image = { base64: samplePng, contentType: 'image/png', byteSize: 68 }
          return json({
            ok: true,
            kind,
            result: {
              ...image,
              images: [image],
              revised_prompt: body?.prompt ? 'preview: ' + body.prompt : undefined,
              alias,
              provider: 'workers-ai',
              model: kind === 'image-edit' ? '@cf/black-forest-labs/flux-2-klein-9b' : '@cf/black-forest-labs/flux-1-schnell',
              latency_ms: 420,
            },
          })
        }
        if (kind === 'stt') {
          return json({
            ok: true,
            kind: 'stt',
            result: {
              text: '这是本地预览模式返回的语音识别示例文本。',
              language: body?.language || 'zh',
              duration: 2.4,
              alias: body?.alias || config.default_stt_model || 'nova-3',
              provider: 'workers-ai',
              model: '@cf/deepgram/nova-3',
              latency_ms: 310,
            },
          })
        }
        if (kind === 'tts') {
          return json({
            ok: true,
            kind: 'tts',
            result: {
              base64: sampleWav,
              contentType: 'audio/wav',
              byteSize: 46,
              alias: body?.alias || config.default_tts_model || 'aura-2-en',
              provider: 'workers-ai',
              model: '@cf/deepgram/aura-2-en',
              latency_ms: 280,
            },
          })
        }
        return json({ ok: false, error: 'kind 必须是 image / image-edit / stt / tts' }, 400)
      }
      if (path.endsWith('/api/workers-ai')) {
        if (waiOff) {
          return json({ ok: true, installed: false, ready: false, reason: '未安装或未启用 workers-ai 插件', status: null, models: [] })
        }
        return json({
          ok: true,
          installed: true,
          ready: true,
          status: {
            bound: true,
            enabled: true,
            allowArbitraryModels: true,
            defaultTimeoutMs: 15000,
            defaults: {
              chat: 'llama-3.3-70b',
              image: 'flux-schnell',
              'image-edit': 'flux-2-klein-edit',
              stt: 'whisper-turbo',
              tts: 'aura-2-en',
              embedding: 'bge-m3',
            },
            enabledCount: { chat: 2, image: 2, 'image-edit': 1, stt: 2, tts: 1, embedding: 1 },
            totalEnabled: 9,
          },
          models: [
            { alias: 'llama-3.3-70b', modelId: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', category: 'chat', adapter: 'chat', label: 'Llama 3.3 70B FP8 Fast', capabilities: ['text', 'tools', 'json'], isDefault: true, isPreset: true },
            { alias: 'gemma-4-26b', modelId: '@cf/google/gemma-4-26b-a4b-it', category: 'chat', adapter: 'chat', label: 'Gemma 4 26B A4B IT', capabilities: ['text', 'vision', 'tools', 'json', 'reasoning'], isDefault: false, isPreset: true },
            { alias: 'flux-schnell', modelId: '@cf/black-forest-labs/flux-1-schnell', category: 'image', adapter: 'image-flux', label: 'FLUX.1 [schnell]', capabilities: ['image'], isDefault: true, isPreset: true },
            { alias: 'flux-2-klein', modelId: '@cf/black-forest-labs/flux-2-klein-9b', category: 'image', adapter: 'image-flux2', label: 'FLUX.2 [klein] 9B', capabilities: ['image'], isDefault: false, isPreset: true },
            { alias: 'flux-2-klein-edit', modelId: '@cf/black-forest-labs/flux-2-klein-9b', category: 'image-edit', adapter: 'edit-flux2', label: 'FLUX.2 [klein] 9B 改图', capabilities: ['image-edit'], isDefault: true, isPreset: true },
            { alias: 'whisper-turbo', modelId: '@cf/openai/whisper-large-v3-turbo', category: 'stt', adapter: 'stt-whisper-b64', label: 'Whisper Large v3 Turbo', capabilities: ['stt'], isDefault: true, isPreset: true },
            { alias: 'nova-3', modelId: '@cf/deepgram/nova-3', category: 'stt', adapter: 'stt-deepgram', label: 'Deepgram Nova 3', capabilities: ['stt'], isDefault: false, isPreset: true },
            { alias: 'aura-2-en', modelId: '@cf/deepgram/aura-2-en', category: 'tts', adapter: 'tts-aura', label: 'Deepgram Aura 2 (EN)', capabilities: ['tts'], isDefault: true, isPreset: true },
            { alias: 'bge-m3', modelId: '@cf/baai/bge-m3', category: 'embedding', adapter: 'embedding', label: 'BGE-M3 (多语言)', capabilities: ['embedding'], isDefault: true, isPreset: true },
          ],
        })
      }
      if (path.endsWith('/api/upstream-models')) {
        return json({ ok: true, models: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-coder'] })
      }
      return json({ ok: false, error: 'preview 未实现 ' + path }, 404)
    },
    onTheme() { return () => {} },
    toast,
    navigate() {},
    setTitle(title) { document.title = title },
    resize() {}
  }
}
`

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${port}`)

  // 与线上一致：插件路由挂在 /p/<插件名>/ 下；/api/* 保留为便捷别名。
  // 页面里的 bridge.fetch('/api/...') 会被解析成 /p/llm/api/...，两条都要能走。
  let pathname = url.pathname
  if (pathname.startsWith('/p/llm/')) pathname = pathname.slice('/p/llm'.length)
  else if (pathname === '/p/llm') pathname = '/'

  if (pathname === '/bridge.js') {
    // 页面带 CSP sandbox 是 opaque origin，跨源加载 ES 模块需要 ACAO（与线上 runtime 返回 ACAO:* 一致）
    res.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      'access-control-allow-origin': '*',
    })
    res.end(bridge)
    return
  }
  if (pathname === '/tokens.css') {
    res.writeHead(200, {
      'content-type': 'text/css; charset=utf-8',
      'access-control-allow-origin': '*',
    })
    res.end(tokens)
    return
  }
  if (pathname === '/favicon.ico') {
    res.writeHead(204)
    res.end()
    return
  }
  if (pathname === '/ui/' || pathname === '/ui') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      // 线上 auth:'admin' 的 HTML 带这条 CSP；不加的话预览是同源页面，测不出 opaque origin 的问题
      'content-security-policy': ADMIN_PAGE_CSP,
    })
    res.end(page)
    return
  }

  // API 由页面里的假 bridge 直接处理（它不经过这个静态服务器），走到这里说明是未知路径
  if (pathname.startsWith('/api/')) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: 'preview 未实现 ' + pathname }))
    return
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('Not Found')
})

server.listen(port, '127.0.0.1', () => {
  console.log(`预览：http://127.0.0.1:${port}/p/llm/ui/`)
  console.log('场景：?fail=409（保存冲突）、?fail=503（KV 读失败）、?corrupt=1（配置损坏）')
})
