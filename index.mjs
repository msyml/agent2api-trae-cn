// index.mjs — the Agent2API (magpie/OpenCode v1) provider plugin for Trae CN.
//
// The shape the host expects, and why each piece is here:
//
//   config()          declares the provider so it exists before any account
//                     does; the model list is the built-in fallback.
//   auth.provider     the id the account is stored under ("trae-cn").
//   auth.methods      how a human signs in: the browser flow, plus pasting a
//                     credential JSON for an account already signed in
//                     elsewhere.
//   auth.refresh      renews the token. ROTATING: the new refresh token must
//                     be persisted, and a failure must not overwrite the old
//                     one.
//   auth.loader       per-request: base URL, key and a fetch that sends Trae's
//                     own headers, plus the stream translation.
//   provider.models   the account's live catalogue.
//   auth.usage        credits.
//
// The provider id is deliberately NOT "trae" or "trae-cn": both are already
// claimed on this machine (the wasm plugin owns "trae", the magpie script
// plugin owns "trae-cn"), and the host refuses a second claimant with
// "Saved plugin provider identity is already in use". "trae-cn-ide" also says
// what makes this one different: it presents as the installed IDE's own
// version rather than a pinned older one.

import { randomUUID } from "node:crypto"
import { createServer } from "node:http"

import {
  APP_ID,
  CALLBACK_PATH,
  ENTERPRISE_MODEL_HOST,
  FUNCTIONS,
  HOSTS,
  authorizationUrl,
  chatBody,
  checkinClaim,
  checkinStatus,
  credits,
  exchangeAuthCode,
  loginState,
  models,
  openChat,
  parseCallback,
  refreshToken,
  traeMessages,
  userInfo,
  versions,
} from "./trae.mjs"
import { collect, createTranslator, TraeError } from "./stream.mjs"
import { routeList, errorResponse, forwardWithRoutes } from "./routing.mjs"

const PROVIDER_ID = "trae-cn-ide"
const LEAD_MS = 6 * 3600 * 1000 // renew six hours before expiry
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000
const CALLBACK_FINISH_TIMEOUT_MS = 2 * 60 * 1000

// The catalogue before an account exists. Real entries replace it on the first
// successful read; keeping a few here means the provider is selectable and a
// request fails with a model error rather than "no models".
const SEED_MODELS = {
  "deepseek-v4.1-flash": {
    name: "DeepSeek-V4.1-Flash",
    limit: { context: 116000, output: 16000 },
    reasoning: true,
  },
  "DeepSeek-V4-Pro": { name: "DeepSeek-V4-Pro", limit: { context: 200000, output: 32000 }, reasoning: true },
  "glm-5.3": { name: "GLM-5.3", limit: { context: 116000, output: 16000 }, reasoning: true },
  "kimi-k3": { name: "Kimi-K3", limit: { context: 200000, output: 32000 }, reasoning: true },
  "Doubao-Seed-2.1-Turbo": { name: "Seed-2.1-Turbo", limit: { context: 256000, output: 32000 } },
}

/* ───────────────────────── catalogue cache ───────────────────────── */

// The catalogue is per account and changes slowly. Caching it avoids a
// round-trip on every request, and the entry it returns is what the chat body
// needs (function, model_name, max_tokens).
const catalogues = new Map() // accountKey -> { at, entries }
const REREAD_MS = 10 * 60 * 1000

function accountKey(auth) {
  return String(auth?.uid || auth?.refresh || auth?.access || "")
}

async function catalogueOf(auth, { force = false } = {}) {
  const key = accountKey(auth)
  const cached = catalogues.get(key)
  if (!force && cached && Date.now() - cached.at < REREAD_MS) return cached.entries
  const entries = await models(auth)
  catalogues.set(key, { at: Date.now(), entries })
  return entries
}

