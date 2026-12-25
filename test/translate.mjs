// test/translate.mjs — offline tests: the stream translator and body builders.
// Run: node test/translate.mjs
import assert from "node:assert/strict"
import { readFileSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { verify } from "node:crypto"

import { collect, createTranslator, describeCode, isSignInCode, TraeError } from "../stream.mjs"
import { chatBody, createDeviceKey, deviceProof, loginState, refreshToken, traeMessages, traeTools } from "../trae.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const probe = join(here, "..", "..", "trae-probe")

let passed = 0
let failed = 0
let testQueue = Promise.resolve()

function test(name, fn) {
  // Some cases mock the process-wide fetch. Keep declaration order and never
  // let the next test replace that mock while an asynchronous case is running.
  const running = testQueue.then(async () => {
    try {
      await fn()
      passed++
      console.log(`  ok   ${name}`)
    } catch (error) {
      failed++
      console.log(`  FAIL ${name}\n       ${error.message}`)
    }
  })
  testQueue = running
  return running
}

function framesOf(raw, meta = { id: "x", model: "m" }) {
  const t = createTranslator(meta)
  const out = []
  for (const frame of t.feed(raw)) out.push(frame)
  for (const frame of t.finishFrames()) out.push(frame)
  return { out, state: t.state }
}

function deltas(out) {
  const list = []
  for (const frame of out) {
    if (!frame.startsWith("data: ")) continue
    const body = frame.slice(6).trim()
    if (body === "[DONE]") continue
    const chunk = JSON.parse(body)
    for (const choice of chunk.choices ?? []) list.push(choice.delta)
  }
  return list
}

console.log("stream translator")

// A minimal hand-built stream: the shapes the live capture showed.
const simple = [
  'event:metadata\ndata:{"model":"","session_id":"s"}\n\n',
  'event:output\ndata:{"response":"","reasoning_content":"think","tool_calls":null}\n\n',
  'event:output\ndata:{"response":"Hel","reasoning_content":null,"tool_calls":null}\n\n',
  'event:output\ndata:{"response":"lo","reasoning_content":null,"tool_calls":null}\n\n',
  'event:token_usage\ndata:{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"cache_read_input_tokens":4,"reasoning_tokens":3}\n\n',
  'event:done\ndata:{"finish_reason":"stop"}\n\n',
].join("")

test("response fragments are concatenated, not repeated", () => {
  const { out } = framesOf(simple)
  const text = deltas(out)
    .map((d) => d.content ?? "")
    .join("")
  assert.equal(text, "Hello")
})

test("reasoning_content is a separate increment", () => {
  const { out } = framesOf(simple)
  const reasoning = deltas(out)
    .map((d) => d.reasoning_content ?? "")
    .join("")
  assert.equal(reasoning, "think")
})

test("usage frame carries cached and reasoning details", () => {
  const { out } = framesOf(simple)
  const usageFrame = out.find((f) => f.includes('"usage"'))
  assert.ok(usageFrame, "no usage frame")
  const usage = JSON.parse(usageFrame.slice(6).trim()).usage
  assert.equal(usage.prompt_tokens, 10)
  assert.equal(usage.completion_tokens, 5)
  assert.equal(usage.total_tokens, 15)
  assert.equal(usage.prompt_tokens_details.cached_tokens, 4)
  assert.equal(usage.completion_tokens_details.reasoning_tokens, 3)
})

test("stream ends with a finish_reason and [DONE]", () => {
  const { out } = framesOf(simple)
  assert.equal(out.at(-1), "data: [DONE]\n\n")
  const finish = JSON.parse(out.at(-2).slice(6).trim())
  assert.equal(finish.choices[0].finish_reason, "stop")
})

test("metadata / timing_cost / extra_info produce no frames", () => {
  const noise = [
    'event:metadata\ndata:{"model":""}\n\n',
    'event:timing_cost\ndata:{"name":"x"}\n\n',
    'event:extra_info\ndata:{"model":"y"}\n\n',
    'event:progress_notice\ndata:"Processing_1"\n\n',
  ].join("")
  const { out } = framesOf(noise)
  // only the terminating frame + [DONE]
  assert.equal(deltas(out).length, 1)
  assert.equal(out.at(-1), "data: [DONE]\n\n")
})

test("event:error becomes a TraeError with the business code", () => {
  const raw = 'event:error\ndata:{"code":4023,"message":"model is unknown"}\n\n'
  const { state } = framesOf(raw)
  assert.ok(state.error instanceof TraeError)
  assert.equal(state.error.code, 4023)
  assert.match(state.error.message, /4023/)
})

test("20125 is reported as a version problem and marks the sign-in dead", () => {
  const raw = 'event:error\ndata:{"code":20125,"message":"version too low"}\n\n'
  const { state } = framesOf(raw)
  assert.equal(state.error.code, 20125)
  assert.match(state.error.message, /版本过低/)
  assert.equal(state.error.signIn, "expired")
})

test("1005 is a plan problem, not a sign-in problem", () => {
  const raw = 'event:error\ndata:{"code":1005,"message":""}\n\n'
  const { state } = framesOf(raw)
  assert.equal(state.error.signIn, undefined)
  assert.match(state.error.message, /套餐/)
})

console.log("\ntool calls")

const toolStream = [
  'event:output\ndata:{"response":"","reasoning_content":null,"tool_calls":[{"index":0,"id":"call_1","type":"function","function_call":{"name":"list_dir","arguments":""}}]}\n\n',
  'event:output\ndata:{"response":"","reasoning_content":null,"tool_calls":[{"index":0,"id":"","type":"function","function_call":{"name":"","arguments":"{\\"dir\\": \\".\\"}"}}]}\n\n',
  'event:done\ndata:{"finish_reason":"stop"}\n\n',
].join("")

test("first frame opens the call with id and name", () => {
  const { out } = framesOf(toolStream)
  const calls = deltas(out).flatMap((d) => d.tool_calls ?? [])
  assert.equal(calls[0].id, "call_1")
  assert.equal(calls[0].function.name, "list_dir")
})

test("argument fragments are forwarded and blanks are not", () => {
  const { out } = framesOf(toolStream)
  const calls = deltas(out).flatMap((d) => d.tool_calls ?? [])
  const args = calls.map((c) => c.function?.arguments ?? "").join("")
  assert.equal(args, '{"dir": "."}')
  // no frame may carry an empty name after the first
  assert.equal(calls.filter((c) => c.function?.name === "").length, 0)
})

test("a tool call finishes as tool_calls", () => {
  const { out } = framesOf(toolStream)
  const finish = JSON.parse(out.at(-2).slice(6).trim())
  assert.equal(finish.choices[0].finish_reason, "tool_calls")
})

console.log("\nnon-streaming collect")

test("collect folds the stream into one completion", () => {
  const done = collect(simple, { id: "x", model: "m" })
  assert.equal(done.choices[0].message.content, "Hello")
  assert.equal(done.choices[0].message.reasoning_content, "think")
  assert.equal(done.usage.total_tokens, 15)
})

test("collect keeps tool calls", () => {
  const done = collect(toolStream, { id: "x", model: "m" })
  const call = done.choices[0].message.tool_calls[0]
  assert.equal(call.id, "call_1")
  assert.equal(call.function.name, "list_dir")
  assert.equal(call.function.arguments, '{"dir": "."}')
  assert.equal(done.choices[0].finish_reason, "tool_calls")
})

console.log("\nrequest body")

test("tool parameters are stringified (Trae refuses an object)", () => {
  const tools = traeTools([
    { type: "function", function: { name: "f", description: "d", parameters: { type: "object", properties: {} } } },
  ])
  assert.equal(typeof tools[0].function.parameters, "string")
  assert.deepEqual(JSON.parse(tools[0].function.parameters), { type: "object", properties: {} })
})

test("messages become content parts", () => {
  const out = traeMessages([
    { role: "system", content: "be terse" },
    { role: "user", content: "hi" },
  ])
  assert.deepEqual(out[0].content, [{ type: "text", text: "be terse" }])
  assert.deepEqual(out[1].content, [{ type: "text", text: "hi" }])
})

test("chat body uses config_name, model_name and the entry's function", () => {
  const entry = { id: "deepseek-v4.1-flash", function: "solo_agent", modelName: "deepseek-v4.1-flash__dev", maxTokens: 16000 }
  const body = chatBody({ messages: [{ role: "user", content: "hi" }], model: "deepseek-v4.1-flash" }, entry)
  assert.equal(body.config_name, "deepseek-v4.1-flash")
  assert.equal(body.model, "deepseek-v4.1-flash")
  assert.equal(body.model_name, "deepseek-v4.1-flash__dev")
  assert.equal(body.function, "solo_agent")
  assert.equal(body.stream, true)
  assert.equal(body.max_tokens, 16000)
})

test("a caller's max_tokens is clamped to the model's own limit", () => {
  const entry = { id: "m", function: "chat_v3", modelName: "m__dev", maxTokens: 1000 }
  const body = chatBody({ messages: [], max_tokens: 99999 }, entry)
  assert.equal(body.max_tokens, 1000)
})

test("reasoning_effort is mapped only when the model declares the level", () => {
  const entry = { id: "m", function: "chat_v3", modelName: "m__dev", maxTokens: 0, reasoningLevels: ["light", "high", "extra_high"] }
  assert.equal(chatBody({ messages: [], reasoning_effort: "low" }, entry).reasoning_effort, "light")
  assert.equal(chatBody({ messages: [], reasoning_effort: "xhigh" }, entry).reasoning_effort, "extra_high")
  assert.equal(chatBody({ messages: [], reasoning_effort: "max" }, entry).reasoning_effort, "extra_high")
  const none = { ...entry, reasoningLevels: [] }
  assert.equal(chatBody({ messages: [], reasoning_effort: "high" }, none).reasoning_effort, undefined)
})

console.log("\ncallback parsing")

// The consumer page sends an authCode; the enterprise console sends userJwt
// (a JSON blob with the token pair) plus userInfo. Both must land on the same
// fields, or one realm silently produces an empty credential.
import { parseCallback, authorizationUrl, ENTERPRISE_HOST, ENTERPRISE_MODEL_HOST, HOSTS, isChatEntry, selectRoutes, modelHostOf } from "../trae.mjs"
import { TraeCNAuthPlugin } from "../index.mjs"

test("catalogue hides custom slots, helper usages, disabled and invisible entries", () => {
  const keep = { config_name: "deepseek-v4.1-flash", usage: "chat_completion", config_switch: true }
  assert.equal(isChatEntry(keep), true)
  for (const bad of [
    { config_name: "custom_model_gpt-6", usage: "chat_completion" },
    { config_name: "summary", usage: "summary" },
    { config_name: "fast_apply", usage: "fast_apply" },
    { config_name: "x", usage: "chat_completion", config_switch: false },
    { config_name: "x", usage: "custom_model" },
    // Trae CN's IDE still exposes entries carrying is_invisible_to_user; this flag is realm-specific.
  ]) assert.equal(isChatEntry(bad), false, JSON.stringify(bad))
  assert.equal(isChatEntry({ config_name: "DeepSeek-V4-Flash", usage: "chat_completion", is_invisible_to_user: true }), true)
})

test("selectRoutes prefers a dev route that matches the common display name", () => {
  const records = [
    { id: "m", function: "chat_v3", modelName: "wrong__dev", name: "Other model", hasDev: true, reasoningLevels: [] },
    { id: "m", function: "solo_agent", modelName: "right__dev", name: "Target model", hasDev: true, reasoningLevels: ["high"] },
    { id: "other", function: "chat_v3", modelName: "other__dev", name: "Target model", hasDev: true, reasoningLevels: [] },
  ]
  const routes = selectRoutes(records, records)
  assert.equal(routes[0].function, "solo_agent")
  assert.equal(routes[0].modelName, "right__dev")
  assert.equal(routes.length, 3)
})

test("a route that reuses another config's display name is downgraded", () => {
  const records = [
    { id: "a", function: "chat_v3", modelName: "a__dev", name: "Shared", hasDev: true, reasoningLevels: [] },
    { id: "b", function: "chat_v3", modelName: "b__dev", name: "Shared", hasDev: true, reasoningLevels: [] },
    { id: "a", function: "solo_agent", modelName: "a__dev", name: "A model", hasDev: true, reasoningLevels: [] },
  ]
  const aRoutes = selectRoutes([records[0], records[2]], records)
  assert.equal(aRoutes[0].function, "solo_agent")
})

test("Max is requested through the exact route with its __max detail", () => {
  const base = { id: "m", advertised: "m", function: "chat_v3", modelName: "m__dev", maxTokens: 10, context: 116000, reasoningLevels: ["high"] }
  const max = { ...base, function: "solo_agent", modelName: "m__max", maxTokens: 40, context: 1000000, max: true }
  const body = chatBody({ messages: [], model: "m-max", max_tokens: 64000 }, base, max)
  assert.equal(body.function, "solo_agent")
  assert.equal(body.config_name, "m")
  assert.equal(body.model_name, "m__max")
  assert.equal(body.max_tokens, 40)
  assert.deepEqual(body.user_message_context, { model_info: { prompt_max_tokens: 999960 } })
})
test("SaaS tokens route through the enterprise console unless the callback named another valid host", () => {
  const payload = Buffer.from(JSON.stringify({ data: { scope: "saas", tenant_id: "tenant" } })).toString("base64url")
  const token = `header.${payload}.signature`
  assert.equal(modelHostOf({ accessToken: token }), ENTERPRISE_MODEL_HOST)
  assert.equal(modelHostOf({ realm: "enterprise", modelHost: ENTERPRISE_HOST }), ENTERPRISE_MODEL_HOST)
  assert.equal(modelHostOf({ realm: "consumer" }), HOSTS.api)
})
test("the consumer page's authCode is read", () => {
  const c = parseCallback("authCode=AC-123&loginHost=www.trae.cn")
  assert.equal(c.authCode, "AC-123")
  assert.equal(c.loginHost, "www.trae.cn")
  assert.equal(c.accessToken, "")
})

test("the consumer page's refreshToken is read", () => {
  const c = parseCallback("refreshToken=RT-9")
  assert.equal(c.refreshToken, "RT-9")
})

test("a callback wrapped in url= keeps the consumer authCode", () => {
  const callback = "http://127.0.0.1:51234/authorize?authCode=AC-nested&loginHost=www.trae.cn"
  const c = parseCallback(`url=${encodeURIComponent(callback)}`)
  assert.equal(c.authCode, "AC-nested")
  assert.equal(c.loginHost, "www.trae.cn")
})

test("a remote wrapper URL is never accepted as a credential source", () => {
  const callback = "https://attacker.invalid/authorize?authCode=AC-remote"
  assert.equal(parseCallback(`url=${encodeURIComponent(callback)}`).authCode, "")
})

test("the IDE's double-encoded callback and authCodeInfo are accepted", () => {
  const query = `userInfo=${encodeURIComponent(JSON.stringify({ UserID: "u-2" }))}&authCodeInfo=${encodeURIComponent(JSON.stringify({ AuthCode: "AC-ide" }))}`
  const c = parseCallback(encodeURIComponent(query))
  assert.equal(c.authCode, "AC-ide")
  assert.equal(c.uid, "u-2")
})

test("a malformed percent escape does not discard a direct authCode", () => {
  assert.equal(parseCallback("authCode=AC%raw&userInfo=%").authCode, "AC%raw")
})

test("a credential envelope preserves the refresh token and model host", () => {
  const credential = JSON.stringify({ refreshToken: "RT-envelope", host: "api5-normal.mchost.guru" })
  const c = parseCallback(`credential=${encodeURIComponent(credential)}`)
  assert.equal(c.refreshToken, "RT-envelope")
  assert.equal(c.modelHost, "api5-normal.mchost.guru")
})

test("the enterprise console's userJwt is unpacked into the token pair", () => {
  const jwt = JSON.stringify({ Token: "AT-1", RefreshToken: "RT-1", ClientID: "cid", TokenExpireAt: 1900000000000 })
  const info = JSON.stringify({ UserID: "u-1", ScreenName: "张三", AvatarUrl: "https://a/b.png" })
  const q = `userJwt=${encodeURIComponent(jwt)}&userInfo=${encodeURIComponent(info)}&host=api5-normal.mchost.guru`
  const c = parseCallback(q)
  assert.equal(c.accessToken, "AT-1")
  assert.equal(c.refreshToken, "RT-1")
  assert.equal(c.clientId, "cid")
  assert.equal(c.expiresAt, 1900000000000)
  assert.equal(c.uid, "u-1")
  assert.equal(c.nickname, "张三")
  assert.equal(c.avatar, "https://a/b.png")
  assert.equal(c.loginHost, "api5-normal.mchost.guru")
  assert.equal(c.modelHost, "api5-normal.mchost.guru")
  assert.equal(c.authHost, "")
})

test("a seconds-based TokenExpireAt is normalised to milliseconds", () => {
  const jwt = JSON.stringify({ Token: "AT", TokenExpireAt: 1900000000 })
  assert.equal(parseCallback(`userJwt=${encodeURIComponent(jwt)}`).expiresAt, 1900000000000)
})

test("a malformed userJwt does not throw", () => {
  const c = parseCallback("userJwt=not-json&refreshToken=RT")
  assert.equal(c.accessToken, "")
  assert.equal(c.refreshToken, "RT")
})

test("an error in the callback is surfaced", () => {
  const c = parseCallback("error=access_denied")
  assert.match(c.error, /access_denied/)
})

console.log("\npersonal credits validation")

test("the device proof uses the IDE's signed payload and a verifiable P-256 key", () => {
  const key = createDeviceKey()
  assert.match(key.publicKey, /^-----BEGIN PUBLIC KEY-----/)
  assert.match(key.privateKey, /^-----BEGIN PRIVATE KEY-----/)
  const proof = deviceProof("ono9krqynydwx5", "RT-test", key.privateKey, { timestamp: 1798158000, nonce: "00112233445566778899aabbccddeeff" })
  const payload = ["POST", "/trae/api/v3/oauth/ExchangeToken", "ono9krqynydwx5", "RT-test", "1798158000", "00112233445566778899aabbccddeeff"].join("\n")
  assert.equal(verify("sha256", Buffer.from(payload), key.publicKey, Buffer.from(proof.Signature, "base64")), true)
  assert.equal(proof.Timestamp, 1798158000)
  assert.equal(proof.Nonce, "00112233445566778899aabbccddeeff")
})

test("a refresh without the original device private key asks for a fresh login", () => {
  assert.throws(() => deviceProof("client", "RT-test", ""), /重新登录/)
})

test("refreshToken sends DeviceInfo and a valid DeviceProof, without an auth-code grant", async () => {
  const key = createDeviceKey()
  await withMockFetch((_url, init) => {
    const body = JSON.parse(init.body)
    assert.equal(body.RefreshToken, "RT-test")
    assert.equal(body.AuthCode, undefined)
    assert.equal(body.DeviceInfo.DevicePublicKey, key.publicKey)
    assert.equal(body.DeviceInfo.DeviceID, "123456789012345")
    assert.ok(body.DeviceProof.Signature)
    assert.ok(body.DeviceProof.Timestamp > 0)
    assert.match(body.DeviceProof.Nonce, /^[0-9a-f]{32}$/)
    const proof = body.DeviceProof
    const payload = ["POST", "/trae/api/v3/oauth/ExchangeToken", body.ClientID, body.RefreshToken, String(proof.Timestamp), proof.Nonce].join("\n")
    assert.equal(verify("sha256", Buffer.from(payload), key.publicKey, Buffer.from(proof.Signature, "base64")), true)
    assert.equal(init.headers["x-cloudide-token"], "AT-old")
    return { Result: { Token: "AT-new", RefreshToken: "RT-new", TokenExpireAt: 1900000000 } }
  }, async () => {
    const next = await refreshToken({ accessToken: "AT-old", refreshToken: "RT-test", deviceId: "123456789012345", machineId: "a".repeat(64), ...key })
    assert.equal(next.accessToken, "AT-new")
  })
})

test("the full consumer login accepts a wrapped callback and verifies its token", async () => {
  const original = globalThis.fetch
  const paths = []
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.hostname === "127.0.0.1") return original(input, init)
    paths.push(url.pathname)
    if (url.pathname.endsWith("/ExchangeToken")) {
      const body = JSON.parse(init.body)
      if (body.AuthCode) {
        assert.equal(body.AuthCode, "AC-browser")
        assert.ok(body.CodeVerifier)
        assert.match(body.DeviceInfo.DevicePublicKey, /^-----BEGIN PUBLIC KEY-----/)
        assert.equal(body.DeviceProof, undefined)
        return new Response(JSON.stringify({ Result: { Token: "AT-initial", RefreshToken: "RT-initial", TokenExpireAt: 1900000000 } }))
      }
      assert.equal(body.RefreshToken, "RT-initial")
      assert.ok(body.DeviceProof?.Signature)
      return new Response(JSON.stringify({ Result: { Token: "AT-bound", RefreshToken: "RT-bound", TokenExpireAt: 1900000000 } }))
    }
    if (url.pathname.endsWith("/GetUserInfo")) {
      return new Response(JSON.stringify({ Result: { UserID: "u-browser", ScreenName: "Personal" } }))
    }
    throw new Error(`unexpected upstream request: ${url.hostname}`)
  }
  try {
    const plugin = await TraeCNAuthPlugin()
    const authorization = await plugin.auth.methods[0].authorize()
    const target = new URL(authorization.url).searchParams.get("auth_callback_url")
    const nested = new URL(target)
    nested.searchParams.set("authCode", "AC-browser")
    const relay = new URL(target)
    relay.searchParams.set("url", nested.href)
    const page = await original(relay)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /授权完成/)
    const account = await authorization.callback()
    assert.equal(account.type, "success")
    assert.equal(account.access, "AT-bound")
    assert.equal(account.refresh, "RT-bound")
    assert.equal(account.uid, "u-browser")
    assert.equal(account.accountType, "personal")
    assert.match(account.publicKey, /^-----BEGIN PUBLIC KEY-----/)
    assert.match(account.privateKey, /^-----BEGIN PRIVATE KEY-----/)
    assert.deepEqual(paths, ["/trae/api/v3/oauth/ExchangeToken", "/trae/api/v3/oauth/ExchangeToken", "/cloudide/api/v3/trae/GetUserInfo"])
  } finally {
    globalThis.fetch = original
  }
})

