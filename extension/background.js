import { DEFAULT_CONFIG, validateConfig, validateModelSettings, validateScoringSettings, textSimilarity, digest, redact, jsonObjects, apiUrl, autoResumeError, AUTO_RESUME_LIMIT } from './lib/core.js';
import { grade, request, listModels, connectWithRetry } from './lib/ai.js';
import { ocrConfig, resolveModelConfig, requiresKey } from './lib/models.js';
import {makeModelProfile,publicModelProfile,modelProfilePatch,modelProfileChange,invalidateModelTests,sameModelConnection} from './lib/model-profiles.js';
import {sourceSummary,consoleValue,targetDetails,previewTrace} from './lib/console.js';
import {connectionParts,scoringConnectionHolds,ocrConnectionHolds,trialSignature,updateValidation,isLiveConfigUpdate} from './lib/validation.js';
import { createLimiter,pageCommand } from './lib/async.js';
import {waitForStableImage,retryPageRead} from './lib/image-wait.js';
import {appendTraces,readTraces,appendDeveloper,readDeveloper,archiveTask,archivedTask,archivedTasks,purgeArchivedTask,savePaper,savePaperTurn,patchPaperTurn,readPaper,savePaperResult,migrateStoredData,saveRecord,readRecord,hasRecordHash,queryStored,readLog,importTaskHistory,readTraceTail,countGradingTraces,recoverTaskHistory} from './lib/trace-store.js';
import {locationStatus,setActiveLocation} from './lib/data-location.js';
import {defaultTaskName,validateTaskName} from './lib/task-names.js';
import {prepareRestart,startRunSession,runLimitReached,changeTaskTotal} from './lib/task-run.js';
import {taskEntries,writeTask,readTask,listTasks,registerTask,removeTask,listTaskSummaries,taskIds} from './lib/task-store.js';
import {playReviewAlert,stopReviewAlert,showReviewBadge,clearReviewBadge,blinkReviewBadge,notifyReview,clearReviewNotification,reviewSoundEnabled} from './lib/review-alert.js';
import {sealText,openText,sealConfig,openConfig,sealProfiles,openProfiles} from './lib/secret-vault.js';

// The alarm belongs to the extension chrome, not to the panel: the sidebar can be
// closed or the tab in the background when a paper stops for review.
const reviewAlarms=new Set(), silencedReviews=new Set();
// 老师已经在那张答题卡所在的阅卷标签页上时，复核提示音直接不响：不用在阅桥里
// 打开任务，也不需要点任何按钮。
async function taskTabIsActive(task){
  try{
    const tab=await chrome.tabs.get(task.tabId);
    if(!tab?.active)return false;
    const win=await chrome.windows.get(tab.windowId);
    return Boolean(win?.focused);
  }catch{return false;}
}
async function silenceAlarmOnActiveTab(){
  if(!reviewAlarms.size)return;
  const tab=await currentPage().catch(()=>null);
  if(!tab)return;
  for(const task of await allTasks()) if(reviewAlarms.has(task.id)&&task.tabId===tab.id) await stopReviewAlarm(task.id);
}
// 人工复核和其他导致任务暂停的情况共用同一套提醒：标签页未在看时才响铃，
// 并伴随扩展图标闪烁与系统通知。
async function startPauseAlarm(task,title,message,badgeTitle='阅桥：任务需要处理'){
  reviewAlarms.add(task.id);
  if(await taskTabIsActive(task)){silencedReviews.add(task.id);return;}
  void notifyReview(task.id,title,message);
  if(silencedReviews.has(task.id))return;
  void blinkReviewBadge(6,badgeTitle);
  if(!await reviewSoundEnabled())return;
  await playReviewAlert(task.id);
}
async function startReviewAlarm(task,detail){
  await startPauseAlarm(task,'需要人工复核',`任务「${task.name}」有一份答卷没有填分，打开阅桥核对。`,'阅桥：有答卷等待人工复核');
}
async function stopReviewAlarm(id){
  const ids=id?[id]:[...reviewAlarms];
  for(const taskId of ids){
    reviewAlarms.delete(taskId);
    silencedReviews.add(taskId);
    await stopReviewAlert(taskId).catch(()=>{});
    await clearReviewNotification(taskId);
  }
  // Only clear the icon when no other task is still waiting.
  if(!reviewAlarms.size)await clearReviewBadge();
}
import {createWebsiteClient} from './lib/site-info.js';

