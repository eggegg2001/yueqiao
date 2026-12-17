import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {DEFAULT_CONFIG,buildPrompt,autoResumeError,AUTO_RESUME_LIMIT} from '../extension/lib/core.js';
import {makeModelProfile} from '../extension/lib/model-profiles.js';
import {connectionSignature,trialSignature} from '../extension/lib/validation.js';
import {prepareRestart,restartCount,startRunSession,runLimitReached,taskProgress,changeTaskTotal} from '../extension/lib/task-run.js';
import {createLimiter} from '../extension/lib/async.js';
import {taskSummary,taskEntries} from '../extension/lib/task-store.js';

// Exercise the real background message handlers with isolated in-memory storage.
// No browser tasks, network requests or grading submissions are performed.
const data={modelProfilesImported:true,networkModelCatalog:{providers:{DeepSeek:[{modelId:'stale-model'}]}}};let listener;
const event={addListener(){}};
globalThis.addEventListener=()=>{};
globalThis.chrome={
  storage:{local:{
    async setAccessLevel(){},
    async get(keys){return structuredClone(keys===null?data:Object.fromEntries((Array.isArray(keys)?keys:[keys]).filter(k=>k in data).map(k=>[k,data[k]])));},
    async set(values){Object.assign(data,structuredClone(values));},
    async remove(key){delete data[key];}
  },onChanged:event},
  runtime:{id:'profile-test',getURL:path=>'chrome-extension://profile-test/'+path,onMessage:{addListener(fn){listener=fn;}}},
  sidePanel:{async setPanelBehavior(){}},
  alarms:{async create(){},onAlarm:event},
  tabs:{onActivated:event,onUpdated:event,onRemoved:event},
  windows:{onFocusChanged:event}
};
await import('../extension/background.js');
const send=message=>new Promise((resolve,reject)=>listener(message,{id:chrome.runtime.id,url:chrome.runtime.getURL('panel.html')},response=>response.ok?resolve(response.data):reject(Error(response.error))));
await assert.rejects(send({type:'READ_MODEL_PROFILE',profileId:'missing'}),/已移除/);
assert.equal(data.networkModelCatalog,undefined);

test('remote catalogue updates are unsupported and cannot make a network request',async()=>{
  const original=globalThis.fetch;let called=false;
  globalThis.fetch=async()=>{called=true;throw Error('unexpected request');};
  try{await assert.rejects(send({type:'UPDATE_CATALOG'}));assert.equal(called,false);}
  finally{globalThis.fetch=original;}
});

test('review alerts ring until stopped, one alarm at a time, then release the audio context',async()=>{
  let audioListener,active=0,peak=0,tones=0,closed=0;
  class AudioContext {
    state='running';currentTime=0;destination={};
    constructor(){active++;peak=Math.max(peak,active);}
    async resume(){}
    async close(){active--;closed++;}
    createOscillator(){return {frequency:{},connect(){},start(){tones++;},stop(){}};}
    createGain(){return {gain:{setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){}};}
  }
  // Time is driven by the test: every pause is queued and released on demand, so
  // the loop cannot run away and the process always ends.
  const timers=[];
  const flush=async()=>{const queued=timers.splice(0);queued.forEach(fn=>fn());await new Promise(resolve=>setImmediate(resolve));};
  const source=await readFile(new URL('../extension/review-alert.js',import.meta.url),'utf8');
  runInNewContext(source,{AudioContext,setTimeout:(fn)=>{timers.push(fn);return 1;},clearTimeout(){},chrome:{runtime:{id:'test',onMessage:{addListener(fn){audioListener=fn;}}}}});
  const send=(type,eventId)=>new Promise(resolve=>audioListener({target:'review-alert',type,eventId},{id:'test'},resolve));
  assert.equal((await send('PLAY_REVIEW_ALERT','a')).ok,true);
  assert.equal(active,1,'an audio context opens for the alarm');
  // Three notes per burst, and it must keep going instead of beeping once.
  await flush();
  const firstBurst=tones;
  assert.ok(firstBurst>0,'the alarm sounds');
  await flush();
  assert.ok(tones>firstBurst,'the alarm repeats');
  // A second paper replaces the first alarm instead of stacking two of them.
  assert.equal((await send('PLAY_REVIEW_ALERT','b')).ok,true);
  assert.equal(peak,1,'only one audio context is ever running');
  await send('STOP_REVIEW_ALERT','b');
  await flush();
  const settled=tones;
  await flush();
  assert.equal(tones,settled,'stopping ends the alarm');
  assert.equal(active,0,'the audio context is released');
  assert.ok(closed>=1);
  assert.equal((await send('STOP_REVIEW_ALERT','b')).ok,true,'stopping twice is harmless');
});

