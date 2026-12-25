// trae.mjs — the Trae CN side: sign-in, renewal, catalogue, chat, credits.
//
// Everything here was checked against the live upstream with a real account
// (see README for the probe results). The parts that are easy to get wrong,
// and therefore the parts worth reading before changing anything:
//
//   * The refresh token ROTATES on every exchange. A request that succeeds
//     but is not saved loses the account, because the old token is already
//     dead server-side. So renewal saves before returning, and a failed
//     renewal never overwrites the stored credential.
//   * tools[].function.parameters must be a JSON STRING, not an object.
//     Trae answers 4001 "cannot unmarshal object into Go struct field
//     FunctionDefinition.tools.function.parameters of type string" otherwise.
//   * The catalogue is per-function. A model listed by one function only is
//     reachable through that function only, and its config_name is what the
//     chat is asked for — not the display name.
//   * Two version pairs exist and they are different strings; see version.mjs.

import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { describeCode, isSignInCode, TraeError } from "./stream.mjs"
import { resolveVersions } from "./version.mjs"

export const HOSTS = {
  web: "https://www.trae.cn", // the authorization page
  auth: "https://api.trae.cn", // tokens, account, credits, check-in
  api: "https://trae-api-cn.mchost.guru", // the models
}

export const PATHS = {
  guidance: "/cloudide/api/v3/trae/GetLoginGuidance",
  userInfo: "/cloudide/api/v3/trae/GetUserInfo",
  exchangeToken: "/trae/api/v3/oauth/ExchangeToken",
  batchModels: "/api/ide/v1/batch_get_detail_param",
  models: "/api/ide/v1/get_detail_param",
  chat: "/api/agent/v3/llm_utils_chat",
  usage: "/trae/api/v2/pay/ide_user_ent_usage",
  checkinStatus: "/trae/api/v2/ug/checkin_credits/status",
  checkinClaim: "/trae/api/v2/ug/checkin_credits/claim",
}

export const APP_ID = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8"
export const CLIENT_ID = "ono9krqynydwx5" // the IDE application (authConfig.TRAE.stable)
export const SOLO_CLIENT_ID = "en1oxy7wnw8j9n" // the SOLO application; TraeWork-era only
export const CALLBACK_PATH = "/authorize" // the only path the auth page accepts

// The two product families Trae CN has, and the four values that differ between
// them. `ide` is what the installed client is (packageType TRAE_CN): the web
// bundle maps auth_from "solo" to the retired TraeWork product, so a sign-in
// naming solo authorizes fine and is then refused with an upgrade notice.
export const VARIANTS = {
  ide: {
    authFrom: "trae",
    clientId: CLIENT_ID,
    platform: "IDE_PC",
    hideSaasLogin: false,
  },
  solo: {
    authFrom: "solo",
    clientId: SOLO_CLIENT_ID,
    platform: "SOLO_PC",
    hideSaasLogin: true,
  },
}

// The enterprise console. A seat that signs in with its TRAE enterprise email,
// the console's Doubao/Feishu tab, or the tenant's SSO has to START there:
// since late 2026 www.trae.cn sends a signed-out browser straight to
// accounts.doubao.com with no way to reach an enterprise account at all.
// The console's page takes the same query and the same callback, and calls
// back with userJwt / userInfo / refreshToken / host instead of an authCode.
export const ENTERPRISE_HOST = "https://console.enterprise.trae.cn"
export const ENTERPRISE_MODEL_HOST = "https://console.enterprise.trae.cn"

export function modelHostOf(credential = {}) {
  const named = normalizeHost(credential.modelHost || credential.host || credential.apiHost)
  if (named && isModelHost(named, credential.realm)) return named
  if (credential.realm === "enterprise" || credential.accountType === "enterprise" || credential.enterprise === true || tokenScope(credential.accessToken) === "saas") return ENTERPRISE_MODEL_HOST
  return HOSTS.api
}

function tokenScope(token) {
  try {
    const payload = String(token ?? "").split(".")[1]
    if (!payload) return ""
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    return String(claims?.data?.scope ?? claims?.scope ?? "")
  } catch { return "" }
}

function normalizeHost(value) {
  const text = String(value ?? "").trim()
  if (!text) return ""
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`)
    if (!/^https?:$/.test(url.protocol)) return ""
    return url.origin
  } catch { return "" }
}

function authHostOf(credential) {
  const named = normalizeHost(credential?.authHost)
  if (named) {
    try {
      const hostname = new URL(named).hostname.toLowerCase()
      if (hostname === "trae.cn" || hostname.endsWith(".trae.cn")) return named
    } catch { /* fall through to the standard host */ }
  }
  return HOSTS.auth
}

function isModelHost(host, realm) {
  try {
    const hostname = new URL(host).hostname.toLowerCase()
    if (hostname === "console.enterprise.trae.cn") return true
    if (/(^|\.)mchost\.guru$/i.test(hostname) || /^trae-api-/i.test(hostname)) return true
    if (realm === "enterprise" && /\.trae\.cn$/i.test(hostname) && !/^(www|api|grow[^.]*)\./i.test(hostname)) return true
    return false
  } catch { return false }
}

// Every chat function Trae CN serves. The catalogue is the union of these;
// which one a model is asked through is remembered with the model.
export const FUNCTIONS = ["chat_v3", "solo_work_lite", "solo_agent", "solo_agent_lite", "solo_coder"]

const versions = resolveVersions()

/* ───────────────────────────── HTTP ───────────────────────────── */

const RETRYABLE = ["ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]

function errorCode(error) {
  if (!error) return ""
  if (error.code) return String(error.code)
  if (error.cause?.code) return String(error.cause.code)
  return ""
}

function retryable(error) {
  const code = errorCode(error)
  if (code && RETRYABLE.includes(code)) return true
  const text = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`
  return /socket disconnected|TLS connection|ECONNRESET|timeout|fetch failed/i.test(text)
}

// request wraps fetch with a timeout and bounded retries. Trae's hosts reset
// idle TLS connections often enough that a single attempt loses real requests.
async function request(url, init = {}, { timeout = 60000, attempts = 3 } = {}) {
  let last
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) })
    } catch (error) {
      last = error
      if (!retryable(error) || i === attempts - 1) break
      await new Promise((r) => setTimeout(r, 300 * 2 ** i))
    }
  }
  throw new TraeError(`请求 ${new URL(url).hostname} 失败：${last?.message ?? last}`)
}