const runners = new Map(), runnerDone = new Map(), locks = new Map();
const gradingSlots=createLimiter(3);
let storageMaintenance=null,storageMigration={running:false,scanned:0,moved:0};
let websiteClient;
function website(){return websiteClient ||=createWebsiteClient({storage:chrome.storage.local,version:chrome.runtime.getManifest().version});}
// Floating previews use a bounded memory cache. Record images are separately
// archived in IndexedDB; never reload an old URL that may now show another paper.
const chatImages = new Map();
let executionRevision=0;
const executionUpdates=new Map();
async function executionOwner(tabId){const task=(await allTasks()).filter(t=>t.tabId===tabId&&t.consoleRun&&t.consoleRun.mode!=='test').sort((a,b)=>Number(['running','trial'].includes(b.status))-Number(['running','trial'].includes(a.status)) || (b.consoleRun.startedAt-a.consoleRun.startedAt))[0];return task?getTask(task.id):null;}
function developer(message,details={},status='info'){return appendDeveloper({at:Date.now(),phase:'extension',status,message,details:consoleValue(details,[],{full:true})}).catch(()=>{});}
addEventListener('error',e=>void developer('后台未捕获异常',{message:e.message,stack:e.error?.stack},'error'));
addEventListener('unhandledrejection',e=>void developer('后台 Promise 未处理异常',{message:String(e.reason?.message||e.reason),stack:e.reason?.stack},'error'));
function executionState(task){
  if(!task.consoleRun || task.consoleRun.mode==='test')return null;
  const {id,name,status,phase,error,consoleRun,consoleEvents,consoleSeq,consoleArchiveError,conversation,executionPosition,executionDebugPosition}=task;
  executionRevision=Math.max(executionRevision+1,Date.now()*1000);
  return {id,name,status,phase,error,traceErrorAt:task.traceErrorAt,consoleRun,consoleEvents:(consoleEvents||[]).filter(e=>['trial','run'].includes(e.mode)),consoleSeq,consoleArchiveError,conversation,executionPosition,executionDebugPosition,maxScore:task.config.maxScore,requestTimeout:Number(task.config.requestTimeout),revision:executionRevision};
}
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area!=='local')return;
  for(const [key,change] of Object.entries(changes)){
    if(!key.startsWith('task:'))continue;
    const task=change.newValue;
    if(!task){clearTimeout(executionUpdates.get(change.oldValue?.id));executionUpdates.delete(change.oldValue?.id);if(change.oldValue)void chrome.tabs.sendMessage(change.oldValue.tabId,{type:'EXECUTION_REMOVE',id:change.oldValue.id},{frameId:0}).catch(()=>{});continue;}
    if(!task.consoleRun || task.consoleRun.mode==='test')continue;
    // Refresh the task that changed, never whichever task is newest on its tab.
    const previous=executionUpdates.get(task.id);if(previous)clearTimeout(previous);
    executionUpdates.set(task.id,setTimeout(async()=>{
      executionUpdates.delete(task.id);
      const fresh=await getTask(task.id).catch(()=>null);if(!fresh)return;
      const state=executionState(fresh);if(state)void chrome.tabs.sendMessage(task.tabId,{type:'EXECUTION_UPDATE',task:state},{frameId:0}).catch(()=>{});
    },120));
  }
});
async function cacheChatImage(task, image) {
  const key = `${task.id}:${image.hash}`;
  if(chatImages.has(key))return;
  // Floating windows need a readable preview, not six decoded full-size scans.
  // The original bytes remain in the paper archive for detail/export.
  let preview=image.dataUrl;
  const longest=Math.max(image.width,image.height);
  if(!image.intrinsicSize||longest>1000){
    try{
      const scale=image.intrinsicSize?1000/longest:1;
      const options=image.intrinsicSize?{resizeWidth:Math.max(1,Math.round(image.width*scale)),resizeHeight:Math.max(1,Math.round(image.height*scale))}:{};
      const bitmap=await createImageBitmap(await (await fetch(image.dataUrl)).blob(),options);
      try{
        if(image.intrinsicSize||Math.max(bitmap.width,bitmap.height)>1000){
          const ratio=Math.min(1,1000/Math.max(bitmap.width,bitmap.height));
          const canvas=new OffscreenCanvas(Math.max(1,Math.round(bitmap.width*ratio)),Math.max(1,Math.round(bitmap.height*ratio)));
          canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
          preview=dataUrl(new Uint8Array(await (await canvas.convertToBlob({type:'image/jpeg',quality:.85})).arrayBuffer()),'image/jpeg');
        }
      }finally{bitmap.close();}
    }catch{}
  }
  chatImages.set(key,preview);
  let size = [...chatImages.values()].reduce((sum, value) => sum + value.length, 0);
  while ((size > 12 * 1024 * 1024 || chatImages.size>12) && chatImages.size > 1) {
    const oldest = chatImages.keys().next().value; size -= chatImages.get(oldest).length; chatImages.delete(oldest);
  }
}
const keyOf = id => `task:${id}`;
const demoUrl = () => chrome.runtime.getURL('demo/index.html');
const isDemo = url => typeof url === 'string' && url.split(/[?#]/)[0] === demoUrl();
const canGrade = url => /^https?:/.test(url || '') || isDemo(url);
// Some pages leave document.title empty; Chrome then reports the URL as the tab
// title. Show a page name (the real title, or the site host) instead of a link.
function tabPageName(title,url,fallback='阅卷页面'){
  const text=String(title||'').trim();
  if(text&&!/^(https?:\/\/|chrome-extension:\/\/|file:\/\/)/i.test(text))return text;
  try{return new URL(url).hostname||fallback;}catch{return fallback;}
}
async function browserWindow() {
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const saved = (await chrome.storage.session.get('browserWindowId')).browserWindowId;
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const target = windows.find(w => w.focused) || windows.find(w => w.id === saved) || windows.find(w => w.id === last?.id);
  if (!target) throw new Error('请先打开 Chrome 浏览器窗口');
  return target;
}
async function currentPage() {
  const window = await browserWindow();
  const [tab] = await chrome.tabs.query({ windowId: window.id, active: true });
  if (!tab) throw new Error('请先切换到阅卷页面');
  return tab;
}
// Activating a task's tab must not bounce back to the panel as if the user had
// switched tabs themselves, otherwise a focus request can echo forever.
let lastAutoActivation=null;
async function focusTaskPage(task) {
  const tab = await tabFor(task);
  lastAutoActivation={tabId:tab.id,at:Date.now()};
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}
// A task tab only counts as a grading page while it is still on the task's own
// site. An ordinary page that happens to share the tab id must not highlight.
function taskOnTab(task, tab) {
  if (!tab || task.tabId !== tab.id || task.tabClosed || task.deletedAt) return false;
  const url = tab.url || tab.pendingUrl;
  if (!canGrade(url)) return false;
  try { return new URL(url).origin === (task.origin || new URL(task.url).origin); } catch { return false; }
}
async function notifyTaskTab(tabId){
  try{
    if(lastAutoActivation?.tabId===tabId&&Date.now()-lastAutoActivation.at<2000)return;
    await ready;
    const tab=await chrome.tabs.get(tabId).catch(()=>null);
    if(!tab?.active)return;
    const task=(await listTaskSummaries()).filter(item=>taskOnTab(item,tab)).sort((a,b)=>b.updatedAt-a.updatedAt)[0];
    // Nobody may be listening; a closed panel is not an error. Send null when
    // the active tab is not a task page so the list clears its highlight.
    await chrome.runtime.sendMessage({type:'TASK_TAB_ACTIVATED',id:task?.id||null});
  }catch{}
}
const clone = value => structuredClone(value);
function scrubSecrets(value,config) {
  let text=String(value || '');
  for(const key of [config.apiKey,config.ocrApiKey].filter(Boolean).sort((a,b)=>b.length-a.length)) text=text.split(key).join('***');
  return text;
}
const allTasks=listTasks;
const getTask=readTask;
async function savedModelProfiles() {return openProfiles((await chrome.storage.local.get('modelProfiles')).modelProfiles || []);}
async function saveModelProfiles(profiles){await chrome.storage.local.set({modelProfiles:await sealProfiles(profiles)});}
function profileName(input,profile,profiles) {
  const name=String(input||'').trim().slice(0,80);if(name)return name;
  for(let n=1;;n++){const next=`${profile.model} · ${n}`;if(!profiles.some(p=>p.name===next))return next;}
}
async function replaceModelProfile(old,replacement,profiles,currentId) {
  const changed=!replacement || ['provider','baseUrl','model','apiKey'].some(key=>old[key]!==replacement[key]);
  const ids=changed?(await allTasks()).filter(t=>modelProfileChange(t.config,old,replacement)).map(t=>t.id).sort():[];
  // Hold affected task locks until profiles and validation are committed together.
  const commit=async index=>{
    if(index<ids.length)return lock(ids[index],()=>commit(index+1));
    const changes={modelProfiles:await sealProfiles(profiles)};let current=null;
    for(const id of ids){
      const task=await getTask(id),patch=modelProfileChange(task.config,old,replacement);
      if(!patch)continue;
      checkConflict(task);
      if(activeStatuses.includes(task.status))throw Error('此 AI 正被任务使用，请先暂停任务再修改或删除');
      task.config=cleanConfig(patch,task.config);invalidateModelTests(task);task.updatedAt=Date.now();
      const entries=await taskEntries(task);delete entries['runtime:'+id];Object.assign(changes,entries);if(id===currentId)current=task;
    }
    await chrome.storage.local.set(changes);
    return current?publicTask(current):null;
  };
  return commit(0);
}
const settingFields=['gradingMode','requestTimeout','cardDelay','nextTimeout','rounds','aggregation','reviewBelow','reviewPolicy','retryTimes','retryAggregation','ocrProvider','ocrBaseUrl','ocrModel','ocrApiKey','ocrKeyVersion','ocrModelScope'];
async function defaultSettings(){const stored=(await chrome.storage.local.get('advancedSettings')).advancedSettings||{};const config={...clone(DEFAULT_CONFIG),...stored};if(config.ocrApiKey)config.ocrApiKey=await openText(config.ocrApiKey);return config;}
function publicSettings(config){const clean=Object.fromEntries(settingFields.filter(k=>!['ocrApiKey','ocrKeyVersion'].includes(k)).map(k=>[k,config[k]]));clean.hasOcrKey=Boolean(config.ocrApiKey);return clean;}
async function rememberModelConnections(config) {
  const candidates=await Promise.all([makeModelProfile(config),...(config.gradingMode==='ocr'?[makeModelProfile(config,true)]:[])]);
  return lock('modelProfiles',async()=>{
    const profiles=await savedModelProfiles(),refs={};let changed=false;
    for(const [index,candidate] of candidates.entries()) {
      if(!candidate)continue;
      const field=index?'ocrModelProfileId':'modelProfileId';
      const old=profiles.find(p=>p.id===config[field]&&sameModelConnection(p,candidate))||profiles.find(p=>sameModelConnection(p,candidate));
      if(old){refs[field]=old.id;continue;}
      const profile={...candidate,name:profileName('',candidate,profiles),updatedAt:Date.now()};
      profiles.push(profile);refs[field]=profile.id;changed=true;
    }
    if(changed)await saveModelProfiles(profiles);
    return refs;
  });
}
async function lock(id, fn) {
  const before = locks.get(id) || Promise.resolve();
  const next = before.catch(() => {}).then(fn); locks.set(id, next);
  try { return await next; } finally { if (locks.get(id) === next) locks.delete(id); }
}
async function patch(id, changes,{runtime=true}={}) {
  return lock(id, async () => { const task = await getTask(id,{runtime}); Object.assign(task, changes, { updatedAt: Date.now() }); await writeTask(task); return task; });
}
async function log(id, message) {
  return lock(id, async () => { const task = await getTask(id,{runtime:false}); task.logs = [...task.logs, { time: Date.now(), message: redact(scrubSecrets(message,task.config)) }].slice(-100); task.updatedAt = Date.now(); await writeTask(task); });
}
async function trace(id,phase,message,details={},status='info',at=Date.now()) {
  return traceBatch(id,[{phase,message,details,status,at}]);
}
async function traceBatch(id,entries){
  if(!entries.length)return;
  return lock(id,async()=>{
    let task=await getTask(id,{runtime:false});
    const keys=[task.config.apiKey,task.config.ocrApiKey];
    const events=entries.map(({phase,message,details={},status='info',at=Date.now()},index)=>({id:crypto.randomUUID(),seq:(task.consoleSeq||0)+index+1,at,phase,status,runId:task.consoleRun?.id||'preview',mode:task.consoleRun?.mode||'preview',message:consoleValue(message,keys,{full:true}),details:consoleValue(details,keys,{full:true})}));
    // Diagnostic storage failure must not strand a grading task in an active
    // state or interfere with a click already sent to the platform.
    try{await appendTraces(id,events);}
    catch(error){
      task=await getTask(id);
      task.consoleArchiveError='完整日志保存失败：'+consoleValue(error.message,keys);
      task.consoleEvents=[...(task.consoleEvents||[]),...events.map(previewTrace)].slice(-80);
    }
    for(const {phase,message,details,status,...event} of events)if(['ai','task','submit'].includes(phase)){
      const brief=Object.fromEntries(Object.entries(details).filter(([key])=>!['完整提示词','完整回复','解析结果','堆栈'].includes(key)));
      void developer(message,{taskId:id,taskName:task.name,runId:event.runId,tabId:task.tabId,activeTasks:runners.size,...consoleValue(brief,keys,{full:true})},status);
    }
    task.consoleSeq=events.at(-1).seq;
    task.gradingTraceCount=(task.gradingTraceCount||0)+events.filter(event=>['run','trial'].includes(event.mode)).length;
    const failed=events.findLast(event=>event.phase==='task'&&event.status==='error');
    if(failed)task.traceErrorAt=failed.at;
    await writeTask(task,{summary:false});
  });
}
async function updateTurn(id, turnId, changes) {
  return lock(id, async () => {
    const task = await getTask(id);
    const turn=task.conversation?.find(item=>item.id===turnId);
    if(turn?.paperId)await patchPaperTurn(id,turn.paperId,turnId,changes);
    task.conversation = (task.conversation || []).map(turn => turn.id === turnId ? { ...turn, ...changes } : turn);
    task.updatedAt = Date.now(); await writeTask(task);
  });
}
async function finishConversation(id, outcome) {
  const task = await getTask(id), last = task.conversation?.at(-1);
  if (last) await updateTurn(id, last.id, { outcome });
}
async function gradeWithConversation(task, image, signal, mode) {
  let turnId,sequence=0;
  try {
    signal.throwIfAborted();
    image.recordId=crypto.randomUUID();
    image.archive=await savePaper(task.id,{id:image.recordId,at:Date.now(),mode,maxScore:task.config.maxScore,
      image:{hash:image.hash,dataUrl:image.dataUrl,mime:image.mime,bytes:image.bytes,width:image.width,height:image.height}});
    return await grade(task.config, image, signal, async (round, prompt, meta) => {
      signal.throwIfAborted(); turnId = crypto.randomUUID();
      if(meta.image) await cacheChatImage(task, image);
      const effective=resolveModelConfig(meta.config);
      const turn={id:turnId,paperId:image.recordId,sequence:++sequence,startedAt:Date.now(),mode,
        card:mode==='trial'?null:task.submitted+1,round,model:effective.model,stage:meta.stage,prompt:scrubSecrets(prompt,task.config),
        hasImage:Boolean(meta.image),imageHash:meta.image?image.hash:null,imageBytes:meta.image?image.bytes:0,state:'waiting',outcome:''};
      await savePaperTurn(task.id,image.recordId,turn);
      await trace(task.id,'ai',meta.stage==='ocr'?'向 AI 发送识别请求':'向 AI 发送评分请求',{轮次:round,阶段:meta.stage,模型:effective.model,方法:'POST',接口:sourceSummary(apiUrl(meta.config)),请求超时毫秒:Number(meta.config.requestTimeout)*1000,发送图片:Boolean(meta.image),imageHash:meta.image?image.hash:null,图片字节数:meta.image?image.bytes:0,图片格式:meta.image?image.mime:null,提示词字数:prompt.length,完整提示词:prompt},'start');
      await lock(task.id, async () => {
        const fresh = await getTask(task.id);
        fresh.conversation = [...(fresh.conversation || []),turn].slice(-6);
        fresh.phase = meta.stage==='ocr'?'ocr_recognition':`${mode === 'trial' ? 'trial' : 'grading'}_round_${round}`;
        fresh.updatedAt = Date.now(); await writeTask(fresh);
      });
    }, async (round, response) => {
      signal.throwIfAborted();
      const rawReply = scrubSecrets(response.text,task.config);
      const reply = jsonObjects(rawReply).filter(value => value && ('scores' in value || 'score' in value || 'needs_review' in value)).at(-1) || null;
      await updateTurn(task.id, turnId, { state: 'received', completedAt: Date.now(), rawReply, reply,usage:response.usage,httpStatus:response.httpStatus,elapsedMs:response.elapsedMs });
      await trace(task.id,'ai','收到 AI 回复',{回复字数:rawReply.length,完整回复:rawReply,解析结果:reply,分数:reply?.scores,需要复核:reply?.needs_review,用量:response.usage,HTTP状态:response.httpStatus,请求耗时毫秒:response.elapsedMs},'success');
    });
  } catch (error) {
    if (turnId) await updateTurn(task.id, turnId, { state: signal.aborted ? 'cancelled' : 'error',
      completedAt: Date.now(), error: signal.aborted ? '请求已取消，未使用迟到的 AI 回复。' : redact(scrubSecrets(error.message,task.config)) });
    if(error.code==='MANUAL_REVIEW_REQUIRED' && image.recordId && !signal.aborted) await saveReviewRecord(task,image,mode,error.review);
    throw error;
  }
}

// The reviewed paper keeps its AI answer and its image; the record is what the
// teacher checks later, so it must exist even though nothing was submitted.
async function saveReviewRecord(task,image,mode,detail){
  const latest=await getTask(task.id);
  const index=(latest.historyCount??latest.history.length)+1;
  const record={mode,id:image.recordId,at:Date.now(),imageHash:image.hash,maxScore:task.config.maxScore,
    hasArchive:Boolean(image.recordId),
    result:{scores:Array.isArray(detail?.scores)?detail.scores:[],confidence:typeof detail?.confidence==='number'?detail.confidence:null,
      student_answer:detail?.student_answer||'',feedback:detail?.reason||'',needs_review:true,
      ...(Array.isArray(detail?.rounds)?{rounds:detail.rounds,aggregation:task.config.retryAggregation}:{})},
    submissionState:'review'};
  await saveRecord(task.id,record,index);
  await patch(task.id,{historyCount:index,historyVersion:1,history:[...(latest.history||[]),record].slice(-3),
    reviewRecordId:record.id,reviewRecordIndex:index,reviewImageHash:image.hash});
}
function publicTask(task) {
  const {conversation,consoleEvents,consoleImage,logs,latest,questionWatch,...snapshot}=task;
  const clean=clone(snapshot);clean.history=(clean.history||[]).slice(-3).map(record=>({...record,...(record.result?{result:{scores:record.result.scores||[],...(Array.isArray(record.result.rounds)?{rounds:record.result.rounds,aggregation:record.result.aggregation,confidenceRound:record.result.confidenceRound}:{})}}:{})}));clean.config.hasKey=Boolean(clean.config.apiKey);clean.config.hasOcrKey=Boolean(clean.config.ocrApiKey);
  for(const key of ['apiKey','keyVersion','ocrApiKey','ocrKeyVersion'])delete clean.config[key];
  return clean;
}
const activeStatuses = ['running', 'testing', 'trial'];
const ready = (async () => {
  const startupHeartbeat=setInterval(()=>chrome.runtime.getPlatformInfo().catch(()=>{}),20000);
  try{
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  const startupIds=await taskIds();await chrome.storage.local.set({taskIds:startupIds});
  const namedTasks=await listTaskSummaries(),names=new Set();
  for(const task of namedTasks.sort((a,b)=>a.createdAt-b.createdAt)){
    if(names.has(task.name.trim().toLocaleLowerCase())){task.name=defaultTaskName(namedTasks);await patch(task.id,{name:task.name});}
    names.add(task.name.trim().toLocaleLowerCase());
  }
  namedTasks.length=0;
  // Discard obsolete catalogue caches; bundled presets are the only catalogue source.
  await chrome.storage.local.remove('networkModelCatalog');
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  // A notification or the badged icon must land on the paper that is waiting.
  const openReview=async taskId=>{
    await chrome.storage.local.set({pendingReviewTask:taskId});
    try{
      const task=await getTask(taskId);
      if(task?.tabId!=null)await chrome.tabs.update(task.tabId,{active:true}).catch(()=>{});
      const win=task?.tabId!=null?(await chrome.tabs.get(task.tabId)).windowId:null;
      await chrome.sidePanel.open(win!=null?{windowId:win}:{});
    }catch{}
  };
  // Tests and older builds may not expose the notifications API.
  chrome.notifications?.onClicked.addListener(id=>{if(id.startsWith('review-'))void openReview(id.slice(7));});
  chrome.notifications?.onButtonClicked.addListener((id,index)=>{if(id.startsWith('review-')&&index===0)void openReview(id.slice(7));});
  const migrateImageTimeout=!(await chrome.storage.local.get('imageTimeoutMigrated')).imageTimeoutMigrated;
  for (const id of startupIds) {
    let task=await getTask(id);
    if(task.historyVersion!==1){task=await importTaskHistory(task);await writeTask(task);}
    {const recovered=await recoverTaskHistory(task);if(recovered!==task){task=recovered;await writeTask(task);}}
    if(task.gradingTraceCount===undefined)task=await patch(task.id,{gradingTraceCount:await countGradingTraces(task.id)});
    if(Object.hasOwn(task.config,'limit')){const config={...task.config};delete config.limit;task=await patch(task.id,{config});}
    const oldTimeout=task.config.nextTimeout;
    if(task.config.cardDelay===''||!oldTimeout||(migrateImageTimeout&&Number(oldTimeout)===120)){
      task=await patch(task.id,{config:{...task.config,cardDelay:task.config.cardDelay===''?DEFAULT_CONFIG.cardDelay:task.config.cardDelay,nextTimeout:!oldTimeout||Number(oldTimeout)===120?DEFAULT_CONFIG.nextTimeout:oldTimeout}});
    }
    if(task.aiVersion!==1) task=await patch(task.id,{aiVersion:1,config:{...clone(DEFAULT_CONFIG),...task.config},keyTest:null,trial:null});
    if (task.config.scoreTargets?.length > 1) {
      await patch(task.id, { config: { ...task.config, scoreTargets: task.config.scoreTargets.slice(0, 1) },
        keyTest: null, trial: null, error: '已保留第一个分数框，请重新测试连接和试改。' });
    }
    if (task.wizardVersion !== 4 && task.wizardVersion !== 5) {
      let oldStep = Number(task.wizardStep) || 0;
      if(task.wizardVersion!==3) {
        if(task.wizardVersion!==2)oldStep=oldStep<=3?(oldStep?1:0):Math.min(10,oldStep-2);
        if(oldStep>=7)oldStep--;
      }
      task=await patch(task.id, { wizardVersion:4, wizardStep:oldStep>=6?oldStep-2:oldStep>=3?3:oldStep });
    }
    if(task.wizardVersion!==5)task=await patch(task.id,{wizardVersion:5,wizardStep:task.wizardStep>=5?task.wizardStep-1:task.wizardStep});
    if(task.validationVersion!==2){
      // Preserve only results proven valid under the previous version's rules.
      const legacy=await digest(signatureConfig(task.config));
      // The old digest covered the whole config, so an equal one also holds for the
      // narrower trial fields. In OCR mode that test had already exercised both models.
      const parts=await connectionParts(task.config);
      task=await patch(task.id,{validationVersion:2,
        keyTest:task.keyTest?.signature===legacy?{...task.keyTest,signature:parts.signature,scoringSignature:parts.scoring,ocrSignature:task.config.gradingMode==='ocr'?parts.ocr:null}:null,
        trial:task.trial?.signature===legacy?{...task.trial,signature:await trialSignature(task.config)}:null});
    }
    if(task.trial && !task.trial.submitted)task=await patch(task.id,{trial:null,...(task.status==='ready'?{status:'draft'}:{})});
    if(task.runSession&&task.status!=='completed'){
      try{runLimitReached(task);}catch{
        task=await patch(task.id,{runSession:null,status:'draft',phase:'',wizardStep:6,config:{...task.config,paperCount:''},error:'请重新填写本次阅卷份数，任务必须设置有限份数。'});
      }
    }
    if (task.conversation?.some(turn => turn.state === 'waiting')) {
      await patch(task.id, { conversation: task.conversation.map(turn => turn.state === 'waiting' ? { ...turn, state: 'cancelled', completedAt: Date.now(), error: '后台已重启，本次请求中断。' } : turn) });
    }
    if (activeStatuses.includes(task.status)){
      const wasRun=task.status==='running';
      const pauseMessage='扩展后台已重启，任务已暂停。提交中的记录不会自动重提，请先核对平台。';
      await patch(task.id, { status: 'paused', phase: 'interrupted', error: pauseMessage });
      await trace(task.id,'task','扩展后台已重启，任务已暂停',{待提交记录:'不会自动重新点击'},'cancelled');
      if(wasRun)await startPauseAlarm(task,'任务已暂停',`任务「${task.name}」已暂停：${pauseMessage}`).catch(()=>{});
    }
  }
  if(migrateImageTimeout)await chrome.storage.local.set({imageTimeoutMigrated:true});
  // One-time move of keys saved in plain text by earlier versions into the vault.
  if(!(await chrome.storage.local.get('secretStorageVersion')).secretStorageVersion){
    for(const task of await allTasks())await writeTask(task,{summary:false});
    await saveModelProfiles(await savedModelProfiles());
    const advanced=(await chrome.storage.local.get('advancedSettings')).advancedSettings;
    if(advanced?.ocrApiKey)await chrome.storage.local.set({advancedSettings:{...advanced,ocrApiKey:await sealText(advanced.ocrApiKey)}});
    await chrome.storage.local.set({secretStorageVersion:1});
  }
  if(!(await chrome.storage.local.get('modelProfilesImported')).modelProfilesImported) {
    for(const task of (await allTasks()).sort((a,b)=>a.updatedAt-b.updatedAt))await rememberModelConnections(task.config);
    await chrome.storage.local.set({modelProfilesImported:true});
  }
  const profiles=await savedModelProfiles();let renamed=false;
  for(const p of profiles)if(!p.name){p.name=profileName('',p,profiles);renamed=true;}
  if(renamed)await saveModelProfiles(profiles);
  for(const task of await allTasks()){
    const refs={};
    for(const ocr of [false,...(task.config.gradingMode==='ocr'?[true]:[])]){
      const field=ocr?'ocrModelProfileId':'modelProfileId';
      if(task.config[field])continue;
      const profile=profiles.find(p=>sameModelConnection(ocr?ocrConfig(task.config):task.config,p));
      if(profile)refs[field]=profile.id;
    }
    if(Object.keys(refs).length)await patch(task.id,{config:{...task.config,...refs}});
  }
  await chrome.alarms.create('watchdog', { periodInMinutes: 0.5 });
  }finally{clearInterval(startupHeartbeat);}
})();

async function tabFor(task) {
  let tab;
  try { tab = await chrome.tabs.get(task.tabId); } catch { throw new Error('任务标签页已关闭，请新建任务'); }
  if (new URL(tab.url).origin !== task.origin) throw new Error('标签页已离开原阅卷网站，请返回后重新确认');
  return tab;
}
async function inject(task,frameId) {
  const tab = await tabFor(task);
  if (isDemo(tab.url)) {
    const response = await chrome.tabs.sendMessage(task.tabId, { type: 'PING' }, { frameId: 0 });
    if (!response?.ok) throw new Error('模拟页面尚未准备好，请等待加载完成');
    return [{ frameId: 0 }];
  }
  return chrome.scripting.executeScript({ target: { tabId: task.tabId, ...(frameId===undefined?{allFrames:true}:{frameIds:[frameId]}) }, injectImmediately:true, files: ['content.js','execution.js'] });
}
async function framePaths(tabId) {
  return chrome.scripting.executeScript({target:{tabId,allFrames:true},func:()=>{
    const path=[];let frame=window;
    while(frame!==frame.top){const parent=frame.parent;let index=-1;for(let i=0;i<parent.frames.length;i++)if(parent.frames[i]===frame){index=i;break;}if(index<0)throw Error('无法确定子页面位置');path.unshift(index);frame=parent;}
    return {path:path.join('/'),origin:location.origin};
  }});
}
async function copyTask(source) {
  if(source.tabClosed)throw Error('绑定的标签页已关闭，请新建任务');
  await tabFor(source);
  const config=clone(source.config),targets=[config.imageTarget,...config.scoreTargets,config.submitTarget].filter(Boolean);
  const nested=targets.some(t=>t.frameId!==undefined&&t.frameId!==0);
  const oldFrames=nested?await framePaths(source.tabId):[];
  const tab=await chrome.tabs.duplicate(source.tabId);
  try{
    const timeout=AbortSignal.timeout(20000);
    let fresh=tab;
    while(fresh.status!=='complete'){timeout.throwIfAborted();await wait(150,timeout);fresh=await chrome.tabs.get(tab.id);}
    const url=fresh.url||fresh.pendingUrl;
    if(!canGrade(url)||new URL(url).origin!==source.origin)throw Error('复制的标签页已离开阅卷平台');
    let needsBinding=false;
    if(nested){
      const newFrames=await framePaths(tab.id);
      const remap=target=>{
        if(!target)return null;
        const previous=oldFrames.find(f=>f.frameId===(target.frameId||0));
        const frame=previous&&newFrames.find(f=>f.result.path===previous.result.path&&f.result.origin===previous.result.origin);
        if(!frame){needsBinding=true;return null;}
        return {...target,frameId:frame.frameId,...(target.imageAnchor?{imageAnchor:{...target.imageAnchor,frameId:frame.frameId}}:{})};
      };
      config.imageTarget=remap(config.imageTarget);config.scoreTargets=config.scoreTargets.map(remap).filter(Boolean);config.submitTarget=remap(config.submitTarget);
    }
    const tasks=await allTasks(),base=source.name.slice(0,68)+' 副本';let name=base;
    for(let n=2;tasks.some(t=>t.name.trim().toLocaleLowerCase()===name.toLocaleLowerCase());n++)name=`${base} ${n}`;
    const id=crypto.randomUUID(),now=Date.now();
    // Copy settings only: a new tab never inherits pending submissions or proofs of a trial on the original tab.
    const task={id,tabId:tab.id,origin:new URL(url).origin,tabTitle:isDemo(url)?'模拟阅卷':tabPageName(fresh.title,url),url,name,nameCustom:true,createdAt:now,updatedAt:now,status:'draft',phase:'',wizardStep:needsBinding?1:Math.min(Number(source.wizardStep)||0,5),wizardVersion:5,config,submitted:0,history:[],historyCount:0,historyVersion:1,gradingTraceCount:0,logs:[],trial:null,keyTest:clone(source.keyTest),pendingPick:null,error:'',aiVersion:1,validationVersion:2};
    await chrome.tabs.update(tab.id,{active:true});
    await registerTask(task);
    // The duplicated tab became active before the task was registered, so the
    // activation event could not find it. Announce it now to highlight the copy.
    await notifyTaskTab(tab.id);
    return publicTask(task);
  }catch(error){await chrome.tabs.remove(tab.id).catch(()=>{});throw error;}
}
async function dom(task, target, type, extra = {},signal=null) {
  const startedAt=performance.now(),operationId=crypto.randomUUID();
  const title=({CHECK_DOM:'定位并检查控件',FILL_SCORE:'写入分数',CHECK_SCORE:extra.afterFill?'填分后回读分数':'提交前回读分数',CLICK_SUBMIT:'点击提交按钮'})[type];
  if(title)await trace(task.id,'dom',title,{operationId,指令:type,标签页:task.tabId,响应超时毫秒:20000,...targetDetails(target),...(extra.value!==undefined?{目标分数:extra.value}:{})},'start');
  try{
  await tabFor(task);
  signal?.throwIfAborted();
  const response=await pageCommand({message:{type,target,...extra},signal,operationId,timeoutMs:type==='READ_IMAGE'?60000:20000,
    send:message=>chrome.tabs.sendMessage(task.tabId,message,{frameId:target.frameId??0}),
    reconnect:async()=>{
      await inject(task,target.frameId??0);
      // A reload or reconnect creates a new content script; restart the question
      // number watch with the baseline recorded for this run.
      const fresh=await getTask(task.id,{runtime:false}).catch(()=>null);
      if(fresh?.config?.questionTarget)await armQuestionWatch(fresh).catch(()=>{});
    },
    onRetry:async details=>{
      const tab=await tabFor(task);
      await trace(task.id,'dom','页面通信中断，自动重连目标框架后重试',{operationId,指令:type,框架:target.frameId??0,标签页活动:tab.active,标签页加载状态:tab.status,标签页已丢弃:tab.discarded,...details},'warn');
    }
  });
  if(response?.protocol!==2)throw new Error('阅卷页面仍使用旧版脚本，请刷新阅卷页面后继续任务');
  const steps=(response?.traceSteps||[]).map(entry=>({phase:'dom',message:entry.message,details:{operationId,...entry.details},status:entry.status||'success',at:entry.at}));
  if (!response?.ok) {
    if(title)await traceBatch(task.id,steps);
    throw Object.assign(new Error(response?.error || '无法连接阅卷页面，请刷新后重新选择 DOM'),type==='CLICK_SUBMIT'&&response?.clickAttempted===false?{code:'SUBMIT_BLOCKED'}:{});
  }
  if(type==='FILL_SCORE'){
    // Page timers can be throttled to a minute in inactive tabs. Wait in the
    // extension worker, then issue a fresh read instead of leaving a port open.
    steps.push({phase:'dom',message:'分数已写入，在扩展后台等待页面更新后核对',details:{operationId,等待毫秒:120}});
    await traceBatch(task.id,steps.splice(0));
    await wait(120,signal||new AbortController().signal);
    const verified=await dom(task,target,'CHECK_SCORE',{value:extra.value,writeId:response.data.writeId,documentToken:response.data.documentToken,afterFill:true},signal);
    if(verified.documentToken!==response.data.documentToken)throw new Error('填分后页面已刷新，未执行提交');
    response.data=verified;
  }
  if(title){
    steps.push({phase:'dom',message:title+'完成',details:{operationId,指令:type,耗时毫秒:Math.round(performance.now()-startedAt),回执:response.data},status:'success'});
    await traceBatch(task.id,steps);
  }
  return response.data;
  }catch(error){if(title)await trace(task.id,'dom',error.message,{operationId,操作:type,耗时毫秒:Math.round(performance.now()-startedAt),错误类型:error.name,错误代码:error.code,堆栈:error.stack,...targetDetails(target)},type==='CLICK_SUBMIT'&&error.code!=='SUBMIT_BLOCKED'?'uncertain':'error');throw error;}
}

const MAX_IMAGE = 15 * 1024 * 1024;
function detectMime(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (String.fromCharCode(...bytes.slice(0, 3)) === 'GIF') return 'image/gif';
  if (String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'image/webp';
  throw new Error('原图不是可用的 PNG / JPEG / WebP / GIF。SVG、canvas 和 PDF 画布暂不支持。');
}
function dataUrl(bytes, mime) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return `data:${mime};base64,${btoa(binary)}`;
}
async function fetchImage(src, signal) {
  const response = await fetch(src, { credentials: 'include', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]) });
  if (!response.ok) throw new Error(`原图读取失败（HTTP ${response.status}），请检查登录状态和图片权限`);
  if (Number(response.headers.get('content-length')) > MAX_IMAGE) {await response.body?.cancel();throw new Error('原图超过 15 MiB');}
  const reader = response.body.getReader(), parts = [];
  let size = 0;
  try {
    while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > MAX_IMAGE) throw new Error('原图超过 15 MiB'); parts.push(value); }
  } catch (error) { await reader.cancel(); throw error; }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}