const config={...DEFAULT_CONFIG,provider:'deepseek',baseUrl:'https://api.deepseek.com/v1',model:'deepseek-flash',apiKey:'test-key',maxScore:6,reference:'13千米',rubric:'答对得6分',limit:20,cardDelay:2,nextTimeout:120,imageTarget:{chain:['img']},scoreTargets:[{chain:['input']}],submitTarget:{chain:['button']}};
test('legacy runtime previews age out while failed archive writes retain their diagnostic fallback',()=>{
  const task={id:'old',config,status:'draft',consoleSeq:100,consoleEvents:[{seq:1},{seq:20},{seq:21},{seq:100}]};
  assert.deepEqual(taskEntries(task)['runtime:old'].consoleEvents.map(e=>e.seq),[21,100]);
  task.consoleArchiveError='写入失败';
  assert.deepEqual(taskEntries(task)['runtime:old'].consoleEvents,task.consoleEvents);
});
async function setup(){
  for(const key of Object.keys(data))delete data[key];
  data.modelProfilesImported=true;
  const profile=await makeModelProfile(config);data.modelProfiles=[profile];
  const task={id:'a',name:'任务A',tabId:1,status:'ready',config:structuredClone(config),updatedAt:1,history:[{id:'prior-record',submissionState:'clicked'}],logs:[],submitted:1,
    keyTest:{signature:await connectionSignature(config)},trial:{signature:await trialSignature(config),submitted:true,recordId:'prior-record'}};
  data['task:a']=task;data['task:b']={...structuredClone(task),id:'b',name:'任务B',tabId:2};
  data['task:unrelated']={...structuredClone(task),id:'unrelated',name:'其他任务',tabId:3,config:{...config,model:'other-model'}};
  return profile;
}
const task=id=>data['task:'+id];

// 0.15.122 §2.4 的题目切换检测由 B 实现，实现方式未定，runTask 可能多出新的顶层依赖。
// 沙箱按需补齐未注入的标识符（补成 async 空操作）并把名字交回测试，让失败指向契约，
// 而不是「少注入一个函数」这种嵌套错误。
async function productionRunSource(){
  const source=await readFile(new URL('../extension/background.js',import.meta.url),'utf8');
  return {runSource:source.slice(source.indexOf('async function runTask('),source.indexOf('\nasync function stopTask(')),source};
}
async function runProductionLoop(snapshot,dependencies){
  const {runSource}=await productionRunSource(),added=[];
  for(let attempt=0;;attempt++){
    const run=runInNewContext('('+runSource+')',{...dependencies,...Object.fromEntries(added.map(name=>[name,async()=>undefined]))});
    try{
      await run(structuredClone(snapshot),new AbortController().signal);
      return added;
    }catch(error){
      const name=/^([A-Za-z_$][\w$]*) is not defined$/.exec(String(error?.message||''))?.[1];
      if(!name||attempt>=12||added.includes(name))throw error;
      added.push(name);
    }
  }
}
function invalidated(id){assert.equal(task(id).keyTest,null);assert.equal(task(id).trial,null);assert.equal(task(id).status,'draft');assert.equal(task(id).history.length,1);assert.equal(task(id).submitted,1);}

test('deleting a selected profile clears all dependent tasks and blocks grading',async()=>{
  const profile=await setup();
  await send({type:'DELETE_MODEL_PROFILE',profileId:profile.id});
  assert.deepEqual(data.modelProfiles,[]);
  for(const id of ['a','b']){invalidated(id);assert.equal(task(id).config.model,'');assert.equal(task(id).config.apiKey,'');}
  assert.ok(task('unrelated').keyTest);
  await assert.rejects(send({type:'TRIAL',id:'a'}),/模型/);
  await assert.rejects(send({type:'START',id:'a'}),/模型/);
});

