// test/proxy-live.mjs — exercise the actual plugin fetch hook end-to-end with a
// local Trae account and real upstream. No gateway key is needed; the same
// OpenAI-compatible request body the gateway sends is passed to the plugin hook.
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { TraeCNAuthPlugin } from "../src/index.mjs"
import { models } from "../src/trae.mjs"

const probe = "E:/dsh-defalut/trae-probe"
const accountFile = readdirSync(probe).find((f) => f.startsWith("acct-trae") && f.endsWith(".json"))
if (!accountFile) throw new Error("no authorized Trae account fixture found")
const account = JSON.parse(readFileSync(join(probe, accountFile), "utf8"))
const auth = {
  type: "oauth",
  access: account.accessToken,
  refresh: account.refreshToken,
  expires: account.expiresAt,
  uid: account.uid,
  nickname: account.nickname || account.name,
  machineId: account.machineId,
  deviceId: account.deviceId,
  authClientId: account.authClientId,
}

const hooks = await TraeCNAuthPlugin({ client: {} })
const loaded = await hooks.auth.loader(async () => auth)

function parseSSE(text) {
  return text.split(/\r?\n\r?\n/).flatMap((block) => {
    const line = block.split(/\r?\n/).find((x) => x.startsWith("data: "))
    if (!line || line === "data: [DONE]") return []
    try { return [JSON.parse(line.slice(6))] } catch { return [] }
  })
}

async function call(body) {
  const response = await loaded.fetch("http://agent2api.local/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`gateway plugin hook returned HTTP ${response.status}: ${text.slice(0, 1000)}`)
  const frames = parseSSE(text)
  const error = frames.find((frame) => frame.error)?.error
  if (error) throw new Error(`translated SSE error: ${JSON.stringify(error)}`)
  return frames
}

console.log("using installed-local Trae account", auth.uid)

// A plain turn is the baseline.
const simple = await call({
  model: "deepseek-v4.1-flash",
  messages: [{ role: "user", content: "Reply with one short word." }],
  stream: true,
  max_tokens: 48,
})
const answer = simple.flatMap((f) => f.choices ?? []).map((c) => c.delta?.content ?? "").join("")
console.log("simple answer:", JSON.stringify(answer))
if (!answer.trim()) throw new Error("plain chat did not produce a nonempty answer")

// A typical OpenAI tool cycle is a separate request after the tool runs. This
// catches schema/role mismatches that the one-shot tool-call smoke test misses.
const tools = [{
  type: "function",
  function: {
    name: "list_dir",
    description: "List files in a directory",
    parameters: { type: "object", properties: { dir: { type: "string" } }, required: ["dir"] },
  },
}]
const first = await call({
  model: "deepseek-v4.1-flash",
  messages: [{ role: "user", content: "Use list_dir on the current directory." }],
  tools,
  tool_choice: "auto",
  stream: true,
  max_tokens: 200,
})
const toolCalls = new Map()
for (const frame of first) for (const choice of frame.choices ?? []) for (const delta of choice.delta?.tool_calls ?? []) {
  const slot = toolCalls.get(delta.index) ?? { id: "", name: "", args: "" }
  if (delta.id) slot.id = delta.id
  if (delta.function?.name) slot.name = delta.function.name
  if (delta.function?.arguments) slot.args += delta.function.arguments
  toolCalls.set(delta.index, slot)
}
const toolCall = [...toolCalls.values()][0]
if (!toolCall?.id || toolCall.name !== "list_dir") throw new Error(`missing/invalid tool call: ${JSON.stringify(toolCall)}`)
JSON.parse(toolCall.args)
console.log("tool call:", toolCall.name, toolCall.args)

const follow = await call({
  model: "deepseek-v4.1-flash",
  messages: [
    { role: "user", content: "Use list_dir on the current directory." },
    { role: "assistant", content: null, tool_calls: [{ id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: toolCall.args } }] },
    { role: "tool", tool_call_id: toolCall.id, content: "one.txt\ntwo.js" },
    { role: "user", content: "Which filename has a js extension? Reply with only the filename." },
  ],
  tools,
  tool_choice: "auto",
  stream: true,
  max_tokens: 200,
})
const followText = follow.flatMap((f) => f.choices ?? []).map((c) => c.delta?.content ?? "").join("")
console.log("follow-up answer:", JSON.stringify(followText))
if (!followText.trim()) throw new Error("multi-turn call after tool result was empty")

console.log("PASS: plugin fetch hook plain chat + tool round-trip")
