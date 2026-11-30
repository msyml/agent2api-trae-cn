// Compare the registry before/after the install: every pre-existing package
// must survive byte-for-byte, and only the new one may be added.
const fs = require("fs")

const dir = process.env.USERPROFILE + "\\.agent2api\\script-plugins\\"
const before = JSON.parse(fs.readFileSync(dir + "registry.json.bak-before-trae-cn", "utf8"))
const after = JSON.parse(fs.readFileSync(dir + "registry.json", "utf8"))

const byId = (reg) => new Map(reg.packages.map((p) => [p.id, p]))
const a = byId(before)
const b = byId(after)

console.log("before:", before.packages.length, "after:", after.packages.length)
console.log("added:", [...b.keys()].filter((k) => !a.has(k)))
console.log("removed:", [...a.keys()].filter((k) => !b.has(k)))

let drift = 0
for (const [id, old] of a) {
  const now = b.get(id)
  if (!now) {
    console.log(`MISSING ${id}`)
    drift++
    continue
  }
  const keys = new Set([...Object.keys(old), ...Object.keys(now)])
  for (const key of keys) {
    const x = JSON.stringify(old[key])
    const y = JSON.stringify(now[key])
    if (x !== y) {
      drift++
      console.log(`DRIFT ${id}.${key}`)
      console.log(`   before: ${String(x).slice(0, 120)}`)
      console.log(`   after : ${String(y).slice(0, 120)}`)
    }
  }
}

// The icon is the one field big enough for a naive writer to mangle.
const icon = (reg, id) => byId(reg).get(id)?.icon
const beforeIcon = icon(before, "script-ed8d66db6dab1f447b30e626")
const afterIcon = icon(after, "script-ed8d66db6dab1f447b30e626")
if (beforeIcon) {
  console.log("\nicon length before:", beforeIcon.length, "after:", afterIcon?.length)
  console.log("icon identical:", beforeIcon === afterIcon)
  if (beforeIcon !== afterIcon) {
    // find first difference
    let i = 0
    while (i < beforeIcon.length && beforeIcon[i] === afterIcon?.[i]) i++
    console.log("first difference at", i)
    console.log("before:", JSON.stringify(beforeIcon.slice(Math.max(0, i - 40), i + 40)))
    console.log("after :", JSON.stringify(afterIcon?.slice(Math.max(0, i - 40), i + 40)))
  }
}

console.log("\nidentities before:", Object.keys(before.identities ?? {}).length, "after:", Object.keys(after.identities ?? {}).length)
console.log("drift:", drift)
process.exit(drift ? 1 : 0)