function entryFor(entries, modelID) {
  const wanted = String(modelID ?? "")
  const list = Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry === "object") : []
  return (
    // `advertised` is the id a caller selects on: `<config>` or `<config>-max`
    list.find((e) => e.advertised === wanted) ??
    list.find((e) => e.id === wanted) ??
    list.find((e) => e.name === wanted) ??
    list.find((e) => typeof e.advertised === "string" && e.advertised.toLowerCase() === wanted.toLowerCase()) ??
    null
  )
}

/* ───────────────────────── sign-in ───────────────────────── */

// signIn starts a loopback listener on a random port, builds the authorization
// URL against it, and resolves once the page calls back.
//
// The port must be the one listening: the auth page validates
// http://127.0.0.1:<port>/authorize and refuses anything else before showing a
// login form at all.
//
// It resolves in two stages: { url } as soon as the port is bound (the host
// shows the URL to the human), then `done` resolves with the callback material.
//
// `enterprise` opens the enterprise console instead of the consumer site. The
// callback handling is identical because parseCallback normalises both pages'
// material into the same fields.
function signIn({ enterprise = false, variant = "ide" } = {}) {
  const state = loginState({ variant })
  let server
  let settle
  const sockets = new Set()

  const arrived = new Promise((resolve, reject) => {
    let settled = false
    settle = (error, callback) => {
      if (settled) return
      settled = true
      // Close idle keep-alive connections as well as the listener. Otherwise a
      // callback browser can keep a completed login's event loop alive.
      setTimeout(() => {
        for (const socket of sockets) socket.destroy()
        sockets.clear()
        server?.close()
      }, 300)
      if (error) reject(error)
      else resolve(callback)
    }

    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      if (url.pathname !== CALLBACK_PATH) {
        res.writeHead(404).end("not found")
        return
      }
      const callback = parseCallback(url.search.slice(1))
      // A browser sends preconnect/favicon noise first; only a callback that
      // actually carries material ends the flow.
      if (!callback.error && !callback.authCode && !callback.refreshToken && !callback.accessToken) {
        res.writeHead(204).end()
        return
      }
      const page = callback.error
        ? `<h2>授权失败</h2><p>${callback.error}</p><p>可以关掉这个页面，回到 Agent2API 重试。</p>`
        : "<h2>授权完成</h2><p>可以关掉这个页面，回到 Agent2API。</p>"
      res
        .writeHead(callback.error ? 400 : 200, { "content-type": "text/html; charset=utf-8" })
        .end(`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:40px">${page}</body>`)
      settle(callback.error ? new TraeError(callback.error) : null, callback)
    })
    server.on("connection", (socket) => {
      sockets.add(socket)
      socket.once("close", () => sockets.delete(socket))
    })

    const timer = setTimeout(() => settle(new TraeError("登录超时（5 分钟内没有完成授权）")), SIGN_IN_TIMEOUT_MS)
    server.once("close", () => clearTimeout(timer))
    server.once("error", (error) => settle(new TraeError(`本机回调端口监听失败：${error.message}`)))
  })

  const listening = new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      resolve({ state, port, url: authorizationUrl({ port, state, enterprise }), done: arrived, deadline: Date.now() + CALLBACK_FINISH_TIMEOUT_MS })
    })
  })

  return listening
}

/* ───────────────────────── credential helpers ───────────────────────── */

function credentialOf(auth) {
  return {
    accessToken: auth?.access ?? "",
    refreshToken: auth?.refresh ?? "",
    expiresAt: Number(auth?.expires) || 0,
    uid: auth?.uid ?? "",
    machineId: auth?.machineId ?? "",
    deviceId: auth?.deviceId ?? "",
    publicKey: auth?.publicKey ?? "",
    privateKey: auth?.privateKey ?? "",
    authClientId: auth?.authClientId ?? "",
    realm: auth?.realm ?? "",
    accountType: auth?.accountType ?? "",
    enterprise: auth?.enterprise ?? false,
    modelHost: auth?.modelHost ?? auth?.host ?? auth?.apiHost ?? "",
    authHost: auth?.authHost ?? "",
  }
}