test("an enterprise userJwt keeps its console token and accepts its callback identity", async () => {
  const original = globalThis.fetch
  const requests = []
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.hostname === "127.0.0.1") return original(input, init)
    requests.push(url)
    assert.equal(url.hostname, "tenant.trae.cn")
    assert.equal(url.pathname, "/cloudide/api/v3/trae/GetUserInfo")
    assert.equal(init.headers["x-cloudide-token"], "AT-enterprise")
    return new Response(JSON.stringify({ Result: { UserID: "u-enterprise", ScreenName: "Enterprise" } }))
  }
  try {
    const plugin = await TraeCNAuthPlugin()
    const authorization = await plugin.auth.methods[1].authorize()
    const target = new URL(authorization.url).searchParams.get("auth_callback_url")
    const callback = new URL(target)
    callback.searchParams.set("userJwt", JSON.stringify({ Token: "AT-enterprise", RefreshToken: "RT-enterprise", TokenExpireAt: 1900000000 }))
    callback.searchParams.set("userInfo", JSON.stringify({ UserID: "u-enterprise", ScreenName: "Enterprise", Host: "console.enterprise.trae.cn", AuthHost: "tenant.trae.cn", loginScope: "saas" }))
    callback.searchParams.set("host", "console.enterprise.trae.cn")
    await original(callback)
    const account = await authorization.callback()
    assert.equal(account.type, "success")
    assert.equal(account.access, "AT-enterprise")
    assert.equal(account.refresh, "RT-enterprise")
    assert.equal(account.realm, "enterprise")
    assert.equal(account.accountScope, "saas")
    assert.equal(account.authHost, "tenant.trae.cn")
    assert.equal(account.modelHost, "console.enterprise.trae.cn")
    assert.equal(requests.length, 0)
  } finally {
    globalThis.fetch = original
  }
})

