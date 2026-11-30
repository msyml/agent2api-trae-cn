import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {dirname,join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'

const here=dirname(fileURLToPath(import.meta.url))
const probe=join(here,'..','..','trae-probe')
const files=(await import('node:fs')).readdirSync(probe)
const accountFile=files.find(f=>f.startsWith('acct-trae')&&f.endsWith('.json'))
if(!accountFile) throw new Error('no local test account found')
const account=JSON.parse(readFileSync(join(probe,accountFile),'utf8'))

// Import the exact package currently installed in the active Agent2API profile.
const root=join(process.env.USERPROFILE,'.agent2api','script-plugins','packages','script-trae-cn')
const current=JSON.parse(readFileSync(join(process.env.USERPROFILE,'.agent2api','script-plugins','registry.json'),'utf8'))
const pack=current.packages.find(p=>p.id==='script-trae-cn')
if(!pack) throw new Error('Trae plugin is not registered in the active profile')
const dir=join(root,pack.directory.split('/').slice(1).join('/'))
console.log('installed package',pack.version,dir)
const mod=await import(pathToFileURL(join(dir,'index.mjs')).href)
const hooks=await mod.TraeCNAuthPlugin({client:{}})
const auth={type:'oauth',access:account.accessToken,refresh:account.refreshToken,expires:account.expiresAt,uid:account.uid,nickname:account.name,machineId:account.machineId,deviceId:account.deviceId,authClientId:account.authClientId}
const loaded=await hooks.auth.loader(async()=>auth)

async function chat(body){
  const res=await loaded.fetch('https://placeholder.local/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
  const text=await res.text()
  console.log('HTTP',res.status,'bytes',text.length,'head',text.slice(0,350))
  if(res.status!==200) throw new Error(text)
  const frames=text.split(/\n\n/).filter(x=>x.startsWith('data: ')).map(x=>x.slice(6)).filter(x=>x!=='[DONE]').map(x=>{try{return JSON.parse(x)}catch{return null}}).filter(Boolean)
  const content=frames.flatMap(f=>f.choices||[]).map(c=>c.delta?.content||'').join('')
  const calls=frames.flatMap(f=>f.choices||[]).flatMap(c=>c.delta?.tool_calls||[])
  const usage=frames.find(f=>f.usage)?.usage
  return {res,frames,content,calls,usage}
}

console.log('\n=== one-shot text ===')
const one=await chat({model:'deepseek-v4.1-flash',messages:[{role:'user',content:'Reply with exactly: proxy-ok'}],stream:true,max_tokens:48})
console.log('content=',JSON.stringify(one.content),'usage=',JSON.stringify(one.usage))
if(!one.content.includes('proxy-ok')) throw new Error('did not get expected text from the installed plugin fetch hook')

console.log('\n=== tool call, then follow-up history ===')
const tool=[{type:'function',function:{name:'list_dir',description:'List files',parameters:{type:'object',properties:{dir:{type:'string'}},required:['dir']}}}]
const first=await chat({model:'deepseek-v4.1-flash',messages:[{role:'user',content:'Use list_dir on current directory.'}],tools:tool,tool_choice:'auto',stream:true,max_tokens:200})
if(!first.calls.length) throw new Error('first turn returned no native tool call')
const calls=new Map()
for(const c of first.calls){const x=calls.get(c.index)||{id:'',name:'',args:''};if(c.id)x.id=c.id;if(c.function?.name)x.name=c.function.name;if(c.function?.arguments)x.args+=c.function.arguments;calls.set(c.index,x)}
const call=[...calls.values()][0]
console.log('call=',JSON.stringify(call))
const next=await chat({model:'deepseek-v4.1-flash',messages:[
  {role:'user',content:'Use list_dir on current directory.'},
  {role:'assistant',content:null,tool_calls:[{id:call.id,type:'function',function:{name:call.name,arguments:call.args}}]},
  {role:'tool',tool_call_id:call.id,content:'one.txt\ntwo.js'},
  {role:'user',content:'Which file has a js extension? Reply with just its name.'}
],tools:tool,tool_choice:'auto',stream:true,max_tokens:200})
console.log('followup=',JSON.stringify(next.content),'usage=',JSON.stringify(next.usage))
if(!next.content.trim()) throw new Error('follow-up after tool result returned an empty answer')
console.log('\ninstalled plugin proxy smoke test passed')
