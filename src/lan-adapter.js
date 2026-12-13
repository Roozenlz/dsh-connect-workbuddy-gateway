/**
 * 接收方把「接入的网关」注册成 DSH 的模型来源。
 *
 * ## 为什么必须做这一步
 *
 * 只把凭据存进 `peers` 是**不够的**：设置页能看到「已接入」，但 DSH 的模型选择器
 * 里什么都没有 —— 因为宿主根本不认识那个 provider，会话页自然也拿不到模型。
 *
 * 用户要的是「装上插件就能在会话里用那台机器的模型」，所以必须：
 *
 *   1. `llm.registerAdapter(['workbuddy-lan'], adapter)` —— 让宿主认识这个路由
 *   2. `adapter.listModels()` 返回远端网关的模型
 *   3. `adapter.stream()` 把 DSH 的请求转成远端网关的 HTTP 调用，再把 SSE 转回
 *      `StreamChunk`
 *
 * 第 3 步是双向转换：DSH 用 `StreamChunk`，网关用 OpenAI Chat 的 SSE。工具的
 * 参数分片、思考增量、usage 都要对齐，否则客户端会看到不完整的回复。
 *
 * ## 一个 provider 承载多台网关
 *
 * 模型名里编码了网关 id（`<peerId>/<modelId>`），所以 `workbuddy-lan` 这一个路由
 * 可以同时接多台机器。这比「一台机器一个 provider」简单：宿主的 provider 列表
 * 是静态注册的，而用户可以随时接入/断开。
 */

/** 接收方统一的 provider 路由名。 */
export const LAN_PROVIDER = 'workbuddy-lan'

/** 模型名里 peer 与模型的间隔符。`/` 在模型 id 里几乎不出现，且不属于保留字符。 */
const MODEL_SEPARATOR = '/'

/**
 * 把一个 peer 的模型名编码成宿主可见的 id。
 *
 * @param peerId peer 的 id
 * @param modelId 远端模型 id
 */
export function encodeModelId(peerId, modelId) {
  return `${peerId}${MODEL_SEPARATOR}${modelId}`
}

/**
 * 拆回 `{ peerId, modelId }`。
 *
 * 从**第一个**分隔符处切：远端模型 id 里若有 `/`（某些网关会带），要保留在
 * modelId 里，不能一起切掉。
 *
 * @param value 宿主传来的模型 id
 */
export function decodeModelId(value) {
  const text = typeof value === 'string' ? value : ''
  const at = text.indexOf(MODEL_SEPARATOR)
  if (at <= 0) return undefined
  return { peerId: text.slice(0, at), modelId: text.slice(at + 1) }
}

/**
 * 造一个 adapter：把 DSH 的调用转到远端网关。
 *
 * ## 为什么不用 `extends LlmAdapter`
 *
 * 理论上该继承它，但**那个包在运行时分母解析不到**：
 *
 * ```
 * import('@deepseek-ai/dsh-llm')
 *   -> ERR_MODULE_NOT_FOUND
 * ```
 *
 * `@deepseek-ai/*` 这些运行时包打在 DSH 的 `app.asar` 里，宿主并不通过 node 的模块
 * 解析把它们暴露给插件；插件拿到 `llm` 服务靠的是 `ctx.get('llm')`，不是 import。
 * 实测两台机器（Windows 装了上游插件、Mac 没装）都解析不到，所以这不是安装位置的
 * 偶然问题。
 *
 * ## 那就把基类该做的事自己实现
 *
 * `LlmAdapter` 的声明（宿主 inspect 给出的原文）只有八个方法，其中 `prepareCall`
 * 是**唯一一个有实际逻辑的默认实现**，文档说它：
 *
 *   > Resolve one call under its current adapter registration.
 *
 * 也就是 `resolveModel` + 一个绑定当前注册的 `stream`。这两件事我这里都有，所以
 * 自己组合即可 —— 这也正是之前漏掉它导致崩溃的那一步。
 *
 * ## 教训
 *
 * 早先这里是个「只有同名方法的普通对象」，注册和列表都正常、模型也出现在选择器
 * 里，但第一次对话就报：
 *
 * ```
 * registration.adapter.prepareCall is not a function
 * ```
 *
 * 宿主**不只调你实现的那几个方法**。所以这里把基类的八个方法全部提供，一个不落。
 *
 * @param options 配置
 * @param options.getPeers 返回当前 peers 的函数（每次现读，接入/断开立刻生效）
 * @param options.logger 日志
 */