async function readImage(task, signal, label='',{retainData=true}={}) {
  const startedAt=performance.now();
  signal.throwIfAborted();
  if(label)await trace(task.id,'image',label,{...targetDetails(task.config.imageTarget)},'start');
  try{
  const target = task.config.imageTarget;
  const initial = await dom(task, target, 'IMAGE_INFO',{recover:true},signal);
  if(initial.width*initial.height>32000000)throw Error('原图像素超过 3200 万，请使用较小的答题图片');
  if(label)await trace(task.id,'image','已定位原图',{地址:sourceSummary(initial.src),宽:initial.width,高:initial.height,文档:initial.documentToken});
  let bytes,originalDataUrl,proof;
  try {
    const fromPage = await dom(task, target, 'READ_IMAGE',{hashOnly:!retainData},signal);
    if (fromPage.documentToken !== initial.documentToken || fromPage.src !== initial.src) throw new Error('图片读取期间页面发生变化');
    if(!retainData && fromPage.hash){
      proof=fromPage;
    }else{
      const encoded = fromPage.dataUrl.split(',')[1];
      if(Uint8Array.fromBase64)bytes=Uint8Array.fromBase64(encoded);
      else{
        const binary=atob(encoded);bytes=new Uint8Array(binary.length);
        for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
      }
      originalDataUrl=fromPage.dataUrl;
    }
    if(label)await trace(task.id,'image','原图已通过页面读取',{指令:'READ_IMAGE',字节数:proof?.bytes??bytes.length,页面文档:fromPage.documentToken,耗时毫秒:Math.round(performance.now()-startedAt)},'success');
  } catch (error) {
    signal.throwIfAborted();
    if(/超过.*MiB|读取.*变化/.test(error.message))throw error;
    if (!/^https?:/.test(initial.src)) throw new Error(`无法读取原图：${error.message}`);
    if(label)await trace(task.id,'image','页面读取失败，尝试由扩展获取原图',{原因:error.message,地址:sourceSummary(initial.src)},'warn');
    bytes = await fetchImage(initial.src, signal);
    if(label)await trace(task.id,'image','原图已通过扩展下载',{方法:'GET',credentials:'include',cache:'no-store',字节数:bytes.length,耗时毫秒:Math.round(performance.now()-startedAt)},'success');
  }
  const size=proof?.bytes??bytes.length;
  if (!size)throw new Error('原图暂时为空');
  if (size > MAX_IMAGE) throw new Error('原图超过 15 MiB');
  const final = await dom(task, target, 'IMAGE_INFO',{},signal);
  if (final.src !== initial.src || final.documentToken !== initial.documentToken || final.imageVersion!==initial.imageVersion) throw new Error('读取时图片或页面发生变化，请重试');
  signal.throwIfAborted();
  const mime = detectMime(proof?.header??bytes);
  const image={ ...(retainData?{dataUrl:originalDataUrl?.startsWith(`data:${mime};base64,`)?originalDataUrl:dataUrl(bytes,mime)}:{}), hash: proof?.hash??await digest(bytes), mime, bytes: size, src:retainData?final.src:sourceSummary(final.src),documentToken:final.documentToken,imageVersion:final.imageVersion,intrinsicSize:final.intrinsicSize,width:final.width,height:final.height,acquisitionMs:Math.round(performance.now()-startedAt) };
  if(label){if(retainData){await cacheChatImage(task,image);await patch(task.id,{consoleImage:{hash:image.hash,mime,bytes:image.bytes,src:sourceSummary(image.src),width:image.width,height:image.height,at:Date.now()}});}await trace(task.id,'image','原图读取完成',{imageHash:image.hash,字节数:image.bytes,格式:mime,宽:image.width,高:image.height,文档:final.documentToken,原图地址前后一致:true,页面文档前后一致:true,耗时毫秒:Math.round(performance.now()-startedAt)},'success');}
  return image;
  }catch(error){if(label)await trace(task.id,'image',error.message,{错误类型:error.name,堆栈:error.stack,耗时毫秒:Math.round(performance.now()-startedAt)},signal.aborted?'cancelled':'error');throw error;}
}

