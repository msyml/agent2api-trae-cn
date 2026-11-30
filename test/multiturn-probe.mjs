import {readdirSync,readFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {models,chatBody,openChat} from '../src/trae.mjs'
import {collect} from '../src/stream.mjs'
const here=dirname(fileURLToPath(import.meta.url));const probe=join(here,'..','..','trae-probe');const f=readdirSync(probe).find(x=>x.startsWith('acct-trae')&&x.endsWith('.json'));const a=JSON.parse(readFileSync(join(probe,f),'utf8'));const c={accessToken:a.accessToken,refreshToken:a.refreshToken,uid:a.uid,machineId:a.machineId,deviceId:a.deviceId,authClientId:a.authClientId};const es=await models(c);const e=es.find(x=>x.advertised==='DeepSeek-V4-Flash');console.log('entry',e.id,e.function,e.modelName);
const tools=[{type:'function',function:{name:'list_dir',description:'List files',parameters:{type:'object',properties:{dir:{type:'string'}},required:['dir']}}}];
let msgs=[{role:'user',content:'List current directory using list_dir.'}];
let b=chatBody({model:e.advertised,messages:msgs,tools,tool_choice:'auto',max_tokens:256},e);let r=await openChat(c,b);let raw=await r.text();console.log('first HTTP',r.status,raw.match(/event:error\ndata:.*/)?.[0]||'no error');let first=collect(raw,{id:'x',model:e.advertised});console.log('first msg',JSON.stringify(first.choices[0].message));
msgs.push(first.choices[0].message);const call=first.choices[0].message.tool_calls?.[0];if(!call){console.log('no tool call; stop');process.exit(0)};msgs.push({role:'tool',tool_call_id:call.id,content:'fileA.txt\nfileB.js'});msgs.push({role:'user',content:'Now summarize those filenames.'});
b=chatBody({model:e.advertised,messages:msgs,tools,tool_choice:'auto',max_tokens:256},e);console.log('second body messages',JSON.stringify(b.messages));r=await openChat(c,b);raw=await r.text();console.log('second HTTP',r.status,'first events',raw.slice(0,1000));