test("enterprise login accepts its callback identity when consumer GetUserInfo returns 20315", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.hostname === "127.0.0.1") return original(input, init)
    throw new Error("enterprise userJwt must not require the consumer user-info endpoint")
  }
  try {
    const plugin = await TraeCNAuthPlugin()
    const authorization = await plugin.auth.methods[1].authorize()
    const target = new URL(authorization.url).searchParams.get("auth_callback_url")
    const callback = new URL(target)
    callback.searchParams.set("userJwt", JSON.stringify({ Token: "AT-enterprise", RefreshToken: "RT-enterprise", TokenExpireAt: 1900000000 }))
    callback.searchParams.set("userInfo", JSON.stringify({ UserID: "u-enterprise", ScreenName: "Enterprise", Host: "console.enterprise.trae.cn", AuthHost: "console.enterprise.trae.cn", loginScope: "saas" }))
    callback.searchParams.set("host", "console.enterprise.trae.cn")
    await original(callback)
    const account = await authorization.callback()
    assert.equal(account.type, "success")
    assert.equal(account.uid, "u-enterprise")
    assert.equal(account.nickname, "Enterprise")
    assert.equal(account.access, "AT-enterprise")
    assert.equal(account.refresh, "RT-enterprise")
  } finally {
    globalThis.fetch = original
  }
})

