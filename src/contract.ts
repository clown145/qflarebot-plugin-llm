/**
 * 对其他插件公开的服务契约（类型）。
 *
 * 调用方在 depends 里声明 `{ llm: '*' }`，然后 `ctx.service<LLMService>('llm')`。
 * 这个文件只导出类型；外部插件不能安装本包，按 README 的声明片段结构对齐即可。
 */

export type Capability = 'text' | 'image' | 'audio' | 'tools' | 'json' | 'reasoning'

/** 模型任务类型；未配置的老模型默认归为 'chat' */
export type ModelKind = 'chat' | 'image' | 'image-edit' | 'stt' | 'tts'

/**
 * 二进制媒体输入（改图 / 语音识别用，不依赖 R2）：
 * - `Uint8Array` / `ArrayBuffer`
 * - `string`：`https://` 或 `http://` 开头按远程 URL 处理（仅放行公网 HTTPS），其余按 Base64 / Data URI 处理
 * - 显式对象：`{ base64 }` / `{ url }` / `{ bytes }`
 */
export type BinaryInput =
  | Uint8Array
  | ArrayBuffer
  | string
  | { base64: string; contentType?: string; filename?: string }
  | { url: string; contentType?: string; filename?: string }
  | { bytes: Uint8Array | ArrayBuffer; contentType?: string; filename?: string }

/** 多模态内容片段。文本之外的片段只在模型声明了对应能力时才有意义 */
export type ContentPart =
  | { type: 'text'; text: string }
  /** `url` 支持 https 地址或 `data:` URI；`data` + `media_type` 用于直接给 base64 */
  | { type: 'image'; url?: string; data?: string; media_type?: string; detail?: 'auto' | 'low' | 'high' }
  /** 音频：OpenAI 兼容协议按 `input_audio` 传；Anthropic 协议不支持，会抛 unsupported */
  | { type: 'audio'; url?: string; data?: string; media_type?: string; format?: string }
  /** 文档/文件：Anthropic 走 document block；OpenAI 兼容协议不支持，会抛 unsupported */
  | { type: 'file'; url?: string; data?: string; media_type?: string; filename?: string }

/**
 * 消息内容。字符串是最常见的写法；需要图片/音频时传片段数组。
 * 片段数组里的 `text` 片段会被拼成 `ChatResult.text`，其余片段只影响请求。
 */
export type MessageContent = string | ContentPart[]

export interface ToolDefinition {
  name: string
  description?: string
  /** JSON Schema 对象，交给上游原样转换 */
  parameters: Record<string, unknown>
}

/**
 * Gemini 思考签名（`thoughtSignature`）。
 *
 * 签名挂在 part 上，Gemini 2.5/3.x 的思考模型对 functionCall part 的签名做**严格校验**：
 * 多轮工具调用时必须把带签名的 part 原样回传，缺签名会直接 `400 INVALID_ARGUMENT`。
 * 并行工具调用时上游只在**第一个** functionCall part 上给签名。
 *
 * 用数组 + part 定位表达，而不是挂在单条消息上：一次响应里可能有多个文本 part
 * 各自带不同签名，每个 functionCall part 也可以各自带签名。
 * 形状与 serverless-agent 的 `GeminiThoughtSignature` 一致（字段名按本插件的 snake_case 约定）。
 */
export interface ThoughtSignature {
  /**
   * 签名所属 part 在**回传时重建的 parts 数组**里的下标（0-based）。
   *
   * 重建顺序固定为「先 content 里的文本 part，后 tool_calls 的 functionCall part」。
   * 回传时优先按 `tool_call_id` / `tool_name` 精确匹配，匹配不到才退回这个下标。
   */
  part_index: number
  /** part 类型：文本或工具调用 */
  part_kind: 'text' | 'function_call'
  /** 签名原文，原样回传，不要改动 */
  signature: string
  /** `part_kind = 'function_call'` 时：该调用在 `tool_calls` 里的下标 */
  tool_call_index?: number
  /** `part_kind = 'function_call'` 时：对应的 tool call id，回传时优先按它匹配 */
  tool_call_id?: string
  /** `part_kind = 'function_call'` 时：对应的工具名，id 匹配不到时按名字兜底 */
  tool_name?: string
}

