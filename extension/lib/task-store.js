// Live details are kept separately so listing tasks never loads AI transcripts.
import {readRuntime,writeRuntime,removeRuntime} from './trace-store.js';
import {taskProgress} from './task-run.js';
import {sealConfig,openConfig} from './secret-vault.js';
function taskSummary(task){
  const c=task.config,incomplete=task.status==='completed'?Boolean(task.restartPlan):Boolean(task.restartPlan)||taskProgress(task).total===null||Number(task.wizardStep||0)<6||!task.keyTest||!task.trial?.submitted||!c.imageTarget||c.scoreTargets?.length!==1||!c.submitTarget||!c.reference?.trim()||!(Number(c.maxScore)>0)||!c.model?.trim();
  const {id,name,tabId,origin,tabTitle,url,status,phase,error,imageWait,tabClosed,createdAt,updatedAt,submitted,runSession,restartPlan,wizardStep,deletedAt,keyTestAttempt}=task;
  return {id,name,tabId,origin,tabTitle,url,status,phase,error,imageWait,tabClosed,createdAt,updatedAt,submitted,runSession,restartPlan,wizardStep,deletedAt,keyTestAttempt,
    config:{model:c.model,paperCount:c.paperCount,maxScore:c.maxScore},summaryOnly:true,configurationIncomplete:incomplete};
}
let directoryQueue=Promise.resolve();
function editDirectory(fn){const next=directoryQueue.catch(()=>{}).then(fn);directoryQueue=next;return next;}
const liveFields=['conversation','consoleEvents','consoleImage'];
function liveTurn(turn){
  const text=value=>typeof value==='string'&&value.length>32768?value.slice(0,32768)+'\n（完整内容请在阅卷记录中查看）':value;
  return {...turn,prompt:text(turn.prompt),rawReply:text(turn.rawReply),...(turn.reply?{reply:{scores:turn.reply.scores,score:turn.reply.score,confidence:turn.reply.confidence,needs_review:turn.reply.needs_review,student_answer:text(turn.reply.student_answer),feedback:text(turn.reply.feedback)}}:{})};
}
export async function taskEntries(task){
  const snapshot={...task},runtime={};
  for(const key of liveFields){if(key in snapshot)runtime[key]=snapshot[key];delete snapshot[key];}
  if(runtime.consoleEvents){
    const recent=runtime.consoleEvents.slice(-80);
    runtime.consoleEvents=task.consoleArchiveError||!Number.isFinite(task.consoleSeq)?recent:
      recent.filter(event=>!Number.isFinite(event.seq)||event.seq>task.consoleSeq-80);
  }
  if(runtime.conversation)runtime.conversation=runtime.conversation.slice(-6).map(liveTurn);
  snapshot.config=await sealConfig(snapshot.config);
  return {['task:'+task.id]:snapshot,['summary:'+task.id]:taskSummary(snapshot),...(Object.keys(runtime).length?{['runtime:'+task.id]:runtime}:{})};
}
export async function writeTask(task,{summary=true}={}){
  const entries=await taskEntries(task),runtime=entries['runtime:'+task.id];
  if(runtime){await writeRuntime(task.id,runtime);entries['task:'+task.id].runtimeVersion=1;delete entries['runtime:'+task.id];}
  if(!summary)delete entries['summary:'+task.id];
  await chrome.storage.local.set(entries);
}
export async function readTask(id,{runtime=true}={}){
  if(!runtime){
    const key='task:'+id,task=(await chrome.storage.local.get(key))[key];
    if(!task)throw Error('任务不存在');
    task.config=await openConfig(task.config);
    return task;
  }
  const data=await chrome.storage.local.get(['task:'+id,'runtime:'+id]),task=data['task:'+id];
  if(!task)throw Error('任务不存在');
  return {...task,...(task.runtimeVersion===1?await readRuntime(id):data['runtime:'+id]),config:await openConfig(task.config)};
}
export async function listTasks(){
  const ids=(await chrome.storage.local.get('taskIds')).taskIds;
  if(ids)return Promise.all(Object.values(await chrome.storage.local.get(ids.map(id=>'task:'+id))).filter(Boolean).map(async task=>({...task,config:await openConfig(task.config)})));
  if(chrome.storage.local.getKeys){const keys=(await chrome.storage.local.getKeys()).filter(key=>key.startsWith('task:'));return Promise.all(Object.values(await chrome.storage.local.get(keys)).map(async task=>({...task,config:await openConfig(task.config)})));}
  // One-time compatibility path for releases that had no task directory.
  return Promise.all(Object.entries(await chrome.storage.local.get(null)).filter(([key])=>key.startsWith('task:')).map(async([,task])=>({...task,config:await openConfig(task.config)})));
}
export async function taskIds(){
  const saved=(await chrome.storage.local.get('taskIds')).taskIds;if(saved)return saved;
  if(chrome.storage.local.getKeys)return (await chrome.storage.local.getKeys()).filter(key=>key.startsWith('task:')).map(key=>key.slice(5));
  return (await listTasks()).map(task=>task.id);
}
export function registerTask(task){return editDirectory(async()=>{
  const ids=await taskIds();
  await chrome.storage.local.set({...(await taskEntries(task)),taskIds:[...new Set([...ids,task.id])]});
});}
export function removeTask(id){return editDirectory(async()=>{
  const ids=await taskIds();
  await chrome.storage.local.remove(['task:'+id,'runtime:'+id,'summary:'+id]);
  await removeRuntime(id);
  await chrome.storage.local.set({taskIds:ids.filter(key=>key!==id)});
});}

export async function listTaskSummaries(){
  const ids=(await chrome.storage.local.get('taskIds')).taskIds;
  if(!ids)return (await listTasks()).map(taskSummary);
  const values=await chrome.storage.local.get(ids.map(id=>'summary:'+id)),missing=ids.filter(id=>!values['summary:'+id]);
  for(let start=0;start<missing.length;start+=30){const tasks=await chrome.storage.local.get(missing.slice(start,start+30).map(id=>'task:'+id)),additions={};for(const task of Object.values(tasks))additions['summary:'+task.id]=taskSummary(task);Object.assign(values,additions);await chrome.storage.local.set(additions);}
  return Object.values(values);
}
