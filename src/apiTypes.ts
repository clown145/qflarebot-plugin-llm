import type {
  ImageGenResult,
  ModelKind,
  PingResult,
  SpeakResult,
  TranscribeResult,
} from './contract.js'
import type { ConfigIssue, ProtocolMeta, PublicConfig, PublicConfigInput, PublicProviderInput } from './config/types.js'
import type { WorkersAIModelInfo, WorkersAIStatus } from './workersAiBridge.js'

export interface MetaResponse {
  ok: true
  plugin: { name: string; version: string }
  service: { name: 'llm'; contractVersion: 1 }
  protocols: ProtocolMeta[]
  model_kinds?: readonly ModelKind[]
  limits: {
    timeout_min: number
    /** 配置里能填的上限 */
    timeout_max: number
    /** 单次调用实际生效的上限（一次事件所有插件合计 30 秒） */
    call_timeout_max: number
    max_retries: number
    max_tokens_max: number
    body_max_bytes: number
    response_max_bytes: number
    stream_max_bytes: number
    media_max_bytes?: number
  }
}

export interface WorkersAIStatusResponse {
  ok: true
  installed: boolean
  ready: boolean
  reason?: string
  status: WorkersAIStatus | null
  models: WorkersAIModelInfo[]
}

export type MediaTestRequest =
  | {
      kind: 'image'
      alias?: string
      prompt: string
      size?: string
      aspect_ratio?: string
      draft?: PublicConfigInput
    }
  | {
      kind: 'image-edit'
      alias?: string
      prompt: string
      image: string
      mask?: string
      size?: string
      aspect_ratio?: string
      draft?: PublicConfigInput
    }
  | {
      kind: 'stt'
      alias?: string
      audio: string
      language?: string
      prompt?: string
      draft?: PublicConfigInput
    }
  | {
      kind: 'tts'
      alias?: string
      text: string
      voice?: string
      lang?: string
      format?: string
      speed?: number
      draft?: PublicConfigInput
    }

export type MediaTestResponse =
  | { ok: true; kind: 'image'; result: ImageGenResult }
  | { ok: true; kind: 'image-edit'; result: ImageGenResult }
  | { ok: true; kind: 'stt'; result: TranscribeResult }
  | { ok: true; kind: 'tts'; result: SpeakResult }

export interface ConfigGetResponse {
  ok: true
  config: PublicConfig
  issues: ConfigIssue[]
  corrupt: boolean
}

export interface ConfigPutRequest {
  version: number
  config: PublicConfigInput
}

export interface ConfigPutResponse {
  ok: true
  config: PublicConfig
  issues: ConfigIssue[]
  /** 因为接口地址 / 协议变化而没有沿用已存密钥的供应商 id */
  dropped_secrets: string[]
}

export interface TestRequest {
  target?: { alias?: string; provider?: string }
  draft?: PublicConfigInput
}

export interface TestResponse {
  ok: true
  result: PingResult
}

export interface ModelsRequest {
  provider: PublicProviderInput
}

export interface ModelsResponse {
  ok: true
  models: string[]
}

export interface ApiError {
  ok: false
  error: string
  code?: string
  errors?: ConfigIssue[]
  config?: PublicConfig
  /** 因为接口地址 / 协议变化而没有沿用已存密钥的供应商 id */
  dropped_secrets?: string[]
}
