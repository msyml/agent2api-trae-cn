import { authorizationUrl, loginState, VARIANTS, versions } from '../src/trae.mjs'

// Rebuild what the IDE's own buildLoginUrl produces, from its source formula,
// and compare parameter NAMES with ours. A missing or extra parameter is how
// this went wrong the first time.
const state = loginState({ variant: 'ide' })
const ours = new URL(authorizationUrl({ port: 51234, state }))

const ide = new URL('https://www.trae.cn/authorization')
const ideParams = {
  login_version: '1',
  auth_from: 'trae',
  login_channel: 'native_ide',
  plugin_version: versions.pluginVersion,
  auth_type: 'local',
  client_id: 'ono9krqynydwx5',
  redirect: '0',
  login_trace_id: state.trace,
  auth_callback_url: `http://127.0.0.1:51234/authorize`,
  machine_id: state.machineId,
  device_id: state.deviceId,
  x_device_id: state.deviceId,
  x_machine_id: state.machineId,
  x_device_brand: 'ASUS TUF Gaming A15',
  x_device_type: 'windows',
  x_os_version: 'Windows 10 Pro',
  x_env: '',
  x_app_version: versions.ideVersion,
  x_app_type: 'stable',
  code_challenge: state.challenge,
  code_challenge_method: 'S256',
  // consumer seat
  doubao_passport: '1',
  loginScope: 'toc',
}
for (const [k, v] of Object.entries(ideParams)) ide.searchParams.set(k, v)

const oursKeys = [...ours.searchParams.keys()].sort()
const ideKeys = [...ide.searchParams.keys()].sort()

console.log('our params :', oursKeys.join(','))
console.log('ide params :', ideKeys.join(','))
const missing = ideKeys.filter((k) => !oursKeys.includes(k))
const extra = oursKeys.filter((k) => !ideKeys.includes(k))
console.log('\nmissing vs IDE:', JSON.stringify(missing))
console.log('extra vs IDE  :', JSON.stringify(extra))

let diff = 0
for (const k of ideKeys) {
  if (!ours.searchParams.has(k)) continue
  const a = ours.searchParams.get(k)
  const b = ide.searchParams.get(k)
  if (a !== b) {
    diff++
    console.log(`value differs ${k}: ours=${JSON.stringify(a?.slice(0, 40))} ide=${JSON.stringify(b?.slice(0, 40))}`)
  }
}
console.log('\nvalue differences:', diff)
console.log('STRUCTURALLY IDENTICAL:', missing.length === 0 && extra.length === 0 && diff === 0)