/**
 * Anthropic 思考签名或 OpenAI Responses 的加密推理项。
 *
 * Anthropic 在多轮工具调用时要求**把上一轮的思考 block 原样回传**，而且必须排在
 * assistant `content` 的最前面；缺了直接 400：
 *
 * ```
 * Expected `thinking` or `redacted_thinking`, but found `tool_use`
 * ```
 *
 * `reasoning` 只是把思考正文拼成的一段纯文本，装不下签名，所以另开这个数组：
 * 一条 `thinking` block = 正文 + 签名，两者必须成对回传；`redacted_thinking`
 * 是上游加密后的思考内容，插件只能原样保留、无法解读。
 *
 * Responses 将加密推理项与工具调用一起回放，复用同一字段传递原始上下文。
 */
export interface ReasoningSignature {
  /**
   * 该 block 在**回传时重建的 assistant `content` 数组**里的下标（0-based）。
   *
   * 重建顺序固定为「先推理 block（按本下标升序）、后正文 block、后 `tool_use` block」，
   * 与 Anthropic 对 thinking block 必须打头的要求一致。
   */
  part_index: number
  block_type: 'thinking' | 'redacted_thinking' | 'responses_reasoning'
  /** `block_type = 'thinking'` 时的思考正文；回传时必须与签名一起原样带上 */
  thinking?: string
  /** `block_type = 'thinking'` 时的签名原文，不要改动 */
  signature?: string
  /** 加密数据原文，不要改动 */
  data?: string
  /** Responses 推理项的原始 id 和摘要，随加密数据一起回传。 */
  id?: string
  summary?: string[]
}

export interface ToolCall {
  id: string
  name: string
  /** 统一成 JSON 字符串：OpenAI 原样，Anthropic 的 input 对象序列化 */
  arguments: string
}

export type Role = 'system' | 'user' | 'assistant' | 'tool'

export interface ChatMessage {
  role: Role
  content?: MessageContent
  /** assistant 消息里的工具调用 */
  tool_calls?: ToolCall[]
  /** tool 消息对应的调用 id */
  tool_call_id?: string
  /** tool 消息可标记为错误结果（Anthropic 会转成 is_error） */
  is_error?: boolean
  /**
   * assistant 消息里的推理内容（DeepSeek reasoning_content / Anthropic thinking）。
   * OpenAI 兼容协议原样回填为 reasoning_content（DeepSeek 思考工具调用必需）；
   * Anthropic 的思考 block 回传走 `reasoning_signatures`，正文与签名必须成对。
   */
  reasoning?: string
  /**
   * Gemini 思考签名集合（文本 part 与 functionCall part 都在这里）。
   *
   * 调用方原样保存 `ChatResult.thought_signatures`，下一轮塞回 assistant 消息即可；
   * 其他协议不产生也不需要这个字段。
   */
  thought_signatures?: ThoughtSignature[]
  /**
   * Anthropic / OpenAI Responses 的推理上下文。调用方原样保存
   * `ChatResult.reasoning_signatures`，下一轮随 assistant 的工具调用回传。
   */
  reasoning_signatures?: ReasoningSignature[]
}

export type ToolChoice = 'auto' | 'none' | 'required' | { name: string }

export interface ChatRequest {
  /** 模型别名；省略时用配置里的 default_model */
  model?: string
  messages: ChatMessage[]
  tools?: ToolDefinition[]
  tool_choice?: ToolChoice
  temperature?: number
  max_tokens?: number
  top_p?: number
  stop?: string | string[]
  /**
   * 思考等级（推理深度）。不传则用模型配置里的 `reasoning_effort`；
   * 两边都没有就不干预，交给上游默认值。
   *
   * 这是**跨协议的公共词汇**，各协议翻译成自己的形状：
   * - OpenAI 兼容 → `reasoning_effort`
   * - OpenAI Responses → `reasoning.effort`
   * - Anthropic → `thinking.budget_tokens`
   * - Gemini 2.5 → `thinkingConfig.thinkingBudget`；3.x → `thinkingLevel`
   *
   * 注意：不是所有模型都支持。不支持的上游有的静默忽略、有的报错，
   * 所以只在显式配置时才发送（见 protocols/thinking.ts）。
   */
  reasoning_effort?: 'minimal' | 'low' | 'medium' | 'high'
  /** 要求 JSON 对象输出；Anthropic 协议不支持，会抛 unsupported */
  json?: boolean
  /**
   * 本次调用的超时（毫秒）。不传用配置里的值；超过上限会被压到上限。
   * 一次 QQ 事件的所有插件合计只有 30 秒，工具循环请自己留余量（见 README「限制」）。
   */
  timeout_ms?: number
  signal?: AbortSignal
  /**
   * 可选的提示词缓存键（通常为会话 ID）。
   * 官方 OpenAI / Responses 接口会映射为 `prompt_cache_key` 以提升并发缓存命中率；
   * 第三方兼容网关不主动发送，避免严格校验的网关报未知字段 400。
   */
  cache_key?: string
  /** 透传给上游的额外字段；model/messages/stream 等核心字段不会被覆盖 */
  extra_body?: Record<string, unknown>
}

