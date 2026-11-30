// stream.mjs — Trae's SSE dialect → OpenAI chat.completion.chunk.
//
// Trae's /api/agent/v3/llm_utils_chat does not speak OpenAI's stream. It
// emits its own events, and three of them are easy to get wrong:
//
//   event:output  {"response": "...", "reasoning_content": "...", "tool_calls": [...]}
//     `response` and `reasoning_content` are INCREMENTS, not full text — the
//     reply is their concatenation. A translator that treats them as
//     snapshots repeats the whole answer on every frame.
//
//   event:token_usage
//     Arrives BEFORE event:done, and carries the only token counts there are.
//     Trae has no `[DONE]` sentinel; `event:done` is the terminator.
//
//   event:error
//     A business failure delivered inside a 200 stream. It is not an HTTP
//     error and must be turned into one, or the caller sees an empty success.
//
// tool_calls: the first frame for a call carries id + name with empty
// arguments; later frames carry the same index with id "" and name "" and an
// arguments fragment. Those blanks must not be forwarded as if they were
// values, or the client sees a tool call with no name.

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function chunkOf(id, model, delta, finish) {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  }
}

// Trae business codes worth naming, so a failure reads as a cause rather than
// as "something went wrong". 20125 is the one this whole plugin exists for.
export const BUSINESS_CODES = {
  1001: { kind: "auth", text: "Trae 拒绝了当前登录态（code 1001），请重新登录该账号" },
  1005: { kind: "plan", text: "当前套餐不含该模型（code 1005），请换模型或升级套餐" },
  4001: { kind: "request", text: "Trae 认为请求参数不合法（code 4001）" },
  4023: { kind: "model", text: "Trae 不认识该模型（code 4023），请刷新模型清单后重选" },
  4245: { kind: "model", text: "该账号无法在此主机对话（code 4245），可能是不受支持的企业席位" },
  20125: { kind: "version", text: "Trae 判定客户端版本过低（code 20125）；请升级本机 Trae CN 后重启 Agent2API" },
  20315: { kind: "auth", text: "Trae 判定登录态失效（code 20315），请重新登录该账号" },
  20324: { kind: "auth", text: "Trae 判定登录态失效（code 20324），请重新登录该账号" },
}

export function describeCode(code) {
  const known = BUSINESS_CODES[Number(code)]
  return known ? known.text : null
}

// isSignInCode says whether a business code means "this credential is dead".
// Trae's own client treats exactly these as a forced sign-out (its
// dL list in main.js), so the plugin marks the account the same way instead
// of retrying a credential that will keep failing.
const SIGN_IN_CODES = new Set([20324, 20101, 20315, 20125, 20126, 20401, 20403])

export function isSignInCode(code) {
  return SIGN_IN_CODES.has(Number(code))
}

export class TraeError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = "TraeError"
    this.code = options.code
    this.status = options.status
    // what the host reads to mark an account: "expired" forces a re-sign-in
    this.signIn = options.signIn
  }
}

