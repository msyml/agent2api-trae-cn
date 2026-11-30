import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
const base=process.env.USERPROFILE+'/.agent2api/script-plugins/packages/script-trae-cn/4c7088462259540b48a39aad/'
const {TraeCNAuthPlugin}=await import(pathToFileURL(base+'index.mjs'))
const {models}=await import(pathToFileURL(base+'trae.mjs'))
const account=JSON.parse(readFileSync('E:/dsh-defalut/trae-probe/acct-trae_solo_89f166ceda907ad23e5660bb63080439964c2666a64d40f0c4a810f6c1ee5951.json','utf8'))
const auth={type:'oauth',access:account.accessToken,refresh:account.refreshToken,expires:account.expiresAt,uid:account.uid,nickname:account.name,machineId:account.machineId,deviceId:account.deviceId,authClientId:account.authClientId}
const hooks=await TraeCNAuthPlugin({client:{}}); console.log('hook loaded',Object.keys(hooks))
try {const ms=await models(auth);console.log('catalogue direct',ms.length)} catch(e){console.error('models stack',e.stack)}
try {const ms=await hooks.provider.models({id:'trae-cn-ide',models:{}},{auth,signal:new AbortController().signal});console.log('provider models',Object.keys(ms||{}).length)} catch(e){console.error('provider.models stack',e.stack)}
