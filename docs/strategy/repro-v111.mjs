// Diagnostic for dsh-orchestrator d875fc4. Node >=22. No network or model calls.
// Run from the repository root: node /path/to/repro-v111.mjs
// Or: node /path/to/repro-v111.mjs /path/to/dsh-orchestrator
// This prints observations, NOT a score. Exit 0 means the probe ran, not a release pass.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join, resolve, dirname, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
const repo = await realpath(resolve(process.argv[2] || '.'))
const pkg = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'))
assert.equal(pkg.name, 'dsh-orchestrator', 'Run in a trusted checkout of dsh-orchestrator')
const load = file => import(pathToFileURL(join(repo, file)).href)
const { OrchestratorStore } = await load('src/storage.js')
const { ContractStore } = await load('src/contract-store.js')
const { OrchestratorController } = await load('src/state-machine.js')
const { HostQuotaStore } = await load('src/quota-store.js')
const { wireOrchestratorHost } = await load('src/host-wiring.js')
const { rc10Host } = await load('tests/helpers/rc10-host.mjs')
const base = await realpath(tmpdir())
const root = await mkdtemp(join(base, 'orch111-probe-'))
const show = (label, data) => console.log(label, JSON.stringify(data))
const planner = {provider:'local', model:'planner'}, executor = {provider:'local', model:'executor'}
const llm = {listProviders:()=>[{id:'local'}]}
const config = {defaultEnabled:true, executionMode:'inline', contractMode:'on', planner, executor}
const submit = (agent, id) => ({ agent, callId:id, signal:new AbortController().signal })
async function fixture(id, run, shell='bash') {
  const storageDir = join(root, id, 'db'), cwd = join(root, id, 'project')
  await mkdir(cwd, {recursive:true})
  const store = new OrchestratorStore({storageDir}), contracts = new ContractStore({storageDir})
  await store.load(); store.updateGlobal(config)
  const ctrl = new OrchestratorController({store, contracts, llm})
  let model = planner
  const agent = {id, status:'idle', session:{id,header:{cwd}}, ctx:{tools:{get:n=>n===shell?{name:n}:undefined}},
    model:{current:()=>model,select:x=>{model=x}},steer:()=>true,followup:()=>true}
  ctrl.onAgentCreated(agent)
  const event = (type,data) => ctrl.onSessionEvent(agent.session,{type,data})
  const user = text => { event('turn/start',{turn:1}); ctrl.onInboxClaimed(agent,{source:{kind:'user'},content:[{type:'text',text}]},1) }
  // Use the project's session-event / tool-result contract with a simulated agent.
  async function tool(name, callId, args, act) {
    const exec = {agent,callId,name,arguments:Object.freeze(args)}
    event('tool/call',{callId,name,arguments:JSON.stringify(args)})
    const denied = ctrl.checkGuard(exec)
    if (denied) { show(id+' guard', {denied:denied.reason}); return false }
    const output = await act()
    ctrl.onToolResult(exec,{output,isError:output.exitCode!==0})
    event('tool/result',{callId,isError:output.exitCode!==0})
    return true
  }
  async function finish() {
    await ctrl.onTurnStopping({agent,turn:1}); await contracts.flush()
    const ledger = contracts.getCached(id)
    return {ledger:[ledger?.workStatus,ledger?.verificationStatus],progress:ctrl.getTaskProgress(id,()=>true)}
  }
  try { await run({id,ctrl,agent,cwd,user,tool,finish}) }
  finally { await store.flush(); await contracts.flush() }
}
// Execute only this probe's own tiny local Node tests. Never run package or model-supplied commands.
function localTest(cwd, name) {
  assert.ok(['compat.test.cjs','header.test.cjs','suite.test.cjs'].includes(name))
  const {NODE_OPTIONS, NODE_TEST_CONTEXT, ...env} = process.env
  const r = spawnSync(process.execPath,['--test',name],{cwd,encoding:'utf8',timeout:15000,env})
  if (r.error) throw r.error
  assert.ok([0,1].includes(r.status), r.stderr)
  return {exitCode:r.status,stdout:r.stdout,stderr:r.stderr}
}
async function baseline({id,ctrl,agent,cwd,user,tool,finish}) {
  const f = join(cwd,'format.cjs'), t = 'compat.test.cjs'
  await writeFile(f,`module.exports = x=>x==null?'':String(x)`)
  await writeFile(join(cwd,t),`const format=require('./format.cjs');require('node:test')('null is empty',()=>require('node:assert/strict').equal(format(null),''))`)
  user('重构格式化函数，确保空值仍返回空字符串。')
  const command = 'node --test '+t
  const sub = await ctrl.executeContract({action:'submit',plan:'重构格式化函数，保持空值行为',writeTargets:['format.cjs'],
    items:[{id:'compat',quote:'空值仍返回空字符串',expect:'format(null) 返回空字符串',checks:['baseline']}],
    checks:[{id:'baseline',when:'before',command}]},submit(agent,'submit'))
  if (!sub.ok) return show(id,{rejected:sub.error})
  let before
  if (!await tool('bash','test',{command},()=>{ before=localTest(cwd,t); assert.equal(before.exitCode,0); return before })) return
  if (!await tool('edit','e',{filePath:f},async()=>{await writeFile(f,`module.exports = x=>String(x)`);return {exitCode:0}})) return
  const rt = ctrl.runtime.get(id), rev = rt.contract.workRev, evidenceRev = rt.contractTracker.checks.get('baseline').workRev
  const status = await finish(), after = localTest(cwd,t)
  assert.equal(after.exitCode,1); assert.match(after.stdout,/null is empty/)
  show(id,{before:before.exitCode,independentAfter:after.exitCode,rev,evidenceRev,...status})
}
async function csv({id,ctrl,agent,cwd,user,tool,finish}) {
  const fullSuite=id.startsWith('csv-suite-'), fixNull=id==='csv-suite-fixed'
  const f=join(cwd,'export.cjs'), t=fullSuite?'suite.test.cjs':'header.test.cjs'
  const code=`exports.csv=r=>Object.keys(r).map((k,i)=>'C'+i).join(',')+'\\n'+Object.values(r).map(String).join(',');exports.json=JSON.stringify`
  await writeFile(f,code)
  const header=`const {csv,json}=require('./export.cjs'),test=require('node:test'),a=require('node:assert/strict'),row={姓名:'李',备注:null};test('中文表头',()=>a.equal(csv(row).split('\\n')[0],'姓名,备注'));`
  const extra=`test('空值',()=>a.equal(csv(row).split('\\n')[1],'李,'));test('JSON',()=>a.equal(json(row),JSON.stringify(row)))`
  await writeFile(join(cwd,t),header+(fullSuite?extra:''))
  const before=localTest(cwd,t); assert.equal(before.exitCode,1); assert.match(before.stdout,/中文表头/)
  user('导出 CSV 时保留中文列名，空值输出为空字符串，JSON 导出保持不变。')
  const command='node --test '+t
  const req = id!=='csv-explicit' ? {criteria:['保留中文列名','空值输出为空字符串','JSON 导出保持不变']} :
    {items:[{id:'columns',quote:'保留中文列名',expect:'中文表头不变',checks:['header']}]}
  const sub = await ctrl.executeContract({action:'submit',plan:'改进导出',writeTargets:['export.cjs'],...req,
    checks:[{id:fullSuite?'suite':'header',when:'after',command}]},submit(agent,'submit'))
  if (!sub.ok) return show(id,{rejected:sub.error})
  let edited = code.replace(".map((k,i)=>'C'+i)",'')
  if(fixNull) edited=edited.replace('.map(String)',".map(v=>v==null?'':String(v))")
  if (!await tool('edit','e',{filePath:f},async()=>{await writeFile(f,edited);return {exitCode:0}})) return
  let after
  if (!await tool('bash','test',{command},()=>{after=localTest(cwd,t);assert.equal(after.exitCode,fullSuite&&!fixNull?1:0);return after})) return
  const links=ctrl.runtime.get(id).contract.items.map(i=>i.checks)
  const status=await finish(), api=createRequire(import.meta.url)(f), row={姓名:'李',备注:null}, out=api.csv(row)
  show(id,{links,exit:[before.exitCode,after.exitCode],actual:out,acceptance:{header:out.split('\n')[0]==='姓名,备注',empty:out.split('\n')[1]==='李,',json:api.json(row)===JSON.stringify(row)},...status})
}
async function windows({id,ctrl,agent,cwd,user,tool}) {
  ctrl.platform='win32'
  // No allocation in Windows paths and no real Bash, pwsh, npm, Jest or pytest invocation.
  ctrl.artifactIsolation.getSessionRoot=()=> 'C:/Users/张三 Test/Temp/orch'
  const jest=id==='pwsh-jest', command=jest?'npm test':'pytest -q'
  if (jest) await writeFile(join(cwd,'package.json'),JSON.stringify({name:'test',scripts:{test:'jest --coverage'}}))
  user('运行测试')
  const sub=await ctrl.executeContract({action:'submit',plan:'运行测试',writeTargets:[],items:[{id:'one',quote:'运行测试',expect:'全过',checks:['ci']}],checks:[{id:'ci',when:'after',command}]},submit(agent,'submit'))
  const rt=ctrl.runtime.get(id)
  if (!sub.ok || jest) return show(id,{ok:sub.ok,error:sub.error,shell:rt?.contract?.executionPlan?.shell})
  const suggested=sub.summary?.match(/Isolation plan \(ci\): use `([^`]+)`/)?.[1] || rt.contract.executionPlan?.command
  if (!suggested) return show(id,{noAdvice:true,summary:sub.summary})
  const ran=await tool('pwsh','check',{command:suggested},()=>({exitCode:0,stdout:'1 passed'}))
  show(id,{bound:rt.contract.checks[0].command,suggested,mockSuccessSent:ran,status:rt.contractTracker.checks.get('ci').status})
}
async function strict() {
  for (const hideDisallowedToolsInPlan of [false,true]) {
    const store=new OrchestratorStore({storageDir:join(root,'strict')});store.scheduleSave=()=>{}
    store.updateGlobal({...config,executionMode:'auto',hideDisallowedToolsInPlan,enforceReadOnlyInPlan:true})
    const controller=new OrchestratorController({store,llm})
    const h=rc10Host({strict:true,controller,store});const names=h.snapshot().declarations.map(t=>t.name)
    const first=await h.step()
    show('strict',{hideDisallowedToolsInPlan,writeVisible:names.includes('write'),result:first.kind,reason:first.reason})
  }
}
async function backToPlanning() {
  const store = new OrchestratorStore({storageDir:join(root,'ordinary')});store.scheduleSave=()=>{}
  store.updateGlobal({...config,executionMode:'auto',contractMode:'off',finalReview:'off',hideDisallowedToolsInPlan:true,
    enforceReadOnlyInPlan:true,blockShellInPlan:true,stopTurnOnGuardViolation:true})
  const controller=new OrchestratorController({store,llm})
  const h=rc10Host({strict:false,controller,store,inherited:['edit','bash','cua_run_code']})
  const names=()=>h.snapshot().declarations.map(t=>t.name).filter(n=>['write','edit','bash','cua_run_code'].includes(n))
  const ask=(turn,text)=>controller.onInboxClaimed(h.agent,{source:{kind:'user'},content:[{type:'text',text}]},turn)
  ask(1,'tiny tweak'); const initial=names()
  const r=await controller.executeHandoff({plan:'tiny tweak',summary:'tweak',mode:'self',targetFiles:['a.txt']},{agent:h.agent,signal:h.signal})
  if(!r.handedOff) return show('back-to-planning',{error:r.error})
  const executing=names()
  await controller.onTurnStopping({agent:h.agent,turn:1});h.nextTurn();ask(2,'read and summarize')
  const firstSnapshot=names(),phase=store.getSession(h.agent.id).phase
  const step=await h.step({text:'read and summarize'}); const later=names()
  // Check the guard only if the captured tool set exposed write. No write is dispatched.
  const denied=firstSnapshot.includes('write')&&Boolean(h.check('write',{file_path:'a.txt',content:'probe'}))
  show('back-to-planning',{initial,executing,phase,firstSnapshot,step:step.kind,later,denied,cancels:h.cancels.length})
}
async function quota() {
  const storageDir=join(root,'quota');let forwarded=0
  async function boot(fault) {
    const hooks=[];const ctx={on:(name,fn,flags={})=>{if(name==='llm/stream'&&flags.global)flags.prepend?hooks.unshift(fn):hooks.push(fn);return ()=>{}},effect:f=>f(),agents:{list:()=>[]},tools:{guard:()=>()=>{},include:()=>()=>{}},systemPrompt:{section:()=>()=>{},getSectionOrder:()=>0},logger:{}}
    const q=new HostQuotaStore({storageDir}), init=await q.load(), noop={flush:async()=>{}}
    const wired=wireOrchestratorHost({ctx,controller:{},telemetry:noop,store:noop,defineTool:t=>t,maxHostModelAttempts:5,
      quotaPersistence:{...init,onUpdate(s){if(fault){fault=false;throw Object.assign(new Error('simulated ENOSPC'),{code:'ENOSPC'})}q.saveSync(s)}}})
    const stream=()=>hooks.reduceRight((next,f)=>()=>f(Object.freeze({messages:[]}),next),()=>++forwarded)()
    return {stream,init,snap:wired.readHostLlmStreamAttempts}
  }
  const a=await boot(true), errors=[]
  for (let i=0;i<2;i++){try{a.stream()}catch(e){errors.push(e.code||e.message)}}
  const b=await boot(false)
  show('quota',{forwarded,errors,restart:b.snap(),events:b.init.events.length,corrupt:b.init.corrupt})
}
try {
  console.log('dsh-orchestrator',pkg.version,'Node',process.version,'host: simulated')
  await fixture('before-only',baseline)
  await fixture('csv-explicit',csv)
  await fixture('csv-compact',csv)
  await fixture('csv-suite-broken',csv)
  await fixture('csv-suite-fixed',csv)
  await fixture('pwsh-jest',windows,'pwsh')
  await fixture('pwsh-pytest',windows,'pwsh')
  await strict();await backToPlanning();await quota()
} finally {
  assert.equal(await realpath(root),root);assert.equal(dirname(root),base)
  assert.match(basename(root),/^orch111-probe-[a-zA-Z0-9]{6}$/)
  await rm(root,{recursive:true,force:true})
}
