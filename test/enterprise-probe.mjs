import {readFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {createDecipheriv} from 'node:crypto'
import {HOSTS,PATHS,APP_ID,FUNCTIONS,versions,modelHostOf} from '../src/trae.mjs'
// Read/decrypt only the current local plugin account from Agent2API's own store.
const py=`import sqlite3\nc=sqlite3.connect("file:C:/Users/chenhai1/.agent2api/agent2api.db?mode=ro",uri=True)\nr=c.execute("select data from accounts where provider='trae-cn-ide' limit 1").fetchone()\nprint(r[0] if r else '')`;
const blob=execFileSync('python',['-c',py],{encoding:'utf8'}).trim();if(!blob)throw Error('No local Trae plugin account');
const key=readFileSync(process.env.USERPROFILE+'/.agent2api/account.key');const bytes=Buffer.from(blob.replace(/^enc1:/,''),'base64');let plain='';for(const ivLen of [12,16])try{const decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,ivLen));decipher.setAuthTag(bytes.subarray(bytes.length-16));plain=Buffer.concat([decipher.update(bytes.subarray(ivLen,bytes.length-16)),decipher.final()]).toString();break}catch{}if(!plain)throw Error('Could not decrypt local account');
const wrapped=JSON.parse(plain),a=wrapped.pluginSecret;if(!a?.access)throw Error('Local account secret unavailable');const credential={accessToken:a.access,uid:a.uid,machineId:a.machineId,deviceId:a.deviceId,realm:a.realm,accountType:a.accountType,modelHost:a.modelHost,host:a.host,apiHost:a.apiHost};
const headers=(stream=false)=>{const h={'content-type':'application/json',accept:stream?'text/event-stream':'application/json','user-agent':`Trae/${versions.clientVersion}`,authorization:`Cloud-IDE-JWT ${credential.accessToken}`,'x-cloudide-token':credential.accessToken,'x-ide-token':credential.accessToken,'x-app-id':APP_ID,'x-app-version':versions.clientVersion,'x-app-version-code':versions.clientVersionCode,'x-ide-version':versions.clientVersion,'x-ide-version-code':versions.clientVersionCode,'x-ide-version-type':'stable','x-device-type':'windows','x-os-version':'Windows 11 Pro','x-device-brand':'83DG','x-request-id':crypto.randomUUID(),'x-trae-request-id':crypto.randomUUID(),'x-plugin-channel':'icube-ai','request-traffic-type':'prod'};if(credential.uid)h['x-uid']=credential.uid;if(credential.machineId)h['x-machine-id']=credential.machineId;if(credential.deviceId)h['x-device-id']=credential.deviceId;return h};
console.log('realm',credential.realm,'token scope decoded via modelHostOf =>',modelHostOf(credential));
const body={functions:FUNCTIONS,agent_type:'',current_config_info:{config_name:'',is_custom_model:false},mode_type:0,access_type:0,ab_force_vids:'',ab_autotest_advanced_mode:0,show_custom_model:true};
for(const host of [HOSTS.api,'https://console.enterprise.trae.cn']){
 const res=await fetch(host+PATHS.batchModels,{method:'POST',headers:headers(),body:JSON.stringify(body),signal:AbortSignal.timeout(60000)});const text=await res.text();let j;try{j=JSON.parse(text)}catch{};console.log('\nCATALOG host',host,'HTTP',res.status,'bytes',text.length,'topkeys',j&&Object.keys(j).slice(0,12));
 const gs=j?.function_configs||j?.data?.function_configs||[];console.log('groups',gs.length);
 for(const g of gs){for(const e of g.config_info_list||[])if(e.config_name==='glm-5.4')console.log('GLM entry',g.function,JSON.stringify({id:e.config_name,usage:e.usage,source:e.config_source,details:e.model_detail_list?.map(d=>({name:d.model_name,tokens:d.max_tokens})),window:e.context_window_tokens,provider:e.provider}));}
}
const origin=modelHostOf(credential);for(const host of [origin,HOSTS.api,'https://console.enterprise.trae.cn']){
 for(const fn of ['chat_v3','solo_agent']){
  const req={messages:[{role:'user',content:[{type:'text',text:'Reply with exactly ok'}]}],function:fn,config_name:'glm-5.4',model:'glm-5.4',model_name:'glm-5.4__dev',stream:true,request_id:crypto.randomUUID(),session_id:crypto.randomUUID(),max_tokens:32,reasoning_effort:'extra_high'};
  try{const res=await fetch(host+PATHS.chat,{method:'POST',headers:headers(true),body:JSON.stringify(req),signal:AbortSignal.timeout(60000)});const text=await res.text();console.log('CHAT',host,fn,'HTTP',res.status,text.match(/event:error\s*\ndata:(.*)/)?.[1]?.slice(0,240)||'no event:error',text.length)}catch(e){console.log('CHAT',host,fn,'ERR',e.message)}
 }
}
