// test/live.mjs — end-to-end against the real Trae CN upstream, using an
// account already signed in on this machine.
//
// It reads a decrypted credential from ../trae-probe/acct-*.json (produced by
// that folder's probe scripts) so the sign-in flow does not have to be driven
// by hand. Run: node test/live.mjs
//
// Nothing here writes to the account: catalogue and usage are reads, and the
// chat is a one-line completion.
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { chatBody, credits, models, openChat, userInfo, versions } from "../src/trae.mjs"
import { collect } from "../src/stream.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const probe = join(here, "..", "..", "trae-probe")

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL ${name}\n       ${error.message}`)
  }
}

const file = readdirSync(probe).find((f) => f.startsWith("acct-trae") && f.endsWith(".json"))
if (!file) {
  console.log("no decrypted account found in ../trae-probe; skipping live tests")
  process.exit(0)
}

const account = JSON.parse(readFileSync(join(probe, file), "utf8"))
const credential = {
  accessToken: account.accessToken,
  refreshToken: account.refreshToken,
  expiresAt: account.expiresAt,
  uid: account.uid,
  machineId: account.machineId,
  deviceId: account.deviceId,
  authClientId: account.authClientId,
}

console.log(`live account: ${account.name} (${account.variant})`)
console.log(`versions: IDE ${versions.ideVersion}/${versions.ideVersionCode}, agent ${versions.clientVersion}/${versions.clientVersionCode}`)
console.log(`version source: ${versions.source}\n`)

let entries = []

await test("GetUserInfo returns this account", async () => {
  const who = await userInfo(credential)
  if (!who?.uid) throw new Error("no uid in GetUserInfo")
  if (who.uid !== account.uid) throw new Error(`uid mismatch: ${who.uid} != ${account.uid}`)
  console.log(`       ${who.nickname} / ${who.uid}`)
})

await test("catalogue lists models with a usable config_name and function", async () => {
  entries = await models(credential)
  if (!entries.length) throw new Error("empty catalogue")
  const broken = entries.filter((e) => !e.id || !e.function)
  if (broken.length) throw new Error(`${broken.length} entries lack id/function`)
  const withDev = entries.filter((e) => e.modelName)
  const custom = entries.filter((e) => /^custom_model/i.test(e.id))
  const utility = entries.filter((e) => ["summary", "fast_apply", "fast_apply_new", "title_generation", "input_optimization"].includes(e.id))
  const doubleMax = entries.filter((e) => e.advertised.endsWith("-max-max"))
  if (custom.length || utility.length || doubleMax.length) throw new Error(`bad catalogue entries: custom=${custom.length}, utility=${utility.length}, max-max=${doubleMax.length}`)
  if (!entries.some((e) => e.advertised === "DeepSeek-V4-Flash")) throw new Error("CN IDE model marked is_invisible_to_user was incorrectly hidden")
  console.log(`       ${entries.length} usable models, ${withDev.length} __dev, no custom/helper/double-Max entries`)
})

await test("the catalogue contains the model this account was using", async () => {
  const wanted = "deepseek-v4.1-flash-max"
  const hit = entries.find((e) => e.advertised === wanted)
  if (!hit) throw new Error(`${wanted} missing from the live catalogue`)
  if (!hit.max) throw new Error(`${wanted} is not marked as a Max entry`)
  if (!/__max$/.test(hit.modelName)) throw new Error(`Max entry names ${hit.modelName}, expected __max`)
  if (hit.id !== "deepseek-v4.1-flash") throw new Error(`Max entry must ask config ${hit.id}`)
  console.log(`       ${wanted} -> config ${hit.id}, model_name ${hit.modelName}, fn ${hit.function}`)
})

await test("a Max model answers through its base config", async () => {
  const entry = entries.find((e) => e.advertised === "deepseek-v4.1-flash-max")
  if (!entry) throw new Error("no Max entry to try")
  const body = chatBody({ messages: [{ role: "user", content: "Reply with exactly: ok" }], max_tokens: 32 }, entry)
  if (body.config_name !== "deepseek-v4.1-flash") throw new Error(`wrong config_name ${body.config_name}`)
  if (body.model_name !== "deepseek-v4.1-flash__max") throw new Error(`wrong model_name ${body.model_name}`)
  const res = await openChat(credential, body)
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const done = collect(await res.text(), { id: "live", model: entry.advertised })
  const content = done.choices[0].message.content ?? ""
  if (!content.trim()) throw new Error("empty reply from the Max route")
  console.log(`       ${entry.advertised} -> ${JSON.stringify(content.slice(0, 40))} (${done.usage.total_tokens} tokens)`)
})

await test("a real chat streams a non-empty reply", async () => {
  const entry =
    entries.find((e) => e.id === "DeepSeek-V4-Flash") ??
    entries.find((e) => e.function === "chat_v3") ??
    entries[0]
  const body = chatBody(
    {
      messages: [{ role: "user", content: "Reply with exactly: ok" }],
      model: entry.id,
      max_tokens: 32,
    },
    entry
  )
  const res = await openChat(credential, body)
  if (res.status !== 200) {
    const detail = await res.text()
    throw new Error(`HTTP ${res.status}: ${detail.slice(0, 200)}`)
  }
  const raw = await res.text()
  const done = collect(raw, { id: "live", model: entry.id })
  const content = done.choices[0].message.content ?? ""
  if (!content.trim()) throw new Error("empty reply")
  if (!done.usage.total_tokens) throw new Error("no usage in the reply")
  console.log(`       ${entry.id} -> ${JSON.stringify(content.slice(0, 40))} (${done.usage.total_tokens} tokens)`)
})

await test("a real tool call is translated into OpenAI tool_calls", async () => {
  const entry = entries.find((e) => e.function === "chat_v3") ?? entries[0]
  const body = chatBody(
    {
      messages: [{ role: "user", content: "List the current directory. You must use the tool." }],
      model: entry.id,
      max_tokens: 256,
      tools: [
        {
          type: "function",
          function: {
            name: "list_dir",
            description: "List files in a directory",
            parameters: { type: "object", properties: { dir: { type: "string" } }, required: ["dir"] },
          },
        },
      ],
      tool_choice: "auto",
    },
    entry
  )
  const res = await openChat(credential, body)
  if (res.status !== 200) {
    const detail = await res.text()
    throw new Error(`HTTP ${res.status}: ${detail.slice(0, 200)}`)
  }
  const done = collect(await res.text(), { id: "live", model: entry.id })
  const calls = done.choices[0].message.tool_calls ?? []
  if (!calls.length) throw new Error("the model did not call the tool")
  const call = calls[0]
  if (!call.id) throw new Error("tool call has no id")
  if (call.function.name !== "list_dir") throw new Error(`wrong name: ${call.function.name}`)
  JSON.parse(call.function.arguments) // must be valid JSON
  console.log(`       ${call.function.name}(${call.function.arguments}) finish=${done.choices[0].finish_reason}`)
})

await test("credits are readable", async () => {
  const page = await credits(credential)
  if (page.available == null) throw new Error("no balance in the usage reply")
  console.log(`       ${page.available} credits available`)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