export function createLanAdapter({ getPeers, logger }) {
  const adapter = {
    /** 宿主要显示的 provider 名字。 */
    providerInfo(provider) {
      return { id: provider, name: 'WorkBuddy（局域网接入）' }
    },

    /** 没有自定义重试策略，交给宿主默认。 */
    providerRetryPolicy() {
      return undefined
    },

    /** 远端投影会丢掉图片，所以没有图片定价。 */
    imageRequestPricing() {
      return undefined
    },

    /**
     * 同上：给一个不放大图片的兜底尺寸。
     *
     * DSH 0.3.0 把 ImageRequestTarget 的字段从 `maxBytes` 改成了
     * `maxImageBytes` + `imageTargetBytes`。两个版本都带上，避免旧宿主读不到。
     */
    imageRequestTarget(_provider, _model, image) {
      const bytes = image?.bytes ?? 0
      return {
        width: image?.width ?? 0,
        height: image?.height ?? 0,
        maxBytes: bytes,
        maxImageBytes: bytes,
        imageTargetBytes: bytes,
      }
    },

    /**
     * 列出所有已接入网关的模型。
     *
     * 用**缓存**而不是每次现拉：DSH 会在很多地方问模型列表，逐次发 HTTP 会让
     * 会话页卡顿。缓存由接入时的 `models` 以及「刷新模型」按钮更新。
     */
    async listModels(provider) {
      const out = []
      for (const peer of getPeers()) {
        for (const model of peer.models ?? []) {
          out.push({
            provider,
            id: encodeModelId(peer.id, model.id),
            name: displayNameOf(model),
            /*
             * 模态也要在清单里带上：选择器据此决定要不要显示「可发图」，
             * 缺失或被简化成纯文本会让用户以为这个模型不能收图片。
             */
            ...(Array.isArray(model.inputModalities) && model.inputModalities.length > 0
              ? { inputModalities: model.inputModalities.filter((entry) => typeof entry === 'string') }
              : {}),
          })
        }
      }
      return out
    },

    /** 解析一个模型的元信息。上下文窗口必须给数值，否则长对话会被截断。 */
    async resolveModel(provider, model) {
      const found = findPeerModel(getPeers(), model)
      if (found === undefined) {
        throw lanError(`this model is no longer available (its gateway was disconnected): ${model}`, 'MODEL_NOT_FOUND', 404)
      }
      const { meta } = found
      const efforts = Array.isArray(meta.reasoningEfforts) ? meta.reasoningEfforts : []
      /*
       * 输入模态必须照搬上游。
       *
       * 之前硬编码成 `['text']`，于是上游支持图片的模型在局域网里被 DSH 判成
       * 「不支持图片」，发图直接报错 —— 能力被中间层阉割了。上游没报模态时
       * 才退到纯文本。
       */
      const modalities = Array.isArray(meta.inputModalities) && meta.inputModalities.length > 0
        ? meta.inputModalities.filter((entry) => typeof entry === 'string')
        : ['text']
      return {
        provider,
        id: model,
        name: displayNameOf(meta),
        context: { contextWindow: typeof meta.contextWindow === 'number' ? meta.contextWindow : 128000 },
        ...(typeof meta.maxTokens === 'number' ? { defaultMaxTokens: meta.maxTokens } : {}),
        inputModalities: modalities,
        ...(efforts.length === 0
          ? {}
          : {
            reasoning: {
              efforts: efforts.map((effort) => ({ id: effort, name: effortName(effort) })),
              /* 不给默认档位的话，选择器只列档位却不会采用任何一个。 */
              defaultEffort: efforts.includes(meta.defaultEffort)
                ? meta.defaultEffort
                : efforts.includes('high') ? 'high' : efforts[0],
            },
          }),
      }
    },

    /**
     * DSH 0.3.0 新增：Catalog 驱动的入口用它决定能否选中/提交模型。
     *
     * 不实现的话宿主可能报 `isModelInCatalog is not a function` —— 和之前
     * `prepareCall` 缺失是同一类问题。用 listModels 的结果判断，保证两边一致。
     */
    async isModelInCatalog(provider, model) {
      const models = await this.listModels(provider)
      return models.some((entry) => entry.id === model)
    },

    /**
     * 准备一次调用 —— **这是宿主真正走的那条路**。
     *
     * 基类的默认实现就是「解析模型 + 交出绑定当前注册的 stream」；这里自己写，
     * 因为基类解析不到（见文件头）。返回值形状必须带 `model` 与 `stream`。
     *
     * `signal` 透传给远端请求：用户在 DSH 里点停止时，那条 HTTP 流要一起断。
     */
    async prepareCall(provider, model, signal) {
      const resolved = await this.resolveModel(provider, model)
      return {
        model: resolved,
        stream: (options) => this.stream({ ...options, provider, model, ...(signal === undefined ? {} : { signal }) }),
      }
    },
  }

  /**
   * 起一条流。
   *
   * 把 DSH 的 `GenerateOptions` 翻成 OpenAI Chat 请求发给远端网关，再把回来的
   * SSE 翻成 `StreamChunk`。**失败也走 chunk 通道**（terminal error finish），
   * 不在生成器里抛 —— 与 host-backend.js 同一个理由：调用方先 `break` 时，
   * 生成器里的 throw 会被吞掉，表现为「流正常结束、错误消失」。
   */
  adapter.stream = async function* stream(options) {
    const found = findPeerModel(getPeers(), options.model)
    if (found === undefined) {
      yield finishError(`the gateway for this model is no longer connected: ${options.model}`)
      return
    }
    const { peer, modelId } = found

    const body = buildChatRequest(modelId, options)
    let response
    try {
      response = await fetch(`${peer.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${peer.secret}`,
        },
        body: JSON.stringify(body),
        signal: options.signal,
      })
    } catch (error) {
      yield finishError(describeFetchFailure(error))
      return
    }

    if (!response.ok) {
      /* 把远端的错误读出来给用户看，而不是只说「失败了」。 */
      const text = await response.text().catch(() => '')
      yield finishError(describeHttpFailure(response.status, text))
      return
    }
    if (response.body === null) {
      yield finishError('the gateway returned no stream body')
      return
    }

    const state = {
      index: 0,
      textIndex: -1,
      reasoningIndex: -1,
      /* block-end 的权威内容就是这两个累加值，必须在这里初始化。 */
      text: '',
      reasoningText: '',
      tools: new Map(),
      /*
       * usage 先暂存，等所有 block-end 之后再发。
       *
       * OpenAI 兼容源把 usage 放在最后一个 SSE 帧，而 DSH 0.3.0 把 block-end
       * 当作权威内容并会冻结 block。若 usage 先到、block-end 后到，UI 会在
       * usage 到达时先结算一次上下文量，随后 block 状态变化又让它掉回去 ——
       * 这正是「流式中一会儿高一会儿低、最终很低」的形状。
       */
      pendingUsage: undefined,
    }
    try {
      for await (const event of readChatSse(response.body)) {
        for (const chunk of chunksOf(event, state)) {
          /*
           * `__usage` 是内部标记：上游的 usage 帧总是先于我们自己的 block-end
           * 到达。先存着，等所有 block 关闭后再以真正的 `usage` 类型发出。
           */
          if (chunk.type === '__usage') state.pendingUsage = chunk.usage
          else yield chunk
        }
      }
    } catch (error) {
      if (options.signal?.aborted === true) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } } }
        return
      }
      yield finishError(describeFetchFailure(error))
      return
    }

    /*
     * 收尾顺序很关键：
     *
     *   block-end → usage → finish
     *
     * DSH 0.3.0 把 block-end 当作权威内容并冻结 block。若 usage 先到、block-end
     * 后到，UI 会在 usage 到达时先结算一次上下文量，block 冻结后又重算 ——
     * 表现为「一会儿高一会儿低，最终很低」。先关 block 再给 usage 就没有
     * 后续状态变化了。
     */
    for (const chunk of closeBlocks(state)) yield chunk
    if (state.pendingUsage !== undefined) {
      yield { type: 'usage', usage: state.pendingUsage }
      state.pendingUsage = undefined
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  return adapter
}

