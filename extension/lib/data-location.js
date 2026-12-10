// The browser retains directory handles and small indexes. Bulk data can live in
// a user-selected directory. Full-page storage and record views request permission.
let database;
const fileLocks=new Map();
function open(){return database ||= new Promise((resolve,reject)=>{
  const r=indexedDB.open('yue-data-locations',1);
  r.onupgradeneeded=()=>{r.result.createObjectStore('roots',{keyPath:'id'});r.result.createObjectStore('settings');};
  r.onsuccess=()=>{r.result.onversionchange=()=>{r.result.close();database=null;};resolve(r.result);};
  r.onerror=()=>{database=null;reject(r.error);};
});}
async function get(store,key){const db=await open();return new Promise((resolve,reject)=>{const r=db.transaction(store).objectStore(store).get(key);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
async function put(store,value,key){const db=await open();return new Promise((resolve,reject)=>{const tx=db.transaction(store,'readwrite');if(key===undefined)tx.objectStore(store).put(value);else tx.objectStore(store).put(value,key);tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});}
export async function savedLocations(){const db=await open();return new Promise((resolve,reject)=>{const r=db.transaction('roots').objectStore('roots').getAll();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
export async function activeLocation(){return await get('settings','active') || null;}
export async function taskDirectories(taskId){
  safeId(taskId);
  const folders=[],locked=[];
  for(const root of await savedLocations()){
    const permission=await root.handle.queryPermission({mode:'read'}).catch(()=>'denied');
    if(permission!=='granted'){locked.push(root);continue;}
    try{
      const tasks=await root.handle.getDirectoryHandle('tasks');
      folders.push({...root,directory:await tasks.getDirectoryHandle(taskId),path:`${root.name}/tasks/${taskId}`});
    }catch(error){if(error.name!=='NotFoundError')throw error;}
  }
  return {folders,locked,active:await activeLocation()};
}
export async function registerLocation(handle){
  if(handle.kind!=='directory')throw Error('请选择文件夹');
  const folder=handle.name==='阅桥数据'?handle:await handle.getDirectoryHandle('阅桥数据',{create:true});
  for(const root of await savedLocations())if(await root.handle.isSameEntry(folder))return root.id;
  const root={id:crypto.randomUUID(),name:handle.name==='阅桥数据'?handle.name:handle.name+'/阅桥数据',handle:folder,createdAt:Date.now()};
  await put('roots',root);return root.id;
}
async function directory(rootId,write=false){
  const root=await get('roots',rootId);
  if(!root)throw Error('找不到数据目录，请在设置 → 数据存储重新选择');
  if(await root.handle.queryPermission({mode:write?'readwrite':'read'})!=='granted')throw Error(`请在设置 → 数据存储重新选择“${root.name}”以授权访问`);
  return root.handle;
}
function parts(path){const values=path.split('/');if(values.some(p=>!p||p==='.'||p==='..'||/[\\:]/.test(p)))throw Error('无效的数据文件路径');return values;}
async function file(root,path,create=false){const names=parts(path);let dir=root;for(const name of names.slice(0,-1))dir=await dir.getDirectoryHandle(name,{create});return dir.getFileHandle(names.at(-1),{create});}
async function write(root,path,value){
  const handle=await file(root,path,true),stream=await handle.createWritable();
  try{await stream.write(value);await stream.close();}catch(error){await stream.abort().catch(()=>{});throw error;}
  const actual=await handle.getFile(),expected=typeof value==='string'?new Blob([value]):value;
  if(actual.size!==expected.size)throw Error('数据文件写入校验失败');
  if(typeof value==='string' && await actual.text()!==value)throw Error('数据文件内容校验失败');
}
async function readJSON(root,path,missing=false){try{return JSON.parse(await (await (await file(root,path)).getFile()).text());}catch(error){if(missing&&error.name==='NotFoundError')return {};throw error;}}
function safeId(id){if(!/^[a-zA-Z0-9_-]+$/.test(id))throw Error('无效的任务数据编号');return id;}
async function exclusive(key,fn){const before=fileLocks.get(key)||Promise.resolve(),next=before.catch(()=>{}).then(fn);fileLocks.set(key,next);try{return await next;}finally{if(fileLocks.get(key)===next)fileLocks.delete(key);}}
export async function setActiveLocation(rootId){
  if(rootId){const dir=await directory(rootId,true);await write(dir,'storage-info.json',JSON.stringify({application:'阅桥',formatVersion:1},null,2));}
  await put('settings',rootId || null,'active');
}
export async function locationStatus(){
  const active=await activeLocation(),roots=[];
  for(const root of await savedLocations())roots.push({id:root.id,name:root.name,permission:await root.handle.queryPermission({mode:'readwrite'}).catch(()=>'denied')});
  const estimate=await navigator.storage.estimate().catch(()=>({}));
  return {active,name:roots.find(r=>r.id===active)?.name || '浏览器本地存储',roots,browserBytes:estimate.usage || 0};
}
function externalIndex(store,value,ref){
 const index=Object.fromEntries(Object.entries(value).filter(([name])=>['id','taskId','paperId','runId','seq','at','mode','phase','status','message','sequence','name','deletedAt','submitted','index','score','studentAnswer','feedback','search','imageHash','maxScore','hasArchive','grading','task','historyVersion','historyCount','gradingTraceCount','consoleSeq'].includes(name)));
 if(store==='archives')index.config={model:value.config?.model};
 return {...index,external:ref};
}
export async function externalizeLogs(store,entries,rootId=undefined){
 if(!['events','developer'].includes(store))throw Error('不支持的日志类型');
 rootId=rootId===undefined?await activeLocation():rootId;
 if(!rootId)return entries;
 const root=await directory(rootId,true),groups=new Map(),indexes=[];
 for(const entry of entries){
  const value={...entry};delete value.external;
  const segment=String(Math.floor((value.seq-1)/100)).padStart(8,'0'),key=String(value.seq);
  const path=store==='developer'?`developer/${segment}.json`:`tasks/${safeId(value.taskId)}/logs/${segment}.json`;
  if(!groups.has(path))groups.set(path,[]);groups.get(path).push({key,value});
  indexes.push(externalIndex(store,value,{rootId,path,key}));
 }
 for(const [path,rows] of groups)await exclusive(rootId+':'+path,async()=>{
  const bucket=await readJSON(root,path,true);for(const {key,value} of rows)bucket[key]=value;
  await write(root,path,JSON.stringify(bucket));
 });
 return indexes;
}
export async function externalize(store,entry,rootId=undefined){
 if(store==='events'||store==='developer')return (await externalizeLogs(store,[entry],rootId))[0];
  rootId=rootId===undefined?await activeLocation():rootId;
  if(!rootId)return entry;
  const root=await directory(rootId,true),value=structuredClone(entry);delete value.external;
  let path,key;
  if(store==='paperTurns'){
    path=`tasks/${safeId(value.taskId)}/papers/${safeId(value.paperId)}/conversation.json`;key=value.id;
  }else if(store==='papers'){
    const base=`tasks/${safeId(value.taskId)}/papers/${safeId(value.id)}`;
    if(value.image?.dataUrl){
      const extension=({'image/png':'png','image/jpeg':'jpg','image/gif':'gif','image/webp':'webp'})[value.image.mime]||'bin',imagePath=base+'/image.'+extension;
      const blob=await (await fetch(value.image.dataUrl)).blob();await write(root,imagePath,blob);
      const stored=await (await file(root,imagePath)).getFile();
      const [a,b]=await Promise.all([blob.arrayBuffer(),stored.arrayBuffer()].map(async buffer=>new Uint8Array(await crypto.subtle.digest('SHA-256',await buffer))));
      if(a.some((byte,i)=>byte!==b[i]))throw Error('答题图片写入校验失败');
      delete value.image.dataUrl;value.imageFile=imagePath;
    }
    path=base+'/paper.json';
  }else if(store==='records')path=`tasks/${safeId(value.taskId)}/papers/${safeId(value.id)}/record.json`;
  else if(store==='archives')path=`tasks/${safeId(value.id)}/task.json`;
  else throw Error('不支持的数据类型');
  await exclusive(rootId+':'+path,async()=>{
    if(key!==undefined){const bucket=await readJSON(root,path,true);bucket[key]=value;await write(root,path,JSON.stringify(bucket));}
    else await write(root,path,JSON.stringify(value,null,2));
  });
  return externalIndex(store,value,{rootId,path,...(key!==undefined?{key}: {})});
}
async function materialize(value,ref,root,images){
  if(!value)throw Error('数据文件缺少此记录，请检查数据目录');
  if(value.imageFile&&images){
    const bytes=new Uint8Array(await (await (await file(root,value.imageFile)).getFile()).arrayBuffer());let binary='';
    for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
    value={...value,image:{...value.image,dataUrl:`data:${value.image.mime};base64,${btoa(binary)}`}};delete value.imageFile;
  }
  return value;
}
export async function hydrateEntries(entries,{images=true}={}){
  const buckets=new Map();
  return Promise.all(entries.map(async entry=>{
    if(!entry?.external)return entry;
    const ref=entry.external,cacheKey=ref.rootId+':'+ref.path;
    if(!buckets.has(cacheKey))buckets.set(cacheKey,(async()=>{const root=await directory(ref.rootId);return {root,data:await readJSON(root,ref.path)};})());
    const {root,data}=await buckets.get(cacheKey);return materialize(ref.key!==undefined?data[ref.key]:data,ref,root,images);
  }));
}
export async function hydrateEntry(entry,options){return (await hydrateEntries([entry],options))[0];}
export async function removeExternalTask(taskId,rootIds){
  safeId(taskId);
  const roots=(await savedLocations()).filter(root=>!rootIds||rootIds.has(root.id));
  // Check every directory first, so lost permissions cannot look like a
  // successful purge or discard the browser indexes needed for retrying it.
  for(const root of roots)await directory(root.id,true);
  for(const root of roots){
    try{const dir=await directory(root.id,true),tasks=await dir.getDirectoryHandle('tasks');await tasks.removeEntry(taskId,{recursive:true});}
    catch(error){if(error.name!=='NotFoundError')throw error;}
  }
}
