import assert from "node:assert/strict"
import { loginState, openChat } from "../trae.mjs"

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL ${name}\n       ${error.stack ?? error}`)
  }
}

const refusal = () => new Response(JSON.stringify({ code: 4011, message: "access_rejected [U002]" }), {
  status: 403,
  headers: { "content-type": "application/json" },
})
const accepted = () => new Response("event:done\ndata:{\"finish_reason\":\"stop\"}\n\n", { status: 200 })
const credential = (uid) => ({
  accessToken: `access-${uid}`,
  refreshToken: `refresh-${uid}`,
  uid,
  deviceId: "123456789012345",
  machineId: "a".repeat(64),
})

await test("each installation generates a safe 15-digit device id and 64-hex machine id", () => {
  for (let i = 0; i < 32; i++) {
    const state = loginState()
    assert.match(state.deviceId, /^[1-9]\d{14}$/)
    assert.ok(BigInt(state.deviceId) <= 4_503_599_627_370_494n)
    assert.match(state.machineId, /^[0-9a-f]{64}$/)
  }
})

await test("a fresh 15/64 sign-in never swaps the device bound during sign-in", async () => {
  const calls = []
  const responses = [refusal(), refusal()]
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url, headers: new Headers(init.headers) })
    return responses.shift()
  }
  try {
    const auth = credential("fallback-success")
    const first = await openChat(auth, { messages: [] })
    assert.equal(first.status, 403)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].headers.get("x-device-id"), auth.deviceId)
    assert.equal(calls[0].headers.get("x-machine-id"), auth.machineId)
    assert.equal(calls[0].headers.get("x-uid"), auth.uid)

    await openChat(auth, { messages: [] })
    assert.equal(calls.length, 2)
    assert.equal(calls[1].headers.get("x-device-id"), auth.deviceId)
    assert.equal(calls[1].headers.get("x-machine-id"), auth.machineId)
  } finally {
    globalThis.fetch = originalFetch
  }
})

await test("other 403 responses are returned unchanged without a device retry", async () => {
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    calls.push(new Headers(init.headers))
    return new Response('{"code":4007,"message":"throttled"}', { status: 403 })
  }
  try {
    const response = await openChat(credential("other-refusal"), { messages: [] })
    assert.equal(response.status, 403)
    assert.equal(await response.text(), '{"code":4007,"message":"throttled"}')
    assert.equal(calls.length, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

await test("an old 16/32 sign-in retries chat as a stable 15/64 without changing renewal identity", async () => {
  const calls = []
  const responses = [refusal(), accepted(), accepted()]
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    calls.push(new Headers(init.headers))
    return responses.shift()
  }
  try {
    const auth = { ...credential("fallback-success"), deviceId: "1234567890123456", machineId: "b".repeat(32) }
    assert.equal((await openChat(auth, { messages: [] })).status, 200)
    assert.equal(calls.length, 2)
    assert.equal((await openChat(auth, { messages: [] })).status, 200)
    assert.equal(calls.length, 3)
    assert.equal(calls[1].get("x-device-id"), calls[2].get("x-device-id"))
    assert.match(calls[1].get("x-device-id"), /^[1-9]\d{14}$/)
    assert.match(calls[1].get("x-machine-id"), /^[0-9a-f]{64}$/)
    assert.equal(auth.deviceId, "1234567890123456")
    assert.equal(auth.machineId, "b".repeat(32))
  } finally {
    globalThis.fetch = originalFetch
  }
})

await test("a rejected old-device fallback retains the original U002 and is not repeated", async () => {
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    calls.push(new Headers(init.headers))
    return refusal()
  }
  try {
    const auth = { ...credential("fallback-refused"), deviceId: "1234567890123456", machineId: "b".repeat(32) }
    const first = await openChat(auth, { messages: [] })
    assert.equal(first.status, 403)
    assert.match(await first.text(), /U002/)
    assert.equal(calls.length, 2)
    assert.notEqual(calls[0].get("x-device-id"), calls[1].get("x-device-id"))
    assert.equal((await openChat(auth, { messages: [] })).status, 403)
    assert.equal(calls.length, 3)
    assert.equal(calls[2].get("x-device-id"), auth.deviceId)
  } finally {
    globalThis.fetch = originalFetch
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