test("a refresh-token callback binds the device proof to this login's key", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.hostname === "127.0.0.1") return original(input, init)
    if (url.pathname.endsWith("/ExchangeToken")) {
      const body = JSON.parse(init.body)
      assert.ok(body.DeviceProof?.Signature)
      const payload = ["POST", "/trae/api/v3/oauth/ExchangeToken", body.ClientID, body.RefreshToken, String(body.DeviceProof.Timestamp), body.DeviceProof.Nonce].join("\n")
      assert.equal(verify("sha256", Buffer.from(payload), body.DeviceInfo.DevicePublicKey, Buffer.from(body.DeviceProof.Signature, "base64")), true)
      return new Response(JSON.stringify({ Result: { Token: "AT-browser", RefreshToken: "RT-next", TokenExpireAt: 1900000000 } }))
    }
    if (url.pathname.endsWith("/GetUserInfo")) return new Response(JSON.stringify({ Result: { UserID: "u-browser", ScreenName: "Personal" } }))
    throw new Error(`unexpected upstream request: ${url.hostname}`)
  }
  try {
    const plugin = await TraeCNAuthPlugin()
    const authorization = await plugin.auth.methods[0].authorize()
    const target = new URL(authorization.url).searchParams.get("auth_callback_url")
    const callback = new URL(target)
    callback.searchParams.set("refreshToken", "RT-callback")
    await original(callback)
    const account = await authorization.callback()
    assert.equal(account.type, "success")
    assert.equal(account.access, "AT-browser")
    assert.match(account.privateKey, /^-----BEGIN PRIVATE KEY-----/)
    const refreshed = await plugin.auth.refresh(account)
    assert.equal(refreshed.privateKey, account.privateKey)
    assert.equal(refreshed.publicKey, account.publicKey)
  } finally {
    globalThis.fetch = original
  }
})

