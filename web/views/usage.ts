import { toast } from '../api.js'
import { copyText, h } from '../dom.js'

function codeBlock(title: string, code: string): HTMLElement {
  const button = h('button', { class: 'qb-btn qb-btn--sm', text: '复制', type: 'button' })
  button.addEventListener('click', async () => {
    const ok = await copyText(code)
    await toast(ok ? '已复制' : '复制失败，请手动选择', ok ? 'success' : 'warning')
  })
  return h(
    'div',
    { style: 'margin-bottom:16px' },
    h('h3', { text: title, style: 'margin-bottom:8px' }),
    h('div', { class: 'code-block' }, h('pre', { text: code }), button),
  )
}

export function renderUsage(container: HTMLElement): void {
  container.append(
    h(
      'div',
      { class: 'qb-card' },
      h('div', { class: 'card-head' }, h('div', {}, h('h2', { text: '给插件作者的用法' }), h('p', { class: 'hint', text: '这个插件只提供 llm 服务；聊天、上下文、工具执行都在你自己的插件里。' }))),
      codeBlock(
        '1. 声明依赖',
        `export default definePlugin({
  // 必需依赖：没装或停用 llm 时，安装/运行会明确报错
  depends: { llm: '*' },
})`,
      ),
      codeBlock(
        '2. 调用（非流式）',
        `interface LLMService {
  chat(req: {
    model?: string
    messages: { role: 'system' | 'user' | 'assistant' | 'tool'; content?: string }[]
    temperature?: number
    max_tokens?: number
  }): Promise<{ text: string; model: string; usage?: { input_tokens?: number; output_tokens?: number } }>
}

const llm = ctx.service<LLMService>('llm')
const res = await llm.chat({
  model: 'chat',
  messages: [{ role: 'user', content: '你好' }],
})
return res.text`,
      ),
      codeBlock(
        '3. 流式',
        `const stream = await session.stream()
for await (const ev of llm.stream({ model: 'chat', messages })) {
  if (ev.type === 'text_delta') await stream.write(ev.text)
}
await stream.end()`,
      ),
      codeBlock(
        '4. 工具调用（执行在调用方）',
        `const res = await llm.chat({ model: 'chat', messages, tools })
if (res.tool_calls?.length) {
  messages.push({ role: 'assistant', content: res.text, tool_calls: res.tool_calls })
  for (const call of res.tool_calls) {
    const args = JSON.parse(call.arguments)
    const output = await runTool(call.name, args)
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) })
  }
  // 再调用一次 llm.chat，把工具结果交回模型
}`,
      ),
      codeBlock(
        '5. 多模态：文生图与改图',
        `// 文生图：省略 model 时使用「设置 → 默认文生图别名」
const img = await llm.generateImage({
  model: 'draw',
  prompt: 'watercolor orange cat on a sunny windowsill',
  size: '1024x1024',
})
// img.base64 / img.contentType / img.byteSize / img.images

// 改图：image 支持 Uint8Array / ArrayBuffer / Data URI / Base64 / 公网 HTTPS URL
const edited = await llm.editImage({
  model: 'edit',
  prompt: '把背景换成雪山日出',
  image: sourceImageBytes,
  mask: optionalMaskBytes,
})`,
      ),
      codeBlock(
        '6. 多模态：语音识别（STT）与语音合成（TTS）',
        `// 语音识别：省略 model 时使用「设置 → 默认语音识别别名」
const stt = await llm.transcribe({
  model: 'whisper',
  audio: audioBytesOrUrl,
  language: 'zh',
})
// stt.text / stt.language / stt.segments

// 语音合成：省略 model 时使用「设置 → 默认语音合成别名」
const tts = await llm.speak({
  model: 'tts',
  text: '你好，欢迎使用 QFlareBot。',
  voice: 'alloy',
  format: 'mp3',
})
// tts.base64 / tts.contentType / tts.byteSize`,
      ),
      codeBlock(
        '7. 按类型查询模型与 Workers AI 桥接',
        `// 默认只返回对话模型（向后兼容既有 Agent 调用方）
const chatModels = await llm.listModels()

// 按任务类型过滤，或传 { all: true } 列出全部类型
const imageModels = await llm.listModels({ kind: 'image' })
const allModels = await llm.listModels({ all: true })

// 在「Workers AI」标签页接入的别名会透明参与上述全部接口，
// listModels() 返回的条目中 source 为 'workers-ai'，调用方无需区分来源。`,
      ),
      h(
        'div',
        { class: 'issue warn' },
        '工具只做定义透传和调用结果归一化，llm 插件不会执行任何工具；循环、超时、权限都由调用方自己控制。',
      ),
      h('p', { class: 'small muted', text: '完整类型见仓库 src/contract.ts。外部插件不能安装本包，按上面的结构声明即可。' }),
    ),
  )

  container.append(
    h(
      'div',
      { class: 'qb-card' },
      h('h2', { text: '能力与限制' }),
      h(
        'ul',
        { class: 'issue-list', style: 'margin-top:8px' },
        h('li', { class: 'small muted', text: '支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Google Gemini；可选桥接 workers-ai 插件。' }),
        h('li', { class: 'small muted', text: '多模态能力：OpenAI 兼容支持文生图 / 改图 / STT / TTS，Google Gemini 支持文生图 / 改图，Workers AI 按绑定模型类型支持全部五类。' }),
        h('li', { class: 'small muted', text: '工具调用和工具结果通过统一的 LLM 服务接口传递；单次多模态媒体输入/输出上限 6 MiB。' }),
        h('li', { class: 'small muted', text: '单次调用默认 15 秒，实际生效上限 20 秒（配置里可填到 28 秒但会被压到 20）；一次事件总共 30 秒，工具循环请自己控制预算。' }),
        h('li', { class: 'small muted', text: 'API Key 只存在插件 KV，调用方拿不到；调用方只能选模型别名。' }),
        h('li', { class: 'small muted', text: '服务不保存会话，也不做重试之外的排队、限流或计费。' }),
      ),
    ),
  )
}