function signatureConfig(config) {
  const copy = clone(config);
  for (const key of ['apiKey', 'ocrApiKey', 'limit', 'cardDelay', 'nextTimeout']) delete copy[key];
  // chrome.storage may return object keys in a different order than the defaults.
  const ordered=value=>Array.isArray(value)?value.map(ordered):value && typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])])):value;
  return JSON.stringify(ordered(copy));
}
async function validateTask(task,signal,{runtime=true}={}) {
  validateConfig(task.config,{runtime}); await tabFor(task);
  await withPageReadRecovery(task,signal,'等待阅卷控件就绪',async bounded=>{
    for (const target of [...task.config.scoreTargets, task.config.submitTarget])await dom(task,target,'CHECK_DOM',{},bounded);
  });
}
function checkConflict(task) {
  if (runners.has(task.id)) throw new Error('该任务仍在结束上一次操作，请稍后再试');
}
// Carry the same field pointers the panel builds locally, so a rejected START can
// highlight the row that has to be fixed instead of only showing a toast.
function fieldError(message,fields){return Object.assign(new Error(message),{fieldErrors:fields});}
async function checkTabConflict(task) {
  const other = (await allTasks()).find(t => t.id !== task.id && t.tabId === task.tabId && activeStatuses.includes(t.status));
  if (other) throw new Error('同一个标签页只能同时运行一个任务');
}
function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
// 等同老师点「继续」：不打断任务，等几秒后把同一张答卷重新评一遍。
// 页面变化、填分未生效和模型服务暂时异常共用这一条路径，超过上限才停止并提醒。
async function autoRetryPause(task,error,attempt,signal){
  const delay=Math.min(6000,1000+1000*attempt);
  await trace(task.id,'task','暂时性错误，自动重试',{第几次:attempt,上限:AUTO_RESUME_LIMIT,间隔秒:Math.round(delay/1000),原因:error.message},'warn');
  await finishConversation(task.id,`${error.message}，自动重试第 ${attempt} 次。`).catch(()=>{});
  await wait(delay,signal);
}

// Connection tests retry here; the policy itself lives in lib/connection-test.js
// so it can be tested without a browser.
async function testAttempts(task,config,signal,options,role){
  let attempts=0;
  const response=await connectWithRetry({config,options,signal,request,wait,
    onAttempt:async(attempt,total,lastError)=>{
      attempts=attempt;
      await patch(task.id,{keyTestAttempt:{attempt,total,role}},{runtime:false});
      if(attempt>1)await trace(task.id,'task',`第 ${attempt} 次尝试连接${role}`,{尝试:attempt,总次数:total,上次失败:redact(scrubSecrets(lastError?.message||'',task.config))},'warn');
    }
  });
  return {response,attempts};
}

async function launch(task, mode) {
  checkConflict(task);
  const controller = new AbortController(); runners.set(task.id, controller);
  let settle;
  runnerDone.set(task.id, new Promise(resolve => { settle = resolve; }));
  // Chrome extension API activity keeps an active MV3 worker alive while requests run.
  // Durable state is written before clicks; a restart pauses rather than replaying them.
  const heartbeat = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20000);
  try {
    await checkTabConflict(task);
    await stopPicking(task);
    const resuming=mode==='run'&&task.status==='paused'&&task.consoleRun?.mode==='run';
    if(!resuming)await patch(task.id,{consoleRun:{id:crypto.randomUUID(),mode,startedAt:Date.now()},consoleArchiveError:''});
    await trace(task.id,'task',mode==='trial'?'开始试改':mode==='run'?'开始正式阅卷':'开始连接测试',{任务ID:task.id,标签页:task.tabId,页面:sourceSummary(task.url),模型:task.config.model,阅卷方式:task.config.gradingMode,满分:task.config.maxScore,轮次:task.config.rounds,合分:task.config.aggregation,提交间隔秒:task.config.cardDelay,等待下一题超时秒:task.config.nextTimeout,请求超时秒:task.config.requestTimeout},'start');
    if(mode!=='test'){
      await syncMarks(task).catch(()=>{});
      if(task.config.questionTarget)await armQuestionWatch(task).catch(error=>trace(task.id,'task','题号监测未能启动',{原因:error.message||'未知'},'warn'));
      // Starting a task explicitly selects its own floating view. Later background
      // updates from other tasks cannot replace the task the user is viewing.
      if(!resuming)await chrome.tabs.sendMessage(task.tabId,{type:'EXECUTION_UPDATE',task:executionState(await getTask(task.id)),select:true},{frameId:0}).catch(()=>{});
      await trace(task.id,'marks','本次任务的目标标记',{目标:[task.config.imageTarget,...task.config.scoreTargets,task.config.submitTarget].filter(Boolean).map(targetDetails)},'success');
    }
    if (mode === 'test') {
      const testOptions={system:'这是连接测试。只回复“你好”两个字，不要解释，不要附加分析、标签或其他内容。',maxTokens:64,connectionTest:true};
      const replies=[];
      const scoring=await testAttempts(task,task.config,controller.signal,testOptions,'评分模型');
      replies.push({role:'评分模型',model:task.config.model,text:scrubSecrets(scoring.response.text,task.config)});
      if(task.config.gradingMode==='ocr'){
        const ocr=await testAttempts(task,ocrConfig(task.config),controller.signal,testOptions,'识别模型');
        replies.push({role:'识别模型',model:task.config.ocrModel,text:scrubSecrets(ocr.response.text,task.config)});
      }
      controller.signal.throwIfAborted();
      const profileRefs=await rememberModelConnections(task.config);
      await lock(task.id,async()=>{const fresh=await getTask(task.id);fresh.config={...fresh.config,...profileRefs};await writeTask(fresh);});
      await log(task.id, '模型连接测试成功');
      controller.signal.throwIfAborted();
      const parts=await connectionParts(task.config);
      // Only record the recognition model when this run actually tested it, otherwise
      // switching "先识别文字" on would look tested without ever being attempted.
      await patch(task.id, { status: 'draft', phase: '', keyTestAttempt: null, keyTest: { signature: parts.signature, scoringSignature: parts.scoring, ocrSignature: task.config.gradingMode==='ocr'?parts.ocr:null, at: Date.now(), attempts: scoring.attempts, message: scrubSecrets(scoring.response.text,task.config), replies }, error: '' });
    } else if (mode === 'trial') {
      await validateTask(task,controller.signal,{runtime:false});
      await patch(task.id,{phase:'queued'});
      await gradingSlots.run(controller.signal,async()=>{
      for(let attempt=1;;attempt++){
      try{
      task=await getTask(task.id);
      const image = await stableImage(task,controller.signal);
      let result, review=null;
      try{
        result = await gradeWithConversation(task,image,controller.signal,'trial');
      }catch(error){
        // 试改只看 AI 能不能思考并给出可用回复：模型主动要求复核、置信度偏低、
        // 多轮分差过大都属于"AI 答了，只是要人看一眼"，试改照样通过。
        // 网络失败、JSON 无效、格式错误等真正的错误仍走外层 catch 让试改失败。
        if(error.code!=='MANUAL_REVIEW_REQUIRED')throw error;
        review=error.review||{};
        const fresh=await getTask(task.id);
        result={scores:Array.isArray(review.scores)?review.scores:[],confidence:typeof review.confidence==='number'?review.confidence:null,
          student_answer:review.student_answer||'',feedback:review.feedback||review.reason||'',needs_review:true,
          ...(Array.isArray(review.rounds)?{rounds:review.rounds,aggregation:task.config.retryAggregation}:{})};
        controller.signal.throwIfAborted();
        await finishConversation(task.id,'试改完成：AI 建议人工复核，按通过处理，未填分。');
        await log(task.id,'试改完成（AI 建议人工复核，试改通过）');
        await trace(task.id,'task','试改完成',{分数:result.scores,需要复核:true,原因:review.reason||''},'success');
        await patch(task.id,{status:'ready',phase:'',error:'',review:null,trial:{result,imageHash:image.hash,signature:await trialSignature(task.config),at:Date.now(),submitted:true,submissionState:'review',recordId:fresh.reviewRecordId||null,review:{reason:review.reason||'',confidence:review.confidence??null}}});
        return;
      }
      const submitted = await submitGraded(task,image,result,controller.signal,'trial');
      controller.signal.throwIfAborted();
      await finishConversation(task.id,'试改完成，已填分并点击提交。');
      await log(task.id,'试改完成，已填分并点击提交');
      await trace(task.id,'task','试改完成',{分数:result.scores},'success');
      await patch(task.id,{status:'ready',phase:'',error:'',trial:{result,imageHash:image.hash,signature:await trialSignature(task.config),at:Date.now(),submitted:true,submissionState:'clicked',recordId:submitted.recordId}});
      return;
      }catch(error){
        if(controller.signal.aborted||attempt>AUTO_RESUME_LIMIT||!autoResumeError(error))throw error;
        await autoRetryPause(task,error,attempt,controller.signal);
        task=await getTask(task.id);
      }
      }
      });
    } else await runTask(task, controller.signal);
  } catch (error) {
    if (!controller.signal.aborted || error?.code==='QUESTION_CHANGED') {
      const errorText=redact(scrubSecrets(error.message,task.config));
      await trace(task.id,'task','操作已停止',{原因:errorText,错误类型:error.name,堆栈:error.stack},'error');
      await patch(task.id, { status: mode === 'run' ? 'paused' : 'draft', phase: 'error', error: errorText, review: error.code === 'MANUAL_REVIEW_REQUIRED' ? {...error.review, at: Date.now()} : null, ...(mode==='test'?{keyTestAttempt:null}:{}) });
      await log(task.id, `已停止：${errorText}`);
      await finishConversation(task.id, `已停止：${errorText}`);
      if(error.code==='MANUAL_REVIEW_REQUIRED'){
        // Rings until the teacher handles this task, not just three times.
        await startReviewAlarm(task,error.review).catch(alertError=>trace(task.id,'task','人工复核提示失败',{原因:alertError.message},'warn'));
        await trace(task.id,'task','已发出人工复核提示',{提示音:'持续提示，直到处理这份答卷',成分得分:error.review?.scores,置信度:error.review?.confidence},'success').catch(()=>{});
      } else if(mode==='run'||error.code==='QUESTION_CHANGED'){
        // 欠费、余额不足、上传失败等非人工触发的暂停，都发出与人工复核相同的提示音和系统通知。
        const reason=errorText.length>140?`${errorText.slice(0,140)}…`:errorText;
        await startPauseAlarm(task,'任务已暂停',`任务「${task.name}」已暂停：${reason}。打开阅桥处理后可继续。`).catch(alertError=>trace(task.id,'task','暂停提示失败',{原因:alertError.message},'warn'));
        await trace(task.id,'task','已发出任务暂停提示',{提示音:'与人工复核相同，持续到处理任务',原因:reason},'success').catch(()=>{});
      }
    }
  } finally {
    clearInterval(heartbeat);
    if (runners.get(task.id) === controller) { runners.delete(task.id); runnerDone.delete(task.id); }
    settle();
  }
}