function jsonHeaders(credential, extra) {
  const token = credential?.accessToken ?? ""
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "TraeClient/TTNet",
  }
  if (token) {
    headers.authorization = `Cloud-IDE-JWT ${token}`
    headers["x-cloudide-token"] = token
    headers["x-ide-token"] = token
  }
  if (extra) Object.assign(headers, extra)
  return headers
}

// identityHeaders are the ones that tell Trae *who* is asking, beside the
// token. An empty value must be omitted: Trae reads an empty header as a
// different identity rather than as absent.
function identityHeaders(credential, { stream = false } = {}) {
  const headers = jsonHeaders(credential, {
    accept: stream ? "text/event-stream" : "application/json",
    "x-app-id": APP_ID,
    "x-app-version": versions.clientVersion,
    "x-app-version-code": versions.clientVersionCode,
    "x-ide-version": versions.clientVersion,
    "x-ide-version-code": versions.clientVersionCode,
    "x-ide-version-type": "stable",
    "x-device-type": "windows",
    "x-os-version": "Windows 11 Pro",
    "x-device-brand": "83DG",
    "x-request-id": randomUUID(),
    "x-trae-request-id": randomUUID(),
    "x-plugin-channel": "icube-ai",
    "request-traffic-type": "prod",
  })
  if (credential?.uid) headers["x-uid"] = credential.uid
  if (credential?.machineId) headers["x-machine-id"] = credential.machineId
  if (credential?.deviceId) headers["x-device-id"] = credential.deviceId
  return headers
}

async function postJson(url, body, headers, options) {
  const res = await request(url, { method: "POST", headers, body: JSON.stringify(body ?? {}) }, options)
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { status: res.status, headers: res.headers, text, json }
}

/* ───────────────────────────── sign-in ───────────────────────────── */

function pkce() {
  const verifier = randomBytes(48).toString("base64url")
  const challenge = createHash("sha256").update(verifier).digest("base64url")
  return { verifier, challenge }
}

// The auth page hard-checks the callback shape as
// ^http://127.0.0.1:<port>/authorize$ and renders "登录失败" before any UI if
// it does not match. So the port must be the one actually listening.
//
// The parameter set below is copied from the IDE's own buildLoginUrl
// (out/main.js, class Xpe). Getting any of these wrong is not cosmetic:
//
//   auth_from=solo            The web bundle maps products as
//                             { trae: "TraeCode", solo: "TraeWork" }, and
//                             TraeWork is retired ("已升级为全新的 TRAE"). A
//                             sign-in that names solo completes at Doubao and is
//                             then refused with that upgrade notice. The
//                             installed IDE names "trae"; so does this.
//   client_id                 ono9krqynydwx5 (authConfig.TRAE.stable) for the
//                             IDE. en1oxy7wnw8j9n is the SOLO application and
//                             only belongs on a solo request.
//   plugin_version            tronBuildVersion (2.3.108162), not a made-up one.
//   code_challenge + method   PKCE is carried in the URL. Without it the code
//                             that comes back is not bound to our verifier.
//   loginScope /doubao_passport
//                             "toc" + doubao_passport=1 for a consumer seat,
//                             "tob" for an enterprise one.
//   hide_saas_login           only ever sent for a solo request.
export function authorizationUrl({ port, state, enterprise = false }) {
  const variant = VARIANTS[state.variant] ?? VARIANTS.ide
  const q = new URLSearchParams({
    login_version: "1",
    auth_from: variant.authFrom,
    login_channel: "native_ide",
    plugin_version: versions.pluginVersion,
    auth_type: "local",
    client_id: variant.clientId,
    redirect: "0",
    login_trace_id: state.trace,
    auth_callback_url: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
    machine_id: state.machineId,
    device_id: state.deviceId,
    x_device_id: state.deviceId,
    x_machine_id: state.machineId,
    x_device_brand: "ASUS TUF Gaming A15",
    x_device_type: "windows",
    x_os_version: "Windows 10 Pro",
    x_env: "",
    x_app_version: versions.ideVersion,
    x_app_type: "stable",
    code_challenge: state.challenge,
    code_challenge_method: "S256",
  })
  if (variant.hideSaasLogin) q.set("hide_saas_login", "true")
  // The IDE sends these for a consumer seat; the console wants the tob form.
  if (enterprise) {
    q.set("loginScope", "tob")
  } else {
    q.set("doubao_passport", "1")
    q.set("loginScope", "toc")
  }
  return `${enterprise ? ENTERPRISE_HOST : HOSTS.web}/authorization?${q}`
}

// loginState is one in-flight sign-in: the PKCE pair, the device identity the
// callback will be bound to, the product variant, and the trace id.
export function loginState({ variant = "ide" } = {}) {
  const { verifier, challenge } = pkce()
  const deviceKey = createDeviceKey()
  return {
    verifier,
    challenge,
    ...deviceKey,
    variant: VARIANTS[variant] ? variant : "ide",
    trace: randomUUID(),
    // Generate a fresh, per-installation identity. Never copy an installed
    // IDE's identity or an account from another computer: the same tuple is
    // persisted in the credential and reused by every later exchange/chat.
    machineId: randomBytes(32).toString("hex"),
    deviceId: randomDigits(15),
  }
}

// Trae persists this key pair against the registered device id. Keeping it in
// the account credential is equally important: a refresh with a different
// public key would be a different, unregistered device, not a key rotation.
export function createDeviceKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  })
  return { publicKey, privateKey }
}

// The IDE signs the refresh grant, not the authorization-code grant. Its
// canonical payload is six LF-separated fields; the EC signature is the
// ASN.1/DER form returned by node:crypto (not a raw R||S signature).
export function deviceProof(clientId, refreshToken, privateKey, { timestamp = Math.floor(Date.now() / 1000), nonce = randomBytes(16).toString("hex") } = {}) {
  if (!privateKey) throw new TraeError("该账号缺少设备签名密钥，请重新登录以绑定新设备", { signIn: "expired" })
  const payload = ["POST", PATHS.exchangeToken, clientId, refreshToken, String(timestamp), nonce].join("\n")
  return { Signature: sign("sha256", Buffer.from(payload), privateKey).toString("base64"), Timestamp: timestamp, Nonce: nonce }
}

function randomDigits(n) {
  const bytes = randomBytes(n)
  let out = ""
  for (const [index, b] of bytes.entries()) out += String(index === 0 ? 1 + (b % 9) : b % 10)
  return out
}