async function withMockFetch(reply, run) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    const value = typeof reply === "function" ? await reply(url, init) : reply
    return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } })
  }
  return run(calls).finally(() => { globalThis.fetch = original })
}

const { credits } = await import("../trae.mjs")

test("the usage hook returns the balance field required by the host", async () => {
  await withMockFetch({ code: 0, total_balance: 0, is_credits_billing: true, balance_summary: [{ source: 1, total_balance: 0 }] }, async () => {
    const plugin = await TraeCNAuthPlugin()
    const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: "test-token", realm: "consumer" }))
    assert.equal(usage.error, undefined)
    assert.equal(usage.balance, 0)
    assert.equal(usage.windows[0].balance, 0)
  })
})

await test("a personal credits reply validates the balance and splits its sources", async () => {
  await withMockFetch({
    code: 0,
    total_balance: 1250,
    is_credits_billing: true,
    balance_summary: [{ source: 1, total_balance: 1000 }, { source: 2, total_balance: 250 }],
    usage_summary: { consumed_amount: 50 },
  }, async (calls) => {
    const page = await credits({ accessToken: "test-token" })
    assert.equal(page.available, 1250)
    assert.equal(page.traeBalance, 1000)
    assert.equal(page.doubaoBalance, 250)
    assert.equal(page.consumed, 50)
    assert.equal(JSON.parse(calls[0].init.body).req_source, 1)
  })
})