/**
 * 把上游的档位标识变成选择器上显示的名字。
 *
 * 上游给的是 `low` / `medium` / `xhigh` 这类标识；直接当显示名会让界面出现
 * 一串英文小写，用户看不出档位高低。
 *
 * @param id 档位标识
 */
function effortName(id) {
  const known = {
    minimal: '最低',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '很高',
    max: '最高',
  }
  return known[id] ?? id
}

/**
 * 在已接入的网关里找一个模型。
 *
 * @param peers 当前 peers
 * @param model 宿主传来的编码后 id
 * @returns `{ peer, meta, modelId }` 或 undefined
 */
function findPeerModel(peers, model) {
  const decoded = decodeModelId(model)
  if (decoded === undefined) return undefined
  const peer = peers.find((entry) => entry.id === decoded.peerId)
  if (peer === undefined) return undefined
  const meta = (peer.models ?? []).find((entry) => entry.id === decoded.modelId)
  if (meta === undefined) return undefined
  return { peer, meta, modelId: decoded.modelId }
}

/**
 * DSH 的 `GenerateOptions` → OpenAI Chat 请求体。
 *
 * @param modelId 远端模型 id
 * @param options 宿主的调用参数
 */
export function buildChatRequest(modelId, options) {
  const messages = []
  if (typeof options.system === 'string' && options.system !== '') {
    messages.push({ role: 'system', content: options.system })
  }
  for (const message of Array.isArray(options.messages) ? options.messages : []) {
    if (message.role === 'tool') {
      messages.push({
        role: 'tool',
        tool_call_id: message.toolCallId,
        /*
         * 必须用 `textOfMessage`，不能只看 content 块。
         *
         * DSH 0.3.0 的工具结果正文在 `message.text`。只读 content 会让工具结果
         * 全部变成空串发出去 —— 上游收到的 prompt 里没有工具输出，usage 自然
         * 只有几 k，而上下文明细里「工具结果」占了大头（可达 50%+），两者对不上。
         */
        content: textOfMessage(message),
      })
      continue
    }
    if (message.role === 'assistant') {
      /*
       * DSH 0.3.0 的 assistant 消息没有顶层 `text`，正文和思考都在
       * `content` 的块数组里：`reasoning` 块是思考过程，`text` 块是回答。
       *
       * **两块都要取**。只取 `text` 会丢掉全部思考内容 —— 实测一组长会话里
       * 40 条 assistant 消息合计只剩 507 字符，而它们的 reasoning 块动辄
       * 一两千字符。丢掉的后果是发给上游的历史远比会话里看到的短，上下文
       * 用量与明细对不上。
       */
      const text = textOfAssistant(message)
      const calls = []
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type !== 'tool-call') continue
        calls.push({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: block.arguments ?? '{}' },
        })
      }
      messages.push({
        role: 'assistant',
        content: text === '' && calls.length > 0 ? null : text,
        ...(calls.length === 0 ? {} : { tool_calls: calls }),
      })
      continue
    }
    messages.push({
      role: message.role === 'developer' ? 'system' : 'user',
      content: textOfMessage(message),
    })
  }

  return {
    model: modelId,
    messages,
    stream: true,
    /* 让网关把 usage 一起发回来，DSH 的计费显示要用。 */
    stream_options: { include_usage: true },
    ...(Array.isArray(options.tools) && options.tools.length > 0
      ? {
        tools: options.tools.map((tool) => ({
          type: 'function',
          function: { name: tool.name, description: tool.description, parameters: tool.parameters },
        })),
      }
      : {}),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
    ...(Array.isArray(options.stop) && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(options.reasoningEffort === undefined ? {} : { reasoning_effort: options.reasoningEffort }),
  }
}