function deviceInfo(state) {
  const variant = VARIANTS[state.variant] ?? VARIANTS.ide
  return {
    DeviceID: state.deviceId,
    MachineID: state.machineId,
    // Must agree with auth_from: an IDE sign-in that reports SOLO_PC (or the
    // reverse) is a device the token is not bound to.
    PlatformCode: variant.platform,
    DeviceType: "PC",
    DeviceName: "DESKTOP-CPASOLO",
    DeviceModel: "83DG",
    ClientVersion: versions.ideVersion,
    // An empty DevicePublicKey is refused as a device-binding rejection, so a
    // key is generated per sign-in and kept with the credential.
    DevicePublicKey: state.publicKey ?? "",
    DeviceBrand: "Microsoft",
    DeviceCPU: "",
    OSInfo: "windows",
    OSVersion: "Windows 11 Pro",
  }
}

// parseCallback reads the query the auth page sends back. The key names are
// upstream history: the same field is spelled several ways.
//
// Two page families call back here and they carry different material:
//   consumer (www.trae.cn)          authCode, or a refreshToken
//   enterprise (console.enterprise) userJwt (a JSON blob with Token /
//                                   RefreshToken / ClientID / TokenExpireAt),
//                                   userInfo, refreshToken, host
// So a userJwt is unpacked here into the same token fields; a caller then
// never has to know which page it came from.
export function parseCallback(query) {
  const pairs = callbackPairs(query)
  const pick = (...keys) => {
    for (const key of keys) {
      const value = pairs.get(key)
      if (value) return value
    }
    return ""
  }
  const error = pick("error", "error_code", "err", "errorCode")

  // The enterprise console hands the token over as JSON in `userJwt`.
  const jwt = jsonOf(pick("userJwt", "user_jwt", "UserJWT"))
  const info = jsonOf(pick("userInfo", "user_info", "UserInfo"))
  const codeInfo = jsonOf(pick("authCodeInfo", "auth_code_info"))
  const credential = jsonOf(pick("credential"))

  const accessToken = firstOf(jwt, ["Token", "token", "AccessToken", "accessToken"])
  const jwtRefresh = firstOf(jwt, ["RefreshToken", "refreshToken", "refresh_token"])

  return {
    error: error ? `Trae 授权回调报告失败：${error}` : "",
    authCode: firstOf(codeInfo, ["AuthCode", "authCode", "auth_code"]) || pick("authCode", "auth_code", "AuthCode", "authorization_code", "code"),
    refreshToken: jwtRefresh || firstOf(credential, ["refreshToken", "refresh_token", "RefreshToken"]) || pick("refreshToken", "refresh_token", "RefreshToken", "refresh-token"),
    // Only the enterprise page gives an access token directly; the consumer
    // page gives a code and the token is exchanged afterwards.
    accessToken,
    expiresAt: normalizeExpiry(
      ["TokenExpireAt", "tokenExpireAt", "ExpiresAt", "expiresAt"]
        .map((key) => timestamp(jwt?.[key]))
        .find((v) => v > 0) ?? 0
    ),
    clientId: firstOf(jwt, ["ClientID", "clientId", "client_id"]) || pick("clientId", "client_id"),
    uid: String(info?.UserID ?? info?.userId ?? pick("userId", "user_id") ?? ""),
    nickname: String(info?.ScreenName ?? info?.screenName ?? info?.Nickname ?? ""),
    avatar: String(info?.AvatarUrl ?? info?.avatarUrl ?? ""),
    accountScope: String(info?.account?.scope ?? info?.account?.loginScope ?? info?.scope ?? info?.loginScope ?? ""),
    loginHost: firstOf(credential, ["host", "loginHost", "consoleHost"]) || firstOf(info, ["Host", "host", "ConsoleHost", "consoleHost"]) || pick("loginHost", "login_host", "LoginHost", "host", "consoleHost"),
    modelHost: firstOf(credential, ["host", "apiHost", "modelHost", "consoleHost"]) || firstOf(info, ["Host", "host", "ApiHost", "apiHost", "ConsoleHost", "consoleHost"]) || pick("host", "Host", "apiHost", "ApiHost", "modelHost", "ModelHost", "consoleHost"),
    authHost: firstOf(info, ["AuthHost", "authHost", "auth_host"]) || pick("authHost", "auth_host", "AuthHost"),
  }
}

// Recent authorization pages sometimes wrap the real callback in `url=...`.
// The Agent2API manual-callback relay uses that form as well. Unwrap only
// loopback HTTP callbacks; an arbitrary remote URL must not become a source
// of credentials. The IDE also double-decodes the outer query and accepts an
// authCodeInfo JSON envelope, so tolerate that legacy encoding without ever
// decoding an individual token twice (a token may legitimately contain "%").
function callbackPairs(query) {
  const pairs = new Map()
  const visit = (text, nested = false) => {
    const source = String(text ?? "").replace(/^\?/, "")
    let params
    try {
      params = new URLSearchParams(source)
    } catch {
      return
    }
    for (const [key, value] of params) if (!pairs.has(key)) pairs.set(key, value)
    if (nested) return

    // The IDE first runs decodeURIComponent over the entire callback and
    // retries querystring parsing when userInfo is not valid JSON. Reproduce
    // that bounded fallback only for an encoded outer envelope: never run it
    // on a normal callback, where it could double-decode token contents.
    if (!hasCallbackMaterial(pairs) && /%(25)?(26|3D)/i.test(source)) {
      try {
        const decoded = decodeURIComponent(source)
        if (decoded !== source) {
          const outer = new URLSearchParams(decoded)
          const extra = new Map()
          for (const [key, value] of outer) extra.set(key, value)
          if (hasCallbackMaterial(extra)) for (const [key, value] of extra) pairs.set(key, value)
        }
      } catch {
        // A stray percent escape is ignored just as it is by URLSearchParams.
      }
    }

    // The consumer callback historically contained userInfo=...%26authCodeInfo
    // =... inside an already encoded outer value. URLSearchParams decodes the
    // outer value for us; inspect its inner query only when no direct code or
    // token was supplied, so a malformed unrelated field cannot hide a valid
    // top-level credential.
    if (!hasCallbackMaterial(pairs)) {
      for (const [key, value] of [...pairs]) {
        if (!["userInfo", "user_info", "UserInfo"].includes(key)) continue
        if (!value.includes("=") || !value.includes("authCode")) continue
        const inner = value.slice(value.indexOf("?") + 1)
        const decoded = jsonOf(inner)
        if (decoded) continue
        visit(inner, true)
      }
    }

    for (const key of ["url", "callback", "callback_url", "redirect_url"]) {
      const value = pairs.get(key)
      if (!value) continue
      let target
      try {
        target = new URL(value)
      } catch {
        continue
      }
      if (target.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)) continue
      if (target.pathname !== CALLBACK_PATH) continue
      visit(target.search.slice(1), true)
      break
    }
  }
  visit(query)
  return pairs
}