function projectModels(entries, existing = {}) {
  const out = {}
  for (const entry of entries ?? []) {
    if (!entry || typeof entry !== "object") continue
    const advertised = entry.advertised ?? entry.id
    if (!advertised) continue
    const prior = existing?.[advertised] ?? {}
    out[advertised] = {
      ...prior,
      id: advertised,
      name: entry.name || prior.name || advertised,
      limit: {
        // The live list is authoritative. A previous seed/catalogue entry can
        // be stale (e.g. Max used to inherit the base model's smaller context).
        context: Number(entry.context) || Number(prior.limit?.context) || 0,
        output: Number(entry.maxTokens) || Number(prior.limit?.output) || 0,
      },
      reasoning: entry.reasoning,
      modalities: {
        input: entry.images ? ["text", "image"] : ["text"],
        output: ["text"],
      },
      api: { ...prior.api, id: advertised },
    }
  }
  return out
}

/* ───────────────────────── the plugin ───────────────────────── */

export async function TraeCNAuthPlugin() {
  return {
    config: async (config) => {
      config.provider ??= {}
      const prior = config.provider[PROVIDER_ID] ?? {}
      config.provider[PROVIDER_ID] = {
        name: "Trae CN",
        npm: "@ai-sdk/openai-compatible",
        api: `${HOSTS.api}/v1`,
        ...prior,
        models: { ...SEED_MODELS, ...(prior.models ?? {}) },
      }
    },

    provider: {
      id: PROVIDER_ID,
      // The account's own catalogue. A failure returns the seed list rather
      // than throwing: a transient catalogue read must not hide the provider.
      async models(provider, { auth }) {
        if (auth?.type !== "oauth" || !auth.access) return provider.models
        try {
          const entries = await catalogueOf(credentialOf(auth), { force: true })
          if (!entries.length) return provider.models
          return projectModels(entries, provider.models)
        } catch (error) {
          if (error?.signIn === "expired") throw error
          return provider.models
        }
      },
    },

    auth: {
      provider: PROVIDER_ID,
      refreshLead: LEAD_MS,

      // renew exchanges the refresh token. The result is returned to the host,
      // which persists it before the request goes on; a throw leaves the stored
      // credential untouched so a transient failure is retryable.
      async refresh(auth) {
        const credential = credentialOf(auth)
        if (!credential.refreshToken) {
          throw Object.assign(new TraeError("该账号没有续期令牌，请重新登录"), { signIn: "expired" })
        }
        const next = await refreshToken(credential)
        return {
          access: next.accessToken,
          refresh: next.refreshToken || credential.refreshToken,
          expires: next.expiresAt || Date.now() + 7 * 24 * 3600 * 1000,
          authClientId: next.authClientId || credential.authClientId,
          publicKey: credential.publicKey,
          privateKey: credential.privateKey,
        }
      },

      usage: async (getAuth) => {
        const auth = await getAuth()
        if (auth?.type !== "oauth" || !auth.access) return { error: "账号未登录" }
        try {
          const page = await credits(credentialOf(auth))
          const windows = []
          if (page.available != null) {
            windows.push({
              name: "Credits",
              display: `${round(page.available)} credits`,
              balance: round(page.available),
              unit: "credits",
              unlimited: false,
            })
          }
          return {
            plan: page.plan === "credits" ? "个人版 · 积分" : "个人版",
            user: auth.nickname || auth.uid || "",
            windows,
            // The host reads `balance`, not `available`. Supplying both the
            // summary balance and window balance makes zero credits enforceable
            // by its allowance check (cached for five minutes) as well as shown.
            ...(page.available != null ? { balance: page.available } : {}),
          }
        } catch (error) {
          return { error: messageOf(error), ...(error?.signIn ? { signIn: error.signIn } : {}) }
        }
      },

      checkin: async (getAuth) => {
        const auth = await getAuth()
        if (auth?.type !== "oauth" || !auth.access) return { outcome: "failed", message: "账号未登录" }
        try {
          const status = await checkinStatus(credentialOf(auth))
          if (status.checkedIn) return { outcome: "done", message: "今日已签到" }
          const claimed = await checkinClaim(credentialOf(auth))
          if (claimed.ok) {
            return {
              outcome: "claimed",
              credit: String(claimed.credits || status.credits || ""),
              message: claimed.message || "签到成功",
            }
          }
          return { outcome: "failed", message: claimed.message || "签到未成功" }
        } catch (error) {
          return { outcome: "failed", message: messageOf(error) }
        }
      },

      // loader is called per request. Everything Trae-specific about the wire
      // lives here: base URL, headers, and the stream translation.
      loader: async (getAuth) => {
        const auth0 = await getAuth()
        if (!auth0 || auth0.type !== "oauth") return {}
        return {
          baseURL: `${HOSTS.api}/v1`,
          apiKey: "trae", // placeholder; the real token goes on the headers
          async fetch(input, init = {}) {
            const auth = await getAuth()
            if (!auth || auth.type !== "oauth") return errorResponse(401, "账号未登录", "expired")
            const credential = credentialOf(auth)

            const rawBody = init.body ?? (input instanceof Request ? await input.text() : undefined)
            let body
            try {
              body = JSON.parse(typeof rawBody === "string" ? rawBody : "")
            } catch {
              return errorResponse(400, "请求体不是 JSON")
            }
            if (!Array.isArray(body?.messages)) return errorResponse(400, "只支持 chat completions")

            const modelID = String(body.model ?? "")
            let entries
            try {
              entries = await catalogueOf(credential)
            } catch (error) {
              return errorResponse(statusOf(error), messageOf(error), error?.signIn)
            }

            let entry = entryFor(entries, modelID)
            if (!entry) {
              // The catalogue may be stale; reread once before refusing.
              try {
                entries = await catalogueOf(credential, { force: true })
                entry = entryFor(entries, modelID)
              } catch {
                // fall through to the refusal below
              }
            }
            if (!entry) {
              return errorResponse(404, `Trae 当前目录里没有模型 ${modelID}；请刷新模型清单后重选`)
            }

            return forwardWithRoutes({
              credential,
              body,
              entry,
              modelID,
              open: openChat,
              makeResponse: translateStream,
            })
          },
        }
      },

      methods: [
        browserMethod({ enterprise: false }),
        browserMethod({ enterprise: true }),
        {
          type: "api",
          label: "粘贴 Trae 凭据 JSON",
          prompts: [
            {
              type: "text",
              key: "credential",
              message: "凭据 JSON（至少包含 access / refresh；完整凭据还能自动续期）",
              placeholder: '{"access":"...","refresh":"...","expires":0}',
            },
          ],
          async authorize(inputs = {}) {
            let parsed
            try {
              parsed = JSON.parse(String(inputs.credential ?? "").trim())
            } catch {
              return { type: "failed", error: "不是合法的 JSON" }
            }
            const access = String(parsed.access ?? parsed.accessToken ?? parsed.Token ?? "")
            const refresh = String(parsed.refresh ?? parsed.refreshToken ?? parsed.RefreshToken ?? "")
            if (!access && !refresh) return { type: "failed", error: "凭据里没有 access 或 refresh" }
            let verifiedAccess = access
            let verifiedRefresh = refresh
            let verifiedExpires = Number(parsed.expires ?? parsed.expiresAt ?? 0) || 0
            let verifiedClientId = String(parsed.authClientId ?? "")
            const verifiedAuthHost = String(parsed.authHost ?? parsed.host ?? "")
            const verifiedDevice = {
              ...parsed,
              authHost: verifiedAuthHost,
              publicKey: String(parsed.publicKey ?? ""),
              privateKey: String(parsed.privateKey ?? ""),
            }
            let who
            try {
              const next = await refreshToken(credentialOf({ ...verifiedDevice, access: verifiedAccess, refresh: verifiedRefresh, authClientId: verifiedClientId }))
              verifiedAccess = next.accessToken
              verifiedRefresh = next.refreshToken || verifiedRefresh
              verifiedExpires = next.expiresAt || verifiedExpires
              verifiedClientId = next.authClientId || verifiedClientId
              who = await userInfo(credentialOf({ ...verifiedDevice, access: verifiedAccess, refresh: verifiedRefresh }))
            } catch (error) {
              return { type: "failed", error: messageOf(error) }
            }
            return {
              type: "success",
              refresh: verifiedRefresh,
              access: verifiedAccess,
              expires: verifiedExpires,
              uid: who?.uid ?? String(parsed.uid ?? ""),
              nickname: who?.nickname ?? String(parsed.nickname ?? ""),
              machineId: String(parsed.machineId ?? ""),
              deviceId: String(parsed.deviceId ?? ""),
              publicKey: String(parsed.publicKey ?? ""),
              privateKey: String(parsed.privateKey ?? ""),
              authHost: verifiedAuthHost,
              authClientId: verifiedClientId,
            }
          },
        },
      ],
    },
  }
}