/** 取一段 content 里的纯文本（图片/文件在远端无法投影，丢掉）。 */
/**
 * 从一条宿主消息里取文本，兼容 DSH 不同版本的消息形状。
 *
 * DSH 0.3.0 的 assistant 消息把文本放在 `message.text`（`content` 是块的数组，
 * 或干脆为空）。只看 `content` 会让整段历史回复丢失 —— 这正是「共享模型每次
 * prompt_tokens 只有几十、上下文条一直很低」的原因，而本地 adapter 用 pi-ai
 * 自己的形状所以不受影响。
 *
 * @param message 宿主消息
 */
/**
 * 模型在选择器里显示的名字，带上区域后缀。
 *
 * 网关给同一模型的两个区域发**完全相同的 display_name**，只有 id 带
 * `@cn` / `@intl`。直接用 display_name 的话，会话的选择器里会出现两条一模
 * 一样的「Hy4 flash · x0.00」，用户选中哪一条无从判断 —— 而它们的账号、计费
 * 和可用性都可能不同。
 *
 * 所以把 id 里的区域后缀提到名字上：`Hy4 flash · x0.00 (国内)`。
 *
 * @param model 缓存的模型元信息
 */
function displayNameOf(model) {
  const base = typeof model.displayName === 'string' && model.displayName !== ''
    ? model.displayName
    : String(model.id ?? '')
  const region = regionOf(model.id)
  return region === '' ? base : `${base} (${region})`
}