function hasCallbackMaterial(pairs) {
  return ["authCode", "auth_code", "AuthCode", "authCodeInfo", "code", "refreshToken", "refresh_token", "RefreshToken", "userJwt", "user_jwt", "UserJWT", "credential"]
    .some((key) => Boolean(pairs.get(key)))
}

function jsonOf(text) {
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}

function firstOf(object, keys) {
  if (!object) return ""
  for (const key of keys) {
    const value = object[key]
    if (typeof value === "string" && value) return value
  }
  return ""
}

// exchangeAuthCode turns an authorization code into a credential.
//
// The ClientSecret is sent empty and the UserID omitted: the client is a public
// PKCE client, and a "-" here is accepted but pointless. The ClientID must be
// the one the authorization URL named, or the code is not recognised.
export async function exchangeAuthCode(state, authCode) {
  const variant = VARIANTS[state.variant] ?? VARIANTS.ide
  const body = {
    ClientID: variant.clientId,
    ClientSecret: "",
    AuthCode: authCode,
    CodeVerifier: state.verifier,
    DeviceInfo: { ...deviceInfo(state), DevicePublicKey: state.publicKey ?? "" },
    IDEVersion: versions.ideVersion,
  }
  const urls = [`${HOSTS.auth}${PATHS.exchangeToken}`]
  const errors = []
  for (const url of urls) {
    const res = await postJson(url, body, {
      "content-type": "application/json",
      "x-cloudide-token": "",
      "user-agent": `Trae/${versions.ideVersion}`,
    }, { timeout: 15000 })
    if (res.status >= 400) {
      const code = Number(codeOf(res))
      const error = new TraeError(`Trae 换证失败：${describeCode(code) ?? `HTTP ${res.status} ${trim(res.text)}`}`, {
        code: Number.isFinite(code) ? code : undefined,
        signIn: isSignInCode(code) || [401, 403].includes(res.status) ? "expired" : undefined,
      })
      // The authorization code was refused; another network attempt cannot
      // repair it. Return the actual cause so the host stops showing "认证中".
      if ([400, 401, 403, 404].includes(res.status)) throw error
      errors.push(error.message)
      continue
    }
    const parsed = parseTokens(res.json)
    if (parsed) return { ...parsed, raw: res.json }
    errors.push(`${url} => 响应里没有访问令牌`)
  }
  throw new TraeError(`Trae 换证失败：${errors.join("；")}`)
}

// refresh exchanges a refresh token for a new pair. The refresh token rotates:
// the caller MUST persist the result before using the new access token.
//
// Two ClientIDs are in circulation. A refresh token remembers which OAuth
// application minted it, and Trae answers a mismatched pair with
// 10101 "refresh token is not matched to the client" — a token that is real but
// not ours to claim under that id. So the recorded id is tried first, then the
// other known one, and only that specific refusal triggers the second attempt.
// A 401 (21101 "refresh token is invalid") means the credential is dead and
// another id would just be one more pointless request.
export async function refreshToken(credential) {
  if (!credential?.refreshToken) {
    throw new TraeError("该账号没有续期令牌，请重新登录", { signIn: "expired" })
  }
  const candidates = []
  for (const id of [credential.authClientId, CLIENT_ID, SOLO_CLIENT_ID]) {
    const clientId = String(id ?? "").trim()
    if (clientId && !candidates.includes(clientId)) candidates.push(clientId)
  }

  let last = null
  for (const clientId of candidates) {
    const info = deviceInfo({ ...credential, variant: credential.variant || "ide" })
    const res = await postJson(
      `${authHostOf(credential)}${PATHS.exchangeToken}`,
      {
        ClientID: clientId,
        ClientSecret: "",
        RefreshToken: credential.refreshToken,
        DeviceInfo: info,
        DeviceProof: deviceProof(clientId, credential.refreshToken, credential.privateKey),
        IDEVersion: versions.ideVersion,
      },
      {
        "content-type": "application/json",
        "x-cloudide-token": "",
        "user-agent": `Trae/${versions.ideVersion}`,
        // The official client presents the old access token while refreshing.
        ...(credential.accessToken ? { "x-cloudide-token": credential.accessToken } : {}),
      },
      { timeout: 15000 }
    )
    if (res.status < 400) {
      const parsed = parseTokens(res.json)
      if (!parsed) throw new TraeError("Trae 续期响应里没有访问令牌（旧凭据保留未覆盖）")
      return { ...parsed, authClientId: parsed.authClientId || clientId }
    }
    const code = Number(codeOf(res))
    last = { code, status: res.status, body: res.text }
    // Only an attribution refusal is worth another ClientID.
    const mismatched = res.status === 400 && /10101|not matched to the client/i.test(res.text)
    if (!mismatched) break
  }

  const code = last?.code
  throw new TraeError(
    `Trae 续期失败：${describeCode(code) ?? `HTTP ${last?.status ?? "?"} ${trim(last?.body ?? "")}`}`,
    {
      code: Number.isFinite(code) ? code : undefined,
      signIn: isSignInCode(code) ? "expired" : undefined,
    }
  )
}

function codeOf(res) {
  return res?.json?.ResponseMetadata?.Error?.Code ?? null
}

function trim(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim()
  return flat.length > 180 ? `${flat.slice(0, 180)}…` : flat
}

// parseTokens reads the token trio out of an ExchangeToken reply. The expiry
// arrives as a number, a float, or a STRING depending on the build, so all
// three are accepted; a string read as 0 silently breaks the refresh schedule.
function parseTokens(json) {
  const result = json?.Result ?? json?.result
  if (!result || typeof result !== "object") return null
  const accessToken = firstString(result, ["Token", "token", "AccessToken", "accessToken"])
  if (!accessToken) return null
  const refresh = firstString(result, ["RefreshToken", "refreshToken", "refresh_token"])
  const expires = ["TokenExpireAt", "tokenExpireAt", "ExpiresAt", "expiresAt"]
    .map((key) => timestamp(result[key]))
    .find((v) => v > 0) ?? 0
  return {
    accessToken,
    refreshToken: refresh,
    expiresAt: normalizeExpiry(expires),
    authClientId: firstString(result, ["ClientID", "clientId", "client_id"]),
  }
}

