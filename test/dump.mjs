import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { models } from "../src/trae.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const probe = join(here, "..", "..", "trae-probe")
const file = readdirSync(probe).find((f) => f.startsWith("acct-trae") && f.endsWith(".json"))
const a = JSON.parse(readFileSync(join(probe, file), "utf8"))

const entries = await models({
  accessToken: a.accessToken, uid: a.uid, machineId: a.machineId, deviceId: a.deviceId,
})

console.log("total", entries.length)
const want = entries.filter((e) => e.advertised.includes("deepseek-v4.1-flash") || e.id.includes("deepseek-v4.1-flash"))
console.log("\ndeepseek-v4.1-flash entries:")
for (const e of want) console.log(JSON.stringify({ advertised: e.advertised, id: e.id, fn: e.function, modelName: e.modelName, max: e.max, name: e.name }))

console.log("\nall -max advertised ids:")
console.log(entries.filter((e) => e.max).map((e) => e.advertised).sort().join("\n"))
