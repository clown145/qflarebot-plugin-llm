import type { ChatMessage, ChatRequest, ContentPart, MessageContent, ToolChoice } from './contract.js'
import { REASONING_EFFORTS } from './config/types.js'
import { LLMError } from './errors.js'
import { isRecord } from './json.js'

const ROLES = new Set(['system', 'user', 'assistant', 'tool'])
const PART_TYPES = new Set(['text', 'image', 'audio', 'file'])

function bad(message: string): never {
  throw new LLMError('bad_request', message)
}

function checkArguments(text: string, where: string): void {
  if (!text.trim()) return
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    bad(`${where} 的 arguments 不是合法 JSON`)
  }
  if (!isRecord(value)) bad(`${where} 的 arguments 必须是 JSON 对象`)
}

/** 把内容统一成片段数组；字符串视为单个 text 片段 */
export function contentParts(content: MessageContent | undefined): ContentPart[] {
  if (content === undefined) return []
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  return content
}

/** 内容里所有 text 片段拼起来的纯文本；用于「有没有实际内容」的判断与结果回填 */
export function textOfContent(content: MessageContent | undefined): string {
  if (content === undefined) return ''
  if (typeof content === 'string') return content
  return content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
}

function checkPart(part: unknown, where: string): void {
  if (!isRecord(part)) bad(`${where} 必须是对象`)
  const type = part['type']
  if (typeof type !== 'string' || !PART_TYPES.has(type)) {
    bad(`${where}.type 只能是 ${[...PART_TYPES].join(' / ')}`)
  }
  if (type === 'text') {
    if (typeof part['text'] !== 'string') bad(`${where}.text 必须是字符串`)
    return
  }
  // 非文本片段必须给出 url 或 data 之一
  const url = part['url']
  const data = part['data']
  if (url === undefined && data === undefined) bad(`${where} 需要 url 或 data`)
  if (url !== undefined && typeof url !== 'string') bad(`${where}.url 必须是字符串`)
  if (data !== undefined && typeof data !== 'string') bad(`${where}.data 必须是字符串`)
  const mediaType = part['media_type']
  if (mediaType !== undefined && typeof mediaType !== 'string') bad(`${where}.media_type 必须是字符串`)
  if (type === 'audio' && data !== undefined) {
    const format = part['format']
    if (format !== undefined && typeof format !== 'string') bad(`${where}.format 必须是字符串`)
  }
}

function checkContent(content: MessageContent | undefined, where: string, allowEmpty: boolean): void {
  if (content === undefined) {
    if (!allowEmpty) bad(`${where} 不能为空`)
    return
  }
  if (typeof content === 'string') {
    if (!content.trim() && !allowEmpty) bad(`${where} 不能为空`)
    return
  }
  if (!Array.isArray(content)) bad(`${where} 必须是字符串或内容片段数组`)
  content.forEach((part, index) => checkPart(part, `${where}[${index}]`))
  if (!allowEmpty && !textOfContent(content).trim() && content.length === 0) bad(`${where} 不能为空`)
}

/** Gemini 思考签名的形状校验：调用方原样回传，插件只确认字段类型没被弄坏 */
function checkThoughtSignature(item: unknown, where: string): void {
  if (!isRecord(item)) bad(`${where} 必须是对象`)
  if (typeof item['signature'] !== 'string' || !item['signature']) bad(`${where}.signature 必填`)
  if (typeof item['part_index'] !== 'number' || !Number.isInteger(item['part_index']) || item['part_index'] < 0) {
    bad(`${where}.part_index 必须是非负整数`)
  }
  if (item['part_kind'] !== 'text' && item['part_kind'] !== 'function_call') {
    bad(`${where}.part_kind 只能是 text / function_call`)
  }
  for (const key of ['tool_call_id', 'tool_name'] as const) {
    if (item[key] !== undefined && typeof item[key] !== 'string') bad(`${where}.${key} 必须是字符串`)
  }
  if (item['tool_call_index'] !== undefined
    && (typeof item['tool_call_index'] !== 'number' || !Number.isInteger(item['tool_call_index']) || item['tool_call_index'] < 0)) {
    bad(`${where}.tool_call_index 必须是非负整数`)
  }
}