function firstString(object, keys) {
  for (const key of keys) {
    const value = object[key]
    if (typeof value === "string" && value) return value
  }
  return ""
}

function timestamp(value) {
  if (typeof value === "number") return Math.trunc(value)
  if (typeof value === "string" && value.trim()) {
    const n = Number(value)
    return Number.isFinite(n) ? Math.trunc(n) : 0
  }
  return 0
}

function normalizeExpiry(value) {
  if (value <= 0) return 0
  return value < 100_000_000_000 ? value * 1000 : value
}

// userInfo reads the account's identity. It is a reading, not a gate: a
// network failure here must not lose an authorization that already succeeded.
// A rejected credential or malformed success response, however, must not be
// silently converted into an anonymous but apparently valid account.
export async function userInfo(credential) {
  if (!credential?.accessToken) return null
  const res = await postJson(
    `${authHostOf(credential)}${PATHS.userInfo}`,
    { ReqSource: "IDE", IDEVersion: versions.ideVersion, GetUIDFusionInfo: true },
    { "content-type": "application/json", "x-cloudide-token": credential.accessToken },
    { timeout: 15000 }
  )
  if (res.status >= 400) {
    const code = Number(codeOf(res))
    throw new TraeError(`Trae 登录凭据校验失败：${describeCode(code) ?? `HTTP ${res.status} ${trim(res.text)}`}`, {
      code: Number.isFinite(code) ? code : undefined,
      signIn: isSignInCode(code) || [401, 403].includes(res.status) ? "expired" : undefined,
    })
  }
  const result = res.json?.Result
  if (!result || typeof result !== "object") throw new TraeError("Trae 登录凭据校验失败：响应里没有用户信息")
  return {
    uid: String(result.UserID ?? result.userId ?? result.UID ?? ""),
    nickname: String(result.ScreenName ?? result.Nickname ?? result.Name ?? ""),
    avatar: String(result.AvatarUrl ?? ""),
    email: String(result.NonPlainTextEmail ?? result.Email ?? ""),
    region: String(result.AIRegion ?? ""),
  }
}

/* ───────────────────────────── catalogue ───────────────────────────── */

// Chat entries are only user-facing models that can be called through Trae's
// chat gateway. Its catalogue also carries internal helper routes
// (summary/fast_apply), hidden agent subroutes, custom_model_* placeholders
// configured inside the local IDE, and enterprise-specific endpoints. These
// must not be presented as generic OpenAI chat models.
export function isChatEntry(entry) {
  const config = String(entry?.config_name ?? "")
  if (!config) return false
  if (entry.config_switch === false || entry.status === false) return false
  if (entry.usage && entry.usage !== "chat_completion") return false
  if (Number(entry.config_source) === 2) return false // enterprise endpoint routing is not yet implemented
  if (/^custom_model/i.test(config)) return false
  if (entry.is_custom_model === true || entry.display_config?.is_custom_model === true) return false
  // Unlike Trae Global, Trae CN's IDE does not hide every entry carrying this
  // flag; several real user-facing models (including DeepSeek V4) set it true.
  // The CN picker exposes them, so do not filter by this flag here.
  return true
}

const detailList = (entry) => Array.isArray(entry?.model_detail_list) ? entry.model_detail_list : []
const devDetail = (entry) => detailList(entry).find((d) => /__dev$/.test(String(d?.model_name ?? ""))) ?? null
const maxDetail = (entry) => detailList(entry).find((d) => /__max$/.test(String(d?.model_name ?? ""))) ?? null
const contextOf = (entry, field) => Number(entry?.context_window_tokens?.[field]) || 0
const reasoningLevelsOf = (entry) => {
  const opts = entry?.reasoning_effort_config?.options
  return Array.isArray(opts) ? opts.filter((v) => typeof v === "string") : []
}

// A model may appear in several functions, each with a different model_name.
// Keep the full route set and use a preference score only for the first try;
// the caller may fall through to sibling functions on a model-specific refusal.
export function selectRoutes(records, allRecords = records) {
  const names = new Map()
  for (const r of records) names.set(r.name, (names.get(r.name) ?? 0) + 1)
  const top = Math.max(0, ...names.values())
  const winners = [...names].filter(([, count]) => count === top).map(([name]) => name)
  const agreed = winners.length === 1 ? winners[0] : ""
  const misnamed = (r) => allRecords.some((other) => other.function === r.function && other.id !== r.id && other.name === r.name)
  const score = (r) => (r.hasDev ? 4 : 0) + (misnamed(r) ? 0 : 2) + (r.name === agreed ? 1 : 0) + (r.reasoningLevels.length ? 1 : 0)
  return records.map((r) => ({ ...r, score: score(r) })).sort((a, b) => b.score - a.score)
}

function routeOf(fn, entry, detail, name, advertised, isMax = false) {
  return {
    id: String(entry.config_name), advertised, function: fn,
    modelName: String(detail?.model_name ?? ""),
    maxTokens: Number(detail?.max_tokens) || 0,
    context: contextOf(entry, isMax ? "max" : "dev") || Number(detail?.prompt_max_tokens) || 0,
    name, images: imagesOf(entry, detail),
    reasoning: reasoningLevelsOf(entry).length > 0 || reasoningOf(entry, detail),
    reasoningLevels: reasoningLevelsOf(entry), toolCall: true,
    hasDev: Boolean(devDetail(entry)), raw: entry,
  }
}