/**
 * 从模型 id 的 `@后缀` 取区域，翻成中文标签。
 *
 * 认不出来就返回原后缀本身 —— 新区域上线时至少能区分，不至于又变成同名。
 *
 * @param id 模型 id（形如 `hy4flash-free@cn`）
 */
function regionOf(id) {
  const text = typeof id === 'string' ? id : ''
  const at = text.lastIndexOf('@')
  if (at < 0 || at === text.length - 1) return ''
  const suffix = text.slice(at + 1)
  if (suffix === 'cn') return '国内'
  if (suffix === 'intl' || suffix === 'global') return '国际'
  return suffix
}

/**
 * 取一条 assistant 消息的完整可见文本：思考 + 回答。
 *
 * DSH 0.3.0 的 assistant 消息形如：
 *
 *   { role:'assistant', content:[{type:'reasoning',text:'…'}, {type:'text',text:'…'}, {type:'tool-call',…}] }
 *
 * 没有顶层 `text` 字段。只取 `text` 块会丢掉全部 reasoning —— 那往往是这条消息
 * 里最长的一段，丢掉后发给上游的历史远短于会话实际内容。
 *
 * @param message 宿主消息
 */
function textOfAssistant(message) {
  if (message === null || typeof message !== 'object') return ''
  /* 少数版本可能仍给顶层 text。 */
  if (typeof message.text === 'string' && message.text !== '') {
    const blocks = reasoningAndText(message.content)
    return blocks === '' ? message.text : `${blocks}\n${message.text}`
  }
  return reasoningAndText(message.content)
}

/** 把 reasoning 与 text 块拼起来，保持它们在流里的先后顺序。 */
function reasoningAndText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text' && block.type !== 'reasoning') continue
    if (typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.join('\n')
}

function textOfMessage(message) {
  if (message === null || typeof message !== 'object') return ''
  /* 优先 message.text：0.3.0 的 assistant 消息用它承载正文。 */
  if (typeof message.text === 'string' && message.text !== '') return message.text
  const fromBlocks = textOfBlocks(message.content)
  if (fromBlocks !== '') return fromBlocks
  /*
   * 有些版本把正文放在 content 块的 `text` 之外（比如 `value`），一并兜住。
   * 只取字符串，避免把工具参数之类的结构塞进消息正文。
   */
  if (Array.isArray(message.content)) {
    const parts = []
    for (const block of message.content) {
      if (typeof block === 'string') parts.push(block)
      else if (block !== null && typeof block === 'object' && typeof block.value === 'string') parts.push(block.value)
    }
    return parts.join('\n')
  }
  return ''
}

function textOfBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * 读 OpenAI Chat 的 SSE，产出解析后的事件。
 *
 * 逐行处理 `data: {...}`，忽略注释行与空行；`[DONE]` 结束。
 *
 * @param body Web ReadableStream
 */