test('editing model or key invalidates all users from both wizard and settings',async()=>{
  for(const id of ['a',null])for(const change of [{model:'deepseek-chat'},{apiKey:'replacement-key'},{baseUrl:'https://new.test/v1'}]){
    const profile=await setup();
    await send({type:'SAVE_MODEL_PROFILE',id,profileId:profile.id,config:{...config,...change}});
    for(const affected of ['a','b']){invalidated(affected);for(const [key,value]of Object.entries(change))assert.equal(task(affected).config[key],value);}
    assert.ok(task('unrelated').keyTest);
    await assert.rejects(send({type:'TRIAL',id:'a'}),/连接测试/);
    await assert.rejects(send({type:'START',id:'a'}),/连接测试/);
  }
});

test('saving unchanged profiles preserves tests and deleting unrelated profiles does not affect them',async()=>{
  const profile=await setup(),before=structuredClone(task('a'));
  await send({type:'SAVE_MODEL_PROFILE',id:'a',profileId:profile.id,config});
  assert.deepEqual(task('a'),before);
  const other=await makeModelProfile({...config,model:'unused'});data.modelProfiles.push(other);
  await send({type:'DELETE_MODEL_PROFILE',profileId:other.id});assert.deepEqual(task('a'),before);
});

test('same provider and model support independent named profiles, including identical credentials',async()=>{
  await setup();
  const a=await send({type:'CREATE_MODEL_PROFILE',config:{...config,name:'DeepSeek 教研组',apiKey:'key-group'}});
  const b=await send({type:'CREATE_MODEL_PROFILE',config:{...config,name:'DeepSeek 个人',apiKey:'key-personal'}});
  const duplicate=await send({type:'CREATE_MODEL_PROFILE',config:{...config,name:'另一个配置',apiKey:'key-personal'}});
  assert.equal(new Set([a.profile.id,b.profile.id,duplicate.profile.id]).size,3);
  assert.equal(b.profile.name,'DeepSeek 个人');assert.equal(b.profile.apiKey,undefined);
  await send({type:'USE_MODEL_PROFILE',id:'a',profileId:a.profile.id});
  await send({type:'USE_MODEL_PROFILE',id:'b',profileId:b.profile.id});
  const originalB=structuredClone(task('b'));
  const changed=await send({type:'SAVE_MODEL_PROFILE',profileId:a.profile.id,config:{...config,name:'教研组新配置',apiKey:'rotated-key'}});
  assert.equal(changed.profile.id,a.profile.id);assert.equal(task('a').config.apiKey,'rotated-key');
  assert.equal(task('a').config.modelProfileId,a.profile.id);assert.deepEqual(task('b'),originalB);
  await send({type:'DELETE_MODEL_PROFILE',profileId:duplicate.profile.id});assert.deepEqual(task('b'),originalB);
  await send({type:'DELETE_MODEL_PROFILE',profileId:a.profile.id});assert.deepEqual(task('b'),originalB);assert.equal(task('a').config.model,'');
});

test('changing a selected credential detaches the task from the old saved profile',async()=>{
  const profile=await setup();await send({type:'USE_MODEL_PROFILE',id:'a',profileId:profile.id});
  await send({type:'SAVE',id:'a',config:{apiKey:'different-account'}});
  assert.equal(task('a').config.modelProfileId,'');
  await send({type:'DELETE_MODEL_PROFILE',profileId:profile.id});
  assert.equal(task('a').config.apiKey,'different-account');assert.equal(task('a').config.model,config.model);
});