async function stableImage(task, signal) {
  const timeoutMs=Number(task.config.nextTimeout||DEFAULT_CONFIG.nextTimeout)*1000,timeout=AbortSignal.timeout(timeoutMs),readingSignal=AbortSignal.any([signal,timeout]);
  let lastStatus;
  try{return await waitForStableImage({signal:readingSignal,timeoutMs,wait,
    probe:()=>dom(task,task.config.imageTarget,'IMAGE_STATE',{},readingSignal),
    read:retainData=>readImage(task,readingSignal,'',{retainData}),seen:hash=>hasRecordHash(task.id,hash),
    report:async status=>{
      lastStatus=status;
      await patch(task.id,{phase:'waiting_image',imageWait:status},{runtime:false});
      await trace(task.id,'image',status.message,{...status,策略:'状态轮询1200毫秒；同一图片兜底复读15000毫秒；失败时退避至10秒；新图双读间隔650毫秒'},status.reason==='read_error'?'warn':status.reason==='stable'?'success':'info');
    }
  });}catch(error){
    signal.throwIfAborted();
    if(!timeout.aborted)throw error;
    throw new Error('等待下一份答题图片超时，任务已暂停。'+(lastStatus?.error||lastStatus?.message||error.message));
  }
}

async function withPageReadRecovery(task,signal,label,read){
  const timeout=AbortSignal.timeout(Number(task.config.nextTimeout||DEFAULT_CONFIG.nextTimeout)*1000);
  const bounded=AbortSignal.any([signal,timeout]);
  let lastError='';
  try{
    return await retryPageRead({signal:bounded,wait,
      read:attempt=>read(bounded,attempt),
      report:async(error,attempt)=>{
        lastError=error.message;
        await trace(task.id,'image',label+'暂未完成，自动重试',{次数:attempt,原因:lastError},'warn');
      }
    });
  }catch(error){
    signal.throwIfAborted();
    if(timeout.aborted)throw Error(label+'超时，未点击提交。'+lastError);
    throw error;
  }
}

function verifyPaperImage(task,signal,label){
  return withPageReadRecovery(task,signal,label,(bounded,attempt)=>readImage(task,bounded,attempt?'':label,{retainData:false}));
}

async function readQuestionText(task,target){
  const message={type:'QUESTION_TEXT',target},frameId=target.frameId??0;
  let response;
  try{response=await chrome.tabs.sendMessage(task.tabId,message,{frameId});}
  catch{await inject(task,frameId);response=await chrome.tabs.sendMessage(task.tabId,message,{frameId});}
  if(!response?.ok||response.protocol!==2)throw new Error(response?.error||'无法读取题号');
  return response.data;
}
async function armQuestionWatch(task){
  const target=task.config?.questionTarget;
  if(!target)return;
  const fresh=await getTask(task.id,{runtime:false});
  let baseline=fresh.questionNumber?.text;
  if(!baseline){
    const info=await readQuestionText(fresh,target);
    baseline=String(info.text||'').trim();
    if(!baseline)throw new Error('题号内容为空，请重新选择题号');
    await patch(task.id,{questionNumber:{text:baseline,at:Date.now()}},{runtime:false});
  }
  const message={type:'WATCH_QUESTION',target,baseline};
  try{await chrome.tabs.sendMessage(task.tabId,message,{frameId:target.frameId??0});}
  catch{await inject(task,target.frameId??0);await chrome.tabs.sendMessage(task.tabId,message,{frameId:target.frameId??0});}
}
// A run outlives the question it was started on: platforms normally swap the
// answer card in place, but a teacher can also move to another question. The
// bound page's own text decides, so a new card is never read as a new question:
// only a substantially different question region stops the run.
const SAME_QUESTION=.5;
// Text shorter than this cannot be judged; comparing it would only add noise.
const comparable=(before,now,min)=>String(before??'').trim().length>=min&&String(now??'').trim().length>=min;
async function assertSameQuestion(task,signal){
  if(task.config.questionTarget){
    try{
      const number=await dom(task,task.config.questionTarget,'QUESTION_TEXT',{},signal);
      const watched=task.questionNumber?.text;
      if(watched&&number.text!==watched)throw Object.assign(new Error(`检测到题号已变化（「${watched}」→「${number.text||'无法读取'}」），已暂停，避免把这份答卷填到另一道题。请回到原题号再继续。`),{code:'QUESTION_CHANGED'});
      if(!watched&&number.text)await patch(task.id,{questionNumber:{text:number.text,at:Date.now()}},{runtime:false});
    }catch(error){
      if(error?.code==='QUESTION_CHANGED')throw error;
      signal.throwIfAborted();
      await trace(task.id,'task','无法读取题号，本次填分照常进行',{原因:error?.message||'未知'},'warn');
    }
  }
  const targets=[...(task.config.scoreTargets||[]),task.config.imageTarget].filter(Boolean);
  let current=null,lastError=null;
  for(const target of targets){
    try{current=await dom(task,target,'QUESTION_INFO',{},signal);break;}
    catch(error){if(signal.aborted)throw signal.reason;lastError=error;}
  }
  if(!current){await trace(task.id,'task','无法读取题目区域，本次填分照常进行',{原因:lastError?.message||'未知'},'warn');return;}
  signal.throwIfAborted();
  const changed=()=>Object.assign(new Error('检测到阅卷页面已切到另一道题，已暂停。请回到原来的题目再继续。'),{code:'QUESTION_CHANGED'});
  const watched=task.questionWatch;
  const remember=()=>patch(task.id,{questionWatch:{text:current.text,heading:current.heading,path:current.path,at:Date.now()}},{runtime:false});
  if(!watched?.text)return remember();
  // A different page path is a different question; query-string churn alone is not.
  if(current.path&&watched.path&&current.path!==watched.path)throw changed();
  // Two independent signals: the question's own headings, and the region's text.
  // Either one collapsing means the page moved on; a new answer card moves neither.
  if(comparable(watched.heading,current.heading,4)&&textSimilarity(watched.heading,current.heading)<SAME_QUESTION)throw changed();
  if(comparable(watched.text,current.text,12)&&textSimilarity(watched.text,current.text)<SAME_QUESTION)throw changed();
  // Rolling baseline: per-paper details such as a student number, a counter or a
  // status line must never accumulate into a false switch.
  if(current.text!==watched.text||current.heading!==watched.heading||current.path!==watched.path)await remember();
}

async function submitGraded(task,image,result,signal,mode){
    // Use one configuration for grading and submitting this paper, even if the
    // teacher saves new criteria while the model is answering.
    const gradingConfig=task.config;
    task={...await getTask(task.id,{runtime:false}),config:gradingConfig};
    if(await hasRecordHash(task.id,image.hash))throw new Error('这张答题图片已处理，不会重复提交');
    signal.throwIfAborted();
    await trace(task.id,'score','AI 分数格式、范围校验通过',{分数:result.scores,满分:task.config.maxScore},'success');
    const current = await verifyPaperImage(task,signal,'填分前核对原图');
    if (current.hash !== image.hash || current.documentToken !== image.documentToken) throw new Error('AI 评分期间答题图片或页面已变化，未执行填分提交');
    // Filling another question's score box is worse than pausing: check first.
    await assertSameQuestion(task,signal);
    await patch(task.id, { phase: 'filling', latest: result });
    await finishConversation(task.id, '评分校验通过，正在填分并核对。');
    const scoreProofs=[];
    for (let i = 0; i < task.config.scoreTargets.length; i++) {
      const target=task.config.scoreTargets[i];
      // Images, inputs and buttons may belong to different frame documents.
      const context=await dom(task,target,'CHECK_DOM',{},signal);
      signal.throwIfAborted();
      const proof=await dom(task,target,'FILL_SCORE',{value:result.scores[i],documentToken:context.documentToken},signal);
      scoreProofs.push({...proof,target,frameId:target.frameId??0,value:result.scores[i]});
    }
    const verified = await verifyPaperImage(task,signal,'提交前核对原图');
    if (verified.hash !== image.hash || verified.documentToken !== image.documentToken) throw new Error('填分后答题图片已变化，未点击提交');
    const submitContext = await dom(task, task.config.submitTarget, 'CHECK_DOM',{},signal);
    signal.throwIfAborted();
    // A reviewed paper that is graded again keeps its row instead of adding a second one.
    const reuseReview=task.reviewRecordId && task.reviewImageHash===image.hash;
    const record = { mode, id: reuseReview?task.reviewRecordId:(image.recordId || crypto.randomUUID()), at: Date.now(), imageHash: image.hash, maxScore:gradingConfig.maxScore,hasArchive:Boolean(image.recordId), result, submissionState: 'pending' };
    if(!image.archive?.local)await savePaperResult(task.id,record);
    // 自动继续重试同一张图时沿用刚才未点击的 blocked 记录，不再新增一条重复记录。
    const reuseBlocked=!reuseReview && task.history.some(r=>r.id===record.id&&r.submissionState==='blocked');
    // Mark the image consumed BEFORE the irreversible click. Pending is never replayed.
    const historyCount=reuseReview?(task.reviewRecordIndex??task.historyCount):reuseBlocked?(task.historyCount??task.history.length):(task.historyCount??task.history.length)+1;
    const nextHistory=reuseReview||reuseBlocked?[...task.history.filter(r=>r.id!==record.id),record]:[...task.history,record];
    await saveRecord(task.id,record,historyCount);
    task = {...await patch(task.id, { phase: 'submitting',historyCount,historyVersion:1,history:nextHistory.slice(-3),reviewRecordId:null,reviewRecordIndex:null,reviewImageHash:null }),config:gradingConfig};
    await trace(task.id,'submit','已持久化待提交记录，随后只点击一次',{记录:record.id,imageHash:image.hash},'start');
    let clickStarted=false;
    try{
      signal.throwIfAborted();
      // Persist first, then recheck. Slow archive writes must not create an
      // unchecked gap between the final score read and the irreversible click.
      const scoreChecks=[];
      for(const proof of scoreProofs){const checked=await dom(task,proof.target,'CHECK_SCORE',proof,signal);scoreChecks.push({...proof,...checked});}
      signal.throwIfAborted();clickStarted=true;
      await dom(task, task.config.submitTarget, 'CLICK_SUBMIT', { documentToken: submitContext.documentToken,scoreChecks,submitFrameId:task.config.submitTarget.frameId??0 },signal);
    }catch(error){
      if(!clickStarted || error.code==='SUBMIT_BLOCKED'){
        const blocked={...record,submissionState:'blocked'};
        await saveRecord(task.id,blocked,historyCount);if(!image.archive?.local)await savePaperResult(task.id,blocked);
        await patch(task.id,{history:task.history.map(r=>r.id===record.id?blocked:r)});
        await trace(task.id,'submit','最终核分未通过，未点击提交',{记录:record.id,原因:error.message},'error');
      }
      throw error;
    }
    const history = task.history.map(r => r.id === record.id ? { ...r, submissionState: 'clicked' } : r);
    await patch(task.id, { submitted: task.submitted + 1, history, phase: signal.aborted ? '' : 'waiting_next' });
    await saveRecord(task.id,{...record,submissionState:'clicked'},task.historyCount);
    if(!image.archive?.local)await savePaperResult(task.id,{...record,submissionState:'clicked'});
    await trace(task.id,'submit','已收到点击执行回执',{记录:record.id,已触发次数:task.submitted+1,状态:'clicked；不等同于平台已接收'},'success');
    await finishConversation(task.id, '已填写分数并点击平台提交；平台是否接收请核对阅卷记录。');
    await log(task.id, `第 ${task.submitted + 1} 份已触发提交，分数 ${result.scores.join(' / ')}。等待平台切换图片。`);
    return {recordId:record.id};
}

async function runTask(task, signal) {
  await validateTask(task,signal);
  while (true) {
    signal.throwIfAborted(); task = await getTask(task.id,{runtime:false});
    if(runLimitReached(task)){
      await patch(task.id,{status:'completed',phase:'',error:''});
      await log(task.id,`本轮已完成 ${task.runSession.limit} 份阅卷`);return;
    }
    await patch(task.id,{phase:'queued'},{runtime:false});
    await gradingSlots.run(signal,async()=>{
    task=await getTask(task.id,{runtime:false});
    if(runLimitReached(task))return;
    await trace(task.id,'task',`开始处理第 ${task.submitted+1} 份`,{},'start');
    // 页面刷新、控件重渲染或填分未生效时自动重来，不打断任务。已评出的结果在图片
    // 仍是同一张时直接复用，只有页码推进到新答卷才重新请求 AI。
    let graded=null;
    for(let attempt=1;;attempt++){
      try{
        let image,result;
        if(graded&&attempt>1){
          const fresh=await verifyPaperImage(task,signal,'自动继续前核对原图');
          if(fresh.hash===graded.image.hash){
            image=Object.assign(fresh,{dataUrl:graded.image.dataUrl,recordId:graded.image.recordId,archive:graded.image.archive});
            result=graded.result;
          }else graded=null;
        }
        if(!graded){
          image = await stableImage(task, signal);
          // Changes saved while waiting for a new paper apply to its next AI request.
          task=await getTask(task.id,{runtime:false});
          if(runLimitReached(task))return;
          await patch(task.id, { phase: 'grading' },{runtime:false});
          result = await gradeWithConversation(task, image, signal, 'run');
          graded={image,result};
        }
        // Serialize quota edits with submission and recheck after a late AI reply.
        await lock('quota:'+task.id,async()=>{
          signal.throwIfAborted();
          if(runLimitReached(await getTask(task.id,{runtime:false})))return;
          await submitGraded(task,image,result,signal,'run');
        });
        return;
      }catch(error){
        if(signal.aborted||attempt>AUTO_RESUME_LIMIT||!autoResumeError(error))throw error;
        await autoRetryPause(task,error,attempt,signal);
        task=await getTask(task.id,{runtime:false});
        if(runLimitReached(task))return;
      }
    }
    });
    signal.throwIfAborted();
    const latest=await getTask(task.id,{runtime:false});
    await trace(task.id,'wait','等待提交后间隔',{秒:latest.config.cardDelay});
    await wait(Number(latest.config.cardDelay) * 1000, signal);
  }
}