/**
 * Anthropic 思考签名的形状校验：调用方原样回传，插件只确认字段没被弄坏。
 *
 * `thinking` 与 `redacted_thinking` 的必填字段不同：前者要正文 + 签名，
 * 后者要加密数据。残缺的签名在适配器里会被丢弃（不会发出去吃 400），
 * 但「形状明显不对」（缺 signature/data、类型错）应该提前报 bad_request，
 * 别让调用方以为数据已经存好了。
 */
function checkReasoningSignature(item: unknown, where: string): void {
  if (!isRecord(item)) bad(`${where} 必须是对象`)
  if (typeof item['part_index'] !== 'number' || !Number.isInteger(item['part_index']) || item['part_index'] < 0) {
    bad(`${where}.part_index 必须是非负整数`)
  }
  const blockType = item['block_type']
  if (blockType === 'responses_reasoning') {
    for (const key of ['id', 'data'] as const) {
      if (typeof item[key] !== 'string' || !item[key]) bad(`${where}.${key} 必填`)
    }
    const summary = item['summary']
    if (summary !== undefined && (!Array.isArray(summary) || summary.some((text) => typeof text !== 'string'))) {
      bad(`${where}.summary 必须是字符串数组`)
    }
    return
  }
  if (blockType !== 'thinking' && blockType !== 'redacted_thinking') {
    bad(`${where}.block_type 只能是 thinking / redacted_thinking / responses_reasoning`)
  }
  if (blockType === 'redacted_thinking') {
    if (typeof item['data'] !== 'string' || !item['data']) bad(`${where}.data 必填`)
    return
  }
  for (const key of ['thinking', 'signature'] as const) {
    if (item[key] !== undefined && typeof item[key] !== 'string') bad(`${where}.${key} 必须是字符串`)
  }
}

function checkMessage(message: ChatMessage, index: number): void {
  const where = `messages[${index}]`
  if (!isRecord(message)) bad(`${where} 必须是对象`)
  if (!ROLES.has(message.role)) bad(`${where}.role 不合法`)
  if (message.reasoning !== undefined && typeof message.reasoning !== 'string') bad(`${where}.reasoning 必须是字符串`)
  // Gemini 思考签名：调用方原样回传，这里只校验形状（其他协议忽略）
  if (message.thought_signatures !== undefined) {
    if (!Array.isArray(message.thought_signatures)) bad(`${where}.thought_signatures 必须是数组`)
    message.thought_signatures.forEach((item, i) => checkThoughtSignature(item, `${where}.thought_signatures[${i}]`))
  }
  // Anthropic 思考签名：同样只校验形状
  if (message.reasoning_signatures !== undefined) {
    if (!Array.isArray(message.reasoning_signatures)) bad(`${where}.reasoning_signatures 必须是数组`)
    message.reasoning_signatures.forEach((item, i) => checkReasoningSignature(item, `${where}.reasoning_signatures[${i}]`))
  }

  if (message.role === 'system' || message.role === 'user') {
    checkContent(message.content, `${where}.content`, false)
    return
  }
  if (message.role === 'tool') {
    if (!message.tool_call_id) bad(`${where}.tool_call_id 必填`)
    return
  }

  const calls = message.tool_calls
  if (calls !== undefined && !Array.isArray(calls)) bad(`${where}.tool_calls 必须是数组`)
  if (!textOfContent(message.content).trim() && !calls?.length) bad(`${where} 既没有内容也没有工具调用`)
  for (const [i, call] of (calls ?? []).entries()) {
    if (!isRecord(call)) bad(`${where}.tool_calls[${i}] 必须是对象`)
    if (!call.id) bad(`${where}.tool_calls[${i}].id 必填`)
    if (!call.name) bad(`${where}.tool_calls[${i}].name 必填`)
    if (typeof call.arguments !== 'string') bad(`${where}.tool_calls[${i}].arguments 必须是字符串`)
    checkArguments(call.arguments, `${where}.tool_calls[${i}]`)
  }
}