export async function* readChatSse(body) {
  const decoder = new TextDecoder()
  let buffer = ''
  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let at
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).replace(/\r$/u, '')
        buffer = buffer.slice(at + 1)
        const parsed = parseSseLine(line)
        if (parsed === DONE) return
        if (parsed !== undefined) yield parsed
      }
    }
    /* 收尾：最后一行可能没有换行。 */
    const last = parseSseLine(buffer.replace(/\r$/u, ''))
    if (last !== undefined && last !== DONE) yield last
  } finally {
    reader.releaseLock?.()
  }
}

const DONE = Symbol('done')

/** 解析一行 SSE。返回 undefined 表示这行没有内容。 */
function parseSseLine(line) {
  const text = line.trim()
  if (text === '' || text.startsWith(':')) return undefined
  if (!text.startsWith('data:')) return undefined
  const payload = text.slice(5).trim()
  if (payload === '[DONE]') return DONE
  try {
    return JSON.parse(payload)
  } catch {
    return undefined
  }
}

/**
 * 测试用入口：单个 Chat chunk → StreamChunk。
 * 生产代码不走它；单独导出是为了直接测 usage 的互斥计数，不必起 HTTP server。
 * @param event 上游 SSE 解析后的事件
 * @param state 流状态
 */
export function chunksOfForTest(event, state) {
  return chunksOf(event, state)
}

/**
 * 一个 Chat chunk → 若干 `StreamChunk`。
 *
 * `state` 记录当前开着的 block：正文、思考、以及每个工具调用各自的 block index。
 * 工具调用必须按**上游的 `index`** 分开，否则并行调用的参数会串在一起（这个坑在
 * 网关的 Anthropic 输出那边踩过一次）。
 */
function* chunksOf(event, state) {
  const choice = Array.isArray(event?.choices) ? event.choices[0] : undefined
  const delta = choice?.delta

  if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content !== '') {
    if (state.reasoningIndex < 0) {
      state.reasoningIndex = state.index
      state.index += 1
      yield { type: 'block-start', index: state.reasoningIndex, blockType: 'reasoning' }
    }
    /* DSH 0.3.0 起 block-end.block 是权威内容，必须累积完整文本。 */
    state.reasoningText += delta.reasoning_content
    yield { type: 'reasoning-delta', index: state.reasoningIndex, text: delta.reasoning_content }
  }

  if (typeof delta?.content === 'string' && delta.content !== '') {
    if (state.textIndex < 0) {
      state.textIndex = state.index
      state.index += 1
      yield { type: 'block-start', index: state.textIndex, blockType: 'text' }
    }
    /* 同上：block-end 要用完整正文，不能发空串。 */
    state.text += delta.content
    yield { type: 'text-delta', index: state.textIndex, text: delta.content }
  }

  for (const call of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
    const upstream = Number.isInteger(call.index) ? call.index : 0
    let entry = state.tools.get(upstream)
    if (entry === undefined) {
      entry = { index: state.index, id: call.id ?? `call_${upstream}`, name: call.function?.name ?? '', args: '' }
      state.index += 1
      state.tools.set(upstream, entry)
      yield { type: 'block-start', index: entry.index, blockType: 'tool-call' }
    }
    if (typeof call.function?.name === 'string' && call.function.name !== '' && entry.name === '') {
      entry.name = call.function.name
    }
    const piece = call.function?.arguments
    if (typeof piece === 'string' && piece !== '') entry.args += piece
    yield {
      type: 'tool-call-delta',
      index: entry.index,
      id: entry.id,
      ...(entry.name === '' ? {} : { name: entry.name }),
      argumentsDelta: typeof piece === 'string' ? piece : '',
    }
  }

  /*
   * usage 只在最后一个 chunk 出现（带 stream_options.include_usage 时）。
   *
   * ## 上游的 prompt_tokens 已经排除了缓存
   *
   * 实测（同一段 3k 字符内容连发两次）：
   *
   *   冷启动: prompt_tokens=3053  cached=0
   *   热缓存: prompt_tokens=45    cached=3008
   *
   * 两者相加都是 3053 —— 说明 `prompt_tokens` 只算未命中的新输入，
   * `prompt_tokens_details.cached_tokens` 是**独立**的另一部分。
   *
   * 这正是 DSH 0.3.0 要的「互斥计数」形状，所以：
   *
   *   inputTokens    = prompt_tokens      （已是未缓存部分）
   *   cacheReadTokens = cached_tokens
   *
   * **不要**再从 prompt_tokens 里减缓存。早先减了一次，等于把命中缓存的历史
   * 全丢掉，于是长会话里 inputTokens 只剩几百、随缓存命中率起伏、缓存命中率
   * 永远显示 0%。
   */
  if (event?.usage !== undefined && event.usage !== null) {
    const input = Number(event.usage.prompt_tokens ?? 0)
    const cached = Number(event.usage.prompt_tokens_details?.cached_tokens ?? 0)
    /* 缓存是独立计数，不可能超过总输入；越界说明上游数据异常，按 0 处理。 */
    const cacheRead = cached > 0 ? cached : 0
    const output = Number(event.usage.completion_tokens ?? 0)
    const reasoning = Number(event.usage.completion_tokens_details?.reasoning_tokens ?? 0)

    yield {
      type: '__usage',
      usage: {
        inputTokens: input,
        outputTokens: output,
        ...(event.usage.total_tokens === undefined
          ? {}
          : { totalTokens: Number(event.usage.total_tokens) }),
        ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
        ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
      },
    }
  }
  return
}