/* ───────────────────────── sign-in method ───────────────────────── */

// browserMethod builds one browser sign-in method. The consumer site and the
// enterprise console differ only in where the browser is sent and in what the
// page hands back; both are normalised into a credential here.
//
// The three callback shapes that exist in practice, in the order they are
// tried:
//   1. the enterprise console sends userJwt already carrying Token + RefreshToken
//   2. either page may send a refreshToken directly
//   3. the consumer page sends an authCode, exchanged for a token
function browserMethod({ enterprise }) {
  return {
    type: "oauth",
    label: enterprise ? "登录 Trae 企业版（企业控制台授权）" : "登录 Trae CN（浏览器授权）",
    prompts: [],
    async authorize() {
      // The installed client is the IDE (packageType TRAE_CN), so its variant is
      // the one that signs in: auth_from=trae. A solo request would be treated as
      // the retired TraeWork product and refused after a successful Doubao login.
      const flow = await signIn({ enterprise, variant: "ide" })
      return {
        url: flow.url,
        instructions: enterprise
          ? "在企业控制台用你的企业邮箱 / 飞书 / 公司 SSO 完成授权，完成后会自动收下账号。"
          : "在浏览器里完成 Trae CN 授权，完成后会自动收下账号。",
        method: "auto",
        async callback() {
          try {
            const callback = await flow.done
            const state = flow.state
            const withinDeadline = async (promise) => {
              let timer
              try {
                return await Promise.race([
                  promise,
                  new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new TraeError("登录认证超时：已收到浏览器回调，但换证或账号校验未完成，请重试")), Math.max(1, flow.deadline - Date.now()))
                  }),
                ])
              } finally {
                clearTimeout(timer)
              }
            }

            let access = callback.accessToken
            let refresh = callback.refreshToken
            let expires = callback.expiresAt
            let authClientId = callback.clientId

            if (!access && !refresh && callback.authCode) {
              const next = await withinDeadline(exchangeAuthCode(state, callback.authCode))
              access = next.accessToken
              refresh = next.refreshToken
              expires = next.expiresAt
              authClientId = next.authClientId || authClientId
            }

            // A web token is only the initial authorization. Bind it once to
            // this installation before using the models; an authCode above is
            // exchanged first, so it takes the same single binding exchange.
            // The enterprise console already issued its token for the seat.
            // Do not immediately exchange that token as a consumer IDE token;
            // only a refresh-only callback needs an exchange at sign-in.
            if (refresh && (!access || !enterprise)) {
              const next = await withinDeadline(refreshToken({
                accessToken: access,
                refreshToken: refresh,
                authClientId,
                authHost: callback.authHost,
                machineId: state.machineId,
                deviceId: state.deviceId,
                publicKey: state.publicKey,
                privateKey: state.privateKey,
              }))
              access = next.accessToken
              refresh = next.refreshToken || refresh
              expires = next.expiresAt || expires
              authClientId = next.authClientId || authClientId
            }
            if (!access && !refresh) return { type: "failed", error: "回调里没有授权码也没有令牌" }

            // Identity is a reading, not a gate: a GetUserInfo failure must not
            // throw away an authorization that already succeeded. The callback's
            // own echo fills the gap.
            // The identity call also verifies that the token really belongs to
            // a personal/enterprise Trae account. A transient network failure
            // may fall back to callback identity, but an upstream rejection or
            // malformed success must fail the login instead of leaving the UI
            // waiting on an unusable account.
            let who = null
            try {
              who = await withinDeadline(userInfo(credentialOf({ access, refresh, authHost: callback.authHost })))
            } catch (error) {
              if (error instanceof TraeError) throw error
              if (!callback.uid && !callback.nickname) {
                return { type: "failed", error: `浏览器授权已收到，但账号校验暂时不可用：${messageOf(error)}` }
              }
            }
            return {
              type: "success",
              refresh,
              access,
              expires: expires || Date.now() + 7 * 24 * 3600 * 1000,
              uid: who?.uid ?? callback.uid ?? "",
              nickname: who?.nickname ?? callback.nickname ?? "",
              avatar: who?.avatar ?? callback.avatar ?? "",
              machineId: state.machineId,
              deviceId: state.deviceId,
              publicKey: state.publicKey,
              privateKey: state.privateKey,
              authClientId: authClientId ?? "",
              realm: enterprise ? "enterprise" : "consumer",
              accountType: enterprise ? "enterprise" : "personal",
              modelHost: callback.modelHost || callback.loginHost || (enterprise ? ENTERPRISE_MODEL_HOST : ""),
              host: callback.modelHost || callback.loginHost || (enterprise ? ENTERPRISE_MODEL_HOST : ""),
              apiHost: callback.modelHost || callback.loginHost || (enterprise ? ENTERPRISE_MODEL_HOST : ""),
              authHost: callback.authHost || (enterprise ? ENTERPRISE_MODEL_HOST : ""),
              accountScope: callback.accountScope,
              enterprise: Boolean(enterprise),
            }
          } catch (error) {
            return { type: "failed", error: messageOf(error) }
          }
        },
      }
    },
  }
}

