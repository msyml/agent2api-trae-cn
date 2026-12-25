// Internal request-routing helpers. This is intentionally a separate module:
// the Agent2API script host treats EVERY function exported by index.mjs as a
// provider factory, so helpers must not be exported from the entry module.
import crypto from "node:crypto"
import { chatBody as defaultChatBody } from "./trae.mjs"
import { createTranslator, describeCode as defaultDescribeCode, isSignInCode as defaultIsSignInCode } from "./stream.mjs"

const RETRYABLE_ROUTE_CODES = new Set(["4001", "4023", "1005"])

export function routeList(entry) {
  if (!entry || typeof entry !== "object") return []
  const routes = Array.isArray(entry.routes) ? entry.routes.filter((route) => route && typeof route === "object") : []
  const preferred = {
    id: entry.id,
    advertised: entry.advertised,
    function: entry.function,
    modelName: entry.modelName,
    maxTokens: entry.maxTokens,
    context: entry.context,
    name: entry.name,
  }
  const seen = new Set()
  return [preferred, ...routes].filter((route) => {
    if (!route || typeof route !== "object") return false
    // Only the function and upstream model_name determine a request. Display
    // names may be shared by sibling configs, and the preferred route can have
    // a blank model_name in older cached catalogues; neither may discard a
    // real fallback route before it has been tried.
    const key = `${route.function ?? ""}|${route.modelName ?? ""}`
    if (!route.function || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function parseBusinessError(text, describeCode = defaultDescribeCode, isSignInCode = defaultIsSignInCode) {
  try {
    const json = JSON.parse(text)
    const code = String(json?.code ?? json?.ResponseMetadata?.Error?.Code ?? "")
    const rawExtra = json?.extra
    const extra = typeof rawExtra === "string" ? JSON.parse(rawExtra) : rawExtra
    const plan = extra && typeof extra === "object" && extra.plan != null ? extra.plan : null
    const upstreamMessage = String(json?.message ?? json?.ResponseMetadata?.Error?.Message ?? "")
    // A route can return 1005 just because that function has no entitlement,
    // while a sibling chat function still works. Try the remaining routes;
    // after they fail, `planRefusal` preserves the real plan diagnostic.
    const retry = RETRYABLE_ROUTE_CODES.has(code)
    const message = code === "1005" && plan != null
      ? `当前套餐不包含该模型（code 1005，plan ${plan}），请换模型或升级套餐`
      : describeCode(code) ?? upstreamMessage ?? `Trae 返回错误 ${code || "?"}`
    return { code, plan, retry, message, signIn: isSignInCode(code) ? "expired" : undefined }
  } catch {
    return null
  }
}

function trim(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim()
  return flat.length > 240 ? `${flat.slice(0, 240)}…` : flat
}

export function errorResponse(status, message, signIn) {
  const headers = { "content-type": "application/json; charset=utf-8" }
  if (signIn) headers["x-magpie-sign-in"] = signIn
  return new Response(JSON.stringify({ error: { message, type: "trae_error" } }), { status, headers })
}

function classifyUpstreamError(status, text, describeCode, isSignInCode) {
  const parsed = parseBusinessError(text, describeCode, isSignInCode)
  if (parsed) return { ...parsed, status: parsed.signIn ? 401 : status }
  return {
    code: "",
    plan: null,
    retry: false,
    signIn: undefined,
    status,
    message: `Trae 上游返回 HTTP ${status}：${trim(text)}`,
  }
}

function messageOf(error) {
  return String(error?.message ?? error)
}

async function peekTraeStream(response, maxBytes = 128 * 1024, describeCode = defaultDescribeCode, isSignInCode = defaultIsSignInCode) {
  const reader = response.body?.getReader()
  if (!reader) return { error: { status: 502, message: "Trae 返回了空响应流", retry: false } }
  const decoder = new TextDecoder()
  let buffered = ""
  let prefix = ""
  let bytes = 0
  const inspectBlock = (block) => {
    let event = ""
    const data = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim()
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart())
    }
    if (event === "error") return { kind: "error", parsed: parseBusinessError(data.join("\n"), describeCode, isSignInCode) }
    if (event === "output" || event === "done") return { kind: "start" }
    return null
  }
  try {
    while (bytes <= maxBytes) {
      let boundary
      while ((boundary = buffered.indexOf("\n\n")) >= 0) {
        const block = buffered.slice(0, boundary + 2)
        buffered = buffered.slice(boundary + 2)
        const inspected = inspectBlock(block)
        if (inspected?.kind === "error" && inspected.parsed) {
          await reader.cancel().catch(() => {})
          const failure = inspected.parsed
          return { error: { ...failure, status: failure.signIn ? 401 : 502 } }
        }
        if (inspected?.kind === "start") return { response: prependResponse(response, reader, prefix + block + buffered) }
        prefix += block
      }
      const { value, done } = await reader.read()
      if (done) {
        const tail = buffered + decoder.decode()
        const inspected = inspectBlock(tail)
        if (inspected?.kind === "error" && inspected.parsed) {
          const failure = inspected.parsed
          return { error: { ...failure, status: failure.signIn ? 401 : 502 } }
        }
        return { response: prependResponse(response, reader, prefix + tail) }
      }
      bytes += value.byteLength
      buffered += decoder.decode(value, { stream: true })
    }
    return { response: prependResponse(response, reader, prefix + buffered) }
  } catch (error) {
    await reader.cancel().catch(() => {})
    return { error: { status: 502, message: messageOf(error), retry: false } }
  }
}

function prependResponse(response, reader, firstText) {
  const encoder = new TextEncoder()
  let first = true
  const body = new ReadableStream({
    async pull(controller) {
      if (first) {
        first = false
        if (firstText) controller.enqueue(encoder.encode(firstText))
        return
      }
      try {
        const { value, done } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      } catch (error) { controller.error(error) }
    },
    cancel(reason) { return reader.cancel(reason) },
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

function defaultTranslateStream(upstream, { id, model }) {
  const translator = createTranslator({ id, model })
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""
  const body = new ReadableStream({
    async start(controller) {
      const reader = upstream.body?.getReader()
      if (!reader) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: "Trae 返回了空响应流", type: "trae_error" } })}\\n\\ndata: [DONE]\\n\\n`))
        controller.close()
        return
      }
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let cut
          while ((cut = buffer.indexOf("\\n\\n")) >= 0) {
            const block = buffer.slice(0, cut + 2)
            buffer = buffer.slice(cut + 2)
            for (const frame of translator.feed(block)) controller.enqueue(encoder.encode(frame))
            if (translator.state.error) throw translator.state.error
          }
        }
        if (buffer.trim()) for (const frame of translator.feed(buffer)) controller.enqueue(encoder.encode(frame))
        if (translator.state.error) throw translator.state.error
        for (const frame of translator.finishFrames()) controller.enqueue(encoder.encode(frame))
      } catch (error) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: messageOf(error), type: "trae_error", code: error?.code } })}\\n\\ndata: [DONE]\\n\\n`))
      } finally {
        try { controller.close() } catch {}
      }
    },
    cancel(reason) { return upstream.body?.cancel?.(reason) },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })
}

