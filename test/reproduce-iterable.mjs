import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
const base=process.env.USERPROFILE+'/.agent2api/script-plugins/packages/script-trae-cn/4c7088462259540b48a39aad/'
const {TraeCNAuthPlugin}=await import(pathToFileURL(join(base,'index.mjs')).href)
const hooks=await TraeCNAuthPlugin({client:{}})
const account=JSON.parse(readFileSync('E:/dsh-defalut/trae-probe/acct-trae_solo_89f166ceda907ad23e5660bb63080439964c2666a64d40f0c4a810f6c1ee5951.json','utf8'))
const auth={type:'oauth',access:account.accessToken,refresh:account.refreshToken,expires:account.expiresAt,uid:account.uid,nickname:account.name,machineId:account.machineId,deviceId:account.deviceId,authClientId:account.authClientId}
console.log('keys',Object.keys(hooks))
const config={provider:{}}
try { await hooks.config(config); console.log('config ok',Object.keys(config.provider['trae-cn-ide'].models).length) } catch(e) { console.error('CONFIG ERR',e.stack) }
try { const out=await hooks.provider.models({id:'trae-cn-ide',models:{}},{auth,signal:new AbortController().signal});console.log('models ok',Object.keys(out||{}).length) }catch(e){console.error('MODELS ERR',e.stack)}
try { const out=await hooks.auth.usage(async()=>auth);console.log('usage-direct?',out) }catch(e){console.error('USAGE ERR',e.stack)}