async function stopTask(id, finish = false) {
  const done=runnerDone.get(id);
  runners.get(id)?.abort(new DOMException('用户已暂停', 'AbortError'));
  if(done)await done;
  await trace(id,'task',finish?'用户已终止任务':'用户已暂停任务',{已触发的提交:'无法撤回'},'cancelled');
  await finishConversation(id, finish ? '用户已终止任务。已触发的提交无法撤回。' : '用户已暂停。已触发的提交无法撤回。');
  return patch(id, { status: finish ? 'completed' : 'paused', phase: '', error: '' });
}

function cleanConfig(input, existing) {
  const config = {...clone(DEFAULT_CONFIG),...clone(existing)};
  delete config.step;
  delete config.rounding;
  delete config.limit;
  if('paperCount' in input)config.paperCount=String(input.paperCount??'').trim().slice(0,40);
  for (const key of ['material','reference','rubric','examples','otherRequirements','subject','grade','questionType','provider','baseUrl','model','gradingMode','aggregation','reviewPolicy','retryAggregation','ocrProvider','ocrBaseUrl','ocrModel','modelScope','ocrModelScope','modelProfileId','ocrModelProfileId']) if (key in input) config[key] = String(input[key]).slice(0, ['rubric','material','reference','examples','otherRequirements'].includes(key) ? 50000 : 2000);
  for (const key of ['maxScore', 'rounds', 'requestTimeout', 'cardDelay', 'nextTimeout']) if (key in input) config[key] = ['maxScore','cardDelay','nextTimeout'].includes(key) && String(input[key] ?? '').trim()==='' ? '' : Number(input[key]);
  // A hand-edited or outdated value must not strand a run: clamp instead of storing it.
  if('retryTimes' in input){const times=Math.round(Number(input.retryTimes));config.retryTimes=Number.isFinite(times)?Math.min(5,Math.max(1,times)):1;}
  if (typeof input.apiKey === 'string' && input.apiKey.trim() && input.apiKey.trim() !== config.apiKey) { config.apiKey = input.apiKey.trim().slice(0, 4000); config.keyVersion = crypto.randomUUID(); }
  if (input.clearKey) { config.apiKey = ''; config.keyVersion = crypto.randomUUID(); }
  if (typeof input.ocrApiKey==='string' && input.ocrApiKey.trim() && input.ocrApiKey.trim()!==config.ocrApiKey) {config.ocrApiKey=input.ocrApiKey.trim().slice(0,4000);config.ocrKeyVersion=crypto.randomUUID();}
  if(input.clearOcrKey) {config.ocrApiKey='';config.ocrKeyVersion=crypto.randomUUID();}
  for(const ocr of [false,true]){
    const field=ocr?'ocrModelProfileId':'modelProfileId';
    if(!(field in input)&&!sameModelConnection(ocr?ocrConfig(config):config,ocr?ocrConfig(existing):existing))config[field]='';
  }
  if('reviewBelow' in input){const value=Number(input.reviewBelow);config.reviewBelow=Number.isFinite(value)?Math.min(1,Math.max(0,value)):0;}
  return config;
}
function validDescriptor(target) {
  const valid=value=>value && Array.isArray(value.chain) && value.chain.length>0 && value.chain.length<=12 && value.chain.every(v=>typeof v==='string' && v.length<=2000) && typeof value.frameOrigin==='string';
  return valid(target) && (!target.imageAnchor || (valid(target.imageAnchor) && target.imageAnchor.frameOrigin===target.frameOrigin));
}
async function syncMarks(task) {
  const owner=await marksOwner(task.tabId);if(owner && ['running','trial'].includes(owner.status))task=owner;
  const frames=await inject(task);
  const targets=[task.config.imageTarget,task.config.scoreTargets[0],task.config.submitTarget].filter(Boolean);
  await Promise.allSettled(frames.map(f=>chrome.tabs.sendMessage(task.tabId,{type:'SET_MARKS',targets:targets.filter(t=>t.frameId===f.frameId)},{frameId:f.frameId})));
}
async function marksOwner(tabId) {
  return (await allTasks()).filter(t=>t.tabId===tabId && [t.config.imageTarget,t.config.scoreTargets?.[0],t.config.submitTarget].some(Boolean)).sort((a,b)=>Number(['running','trial'].includes(b.status))-Number(['running','trial'].includes(a.status)) || b.updatedAt-a.updatedAt)[0];
}
async function clearMarks(task) {
  const frames=await inject(task).catch(()=>[]);
  await Promise.allSettled(frames.map(f=>chrome.tabs.sendMessage(task.tabId,{type:'SET_MARKS',targets:[]},{frameId:f.frameId})));
}

async function stopPicking(task) {
  if (!task.pendingPick) return;
  // A closed or navigated-away tab must not prevent cancelling or deleting a task.
  const frames = await inject(task).catch(() => []);
  await Promise.allSettled(frames.map(f => chrome.tabs.sendMessage(task.tabId, { type: 'STOP_PICK' }, { frameId: f.frameId })));
  await patch(task.id, { pendingPick: null });
}

