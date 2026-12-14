// Large images, complete conversations and diagnostic events live in IndexedDB;
// task snapshots stay small. Archives remain until explicitly purged from trash.
import {externalize,externalizeLogs,hydrateEntry,hydrateEntries,activeLocation,removeExternalTask} from './data-location.js';
import {previewTrace} from './console.js';
let database;
const pageCounts=new Map();
function open() {
  return database ||= new Promise((resolve,reject)=>{
    const request=indexedDB.open('yue-execution-traces',5);
    request.onupgradeneeded=()=>{
      const store=request.result.objectStoreNames.contains('events')?request.transaction.objectStore('events'):request.result.createObjectStore('events',{keyPath:['taskId','runId','seq']});
      if(!store.indexNames.contains('taskId'))store.createIndex('taskId','taskId');
      if(!store.indexNames.contains('taskSeq'))store.createIndex('taskSeq',['taskId','seq']);
      if(!request.result.objectStoreNames.contains('developer'))request.result.createObjectStore('developer',{keyPath:'seq',autoIncrement:true});
      if(!request.result.objectStoreNames.contains('archives'))request.result.createObjectStore('archives',{keyPath:'id'});
      if(!request.result.objectStoreNames.contains('papers'))request.result.createObjectStore('papers',{keyPath:['taskId','id']}).createIndex('taskId','taskId');
      if(!request.result.objectStoreNames.contains('paperTurns')){
        const turns=request.result.createObjectStore('paperTurns',{keyPath:['taskId','paperId','id']});
        turns.createIndex('taskId','taskId');turns.createIndex('paper',['taskId','paperId']);
      }
      const records=request.result.objectStoreNames.contains('records')?request.transaction.objectStore('records'):request.result.createObjectStore('records',{keyPath:['taskId','id']});
      if(!request.result.objectStoreNames.contains('runtime'))request.result.createObjectStore('runtime',{keyPath:'id'});
      if(!records.indexNames.contains('taskId'))records.createIndex('taskId','taskId');
      if(!records.indexNames.contains('imageHash'))records.createIndex('imageHash',['taskId','imageHash']);
      for(const field of ['index','at','mode','score','status','studentAnswer','feedback'])if(!records.indexNames.contains(field))records.createIndex(field,['taskId',field]);
      for(const name of ['events','developer']){
        const target=request.transaction.objectStore(name);
        for(const field of ['index','at','phase','status','message','task'])if(!target.indexNames.contains('page:'+field))target.createIndex('page:'+field,name==='events'?['taskId','grading',field==='index'?'seq':field]:field==='index'?'seq':field);
        const cursor=target.openCursor();cursor.onsuccess=()=>{const row=cursor.result;if(row){row.update(logIndex(row.value));row.continue();}};
      }
    };
    request.onsuccess=()=>{request.result.onversionchange=()=>{request.result.close();database=null;};resolve(request.result);};
    request.onerror=()=>{database=null;reject(request.error);};
  });
}
async function putEntry(store,value){const db=await open();return new Promise((resolve,reject)=>{const tx=db.transaction(store,'readwrite'),r=tx.objectStore(store).put(value);let key;r.onsuccess=()=>{key=r.result;};tx.oncomplete=()=>resolve(key);tx.onabort=()=>reject(tx.error || Error('无法保存数据索引'));});}
async function getEntry(store,key){const db=await open();return new Promise((resolve,reject)=>{const r=db.transaction(store).objectStore(store).get(key);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
export const readRuntime=id=>getEntry('runtime',id);
export const writeRuntime=(id,value)=>putEntry('runtime',{...value,id});
export async function removeRuntime(id){const db=await open();return new Promise((resolve,reject)=>{const tx=db.transaction('runtime','readwrite');tx.objectStore('runtime').delete(id);tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});}
function logIndex(event){return {...event,grading:['run','trial'].includes(event.mode)?1:0,task:event.task||event.details?.taskName||event.details?.taskId||event.taskId||'扩展',search:event.search||JSON.stringify(event).toLocaleLowerCase()};}
function recordHashIndex(stored,value){
  if(value.submissionState==='blocked'||value.status==='blocked'){stored.blockedImageHash=value.imageHash||value.blockedImageHash;delete stored.imageHash;}
  return stored;
}
export async function saveRecord(taskId,record,index){
  const value={...record,taskId,index,score:(record.result?.scores||[]).reduce((a,b)=>a+b,0),status:record.submissionState,
    studentAnswer:record.result?.student_answer||'',feedback:record.result?.feedback||'',search:JSON.stringify(record).toLocaleLowerCase()};
  const stored=await externalize('records',value);
  // A definite refusal before click is retryable; only pending/attempted
  // submissions reserve the hash. Keep the original hash in the full record.
  await putEntry('records',recordHashIndex(stored,record));
}
export async function readRecord(taskId,id){const value=await hydrateEntry(await getEntry('records',[taskId,id]));if(!value)return null;const {taskId:_,index,score,status,studentAnswer,feedback,search,blockedImageHash,...record}=value;if(blockedImageHash)record.imageHash=blockedImageHash;return record;}
export async function hasRecordHash(taskId,hash){const db=await open();return new Promise((resolve,reject)=>{const r=db.transaction('records').objectStore('records').index('imageHash').count(IDBKeyRange.only([taskId,hash]));r.onsuccess=()=>resolve(r.result>0);r.onerror=()=>reject(r.error);});}
export async function countGradingTraces(taskId){const db=await open();return new Promise((resolve,reject)=>{const r=db.transaction('events').objectStore('events').index('page:index').count(IDBKeyRange.bound([taskId,1],[taskId,1,[]]));r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
export async function readLog(taskId,runId,seq){return hydrateEntry(await getEntry(taskId?'events':'developer',taskId?[taskId,runId,seq]:seq));}
function previewRow(name,value){
  const text=v=>String(v??'').slice(0,240);
  if(name==='records')return {id:value.id,index:value.index,at:value.at,mode:value.mode,maxScore:value.maxScore,hasArchive:value.hasArchive,
    score:value.score,status:value.status,studentAnswer:text(value.studentAnswer),feedback:text(value.feedback),submissionState:value.status,
    result:{scores:[value.score],feedback:text(value.feedback),student_answer:text(value.studentAnswer)}};
  return {id:value.id,seq:value.seq,index:value.seq,at:value.at,mode:value.mode,runId:value.runId,phase:value.phase,status:value.status,
    message:text(value.message),task:value.task||value.taskId,details:{taskName:value.task||value.taskId}};
}
// Sorting/filtering runs on an IndexedDB cursor. Only a single page is returned;
// large images, full prompts and replies are loaded solely by the detail action.
export async function queryStored(name,taskId,options={}){
  const db=await open(),limit=Math.max(1,Math.min(200,Number(options.limit)||50)),offset=Math.max(0,Number(options.offset)||0);
  const record=name==='records',allowed=record?['index','at','mode','score','status','studentAnswer','feedback']:['index','at','task','phase','status','message'];
  const sort=allowed.includes(options.sort)?options.sort:'index',query=String(options.query||'').trim().toLocaleLowerCase();
  const descending=options.direction===-1,upper=Number.isSafeInteger(options.upperSeq)?options.upperSeq:Number.MAX_SAFE_INTEGER;
  return new Promise((resolve,reject)=>{
    const store=db.transaction(name).objectStore(name),source=store.index(record?sort:'page:'+sort);
    let range=taskId?(record?IDBKeyRange.bound([taskId],[taskId,[]]):IDBKeyRange.bound([taskId,1],[taskId,1,[]])):undefined;
    if(options.exportPage){
      const rows=[];let nextCursor=null,seeked=false;
      const r=source.openCursor(range,descending?'prev':'next');r.onerror=()=>reject(r.error);
      r.onsuccess=()=>{
        const c=r.result;if(!c||rows.length===limit){resolve({rows,total:options.snapshotTotal||0,matched:c?offset+rows.length+1:offset+rows.length,maxSeq:upper,nextCursor});return;}
        if(options.afterCursor&&!seeked){seeked=true;const {key,primaryKey}=options.afterCursor,comparison=indexedDB.cmp(c.key,key)||indexedDB.cmp(c.primaryKey,primaryKey);if((descending?comparison>0:comparison<0)){c.continuePrimaryKey(key,primaryKey);return;}}
        if(options.afterCursor&&indexedDB.cmp(c.key,options.afterCursor.key)===0&&indexedDB.cmp(c.primaryKey,options.afterCursor.primaryKey)===0){c.continue();return;}
        const v=c.value,seq=record?v.index:v.seq;
        if(seq<=upper&&(!options.status||options.status==='all'||v.status===options.status)&&(!options.mode||options.mode==='all'||v.mode===options.mode)&&(!query||(v.search||JSON.stringify(v).toLocaleLowerCase()).includes(query))){rows.push(previewRow(name,v));nextCursor={key:c.key,primaryKey:c.primaryKey};}
        c.continue();
      };return;
    }
    const filtered=query||(options.status&&options.status!=='all')||(options.mode&&options.mode!=='all');
    if(!filtered&&(upper===Number.MAX_SAFE_INTEGER||sort==='index')){
      if(sort==='index'&&upper!==Number.MAX_SAFE_INTEGER)range=taskId?IDBKeyRange.bound(record?[taskId]:[taskId,1],record?[taskId,upper]:[taskId,1,upper]):IDBKeyRange.upperBound(upper);
      const known=Number.isSafeInteger(options.knownTotal)&&Number.isSafeInteger(options.knownMaxSeq)&&(upper===Number.MAX_SAFE_INTEGER||upper===options.knownMaxSeq);
      const cacheKey=name+':'+taskId+':'+upper,cached=upper===Number.MAX_SAFE_INTEGER?null:pageCounts.get(cacheKey);
      const rows=[];let nextCursor=null,skipped=false,maxSeq=known?options.knownMaxSeq:cached?.maxSeq||0,total=known?options.knownTotal:cached?.total,finished=false,counted=known||Boolean(cached),located=counted;
      const done=()=>{if(finished&&counted&&located){if(upper!==Number.MAX_SAFE_INTEGER){pageCounts.set(cacheKey,{total,maxSeq});while(pageCounts.size>128)pageCounts.delete(pageCounts.keys().next().value);}resolve({rows,total,matched:total,maxSeq,offset,limit,nextCursor});}};
      if(!counted){const count=source.count(range),last=store.index(record?'index':'page:index').openKeyCursor(taskId?(record?IDBKeyRange.bound([taskId],[taskId,upper]):IDBKeyRange.bound([taskId,1],[taskId,1,upper])):IDBKeyRange.upperBound(upper),'prev');count.onsuccess=()=>{total=count.result;counted=true;done();};count.onerror=()=>reject(count.error);last.onerror=()=>reject(last.error);last.onsuccess=()=>{maxSeq=last.result?(taskId?last.result.key.at(-1):last.result.key):0;located=true;done();};}
      const r=source.openCursor(range,descending?'prev':'next');r.onerror=()=>reject(r.error);r.onsuccess=()=>{const c=r.result;if(!c||rows.length===limit){finished=true;done();return;}if(!skipped&&offset){skipped=true;c.advance(offset);return;}rows.push(previewRow(name,c.value));nextCursor={key:c.key,primaryKey:c.primaryKey};c.continue();};return;
    }
    const rows=[];let matched=0,total=0,maxSeq=0,nextCursor=null;
    const request=source.openCursor(range,descending?'prev':'next');
    request.onerror=()=>reject(request.error);
    request.onsuccess=()=>{
      const cursor=request.result;if(!cursor){resolve({rows,total,matched,maxSeq,offset,limit,nextCursor});return;}
      const value=cursor.value,seq=record?value.index:value.seq;
      if(seq<=upper && (record||!taskId||['run','trial'].includes(value.mode))){
        total++;maxSeq=Math.max(maxSeq,seq);
        if((!options.status||options.status==='all'||(record?value.status:value.status)===options.status)&&
          (!options.mode||options.mode==='all'||value.mode===options.mode)&&
          (!query||(value.search||JSON.stringify(value).toLocaleLowerCase()).includes(query))){
          if(matched>=offset&&rows.length<limit){rows.push(previewRow(name,value));nextCursor={key:cursor.key,primaryKey:cursor.primaryKey};}matched++;
        }
      }
      cursor.continue();
    };
  });
}
// Retry-safe import: keep the original history until all individual rows are
// durable. Re-running after interruption overwrites the same primary keys.
export async function importTaskHistory(task){
  if(task.historyVersion===1)return task;
  const history=task.history||[];
  for(let i=0;i<history.length;i++){await saveRecord(task.id,history[i],i+1);await savePaperResult(task.id,history[i]);}
  return {...task,historyVersion:1,historyCount:history.length,history:history.slice(-3)};
}
export async function recoverTaskHistory(task){
  const db=await open(),entries=await new Promise((resolve,reject)=>{
    const rows=[],r=db.transaction('records').objectStore('records').index('index').openKeyCursor(IDBKeyRange.bound([task.id],[task.id,[]]),'prev');
    r.onerror=()=>reject(r.error);r.onsuccess=()=>{
      const c=r.result;
      if(!c){resolve(rows.reverse());return;}
      const index=c.key[1];
      if(!rows.length&&index===(task.historyCount||0)){resolve([]);return;}
      rows.push({index,id:c.primaryKey[1]});
      if(rows.length===3)resolve(rows.reverse());else c.continue();
    };
  });
  if(!entries.length)return task;
  const count=entries.at(-1).index;
  const history=[];for(const entry of entries)history.push(await readRecord(task.id,entry.id));
  return {...task,historyCount:count,history};
}
export async function savePaper(taskId,paper) {
  const entry=await externalize('papers',{...paper,taskId});
  await putEntry('papers',entry);
  return {local:!entry.external};
}
export async function savePaperTurn(taskId,paperId,turn) {
  await putEntry('paperTurns',await externalize('paperTurns',{...turn,taskId,paperId}));
}
export async function patchPaperTurn(taskId,paperId,id,changes) {
  const stored=await getEntry('paperTurns',[taskId,paperId,id]);
  if(stored)await putEntry('paperTurns',await externalize('paperTurns',{...await hydrateEntry(stored),...changes},stored.external?.rootId));
}
export async function readPaper(taskId,id,record) {
  const db=await open();
  const result=await new Promise((resolve,reject)=>{
    const tx=db.transaction(['papers','paperTurns']),paper=tx.objectStore('papers').get([taskId,id]),turns=tx.objectStore('paperTurns').index('paper').getAll(IDBKeyRange.only([taskId,id]));
    tx.oncomplete=()=>resolve(paper.result?{paper:paper.result,turns:turns.result}:null);
    tx.onabort=()=>reject(tx.error || Error('无法读取阅卷记录'));
  });
  if(!result)return null;
  const paper=await hydrateEntry(result.paper);
  const currentRecord=record??await readRecord(taskId,id);
  return {...paper,...(currentRecord?{record:currentRecord}:{}),turns:(await hydrateEntries(result.turns)).sort((a,b)=>a.sequence-b.sequence)};
}
export async function savePaperResult(taskId,record){
  const stored=await getEntry('papers',[taskId,record.id]);if(!stored)return;
  const paper=await hydrateEntry(stored,{images:false});
  await putEntry('papers',await externalize('papers',{...paper,record},stored.external?.rootId));
}
export async function appendTrace(taskId,event) {
  return appendTraces(taskId,[event]);
}
export async function appendTraces(taskId,events) {
  if(!events.length)return;
  const entries=await externalizeLogs('events',events.map(event=>logIndex({...event,taskId}))),db=await open();
  await new Promise((resolve,reject)=>{
    const tx=db.transaction('events','readwrite'),store=tx.objectStore('events');for(const entry of entries)store.put(entry);
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||Error('无法保存运行日志'));
  });
}
export async function readTraces(taskId,runId,afterSeq=0,{gradingOnly=false}={}) {
  const db=await open();
  return new Promise((resolve,reject)=>{
    const store=db.transaction('events').objectStore('events');
    const range=runId?IDBKeyRange.bound([taskId,runId,afterSeq+1],[taskId,runId,Number.MAX_SAFE_INTEGER]):IDBKeyRange.bound([taskId,afterSeq+1],[taskId,Number.MAX_SAFE_INTEGER]);
    const source=runId?store:store.index('taskSeq');
    if(gradingOnly){
      const events=[],request=source.openCursor(range);
      request.onsuccess=()=>{const cursor=request.result;if(!cursor){resolve({events,hasMore:false});return;}const {taskId,...event}=cursor.value;if(['run','trial'].includes(event.mode)){if(events.length===200){resolve({events,hasMore:true});return;}events.push(event);}cursor.continue();};
      request.onerror=()=>reject(request.error);return;
    }
    const request=source.getAll(range,201);
    request.onsuccess=()=>{
      const events=request.result.slice(0,200).map(({taskId,...event})=>event);
      resolve({events,hasMore:request.result.length>200});
    };
    request.onerror=()=>reject(request.error);
  }).then(async result=>({...result,events:(await hydrateEntries(result.events)).map(({taskId,...event})=>event)}));
}
export async function readTraceTail(taskId,limit=80,afterSeq=0){
  const db=await open();
  const entries=await new Promise((resolve,reject)=>{
    const rows=[],r=db.transaction('events').objectStore('events').index('page:index').openCursor(IDBKeyRange.bound([taskId,1,afterSeq],[taskId,1,[]],true),'prev');
    r.onerror=()=>reject(r.error);r.onsuccess=()=>{const c=r.result;if(!c||rows.length===limit){resolve(rows.reverse());return;}rows.push(c.value.external?{external:c.value.external}:previewTrace(c.value));c.continue();};
  });
  const events=(await hydrateEntries(entries)).map((event,index)=>entries[index].external?previewTrace(event):event);
  return {events,hasMore:false};
}
export async function archiveTask(task){await putEntry('archives',await externalize('archives',task));}
export async function archivedTasks(){const db=await open();return new Promise((resolve,reject)=>{const rows=[],r=db.transaction('archives').objectStore('archives').openCursor();r.onsuccess=()=>{const c=r.result;if(!c){resolve(rows);return;}const {id,name,deletedAt,submitted,config}=c.value;rows.push({id,name,deletedAt,submitted,config:{model:config?.model}});c.continue();};r.onerror=()=>reject(r.error);});}
export async function archivedTask(id){return hydrateEntry(await getEntry('archives',id));}
// Deleting one index entry at a time costs about 150 µs in Chrome, and a single
// transaction holds the whole database: a 60,000-entry purge froze every other
// read for 9 s (100,000 for close to a minute). Purge in bounded transactions
// and yield between them so the panel and records views keep responding.
const PURGE_BATCH=500;
const yieldToLoop=()=>new Promise(resolve=>setTimeout(resolve,0));
function deleteTaskBatch(db,name,id,limit){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(name,'readwrite'),store=tx.objectStore(name);
    if(!store.indexNames.contains('taskId')){tx.abort();reject(Error('数据索引不完整，请重新加载扩展'));return;}
    let removed=0;
    const request=store.index('taskId').openKeyCursor(IDBKeyRange.only(id));
    request.onsuccess=()=>{
      const cursor=request.result;
      if(!cursor||removed>=limit)return;
      store.delete(cursor.primaryKey);removed++;
      if(removed<limit)cursor.continue();
    };
    request.onerror=()=>reject(request.error);
    tx.oncomplete=()=>resolve(removed);
    tx.onabort=()=>reject(tx.error||Error('无法清除本地存档'));
  });
}
export async function purgeArchivedTask(id){const db=await open();
  // Earlier migrations leave copies in registered folders. Purge this task's
  // directory from all of them before removing its browser indexes.
  await removeExternalTask(id);
  for(const name of ['events','papers','paperTurns','records']){
    let removed;
    do{removed=await deleteTaskBatch(db,name,id,PURGE_BATCH);if(removed)await yieldToLoop();}
    while(removed>=PURGE_BATCH);
  }
  // The archive row goes last: a failed purge leaves the task in the trash so
  // the user can retry it instead of half-deleting it silently.
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('archives','readwrite');
    tx.objectStore('archives').delete(id);
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||Error('无法清除回收站记录'));
  });
}
export async function appendDeveloper(event) {
  const indexed=logIndex(event),seq=await putEntry('developer',indexed);
  if(await activeLocation())await putEntry('developer',await externalize('developer',{...indexed,seq}));
}
export async function readDeveloper(afterSeq=0) {
  const db=await open();return new Promise((resolve,reject)=>{const request=db.transaction('developer').objectStore('developer').getAll(IDBKeyRange.lowerBound(afterSeq+1),201);request.onsuccess=()=>resolve({events:request.result.slice(0,200),hasMore:request.result.length>200});request.onerror=()=>reject(request.error);}).then(async result=>({...result,events:await hydrateEntries(result.events)}));
}
export async function migrateStoredData(progress=()=>{}){
  const db=await open(),target=await activeLocation();let scanned=0,moved=0;
  for(const name of ['papers','paperTurns','records','events','developer','archives']){
    let after;
    while(true){
      const batch=await new Promise((resolve,reject)=>{const store=db.transaction(name).objectStore(name),range=after===undefined?undefined:IDBKeyRange.lowerBound(after,true),r=store.getAll(range,name==='papers'?1:20),keys=store.getAllKeys(range,name==='papers'?1:20);r.onerror=keys.onerror=()=>reject(r.error||keys.error);keys.onsuccess=()=>resolve({values:r.result,keys:keys.result});});
      if(!batch.values.length)break;
      for(const entry of batch.values){
        scanned++;
        if((entry.external?.rootId||null)!==target){
          const value=await hydrateEntry(entry);
          if(name==='papers'){
            const record=await readRecord(value.taskId,value.id);
            if(record)value.record=record;
          }
          const stored=await externalize(name,value,target);
          await putEntry(name,name==='records'?recordHashIndex(stored,value):stored);moved++;
        }
        progress({scanned,moved,store:name});
      }
      after=batch.keys.at(-1);
    }
  }
  return {scanned,moved};
}
export async function deleteTraces(taskId) {
  const db=await open();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('events','readwrite'),store=tx.objectStore('events');
    const request=store.index('taskId').openKeyCursor(IDBKeyRange.only(taskId));
    request.onsuccess=()=>{const cursor=request.result;if(cursor){store.delete(cursor.primaryKey);cursor.continue();}};
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error || Error('无法删除诊断日志'));
  });
}