await test("an empty balance_summary is a verified zero, not an error", async () => {
  await withMockFetch({ code: 0, balance_summary: [] }, async () => {
    assert.equal((await credits({ accessToken: "test-token" })).available, 0)
  })
})

await test("a credits business error is never reported as a zero balance", async () => {
  await withMockFetch({ code: 20315, message: "login expired" }, async () => {
    await assert.rejects(() => credits({ accessToken: "expired-token" }), (error) => {
      assert.equal(error.signIn, "expired")
      assert.match(error.message, /登录态失效/)
      return true
    })
  })
})

await test("a malformed credits reply fails validation explicitly", async () => {
  await withMockFetch({ code: 0 }, async () => {
    await assert.rejects(() => credits({ accessToken: "test-token" }), /balance_summary/)
  })
})

await test("enterprise allowance is not sent to the personal credits endpoint", async () => {
  await assert.rejects(() => credits({ accessToken: "test-token", realm: "enterprise" }), /企业版/)
})

test("the enterprise sign-in starts at the console, not the consumer site", () => {
  const state = { trace: "t", machineId: "m", deviceId: "d", challenge: "C", variant: "ide" }
  const consumer = authorizationUrl({ port: 1234, state })
  const ent = authorizationUrl({ port: 1234, state, enterprise: true })
  assert.ok(consumer.startsWith(HOSTS.web + "/authorization?"), consumer.slice(0, 60))
  assert.ok(ent.startsWith(ENTERPRISE_HOST + "/authorization?"), ent.slice(0, 60))
  // same callback and same PKCE; only the host and loginScope differ
  for (const u of [consumer, ent]) {
    assert.match(u, /auth_callback_url=http%3A%2F%2F127\.0\.0\.1%3A1234%2Fauthorize/)
  }
  assert.match(consumer, /loginScope=toc/)
  assert.match(ent, /loginScope=tob/)
})

// These five values are what separates a working sign-in from one that
// authorizes at Doubao and is then refused as a retired TraeWork client.
test("the sign-in URL names the IDE product, not TraeWork", () => {
  const state = { trace: "t", machineId: "m", deviceId: "d", challenge: "CH", variant: "ide" }
  const u = new URL(authorizationUrl({ port: 9, state }))
  assert.equal(u.searchParams.get("auth_from"), "trae")
  assert.equal(u.searchParams.get("client_id"), "ono9krqynydwx5")
  // hide_saas_login belongs to a solo request only
  assert.equal(u.searchParams.get("hide_saas_login"), null)
})