export interface Usage {
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
  /** 命中提示词缓存的输入 token 数（各协议统一口径） */
  cached_tokens?: number
  /** 本次新写入提示词缓存的输入 token 数（Anthropic cache_creation_input_tokens） */
  cache_creation_input_tokens?: number
}

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'other'

export interface ChatResult {
  text: string
  /** 推理模型的思考内容；上游没返回时不出现 */
  reasoning?: string
  tool_calls?: ToolCall[]
  /**
   * Gemini 思考签名集合；需要调用方保存并在下一轮作为
   * `ChatMessage.thought_signatures` 原样回传。
   */
  thought_signatures?: ThoughtSignature[]
  /**
   * Anthropic / OpenAI Responses 的推理上下文；作为
   * `ChatMessage.reasoning_signatures` 原样回传。
   */
  reasoning_signatures?: ReasoningSignature[]
  finish_reason?: FinishReason
  alias: string
  /** 供应商标识（配置里的 id） */
  provider: string
  /** 上游模型名 */
  model: string
  usage?: Usage
  latency_ms: number
}

export type StreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; arguments_delta?: string }
  /** Gemini 思考签名；调用方收集后在下一轮作为 `thought_signatures` 回传 */
  | ({ type: 'thought_signature' } & ThoughtSignature)
  /** Anthropic / OpenAI Responses 的推理上下文；在下一轮作为 `reasoning_signatures` 回传 */
  | ({ type: 'reasoning_signature' } & ReasoningSignature)
  | { type: 'done'; result: ChatResult }

export interface ImageGenRequest {
  /** 模型别名；省略时用配置里的 default_image_model */
  model?: string
  prompt: string
  negative_prompt?: string
  /** OpenAI 风格尺寸（如 '1024x1024'）；未传 width/height 时自动拆解 */
  size?: string
  width?: number
  height?: number
  /** 宽高比（如 '1:1' / '16:9'），适用于 Gemini / Imagen 等 */
  aspect_ratio?: string
  /** 生成张数（默认 1，1–4） */
  n?: number
  quality?: string
  style?: string
  steps?: number
  guidance?: number
  seed?: number
  timeout_ms?: number
  signal?: AbortSignal
  /** 透传额外上游字段；核心字段不会被覆盖 */
  extra_body?: Record<string, unknown>
}

export interface GeneratedImage {
  /** 纯 Base64（不含 data:...;base64, 前缀） */
  base64: string
  contentType: string
  byteSize: number
  revised_prompt?: string
}

export interface ImageGenResult {
  /** 主图（与 images[0] 一致，方便单图调用方直接取用） */
  base64: string
  contentType: string
  byteSize: number
  /** 全部生成的图片（至少 1 张） */
  images: GeneratedImage[]
  revised_prompt?: string
  /** 多模态图像模型（如 Gemini）同时返回的文字说明 */
  text?: string
  alias: string
  provider: string
  model: string
  latency_ms: number
}

export interface ImageEditRequest {
  /** 模型别名；省略时用配置里的 default_image_edit_model */
  model?: string
  prompt: string
  image: BinaryInput
  mask?: BinaryInput
  negative_prompt?: string
  size?: string
  width?: number
  height?: number
  aspect_ratio?: string
  n?: number
  strength?: number
  steps?: number
  guidance?: number
  seed?: number
  timeout_ms?: number
  signal?: AbortSignal
  extra_body?: Record<string, unknown>
}

export interface TranscribeSegment {
  id?: number
  start?: number
  end?: number
  text: string
}

