# qflarebot-plugin-llm

QFlareBot 的 LLM 接口插件：提供供应商与模型配置页，并通过 `llm` 服务向其他插件提供统一的对话、文生图、改图、语音识别（STT）与语音合成（TTS）接口，并可选桥接 `qflarebot-plugin-workers-ai`。

聊天、会话管理和工具执行不在本插件范围内，由调用方实现。

## 功能

- 管理多个 LLM 供应商，支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Google Gemini。
- 统一模型别名与任务类型：`chat`（对话，默认）、`image`（文生图）、`image-edit`（改图）、`stt`（语音识别）、`tts`（语音合成），支持按任务类型分别设置默认别名。
- 模型元数据：上下文窗口、输出上限和图片/音频/工具/推理等能力，可从 models.dev 自动填充，也可手动维护。
- 提供 `chat`、`stream`、`generateImage`、`editImage`、`transcribe`、`speak`、`listModels`、`resolve`、`ping` 接口。
- 可选集成 `qflarebot-plugin-workers-ai`（`depends: { 'workers-ai': 'optional' }`）：未安装或停用时完全静默；已启用时可在独立「Workers AI」页签一键将 Cloudflare Workers AI 的对话、画图、改图、STT、TTS 模型接入 `llm` 统一别名。
- 工具定义与工具调用结果透传，由调用方执行工具。
- 多模态输入：文本、图片、音频（OpenAI Chat Completions / Gemini）、文件（OpenAI Responses / Anthropic / Gemini），实际能力取决于模型。
- 推理内容透传：DeepSeek `reasoning_content` 与 Anthropic thinking block 通过 `reasoning` / `reasoning_delta` 返回。
- 思考签名往返：Gemini 使用 `thought_signatures`；Anthropic 和 OpenAI Responses 使用 `reasoning_signatures`。多轮工具调用时请原样回传。
- 思考等级：按模型配置推理深度（很浅/浅/中/深），自动换算为各协议的字段。
- 独立的配置页面，支持供应商/模型增删改、启停、对话与多模态在线测试（图片预览、音频播放）、Workers AI 一键接入、拉取上游模型、导入导出。
- API Key 仅保存在插件 KV 中，页面不回显；导出文件不包含 Key 和任何可能带密钥的请求头。

## 环境要求

- QFlareBot（插件清单 API 版本 1）
- 插件权限：`net`、`kv`
- 可选依赖：`workers-ai`（安装 `qflarebot-plugin-workers-ai` 后自动可用，不装完全不影响使用）
- 不需要 D1、R2 或 Durable Object

## 安装

将仓库推送到公开 GitHub 后，在机器人面板「插件 → 安装插件 → 仓库链接」中粘贴仓库地址。

- 插件名：`llm`
- 包名：`qflarebot-plugin-llm`

