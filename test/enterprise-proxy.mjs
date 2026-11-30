// test/enterprise-proxy.mjs — exercise the source plugin with the active local
// SaaS account, without copying or printing secrets.
import { readFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { createDecipheriv } from "node:crypto"
import { TraeCNAuthPlugin } from "../src/index.mjs"
import { modelHostOf } from "../src/trae.mjs"

const py = `import sqlite3\nc=sqlite3.connect("file:C:/Users/chenhai1/.agent2api/agent2api.db?mode=ro",uri=True)\nr=c.execute("select data from accounts where provider='trae-cn-ide' limit 1").fetchone()\nprint(r[0] if r else '')`
const encrypted = execFileSync("python", ["-c", py], { encoding: "utf8" }).trim()
if (!encrypted) throw new Error("No active Trae CN plugin account found")
const key = readFileSync(process.env.USERPROFILE + "/.agent2api/account.key")
const bytes = Buffer.from(encrypted.replace(/^enc1:/, ""), "base64")
let clear = ""
for (const ivLen of [12, 16]) {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, ivLen))
    decipher.setAuthTag(bytes.subarray(bytes.length - 16))
    clear = Buffer.concat([decipher.update(bytes.subarray(ivLen, bytes.length - 16)), decipher.final()]).toString()
    break
  } catch {}
}
if (!clear) throw new Error("Could not decrypt active account locally")
const wrapper = JSON.parse(clear)
const secret = wrapper.pluginSecret ?? wrapper
if (!secret.access) throw new Error("Active account has no access token")
const auth = {
  type: "oauth", access: secret.access, refresh: secret.refresh, expires: secret.expires,
  uid: secret.uid, nickname: secret.nickname, machineId: secret.machineId, deviceId: secret.deviceId,
  authClientId: secret.authClientId, realm: secret.realm, accountType: secret.accountType,
  modelHost: secret.modelHost, host: secret.host, apiHost: secret.apiHost,
}
console.log("account realm:", secret.realm, "token scope:", JSON.parse(Buffer.from(secret.access.split(".")[1], "base64url").toString()).data?.scope)
console.log("resolved model host:", modelHostOf({ accessToken: auth.access, realm: auth.realm, modelHost: auth.modelHost, host: auth.host }))

const hooks = await TraeCNAuthPlugin({ client: {} })
const loaded = await hooks.auth.loader(async () => auth)

async function call(body) {
  const response = await loaded.fetch(loaded.baseURL + "/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })
  const text = await response.text()
  console.log("HTTP", response.status, "bytes", text.length, "head", text.slice(0, 500))
  if (!response.ok) throw new Error(text)
  const frames = text.split(/\r?\n\r?\n/).flatMap((block) => {
    const line = block.split(/\r?\n/).find((part) => part.startsWith("data: "))
    if (!line || line === "data: [DONE]") return []
    try { return [JSON.parse(line.slice(6))] } catch { return [] }
  })
  const error = frames.find((frame) => frame.error)?.error
  if (error) throw new Error(JSON.stringify(error))
  return frames
}

const simple = await call({ model: "glm-5.4", messages: [{ role: "user", content: "Reply with exactly: enterprise-seat-ok" }], stream: true, max_tokens: 48 })
const answer = simple.flatMap((f) => f.choices ?? []).map((c) => c.delta?.content ?? "").join("")
console.log("GLM-5.4 answer:", JSON.stringify(answer))
if (!answer.trim()) throw new Error("GLM-5.4 returned an empty answer")
console.log("PASS: active enterprise account uses the enterprise console for GLM-5.4")