async function handle(message, sender) {
  await ready;
  if(['WEBSITE_STATUS','CHECK_WEBSITE'].includes(message.type)){
    if(sender.id!==chrome.runtime.id||sender.url?.split(/[?#]/)[0]!==chrome.runtime.getURL('panel.html'))throw Error('此页面无权检查更新');
    return message.type==='WEBSITE_STATUS'?website().status():website().check({force:message.force===true});
  }
  const panelSender = sender.id === chrome.runtime.id && sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL('panel.html');
  const storageSender=sender.id===chrome.runtime.id&&sender.url?.split(/[?#]/)[0]===chrome.runtime.getURL('storage.html');
  if((panelSender||storageSender)&&message.type==='STORAGE_STATUS')return {...await locationStatus(),migration:storageMigration,activeTasks:(await allTasks()).filter(t=>activeStatuses.includes(t.status)).length};
  if(storageSender&&['STORAGE_SET','STORAGE_MIGRATE'].includes(message.type))return lock('operations',async()=>{
    if(storageMaintenance)throw Error('正在迁移数据，请稍候');
    if(runners.size||(await allTasks()).some(t=>activeStatuses.includes(t.status)))throw Error('请先暂停所有阅卷任务');
    if(message.type==='STORAGE_SET'){await setActiveLocation(message.rootId || null);storageMigration={running:false,scanned:0,moved:0};return locationStatus();}
    storageMigration={running:true,scanned:0,moved:0,startedAt:Date.now()};
    const heartbeat=setInterval(()=>chrome.runtime.getPlatformInfo().catch(()=>{}),20000);
    storageMaintenance=(async()=>{
      try{
        const tasks=[...await allTasks()];for(const t of await archivedTasks())tasks.push(await archivedTask(t.id));
        for(const t of tasks)for(const record of t.history||[])await savePaperResult(t.id,record);
        const result=await migrateStoredData(progress=>Object.assign(storageMigration,progress));
        Object.assign(storageMigration,result,{running:false,completed:true});
      }catch(error){Object.assign(storageMigration,{running:false,error:error.message});}
      finally{clearInterval(heartbeat);storageMaintenance=null;}
    })();
    return storageMigration;
  });
  if(storageSender)throw Error('数据存储页无权执行此操作');
  if(storageMaintenance&&panelSender&&['NEW_TASK','COPY_TASK','SAVE','RENAME_TASK','TEST_KEY','TRIAL','START','PAUSE','FINISH','DELETE','PURGE_ARCHIVE','PREPARE_RESTART'].includes(message.type))throw Error('正在迁移数据，请稍候');
  if(panelSender&&['NEW_TASK','COPY_TASK','RENAME_TASK','TEST_KEY','TRIAL','START','PAUSE','FINISH','DELETE','BIND_CURRENT','USE_MODEL_PROFILE'].includes(message.type))void developer('用户操作：'+message.type,{taskId:message.id||null,tabId:message.tabId||null,activeTasks:runners.size});
  const recordsSender=sender.id===chrome.runtime.id&&sender.url?.split(/[?#]/)[0]===chrome.runtime.getURL('records.html');
  if(recordsSender){
    const url=new URL(sender.url),boundId=url.searchParams.get('task');
    if(url.searchParams.get('view')==='developer'){
      if(message.type==='DEVELOPER_LOGS')return readDeveloper(Number(message.afterSeq)||0);
      if(message.type==='DEVELOPER_PAGE')return queryStored('developer',null,message.options);
      if(message.type==='DEVELOPER_DETAIL')return readLog(null,null,Number(message.seq));
    }
    if(boundId!==message.id)throw Error('日志页只能查看绑定任务');
    let task=(await chrome.storage.local.get(keyOf(boundId)))[keyOf(boundId)]||await archivedTask(boundId);if(!task)throw Error('任务日志不存在');
    if(task.historyVersion!==1){task=await importTaskHistory(task);if(task.deletedAt)await archiveTask(task);else await writeTask(task);}
    if(message.type==='RECORDS_STATE'&&message.compact)return {name:task.name,deletedAt:task.deletedAt,historyCount:task.historyCount,
      lastSubmission:task.history?.at(-1)?.submissionState,consoleSeq:task.consoleSeq,config:{maxScore:task.config.maxScore}};
    if(message.type==='RECORDS_STATE')return publicTask(task);
    if(message.type==='RECORDS_PAGE')return queryStored('records',task.id,{...message.options,knownTotal:task.historyCount,knownMaxSeq:task.historyCount});
    if(message.type==='LOGS_PAGE')return queryStored('events',task.id,{...message.options,knownTotal:task.gradingTraceCount,knownMaxSeq:task.consoleSeq||0});
    if(message.type==='LOG_DETAIL'){const event=await readLog(task.id,message.runId,Number(message.seq));if(!['run','trial'].includes(event?.mode))throw Error('日志不存在');return event;}
    if(message.type==='RECORDS_LOGS')return readTraces(task.id,null,Number(message.afterSeq)||0,{gradingOnly:true});
    if(message.type==='RECORDS_DETAIL'){
      const record=await readRecord(task.id,message.recordId);if(!record)throw Error('阅卷记录不存在');
      const paper=await readPaper(task.id,record.id,record);
      return {...record,image:paper?.image || null,turns:paper?.turns || [],maxScore:record.maxScore??paper?.maxScore??task.config.maxScore};
    }
    throw Error('日志页无权执行此操作');
  }
  const contentSender = sender.tab && sender.id === chrome.runtime.id && !panelSender;
  if (contentSender) {
    if(['EXECUTION_STATE','EXECUTION_IMAGE','EXECUTION_POSITION','EXECUTION_LOGS','EXECUTION_RECORDS'].includes(message.type)){
      if(sender.frameId!==0)throw new Error('执行过程仅在顶层阅卷页面显示');
      const task=message.id?await getTask(message.id):await executionOwner(sender.tab.id);
      if(!task)return null;
      if(task.tabId!==sender.tab.id || new URL(sender.url).origin!==task.origin)throw new Error('页面无权查看此任务');
      if(message.type==='EXECUTION_STATE')return executionState(task);
      if(message.type==='EXECUTION_RECORDS'){await chrome.tabs.create({url:chrome.runtime.getURL('records.html?task='+encodeURIComponent(task.id)+'&view=logs')});return;}
      if(message.type==='EXECUTION_LOGS'){
        if(!task.consoleRun || task.consoleRun.mode==='test')return null;
        const afterSeq=Number.isSafeInteger(message.afterSeq)&&message.afterSeq>=0?message.afterSeq:0;
        return {taskId:task.id,runId:task.consoleRun.id,...await readTraceTail(task.id,80,afterSeq)};
      }
      if(message.type==='EXECUTION_IMAGE')return task.conversation?.some(t=>t.imageHash===message.hash) || task.consoleEvents?.some(e=>e.details?.imageHash===message.hash)?chatImages.get(`${task.id}:${message.hash}`)||null:null;
      const field=message.window==='debug'?'executionDebugPosition':'executionPosition';
      if(message.reset){await patch(task.id,{[field]:null});return;}
      const p=message.position;if(!p || !Number.isFinite(p.x) || !Number.isFinite(p.y))throw new Error('浮窗位置无效');
      const size=Number.isFinite(p.width)&&Number.isFinite(p.height)?{width:Math.max(1,Math.min(10000,p.width)),height:Math.max(1,Math.min(10000,p.height))}:{};
      await patch(task.id,{[field]:{x:Math.max(0,Math.min(100000,p.x)),y:Math.max(0,Math.min(100000,p.y)),collapsed:Boolean(p.collapsed),auto:Boolean(p.auto),...size}});return;
    }
    if(message.type==='QUESTION_CHANGED'){
      const task=(await allTasks()).find(t=>t.tabId===sender.tab.id&&['running','trial'].includes(t.status)&&t.config.questionTarget);
      if(!task)return {ok:true,ignored:true};
      let senderOrigin=null;try{senderOrigin=new URL(sender.url).origin;}catch{}
      if(senderOrigin!==task.origin)throw new Error('页面无权调用此操作');
      if(task.questionNumber?.text&&message.baseline!==task.questionNumber.text)return {ok:true,ignored:true};
      const before=String(message.baseline??'').slice(0,120),after=String(message.text??'').slice(0,120);
      const reason=`检测到题号已变化（「${before}」→「${after||'无法读取'}」），已暂停，避免把这份答卷填到另一道题。请回到原题号再继续。`;
      await trace(task.id,'task','题号发生变化，立即暂停任务',{原题号:before,当前题号:after,原因:message.reason||''},'error').catch(()=>{});
      const runner=runners.get(task.id);
      if(runner)runner.abort(Object.assign(new Error(reason),{code:'QUESTION_CHANGED'}));
      else if(['running','trial'].includes(task.status)){
        const latest=await patch(task.id,{status:task.status==='trial'?'draft':'paused',phase:'',error:reason,review:null});
        await startPauseAlarm(latest,'任务已暂停',`任务「${latest.name}」${reason}`).catch(()=>{});
      }
      return {ok:true};
    }
    if (!['PICK_SELECTED', 'PICK_CANCELLED'].includes(message.type)) throw new Error('页面无权调用此操作');
    const task = (await allTasks()).find(t => t.tabId === sender.tab.id && t.pendingPick);
    if (!task) return;
    if (message.type === 'PICK_CANCELLED') { await lock('picker:'+task.id,async()=>stopPicking(await getTask(task.id))); return; }
    if (message.kind !== task.pendingPick || !validDescriptor(message.target) || message.target.frameOrigin !== new URL(sender.url).origin) throw new Error('DOM 选择结果无效');
    const frames = await inject(task);
    await Promise.allSettled(frames.map(f => chrome.tabs.sendMessage(task.tabId, { type: 'STOP_PICK' }, { frameId: f.frameId })));
    await lock(task.id, async () => {
      const fresh = await getTask(task.id), config = fresh.config;
      const target = { ...message.target, kind: message.kind, frameId: sender.frameId };
      if (message.kind === 'image') config.imageTarget = target;
      else if (message.kind === 'submit') config.submitTarget = target;
      else if (message.kind === 'question') config.questionTarget = target;
      else config.scoreTargets = [target];
      fresh.config = config; fresh.pendingPick = null; fresh.error = '';
      if(message.kind!=='question'){fresh.trial = null;fresh.questionWatch = null;}
      else fresh.questionNumber = null;
      fresh.updatedAt = Date.now();
      await writeTask(fresh);
    });
    await syncMarks(await getTask(task.id));
    if(message.kind==='question'){
      const fresh=await getTask(task.id,{runtime:false});
      try{
        const info=await readQuestionText(fresh,fresh.config.questionTarget);
        const text=String(info?.text||'').replace(/\s+/g,' ').trim().slice(0,300);
        if(text)await patch(task.id,{questionNumber:{text,at:Date.now()}},{runtime:false});
      }catch{/* 选中的区域暂时读不到文字时保持「已选择」，开始试改前还会再读一次。 */}
    }
    return;
  }
  if (!panelSender) throw new Error('无权调用扩展操作');
  switch (message.type) {
    case 'MODEL_KEYS': {
      const task=await getTask(message.id,{runtime:false});
      return {apiKey:task.config.apiKey || '',ocrApiKey:task.config.ocrApiKey || '',updatedAt:task.updatedAt};
    }
    case 'OPEN_DEMO': {
      let task;
      if (message.id) {
        task = await getTask(message.id); checkConflict(task);
        if (task.history.length || task.submitted) throw new Error('这份任务已有阅卷记录，请从任务列表新建模拟任务');
        await stopPicking(task);
      }
      const window = await browserWindow();
      const tab = await chrome.tabs.create({ windowId: window.id, url: demoUrl(), active: true });
      await chrome.windows.update(window.id, { focused: true });
      if (task) {
        await clearMarks(task);
        const config = clone(task.config); config.imageTarget = null; config.scoreTargets = []; config.submitTarget = null; config.questionTarget = null;
        await patch(task.id, { tabId: tab.id, origin: new URL(demoUrl()).origin, url: demoUrl(), tabTitle: '模拟阅卷平台 · 数学第 37 题',
          config, pendingPick: null, trial: null, status: 'draft', phase: '', wizardStep: 0, error: '', questionWatch: null, questionNumber: null });
      }
      return { tabId: tab.id };
    }
    case 'CHAT_IMAGE': {
      const task = await getTask(message.id);
      const turn = task.conversation?.find(item => item.id === message.turnId);
      return turn ? chatImages.get(`${task.id}:${turn.imageHash}`) || null : null;
    }
    case 'STOP_REVIEW_ALERT': void stopReviewAlarm(message.id);return { ok: true };
    case 'RESUME_REVIEW_ALERT': {
      // Turning the sound back on while a paper is already waiting rings now.
      if(!await reviewSoundEnabled())return { ok: true };
      const waiting=(await allTasks()).find(t=>reviewAlarms.has(t.id));
      if(waiting)void playReviewAlert(waiting.id).catch(()=>{});
      return { ok: true };
    }
    case 'STATE': {
      const tab = await currentPage().catch(() => null);
      return { settings:publicSettings(await defaultSettings()),trash:(message.includeTrash===false?[]:await archivedTasks()).map(t=>({id:t.id,name:t.name,deletedAt:t.deletedAt,submitted:t.submitted,model:t.config.model})).sort((a,b)=>b.deletedAt-a.deletedAt),modelProfiles:(await savedModelProfiles()).map(publicModelProfile).sort((a,b)=>b.updatedAt-a.updatedAt), tasks: (message.compact?await Promise.all((await listTaskSummaries()).map(async t=>t.id===message.activeId?publicTask(await getTask(t.id,{runtime:false})):t)):(await allTasks()).map(publicTask)).sort((a,b)=>b.createdAt-a.createdAt),
        currentPage: tab ? { id: tab.id, title: tab.title, url: tab.url || tab.pendingUrl, available: canGrade(tab.url || tab.pendingUrl) } : null,
        tabs: (message.includeTabs===false?[]:await chrome.tabs.query({})).filter(t => canGrade(t.url)).map(t => ({ id: t.id, title: t.title, url: t.url, active: t.active })) };
    }
    case 'OPEN_STORAGE': {
      const url=chrome.runtime.getURL('storage.html'),existing=(await chrome.tabs.query({})).find(t=>t.url===url);
      if(existing){await chrome.tabs.update(existing.id,{active:true});await chrome.windows.update(existing.windowId,{focused:true});}
      else await chrome.tabs.create({url});return;
    }
    case 'NEW_TASK': return lock('task-names',async()=>{
      const tab = message.tabId === undefined ? await currentPage() : await chrome.tabs.get(Number(message.tabId));
      const taskUrl = tab.url || tab.pendingUrl;
      if (!canGrade(taskUrl)) throw new Error('请先打开一个阅卷网页或扩展内置模拟页面');
      const id = crypto.randomUUID();
      const task = { id, tabId: tab.id, origin: new URL(taskUrl).origin, tabTitle: isDemo(taskUrl) ? '模拟阅卷' : tabPageName(tab.title,taskUrl), url: taskUrl, name: defaultTaskName(await allTasks()), createdAt: Date.now(), updatedAt: Date.now(), status: 'draft', phase: '', wizardStep: 0, wizardVersion: 5, config: {...await defaultSettings(),model:''}, submitted: 0, history: [], historyCount:0,historyVersion:1,gradingTraceCount:0,logs: [], trial: null, keyTest: null, pendingPick: null, error: '' };
      task.aiVersion=1;
      task.validationVersion=2;
      await registerTask(task); return publicTask(task);
    });
    case 'COPY_TASK': return lock('task-names',async()=>copyTask(await getTask(message.id)));
    case 'BIND_CURRENT': {
      const task = await getTask(message.id); checkConflict(task);
      const tab = await currentPage(), url = tab.url || tab.pendingUrl;
      if (!canGrade(url)) throw new Error('请切换到阅卷页面');
      if (task.tabId === tab.id && task.origin === new URL(url).origin) return publicTask(task);
      if (task.history.length || task.submitted) throw new Error('已有阅卷记录的任务不能更换页面，请新建任务');
      await stopPicking(task);
      await clearMarks(task);
      const config = clone(task.config);config.imageTarget=null;config.scoreTargets=[];config.submitTarget=null;config.questionTarget=null;
      return publicTask(await patch(task.id,{tabId:tab.id,url,origin:new URL(url).origin,tabTitle:tabPageName(tab.title,url,'阅卷模拟测试'),config,
        trial:null,status:'draft',wizardStep:0,wizardVersion:5,pendingPick:null,error:'',questionWatch:null,questionNumber:null}));
    }
    case 'SAVE': return publicTask(await lock('task-names',()=>lock(message.id, async () => {
      const task = await getTask(message.id);
      const active=runners.has(task.id)||activeStatuses.includes(task.status);
      if(active && (task.status!=='running'||!isLiveConfigUpdate(message.config||{})))throw new Error('请先暂停任务，再修改 AI 或阅卷平台连接');
      const config = cleanConfig(message.config || {}, task.config);
      if(active)validateConfig(config);
      await updateValidation(task,config);
      task.config = config;
      if(Object.hasOwn(message,'restartCount')){
        if(active||!task.restartPlan)throw Error('当前任务不在重新开始配置中');
        task.restartPlan={...task.restartPlan,count:String(message.restartCount??'').slice(0,40)};
      }
      if (typeof message.name === 'string'&&message.name.trim()){task.name=validateTaskName(message.name,await allTasks(),task.id);task.nameCustom=true;}
      // 7–10 are the one-topic-per-page scoring questionnaire between 试改 and 正式阅卷.
      if (Number.isInteger(message.wizardStep)) task.wizardStep = Math.max(0, Math.min(10, message.wizardStep));
      task.updatedAt = Date.now(); await writeTask(task); return task;
    })));
    case 'RENAME_TASK': return publicTask(await lock('task-names',()=>lock(message.id,async()=>{const task=await getTask(message.id);task.name=validateTaskName(message.name,await allTasks(),task.id);task.nameCustom=true;task.updatedAt=Date.now();await writeTask(task);return task;})));
    case 'SET_TASK_TOTAL': return lock('operations',async()=>{
      if(storageMaintenance)throw Error('正在迁移数据，请稍候');
      let task=await lock('quota:'+message.id,()=>lock(message.id,async()=>{
        const fresh=await getTask(message.id);
        if(fresh.tabClosed)throw Error('绑定的标签页已关闭，请新建任务');
        if(['testing','trial'].includes(fresh.status))throw Error('请等待测试完成后修改份数');
        Object.assign(fresh,changeTaskTotal(fresh,message.total),{updatedAt:Date.now()});
        await writeTask(fresh);return fresh;
      }));
      if(task.status==='running'&&runLimitReached(task))task=await stopTask(task.id,true);
      return publicTask(task);
    });
    case 'PREPARE_RESTART': return lock('operations',async()=>{
      const task=await getTask(message.id);checkConflict(task);
      return publicTask(await patch(task.id,{restartPlan:prepareRestart(task),wizardStep:6,error:''}));
    });
    case 'OPEN_RECORDS': {
      const url=chrome.runtime.getURL(message.developer?'records.html?view=developer':`records.html?task=${encodeURIComponent(message.id)}`);
      const existing=(await chrome.tabs.query({})).find(t=>t.url===url);
      if(existing){await chrome.tabs.update(existing.id,{active:true});await chrome.windows.update(existing.windowId,{focused:true});return;}
      await chrome.tabs.create({url});return;
    }
    case 'SHOW_EXECUTION': {
      const task=await getTask(message.id);await inject(task);
      const state=executionState(task);if(!state)throw Error('请先开始测试阅卷');
      await chrome.tabs.sendMessage(task.tabId,{type:'EXECUTION_OPEN',task:state,window:message.window==='debug'?'debug':'chat'},{frameId:0});return;
    }
    case 'READ_MODEL_PROFILE': {
      const profile=(await savedModelProfiles()).find(p=>p.id===message.profileId);
      if(!profile)throw Error('模型配置已移除，请重新选择');
      return profile;
    }
    case 'LIST_MODEL_PROFILE_MODELS': {
      const profile=(await savedModelProfiles()).find(p=>p.id===message.profileId);
      if(message.profileId&&!profile)throw Error('模型配置已移除，请重新选择');
      const config=cleanConfig({...message.config,clearKey:!message.config?.apiKey?.trim()},{...DEFAULT_CONFIG,...profile});
      return listModels(config,new AbortController().signal);
    }
    case 'CREATE_MODEL_PROFILE': return lock('modelProfiles',async()=>{
      const profiles=await savedModelProfiles();
      const config=cleanConfig({...message.config,clearKey:!message.config?.apiKey?.trim()},DEFAULT_CONFIG);
      apiUrl(config);const candidate=await makeModelProfile(config);
      if(!candidate)throw Error('请填写完整的模型配置');
      const profile={...candidate,name:profileName(message.config?.name,candidate,profiles),updatedAt:Date.now()};
      await saveModelProfiles([...profiles,profile]);
      return {profile:publicModelProfile(profile),task:null};
    });
    case 'SAVE_MODEL_PROFILE': return lock('operations',()=>lock('modelProfiles',async()=>{
      const profiles=await savedModelProfiles(),old=profiles.find(p=>p.id===message.profileId);
      if(!old)throw Error('模型配置已移除，请重新选择');
      const config=cleanConfig({...message.config,clearKey:!message.config?.apiKey?.trim()},{...DEFAULT_CONFIG,...old});
      apiUrl(config);
      const candidate=await makeModelProfile(config);
      if(!candidate)throw Error('请填写完整的模型配置');
      const profile={...candidate,id:old.id,name:profileName(message.config?.name||old.name,candidate,profiles),updatedAt:Date.now()};
      const task=await replaceModelProfile(old,profile,profiles.map(p=>p.id===old.id?profile:p),message.id);
      return {profile:publicModelProfile(profile),task};
    }));
    case 'USE_MODEL_PROFILE': return publicTask(await lock(message.id,async()=>{
      const task=await getTask(message.id);checkConflict(task);
      const profile=(await savedModelProfiles()).find(p=>p.id===message.profileId);
      if(!profile)throw new Error('模型配置已移除，请重新选择');
      const config=cleanConfig(modelProfilePatch(profile,Boolean(message.ocr)),task.config);
      await updateValidation(task,config);
      Object.assign(task,{config,updatedAt:Date.now(),error:''});
      await writeTask(task);return task;
    }));
    case 'DELETE_MODEL_PROFILE': return lock('operations',()=>lock('modelProfiles',async()=>{
      const profiles=await savedModelProfiles(),old=profiles.find(p=>p.id===message.profileId);
      if(old)await replaceModelProfile(old,null,profiles.filter(p=>p.id!==old.id));
    }));
    case 'PICK': return lock('picker:'+message.id,async()=>{
      const task = await getTask(message.id); checkConflict(task);
      if (!['image', 'score', 'submit', 'question'].includes(message.kind)) throw new Error('选择类型无效');
      if ((await allTasks()).some(t => t.id !== task.id && t.tabId === task.tabId && (t.pendingPick || activeStatuses.includes(t.status)))) throw new Error('请先结束该标签页的其他操作');
      const frames = await inject(task);
      await patch(task.id, { pendingPick: message.kind, error: '' });
      await focusTaskPage(task);
      const result = await Promise.allSettled(frames.map(f => chrome.tabs.sendMessage(task.tabId, { type: 'START_PICK', kind: message.kind }, { frameId: f.frameId })));
      if (!result.some(r => r.status === 'fulfilled' && r.value?.ok)) throw new Error('无法进入 DOM 选择模式');
      return;
    });
    case 'CANCEL_PICK': return lock('picker:'+message.id,async()=>stopPicking(await getTask(message.id)));
    case 'CLEAR_TARGET': {
      const task = await getTask(message.id); checkConflict(task);
      const config = clone(task.config);
      if (message.kind === 'score') config.scoreTargets.splice(message.index, 1);
      else if (message.kind === 'image') config.imageTarget = null;
      else if (message.kind === 'submit') config.submitTarget = null;
      else if (message.kind === 'question') config.questionTarget = null;
      const changed = await patch(task.id, message.kind === 'question' ? { config, questionNumber: null } : { config, trial: null, status: 'draft' });
      await syncMarks(changed);return publicTask(changed);
    }
    case 'PREVIEW': { const task = await getTask(message.id); return readImage(task, new AbortController().signal); }
    case 'SETTINGS_KEYS': {const c=await defaultSettings();return {ocrApiKey:c.ocrApiKey||'',updatedAt:Date.now()};}
    case 'SAVE_SETTINGS': return lock('advancedSettings',async()=>{
      const c=cleanConfig(Object.fromEntries(Object.entries(message.config||{}).filter(([k])=>settingFields.includes(k)||k==='clearOcrKey')),await defaultSettings());
      if(!['image','ocr'].includes(c.gradingMode))throw Error('阅卷方式无效');
      if(!Number.isFinite(c.requestTimeout)||c.requestTimeout<10||c.requestTimeout>240)throw Error('单次请求超时应为 10～240 秒');
      try{validateScoringSettings(c);}catch(error){throw Error(error.message.replace(/requestTimeout/,'单次请求超时').replace(/cardDelay/,'提交后间隔').replace(/nextTimeout/,'等待下一题超时'));}
      const stored=Object.fromEntries(settingFields.map(k=>[k,c[k]]));stored.ocrApiKey=await sealText(stored.ocrApiKey);
      await chrome.storage.local.set({advancedSettings:stored});return {id:null,config:publicSettings(c)};
    });
    case 'LIST_MODELS': { const c=message.settings?await defaultSettings():(await getTask(message.id)).config;return listModels(message.ocr?ocrConfig(c):c,new AbortController().signal); }
    case 'TEST_KEY': case 'TRIAL': case 'START': return lock('operations', async () => {
      if(storageMaintenance)throw Error('正在迁移数据，请稍候');
      const task = await getTask(message.id); checkConflict(task); await checkTabConflict(task);
      if(task.tabClosed)throw Error('绑定的标签页已关闭，请新建任务');
      if (activeStatuses.includes(task.status)) throw new Error('任务已经开始，请等待当前操作完成');
      if(message.type==='TEST_KEY'&&message.profileId&&!(await savedModelProfiles()).some(p=>p.id===message.profileId))throw Error('模型配置已移除，请重新选择');
      if (!task.config.model.trim()) throw new Error('请先填写模型 ID');
      if(message.type==='TEST_KEY'){for(const c of [task.config,...(task.config.gradingMode==='ocr'?[ocrConfig(task.config)]:[])]){apiUrl(c);if(!c.model.trim())throw new Error('请选择模型');if(requiresKey(c.provider)&&!c.apiKey?.trim())throw new Error('请填写 API Key');}}else validateModelSettings(task.config,true);
      if (message.type !== 'TEST_KEY') {
        validateConfig(task.config,{runtime:message.type==='START'});
        // Name the model that still needs a test and point the panel at it. The error
        // never touches keyTest/trial: a missing recognition test must not cost the
        // teacher the connection test and trial they already passed.
        const parts=await connectionParts(task.config);
        if (!scoringConnectionHolds(task.keyTest,parts))
          throw fieldError('请先完成当前配置的 Key / 模型连接测试',[['test','请先完成连接测试，成功后继续']]);
        if ((task.config.gradingMode||'image')==='ocr' && !ocrConnectionHolds(task.keyTest,parts))
          throw fieldError('识别模型还没完成连接测试，请先测试识别模型的连接',[['test','识别模型还没完成连接测试，请先测试识别模型的连接']]);
      }
      // Editing the reference answer mid-run must not throw the run away: the trial
      // gate only applies before a task has produced its first record.
      const started=(task.submitted||0)>0 || (task.history||[]).length>0;
      // 试改通过即可开始：正常试改已点击提交；试改时 AI 要求人工复核的记录状态为 review，同样算通过。
      const trialRecord=task.trial?.recordId?(task.history.some(r=>r.id===task.trial.recordId&&['clicked','review'].includes(r.submissionState))?{submissionState:'ok'}:await readRecord(task.id,task.trial.recordId)):null;
      if (message.type === 'START' && !started && (task.trial?.signature !== await trialSignature(task.config) || !task.trial?.submitted || !['clicked','review'].includes(trialRecord?.submissionState))) throw new Error('请先完成当前配置的试改并确认结果');
      // 用户点「继续/开始」即表示已处理了暂停提示，停止响铃和通知。
      await stopReviewAlarm(task.id).catch(()=>{});
      silencedReviews.delete(task.id);
      await patch(task.id, { status: message.type === 'START' ? 'running' : message.type === 'TRIAL' ? 'trial' : 'testing', phase: '', error: '',...(message.type==='START'?{runSession:startRunSession(task),restartPlan:null}:message.type==='TEST_KEY'?{keyTest:null}:message.type==='TRIAL'?{trial:null}:{}),...{review:null},...{} });
      void launch(task, message.type === 'START' ? 'run' : message.type === 'TRIAL' ? 'trial' : 'test');
      return;
    });
    case 'CANCEL_TEST': return lock('operations',async()=>{const task=await getTask(message.id);if(task.status!=='testing')return;const done=runnerDone.get(task.id);runners.get(task.id)?.abort(new DOMException('测试已取消','AbortError'));if(done)await done;return publicTask(await patch(task.id,{status:'draft',phase:'',error:''}));});
    case 'PAUSE': void stopReviewAlarm(message.id);return publicTask(await stopTask(message.id));
    case 'FINISH': void stopReviewAlarm(message.id);return publicTask(await stopTask(message.id, true));
    case 'DELETE': return lock('operations', async () => {
      if(storageMaintenance)throw Error('正在迁移数据，请稍候');
      const task = await getTask(message.id);
      if ((activeStatuses.includes(task.status) || runners.has(task.id)) && message.force !== true) throw new Error('任务正在运行，是否强制终止');
      const done = runnerDone.get(task.id);
      if (done || activeStatuses.includes(task.status)) await stopTask(task.id, true);
      if (done) await done;
      void stopReviewAlarm(task.id);
      await stopPicking(await getTask(task.id));
      await clearMarks(task);
      const snapshot=publicTask(await getTask(task.id));
      snapshot.deletedAt=Date.now();snapshot.status='archived';snapshot.trial=null;snapshot.keyTest=null;snapshot.pendingPick=null;
      delete snapshot.config.hasKey;delete snapshot.config.hasOcrKey;
      await archiveTask(snapshot);
      await lock(task.id, () => removeTask(task.id));
      for (const key of chatImages.keys()) if (key.startsWith(`${task.id}:`)) chatImages.delete(key);
      return;
    });
    case 'PURGE_ARCHIVE': return lock('operations',async()=>{if(storageMaintenance)throw Error('正在迁移数据，请稍候');if(!await archivedTask(message.id))throw Error('回收站记录不存在');return purgeArchivedTask(message.id);});
    case 'PURGE_TRASH': return lock('operations',async()=>{
      if(storageMaintenance)throw Error('正在迁移数据，请稍候');
      if(!Array.isArray(message.ids)||message.ids.some(id=>typeof id!=='string'))throw Error('无效的回收站任务');
      const ids=[...new Set(message.ids)],existing=new Set((await archivedTasks()).map(t=>t.id));
      if(ids.some(id=>!existing.has(id)))throw Error('回收站内容已变化，请刷新后重试');
      let removed=0;
      try{for(const id of ids){await purgeArchivedTask(id);removed++;}}
      catch(error){throw Error(`已清除 ${removed} 个任务。${error.message}`);}
      return {removed};
    });
    case 'SHOW_MARKS': { await syncMarks(await getTask(message.id));return; }
    case 'ACTIVE_TASK_TAB': {
      const tab=await currentPage().catch(()=>null);
      if(!tab)return {id:null};
      const task=(await listTaskSummaries()).filter(item=>taskOnTab(item,tab)).sort((a,b)=>b.updatedAt-a.updatedAt)[0];
      return {id:task?.id||null};
    }
    case 'FOCUS_TAB': {
      const task=await getTask(message.id);
      const tab=await chrome.tabs.get(task.tabId).catch(()=>null);
      if(!tab)throw Error('绑定的标签页已关闭');
      let origin=null;try{origin=new URL(tab.url||tab.pendingUrl).origin;}catch{}
      if(origin!==task.origin)throw Error('标签页已离开原阅卷网站，请返回后重新确认');
      const current=await currentPage().catch(()=>null);
      if(current?.id===tab.id){
        // Opening a task is also the moment to refresh a stale or URL-like tab name.
        if(tab.title&&tab.title!==task.tabTitle&&!/^(https?:\/\/|chrome-extension:\/\/|file:\/\/)/i.test(tab.title))await patch(task.id,{tabTitle:tab.title}).catch(()=>{});
        return {ok:true,alreadyCurrent:true,tabId:tab.id};
      }
      await focusTaskPage(task);await syncMarks(task);return {ok:true,alreadyCurrent:false,tabId:tab.id};
    }
    default: throw new Error('未知扩展操作');
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if(message?.target==='review-alert')return false;
  if (message.type === 'PAGE_CHANGED') return;
  handle(message, sender).then(data => respond({ ok: true, data })).catch(error => respond({ ok: false, error: error.message || '操作失败', ...(error.fieldErrors?{fieldErrors:error.fieldErrors}:{}) }));
  return true;
});
function notifyPageChanged() { void chrome.runtime.sendMessage({ type: 'PAGE_CHANGED' }).catch(() => {}); }
chrome.tabs.onActivated.addListener(notifyPageChanged);
// Switching to a task's own page is how a teacher returns to a task, so tell the
// panel which task now owns the active tab.
chrome.tabs.onActivated.addListener(({tabId}) => void notifyTaskTab(tabId));
chrome.tabs.onActivated.addListener(async()=>{await ready;await silenceAlarmOnActiveTab();});
chrome.tabs.onUpdated.addListener((id, changes) => {
  if (changes.url || changes.title || changes.status === 'complete') notifyPageChanged();
  if (changes.url) void notifyTaskTab(id);
  if(changes.status==='complete')void (async()=>{
    await ready;
    const task=await marksOwner(id);
    if(task)await syncMarks(task);
  })().catch(()=>{});
});
chrome.windows.onFocusChanged.addListener(async id => {
  if (id === chrome.windows.WINDOW_ID_NONE) return;
  const window = await chrome.windows.get(id).catch(() => null);
  if (window?.type === 'normal') await chrome.storage.session.set({ browserWindowId: id });
  notifyPageChanged();
  await ready;
  const [tab]=await chrome.tabs.query({windowId:id,active:true}).catch(()=>[]);
  if(tab)await notifyTaskTab(tab.id);
  await silenceAlarmOnActiveTab();
});
chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== 'watchdog') return;
  await ready;
  for (const task of await listTaskSummaries()) if (activeStatuses.includes(task.status) && !runners.has(task.id)) {
    const wasRun=task.status==='running';
    const message='运行已中断，请核对最后一份的提交状态再继续';
    await patch(task.id, { status: 'paused', error: message });
    if(wasRun)await startPauseAlarm(task,'任务已暂停',`任务「${task.name}」已暂停：${message}`).catch(()=>{});
  }
});
chrome.tabs.onRemoved.addListener(async tabId => {
  await ready;
  for (const task of await allTasks()) if (task.tabId === tabId) {
    const wasRun=task.status==='running';
    await stopTask(task.id);
    await patch(task.id, { tabClosed:true,error: '绑定的标签页已关闭，请新建任务' });
    if(wasRun)await startPauseAlarm(task,'任务已暂停',`任务「${task.name}」已暂停：绑定的标签页已关闭，请新建任务。`).catch(()=>{});
  }
});