test('copying a running task duplicates its tab and all settings, with independent progress and unique names',async()=>{
  await setup();const original=task('a');Object.assign(original,{origin:'https://school.test',url:'https://school.test/review',status:'running',wizardStep:6,consoleRun:{mode:'run'},pendingPick:null});
  const before=structuredClone(original);let nextTab=100;const duplicated=[];
  const saved={...chrome.tabs};
  Object.assign(chrome.tabs,{
    async get(id){return {id,status:'complete',url:original.url,title:'平台'};},
    async duplicate(id){duplicated.push(id);return {id:nextTab++,status:'complete',url:original.url,title:'平台'};},
    async update(id){return {id};},async remove(){}
  });
  try{
    const copy=await send({type:'COPY_TASK',id:'a'}),second=await send({type:'COPY_TASK',id:'a'});
    assert.deepEqual(duplicated,[1,1]);assert.notEqual(copy.tabId,original.tabId);assert.notEqual(second.tabId,copy.tabId);
    assert.equal(copy.name,'任务A 副本');assert.equal(second.name,'任务A 副本 2');
    assert.deepEqual(task(copy.id).config,before.config);assert.equal(copy.status,'draft');assert.equal(copy.wizardStep,5);
    assert.equal(copy.submitted,0);assert.deepEqual(copy.history,[]);assert.deepEqual(task(copy.id).logs,[]);
    assert.equal(copy.trial,null);assert.deepEqual(copy.keyTest,before.keyTest);assert.equal(copy.consoleRun,undefined);
    assert.deepEqual(task('a'),before);
    original.tabClosed=true;await assert.rejects(send({type:'COPY_TASK',id:'a'}),/标签页已关闭/);
  }finally{for(const key of Object.keys(chrome.tabs))delete chrome.tabs[key];Object.assign(chrome.tabs,saved);}
});

test('copying a task announces the duplicated tab so the task list highlights the copy',async()=>{
  await setup();const original=task('a');Object.assign(original,{origin:'https://school.test',url:'https://school.test/review',status:'ready',wizardStep:6,pendingPick:null});
  const tabs={...chrome.tabs},runtime=chrome.runtime,messages=[];
  Object.assign(chrome.tabs,{
    async get(id){return {id,status:'complete',url:original.url,title:'平台',active:true};},
    async duplicate(){return {id:101,status:'complete',url:original.url,title:'平台',active:true};},
    async update(){},async remove(){}
  });
  chrome.runtime={...runtime,sendMessage:async message=>{messages.push(message);}};
  try{
    const copy=await send({type:'COPY_TASK',id:'a'});
    assert.deepEqual(messages.filter(m=>m.type==='TASK_TAB_ACTIVATED').at(-1),{type:'TASK_TAB_ACTIVATED',id:copy.id});
  }finally{for(const key of Object.keys(chrome.tabs))delete chrome.tabs[key];Object.assign(chrome.tabs,tabs);chrome.runtime=runtime;}
});

test('copied iframe targets point to the duplicated frame, never the original frame ID',async()=>{
  await setup();Object.assign(task('a'),{origin:'https://school.test',url:'https://school.test/review',wizardStep:6});
  for(const target of [task('a').config.imageTarget,...task('a').config.scoreTargets,task('a').config.submitTarget])Object.assign(target,{frameId:7,frameOrigin:'https://frame.test'});
  const tabs={...chrome.tabs},scripting=chrome.scripting;
  Object.assign(chrome.tabs,{async get(id){return {id,status:'complete',url:'https://school.test/review'};},async duplicate(){return {id:101,status:'complete',url:'https://school.test/review'};},async update(){},async remove(){}});
  chrome.scripting={async executeScript({target}){return [{frameId:target.tabId===1?7:27,result:{path:'0/1',origin:'https://frame.test'}}];}};
  try{
    const copy=await send({type:'COPY_TASK',id:'a'});
    for(const target of [copy.config.imageTarget,...copy.config.scoreTargets,copy.config.submitTarget])assert.equal(target.frameId,27);
    assert.equal(task('a').config.imageTarget.frameId,7);
  }finally{for(const key of Object.keys(chrome.tabs))delete chrome.tabs[key];Object.assign(chrome.tabs,tabs);chrome.scripting=scripting;}
});

test('profile mutations cannot change an active task or partially update other tasks',async()=>{
  for(const status of ['running','trial','testing'])for(const type of ['SAVE_MODEL_PROFILE','DELETE_MODEL_PROFILE']){
    const profile=await setup();task('b').status=status;
    const before=structuredClone(data);
    await assert.rejects(send({type,id:'a',profileId:profile.id,config:{...config,apiKey:'new-key'}}),/先暂停/);
    assert.deepEqual(data,before);
  }
});

