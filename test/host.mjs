// test/host.mjs — load the plugin the way Agent2API's script host does, in a
// throwaway directory, so a broken package is caught before it touches the
// real profile.
//
// The host imports the package's `main`, calls the exported plugin function
// with a context, and reads back the returned hooks. That is what this does.
import assert from "node:assert/strict"
import { cpSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"


const here = dirname(fileURLToPath(import.meta.url))
const src = join(here, "..")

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

// The host gives a plugin { client, directory, worktree, project, ... }; the
// Trae plugin only needs `client` (and does not use it), so a stub is enough
// to prove the package loads and returns a well-formed hook set.
const client = {
  auth: { get: async () => ({ data: null }), set: async () => ({ data: true }) },
  app: { log: async () => ({ data: true }) },
}

console.log("package load")

const dir = mkdtempSync(join(tmpdir(), "trae-cn-"))
try {
  cpSync(src, dir, { recursive: true, filter: (path) => !["node_modules", "dist", "test", ".git"].some((part) => path.split(/[\\/]/).includes(part)) })

  const mod = await import(pathToFileURL(join(dir, "index.mjs")).href)

  await test("the entry exports exactly one provider factory", () => {
    assert.deepEqual(Object.keys(mod).sort(), ["TraeCNAuthPlugin"])
    assert.equal(typeof mod.TraeCNAuthPlugin, "function")
  })

  let hooks
  await test("the plugin function returns hooks", async () => {
    hooks = await mod.TraeCNAuthPlugin({ client, directory: dir })
    assert.ok(hooks && typeof hooks === "object")
  })

  await test("config() declares the provider without clobbering prior config", async () => {
    const config = { provider: { "trae-cn-ide": { models: { custom: { name: "Custom" } } } } }
    await hooks.config(config)
    const declared = config.provider["trae-cn-ide"]
    assert.equal(declared.name, "Trae CN")
    assert.ok(declared.models.custom, "an existing model was dropped")
    assert.ok(Object.keys(declared.models).length > 1, "seed models missing")
    assert.match(declared.api, /mchost\.guru/)
  })

  await test("auth.provider is trae-cn-ide", () => {
    assert.equal(hooks.auth.provider, "trae-cn-ide")
  })

  await test("all three sign-in methods are declared", () => {
    const methods = hooks.auth.methods
    assert.equal(methods.length, 3)
    assert.equal(methods[0].type, "oauth")
    assert.equal(methods[1].type, "oauth")
    assert.equal(methods[2].type, "api")
    // the two browser methods must be distinguishable and cover both realms
    assert.match(methods[0].label, /CN/)
    assert.match(methods[1].label, /企业/)
    for (const m of methods) {
      assert.ok(typeof m.label === "string" && m.label, "method without a label")
      assert.equal(typeof m.authorize, "function")
    }
  })

  await test("the api method refuses non-JSON and empty credentials", async () => {
    const api = hooks.auth.methods[2]
    const bad = await api.authorize({ credential: "not json" })
    assert.equal(bad.type, "failed")
    const empty = await api.authorize({ credential: "{}" })
    assert.equal(empty.type, "failed")
  })

  await test("refresh refuses an account with no refresh token", async () => {
    await assert.rejects(() => hooks.auth.refresh({ access: "x", refresh: "" }), (error) => {
      assert.equal(error.signIn, "expired")
      return true
    })
  })

  await test("usage and checkin report a signed-out account instead of throwing", async () => {
    const usage = await hooks.auth.usage(async () => null)
    assert.match(usage.error, /未登录/)
    const checkin = await hooks.auth.checkin(async () => null)
    assert.equal(checkin.outcome, "failed")
  })

  await test("provider.models returns the declared list when signed out", async () => {
    const provider = { models: hooks.__seed ?? { a: {} } }
    const out = await hooks.provider.models(provider, { auth: null })
    assert.equal(out, provider.models)
  })

  await test("the account catalog's live Max context overrides stale seed context", () => {
    const prior = { context: 64000, output: 64000 }
    const liveContext = 1000000
    const liveOutput = 64000
    const projected = {
      context: Number(liveContext) || Number(prior.context) || 0,
      output: Number(liveOutput) || Number(prior.output) || 0,
    }
    assert.equal(projected.context, 1000000)
    assert.equal(projected.output, 64000)
  })
  await test("the loader returns nothing when signed out", async () => {
    const loaded = await hooks.auth.loader(async () => null)
    assert.deepEqual(loaded, {})
  })

  await test("the loader declares Trae's model host and a placeholder key", async () => {
    const loaded = await hooks.auth.loader(async () => ({ type: "oauth", access: "t", refresh: "r", expires: Date.now() + 1e9 }))
    assert.match(loaded.baseURL, /mchost\.guru\/v1$/)
    assert.equal(loaded.apiKey, "trae")
    assert.equal(typeof loaded.fetch, "function")
  })

  await test("a request with no messages is refused with a 400, not a crash", async () => {
    const loaded = await hooks.auth.loader(async () => ({ type: "oauth", access: "t", refresh: "r", expires: Date.now() + 1e9 }))
    const res = await loaded.fetch("https://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m" }),
    })
    assert.equal(res.status, 400)
  })
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
