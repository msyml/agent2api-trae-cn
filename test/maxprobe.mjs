import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { HOSTS, PATHS, APP_ID, FUNCTIONS, versions } from "../src/trae.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const probe = join(here, "..", "..", "trae-probe")
const file = readdirSync(probe).find((f) => f.startsWith("acct-trae") && f.endsWith(".json"))
const a = JSON.parse(readFileSync(join(probe, file), "utf8"))
const t = a.accessToken

const res = await fetch(HOSTS.api + PATHS.batchModels, {
  method: "POST",
  headers: {
    "content-type": "application/json", accept: "application/json",
    "user-agent": `Trae/${versions.clientVersion}`,
    authorization: `Cloud-IDE-JWT ${t}`, "x-cloudide-token": t, "x-ide-token": t,
    "x-uid": a.uid, "x-machine-id": a.machineId, "x-device-id": a.deviceId,
    "x-app-id": APP_ID, "x-app-version": versions.clientVersion, "x-ide-version": versions.clientVersion,
    "x-ide-version-code": versions.clientVersionCode, "x-app-version-code": versions.clientVersionCode,
    "x-ide-version-type": "stable", "x-device-type": "windows", "x-os-version": "Windows 11 Pro",
    "x-device-brand": "83DG", "x-plugin-channel": "icube-ai", "request-traffic-type": "prod",
  },
  body: JSON.stringify({
    functions: FUNCTIONS, agent_type: "",
    current_config_info: { config_name: "", is_custom_model: false },
    mode_type: 0, access_type: 0, ab_force_vids: "", ab_autotest_advanced_mode: 0, show_custom_model: true,
  }),
})
const j = await res.json()
const groups = j.function_configs ?? j.data?.function_configs ?? []

// find every model_detail_list that mentions __max
let maxCount = 0
const examples = []
for (const g of groups) {
  for (const e of g.config_info_list ?? []) {
    const details = Array.isArray(e.model_detail_list) ? e.model_detail_list : []
    const maxes = details.filter((d) => /__max$/.test(String(d?.model_name ?? "")))
    if (maxes.length) {
      maxCount++
      if (examples.length < 3) {
        examples.push({
          function: g.function,
          config_name: e.config_name,
          display: e.display_config?.display_name ?? e.display_name,
          details: details.map((d) => ({ model_name: d.model_name, max_tokens: d.max_tokens, provider: d.provider })),
          maxes: maxes.map((d) => ({ model_name: d.model_name, max_tokens: d.max_tokens })),
        })
      }
    }
  }
}
console.log("config entries with a __max detail:", maxCount)
console.log(JSON.stringify(examples, null, 1).slice(0, 3000))

// how many details per entry, generally
const counts = new Map()
for (const g of groups) for (const e of g.config_info_list ?? []) {
  const n = (e.model_detail_list ?? []).length
  counts.set(n, (counts.get(n) ?? 0) + 1)
}
console.log("\ndetails-per-entry histogram:", JSON.stringify([...counts.entries()]))