/* ───────────────────────── response helpers ───────────────────────── */

function statusOf(error) {
  if (error instanceof TraeError && error.status) return error.status
  return error?.signIn === "expired" ? 401 : 502
}

function messageOf(error) {
  return String(error?.message ?? error)
}

function round(value) {
  return Math.round(Number(value) * 100) / 100
}

function trim(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim()
  return flat.length > 240 ? `${flat.slice(0, 240)}…` : flat
}

// translateStream wraps Trae's SSE body in an OpenAI-compatible stream.
//
// Trae reports business failures inside a 200 body, so the translation also
// watches for event:error and turns it into a readable failure on the stream
// rather than letting the caller see an empty success.
function translateStream(upstream, { id, model }) {
  const translator = createTranslator({ id, model })
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""

  const body = new ReadableStream({
    async start(controller) {
      const reader = upstream.body.getReader()
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          // Only complete SSE blocks are translated; a partial block waits.
          let cut
          while ((cut = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, cut + 2)
            buffer = buffer.slice(cut + 2)
            for (const frame of translator.feed(block)) controller.enqueue(encoder.encode(frame))
            if (translator.state.error) throw translator.state.error
          }
        }
        if (buffer.trim()) {
          for (const frame of translator.feed(buffer)) controller.enqueue(encoder.encode(frame))
        }
        if (translator.state.error) throw translator.state.error
        for (const frame of translator.finishFrames()) controller.enqueue(encoder.encode(frame))
      } catch (error) {
        // Surface a business failure as an SSE error frame, then end cleanly:
        // throwing here would abort the response with no explanation.
        const payload = { error: { message: messageOf(error), type: "trae_error", code: error?.code } }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
        controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      } finally {
        try {
          controller.close()
        } catch {
          // already closed
        }
      }
    },
    cancel(reason) {
      return upstream.body?.cancel?.(reason)
    },
  })

  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  })
}

const _internal = {
  SEED_MODELS,
  FUNCTIONS,
  APP_ID,
  versions,
  entryFor,
  credentialOf,
  traeMessages,
  chatBody,
  collect,
}
void _internal
