import {exportJSON} from './lib/export-json.js';
import {taskDirectories} from './lib/data-location.js';
import './lib/i18n.js';
const i18n=globalThis.__yueI18n;
await i18n.loadLanguage();
const params=new URL(location.href).searchParams,taskId=params.get('task'),developer=params.get('view')==='developer';
if(developer&&params.get('embedded')==='1')document.documentElement.classList.add('embedded-records');
const $=selector=>document.querySelector(selector),esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let task=null,view=developer?'developer':params.get('view')==='logs'?'logs':'records',sortKey=null,direction=1,page=0,rows=[],data={total:0,matched:0,maxSeq:0},refreshing=false,again=false,detailRequest=0,requestVersion=0,lastRevision='',searchTimer;
const pageSize=50;
let folderState=null,folderPreviewUrl=null;
$('#open-folder').hidden=developer;
$('#ai-summary').hidden=developer||!taskId;
function releaseFolderPreview(){if(folderPreviewUrl)URL.revokeObjectURL(folderPreviewUrl);folderPreviewUrl=null;}
function folderCurrent(state){return state.path.at(-1)||state.locations.folders[state.root].directory;}
function folderPath(state){return state.locations.folders[state.root].path+state.path.map(handle=>'/'+handle.name).join('');}
function folderPermissions(locations){return locations.locked.map((root,index)=>`<button class="button secondary folder-authorize" data-folder-authorize="${index}">授权访问 ${esc(root.name)}</button>`).join('');}
function folderNavigation(state,file=false){
  const folders=state.locations.folders;
  return `<div class="folder-navigation">${file?'<button class="button secondary" data-folder-action="back">返回文件夹</button>':state.path.length?'<button class="button secondary" data-folder-action="parent">上一级</button>':''}${!file&&folders.length>1?`<select id="folder-root" aria-label="记录保存目录">${folders.map((folder,index)=>`<option value="${index}" ${index===state.root?'selected':''}>${esc(folder.name)}</option>`).join('')}</select>`:''}<p class="folder-path" title="${esc(folderPath(state))}">${esc(folderPath(state))}</p></div>`;
}
function showFolderError(error){
  if(!folderState||!$('#record-detail').open)return;
  releaseFolderPreview();
  $('#record-content').innerHTML=`<p class="callout error" role="alert">${esc(error.message)}</p><button class="button secondary" data-folder-action="reopen">重新打开</button>`;
}
async function renderFolderPage(offset=0){
  const state=folderState,token=++detailRequest;
  releaseFolderPreview();$('#detail-title').textContent='记录文件夹';$('#record-content').textContent='正在读取…';
  const dir=folderCurrent(state),previous=state.page;
  const forward=previous?.dir===dir&&offset===previous.offset+previous.entries.length&&previous.next;
  const iterator=forward?previous.iterator:dir.values(),entries=forward?[previous.next]:[];
  if(!forward)for(let index=0;index<offset;index++){
    if(token!==detailRequest)return;
    if((await iterator.next()).done)break;
  }
  while(entries.length<pageSize){
    if(token!==detailRequest)return;
    const next=await iterator.next();if(next.done)break;entries.push(next.value);
  }
  const next=entries.length===pageSize?(await iterator.next()).value:null;
  if(token!==detailRequest||folderState!==state)return;
  state.page={dir,offset,iterator,entries,next};
  $('#record-content').innerHTML=folderNavigation(state)+`<div class="folder-list" role="list">${entries.map((entry,index)=>`<div role="listitem"><button class="folder-entry" data-folder-item="${index}"><img class="ui-icon" src="icons/ui/${entry.kind==='directory'?'folder-open':/\.(png|jpe?g|gif|webp)$/i.test(entry.name)?'image':'notebook-text'}.svg" width="20" height="20" alt=""><span>${esc(entry.name)}</span><small>${entry.kind==='directory'?'文件夹':'文件'}</small></button></div>`).join('')||'<p class="hint">此文件夹为空。</p>'}</div>${folderPermissions(state.locations)}<div class="pagination"><button class="button secondary" data-folder-action="previous" ${offset?'':'disabled'}>上一页</button><span>第 ${Math.floor(offset/pageSize)+1} 页</span><button class="button secondary" data-folder-action="next" ${next?'':'disabled'}>下一页</button></div>`;
}
async function openRecordFolder(){
  const token=++detailRequest,dialog=$('#record-detail');
  releaseFolderPreview();folderState={locations:null,root:0,path:[],page:null};
  $('#detail-title').textContent='记录文件夹';$('#record-content').hidden=false;$('#detail-content').hidden=true;$('#detail-content').textContent='';$('#record-content').textContent='正在读取…';
  if(!dialog.open)dialog.showModal();
  const locations=await taskDirectories(taskId);
  if(token!==detailRequest||!dialog.open)return;
  folderState.locations=locations;
  if(locations.folders.length){
    const active=locations.folders.findIndex(root=>root.id===locations.active);folderState.root=Math.max(0,active);
    await renderFolderPage();return;
  }
  $('#record-content').innerHTML=`<p class="hint">${locations.locked.length?'请授权访问记录保存目录。':locations.active?'未找到当前任务的保存文件夹。':'记录保存在浏览器中，尚未设置文件夹。'}</p>${folderPermissions(locations)}<button class="button secondary folder-storage" data-folder-action="storage">储存位置</button>`;
}
async function openFolderFile(handle){
  const state=folderState,token=++detailRequest;releaseFolderPreview();$('#record-content').textContent='正在读取…';
  const file=await handle.getFile();if(token!==detailRequest||folderState!==state)return;
  const image=/\.(png|jpe?g|gif|webp)$/i.test(handle.name),text=/\.(json|txt|log)$/i.test(handle.name),limit=256*1024;
  let content='<p class="hint">此文件不支持预览。</p>';
  if(image&&file.size<=32*1024*1024){folderPreviewUrl=URL.createObjectURL(file);content=`<img class="record-image" src="${folderPreviewUrl}" alt="${esc(handle.name)}">`;}
  else if(text){
    const value=await file.slice(0,limit).text();if(token!==detailRequest||folderState!==state)return;
    content=`${file.size>limit?'<p class="hint">仅预览前 256 KB，下载可查看完整内容。</p>':''}<pre class="folder-file-text">${esc(value)}</pre>`;
  }else if(image)content='<p class="hint">图片较大，请下载查看。</p>';
  folderPreviewUrl ||=URL.createObjectURL(file);
  $('#detail-title').textContent=handle.name;
  $('#record-content').innerHTML=folderNavigation(state,true)+`<div class="folder-file-actions"><span class="hint">${file.size.toLocaleString()} 字节</span><a class="button secondary" download="${esc(handle.name)}" href="${folderPreviewUrl}">下载文件</a></div>`+content;
}
async function folderAction(event){
  const item=event.target.closest('[data-folder-item]');
  if(item){
    const handle=folderState.page.entries[Number(item.dataset.folderItem)];
    if(handle.kind==='directory'){folderState.path.push(handle);folderState.page=null;await renderFolderPage();}
    else await openFolderFile(handle);
    return;
  }
  const authorize=event.target.closest('[data-folder-authorize]');
  if(authorize){
    const state=folderState,root=state.locations.locked[Number(authorize.dataset.folderAuthorize)];
    if(await root.handle.requestPermission({mode:'read'})!=='granted')throw Error('尚未获得文件夹访问权限');
    if(folderState!==state||!$('#record-detail').open)return;
    await openRecordFolder();return;
  }
  const action=event.target.closest('[data-folder-action]')?.dataset.folderAction;
  if(action==='storage'){await chrome.tabs.create({url:chrome.runtime.getURL('storage.html')});return;}
  if(action==='reopen'){await openRecordFolder();return;}
  if(action==='parent'){folderState.path.pop();folderState.page=null;await renderFolderPage();}
  if(action==='previous'||action==='next')await renderFolderPage(Math.max(0,folderState.page.offset+(action==='next'?pageSize:-pageSize)));
  if(action==='back')await renderFolderPage(folderState.page.offset);
}
async function send(type,extra={}){const r=await chrome.runtime.sendMessage({type,id:taskId,...extra});if(!r.ok)throw Error(r.error);return r.data;}
function options(){return {query:$('#search').value,status:$('#status-filter').value,mode:developer?'all':$('#mode-filter').value,sort:sortKey,direction,offset:page*pageSize,limit:pageSize};}
function filters(){
  $('#status-filter').innerHTML=view==='records'?'<option value="all">全部提交状态</option><option value="clicked">已点击提交</option><option value="pending">待核对</option><option value="blocked">未点击提交</option>':'<option value="all">全部日志状态</option><option value="start">开始</option><option value="success">完成</option><option value="error">失败</option><option value="uncertain">状态不确定</option><option value="cancelled">已取消</option><option value="warn">注意</option>';
  $('#mode-filter').hidden=developer;
}
function render(){
  const pages=Math.max(1,Math.ceil(data.matched/pageSize));
  $('#count').textContent=`${data.matched} / ${data.total} 条`;
  const columns=view==='records'?[['index','份数'],['at','时间'],['mode','模式'],['score','得分'],['status','提交状态'],['studentAnswer','学生作答'],['feedback','评分依据'],['','详情']]:[['index','序号'],['at','时间'],['task','任务 / 运行'],['phase','阶段'],['status','状态'],['message','日志'],['','详情']];
  $('#table-head').innerHTML='<tr>'+columns.map(([key,label])=>`<th scope="col" ${key?`aria-sort="${sortKey===key?(direction===1?'ascending':'descending'):'none'}"`:''}>${key?`<button type="button" data-sort="${key}" aria-label="按${label}${sortKey===key?(direction===1?'降序排序':'取消排序'):'升序排序'}">${label}${sortKey===key?(direction===1?' ↑':' ↓'):''}</button>`:label}</th>`).join('')+'</tr>';
  $('#table-body').innerHTML=rows.map((r,i)=>view==='records'?`<tr><td>${r.index}</td><td class="time">${esc(new Date(r.at).toLocaleString())}</td><td>${r.mode==='trial'?'测试阅卷':'正式阅卷'}</td><td class="table-score">${esc(r.score)} / ${esc(r.maxScore??task.config.maxScore)}</td><td>${r.status==='clicked'?'已点击提交':r.status==='blocked'?'未点击提交':'待核对'}</td><td><span class="table-summary table-student-answer">${esc(r.studentAnswer||'未记录学生作答')}</span></td><td><span class="table-summary">${esc(r.feedback)}</span></td><td><button class="button secondary" data-detail="${i}">${r.hasArchive?'图片与对话':'查看'}</button></td></tr>`:`<tr><td>${r.seq}</td><td class="time">${esc(new Date(r.at).toISOString())}</td><td><span class="table-summary">${esc(r.task||task?.name||'扩展')}<br>${esc(r.runId||'')}</span></td><td>${esc(r.phase)}</td><td>${esc(r.status)}</td><td><span class="table-summary">${esc(r.message)}</span></td><td><button class="button secondary" data-detail="${i}">完整内容</button></td></tr>`).join('')||`<tr><td colspan="${columns.length}">暂无符合条件的记录</td></tr>`;
  $('#page-number').textContent=`${page+1} / ${pages}`;$('#previous').disabled=page===0;$('#next').disabled=page>=pages-1;
  for(const button of document.querySelectorAll('[data-view]'))button.setAttribute('aria-pressed',String(button.dataset.view===view));
}
const aggregationNames={average:'平均分',median:'中位数',min:'最低分',max:'最高分',mode:'众数（无唯一众数时取平均）',modeReview:'取众数（没有众数就复核）',confidence:'取置信度最高的一轮',review:'分差过大人工复核，否则取平均'};
function roundsSection(record){
  const rounds=Array.isArray(record.result?.rounds)?record.result.rounds:[];
  if(rounds.length<2)return '';
  const confidence=value=>typeof value==='number'?Math.round(value*100)+'%':'—';
  return `<section class="record-rounds"><h3>多轮评分（共 ${rounds.length} 轮）</h3><table class="record-rounds-table"><thead><tr><th>轮次</th><th>得分</th><th>置信度</th></tr></thead><tbody>${rounds.map((round,index)=>`<tr><td>第 ${index+1} 轮</td><td>${esc((round.scores||[]).map(value=>Number(value)).join(' / '))}</td><td>${confidence(round.confidence)}</td></tr>`).join('')}</tbody></table><p class="hint">最终合分：${esc(aggregationNames[record.result.aggregation]||record.result.aggregation||'未记录')}${record.result.confidenceRound?`（采用第 ${record.result.confidenceRound} 轮）`:''}</p></section>`;
}
function paperContent(record){
  const stages={ocr:'识别',grading:'评分'};
  const image=record.image?.dataUrl;
  return `<section class="record-image-section"><h3>发送的图片</h3>${image?`<img class="record-image" src="${esc(image)}" alt="本份阅卷实际发送的答题图片">`:'<p class="hint">此旧记录未保存图片。</p>'}</section><section class="record-student-answer"><h3>学生作答</h3><div class="record-answer-text">${esc(record.result.student_answer || '未记录学生作答')}</div></section>${roundsSection(record)}<section class="record-conversation"><h3>AI 对话</h3>${record.turns.length?record.turns.map(turn=>`<article class="record-turn"><div class="record-turn-meta">${esc(stages[turn.stage]||turn.stage)}${turn.round?` · 第 ${esc(turn.round)} 轮`:''} · ${esc(new Date(turn.startedAt).toLocaleString())}</div><div class="record-message"><strong>发送给 ${esc(turn.model)}</strong>${turn.hasImage?'<small>包含上方图片</small>':''}<pre>${esc(turn.prompt)}</pre></div><div class="record-message"><strong>${esc(turn.model)}</strong><pre>${esc(turn.rawReply || turn.error || (turn.state==='waiting'?'请求未完成':'未收到回复'))}</pre></div></article>`).join(''):'<p class="hint">此旧记录未保存 AI 对话。</p>'}</section><details class="record-result"><summary>评分结果</summary><pre>${esc(JSON.stringify(record.result,null,2))}</pre></details>`;
}
async function openDetail(row,isRecord){
  if(!row)return;
  releaseFolderPreview();folderState=null;
  const token=++detailRequest,dialog=$('#record-detail');
  $('#detail-title').textContent=isRecord?'第 '+row.index+' 份 · 阅卷记录':'完整日志';
  $('#record-content').hidden=!isRecord;$('#detail-content').hidden=isRecord;
  (isRecord?$('#record-content'):$('#detail-content')).textContent='正在读取…';
  if(!dialog.open)dialog.showModal();
  try{
    const detail=await send(isRecord?'RECORDS_DETAIL':developer?'DEVELOPER_DETAIL':'LOG_DETAIL',{recordId:row.id,runId:row.runId,seq:row.seq});
    if(token!==detailRequest||!dialog.open)return;
    if(isRecord)$('#record-content').innerHTML=paperContent(detail);else $('#detail-content').textContent=JSON.stringify(detail,null,2);
  }catch(error){if(token===detailRequest&&dialog.open)(isRecord?$('#record-content'):$('#detail-content')).textContent=error.message;}
}
function pageType(){return developer?'DEVELOPER_PAGE':view==='records'?'RECORDS_PAGE':'LOGS_PAGE';}
async function refresh(force=false){
  // Opening this page without a task (a bookmark, or a stale link) used to reach
  // IndexedDB with an empty key and surface a raw browser error.
  if(!developer && !taskId){$('#error').hidden=false;$('#error').textContent='没有指定任务，请从阅桥侧栏打开阅卷记录。';$('.table-scroll').setAttribute('aria-busy','false');return;}
  if(refreshing){again ||= force;return;}refreshing=true;
  const version=requestVersion;
  try{
    if(!developer){
      task=await send('RECORDS_STATE',{compact:true});$('#page-title').textContent=task.name;$('#page-subtitle').textContent=(task.deletedAt?'回收站 · 仅可查看 · ':'')+'阅卷记录 · 点击列标题排序';document.title=task.name+' · 阅卷记录';
      const revision=view+':'+(view==='records'?[task.historyCount,task.lastSubmission,task.config.maxScore].join(':'):task.consoleSeq);
      if(!force&&revision===lastRevision)return;lastRevision=revision;
    }else{$('#page-title').textContent='开发者日志';document.title='开发者日志';$('#page-subtitle').textContent='扩展全局 · 多任务调度、模型请求与异常';$('#view-tabs').hidden=true;}
    $('.table-scroll').setAttribute('aria-busy','true');
    for(const button of $('#table-body').querySelectorAll('button'))button.disabled=true;
    const next=await send(pageType(),{options:options()});
    if(version!==requestVersion){again=true;return;}
    data=next;rows=data.rows;
    const last=Math.max(0,Math.ceil(data.matched/pageSize)-1);if(page>last){page=last;again=true;return;}
    $('#error').hidden=true;render();
  }catch(error){$('#error').hidden=false;$('#error').textContent=error.message;lastRevision='';}finally{refreshing=false;$('.table-scroll').setAttribute('aria-busy','false');for(const button of $('#table-body').querySelectorAll('button'))button.disabled=false;if(again){again=false;void refresh(true);}}
}
function changed(){requestVersion++;render();void refresh(true);}
document.addEventListener('click',e=>{
  const sort=e.target.closest('[data-sort]');if(sort){if(sortKey!==sort.dataset.sort){sortKey=sort.dataset.sort;direction=1;}else if(direction===1)direction=-1;else{sortKey=null;direction=1;}page=0;changed();}
  const tab=e.target.closest('[data-view]');if(tab){view=tab.dataset.view;sortKey=null;direction=1;page=0;filters();changed();}
  const detail=e.target.closest('[data-detail]');if(detail)void openDetail(rows[Number(detail.dataset.detail)],view==='records');
});
$('#search').addEventListener('input',()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>{page=0;changed();},250);});
for(const key of ['status-filter','mode-filter'])$('#'+key).addEventListener('change',()=>{page=0;changed();});
$('#previous').addEventListener('click',()=>{page--;changed();});$('#next').addEventListener('click',()=>{page++;changed();});$('#close-detail').addEventListener('click',()=>$('#record-detail').close());
$('#record-detail').addEventListener('close',()=>{detailRequest++;$('#record-content').replaceChildren();$('#detail-content').textContent='';});
$('#record-detail').addEventListener('close',()=>{releaseFolderPreview();folderState=null;});
$('#open-folder').addEventListener('click',()=>void openRecordFolder().catch(showFolderError));
$('#record-content').addEventListener('click',event=>{if(folderState)void folderAction(event).catch(showFolderError);});
$('#record-content').addEventListener('change',event=>{
  if(event.target.id!=='folder-root'||!folderState)return;
  folderState.root=Number(event.target.value);folderState.path=[];folderState.page=null;void renderFolderPage().catch(showFolderError);
});
async function runExport(exportView,onProgress){
  const query={...options(),offset:0},name=task?.name||'开发者日志';
  if(exportView==='records'&&view!=='records')query.status='all';
  const type=exportView==='records'?'RECORDS_PAGE':developer?'DEVELOPER_PAGE':'LOGS_PAGE';
  return exportJSON({name:(developer?'开发者日志':name+'-'+(exportView==='records'?'阅卷记录':'运行日志'))+'.json',header:{task:name,view:exportView},
    loadPage:page=>send(type,{options:{...query,...page}}),
    loadItem:row=>send(exportView==='records'?'RECORDS_DETAIL':developer?'DEVELOPER_DETAIL':'LOG_DETAIL',{recordId:row.id,runId:row.runId,seq:row.seq}).then(detail=>({...row,...detail})),
    onProgress});
}
$('#export').addEventListener('click',async()=>{
  const exportView=view,button=$('#export');button.disabled=true;
  try{
    await runExport(exportView,count=>{button.textContent=`已导出 ${count} 条`;});
  }catch(error){if(error.name!=='AbortError'){$('#error').hidden=false;$('#error').textContent=error.message;}}
  finally{button.disabled=false;button.textContent='导出 JSON';}
});
$('#ai-summary').addEventListener('click',async()=>{
  const dialog=$('#ai-summary-dialog'),status=$('#ai-summary-status'),button=$('#ai-summary');
  if(!dialog.open)dialog.showModal();
  status.classList.remove('error');status.textContent='正在导出 JSON…';button.disabled=true;
  try{
    const result=await runExport('records',count=>{status.textContent=`正在导出 ${count} 条…`;});
    status.textContent=`已导出 ${result.count} 条。请把下载的 JSON 文件作为附件发给 AI，再输入下面的提示词。`;
  }catch(error){
    if(error.name==='AbortError')status.textContent='已取消导出，可以重新点击「发给 AI 总结」。';
    else{status.classList.add('error');status.textContent='导出失败：'+error.message;}
  }finally{button.disabled=false;}
});
$('#close-ai-summary').addEventListener('click',()=>$('#ai-summary-dialog').close());
let refreshTimer;
chrome.storage.onChanged.addListener((changes,area)=>{
  const change=changes['task:'+taskId];
  if(area!=='local'||!change||document.hidden||refreshTimer)return;
  const a=change.oldValue,b=change.newValue;
  if(a&&b&&a.name===b.name&&a.deletedAt===b.deletedAt&&(view==='records'
    ?a.historyCount===b.historyCount&&a.history?.at(-1)?.submissionState===b.history?.at(-1)?.submissionState&&a.config.maxScore===b.config.maxScore
    :a.consoleSeq===b.consoleSeq))return;
  refreshTimer=setTimeout(()=>{refreshTimer=null;if(!document.hidden)void refresh();},750);
});
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh();});
i18n.observe(document.documentElement);
filters();await refresh(true);setInterval(()=>{if(!document.hidden)void refresh();},developer?4000:30000);
