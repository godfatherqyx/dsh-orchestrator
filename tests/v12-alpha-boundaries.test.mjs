// DSH-Orchestrator 1.2 Alpha: extra offline regression proposals. Node 22.15+, trusted plugin root.
// Uses synthetic data, mock DSH peers, real plugin entry, real temporary storage. No provider or profile.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtemp, readFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
const repo=resolve(dirname(fileURLToPath(import.meta.url)),'..'), base=await mkdtemp(join(tmpdir(),'orch-alpha-probe-'))
assert.equal(JSON.parse(await readFile(join(repo,'package.json'))).name,'dsh-orchestrator')
Object.assign(process.env,{HOME:join(base,'home'),DSH_HOME:join(base,'dsh'),TMPDIR:base})
await mkdir(process.env.HOME); await mkdir(process.env.DSH_HOME)
const load=name=>import(pathToFileURL(join(repo,name)))
const { TelemetryStore }=await load('src/telemetry.js')
const { createSessionUsdReader }=await load('src/host-wiring.js')
const V=await load('src/verify-tracker.js')
const peers=new Map([
  ['@deepseek-ai/cordis','export class Service { static init=Symbol.for("test.init"); constructor(ctx){this.ctx=ctx} }'],
  ['@deepseek-ai/dsh-tools','export const defineTool=x=>x'],
  ['@deepseek-ai/dsh-typert-protocol','export const bindTypertRemote=()=>({})'],
  ['@deepseek-ai/schemastery','const x=new Proxy({}, {get:()=>()=>x});export default x'],
])
const hook=registerHooks({resolve(spec,ctx,next){return peers.has(spec)?{shortCircuit:true,url:`data:text/javascript,${encodeURIComponent(peers.get(spec))}`}:next(spec,ctx)}})
const Service=await load('index.js').then(m=>m.default).finally(()=>hook.deregister())
const planner={provider:'local',model:'fixture-planner'},executor={provider:'local',model:'fixture-worker'},id='project'
const rate=n=>({input:n,output:n,cacheRead:n,cacheWrite:n})
const list=n=>[{id:planner.model,cost:rate(n)},{id:executor.model,cost:rate(1)}]
async function service(fn,root,quota=false){
  root??=await mkdtemp(join(base,'service-'))
  const cwd=join(root,'work'),storageDir=join(root,'storage');await mkdir(cwd,{recursive:true})
  let handler,send,model=planner,seq=0
  const llm={listProviders:()=>[{id:'local'}],listModels:()=>list(10)}
  const ctx={llm,logger:{warn:()=>{}},remoteAccess:{allows:()=>true},agents:{list:()=>[]},effect:f=>f(),
    on:(name,cb)=>{if(name==='llm/stream')send=()=>cb({},()=>true);return ()=>{}},
    inject:([key],cb)=>{if(key==='commands')cb(ctx)},commands:{register:def=>{handler=def.handler}},
    tools:{guard:()=>()=>{},include:()=>()=>{}},systemPrompt:{section:()=>()=>{},getSectionOrder:()=>0}}
  const svc=new Service(ctx,{storageDir,...(quota?{maxHostModelAttempts:10,persistHostQuota:true}:{})})
  await svc[Symbol.for('test.init')]()
  const {store,telemetry,controller,contracts}=svc
  store.updateGlobal({defaultEnabled:true,contractMode:'on',executionMode:'inline',sessionBudgetUsd:.5,sessionBudgetPlannerSteps:100,planner,executor})
  const agent={id,status:'idle',session:{id,header:{cwd}},ctx:{tools:{get:n=>n==='bash'?{name:n}:undefined}},
    model:{current:()=>model,select:r=>{model=r}},steer:()=>true,followup:()=>true}
  controller.onAgentCreated(agent)
  const owner=()=>({peer:{principal:{kind:'owner'},signal:new AbortController().signal},signal:new AbortController().signal})
  function rpc(method,...args){ctx.invocation={...owner(),service:'orchestrator',request:{namespace:'orchestrator',method}};return svc[method](...args)}
  function slash(rawInput){ctx.invocation=owner();return handler({agent,rawInput})}
  const record=(sid,tokens,source=planner,role='planner',parent=null)=>telemetry.recordSessionEvent({id:sid},
    {type:'assistant/message',data:{turn:1,step:++seq,message:{source},usage:{inputTokens:tokens,outputTokens:0}}},role,source,parent?{parentSessionId:parent,workerKind:'isolated_worker'}:null)
  const submit=async()=>{
    controller.onSessionEvent(agent.session,{type:'turn/start',data:{turn:1}})
    controller.onInboxClaimed(agent,{source:{kind:'user'},content:[{type:'text',text:'运行测试'}]},1)
    return controller.executeContract({action:'submit',plan:'运行测试',summary:'测试',writeTargets:[],items:[{id:'i',quote:'运行测试',expect:'通过',checks:['c']}],checks:[{id:'c',when:'after',command:'node --test'}]},{agent,callId:'submit',signal:new AbortController().signal})
  }
  try{await fn({rpc,slash,send,llm,store,controller,telemetry,record,submit,q:svc.quotaStore})}
  finally{await Promise.all([store.flush(),telemetry.flush(),contracts.flush()])}
}
test('P0 正控：单次刷新，100k 输入、单价 10、预算 0.50，提交被拒',()=>service(async({rpc,record,controller,submit})=>{
  await rpc('getCatalog',true);record(id,100000);assert.equal(controller.getSessionUsd.readExact(id).usdDecimal,'1');assert.equal((await submit()).ok,false)
}))
test('P4 后发刷新先完成，旧返回不能把 1.00 降为 0.10 并放行', {timeout:5000},()=>service(async({llm,rpc,record,controller,submit})=>{
  let n=0; const old=Promise.withResolvers(),started=Promise.withResolvers()
  llm.listModels=()=>{if(++n===1){started.resolve();return old.promise}return list(10)}
  const first=rpc('getCatalog',true);await started.promise;const next=rpc('getCatalog',true)
  const order=await Promise.race([next.then(()=>true),delay(150,false)])
  record(id,100000);const intermediate=controller.getSessionUsd.readExact(id).usdDecimal
  old.resolve(list(1));await Promise.all([first,next]);const final=controller.getSessionUsd.readExact(id).usdDecimal, allowed=(await submit()).ok
  console.log('P4', {order,intermediate,final,allowed});assert.equal(allowed,false);assert.equal(final,'1')
}))
test('L7 A→B→A，旧 A 被淘汰时不能只把新步报成精确全额',async()=>{
  const opts={storageDir:await mkdtemp(join(base,'ledger-')),maxSessions:1,maxArchivedLedgers:1}
  const t=new TelemetryStore(opts);await t.load();let i=0
  const add=(sid,inputTokens)=>t.recordSessionEvent({id:sid},{type:'assistant/message',data:{turn:1,step:++i,message:{source:planner},usage:{inputTokens}}},'planner',planner)
  const read=t=>createSessionUsdReader({telemetry:t,store:{getPricingOverrides:()=>({'local/fixture-planner':rate(2)})}}).readExact('a')
  add('a',500000);await delay(8);add('b',1);assert.equal(read(t).usdDecimal,'1');await delay(8);add('a',1000);await t.flush()
  const now=read(t),reloaded=new TelemetryStore(opts);await reloaded.load();const again=read(reloaded)
  console.log('L7',now.usdDecimal??now.error,again.usdDecimal??again.error)
  for(const result of [now,again])assert.ok(!result.ok||result.usdDecimal==='1.002',`expected full 1.002 or incomplete, got ${result.usdDecimal}`)
})
const recovery=(rpc,floorUsed=0)=>rpc('updateGlobal',{recoverHostQuota:{confirm:true,reason:'offline test recovery',floorUsed}})
test('Q4 恢复间拒绝一次，磁盘、事件、重启读数不能少计',{timeout:6000},async()=>{
  const root=await mkdtemp(join(base,'denied-'));let state
  await service(async({rpc,q,send})=>{
    const entered=Promise.withResolvers(),release=Promise.withResolvers(),write=q._atomicWrite.bind(q)
    q._atomicWrite=async payload=>{entered.resolve();await release.promise;return write(payload)}
    const updating=recovery(rpc);await entered.promise
    try{assert.throws(send,{code:'ORCHESTRATOR_REQUEST_LIMIT'})}finally{release.resolve()}
    assert.equal((await updating).ok,true);const live=await rpc('getState',id),disk=JSON.parse(await readFile(q.filePath))
    state={live:live.hostLlmStreamAttempts.blocked,events:live.hostLlmStreamEvents.at(-1)?.blocked??null,disk:disk.blocked}
  },root,true)
  await service(async({rpc})=>{state.restart=(await rpc('getState',id)).hostLlmStreamAttempts.blocked},root,true)
  console.log('Q4',state);assert.deepEqual(state,{live:1,events:1,disk:1,restart:1})
})
test('Q5 Owner 的 RPC 与命令交错恢复，不能覆盖已落盘的新准入',{timeout:7000},async()=>{
  const root=await mkdtemp(join(base,'overlap-'));let state,forwarded=0
  await service(async({rpc,slash,send,q})=>{
    assert.equal(send(),true);forwarded++
    const a=Promise.withResolvers(),b=Promise.withResolvers(),aGo=Promise.withResolvers(),bGo=Promise.withResolvers()
    let writes=0;const write=q._atomicWrite.bind(q)
    q._atomicWrite=async payload=>{const pos=++writes;if(pos===1){a.resolve();await aGo.promise}if(pos===2){b.resolve();await bGo.promise}return write(payload)}
    const first=recovery(rpc);await a.promise;const second=Promise.resolve(slash('quota recover --confirm offline recovery'))
    const overlap=await Promise.race([b.promise.then(()=>true),second.then(()=>false),delay(250,false)])
    aGo.resolve();assert.equal((await first).ok,true)
    try{if(send())forwarded++}catch(err){assert.equal(err.code,'ORCHESTRATOR_REQUEST_LIMIT')}
    const mid=JSON.parse(await readFile(q.filePath)).used;bGo.resolve();const r=await second
    const live=(await rpc('getState',id)).hostLlmStreamAttempts.used,disk=JSON.parse(await readFile(q.filePath)).used
    state={overlap,second:r.kind,forwarded,mid,live,disk}
  },root,true)
  await service(async({rpc})=>{state.restart=(await rpc('getState',id)).hostLlmStreamAttempts.used},root,true)
  console.log('Q5',state);for(const k of ['mid','live','disk','restart'])assert.equal(state[k],forwarded,JSON.stringify(state))
})
function observe(plan,calls){
  const s=V.createVerifyState(plan);const workspaceRoot=join(base,'work')
  for(const [executedCmd,cwd=''] of calls){const hit=V.matchVerifyCallWithCwd({...s,workspaceRoot,executedCmd,rawArgs:{workdir:cwd}})
    if(!hit.matched)continue
    const verdict=V.resolveVerifyPendingResult({...s,workspaceRoot,pending:{...hit,subs:hit.matchedSubs},structured:{exitCode:0,signal:null,cwd:hit.expectedCallDir}})
    Object.assign(s,verdict)
  }return {required:s.requiredSubcommands,covered:s.matchedSubcommands,status:s.status}
}
const cmd='node --test',plan=`cd a && ${cmd} && cd ../b && ${cmd}`
for(const [key,desc,p,calls,expected] of [
  ['V0a','只跑 A 不能通过',plan,[[cmd,'a']],'not-observed'],
  ['V0b','分两条干净回执 A+B 应通过',plan,[[cmd,'a'],[cmd,'b']],'passed'],
  ['V4','同一条命令的两个目录均通过',plan,[[plan]],'passed'],
  ['V5','pytest node ID 中的双冒号不是目录前缀','pytest t.py::test_ok',[['pytest t.py::test_ok']],'passed'],
])test(`${key} ${desc}`,()=>{const r=observe(p,calls);assert.equal(r.status,expected,JSON.stringify(r))})