function checkToolChoice(choice: ToolChoice | undefined, names: Set<string>): void {
  if (choice === undefined) return
  if (typeof choice === 'string') {
    if (choice !== 'auto' && choice !== 'none' && choice !== 'required') bad('tool_choice 不合法')
    return
  }
  if (!isRecord(choice) || typeof choice.name !== 'string' || !choice.name) bad('tool_choice 不合法')
  if (!names.has(choice.name)) bad(`tool_choice 指定的工具 ${choice.name} 不在 tools 里`)
}

/** 调用方参数有问题时在发请求前就报 bad_request，别让上游的 400 去猜 */
export function validateChatRequest(request: ChatRequest): void {
  if (!isRecord(request)) bad('请求必须是对象')
  if (request.model !== undefined && typeof request.model !== 'string') bad('model 必须是字符串')
  if (!Array.isArray(request.messages) || request.messages.length === 0) bad('messages 不能为空')
  request.messages.forEach(checkMessage)

  const tools = request.tools
  if (tools !== undefined && !Array.isArray(tools)) bad('tools 必须是数组')
  const names = new Set<string>()
  for (const [i, tool] of (tools ?? []).entries()) {
    if (!isRecord(tool)) bad(`tools[${i}] 必须是对象`)
    if (typeof tool.name !== 'string' || !tool.name.trim()) bad(`tools[${i}].name 必填`)
    if (names.has(tool.name)) bad(`工具名 ${tool.name} 重复`)
    names.add(tool.name)
    if (!isRecord(tool.parameters)) bad(`tools[${i}].parameters 必须是 JSON Schema 对象`)
    if (tool.description !== undefined && typeof tool.description !== 'string') bad(`tools[${i}].description 必须是字符串`)
  }

  checkToolChoice(request.tool_choice, names)
  if (names.size === 0 && request.tool_choice !== undefined && request.tool_choice !== 'auto' && request.tool_choice !== 'none') {
    bad('传了 tool_choice 但没有 tools')
  }
  if (request.temperature !== undefined && (typeof request.temperature !== 'number' || request.temperature < 0 || request.temperature > 2)) {
    bad('temperature 应在 0–2 之间')
  }
  if (request.max_tokens !== undefined && (!Number.isInteger(request.max_tokens) || request.max_tokens < 1)) {
    bad('max_tokens 必须是正整数')
  }
  if (request.top_p !== undefined && (typeof request.top_p !== 'number' || request.top_p < 0 || request.top_p > 1)) {
    bad('top_p 应在 0–1 之间')
  }
  if (request.timeout_ms !== undefined && (typeof request.timeout_ms !== 'number' || request.timeout_ms <= 0)) {
    bad('timeout_ms 必须是正数')
  }
  if (request.reasoning_effort !== undefined && !(REASONING_EFFORTS as string[]).includes(request.reasoning_effort)) {
    bad(`reasoning_effort 只能是 ${REASONING_EFFORTS.join(' / ')}`)
  }
  if (request.stop !== undefined) {
    const stop = request.stop
    if (typeof stop !== 'string' && (!Array.isArray(stop) || stop.some((item) => typeof item !== 'string'))) {
      bad('stop 必须是字符串或字符串数组')
    }
  }
  if (request.cache_key !== undefined && typeof request.cache_key !== 'string') bad('cache_key 必须是字符串')
  if (request.extra_body !== undefined && !isRecord(request.extra_body)) bad('extra_body 必须是对象')
  if (request.json !== undefined && typeof request.json !== 'boolean') bad('json 必须是布尔值')
}