test("the sign-in URL carries the PKCE challenge", () => {
  const state = { trace: "t", machineId: "m", deviceId: "d", challenge: "CH", variant: "ide" }
  const u = new URL(authorizationUrl({ port: 9, state }))
  assert.equal(u.searchParams.get("code_challenge"), "CH")
  assert.equal(u.searchParams.get("code_challenge_method"), "S256")
})

test("the consumer URL asks for the Doubao passport and a toc scope", () => {
  const state = { trace: "t", machineId: "m", deviceId: "d", challenge: "CH", variant: "ide" }
  const u = new URL(authorizationUrl({ port: 9, state }))
  assert.equal(u.searchParams.get("doubao_passport"), "1")
  assert.equal(u.searchParams.get("loginScope"), "toc")
})

test("plugin_version is the real tron build number", () => {
  const state = { trace: "t", machineId: "m", deviceId: "d", challenge: "CH", variant: "ide" }
  const u = new URL(authorizationUrl({ port: 9, state }))
  assert.match(u.searchParams.get("plugin_version"), /^\d+(\.\d+)+$/)
})

test("a solo request still produces a solo-shaped URL", () => {
  const state = { trace: "t", machineId: "m", deviceId: "d", challenge: "CH", variant: "solo" }
  const u = new URL(authorizationUrl({ port: 9, state }))
  assert.equal(u.searchParams.get("auth_from"), "solo")
  assert.equal(u.searchParams.get("client_id"), "en1oxy7wnw8j9n")
  assert.equal(u.searchParams.get("hide_saas_login"), "true")
})

console.log("\nroute failover")

import { forwardWithRoutes, errorResponse } from "../routing.mjs"
import { ReadableStream } from "node:stream/web"

console.log("\nundefined/stale catalogue entries")

const fakeOutputResponse = () => new Response(new ReadableStream({ start(c) {
  c.enqueue(new TextEncoder().encode('event:output\\ndata:{"response":"ok","reasoning_content":null,"tool_calls":null}\\n\\nevent:done\\ndata:{"finish_reason":"stop"}\\n\\n'))
  c.close()
} }), { status: 200, headers: { "content-type": "text/event-stream" } })

test("route forwarding returns a clear error for an undefined entry, never entry.routes crash", async () => {
  const response = await forwardWithRoutes({ credential: { accessToken: "x" }, body: { messages: [] }, entry: undefined, modelID: "m", open: async () => { throw new Error("must not be called") } })
  assert.equal(response.status, 502)
  assert.match(await response.text(), /没有可用 function 路由/)
})

test("malformed routes are ignored while the preferred entry route survives", async () => {
  let payload
  const response = await forwardWithRoutes({
    credential: { accessToken: "x" }, body: { messages: [{ role: "user", content: "hi" }] },
    entry: { id: "m", advertised: "m", function: "chat_v3", modelName: "m__dev", routes: [undefined, null, 3] }, modelID: "m",
    open: async (_credential, body) => { payload = body; return fakeOutputResponse() },
  })
  assert.equal(response.status, 200)
  assert.equal(payload.function, "chat_v3")
})

const routedEntry = {
  id: "deepseek-v4.1-flash",
  advertised: "deepseek-v4.1-flash",
  function: "chat_v3",
  modelName: "deepseek-v4.1-flash__dev",
  maxTokens: 16000,
  routes: [
    { id: "deepseek-v4.1-flash", function: "solo_agent", modelName: "deepseek-v4.1-flash__dev", maxTokens: 16000, name: "DeepSeek-V4.1-Flash" },
    { id: "deepseek-v4.1-flash", function: "solo_agent_lite", modelName: "deepseek-v4.1-flash__dev", maxTokens: 16000, name: "DeepSeek-V4.1-Flash" },
  ],
}
const routeBody = { model: routedEntry.advertised, messages: [{ role: "user", content: "hi" }] }
const okStream = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('event:output\ndata:{"response":"ok","reasoning_content":null,"tool_calls":null}\n\nevent:done\ndata:{"finish_reason":"stop"}\n\n')); c.close() } }), { status: 200, headers: { "content-type": "text/event-stream" } })
const errStream = (obj) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`event:error\ndata:${JSON.stringify(obj)}\n\nevent:done\ndata:{"finish_reason":"stop"}\n\n`)); c.close() } }), { status: 200, headers: { "content-type": "text/event-stream" } })

test("route helper provides a default response builder when injection is omitted", async () => {
  const response = await forwardWithRoutes({
    credential: { accessToken: "x" }, body: routeBody, entry: routedEntry, modelID: routeBody.model,
    open: async () => okStream(),
  })
  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type"), /text\/event-stream/)
  assert.match(await response.text(), /data:.*chat\.completion\.chunk/)
})

test("4001 on first function retries next function and returns its stream", async () => {
  const tried = []
  const response = await forwardWithRoutes({
    credential: { accessToken: "x" }, body: routeBody, entry: routedEntry, modelID: routeBody.model,
    open: async (_c, payload) => {
      tried.push(payload.function)
      if (payload.function === "chat_v3") return new Response(JSON.stringify({ code: 4001, message: "invalid function" }), { status: 400 })
      return okStream()
    },
  })
  assert.deepEqual(tried, ["chat_v3", "solo_agent"])
  assert.equal(response.status, 200)
  assert.match(await response.text(), /data:.*chat\.completion\.chunk/)
})