export async function models(credential) {
  const res = await postJson(
    `${modelHostOf(credential)}${PATHS.batchModels}`,
    {
      functions: FUNCTIONS,
      agent_type: "",
      current_config_info: { config_name: "", is_custom_model: false },
      mode_type: 0,
      access_type: 0,
      ab_force_vids: "",
      ab_autotest_advanced_mode: 0,
      show_custom_model: true,
    },
    identityHeaders(credential)
  )
  if (res.status >= 400) {
    const code = Number(codeOf(res))
    throw new TraeError(`Trae 模型清单读取失败：${describeCode(code) ?? `HTTP ${res.status} ${trim(res.text)}`}`, {
      code: Number.isFinite(code) ? code : undefined,
      signIn: isSignInCode(code) ? "expired" : undefined,
    })
  }
  const groups = res.json?.function_configs ?? res.json?.data?.function_configs
  if (!Array.isArray(groups)) throw new TraeError("Trae 模型清单响应里没有 function_configs")

  const allRecords = []
  for (const group of groups) {
    const fn = String(group?.function ?? "")
    if (!FUNCTIONS.includes(fn)) continue
    for (const raw of group.config_info_list ?? []) {
      if (!isChatEntry(raw)) continue
      const id = String(raw.config_name)
      const details = detailList(raw)
      const dev = devDetail(raw) ?? details.find((d) => d?.model_name) ?? null
      allRecords.push(routeOf(fn, raw, dev, displayName(raw) || id, id))
    }
  }

  const byConfig = new Map()
  for (const route of allRecords) {
    const list = byConfig.get(route.id) ?? []
    list.push(route)
    byConfig.set(route.id, list)
  }

  const out = []
  for (const [id, records] of byConfig) {
    const routes = selectRoutes(records, allRecords)
    const { score: _score, hasDev: _hasDev, ...preferred } = routes[0]
    out.push({ ...preferred, advertised: id, routes: routes.map(({ raw, score, hasDev, ...route }) => route) })

    // Max is useful only when Trae says its context window is genuinely larger.
    // Avoid the invalid qwen3.8-max-max alias if the base id already ends in -max.
    if (id.toLowerCase().endsWith("-max")) continue
    const candidates = []
    for (const route of records) {
      const detail = maxDetail(route.raw)
      const maxWindow = contextOf(route.raw, "max")
      const devWindow = contextOf(route.raw, "dev") || route.context
      if (!detail || !(maxWindow > devWindow)) continue
      candidates.push(routeOf(route.function, route.raw, detail, route.name, `${id}-max`, true))
    }
    if (candidates.length) {
      const maxRoutes = selectRoutes(candidates, allRecords)
      const { score: _maxScore, hasDev: _maxHasDev, ...maxRoute } = maxRoutes[0]
      out.push({ ...maxRoute, advertised: `${id}-max`, name: `${maxRoute.name} (Max)`, max: true,
        routes: maxRoutes.map(({ score, hasDev, raw, ...route }) => route) })
    }
  }
  if (!out.length) throw new TraeError("Trae 模型清单没有可用对话模型")
  return out
}

function displayName(entry) {
  return String(entry?.display_config?.display_name ?? entry?.display_name ?? entry?.display_model_name ?? "").trim()
}

function imagesOf(entry, detail) {
  const values = [entry?.multimodal, entry?.display_config?.multimodal, entry?.supports_images, detail?.multimodal, detail?.supports_images]
  if (values.some((v) => v === true)) return true
  if (values.some((v) => v === false)) return false
  const caps = entry?.capabilities ?? detail?.capabilities
  return caps?.image === true || caps?.vision === true
}

function reasoningOf(entry, detail) {
  const levels = entry?.reasoning_effort_config?.options ?? detail?.reasoning_effort_config?.options ?? entry?.reasoning_effort_levels ?? detail?.reasoning_effort_levels
  if (Array.isArray(levels) && levels.length) return true
  const flags = [entry?.support_reasoning, entry?.supports_reasoning, detail?.support_reasoning]
  return flags.some((v) => v === true)
}

/* ───────────────────────────── chat ───────────────────────────── */

// traeMessages converts an OpenAI chat history to Trae's native turns. Trae
// requires role turns in a consistent sequence, represents tool calls as
// `function_call` (not OpenAI's nested `function`), and only accepts a tool
// result when it answers a call in the same native-tools conversation.
export function traeMessages(messages, { sees = false, nativeTools = false } = {}) {
  const out = []
  const callNames = new Map()
  const droppedCalls = new Set()
  const pendingImages = []
  const flushImages = () => {
    if (pendingImages.length) out.push({ role: "user", text: "", images: pendingImages.splice(0) })
  }

  for (const message of messages ?? []) {
    const role = message?.role === "developer" ? "system" : String(message?.role ?? "user")
    const { text, images } = contentParts(message?.content, sees)

    if (role === "assistant" && Array.isArray(message?.tool_calls) && message.tool_calls.length) {
      if (!nativeTools) {
        const blocks = message.tool_calls.map((call) => {
          const name = String(call?.function?.name ?? call?.name ?? "")
          const rawArgs = call?.function?.arguments ?? call?.arguments ?? "{}"
          let args = rawArgs
          if (typeof rawArgs === "string") {
            try { args = JSON.parse(rawArgs) } catch { /* retain as text */ }
          }
          if (call?.id != null) callNames.set(String(call.id), name)
          return `<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`
        })
        out.push({ role: "assistant", text: [text, ...blocks].filter(Boolean).join("\n"), images })
        continue
      }

      const calls = []
      for (const call of message.tool_calls) {
        const name = String(call?.function?.name ?? call?.name ?? "").trim()
        const id = String(call?.id ?? "")
        if (!name) {
          if (id) droppedCalls.add(id)
          continue
        }
        if (id) callNames.set(id, name)
        let args = call?.function?.arguments ?? call?.arguments ?? "{}"
        if (typeof args !== "string") {
          try { args = JSON.stringify(args) } catch { args = "{}" }
        }
        calls.push({
          id: id || `call_${callNames.size}`,
          type: "function",
          function_call: { name, arguments: args },
        })
      }
      if (calls.length) out.push({ role: "assistant", text, images, calls })
      else if (text || images.length) out.push({ role: "assistant", text, images })
      continue
    }

    if (role === "tool") {
      const id = String(message?.tool_call_id ?? "")
      if (droppedCalls.has(id)) continue
      if (!nativeTools || !callNames.has(id)) {
        flushImages()
        out.push({ role: "user", text: `Result of ${callNames.get(id) || message?.name || "the tool"} (call ${id || "?"}):\n${text}`, images })
        continue
      }
      if (images.length) pendingImages.push(...images)
      out.push({ role: "tool", toolCallId: id, text: text || (images.length ? "(the result's image follows)" : "(no output)") })
      continue
    }

    if (role === "assistant") {
      flushImages()
      out.push({ role: "assistant", text, images })
    } else {
      flushImages()
      out.push({ role: role === "system" ? "system" : "user", text, images })
    }
  }
  flushImages()

  // Trae does not accept two consecutive messages from the same non-tool
  // speaker. Merge adjacent turns while preserving assistant tool calls.
  const merged = []
  for (const message of out) {
    if (message.role === "tool") {
      merged.push(message)
      continue
    }
    const last = merged.at(-1)
    if (last && last.role === message.role && message.role !== "system") {
      last.text = [last.text, message.text].filter(Boolean).join("\n\n")
      last.images = [...(last.images ?? []), ...(message.images ?? [])]
      if (message.calls) last.calls = [...(last.calls ?? []), ...message.calls]
      continue
    }
    merged.push({ ...message, images: [...(message.images ?? [])] })
  }

  return merged.map((message) => {
    const content = [
      ...(message.text ? [{ type: "text", text: message.text }] : []),
      ...(message.images ?? []),
    ]
    if (message.calls) return { role: "assistant", content: content.length ? content : null, tool_calls: message.calls }
    if (message.role === "tool") return { role: "tool", tool_call_id: message.toolCallId, content: [{ type: "text", text: message.text }] }
    return { role: message.role, content: content.length ? content : [{ type: "text", text: "" }] }
  })
}

