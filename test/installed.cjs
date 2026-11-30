const fs = require("fs")
const path = require("path")

const root = process.env.USERPROFILE + "\\.agent2api\\script-plugins\\"
const registry = JSON.parse(fs.readFileSync(root + "registry.json", "utf8"))
const entry = registry.packages.find((p) => p.id === "script-trae-cn")

console.log("=== registry entry ===")
console.log(JSON.stringify(entry, null, 1))
console.log("=== identity ===")
console.log(JSON.stringify(registry.identities["script-trae-cn"]))

const dir = path.join(root, "packages", entry.directory)
console.log("\n=== installed dir ===")
console.log(dir)
console.log("files:", fs.readdirSync(dir).join(", "))

const index = fs.readFileSync(path.join(dir, "index.mjs"), "utf8")
const m = index.match(/const PROVIDER_ID = "([^"]+)"/)
console.log("\nprovider id in installed index.mjs:", m ? m[1] : "NOT FOUND")

const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
console.log("manifest name/version:", manifest.name, manifest.version)
console.log("manifest keywords:", manifest.keywords.join(","))

// Does the installed copy match the source?
const srcIndex = fs.readFileSync(path.join(__dirname, "..", "src", "index.mjs"), "utf8")
console.log("\ninstalled index.mjs === source index.mjs:", index === srcIndex)
