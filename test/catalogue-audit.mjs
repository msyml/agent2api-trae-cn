import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { models } from "../src/trae.mjs"
const here=dirname(fileURLToPath(import.meta.url)); const d=join(here,"..","..","trae-probe")
const f=readdirSync(d).find(x=>x.startsWith("acct-trae")&&x.endsWith(".json"));const a=JSON.parse(readFileSync(join(d,f),"utf8"))
const ms=await models({accessToken:a.accessToken,uid:a.uid,machineId:a.machineId,deviceId:a.deviceId})
const groups={}; for(const e of ms){const why=[];if(/^custom_model/i.test(e.id))why.push('custom id');if(/_(agent|subagent)|^(fast_apply|summary|title_generation|input_optimization|file_search_agent|explore_sub_agent)/i.test(e.id))why.push('utility name');const k=why.join('+')||'normal';(groups[k]??=[]).push(e)}
for(const [k,v] of Object.entries(groups)){console.log('\n',k,v.length);for(const e of v.slice(0,8))console.log(JSON.stringify({id:e.advertised,config:e.id,fn:e.function,model_name:e.modelName,name:e.name,custom:/^custom_model/i.test(e.id),max:e.max}))}