function contentParts(content, sees) {
  if (typeof content === "string") return { text: content, images: [] }
  if (!Array.isArray(content)) return { text: content == null ? "" : String(content), images: [] }
  const text = []
  const images = []
  for (const part of content) {
    if (typeof part === "string") { text.push(part); continue }
    if (part?.type === "text" || part?.type === "input_text") { if (part.text) text.push(part.text); continue }
    if (part?.type === "image_url" || part?.type === "input_image") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url ?? part.url
      if (sees && typeof url === "string" && url) images.push({ type: "image_url", image_url: { url } })
      else text.push("[an image, which this model can't see]")
    }
  }
  return { text: text.filter(Boolean).join("\n"), images }
}

// traeTools converts OpenAI tool declarations into Trae's.
//
// parameters MUST be stringified: Trae decodes that field into a Go string,
// and an object is refused with 4001.
export function traeTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return null
  const out = []
  for (const tool of tools) {
    const fn = tool?.function ?? tool
    const name = String(fn?.name ?? "")
    if (!name) continue
    const params = fn?.parameters
    out.push({
      type: "function",
      function: {
        name,
        description: String(fn?.description ?? ""),
        parameters: typeof params === "string" ? params : JSON.stringify(params ?? { type: "object", properties: {} }),
      },
    })
  }
  return out.length ? out : null
}

// chatBody builds one function-specific llm_utils_chat request. The advertised
// model id can differ from config_name for Max; the route provides the exact
// function/model_name pair observed in that function's catalogue.
export function chatBody(body, entry, route = entry) {
  const config = String(entry.id)
  const modelName = route.modelName || entry.modelName
  const maxTokens = Number(route.maxTokens) || Number(entry.maxTokens) || 0
  const out = {
    messages: traeMessages(body?.messages, {
      sees: route.images ?? entry.images ?? false,
      nativeTools: Array.isArray(body?.tools) && body.tools.length > 0 && body.tool_choice !== "none",
    }),
    function: route.function || entry.function,
    config_name: config,
    model: config,
    stream: true,
    request_id: randomUUID(),
    session_id: body?.session_id || randomUUID(),
  }
  if (modelName) out.model_name = modelName

  const max = Number(body?.max_completion_tokens ?? body?.max_tokens)
  if (Number.isFinite(max) && max > 0) out.max_tokens = maxTokens > 0 ? Math.min(Math.trunc(max), maxTokens) : Math.trunc(max)
  else if (maxTokens > 0) out.max_tokens = maxTokens

  const window = Number(route.context) || Number(entry.context) || 0
  if ((route.max || entry.max) && window > 0) {
    out.user_message_context = { model_info: { prompt_max_tokens: Math.max(1, window - (out.max_tokens || 0)) } }
  }

  const effort = effortOf(body?.reasoning_effort, route.reasoningLevels ?? entry.reasoningLevels)
  if (effort) out.reasoning_effort = effort

  if (typeof body?.temperature === "number") out.temperature = body.temperature
  const tools = traeTools(body?.tools, config)
  if (tools) {
    out.tools = tools
    const choice = body?.tool_choice
    if (choice && typeof choice === "object") out.tool_choice = choice.function?.name || choice.name || "auto"
    else if (typeof choice === "string") out.tool_choice = choice
    if (typeof body?.parallel_tool_calls === "boolean") out.parallel_tool_calls = body.parallel_tool_calls
  }
  return out
}

// Translate chat-effort aliases only to levels this specific catalogue entry
// says it supports. Sending a level to a model that lacks it gets a refusal.
export function effortOf(value, levels = []) {
  const text = String(value ?? "").toLowerCase()
  const map = { light: "light", low: "light", minimal: "light", medium: "medium", high: "high", extra_high: "extra_high", xhigh: "extra_high", max: "max", maximum: "max" }
  const mapped = map[text]
  if (!mapped) return ""
  if (!Array.isArray(levels) || !levels.length) return ""
  if (levels.includes(mapped)) return mapped
  // Many Trae entries offer light/high/extra_high; OpenAI's xhigh maps to
  // extra_high. A requested max is only mapped to extra_high when that is the
  // model's top level; otherwise omit it and let the model use its default.
  if (mapped === "max" && levels.includes("extra_high") && !levels.includes("max")) return "extra_high"
  return ""
}

function sendChat(credential, body) {
  const host = modelHostOf(credential)
  return request(`${host}${PATHS.chat}`, {
    method: "POST",
    headers: identityHeaders(credential, { stream: true }),
    body: JSON.stringify(body),
  })
}

// Login and renewal keep the stored device because the refresh token and
// DeviceProof are bound to it. For an older 16/32 sign-in, however, the model
// host rejects that identity before checking the token. Its chat fallback is
// a stable 15-digit/64-hex identity, derived locally (never copied from an
// installed IDE). It does not change renewal or the saved credential.
const chatDeviceStates = new Map()

function chatDeviceKey(credential) {
  return String(credential?.uid || credential?.refreshToken || credential?.accessToken || "")
}

function oldChatDevice(credential) {
  return /^\d{16}$/.test(String(credential?.deviceId ?? "")) && /^[0-9a-f]{32}$/i.test(String(credential?.machineId ?? ""))
}