test("metadata and timing preamble do not hide a later 200-stream error", async () => {
  const tried = []
  const preambleThenError = () => new Response(new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode('event:metadata\ndata:{"model":"","session_id":"s"}\n\nevent:timing_cost\ndata:{"name":"llm_raw_chat_v2"}\n\nevent:error\ndata:{"code":4023,"message":"wrong function"}\n\n'))
    c.close()
  } }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const response = await forwardWithRoutes({
    credential: { accessToken: "x" }, body: routeBody, entry: routedEntry, modelID: routeBody.model,
    open: async (_c, payload) => {
      tried.push(payload.function)
      return payload.function === "chat_v3" ? preambleThenError() : okStream()
    },
  })
  assert.deepEqual(tried, ["chat_v3", "solo_agent"])
  assert.equal(response.status, 200)
  assert.match(await response.text(), /data:.*chat\.completion\.chunk/)
})

test("200-stream 4023 retries; plan 1005 is retained if all routes refuse", async () => {
  const tried = []
  const response = await forwardWithRoutes({
    credential: { accessToken: "x" }, body: routeBody, entry: routedEntry, modelID: routeBody.model,
    open: async (_c, payload) => {
      tried.push(payload.function)
      if (payload.function === "chat_v3") return errStream({ code: 4023, message: "unknown for this function" })
      return errStream({ code: 1005, message: "", extra: JSON.stringify({ plan: 5 }) })
    },
  })
  assert.deepEqual(tried, ["chat_v3", "solo_agent", "solo_agent_lite"])
  assert.equal(response.status, 502)
  assert.match((await response.text()), /plan 5/)
})

test("1005 without a plan may be a function-route refusal and can fall through", async () => {
  const tried = []
  const response = await forwardWithRoutes({
    credential: { accessToken: "x" }, body: routeBody, entry: routedEntry, modelID: routeBody.model,
    open: async (_c, payload) => {
      tried.push(payload.function)
      if (payload.function === "chat_v3") return errStream({ code: 1005, message: "" })
      return okStream()
    },
  })
  assert.deepEqual(tried, ["chat_v3", "solo_agent"])
  assert.equal(response.status, 200)
})

test("a valid plan refusal wins over route-local 1005 errors", async () => {
  const tried = []
  const response = await forwardWithRoutes({
    credential: { accessToken: "x" }, body: routeBody, entry: routedEntry, modelID: routeBody.model,
    open: async (_c, payload) => {
      tried.push(payload.function)
      if (payload.function === "chat_v3") return errStream({ code: 1005, message: "", extra: JSON.stringify({ plan: 5 }) })
      return errStream({ code: 4023, message: "model not on this route" })
    },
  })
  assert.deepEqual(tried, ["chat_v3", "solo_agent", "solo_agent_lite"])
  assert.match(await response.text(), /plan 5/)
})

test("multiturn history sends native Trae function_call objects and tool replies", () => {
  const history = [
    { role: "user", content: "list files" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "list_dir", arguments: '{"dir":"."}' } }] },
    { role: "tool", tool_call_id: "call_1", content: "a.txt\\nb.js" },
    { role: "assistant", content: "I found two files." },
    { role: "user", content: "Which one is JS?" },
  ]
  const body = chatBody({ messages: history, tools: [{ type: "function", function: { name: "list_dir", parameters: { type: "object", properties: {} } } }] }, routedEntry)
  const priorCall = body.messages.find((m) => m.role === "assistant" && m.tool_calls)
  const priorTool = body.messages.find((m) => m.role === "tool")
  assert.equal(priorCall.tool_calls[0].function_call.name, "list_dir")
  assert.equal(priorCall.tool_calls[0].function, undefined)
  assert.equal(priorTool.tool_call_id, "call_1")
  assert.deepEqual(body.messages.map((m) => m.role), ["user", "assistant", "tool", "assistant", "user"])
})

console.log("\ncode table")

test("20125 and the other forced-logout codes are sign-in codes", () => {
  for (const code of [20324, 20101, 20315, 20125, 20126, 20401, 20403]) {
    assert.equal(isSignInCode(code), true, `code ${code}`)
  }
  for (const code of [1005, 4023, 4001]) assert.equal(isSignInCode(code), false)
})

test("describeCode names the known codes and stays silent otherwise", () => {
  assert.match(describeCode(4023), /模型/)
  assert.equal(describeCode(99999), null)
})

console.log("\nlive capture (optional)")

// If a real capture is on disk, translate it end to end. This is the test that
// would have caught "response is an increment" — the fixture is real bytes.
const capture = join(probe, "stream-full.txt")
if (existsSync(capture)) {
  const raw = readFileSync(capture, "utf8")
  test("the captured live stream translates to the expected text", () => {
    const done = collect(raw, { id: "x", model: "m" })
    assert.match(done.choices[0].message.content, /1, 2, 3, 4, 5/)
    assert.ok(done.usage.total_tokens > 0, "no usage read from the live stream")
  })
  test("the captured stream's reasoning is not mixed into content", () => {
    const done = collect(raw, { id: "x", model: "m" })
    assert.ok(done.choices[0].message.reasoning_content.length > 0, "no reasoning captured")
    assert.ok(!done.choices[0].message.content.includes("We need answer"), "reasoning leaked into content")
  })
} else {
  console.log("  skip (no live capture at ../trae-probe/stream-full.txt)")
}

await testQueue

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