> 插件市场里的条目需要单独向 [QFlareBot/plugins](https://github.com/QFlareBot/plugins) 提 PR 登记，登记前市场里搜不到本插件。

## 配置

安装后打开侧栏「插件页面 → LLM 接口」。

1. 在「模型服务」左侧点「添加」，选一个服务商模板，填写 API Key 后保存供应商。
2. 点「刷新上游」读取接口的模型列表，用「+」逐个添加，或「全部添加」。
3. 也可以「添加模型」手动填写上游模型名；别名供调用方使用，留空会按模型名自动生成。
4. 「全部别名」视图可以跨供应商检查别名、启停、测试和设置默认模型。
5. 在「设置」中选择默认模型别名和超时，点「保存设置」。
6. 在「概览」中执行一次测试，确认接口地址、Key 和模型可用。

调用方使用模型别名，不直接依赖供应商或上游模型名。

供应商、模型添加/编辑和默认设置需要点击保存；关闭有修改的模型弹窗会提示继续编辑或放弃修改。模型启停、删除和默认模型切换立即保存。保存失败保留输入，可直接重试。已有供应商的连接表单默认折叠，展开“编辑连接”即可修改。

使用 Responses 时，可选择「OpenAI Responses」模板，或在已有供应商的「编辑连接 → 协议」里选择「OpenAI Responses」。官方地址填 `https://api.openai.com/v1`；中转需要提供 `/responses`。切换已有供应商的协议后请重新填写 API Key；该供应商下的模型别名可以继续使用。

概览的快速测试使用已保存配置；供应商页的测试使用当前供应商草稿，结果中会显示配置来源、接口地址和模型。

### 命令

配好供应商与模型后，Bot 管理员（`permission: 'bot_admin'`）可以在聊天里用 `/llm` 查看和切换**全局默认模型**：

| 命令 | 权限 | 说明 |
| --- | --- | --- |
| `/llm` | Bot 管理员 | 列出所有可用别名（标出当前默认的那个）与序号 |
| `/llm use <序号或别名>` | Bot 管理员 | 切换默认模型，写入配置（全局生效，不是按会话） |
| `/llm 模型` | Bot 管理员 | 同上（中文别名） |

说明：

- 该命令仅对 Bot 管理员开放（与 `workers-ai` 的 `/wai` 一致），避免群内普通成员读取配置信息或修改全局默认模型。
- 序号来自列表顺序，配置一变就会错位；别名是稳定标识，脚本/习惯用法建议用别名。
- 切换成功才写 KV（KV 有每日写入额度），已经是当前模型时直接返回提示、不写。
- 「全局默认」意味着所有会话都会用它。需要按会话切换的调用方，请自己持会话表并用
  `ChatRequest.model` 每次指定，接口本来就支持。
- 配置还没建好（没有供应商/模型）时，命令会提示去面板「插件 → LLM 接口」配置。

### 配置存储

配置在独立页面中管理，保存在插件 KV 的 `config:v1` 键中，不使用面板的通用配置表单。

> 面板「插件」详情页的「插件配置」卡片对本插件不起作用：本插件没有声明 `configSchema`，那张卡片只是给出一份不会被读取的 JSON 编辑框。配置请一律在「插件页面 → LLM 接口」里改。不要在那张卡片里写 API Key —— 没有 `writeOnly` 标记的字段不会脱敏。

- API Key 只存储在 KV 中，接口只返回 `api_key_set` 布尔值。
- 保存时按供应商合并 Key：留空保留、填写替换、清除删除。**保留只发生在接口地址与协议都没变时**——改了地址或协议又没重新填 Key，旧 Key 会被丢弃（页面会提示）。
- 导出的 JSON 不包含 Key、Key 状态；请求头只导出展示类白名单（`X-Title`、`HTTP-Referer` 等），其余头名记在 `headers_omitted` 里，值不导出。
- 导入后，同标识且地址/协议一致的供应商沿用本机已存 Key；地址变了的需要重新填写。
- KV 读取失败时配置接口返回 503，不会把读取失败当成空配置覆盖已有数据。
- KV 里是坏 JSON 或不是配置对象时返回 200 + `corrupt: true` 和空配置，页面重新保存即可覆盖；不会被误判成读失败。
- KV 为最终一致：保存后其他边缘节点可能需要约一分钟同步。
- 卸载时选择清除数据会删除配置和 Key；不清除则保留。

### 接口地址限制

**默认：**

- 只接受 `https` 地址：API Key 走 `Authorization` / `x-api-key` 头，明文 HTTP 会在链路上暴露。
- 拒绝回环与内网地址（`localhost`、`127.0.0.0/8`、`10.`、`172.16.`–`172.31.`、`192.168.`、`169.254.`，IPv6 的映射 / ULA / 链路本地形态也拦）。
- 不要在「额外请求头」里写 `Authorization` / `x-api-key` / `x-goog-api-key`：这些头由适配器按 API Key 生成，重复设置会拼出坏值，保存时会被拦下。

**例外：上游只能用 IP 时**

IP 地址签不出证书，自签证书 Cloudflare 的 `fetch` 也不认，所以那种部署只能走明文 HTTP。
在供应商表单里打开「**允许明文 HTTP / 内网地址（高级）**」即可，默认关：

- 打开后，该供应商可以使用 `http://` 地址，也可以指向内网主机；
- **代价**：API Key 会明文经过链路，也可能被发到内网服务。只在可信网络里用；
- **云厂商元数据地址始终拒绝**（`169.254.0.0/16` 全段、`[fd00:ec2::254]`、链路本地 IPv6），
  即使打开这个开关也一样——那个地址能换到实例凭证，没有任何正当理由去请求它；
- 每个供应商各自独立，开关只影响这一个。一台机器人上可以同时有一个走 https 的公网供应商
  和一个走 http 的局域网上游。

**IPv6 地址照常支持**，方括号写法即可：

```
http://[2400:3200::1]:8080/v1
https://[2606:4700::6810:85e5]/v1
```

- 纯 IPv6 的**公网**地址走 https 时**不需要**打开上面那个开关（和 IPv4 一样要证书，
  域名签的证书对 IPv6 同样适用）；
- 直接写 IPv6 字面量（没有域名）时签不出证书，跟 IPv4 一样需要打开开关走明文；
- 内网 / 回环 / 链路本地的 IPv6（`[::1]`、`[fd00::1]`、`[fe80::1]`）默认拒绝，
  打开开关后与 IPv4 内网同等对待（元数据那几条仍然拒绝）。

### 模型元数据

「刷新上游」后的快速添加，以及模型弹窗里按上游模型名自动查询的目录信息，会从 [models.dev](https://models.dev) 读取模型元数据，自动填充：

- `context_window`：输入上下文上限
- `max_output_tokens`：模型输出上限
- `capabilities`：文本、图片、音频、工具、推理（JSON 按协议默认）

说明：

- 元数据只在配置页按需拉取，运行时不请求 models.dev。
- 目录请求在浏览器里直接发（不经过 Worker，避免解析 5.9 MB JSON 的 CPU）。总预算 10 秒，失败后回退到备用域名。
- 目录里没有的模型（自建模型、本地模型）需要手动填写。
- 手动修改优先于目录值；自动查询只填充空字段。模型弹窗里的「重新获取」也只填空字段；要覆盖已有值，用「按来源填充」。
- 同名模型出现在多个供应商下时，只自动填入各来源一致的字段；上下文、输出上限或能力冲突时留空，并在模型弹窗里提示选择来源或手动填写。
- 指定供应商时优先使用该供应商的目录数据；供应商不在目录里时退回全部同名候选。

### 思考等级（推理深度）

在模型弹窗的「请求默认值」里可以给一个模型设置**思考等级**，控制推理模型「想多深」。
它是模型级的默认值，和 `temperature`、`max_tokens` 同类：调用方不传就用它。
留空 = 不干预，交给上游模型的默认行为。

四个等级：**很浅 / 浅 / 中 / 深**。之所以给语义等级而不是让用户填 token 数，
是因为各协议的表达方式不同，而且同一协议还随模型世代变化：

| 协议 | 实际发出的字段 | 换算 |
| --- | --- | --- |
| OpenAI 兼容 | `reasoning_effort` | 等级名原样透传 |
| OpenAI Responses | `reasoning.effort` | 等级名原样透传，支持的等级取决于模型 |
| Anthropic | `thinking: { type: 'enabled', budget_tokens }` | 很浅不发字段；浅/中/深 = 1024/4096/8192 |
| Gemini 2.5 | `generationConfig.thinkingConfig.thinkingBudget` | 很浅=0（关闭）、浅/中/深 = 1024/4096/8192 |
| Gemini 3.x | `generationConfig.thinkingConfig.thinkingLevel` | `MINIMAL` / `LOW` / `MEDIUM` / `HIGH` |

几个要留意的点：

- **只在显式配置时才发送**。没配就完全不带这些字段，对「不认它的兼容网关」零影响。
- **Anthropic 会自动抬高 `max_tokens`，但不会超过模型输出上限**。它要求 `budget_tokens < max_tokens`，而且思考与正文**共享**输出预算，所以开启思考时 `max_tokens` 至少是「预算 + 1024」。模型的 `max_output_tokens` 是硬上限（例如 8192）：顶到上限时插件会把预算压到上限以内；真的放不下（连最小合法预算 + 余量都超）就**这一轮不发思考**，不会发一个必定 400 的组合。
- **Gemini 按模型名二选一**：`gemini-2.5-*` 用 `thinkingBudget`，`gemini-3-*` / `gemini-3.*` 用 `thinkingLevel`。混用会 400。
- **Gemini 的 `maxOutputTokens` 必须大于 `thinkingBudget`**：插件会把 `maxOutputTokens` 抬到「预算 + 1024」，并按模型的 `max_output_tokens` 压回；压不下就把思考降成关闭（`thinkingBudget: 0`）。
- **Gemini 2.5 Pro 不接受 `thinkingBudget: 0`**（只收 128–32768 或 -1），所以「很浅」在 Pro 上会发 128；2.5 Flash 系列仍然是 0（关闭思考）。
- **不是所有模型都支持**。不支持的上游有的静默忽略、有的报错。模型能力里勾了「推理」不代表上游一定认，配之前建议先在「概览」里测一次。
- 上游返回的思考内容或推理摘要通过 `reasoning` / `reasoning_delta` 提供。Anthropic 的思考 block 和 Responses 的加密推理项通过 `reasoning_signatures` 回传。

## 服务接口

服务名 `llm`，契约版本 `1`。完整类型见 [`src/contract.ts`](./src/contract.ts)。

调用方在插件定义中声明依赖：

```ts
export default definePlugin({
  depends: { llm: '*' },
})
```

```ts
type ModelKind = 'chat' | 'image' | 'image-edit' | 'stt' | 'tts'

interface LLMService {
  readonly contractVersion: 1
  /** 默认只返回对话模型（'chat'），保证既有调用方（如 agent）不受画图/语音模型干扰；传 { kind } 或 { all: true } 按需查询 */
  listModels(opts?: { kind?: ModelKind; all?: boolean }): Promise<ModelInfo[]>
  /** 不发起请求，只解析别名；省略 alias 时取对应 kind 的默认别名 */
  resolve(alias?: string, opts?: { kind?: ModelKind }): Promise<ResolvedModel>
  chat(req: ChatRequest): Promise<ChatResult>
  stream(req: ChatRequest): AsyncIterable<StreamEvent>
  generateImage(req: ImageGenRequest): Promise<ImageGenResult>
  editImage(req: ImageEditRequest): Promise<ImageGenResult>
  transcribe(req: TranscribeRequest): Promise<TranscribeResult>
  speak(req: SpeakRequest): Promise<SpeakResult>
  ping(opts?: { alias?: string; provider?: string }): Promise<PingResult>
}

interface ModelInfo {
  alias: string
  provider: string
  model: string
  kind?: ModelKind
  source?: 'provider' | 'workers-ai'
  capabilities: ('text' | 'image' | 'audio' | 'tools' | 'json' | 'reasoning')[]
  context_window?: number
  max_output_tokens?: number
}
```

> **向后兼容约定**：`listModels()` 不传参数时只返回已启用的 `'chat'` 模型（含已接入的 Workers AI 对话模型），因此 `qflarebot-plugin-agent` 等既有对话调用方和 `/llm` 命令不会把文生图/语音别名混进聊天模型列表。查询多模态别名请传 `listModels({ kind: 'image' })` 或 `listModels({ all: true })`。

接口形状一旦改动会换服务名（`llm2`），不会原地改形状——调用方按服务名对齐即可。

### 非流式调用

```ts
const llm = ctx.service<LLMService>('llm')
const result = await llm.chat({
  model: 'chat',
  messages: [
    { role: 'system', content: '你是一个简洁的助手。' },
    { role: 'user', content: '你好' },
  ],
  temperature: 0.7,
  max_tokens: 1024,
})
return result.text
```

### 流式调用

```ts
const stream = await session.stream()
for await (const event of llm.stream({ model: 'chat', messages })) {
  if (event.type === 'text_delta') await stream.write(event.text)
}
await stream.end()
```

`session.stream()` 只在单聊真正流式；群聊由运行时在 `end()` 时一次性发出，调用方不需要另写降级。

### 推理内容

```ts
for await (const event of llm.stream({ model: 'reasoner', messages })) {
  if (event.type === 'reasoning_delta') showThinking(event.text)
  if (event.type === 'text_delta') await stream.write(event.text)
}
```

非流式结果里是 `result.reasoning`。使用 OpenAI 兼容协议时，将它原样放回下一次请求的
assistant 消息 `reasoning` 字段，插件会回填为 `reasoning_content`；DeepSeek 思考模式的
工具调用需要它，空字符串也应保留。普通 assistant 消息没有此字段时不会自动添加。

流式响应需要收到协议结束标记或完成原因才会产出 `done`。如果连接提前结束，
会抛出 `bad_response`，此前收到的增量只能视为未完成内容。

Anthropic 开启思考后，多轮工具调用必须把上一轮的 thinking block 原样带回去（否则 400），
而 thinking block 的签名与正文必须成对——纯文本装不下签名，所以另用
`ChatResult.reasoning_signatures` 表达，见下一节。

### Gemini 思考签名（必须回传）

Gemini 2.5/3.x 的思考模型对 `functionCall` part 的 `thoughtSignature` 做**严格校验**：多轮工具调用时，带签名的 part 必须原样回传，否则上游直接返回 `400 INVALID_ARGUMENT: Function call is missing a thought_signature`。这不是可选的性能优化，不处理会让 Gemini + 工具的多轮调用完全不可用。

签名挂在 part 上，一次响应里可能有多个 part 各自带签名（多个文本 part、多个 functionCall part），所以用**数组 + part 定位**表达，形状与 serverless-agent 的 `GeminiThoughtSignature` 一致：

```ts
interface ThoughtSignature {
  part_index: number              // 回传时重建的 parts 数组下标
  part_kind: 'text' | 'function_call'
  signature: string               // 原样回传，不要改动
  tool_call_index?: number        // part_kind=function_call：在 tool_calls 里的下标
  tool_call_id?: string           // 优先按它匹配回传位置
  tool_name?: string              // id 对不上时按名字兜底
}
```

`ChatResult.thought_signatures` 拿到的数组**原样**塞回下一轮 assistant 消息即可：

```ts
const result = await llm.chat({ model: 'gemini', messages, tools })
if (result.tool_calls?.length) {
  messages.push({
    role: 'assistant',
    content: result.text,
    thought_signatures: result.thought_signatures,  // 原样回传，漏了下一轮会 400
    tool_calls: result.tool_calls,
  })
  // ...执行工具，push tool 消息，再次调用
}
```

说明：

- 回传时按 `tool_call_id` → `tool_name` → `tool_call_index` 的顺序匹配 functionCall part，文本签名按 `part_index` 贴回（越界时退回最后一个文本 part）。
- 并行工具调用时上游只在**第一个** `functionCall` part 上给签名，插件如实反映，回传时也只需要那一个。
- 流式调用同样可用：每个签名通过 `thought_signature` 事件透出（携带同样的定位字段），`done.result.thought_signatures` 里是汇总后的完整数组。
- 其他协议不产生也不需要这个字段，传了会被忽略。
- 调用方如果只存 `text` 和 `tool_calls` 而不存签名，Gemini 多轮工具调用会失败——这是接入 Gemini 时最容易漏的一步。

### Anthropic 思考签名（同样必须回传）

Anthropic 的 extended thinking 有一个容易漏的硬约束：**开了思考之后，带 `tool_use` 的
assistant 消息必须以 `thinking` / `redacted_thinking` block 开头**，否则第二轮直接 400：

```
messages.1.content.0.type: Expected `thinking` or `redacted_thinking`, but found `tool_use`
```

`reasoning` 只是一段拼接的纯文本，装不下签名；`redacted_thinking` 更是上游加密后的数据，
插件只能原样搬运。所以思考 block 单独用数组表达：

```ts
interface ReasoningSignature {
  part_index: number                                  // 回传时重建 content 数组里的下标
  block_type: 'thinking' | 'redacted_thinking'
  thinking?: string                                   // block_type=thinking：思考正文
  signature?: string                                  // block_type=thinking：签名原文
  data?: string                                       // block_type=redacted_thinking：加密数据
}
```

`ChatResult.reasoning_signatures` 拿到的数组**原样**塞回下一轮 assistant 消息即可：

```ts
const result = await llm.chat({ model: 'claude-thinking', messages, tools })
if (result.tool_calls?.length) {
  messages.push({
    role: 'assistant',
    content: result.text,
    reasoning_signatures: result.reasoning_signatures,  // 漏了下一轮必 400
    tool_calls: result.tool_calls,
  })
  // ...执行工具，push tool 消息，再次调用
}
```

说明：

- block 回传时**自动排在 assistant `content` 的最前面**，顺序由插件保证，调用方不用管。
- 正文与签名缺一不可：调用方没存全的残缺签名会被丢弃（发出去只会 400）。
- 流式调用同样可用：每个 block 通过 `reasoning_signature` 事件透出，
  `done.result.reasoning_signatures` 里是汇总后的完整数组。
- `thinking` 的正文增量仍然通过 `reasoning_delta` 事件 / `result.reasoning` 返回，供展示。
- 有思考时 `tool_choice` 只能是 `auto`：`required` 与指定工具都会被上游拒绝，插件会
  **降级为 auto 并记一条 warn 日志**，不再让整轮对话 400。
- 有思考时 `temperature` 只能是 1、`top_p` 只能是 0.95–1：不合法的值会被插件**丢弃**
  （等价于用上游默认值 1），不会原样发出去吃 400。

### OpenAI Responses 的推理上下文

Responses 请求使用 `store: false`。上游返回的加密推理项以 `block_type: 'responses_reasoning'` 放进 `result.reasoning_signatures`。工具循环里，把这个数组和 `tool_calls` 一起原样放回 assistant 消息；插件会在下一次请求中按 `call_id` 配对工具结果并回放推理项。流式调用从 `done.result.reasoning_signatures` 读取完整数组。`reasoning` 只有可展示的推理摘要。

### 多模态输入

`content` 可以是字符串，也可以是内容片段数组：

```ts
await llm.chat({
  model: 'vision',
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: '这张图里是什么？' },
      { type: 'image', url: 'https://example.com/cat.png' },
    ],
  }],
})
```

| 片段 | OpenAI Chat Completions | OpenAI Responses | Anthropic | Gemini |
| --- | --- | --- | --- | --- |
| `text` | ✅ | ✅ | ✅ | ✅ |
| `image`（`url` 或 `data` + `media_type`） | ✅ | ✅ | ✅ | ✅（图片走 `inline_data` / `file_data`） |
| `audio`（`data` + `format`） | ✅ | ❌ 抛 `unsupported` | ❌ 抛 `unsupported` | ✅ |
| `file`（`url` 或 `data` + `media_type`） | ❌ 抛 `unsupported` | ✅ | ✅ | ✅ |

片段数组里的 `text` 片段会拼成 `ChatResult.text`，其余片段只影响请求。

### 多模态生成与语音（文生图 / 改图 / STT / TTS）

所有二进制输入（`BinaryInput`）均支持 `Uint8Array` / `ArrayBuffer` / 纯 Base64 / `data:` URI / 公网 `https://` URL，以及 `{ base64, contentType?, filename? }` / `{ bytes, contentType?, filename? }` / `{ url }` 显式对象，**不依赖 R2**。远程 URL 强制公网 HTTPS + 严格 SSRF 检查（每一跳重定向都会复检，最多 3 跳），单个媒体输入/输出硬上限为 **6 MiB**。

```ts
const llm = ctx.service<LLMService>('llm')

// 1. 文生图（省略 model 时使用 default_image_model）
const img = await llm.generateImage({ prompt: '一只戴眼镜的橘猫，赛博朋克风格', size: '1024x1024' })
// img.base64（纯 Base64，无 data: 前缀）、img.contentType、img.byteSize、img.images

// 2. 改图（省略 model 时优先使用 default_image_edit_model，未设置时自动复用兼任改图的外部 default_image_model）
const edited = await llm.editImage({
  prompt: '把背景换成雪山',
  image: { base64: img.base64, contentType: img.contentType },
})

// 3. 语音识别 STT（省略 model 时使用 default_stt_model）
const stt = await llm.transcribe({ audio: 'https://example.com/voice.mp3', language: 'zh' })
// stt.text, stt.language, stt.segments

// 4. 语音合成 TTS（省略 model 时使用 default_tts_model）
const tts = await llm.speak({ text: '你好，世界', voice: 'alloy', format: 'mp3' })
// tts.base64, tts.contentType, tts.byteSize
```

各外部协议与 Workers AI 支持矩阵：

| 后端 / 协议 | `generateImage` | `editImage` | `transcribe` (STT) | `speak` (TTS) |
| --- | --- | --- | --- | --- |
| `openai` / `openai-responses` | ✅ `POST /images/generations`（自动处理 `b64_json` / `url` 与 `gpt-image-*` 兼容） | ✅ `POST /images/edits`（multipart） | ✅ `POST /audio/transcriptions`（multipart） | ✅ `POST /audio/speech`（二进制转分块 Base64） |
| `gemini` | ✅ `generateContent`（`responseModalities: ['TEXT','IMAGE']`）与 Imagen `:predict` | ✅ `generateContent`（`inlineData` 图文输入输出；Imagen 抛 `unsupported`） | ❌ 抛 `unsupported` | ❌ 抛 `unsupported` |
| `anthropic` | ❌ 抛 `unsupported` | ❌ 抛 `unsupported` | ❌ 抛 `unsupported` | ❌ 抛 `unsupported` |
| `workers-ai`（可选桥接） | ✅ 委托 `workers-ai.generateImage` | ✅ 委托 `workers-ai.editImage` | ✅ 委托 `workers-ai.transcribe` | ✅ 委托 `workers-ai.speak` |

> 外部 OpenAI / OpenAI Responses 与 Gemini 原生图像模型（非 `imagen-*`）同时支持生图与改图：在 `editImage()` 中可直接传入 `kind: 'image'` 别名，且当 `default_image_edit_model` 为空时会自动回退到符合条件的 `default_image_model`，无需为同一模型重复配置别名。Workers AI 的 `image` 与 `image-edit` 绑定相互独立，不适用此复用。

### 可选集成 `qflarebot-plugin-workers-ai`

本插件声明了 `depends: { 'workers-ai': 'optional' }`，不直接导入 `qflarebot-plugin-workers-ai` 源码，也不重复实现 Cloudflare `ctx.ai` 适配器：

- **未安装或停用 `workers-ai` 时**：本插件运行完全正常，「模型服务」保持干净；「Workers AI」页签仅显示一行未连接提示。
- **安装并启用 `workers-ai` 后**：可在「Workers AI」页签查看已在 Workers AI 插件页启用的模型，并一键接入为 `llm` 统一别名（存入 `config.workers_ai_models`，与外部别名全局唯一且可设为各类默认模型）；如需添加更多 Cloudflare 官方模型，请先到 Workers AI 插件页从实时官方目录启用并保存。
- **流式兼容**：`llm.stream()` 命中 Workers AI 对话别名时，会自动调用 `workersAi.chat()` 并合成为 `reasoning_delta` / `text_delta` / `tool_call_delta` + `done` 事件序列，调用方无需特殊分支。
- **视觉能力映射**：接入带 `vision` 能力的 Workers AI 对话模型时，会自动映射为 `llm` 的 `image` 能力，方便 Agent 等插件自动识别识图能力。
- **错误归一化**：`WorkersAIError` 的全部错误码会自动映射为标准 `LLMErrorCode`（`unbound`/`disabled` → `config`，`unknown_model` → `unknown_model`，`bad_request`/`ssrf_blocked` → `bad_request`，`unsupported` → `unsupported`，`timeout` → `timeout`，`bad_response` → `bad_response`，`upstream` → `upstream`）。

### 工具调用

工具定义随请求传入。插件负责协议转换，不执行工具。

```ts
const tools = [{
  name: 'get_weather',
  description: '查询天气',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
}]

const result = await llm.chat({ model: 'chat', messages, tools })
if (result.tool_calls?.length) {
  messages.push({ role: 'assistant', content: result.text, tool_calls: result.tool_calls })
  for (const call of result.tool_calls) {
    const args = JSON.parse(call.arguments)
    const output = await runTool(call.name, args)
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) })
  }
  // 再次调用 llm.chat，将工具结果交回模型
}
```

- `ToolCall.arguments` 统一为 JSON 字符串。
- 流式工具调用通过 `tool_call_delta` 返回，按 `index` 累积 `arguments_delta`；`done` 事件包含组装后的 `tool_calls`。
- `tool_choice: 'none'` 在 Anthropic 协议下等价于不发送 `tools`（Anthropic 没有 `none` 类型）。
- Gemini 的工具调用签名在 `result.thought_signatures` 数组里，多轮时必须原样回传，见「Gemini 思考签名」一节。
- 工具执行、循环次数、权限和超时预算由调用方控制。

### 错误

失败时抛出 `LLMError`，包含 `code`。解析出别名之后抛出的错误还带 `provider` / `alias`；参数校验阶段的 `bad_request` 可能没有这两个字段。

| code | 说明 |
| --- | --- |
| `config` | 未配置、配置损坏、别名重复或停用 |
| `unknown_model` | 模型别名不存在 |
| `auth` | 401/403，认证失败 |
| `rate_limit` | 429，上游限流（含流内 `insufficient_quota`） |
| `timeout` | 调用超时 |
| `aborted` | 调用方取消 |
| `network` | 无法连接上游 |
| `upstream` | 上游 5xx 或其他错误 |
| `bad_request` | 调用参数不合法 |
| `bad_response` | 上游响应无法解析 |
| `unsupported` | 协议不支持该能力 |

跨插件调用时请检查 `err.code`，不要依赖 `instanceof`。任何失败路径（包括重试退避期间被取消）都会抛 `LLMError`，不会漏出原始 `DOMException`。错误信息中的 API Key 已脱敏，包括上游把 key 截断或拼进 `Bearer …` 里回显的情况。

## 协议支持

| 协议 | 说明 | 工具调用 | JSON 输出 | 多模态 |
| --- | --- | --- | --- | --- |
| `openai` | OpenAI 官方 Chat Completions 与兼容接口，包括 DeepSeek、Moonshot、智谱、Qwen、SiliconFlow、OpenRouter 等 | 取决于模型 | 取决于模型 | 图片、音频（取决于模型） |
| `openai-responses` | OpenAI 官方 Responses API 与兼容网关 | 取决于模型 | 取决于模型 | 图片、文件（取决于模型） |
| `anthropic` | Anthropic Messages | 支持 | 不支持 | 图片、文件 |
| `gemini` | Google Gemini 原生 generateContent（generativelanguage 或兼容网关） | 支持 | 支持 | 图片、音频、文件 |

`base_url` 填写到 `/v1`（OpenAI/Anthropic）或 `/v1beta`（Gemini）层级，适配器会拼接端点；已包含具体端点的地址也可识别。

OpenAI 官方地址 `https://api.openai.com/v1` 会把插件的 `max_tokens` 转成 `max_completion_tokens`；兼容网关默认沿用 `max_tokens`，收到上游明确要求换字段的 HTTP 400 时会保留原上限并重发一次。官方模型若明确拒绝 `temperature` 或 `top_p`，插件会去掉被拒绝的字段，使用上游默认值。

选择 Responses 时，`max_tokens` 会转成 `max_output_tokens`，最低为 16，且不支持 `stop`。切换协议时，完整的 `/chat/completions` 或 `/responses` 地址会按选中的协议转换；刷新上游模型仍使用 `/models`。

Gemini 出站请求使用 REST 的 camelCase 字段（如 `functionCall`、`functionResponse`、`functionDeclarations`），响应仍兼容 snake_case。部分兼容网关无法将 `function_call` 与 `functionResponse` 配对，会丢掉工具结果并报 `Requests ending with a model turn are not supported`；升级 LLM 插件即可修正请求格式，无需迁移 Agent 历史。

配置页内置的供应商模板有 OpenAI、OpenAI Responses、Anthropic、Google Gemini、DeepSeek、OpenRouter、Moonshot、智谱 GLM、阿里云百炼、硅基流动，以及两个「自定义」模板。Ollama 等其它服务用「自定义 OpenAI 兼容」填地址即可。

原生 Azure OpenAI 尚未实现。

## 限制

- 配置项 `request_timeout_ms` 允许填 1000–28000（兼容老配置里存的 25000/28000），默认 15000。
- 单次调用实际生效的上限是 **20 秒**（`call_timeout_max`）：一次 QQ 事件里所有插件合计只有 30 秒，框架 25 秒就告警，28 秒会把预算吃光。填得再大也会被压到 20 秒。
- 调用方传的 `timeout_ms` 同样受这个上限约束，压不到 20 秒以上。
- 429、5xx 与网络错误使用配置中的重试次数；OpenAI 对明确的参数不兼容可修正请求再发，仍共用本次调用的超时。
- 请求体上限 256 KB（管理页多模态测试 `/api/test-media` 为 17 MB，以容纳改图同时上传最大 6 MiB 原图与 6 MiB 遮罩图的 Base64 载荷）。非流式对话响应体上限 2 MB；多模态图像 JSON 响应上限 12 MB；单张/单段二进制媒体输入与输出上限 6 MiB；流式累计文本/工具参数上限 8 MB；管理页拉模型列表上限 2 MB。
- SSE 增量解析，限制单行缓冲。
- 热路径只读取一次配置 KV，不写入 KV 或 D1。
- 服务可在 handler、route、cron 中使用；Durable Object 的 `this.plugin` 不提供服务调用能力。
- 本插件自己的命令/路由**直接构造服务实例**（`createLLM(ctx)`），不走 `ctx.service('llm')`：框架的 `ctx.service()` 只认自己 `depends` 里声明过的服务，而插件不能把自己提供的服务声明成依赖

## 本地开发

SDK 与构建工具不发布到 npm。将 QFlareBot 克隆到本仓库旁边（默认路径 `../QFlareBot`），**并先构建一次**（`packages/plugin-cli` 的 bin 指向 `dist/`，而框架仓库的 `dist/` 不入库，不构建就没有 `qqbot-plugin` 命令）：

```bash
git clone https://github.com/QFlareBot/QFlareBot ../QFlareBot
(cd ../QFlareBot && pnpm install --filter '@qqbot/plugin-cli...' && pnpm --filter '@qqbot/plugin-cli...' build)

npm install
npm run build:page   # 生成 src/page.generated.ts，需要提交
npm run build        # 生成 dist/plugin.js 和 dist/manifest.json（dist/ 不入库）
npm run sync         # 同步清单到仓库根目录，需要提交
npm test
npm run typecheck
npm run preview      # 本地预览，使用内存数据，不连接机器人
```

修改 `web/` 后需要重新执行 `npm run build:page` 并提交生成文件；构建机不执行前端构建。

`build:page` 固定了 `absWorkingDir` 且开启压缩，同一份源码在任何目录跑出的产物一致，CI 用 `git diff --exit-code` 校验。

测试就近放在被测模块旁，统一使用 `*.test.ts`、Vitest 和中文场景描述。`src/` 用 Node 环境，`web/` 用 jsdom，两边分别检查类型。控件与保存流程的用例归入对应模块已有测试文件；每个用例重置配置、草稿和模拟函数，并清理 DOM、事件监听及原型替身，避免依赖执行顺序。

真实机器人联调时，可临时把插件加进种子清单，需要成对的 `source` 与 `manifest` 两个 `file:` 字段（见 `apps/seed/qqbot.manifest.json`）：

```jsonc
{
  "name": "llm",
  "version": "0.1.0",
  "source": "file:../../plugins/qflarebot-plugin-llm/dist/plugin.js",
  "manifest": "file:../../plugins/qflarebot-plugin-llm/dist/manifest.json",
  "enabled": true
}
```

不要提交这些临时改动。

## 目录结构

```
src/
  index.ts              插件定义：服务、页面、路由、安装钩子
  contract.ts           对外服务契约（含多模态内容与推理内容）
  apiTypes.ts           管理页 API 的请求/响应类型
  errors.ts             LLMError 与错误字段
  json.ts               解析上游 JSON 的类型守卫
  redact.ts             密钥脱敏（精确值 + 凭据形态）
  config/               配置类型、默认值、归一化、校验、密钥合并、别名解析
  store.ts              KV 读写与首次安装
  service.ts            服务实现：配置加载、路由、参数校验、日志
  transport.ts          超时、重试、取消、上游请求
  request.ts            调用参数校验
  upstream.ts           上游错误映射与重试判断
  modelMetadata.ts      models.dev 元数据到模型配置的映射
  http.ts               JSON 响应、请求体限制、超时、脱敏
  media.ts              多模态二进制媒体处理：分块 Base64、魔数嗅探、6 MiB 限流与严格 SSRF 拉取
  workersAiBridge.ts    可选 workers-ai 插件桥接层（本地最小类型、错误映射与流式合成）
  sse.ts                SSE 增量解析
  protocols/            Chat Completions / Responses / Anthropic / Gemini 适配器、多模态协议与思考等级翻译
  routes.ts             管理页 API（含 /api/workers-ai 与 /api/test-media）
  page.generated.ts     由 build-page.mjs 生成的页面，请勿手动修改
web/                    配置页源码（TypeScript + DOM，build-page.mjs 打成单文件）
scripts/
  build-page.mjs        构建单文件页面
  preview.mjs           本地预览
```

## 致谢

协议字段映射参考了 [AstrBot](https://github.com/AstrBotDevs/AstrBot) 的 provider 与工具抽象（含 Gemini 适配的转换行为）。AstrBot 使用 AGPL-3.0，本插件使用 MIT，协议实现为独立编写。

## 许可证

[MIT](./LICENSE)