function derivedChatDevice(credential) {
  const id = String(credential?.deviceId ?? "")
  const mid = String(credential?.machineId ?? "")
  const uid = String(credential?.uid ?? "")
  const seed = `${id}\0${uid}\0${credential?.refreshToken ?? ""}`
  const deviceId = /^\d{15}$/.test(id)
    ? id
    : String(100_000_000_000_000n + (BigInt("0x" + createHash("sha256").update(`trae-cn-device\0${seed}`).digest("hex").slice(0, 30)) % 900_000_000_000_000n))
  const machineId = /^[0-9a-f]{64}$/i.test(mid)
    ? mid
    : createHash("sha256").update(`trae-cn-machine\0${seed}`).digest("hex")
  return deviceId === id && machineId === mid ? credential : { ...credential, deviceId, machineId }
}

// openChat performs the request and returns the raw Response so the caller can
// stream it. A business error inside a 200 body is the caller's to detect.
export async function openChat(credential, body) {
  const key = chatDeviceKey(credential)
  const state = chatDeviceStates.get(key)
  const derived = derivedChatDevice(credential)
  const eligible = oldChatDevice(credential) && derived !== credential && state !== "rejected"
  const response = await sendChat(state === "accepted" ? derived : credential, body)
  if (response.status !== 403 || !eligible || state === "accepted") return response

  const text = await response.text()
  let refused = false
  try {
    const error = JSON.parse(text)
    refused = Number(error?.code) === 4011
  } catch { /* retain the original non-JSON error below */ }
  if (!refused) return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })

  // Only 4011 warrants this once-per-process fallback. If the alternate
  // identity is not authenticated either, restore the original failure and
  // do not use it again; this prevents a device fallback hiding a real 1001.
  const retry = await sendChat(derived, body)
  if (retry.status === 200) {
    chatDeviceStates.set(key, "accepted")
    return retry
  }
  chatDeviceStates.set(key, "rejected")
  return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/* ───────────────────────────── credits ───────────────────────────── */

// credits reads the account's allowance from the credits page.
export async function credits(credential) {
  if (credential?.realm === "enterprise" || credential?.accountType === "enterprise" || credential?.enterprise === true || credential?.accountScope === "saas") {
    throw new TraeError("企业版使用席位额度，不能用个人版积分接口校验")
  }
  if (!credential?.accessToken) throw new TraeError("个人版积分校验需要有效的访问令牌")
  const res = await postJson(
    `${HOSTS.auth}${PATHS.usage}`,
    // This is the personal IDE's own request. Enterprise seats have a
    // different allowance and are deliberately excluded above.
    { require_usage: true, req_source: 1 },
    { "content-type": "application/json", "authorization": `Cloud-IDE-JWT ${credential.accessToken}` },
    { timeout: 15000 }
  )
  if (res.status >= 400) {
    const code = Number(codeOf(res))
    throw new TraeError(`Trae 个人版积分校验失败：${describeCode(code) ?? `HTTP ${res.status} ${trim(res.text)}`}`, {
      code: Number.isFinite(code) ? code : undefined,
      signIn: isSignInCode(code) || [401, 403].includes(res.status) ? "expired" : undefined,
    })
  }
  const json = res.json ?? {}
  const code = Number(json.code ?? json.ResponseMetadata?.Error?.Code)
  if (Number.isFinite(code) && code !== 0) {
    throw new TraeError(`Trae 个人版积分校验失败：${describeCode(code) ?? `${json.message ?? json.ResponseMetadata?.Error?.Message ?? "上游业务错误"}（code ${code}）`}`, {
      code,
      signIn: isSignInCode(code) ? "expired" : undefined,
    })
  }
  const total = typeof json.total_balance === "number" ? json.total_balance : NaN
  const consumed = Number(json.usage_summary?.consumed_amount)
  // A missing balance is not zero: it usually means the credential or the
  // response shape is wrong. Require the same evidence the installed IDE uses
  // before declaring that this is a usable personal credits account.
  if (!Array.isArray(json.balance_summary)) {
    throw new TraeError("Trae 个人版积分校验失败：响应缺少 balance_summary，无法确认余额")
  }
  const available = json.total_balance === undefined && json.balance_summary.length === 0 ? 0 : total
  if (!Number.isFinite(available)) throw new TraeError("Trae 个人版积分校验失败：total_balance 不是有效数字")
  const sources = json.balance_summary.map((entry) => ({
    source: Number(entry?.source) === 1 ? "trae" : Number(entry?.source) === 2 ? "doubao" : "unknown",
    available: Number(entry?.total_balance),
  }))
  if (sources.some((entry) => entry.source === "unknown" || !Number.isFinite(entry.available))) {
    throw new TraeError("Trae 个人版积分校验失败：balance_summary 格式无效")
  }
  return {
    available,
    consumed: Number.isFinite(consumed) ? consumed : null,
    unit: "credits",
    plan: json.is_credits_billing ? "credits" : "personal",
    traeBalance: sources.find((entry) => entry.source === "trae")?.available ?? null,
    doubaoBalance: sources.find((entry) => entry.source === "doubao")?.available ?? null,
    raw: json,
  }
}

export async function checkinStatus(credential) {
  const res = await postJson(
    `${HOSTS.auth}${PATHS.checkinStatus}`,
    {},
    { "content-type": "application/json", "authorization": `Cloud-IDE-JWT ${credential.accessToken}` }
  )
  if (res.status >= 400) throw new TraeError(`Trae 签到状态读取失败：HTTP ${res.status}`)
  const json = res.json ?? {}
  return {
    enabled: json.enable !== false,
    checkedIn: json.checked_in === true || json.did_checked_in === true,
    credits: Number(json.credits) || 0,
    extraCredits: Number(json.extra_credits) || 0,
    message: String(json.message ?? ""),
  }
}

export async function checkinClaim(credential) {
  const res = await postJson(
    `${HOSTS.auth}${PATHS.checkinClaim}`,
    {},
    { "content-type": "application/json", "authorization": `Cloud-IDE-JWT ${credential.accessToken}` }
  )
  const json = res.json ?? {}
  const code = Number(json.code)
  return {
    ok: res.status < 400 && (code === 0 || !Number.isFinite(code)),
    message: String(json.message ?? ""),
    credits: Number(json.credits) || 0,
    raw: json,
  }
}

export { versions }
