// version.mjs — where the client version numbers come from.
//
// Trae decides what a client may do by the version it claims. Two of them
// matter, and they are different strings:
//
//   ideVersion / ideVersionCode
//     What the IDE calls itself: `IDEVersion` in GetUserInfo/CheckLogin/
//     ExchangeToken, and x-app-version on the authorization page. Read from
//     the installed Trae CN's product.json (`appVersion`, `traeVersionCode`).
//
//   clientVersion / clientVersionCode
//     What the *agent* is told it is serving: x-ide-version / x-app-version on
//     the model host. Trae offers a model only to clients new enough for it —
//     an April IDE was offered no deepseek-v4.1-flash — so a stale number
//     here quietly loses models, and a number the host considers retired is
//     answered 20125 ("版本过低", "Version Outdated"), which Trae's own client
//     treats as a dead sign-in (product.json authInvalidConfig, and the
//     dL = ["20324","20101","20315","20125","20126","20401","20403"] list in
//     main.js).
//
// Both are read from the local installation when it can be found, so a Trae
// update moves the plugin with it instead of leaving it pinned to whatever
// was current the day the plugin was written. When no installation is found
// the built-in pair below is used, and the choice is reported once at load
// time so a stale fallback is visible rather than silent.

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// The versions this plugin was last verified against. Only used when no
// local Trae CN installation can be read.
export const BUILTIN = {
  ideVersion: "3.4.25",
  ideVersionCode: "20261124",
  clientVersion: "0.1.69",
  clientVersionCode: "20260917",
  pluginVersion: "2.3.108162",
  source: "builtin",
}

// The agent's own version pair. The model host keys its catalogue and its
// version gate on these, and they are NOT the IDE's: the IDE is 3.4.x while
// the agent it spawns is 0.1.x. Keeping them apart is the whole point of
// this file — a single "version" reused for both is what makes a client
// look retired to one host and brand new to the other.
const AGENT_VERSION = "0.1.69"
const AGENT_VERSION_CODE = "20260917"

// Every place a Trae CN install is known to put product.json on Windows and
// macOS. Ordered most-specific first.
function productCandidates() {
  const home = homedir()
  const out = []
  const env = process.env
  if (env.TRAE_CN_HOME) out.push(join(env.TRAE_CN_HOME, "resources", "app", "product.json"))
  if (env.LOCALAPPDATA) {
    out.push(join(env.LOCALAPPDATA, "Programs", "Trae CN", "resources", "app", "product.json"))
    out.push(join(env.LOCALAPPDATA, "Programs", "Trae", "resources", "app", "product.json"))
  }
  if (env.PROGRAMFILES) out.push(join(env.PROGRAMFILES, "Trae CN", "resources", "app", "product.json"))
  out.push("/Applications/Trae CN.app/Contents/Resources/app/product.json")
  out.push("/Applications/Trae.app/Contents/Resources/app/product.json")
  out.push(join(home, "Applications", "Trae CN.app", "Contents", "Resources", "app", "product.json"))
  return out
}

// A product.json belongs to Trae CN when it names the CN package. The
// international build sits in the same kind of path and must not be mistaken
// for it: the two have different hosts and different client ids.
function isTraeCN(product) {
  if (!product || typeof product !== "object") return false
  const code = String(product.providerCode ?? "")
  const pkg = String(product.packageType ?? "")
  if (code === "cn" || pkg === "TRAE_CN") return true
  // older builds carry neither field; fall back to the CN console host
  return typeof product.bootConfig?.consoleHost === "string" && /trae\.cn/i.test(product.bootConfig.consoleHost)
}

function readProduct(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}

// resolveVersions returns the version set to present upstream, and where it
// came from. Never throws: a missing install is a fallback, not a failure.
export function resolveVersions() {
  for (const path of productCandidates()) {
    const product = readProduct(path)
    if (!isTraeCN(product)) continue
    const ideVersion = String(product.appVersion ?? "").trim()
    if (!/^\d+\.\d+\.\d+/.test(ideVersion)) continue
    const ideVersionCode = String(product.traeVersionCode ?? "").trim()
    // `plugin_version` on the authorization URL is tronBuildVersion — a build
    // number (2.3.108162), not the product version and not a date. The IDE
    // falls back to the literal "local" when it is missing.
    const tronBuildVersion = String(product.tronBuildVersion ?? "").trim()
    return {
      ideVersion,
      // traeVersionCode is a build *date* (20250325) and does not move with
      // every release, so it is only trusted when it looks like one; the
      // agent pair is independent of it either way.
      ideVersionCode: /^\d{8}$/.test(ideVersionCode) ? ideVersionCode : BUILTIN.ideVersionCode,
      clientVersion: AGENT_VERSION,
      clientVersionCode: AGENT_VERSION_CODE,
      pluginVersion: /^\d+(\.\d+)+$/.test(tronBuildVersion) ? tronBuildVersion : BUILTIN.pluginVersion,
      source: path,
    }
  }
  return { ...BUILTIN }
}

// oneLine is the report the plugin logs once, so "which version am I
// claiming, and why" is answerable from the Agent2API log without a debugger.
export function describeVersions(v) {
  const origin = v.source === "builtin" ? "内置默认值（未找到本机 Trae CN 安装）" : v.source
  return `版本来源：${origin}；IDE ${v.ideVersion}/${v.ideVersionCode}，agent ${v.clientVersion}/${v.clientVersionCode}`
}