test('OCR profiles are cleared too, while completed tasks keep their completed status',async()=>{
  const profile=await setup();
  task('b').config={...config,provider:'custom',baseUrl:'https://scorer.test/v1',model:'text-model',gradingMode:'ocr',ocrProvider:config.provider,ocrBaseUrl:config.baseUrl+'/',ocrModel:config.model,ocrApiKey:config.apiKey};
  task('a').status='completed';
  await send({type:'DELETE_MODEL_PROFILE',profileId:profile.id});
  assert.equal(task('a').status,'completed');assert.equal(task('a').keyTest,null);
  invalidated('b');assert.equal(task('b').config.ocrModel,'');assert.equal(task('b').config.ocrApiKey,'');assert.equal(task('b').config.model,'text-model');
});

test('saved topic changes immediately reach the next grading prompt and invalidate only the trial',async()=>{
  await setup();const connection=structuredClone(task('a').keyTest);
  const saved=await send({type:'SAVE',id:'a',config:{reference:'新参考答案：14千米',rubric:'答14千米得满分',maxScore:8,material:'新的题干'},wizardStep:6});
  assert.equal(saved.config.reference,'新参考答案：14千米');
  assert.deepEqual(saved.keyTest,connection);assert.equal(saved.trial,null);
  const prompt=buildPrompt(task('a').config);
  for(const text of ['新参考答案：14千米','答14千米得满分','新的题干'])assert.ok(prompt.includes(text));
  assert.equal(task('b').config.reference,config.reference);
});

test('live question and time updates retain running state; AI, targets and incomplete criteria are rejected',async()=>{
  await setup();task('a').status='running';
  await send({type:'SAVE',id:'a',config:{reference:'实时更新的参考答案',rubric:'实时更新的评分标准',maxScore:8,cardDelay:3,nextTimeout:90}});
  assert.equal(task('a').status,'running');assert.ok(task('a').keyTest);assert.equal(task('a').trial,null);
  assert.ok(buildPrompt(task('a').config).includes('实时更新的参考答案'));
  assert.equal(task('a').config.cardDelay,3);
  const before=structuredClone(task('a'));
  for(const patch of [{model:'other-model'},{apiKey:'other-key'},{imageTarget:{}},{rounds:2}])await assert.rejects(send({type:'SAVE',id:'a',config:patch}),/先暂停/);
  for(const patch of [{reference:''},{maxScore:0}])await assert.rejects(send({type:'SAVE',id:'a',config:patch}));
  assert.deepEqual(task('a'),before);
  await send({type:'SAVE',id:'a',config:{rubric:''}});assert.equal(task('a').config.rubric,'','评分标准可以留空');
  await send({type:'SAVE',id:'a',config:{}});assert.equal(task('a').status,'running');
});

test('saving an old task removes its obsolete paper-count limit',async()=>{
  await setup();assert.equal(task('a').config.limit,20);
  const saved=await send({type:'SAVE',id:'a',config:{limit:1}});
  assert.equal(Object.hasOwn(saved.config,'limit'),false);
  assert.equal(Object.hasOwn(task('a').config,'limit'),false);
  assert.ok(task('a').keyTest);assert.ok(task('a').trial);
});

test('the production loop obeys its finite session quota and ignores obsolete limits',async()=>{
  for(const limit of [undefined,'',1,2]){
    const snapshot={id:'loop',submitted:0,runSession:{startSubmitted:0,limit:3},config:{limit,cardDelay:0},history:[]},seen=[];
    const added=await runProductionLoop(snapshot,{
      validateTask:async()=>{},getTask:async()=>structuredClone(snapshot),syncMarks:async()=>{},trace:async()=>{},log:async()=>{},runLimitReached,gradingSlots:createLimiter(3),lock:async(id,fn)=>fn(),
      patch:async(id,patch)=>Object.assign(snapshot,patch),stableImage:async()=>({hash:'image-'+snapshot.submitted}),
      gradeWithConversation:async(task,image)=>{seen.push(image.hash);return {scores:[6]};},
      submitGraded:async(task,image)=>{snapshot.submitted++;snapshot.history.push({imageHash:image.hash});},
      wait:async()=>{}
    });
    assert.deepEqual(seen,['image-0','image-1','image-2'],`new runTask dependencies: ${added.join(', ')||'none'}`);assert.equal(snapshot.submitted,3);
    assert.equal(snapshot.status,'completed');
  }
});