export async function forwardWithRoutes({
  credential, body, entry, modelID, open,
  chatBody = defaultChatBody, describeCode = defaultDescribeCode, isSignInCode = defaultIsSignInCode,
  makeResponse = defaultTranslateStream,
}) {
  const routes = routeList(entry)
  if (!entry || !routes.length) return errorResponse(502, `Trae 模型 ${modelID || "(unknown)"} 没有可用 function 路由，请刷新模型目录后重试`)
  let lastRouteError = null
  let planRefusal = null
  for (const route of routes) {
    const payload = chatBody(body, entry, route)
    let upstream
    try { upstream = await open(credential, payload) }
    catch (error) { return errorResponse(502, messageOf(error), error?.signIn) }
    if (upstream.status >= 400) {
      const text = await upstream.text().catch(() => "")
      const failure = classifyUpstreamError(upstream.status, text, describeCode, isSignInCode)
      if (upstream.status === 403 && /access_rejected\s*\[U002\]/i.test(text)) {
        failure.signIn = "expired"
        failure.status = 401
        failure.retry = false
        failure.message = "Trae 拒绝了当前设备身份（U002）。请重新登录该账号，使授权、设备密钥和模型请求绑定到同一设备；不要只刷新模型。"
      }
      if (failure.plan != null) planRefusal = failure
      lastRouteError = failure
      if (failure.signIn) return errorResponse(failure.status, failure.message, failure.signIn)
      if (failure.retry) continue
      return errorResponse(failure.status, failure.message, failure.signIn)
    }
    const first = await peekTraeStream(upstream, 128 * 1024, describeCode, isSignInCode)
    if (first.error) {
      lastRouteError = first.error
      if (first.error.plan != null) planRefusal = first.error
      if (first.error.signIn) return errorResponse(first.error.status, first.error.message, first.error.signIn)
      if (first.error.retry) continue
      return errorResponse(first.error.status, first.error.message, first.error.signIn)
    }
    return makeResponse(first.response, { id: `chatcmpl-${crypto.randomUUID()}`, model: modelID })
  }
  const failure = planRefusal ?? lastRouteError
  return failure
    ? errorResponse(failure.status, failure.message, failure.signIn)
    : errorResponse(502, `Trae 的所有模型路由都拒绝了 ${modelID}，请刷新模型目录后重试`)
}