// createTranslator turns Trae's stream into OpenAI SSE frames.
//
// feed(raw) yields `data: {...}` lines for a chunk of Trae text; finishFrames()
// yields the usage frame, the terminating choice frame and [DONE].
export function createTranslator({ id, model }) {
  const state = {
    started: false,
    finished: false,
    usage: null,
    finish: "stop",
    error: null,
    toolCalled: false,
    // Trae sends the first frame of a tool call with id+name, then fragments.
    toolIndexes: new Map(),
  }

  function* feed(raw) {
    // SSE framing: events are separated by a blank line; each block has an
    // `event:` line and one or more `data:` lines.
    for (const block of raw.split(/\r?\n\r?\n/)) {
      if (!block.trim()) continue
      let event = ""
      const dataLines = []
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim()
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart())
      }
      if (!event) continue
      const data = dataLines.join("\n")

      if (event === "output") {
        const payload = parse(data)
        if (!payload) continue
        state.started = true
        for (const frame of outputFrames(payload)) yield frame
        continue
      }

      if (event === "token_usage") {
        const payload = parse(data)
        if (payload) state.usage = usageOf(payload)
        continue
      }

      if (event === "done") {
        const payload = parse(data) || {}
        const reason = String(payload.finish_reason ?? "stop")
        state.finish = reason === "length" ? "length" : state.toolCalled ? "tool_calls" : "stop"
        continue
      }

      if (event === "error") {
        const payload = parse(data) || {}
        const code = Number(payload.code)
        const described = describeCode(code)
        const message = described || String(payload.message || `Trae 流内错误（code ${payload.code ?? "?"}）`)
        state.error = new TraeError(message, {
          code: Number.isFinite(code) ? code : undefined,
          extra: payload.extra,
          plan: planOf(payload.extra),
          signIn: isSignInCode(code) ? "expired" : undefined,
        })
        continue
      }
      // metadata / timing_cost / extra_info / progress_notice carry nothing a
      // chat client needs; dropping them keeps the wire small.
    }
  }

  function* outputFrames(payload) {
    const reasoning = typeof payload.reasoning_content === "string" ? payload.reasoning_content : ""
    const text = typeof payload.response === "string" ? payload.response : ""

    if (reasoning) yield sse(chunkOf(id, model, { reasoning_content: reasoning }, null))
    if (text) yield sse(chunkOf(id, model, { content: text }, null))

    const calls = Array.isArray(payload.tool_calls) ? payload.tool_calls : []
    for (const call of calls) {
      const index = Number.isInteger(call?.index) ? call.index : 0
      const fn = call?.function_call ?? {}
      const name = typeof fn.name === "string" ? fn.name : ""
      const args = typeof fn.arguments === "string" ? fn.arguments : ""
      const callId = typeof call?.id === "string" ? call.id : ""
      // First sighting: open the call with its id and name.
      if (!state.toolIndexes.has(index)) {
        if (!name && !callId) continue
        state.toolIndexes.set(index, { id: callId, name })
        state.toolCalled = true
        yield sse(chunkOf(id, model, {
          tool_calls: [{ index, id: callId, type: "function", function: { name, arguments: "" } }],
        }, null))
      }
      // Later fragments: only the argument text, and only when there is some.
      if (args) {
        yield sse(chunkOf(id, model, {
          tool_calls: [{ index, function: { arguments: args } }],
        }, null))
      }
    }
  }

  // finishFrames closes the stream: usage first (as OpenAI does with
  // stream_options.include_usage), then the terminating frame.
  function* finishFrames() {
    if (state.finished) return
    state.finished = true
    if (state.usage) {
      yield sse({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [],
        usage: state.usage,
      })
    }
    yield sse(chunkOf(id, model, {}, state.finish))
    yield "data: [DONE]\n\n"
  }

  return { state, feed, finishFrames }
}

function planOf(extra) {
  try {
    const value = typeof extra === "string" ? JSON.parse(extra) : extra
    return value && typeof value === "object" && value.plan != null ? value.plan : null
  } catch {
    return null
  }
}

function parse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function usageOf(u) {
  const prompt = Number(u.prompt_tokens) || 0
  const completion = Number(u.completion_tokens) || 0
  const usage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: Number(u.total_tokens) || prompt + completion,
  }
  const cached = Number(u.cache_read_input_tokens) || 0
  if (cached) usage.prompt_tokens_details = { cached_tokens: cached }
  const reasoning = Number(u.reasoning_tokens) || 0
  if (reasoning) usage.completion_tokens_details = { reasoning_tokens: reasoning }
  return usage
}

// collect reads a whole Trae stream (already buffered) and returns the reply
// as one OpenAI-style completion. Used for the non-streaming case.
export function collect(raw, { id, model }) {
  const t = createTranslator({ id, model })
  let content = ""
  let reasoning = ""
  const calls = new Map()
  for (const frame of t.feed(raw)) {
    const at = frame.indexOf("data:")
    if (at < 0) continue
    const chunk = parse(frame.slice(at + 5).trim())
    const delta = chunk?.choices?.[0]?.delta
    if (!delta) continue
    if (typeof delta.content === "string") content += delta.content
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content
    for (const call of delta.tool_calls ?? []) {
      const slot = calls.get(call.index) ?? { id: "", name: "", arguments: "" }
      if (call.id) slot.id = call.id
      if (call.function?.name) slot.name = call.function.name
      if (call.function?.arguments) slot.arguments += call.function.arguments
      calls.set(call.index, slot)
    }
  }
  const message = { role: "assistant", content: content || null }
  if (reasoning) message.reasoning_content = reasoning
  if (calls.size) {
    message.tool_calls = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, c]) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } }))
  }
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: calls.size ? "tool_calls" : t.state.finish }],
    usage: t.state.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}