test('production rejects missing or unlimited sessions before acquiring images or calling AI',async()=>{
  const source=await readFile(new URL('../extension/background.js',import.meta.url),'utf8');
  const runSource=source.slice(source.indexOf('async function runTask('),source.indexOf('\nasync function stopTask('));
  const sessions=[undefined,...[null,undefined,'',' ',Infinity,'Infinity',0,-1,1.5,NaN].map(limit=>({startSubmitted:0,limit}))];
  for(const runSession of sessions){
    const snapshot={id:'invalid',submitted:0,config:{paperCount:'3'},runSession},seen=[];
    const run=runInNewContext('('+runSource+')',{
      validateTask:async()=>{},getTask:async()=>structuredClone(snapshot),runLimitReached,
      patch:async()=>seen.push('patch'),stableImage:async()=>seen.push('image'),
      gradeWithConversation:async()=>seen.push('AI'),submitGraded:async()=>seen.push('submit')
    });
    await assert.rejects(run(snapshot,new AbortController().signal),/份数/);
    assert.deepEqual(seen,[]);
    if(runSession)assert.throws(()=>startRunSession({...snapshot,status:'paused'}),/份数/);
  }
});

test('restart preparation preserves completed records, tests and old session until actually starting',async()=>{
  await setup();task('a').status='completed';const before=structuredClone(task('a'));
  const prepared=await send({type:'PREPARE_RESTART',id:'a'});
  assert.equal(prepared.status,'completed');assert.equal(prepared.wizardStep,6);assert.equal(prepared.restartPlan.count,'');
  for(const key of ['history','submitted','keyTest','trial'])assert.deepEqual(prepared[key],before[key]);
  await send({type:'SAVE',id:'a',config:{},restartCount:'3'});assert.equal(task('a').restartPlan.count,'3');
  assert.equal(task('a').config.restartCount,undefined);
  const session=startRunSession(task('a'));assert.equal(session.limit,3);assert.equal(session.startSubmitted,1);
  assert.equal(runLimitReached({...task('a'),runSession:session,submitted:3}),false);
  assert.equal(runLimitReached({...task('a'),runSession:session,submitted:4}),true);
  await assert.rejects(send({type:'PREPARE_RESTART',id:'b'}),/已结束/);
  task('b').status='completed';task('b').tabClosed=true;
  await assert.rejects(send({type:'PREPARE_RESTART',id:'b'}),/标签页已关闭/);
});

test('restart quantities require a positive integer and pause/resume preserves session progress',()=>{
  for(const invalid of ['0','-1','1.5','abc','Infinity','9007199254740992'])assert.throws(()=>restartCount(invalid),/整数/);
  assert.equal(restartCount('3'),3);for(const blank of ['',null,undefined,' '])assert.throws(()=>restartCount(blank),/请填写/);
  const completed={status:'completed',submitted:12,restartPlan:{count:'2'},history:[{id:'old'}]};
  const session=startRunSession(completed);
  const paused={...completed,status:'paused',submitted:13,restartPlan:null,runSession:session};
  assert.deepEqual(startRunSession(paused),session);assert.equal(runLimitReached(paused),false);
  assert.equal(runLimitReached({...paused,submitted:14}),true);
  assert.throws(()=>startRunSession({...completed,restartPlan:{count:''}}),/请填写/);
  assert.throws(()=>runLimitReached({...paused,runSession:{...session,limit:null},submitted:999999}),/请填写/);
  for(const startSubmitted of [-1,NaN,undefined,2.5])assert.throws(()=>startRunSession({...paused,runSession:{...session,startSubmitted}}),/进度无效/);
  assert.throws(()=>startRunSession({...completed,restartPlan:null}),/请填写/);
});

test('initial formal quantity persists without invalidating tests and limits only new submissions',async()=>{
  await setup();const before=structuredClone(task('a'));
  await send({type:'SAVE',id:'a',config:{paperCount:'2'}});
  assert.equal(task('a').config.paperCount,'2');
  assert.deepEqual(task('a').keyTest,before.keyTest);assert.deepEqual(task('a').trial,before.trial);
  const session=startRunSession(task('a'));
  assert.equal(session.limit,2);assert.equal(session.startSubmitted,1);
  assert.equal(runLimitReached({...task('a'),runSession:session,submitted:2}),false);
  assert.equal(runLimitReached({...task('a'),runSession:session,submitted:3}),true);
  assert.deepEqual(startRunSession({...task('a'),status:'paused',runSession:session}),session);
  for(const paperCount of ['',null,undefined,' '])assert.throws(()=>startRunSession({...task('a'),config:{paperCount}}),/请填写/);
  for(const paperCount of ['0','-1','1.5','abc'])assert.throws(()=>startRunSession({...task('a'),config:{paperCount}}),/整数/);
});