export interface TranscribeRequest {
  /** 模型别名；省略时用配置里的 default_stt_model */
  model?: string
  audio: BinaryInput
  language?: string
  prompt?: string
  temperature?: number
  /** 透传给支持 VAD 的后端（如 Workers AI Whisper Turbo） */
  vad_filter?: boolean
  timeout_ms?: number
  signal?: AbortSignal
  extra_body?: Record<string, unknown>
}

export interface TranscribeResult {
  text: string
  language?: string
  duration?: number
  segments?: TranscribeSegment[]
  alias: string
  provider: string
  model: string
  latency_ms: number
}

export interface SpeakRequest {
  /** 模型别名；省略时用配置里的 default_tts_model */
  model?: string
  text: string
  /** 音色 / 说话人（OpenAI voice、Workers AI Aura speaker） */
  voice?: string
  /** 语言代码（如 'zh' / 'en'，Workers AI MeloTTS lang） */
  lang?: string
  /** 输出音频格式（如 'mp3' / 'opus' / 'aac' / 'flac' / 'wav' / 'pcm'） */
  format?: string
  /** 语速（如 OpenAI 0.25–4.0） */
  speed?: number
  timeout_ms?: number
  signal?: AbortSignal
  extra_body?: Record<string, unknown>
}

export interface SpeakResult {
  /** 纯 Base64（不含 data:...;base64, 前缀） */
  base64: string
  contentType: string
  byteSize: number
  alias: string
  provider: string
  model: string
  latency_ms: number
}

export interface ListModelsOptions {
  /** 只列指定任务类型的别名；省略且 all 不为 true 时默认只列 'chat'（与既有调用方兼容） */
  kind?: ModelKind
  /** 为 true 时返回全部任务类型的可用别名 */
  all?: boolean
}

export interface ModelInfo {
  alias: string
  provider: string
  model: string
  /** 模型任务类型；老模型默认为 'chat' */
  kind?: ModelKind
  /** 来源：外部 HTTP 供应商（默认省略或 'provider'）或桥接自 workers-ai 插件 */
  source?: 'provider' | 'workers-ai'
  capabilities: Capability[]
  /** 输入上下文上限（tokens），未知时不返回 */
  context_window?: number
  /** 模型输出上限（tokens），未知时不返回 */
  max_output_tokens?: number
  max_tokens?: number
  temperature?: number
  /** 该模型配置的默认思考等级；没配时不返回 */
  reasoning_effort?: 'minimal' | 'low' | 'medium' | 'high'
}

export interface ResolvedModel extends ModelInfo {
  provider_name: string
}

export interface PingResult {
  ok: boolean
  latency_ms: number
  alias?: string
  /** 解析出供应商时才出现；配置读失败等早期错误没有 */
  provider?: string
  model?: string
  text?: string
  usage?: Usage
  error?: string
}

export interface LLMService {
  readonly contractVersion: 1
  /**
   * 列出当前可用的模型别名。
   * 默认只列对话模型（'chat'），避免既有调用方（如 agent）把画图/语音别名当成聊天模型；
   * 传入 `{ kind }` 可按任务类型查询，传入 `{ all: true }` 返回全部类型。
   */
  listModels(opts?: ListModelsOptions): Promise<ModelInfo[]>
  /** 不发起请求，只解析别名；不含 key / base_url。省略 alias 时取对应 kind 的默认别名 */
  resolve(alias?: string, opts?: { kind?: ModelKind }): Promise<ResolvedModel>
  chat(req: ChatRequest): Promise<ChatResult>
  stream(req: ChatRequest): AsyncIterable<StreamEvent>
  generateImage(req: ImageGenRequest): Promise<ImageGenResult>
  editImage(req: ImageEditRequest): Promise<ImageGenResult>
  transcribe(req: TranscribeRequest): Promise<TranscribeResult>
  speak(req: SpeakRequest): Promise<SpeakResult>
  /** 管理页与健康检查用：发一条极小的请求 */
  ping(opts?: { alias?: string; provider?: string }): Promise<PingResult>
}

export type LLMErrorCode =
  | 'config'
  | 'unknown_model'
  | 'auth'
  | 'rate_limit'
  | 'timeout'
  | 'aborted'
  | 'network'
  | 'upstream'
  | 'bad_request'
  | 'bad_response'
  | 'unsupported'