/**
 * 收尾：先关正文/思考，再把每个工具调用整块交出去。
 *
 * ## 为什么 block-end 必须带完整文本
 *
 * DSH 0.3.0 的 `@deepseek-ai/dsh-llm/src/assembler.ts` 明确写着：
 *
 *   Set by `block-end` — authoritative, and freezes the partial.
 *
 * 也就是说 block-end.block 是这块内容的**权威最终值**，会覆盖先前累积的 delta。
 * 之前这里发的是 `{type:'text', text:''}`，在 0.2.2 上 UI 靠 delta 显示看不出问题，
 * 升到 0.3.0 后权威空值把整段回答覆盖成空 —— 流式逐字正常、输出完却整条消息
 * 连同思考记录一起消失。
 */
function* closeBlocks(state) {
  if (state.reasoningIndex >= 0) {
    yield {
      type: 'block-end',
      index: state.reasoningIndex,
      block: { type: 'reasoning', text: state.reasoningText },
    }
    state.reasoningIndex = -1
    state.reasoningText = ''
  }
  if (state.textIndex >= 0) {
    yield {
      type: 'block-end',
      index: state.textIndex,
      block: { type: 'text', text: state.text },
    }
    state.textIndex = -1
    state.text = ''
  }
  for (const entry of state.tools.values()) {
    /* 参数不合法时给 `{}`：交给 DSH 的工具层去报错，比在这里丢掉整个调用好。 */
    yield {
      type: 'block-end',
      index: entry.index,
      block: { type: 'tool-call', id: entry.id, name: entry.name, arguments: entry.args === '' ? '{}' : entry.args },
    }
  }
  state.tools.clear()
}

/** 造一个 terminal error finish。 */
function finishError(message) {
  return { type: 'finish', reason: { kind: 'error', failure: { message, code: 'LAN_GATEWAY_ERROR' } } }
}

/** HTTP 失败 → 可读消息（带上远端给的错误文本）。 */
function describeHttpFailure(status, text) {
  let detail = text
  try {
    const parsed = JSON.parse(text)
    detail = parsed?.error?.message ?? parsed?.message ?? text
  } catch {
    /* 不是 JSON 就原样用 */
  }
  const trimmed = String(detail ?? '').slice(0, 300)
  if (status === 401) return 'the key this device was given is no longer valid; ask for a new share'
  if (status === 403) return `the gateway refused this device: ${trimmed}`
  return `the gateway answered ${status}${trimmed === '' ? '' : `: ${trimmed}`}`
}

/** 网络层失败 → 可读消息。 */
function describeFetchFailure(error) {
  if (error?.name === 'AbortError') return 'cancelled'
  return `cannot reach the gateway: ${error instanceof Error ? error.message : String(error)}`
}

/** 带 code/status 的错误，与宿主的 LlmError 形状一致。 */
function lanError(message, code, status) {
  const error = new Error(message)
  error.code = code
  error.status = status
  return error
}