test('START never starts new or paused legacy tasks with an invalid quantity',async()=>{
  for(const value of ['',null,undefined,' ',Infinity,'Infinity',0,-1,1.5]){
    await setup();const t=task('a'),before=structuredClone(t);
    t.config.paperCount=value;
    await assert.rejects(send({type:'START',id:'a'}),/份数/);
    assert.equal(t.status,before.status);assert.equal(t.submitted,before.submitted);
    t.status='paused';t.config.paperCount='3';t.runSession={startSubmitted:0,limit:value};
    await assert.rejects(send({type:'START',id:'a'}),/份数/);
    assert.equal(t.status,'paused');assert.equal(t.submitted,before.submitted);
  }
});

test('task summaries require a finite quantity even after all other configuration is complete',async()=>{
  await setup();const t=task('a');t.wizardStep=6;
  assert.equal(taskSummary(t).configurationIncomplete,true);
  t.config.paperCount='5';assert.equal(taskSummary(t).configurationIncomplete,false);
  t.status='paused';t.runSession={startSubmitted:0,limit:null};
  assert.equal(taskSummary(t).configurationIncomplete,true);
  t.status='completed';assert.equal(taskSummary(t).configurationIncomplete,false);
});

test('editing task totals validates latest progress and preserves session, tests and other tasks',async()=>{
  await setup();const a=task('a');a.status='paused';a.submitted=14;a.runSession={startedAt:123,startSubmitted:11,limit:10};
  const before=structuredClone(a),other=structuredClone(task('b'));
  assert.deepEqual(taskProgress(a),{done:3,total:10});
  await assert.rejects(send({type:'SET_TASK_TOTAL',id:'a',total:'2'}),/不能小于已阅卷的 3 份/);
  assert.deepEqual(task('a'),before);
  for(const total of ['0','-1','2.5','abc'])await assert.rejects(send({type:'SET_TASK_TOTAL',id:'a',total}),/整数/);
  const edited=await send({type:'SET_TASK_TOTAL',id:'a',total:'5'});
  assert.deepEqual(edited.runSession,{...before.runSession,limit:5});
  for(const key of ['history','submitted','keyTest','trial'])assert.deepEqual(task('a')[key],before[key]);
  assert.deepEqual(task('b'),other);assert.equal(edited.status,'paused');
  task('a').submitted=15;
  await assert.rejects(send({type:'SET_TASK_TOTAL',id:'a',total:'3'}),/已阅卷的 4/);
  await send({type:'SET_TASK_TOTAL',id:'a',total:'4'});assert.ok(runLimitReached(task('a')));
  await assert.rejects(send({type:'SET_TASK_TOTAL',id:'a',total:''}),/请填写/);assert.deepEqual(taskProgress(task('a')),{done:4,total:4});
  assert.equal(runLimitReached(task('a')),true);
  assert.deepEqual(changeTaskTotal({submitted:0,config:{}},'2'),{config:{paperCount:'2'}});
  task('a').status='trial';await assert.rejects(send({type:'SET_TASK_TOTAL',id:'a',total:'5'}),/测试完成/);
});

test('lowering the total during an AI request prevents its late reply from submitting beyond the new total',async()=>{
  const snapshot={id:'quota-edit',status:'running',submitted:4,config:{cardDelay:0},history:[],runSession:{startSubmitted:1,limit:10}};
  let submissions=0;
  const added=await runProductionLoop(snapshot,{
    validateTask:async()=>{},getTask:async()=>structuredClone(snapshot),syncMarks:async()=>{},trace:async()=>{},log:async()=>{},runLimitReached,gradingSlots:createLimiter(3),lock:async(id,fn)=>fn(),
    patch:async(id,patch)=>Object.assign(snapshot,patch),stableImage:async()=>({hash:'late-reply'}),
    gradeWithConversation:async()=>{snapshot.runSession.limit=3;return {scores:[6]};},
    submitGraded:async()=>{submissions++;},wait:async()=>{}
  });
  assert.equal(submissions,0,`new runTask dependencies: ${added.join(', ')||'none'}`);assert.equal(snapshot.status,'completed');
});

test('restarted production loop submits exactly the requested new papers without discarding history',async()=>{
  const snapshot={id:'restarted',submitted:11,status:'running',config:{cardDelay:0},history:Array.from({length:11},(_,i)=>({imageHash:'old-'+i})),runSession:{startSubmitted:11,limit:2}},seen=[];
  const added=await runProductionLoop(snapshot,{
    validateTask:async()=>{},getTask:async()=>structuredClone(snapshot),syncMarks:async()=>{},trace:async()=>{},log:async()=>{},runLimitReached,gradingSlots:createLimiter(3),lock:async(id,fn)=>fn(),
    patch:async(id,patch)=>Object.assign(snapshot,patch),stableImage:async task=>({hash:'new-'+snapshot.submitted}),
    gradeWithConversation:async(task,image)=>{seen.push(image.hash);return {scores:[6]};},
    submitGraded:async(task,image)=>{snapshot.submitted++;snapshot.history.push({imageHash:image.hash});},wait:async()=>{}
  });
  assert.deepEqual(seen,['new-11','new-12'],`new runTask dependencies: ${added.join(', ')||'none'}`);assert.equal(snapshot.history.length,13);assert.equal(snapshot.status,'completed');
});
test('the production loop automatically continues after a page refresh or rejected score fill',async()=>{
  const snapshot={id:'auto',submitted:0,runSession:{startSubmitted:0,limit:1},config:{cardDelay:0},history:[],status:'running'},gradedImages=[],submits=[];
  let first=true;
  await runProductionLoop(snapshot,{
    validateTask:async()=>{},getTask:async()=>structuredClone(snapshot),syncMarks:async()=>{},trace:async()=>{},log:async()=>{},finishConversation:async()=>{},
    runLimitReached,gradingSlots:createLimiter(3),lock:async(id,fn)=>fn(),autoResumeError,AUTO_RESUME_LIMIT,
    patch:async(id,patch)=>Object.assign(snapshot,patch),stableImage:async()=>({hash:'paper-1'}),
    verifyPaperImage:async()=>({hash:'paper-1'}),
    gradeWithConversation:async(task,image)=>{gradedImages.push(image.hash);return {scores:[6]};},
    submitGraded:async(task,image)=>{submits.push(image.hash);if(first){first=false;throw new Error('页面未接受填入的分数，已停止提交');}snapshot.submitted++;snapshot.history.push({imageHash:image.hash});},
    wait:async()=>{}
  });
  assert.deepEqual(submits,['paper-1','paper-1'],'the same paper is filled again without asking the AI twice');
  assert.deepEqual(gradedImages,['paper-1']);
  assert.equal(snapshot.submitted,1);assert.equal(snapshot.status,'completed');
});

test('a page change moves the automatic retry to the new paper instead of reusing stale grading',async()=>{
  const snapshot={id:'auto2',submitted:0,runSession:{startSubmitted:0,limit:1},config:{cardDelay:0},history:[],status:'running'},gradedImages=[],submits=[];
  let first=true,current='paper-1';
  await runProductionLoop(snapshot,{
    validateTask:async()=>{},getTask:async()=>structuredClone(snapshot),syncMarks:async()=>{},trace:async()=>{},log:async()=>{},finishConversation:async()=>{},
    runLimitReached,gradingSlots:createLimiter(3),lock:async(id,fn)=>fn(),autoResumeError,AUTO_RESUME_LIMIT,
    patch:async(id,patch)=>Object.assign(snapshot,patch),stableImage:async()=>({hash:current}),
    verifyPaperImage:async()=>({hash:current}),
    gradeWithConversation:async(task,image)=>{gradedImages.push(image.hash);return {scores:[6]};},
    submitGraded:async(task,image)=>{submits.push(image.hash);if(first){first=false;current='paper-2';throw new Error('AI 评分期间答题图片或页面已变化，未执行填分提交');}snapshot.submitted++;snapshot.history.push({imageHash:image.hash});},
    wait:async()=>{}
  });
  assert.deepEqual(gradedImages,['paper-1','paper-2']);assert.deepEqual(submits,['paper-1','paper-2']);
  assert.equal(snapshot.submitted,1);assert.equal(snapshot.status,'completed');
});
