import { DEFAULT_CONFIG, PROVIDERS, apiUrl, validateModelSettings, neverReviews } from './lib/core.js';
import { modelsFor, imageCapable, requiresKey, ocrConfig, modelScope, resolveModelConfig } from './lib/models.js';
import {createTaskMotion,reducedMotion,appear} from './lib/motion.js';
import {restartCount,taskProgress} from './lib/task-run.js';
import {REFERENCE_EXAMPLE,RUBRIC_EXAMPLES as rubricExamples} from './lib/grading-examples.js';
import {updateTaskList} from './lib/task-list.js';
import './lib/i18n.js';

const i18n=globalThis.__yueI18n;
const storedLanguage=await i18n.loadLanguage();
const t=i18n.t;

const bridge = async message => {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) throw Object.assign(new Error(response?.error || '扩展后台未响应'), response?.fieldErrors?{fieldErrors:response.fieldErrors}:{});
  return response.data;
};
const app = document.querySelector('#app');
const taskMotion=createTaskMotion(app);
let pageFade=false;
const icons = {
  plus:'plus', arrow:'arrow-right', back:'chevron-left', image:'image', cursor:'mouse-pointer-2',
  check:'check', close:'x', tasks:'clipboard-list', link:'link', shield:'shield-check',
};
const svg = (name, size = 18) => `<img class="ui-icon" src="icons/ui/${icons[name] || name}.svg" width="${size}" height="${size}" alt="" aria-hidden="true">`;
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
let state = { tasks: [], tabs: [] }, currentId = null, view = storedLanguage ? 'list' : 'language', step = 0, edits = {}, busy = false, launchConfirmed = false;
let localPick = null,pickRequest=0,pickCancellation=null;
async function cancelActivePick(){
  if(pickCancellation)return pickCancellation;
  if(!localPick&&!taskNow()?.pendingPick)return false;
  const id=currentId;pickRequest++;localPick=null;
  pickCancellation=(async()=>{await bridge({type:'CANCEL_PICK',id});await refresh(true);return true;})();
  try{return await pickCancellation;}finally{pickCancellation=null;}
}
let taskPage=0,trashPage=0;
let taskHomeScroll=0;
const tasksPerPage=30;
function visibleTasks(){taskPage=Math.min(taskPage,Math.max(0,Math.ceil(state.tasks.length/tasksPerPage)-1));return state.tasks.slice(taskPage*tasksPerPage,(taskPage+1)*tasksPerPage);}
function taskPagination(){const pages=Math.ceil(state.tasks.length/tasksPerPage);return pages>1?`${button('上一页','task-previous','secondary',taskPage===0?'disabled':'')}<span>${taskPage+1} / ${pages}</span>${button('下一页','task-next','secondary',taskPage>=pages-1?'disabled':'')}`:'';}
let quickEdit = null;
let sheet=null,sheetSaveTimer,taskNameDraft=null,nameEdit=null;
let taskMenuId=null,taskMenuMarkup='';
let editingTotalId=null;
// Keep stored section IDs compatible; the platform confirmation is part of section 1.
// 7–10 are the one-topic-per-page scoring questionnaire between 试改 and 正式阅卷.
const questionnaireSteps = [7,8,9,10];
const wizardOrder = [1,4,3,5,...questionnaireSteps,6];
function savedWizardStep(task){
  const saved=Number(task.wizardStep)||0,section=saved===2?3:saved;
  // Older drafts may have reached the question before testing their model.
  if(section===3&&!task.keyTest)return 4;
  return wizardOrder.includes(section)?section:0;
}
function openingWizardStep(task){
  // A trial may already have submitted a paper, but only START creates a
  // formal runSession. Reopening must not confuse these two lifecycles.
  if(task.status==='trial')return 5;
  if(task.status==='testing')return 4;
  if(!task.restartPlan&&(task.runSession||['running','completed'].includes(task.status)))return null;
  return savedWizardStep(task);
}
async function loadTaskForOpening(id){
  await loadKeys(id);
  // List summaries deliberately omit trial proofs and most configuration.
  // Load the full active task before choosing or rendering its page.
  const next=await bridge({type:'STATE',compact:true,activeId:id,includeTrash:false,includeTabs:false});
  const task=next.tasks.find(task=>task.id===id);
  if(!task)throw Error('任务不存在');
  state=next;return task;
}
let deletingId = null;
let selectingProfile = null;
let modelEditor=null;
let settingsReturn=null;
let settingsTab='models';
let storageSettings=null, reviewSound=true;
let websiteInfo={},websiteChecking=false,dismissedUpdate='',dismissedAnnouncements=[],announcementOutTimer=0;
function updateDot(){return `<span class="update-dot" aria-hidden="true"${websiteInfo.hasUpdate?'':' hidden'}></span>`;}
function websiteDate(value){const date=new Date(value);return Number.isFinite(date.getTime())?date.toLocaleDateString():'';}
function websiteUpdateContent(){
  const release=websiteInfo.release;
  const status=websiteChecking?'正在检查…':websiteInfo.releaseError||(!websiteInfo.release?'尚未检查更新':websiteInfo.hasUpdate?`发现新版本 ${release.version}`:'已是最新版本');
  return `<section class="about-updates" aria-label="版本更新"><div class="section-row"><h3>版本更新 ${updateDot()}</h3>${button(websiteChecking?'<i class="spinner" aria-hidden="true"></i> 检查中':'检查更新','check-updates','secondary',websiteChecking?'disabled':'')}</div><p class="website-status ${websiteInfo.releaseError?'website-error':''}" role="status">${esc(status)}</p>${websiteInfo.hasUpdate&&release?`<p class="release-notes">${esc(release.notes)}</p><a class="button secondary" href="${esc(release.downloadUrl)}" target="_blank" rel="noopener noreferrer">下载 ${esc(release.version)} ${svg('external-link',14)}</a>`:''}${websiteInfo.releaseCheckedAt?`<p class="website-checked muted">上次成功检查：${esc(new Date(websiteInfo.releaseCheckedAt).toLocaleString())}</p>`:''}</section>`;
}
function websiteAnnouncementContent(){
  const items=websiteInfo.announcements||[];
  return `<section class="about-announcements" aria-label="公告"><h3>公告</h3>${websiteInfo.announcementsError?`<p class="website-status muted" role="status">${esc(websiteInfo.announcementsError)}${items.length?' 以下为上次获取的公告。':''}</p>`:''}${items.length?items.map(item=>`<article class="website-announcement"><div class="announcement-heading"><h4>${esc(item.title)}</h4>${item.publishedAt?`<time datetime="${esc(item.publishedAt)}">${esc(websiteDate(item.publishedAt))}</time>`:''}</div>${item.body?`<p>${esc(item.body)}</p>`:''}${item.url?`<a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${esc(item.buttonText||'查看详情')} ${svg('external-link',14)}</a>`:''}</article>`).join(''):websiteInfo.announcementsError?'':`<p class="website-status muted">${websiteChecking&&!websiteInfo.announcementsCheckedAt?'正在获取公告…':websiteInfo.announcementsCheckedAt?'暂无公告':'尚未获取公告'}</p>`}</section>`;
}
function syncWebsiteInfo(){
  const notice=document.querySelector('#website-update-notice');
  if(!document.querySelector('#task-sheet').open){
    notice.hidden=!websiteInfo.hasUpdate||dismissedUpdate===websiteInfo.release?.version;
    notice.innerHTML=notice.hidden?'':`<span>发现新版本 <strong>${esc(websiteInfo.release.version)}</strong></span><div>${button('查看更新','view-update','secondary')}${button(svg('close',16),'dismiss-update','secondary icon-button','aria-label="稍后提醒"')}</div>`;
  }
  const updates=document.querySelector('#about-website-updates'),announcements=document.querySelector('#about-website-announcements');
  if(updates)updates.innerHTML=websiteUpdateContent();
  if(announcements)announcements.innerHTML=websiteAnnouncementContent();
  document.querySelectorAll('.update-dot').forEach(dot=>{dot.hidden=!websiteInfo.hasUpdate;});
  document.querySelectorAll('[data-action="settings-entry"]').forEach(node=>{node.setAttribute('aria-label',websiteInfo.hasUpdate?'设置，有新版本':'设置');node.title=websiteInfo.hasUpdate?'设置 · 有新版本':'设置';});
  document.querySelector('#settings-tab-about')?.setAttribute('aria-label',websiteInfo.hasUpdate?'关于，有新版本':'关于');
  syncAnnouncementBar();
}
// 顶部公告条：最新一条未关闭的顶部公告（type=bar），从顶部滑下，黄底白字，文字横向滚动，右侧按钮与关闭。
function currentAnnouncement(){
  const items=websiteInfo.announcements||[];
  return items.find(item=>item&&item.id&&item.type!=='popup'&&!dismissedAnnouncements.includes(item.id))||null;
}
// 弹窗公告（type=popup）：每次面板打开时显示第一条未关闭的，关闭后不再弹出。
function currentPopupAnnouncement(){
  const items=websiteInfo.announcements||[];
  return items.find(item=>item&&item.id&&item.type==='popup'&&!dismissedAnnouncements.includes(item.id))||null;
}
function syncAnnouncementPopup(){
  const dialog=document.querySelector('#announcement-dialog');
  if(!dialog||dialog.open||document.visibilityState!=='visible')return;
  if(document.querySelector('dialog[open]'))return;
  const item=currentPopupAnnouncement();
  if(!item)return;
  dialog.dataset.id=item.id;
  dialog.querySelector('#announcement-dialog-title').textContent=item.title;
  const body=dialog.querySelector('#announcement-dialog-text');
  body.textContent=item.body;body.hidden=!item.body;
  const link=dialog.querySelector('#announcement-dialog-link');
  link.hidden=!item.url;
  if(item.url){link.href=item.url;link.textContent=item.buttonText||'查看详情';}
  dialog.showModal();
}
function hideAnnouncementBar(immediate=false){
  const bar=document.querySelector('#announcement-bar');
  if(!bar||bar.hidden)return;
  clearTimeout(announcementOutTimer);
  bar.classList.remove('announcement-in','announcement-out');bar.classList.add('announcement-out');
  const finish=()=>{bar.hidden=true;bar.dataset.id='';bar.classList.remove('announcement-out');};
  if(immediate||reducedMotion())finish();else announcementOutTimer=setTimeout(finish,260);
}
function syncAnnouncementBar(){
  syncAnnouncementPopup();
  const bar=document.querySelector('#announcement-bar');
  if(!bar)return;
  const item=currentAnnouncement();
  if(!item){hideAnnouncementBar();return;}
  if(bar.dataset.id===item.id&&!bar.hidden)return;
  clearTimeout(announcementOutTimer);
  const title=esc(item.title),body=esc(String(item.body||'').replace(/\s+/g,' '));
  const length=String(item.title||'').length+String(item.body||'').length;
  const duration=Math.max(8,Math.min(40,Math.ceil(length/6)));
  bar.dataset.id=item.id;
  bar.innerHTML=`<div class="announcement-bar-row"><div class="announcement-bar-track"><span style="animation-duration:${duration}s"><span class="announcement-bar-text"><strong>${title}</strong>${body?`：${body}`:''}</span></span></div>${item.url?`<a class="announcement-bar-open" href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${esc(item.buttonText||'查看详情')}</a>`:''}<button type="button" class="announcement-bar-close" data-action="dismiss-announcement" aria-label="关闭公告">${svg('close',16)}</button></div>`;
  bar.hidden=false;
  requestAnimationFrame(()=>{if(bar.dataset.id===item.id&&!bar.hidden){bar.classList.remove('announcement-out');bar.classList.add('announcement-in');}});
}
async function checkWebsite(force=false){
  if(websiteChecking)return;
  websiteChecking=true;syncWebsiteInfo();
  try{websiteInfo=await bridge({type:'CHECK_WEBSITE',force});}
  catch{websiteInfo={...websiteInfo,releaseError:'暂时无法检查更新，请稍后重试。',announcementsError:'公告暂时无法获取。'};}
  finally{websiteChecking=false;syncWebsiteInfo();}
}
async function initWebsiteInfo(){
  try{
    const [cached,dismissed]=await Promise.all([bridge({type:'WEBSITE_STATUS'}),chrome.storage.local.get(['dismissedUpdateVersion','dismissedAnnouncements'])]);
    websiteInfo=cached;dismissedUpdate=dismissed.dismissedUpdateVersion||'';dismissedAnnouncements=Array.isArray(dismissed.dismissedAnnouncements)?dismissed.dismissedAnnouncements:[];syncWebsiteInfo();
  }catch{}
  await checkWebsite();
}
const settingsTabs=[['models','AI 配置'],['general','评分设置'],['storage','数据存储'],['trash','回收站'],['about','关于']];
let toastTimer,toastExitTimer,savedToastTimer,lastSavedToast=-Infinity, refreshing = false, refreshAgain = false, forceRefreshAgain = false, trashBusy = false;
const detailStates = new Map();
const discoveredModels=new Map(), modelLoads=new Set(), editingModels=new Set(), modelReloads=new Map();
const savedKeys=new Map(),visibleKeys=new Set();
async function loadKeys(id) {
  const keys=await bridge(id?{type:'MODEL_KEYS',id}:{type:'SETTINGS_KEYS'});
  if((keys.updatedAt || 0)>=(savedKeys.get(id)?.updatedAt || 0))savedKeys.set(id,keys);
}
const fieldErrors=new Map();
let errorRoute='';
let testingId=null, testStarted=0;
function advanced(key, title, summary, body) {
  return `<details class="advanced" data-detail="${key}"><summary><h2 class="grading-title">${title}</h2>${summary?`<small>${summary}</small>`:""}</summary><div class="advanced-body">${body}</div></details>`;
}
const statuses = { draft:'待配置', ready:'待开始', running:'运行中', paused:'已暂停', completed:'已结束', testing:'测试连接', trial:'试改中' };
const steps = ['连接阅卷平台', '连接阅卷平台', '评分标准', '评分标准', '连接AI', '测试阅卷', '正式阅卷', '评分方式', '人工复核', '时间设置', '本次阅卷份数'];
const taskNow = () => state.tasks.find(t => t.id === currentId);
const configNow = () => ({ ...DEFAULT_CONFIG, ...(view==='settings'&&!currentId?state.settings:taskNow()?.config),...(taskNow()?.restartPlan?{restartCount:taskNow().restartPlan.count}:{}), ...edits });
const running = task => ['running', 'testing', 'trial'].includes(task.status);
const canEditSection=(task,section)=>!running(task)||(task?.status==='running'&&String(section)==='3');
function toast(message) {
  if(message==='已保存配置'){
    clearTimeout(savedToastTimer);
    if(performance.now()-lastSavedToast<5000)return;
    // Save immediately, but confirm only after editing settles. Duplicate saves
    // never restart a visible toast or keep it on screen while typing.
    savedToastTimer=setTimeout(()=>{
      const node=document.querySelector('#toast');
      if(!node.hidden&&!node.classList.contains('toast-saved'))return;
      lastSavedToast=performance.now();showToast(message,true);
    },900);
    return;
  }
  clearTimeout(savedToastTimer);showToast(message);
}
function showToast(message,saved=false){
  const node=document.querySelector('#toast');clearTimeout(toastTimer);clearTimeout(toastExitTimer);
  node.classList.toggle('toast-saved',saved);
  node.textContent=message;node.classList.remove('toast-exiting');node.hidden=false;try{node.showPopover();}catch{}
  toastTimer=setTimeout(()=>{node.classList.add('toast-exiting');toastExitTimer=setTimeout(()=>{node.hidden=true;try{node.hidePopover();}catch{}},reducedMotion()?0:saved?180:160);},saved?800:2400);
}
function button(label, action, style = '', attrs = '') { return `<button class="button ${style}" data-action="${action}" ${attrs}>${label}</button>`; }
function deleteButton(id) {
  return button(svg('trash-2',16)+(deletingId === id ? '正在删除…' : '删除任务'), 'delete', 'danger', `data-id="${id}" ${deletingId === id ? 'disabled aria-busy="true"' : ''}`);
}
function confirmDeletion(task, force,permanent=false) {
  const dialog = document.querySelector('#delete-dialog');
  document.querySelector('#delete-title').textContent = permanent?'永久删除日志？':force ? '任务正在运行，是否强制终止？' : '删除此任务？';
  document.querySelector('#delete-description').textContent = permanent?'此任务在本地储存的阅卷记录、答题卡图片、AI 对话和运行日志也将一并清除，无法恢复。':force ? '终止任务并将记录移入回收站。已经提交的分数无法撤回。' : `「${task.name}」的记录将保留在回收站，任务不可恢复。`;
  document.querySelector('#delete-confirm').textContent = permanent?'永久删除':force ? '终止并删除' : '删除任务';
  dialog.returnValue = '';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'delete'), {once:true});
    dialog.showModal();
    document.querySelector('#delete-cancel').focus();
  });
}
function confirmModelDeletion(profile) {
  const dialog=document.querySelector('#model-delete-dialog');
  document.querySelector('#model-delete-name').textContent=`${PROVIDERS[profile.provider]?.name || profile.provider} · ${profile.model}`;
  dialog.returnValue='';
  return new Promise(resolve=>{
    dialog.addEventListener('close',()=>resolve(dialog.returnValue==='delete'),{once:true});
    dialog.showModal();
    document.querySelector('#model-delete-cancel').focus();
  });
}
function confirmEmptyTrash(count){
  const dialog=document.querySelector('#empty-trash-dialog');
  document.querySelector('#empty-trash-description').textContent=`将永久删除回收站中的 ${count} 个任务。这些任务在本地储存的阅卷记录、答题卡图片、AI 对话和运行日志也将一并清除，无法恢复。`;
  dialog.returnValue='';
  return new Promise(resolve=>{dialog.addEventListener('close',()=>resolve(dialog.returnValue==='empty'),{once:true});dialog.showModal();document.querySelector('#empty-trash-cancel').focus();});
}
function confirmDeleteAll(count){
  const dialog=document.querySelector('#delete-all-dialog');
  document.querySelector('#delete-all-description').textContent=`将删除 ${count} 个任务，阅卷记录移入回收站。正在运行的任务会保留。`;
  dialog.returnValue='';
  return new Promise(resolve=>{dialog.addEventListener('close',()=>resolve(dialog.returnValue==='delete'),{once:true});dialog.showModal();document.querySelector('#delete-all-cancel').focus();});
}
function confirmFinish(task) {
  const dialog=document.querySelector('#finish-dialog');
  document.querySelector('#finish-description').textContent=`结束「${task.name}」的当前运行，阅卷记录和日志会保留。已提交的分数无法撤回。`;
  dialog.returnValue='';
  return new Promise(resolve=>{
    dialog.addEventListener('close',()=>resolve(dialog.returnValue==='finish'),{once:true});
    dialog.showModal();document.querySelector('#finish-cancel').focus();
  });
}
function confirmNoReview() {
  const dialog=document.querySelector('#no-review-dialog');
  dialog.returnValue='';
  return new Promise(resolve=>{
    dialog.addEventListener('close',()=>resolve(dialog.returnValue==='continue'),{once:true});
    dialog.showModal();document.querySelector('#no-review-cancel').focus();
  });
}
function field(label, key, value, options = {}) {
  const placeholder=(options.optional?'选填 · ':'')+(options.placeholder || '');
  const input = options.area ? `<textarea data-autosize data-field="${key}" id="field-${key}" ${options.attrs || ''} placeholder="${esc(placeholder)}">${esc(value)}</textarea>`
    : `<input data-field="${key}" id="field-${key}" type="${options.type || 'text'}" value="${esc(value)}" placeholder="${esc(placeholder)}" ${options.attrs || ''}>`;
  const editor = options.placeholderExamples ? `<span class="rubric-editor">${input}<span class="rubric-placeholders" aria-hidden="true">${options.placeholderExamples.map(example=>`<span class="rubric-example"><span class="rubric-example-title">${esc(example.title)}</span><span>${esc(example.text)}</span></span>`).join('')}</span></span>` : options.unit?`<span class="unit-input">${input}<span class="input-unit" aria-hidden="true">${esc(options.unit)}</span></span>`:input;
  return `<label class="field" for="field-${key}"><span class="field-label ${options.hideLabel || options.area && !options.showLabel ? 'sr-only' : ''}">${label}</span>${editor}${options.hint ? `<span class="hint">${options.hint}</span>` : ''}</label>`;
}
function selectField(label,key,value,choices,options={}) {
  return `<label class="field" for="field-${key}"><span class="field-label ${options.hideLabel?'sr-only':''}">${label}</span><select id="field-${key}" data-field="${key}">${choices.map(([v,text])=>`<option value="${esc(v)}" ${String(value)===String(v)?'selected':''}>${esc(text)}</option>`).join('')}</select></label>`;
}
const brand = provider => `<img class="provider-icon ${['openai','ollama','lmstudio','custom'].includes(provider)?'monochrome':''}" src="icons/${provider==='doubao'?'providers/doubao.png':(PROVIDERS[provider]?.catalog || ['ollama','lmstudio'].includes(provider)?'providers/'+provider:'ui/server')+'.svg'}" width="20" height="20" alt="">`;
const connectionKey=c=>`${c.provider}:${c.baseUrl}`;
function iconSelect(id,label,value,items,iconFor) {
  const selected=items.find(([key])=>key===value)||items[0];
  const control=`${id}-control`,list=`${id}-options`;
  return `<div class="icon-select"><select id="${id}" data-field="${id.slice(6)}" hidden tabindex="-1" aria-hidden="true">${items.map(([key,text])=>`<option value="${esc(key)}" ${key===value?'selected':''}>${esc(text)}</option>`).join('')}</select><button type="button" id="${control}" class="icon-select-trigger" data-action="open-icon-select" data-select-id="${id}" aria-label="${esc(label)}" aria-haspopup="listbox" aria-controls="${list}" aria-expanded="false">${iconFor(selected?.[0])}<span>${esc(selected?.[1]||'请选择')}</span>${svg('chevron-down',16)}</button><div id="${list}" class="icon-select-options" role="listbox" aria-label="${esc(label)}" popover="auto" data-select-id="${id}">${items.map(([key,text])=>`<button type="button" role="option" aria-selected="${key===value}" data-action="choose-icon-option" data-value="${esc(key)}">${iconFor(key)}<span>${esc(text)}</span>${key===value?svg('check',16):''}</button>`).join('')}</div></div>`;
}
function openIconSelect(trigger) {
  const menu=document.getElementById(trigger.getAttribute('aria-controls'));
  if(menu.matches(':popover-open')){menu.hidePopover();return;}
  const rect=trigger.getBoundingClientRect();
  menu.style.width=Math.min(rect.width,innerWidth-24)+'px';
  menu.style.left=Math.max(12,Math.min(rect.left,innerWidth-rect.width-12))+'px';
  const below=innerHeight-rect.bottom-12,above=rect.top-12,up=below<180&&above>below;
  menu.style.maxHeight=Math.max(80,Math.min(320,up?above:below))+'px';
  menu.style.top=(up?'auto':rect.bottom+4+'px');menu.style.bottom=up?innerHeight-rect.top+4+'px':'auto';
  menu.showPopover();trigger.setAttribute('aria-expanded','true');
  (menu.querySelector('[aria-selected="true"]')||menu.querySelector('[role="option"]'))?.focus({preventScroll:true});
  menu.ontoggle=()=>trigger.setAttribute('aria-expanded',String(menu.matches(':popover-open')));
}
function modelForm(config,ocr=false,draft=null) {
  const c=ocr?ocrConfig(config):config,key=name=>ocr?'ocr'+name[0].toUpperCase()+name.slice(1):name;
  const scope=modelScope(c), provider=PROVIDERS[c.provider] || PROVIDERS.custom;
  const catalog=modelsFor(c.provider),entry=discoveredModels.get(connectionKey(c)),live=entry?.items;
  const options=live?.length?live.map(id=>({modelId:id,displayName:catalog.find(m=>m.modelId===id)?.displayName || id})):catalog;
  const custom=Boolean(entry?.custom || c.model && !options.some(m=>m.modelId===c.model));
  const row=(label,id,body,extra='')=>`<div class="ai-row"><label for="field-${id}${body.includes('icon-select-trigger')?'-control':''}">${label}</label><div class="ai-control">${body}${extra}</div></div>`;
  const keyField=key('apiKey'),keyValue=draft?draft.apiKey || '':Object.hasOwn(edits,keyField)?edits[keyField]:savedKeys.get(currentId)?.[keyField] || '',keyVisible=visibleKeys.has(`${draft?'profile:'+modelEditor.id:currentId}:${keyField}`);
  const keyInput=`<div class="key-input"><input id="field-${keyField}" data-field="${keyField}" type="${keyVisible?'text':'password'}" autocomplete="off" spellcheck="false" value="${esc(keyValue)}" placeholder="输入 API Key"><button type="button" data-action="paste-key" data-ocr="${ocr?'true':''}" aria-label="粘贴 API Key">${svg('clipboard',16)}</button><button type="button" data-action="toggle-key" data-ocr="${ocr?'true':''}" aria-label="${keyVisible?'隐藏':'显示'} API Key" aria-pressed="${keyVisible}">${svg(keyVisible?'eye-off':'eye',16)}</button><button type="button" data-action="clear-key" data-ocr="${ocr?'true':''}" aria-label="清空 API Key" ${keyValue?'':'hidden'}>${svg('close',16)}</button></div>`;
  return `<div class="ai-config" data-connection="${ocr?'ocr':'scoring'}">`+
    row('模型来源',key('modelScope'),iconSelect(`field-${key('modelScope')}`,'模型来源',scope,[['local','本机模型'],['network','网络模型'],['lan','局域网模型']],id=>svg(id==='local'?'monitor':id==='network'?'globe':'network',20)))+
    row(scope==='network'?'服务商':'模型服务',key('provider'),iconSelect(`field-${key('provider')}`,'服务商',c.provider,Object.entries(PROVIDERS).filter(([id,p])=>scope==='network'?Boolean(p.catalog)||['custom','relay'].includes(id):['ollama','lmstudio','custom'].includes(id)).map(([id,p])=>[id,p.name]),brand))+
    row('访问地址',key('baseUrl'),`<div class="ai-address-field"><input type="url" id="field-${key('baseUrl')}" data-field="${key('baseUrl')}" value="${esc(c.baseUrl)}" placeholder="${esc(scope==='lan'?'http://192.168.1.10:1234/v1':provider.url||'https://example.com/v1')}" autocomplete="off" spellcheck="false">${scope==='network'?`<p class="hint">${c.provider==='relay'?'填写中转站地址即可，不必带 /v1；自动读取模型列表。':'支持 /chat/completions 和 /responses。'}</p>`:''}</div>`)+
    row('API Key',key('apiKey'),keyInput)+
    `<div class="ai-under">${scope==='network'&&provider.applyUrl?`<span>没有？<a href="${esc(provider.applyUrl)}" target="_blank" rel="noopener noreferrer">点击申请 ${svg('external-link',12)}</a></span>`:`<span>${scope==='local'?'先启动 Ollama 或 LM Studio；免认证可留空。':'免认证服务可留空。'}</span>`}</div>`+
    row('模型',key('model'),iconSelect(`field-${key('model')}`,'模型',custom?'__custom__':c.model,[...(!c.model?[['','请选择模型']]:[]),...options.map(m=>[m.modelId,m.displayName || m.modelId]),['__custom__','手动填写模型 ID']],id=>id==='__custom__'?svg('pencil',20):brand(c.provider)),button(svg('refresh-cw',16),'list-models','secondary compact',`${ocr?'data-ocr="true" ':''}aria-label="读取${ocr?'识别':'评分'}模型列表" ${modelLoads.has(connectionKey(c))?'disabled aria-busy="true"':''}`))+
    (custom?`<div class="ai-under custom-model">${field('模型 ID',key('customModel'),c.model,{placeholder:'填写模型 ID 或接入点 ID'})}</div>`:'')+
    `<p class="ai-under hint model-list-status" role="status">${modelLoads.has(connectionKey(c))?'正在读取模型…':entry?.error?esc(entry.error)+(options.length?'，暂用已有目录。':'，可手动填写模型 ID。'):live?.length?`已从服务读取 ${live.length} 个模型`:scope==='network'?'填写 Key 后读取可用模型；暂用内置目录。':'点击刷新读取模型列表。'}</p>`+
    `</div>`;
}
// OCR needs its own model, so its connection lives with the scoring model on the
// task's AI page; the default settings only decide whether OCR is used.
function ocrSettings(c) {
  const profiles=state.modelProfiles || [];
  return `<section class="group-card ocr-settings"><h2 class="grading-title">识别模型</h2><p class="group-description">先识别学生作答，再用文字评分。识别不出或评分改写原文时会停止。</p>${profiles.length&&currentId?`<div class="ocr-profile-list">${profiles.map(p=>button(`${esc(p.model)} · 用于识别`,'use-model-profile','secondary',`data-profile="${esc(p.id)}" data-ocr="true"`)).join('')}</div>`:''}${modelForm(c,true)}<div class="model-test-row ocr-test-row" data-ocr-test></div></section>`;
}
// 设置 → 评分设置 edits the defaults a new task starts from, not the open task.
function settingsDefaultsConfig() {return {...DEFAULT_CONFIG,...state.settings,...edits};}
function defaultScoringSettings() {
  const c=settingsDefaultsConfig();
  return scoringControls(c);
}
function savedConnections(c) {
  const profiles=state.modelProfiles || [];
  return `<section class="saved-ai-list" aria-label="已保存的阅卷AI">${profiles.map(p=>{
    const selected=p.id===c.modelProfileId;
    const pending=selectingProfile?.profile===p.id && !selectingProfile.ocr;
    return `<div class="saved-ai ${selected?'selected':''} ${pending?'is-selecting':''}"><button type="button" class="saved-ai-choice" data-action="use-model-profile" data-profile="${esc(p.id)}" aria-pressed="${selected}" aria-busy="${pending}" ${selectingProfile?'disabled':''}>${brand(p.provider)}<span class="saved-ai-copy"><strong>${esc(p.name || p.model)}</strong><small>${esc(PROVIDERS[p.provider]?.name || p.provider)} · ${esc(p.model)}</small></span><span class="model-choice-state ${selected?'is-selected':''}">${pending?'<i class="spinner" aria-hidden="true"></i> 选择中':selected?`${svg('check',14)} 已选择`:'选择'}</span></button><div class="saved-ai-tools"><button class="edit-ai" type="button" data-action="edit-model-profile" data-profile="${esc(p.id)}" aria-label="编辑 ${esc(p.model)}" ${selectingProfile?'disabled':''}>${svg('pencil',16)}</button><button class="remove-ai ai-remove-button" type="button" data-action="delete-model-profile" data-profile="${esc(p.id)}" aria-label="删除 ${esc(p.model)}" title="删除 AI 配置" ${selectingProfile?'disabled':''}><span class="ai-delete-icon" aria-hidden="true"></span></button></div></div>`;
  }).join('')}</section><div class="new-ai-row">${button(`${svg('plus',16)} 配置新的AI`,'configure-model','secondary')}</div>`;
}
function modelPage(task,c) {
  const form=editingModels.has(currentId) || !(state.modelProfiles || []).length;
  return `${form?`<section class="group-card ai-model-card"><h2 class="grading-title">配置AI模型</h2>${state.modelProfiles?.length?button('选择已保存的AI','show-model-list','text-button'):''}${modelForm(c)}</section>`:savedConnections(c)}${c.gradingMode==='ocr'?ocrSettings(c):''}<div class="model-test-slot">${modelTestRow(task,c)}</div>`;
}
function modelTestRow(task,c) {
  return validConnection(task)?`<span class="connection-badge">${svg('check',14)} 连接成功</span>`:'';
}
// 连接测试通过后，识别模型是否也测过取决于任务里记录的回复。
function ocrConnectionTested(task) {
  return Boolean(task?.keyTest?.signature && (task.keyTest.replies || []).some(r=>r.role==='识别模型'));
}
function validConnection(task) {
  if(!task?.keyTest)return false;
  const relevant=['provider','baseUrl','model','apiKey','clearKey','gradingMode',...(configNow().gradingMode==='ocr'?['ocrProvider','ocrBaseUrl','ocrModel','ocrApiKey','clearOcrKey']:[])];
  return relevant.every(k=>!Object.hasOwn(edits,k)||(k==='apiKey'||k==='ocrApiKey'?edits[k]===(savedKeys.get(currentId)?.[k]||''):k==='clearKey'||k==='clearOcrKey'?!edits[k]:edits[k]===task.config[k]));
}
function updateTestDialog() {
  if(!testingId)return;
  const task=state.tasks.find(t=>t.id===testingId),node=document.querySelector('#test-dialog-feed');
  if(!task)return;
  const replies=task.keyTest?.at>=testStarted&&validConnection(task)?(task.keyTest.replies || [{role:'AI',model:task.config.model,text:task.keyTest.message}]):[];
  // 连接测试失败后会连续重试；后台用 keyTestAttempt 报进度，没有该字段时照常等待。
  const attempt=task.keyTestAttempt,retrying=Number(attempt?.total)>1&&Number(attempt?.attempt)>1;
  const waiting=retrying?`正在重试（第 ${Number(attempt.attempt)}/${Number(attempt.total)} 次）…`:'正在等待回复…';
  const content=`<div class="test-bubble test-user"><p>hi</p></div>`+(replies.length?replies.map(r=>`<div class="test-bubble"><strong>${esc(r.role)} <span class="muted">${esc(r.model)}</span></strong><p>你好</p></div>`).join(''):`<div class="test-bubble" role="status"><strong>AI</strong><p>${task.status==='testing'?`<i class="spinner"></i> ${waiting}`:esc(task.error || '连接未通过，请重新测试')}</p></div>`);
  if(node.innerHTML!==content)node.innerHTML=content;
  setTestDialogState(replies.length?'success':task.status==='testing'?'waiting':'failure');
}
async function finishConnectionTest(){
  const dialog=document.querySelector('#test-dialog'),testedId=testingId;
  if(!testedId||!dialog.open||dialog.dataset.result!=='success'||testedId!==currentId||!validConnection(taskNow()))return;
  if(busy||pageFade)return;
  busy=true;
  try{
    await refresh(true);
    if(testingId!==testedId||!dialog.open||!validConnection(taskNow())||dialog.dataset.result!=='success')return;
    testingId=null;dialog.close();
    await action(sheet?.section==='4'?'sheet-confirm':'next',{dataset:{id:testedId}});
  }catch(error){if(error.fieldErrors)showFieldErrors(error);else toast(error.message);}
  finally{busy=false;}
}
function setTestDialogState(result){
  const dialog=document.querySelector('#test-dialog'),button=document.querySelector('#close-test-dialog');
  dialog.dataset.result=result;
  document.querySelector('#test-dialog-title').textContent=({success:'连接成功',waiting:'测试阅卷AI',failure:'连接失败'})[result];
  button.className=`button ${result==='success'?'test-next':'secondary icon-button'}`;
  button.innerHTML=result==='success'?'下一步':svg('close',18);
  button.setAttribute('aria-label',result==='success'?'下一步':'关闭连接测试');
}
async function discover(ocr=false,quiet=false) {
  const id=currentId,task=await save(),c=ocr?ocrConfig(task.config):task.config,k=connectionKey(c);
  if(modelLoads.has(k)){modelReloads.set(k,{id,ocr,quiet});return;}
  modelLoads.add(k);render();
  try {
    const items=await bridge({type:'LIST_MODELS',id,ocr,...(!id?{settings:true}:{})});
    if(!items.length)throw Error('服务返回的模型列表为空');
    const custom=discoveredModels.get(k)?.custom;
    discoveredModels.set(k,{items,custom});
    const current=ocr?ocrConfig(configNow()):configNow();
    if(!custom && current.model===c.model && currentId===id && connectionKey(current)===k && !items.includes(c.model)) {
      const next=items.find(id=>imageCapable(modelsFor(c.provider).find(m=>m.modelId===id))) || items[0];
      edits[ocr?'ocrModel':'model']=next;
    }
  }catch(error){discoveredModels.set(k,{...(discoveredModels.get(k)||{}),error:error.message});if(!quiet)toast(error.message);}
  finally{modelLoads.delete(k);const again=modelReloads.get(k);modelReloads.delete(k);if(currentId===id)render();if(again && currentId===again.id)void discover(again.ocr,again.quiet);}
}
// Trial cannot run before the connection is tested, so open AI settings and mark
// the step that still has to happen instead of leaving the teacher on a dead end.
async function openAiForRepair(message,role){
  const ocr=role?role==='ocr':/识别模型/.test(message||'');
  const text=message || (ocr?'识别模型还没测试连接':'请先完成连接测试，成功后继续');
  // 已经在第 4 步时留在原页；其余入口（第 5/6 步、任务页）打开 AI 设置。
  const inline=view==='wizard'&&step===4&&!sheet;
  if(!inline)sheet={section:'4'};
  fieldErrors.clear();
  fieldErrors.set(ocr?'ocrTest':'test',text);
  render();
  // render() 会重建面板内容，高亮必须在最后一次渲染之后加。
  const scope=inline?app:document.querySelector('#config-sheet');
  scope?.querySelector(ocr?'.ocr-settings':'.ai-model-card,.config-summaries')?.classList.add('needs-attention');
  syncFieldErrors({animate:true,locate:true});
  clearTimeout(sheetSaveTimer);
  toast(ocr?'请先测试识别模型的连接':'请先完成连接测试');
}
// 后台广播「用户切到了某个任务绑定的标签页」。不再自动打开或切换任务详情，
// 只在任务列表里高亮这个任务，等用户自己点「打开」。
let activeTabTask=null;
function markActiveTabTask(id){
  if(activeTabTask===id)return;
  activeTabTask=id||null;
  if(view==='list'&&!busy&&!sheet&&!quickEdit&&!nameEdit)render();
}
function reviewCard(task) {
  const r=task.review;
  if(!r)return '';
  const scores=Array.isArray(r.scores)?r.scores.filter(v=>typeof v==='number'&&Number.isFinite(v)):[];
  const total=scores.reduce((a,b)=>a+b,0);
  const hasScore=scores.length>0;
  const confidence=typeof r.confidence==='number'?`${Math.round(r.confidence*100)}%`:'模型未给出';
  const reason=String(r.reason || task.error || '').replace(/^(?:需要人工复核|Manual review required)[:：]\s*/,'');
  const split=scores.length>1?`<p class="review-split">各框：${scores.map(v=>esc(Number(v.toFixed(8)))).join(' / ')}</p>`:'';
  return `<div class="callout error review-card" role="alert"><strong class="review-title">需人工复核，这份答卷没有填分</strong><p class="review-numbers"><span>AI 建议 ${hasScore?esc(Number(total.toFixed(8)))+' 分':'未给出分数'}</span><span>置信度 ${confidence}</span></p>${split}${reason?`<p class="review-reason">${esc(reason)}</p>`:''}${r.student_answer?`<p class="review-label">AI 识别到的作答</p><p class="prewrap review-answer">${esc(r.student_answer)}</p>`:''}<p class="review-action">核对后点「继续」会重新评这张卡；若你已人工填分并提交，等下一张答题卡出现后再继续。<a href="#" data-action="open-review-settings">在哪里设置复核条件</a></p></div>`;
}
function errorBox(task) { return task.review ? reviewCard(task) : task.error ? `<div class="callout error" role="alert">${esc(task.error)}</div>` : ''; }
function phaseText(phase,imageWait) {
  if(phase==='waiting_image'&&imageWait?.message)return imageWait.message;
  if(phase==='queued')return '等待阅卷资源…';
  if(phase==='ocr_recognition')return '正在识别学生作答…';
  if (/round_/.test(phase)) return `正在进行第 ${phase.split('_').at(-1)} 轮评分…`;
  return ({ waiting_image:'等待一张新的稳定答题图片…', grading:'AI 正在评分…', filling:'正在填写分数…', submitting:'正在触发提交…', waiting_next:'已触发提交，等待下一份…', interrupted:'任务已中断' })[phase] || '正在处理…';
}
function badge(task) { return `<span class="badge ${esc(task.status)}">${svg(({draft:'settings-2',ready:'check',running:'play',paused:'pause',completed:'check',testing:'link',trial:'activity'})[task.status]||'activity',12)}${statuses[task.status] || task.status}</span>`; }
function pageIdentity(task) {
  // The page title is enough to tell two grading pages apart; URLs are noise here.
  return `<div class="task-page-identity"><span>${esc(pageName(task))}</span></div>`;
}
function pageName(task) {
  const title=String(task?.tabTitle||'').trim();
  if(title&&!/^(https?:\/\/|chrome-extension:\/\/|file:\/\/)/i.test(title))return title;
  if(task?.url){try{return new URL(task.url).hostname||'阅卷页面';}catch{}}
  return '尚未绑定阅卷页面';
}
function pageOpenButton(task) {
  if(!task||task.tabClosed||task.error==='绑定的标签页已关闭，请新建任务')return '';
  return button(svg('external-link',14)+'打开当前阅卷页','focus','secondary page-open',`data-id="${esc(task.id)}" title="切换到当前阅卷页面"`);
}
function pageHeading(title,task=taskNow()) {return `<div class="page-heading"><h1>${title}</h1>${pageOpenButton(task)}</div>`;}
function taskActivity(task) {
  if(task.tabClosed)return '绑定的标签页已关闭';
  if(task.error)return task.error;
  if(running(task))return phaseText(task.phase || '',task.imageWait);
  if(task.status==='completed')return `任务已结束，保留 ${task.submitted} 份记录`;
  if(task.status==='paused')return `已保留 ${task.submitted} 份记录，可继续阅卷`;
  if(task.status==='ready')return '试改完成，可以开始正式阅卷';
  return '完成配置后即可开始阅卷';
}
function taskStatus(task) {
  if(!running(task)&&needsConfiguration(task))return '';
  const activity=taskActivity(task);
  const indicator=running(task)?'<i class="spinner task-running" role="img" aria-label="正在运行"></i>':task.status==='paused'?'<span class="task-paused-dot" role="img" aria-label="已暂停"></span>':badge(task);
  return `<div class="task-status-line">${indicator}<span class="task-activity" role="status" title="${esc(activity)}">${esc(activity)}</span></div>`;
}
function taskCount(task) {
  const {done,total}=taskProgress(task);
  return total===null?'待设置份数':`${done}/${total} 份`;
}
function taskCountEditor(task) {
  return `<span class="task-count"><strong>${taskCount(task)}</strong>${button('修改任务数','edit-total','task-neutral edit-total',`data-id="${esc(task.id)}" title="阅卷中也可以修改，立即生效"`)}</span>`;
}
function needsConfiguration(task){
  if(task.summaryOnly)return task.configurationIncomplete;
  if(task.status==='completed')return Boolean(task.restartPlan);
  const c=task.config;
  return Boolean(task.restartPlan)||taskProgress(task).total===null||Number(task.wizardStep||0)<6||!task.keyTest||!task.trial?.submitted||!c.imageTarget||c.scoreTargets?.length!==1||!c.submitTarget||!c.reference?.trim()||!(Number(c.maxScore)>0)||!c.model?.trim();
}
function taskControls(task) {
  let controls='';
  if(running(task))controls=button(svg('pause',16)+'暂停','pause','secondary',`data-id="${task.id}"`);
  else if(task.status!=='completed'||task.restartPlan){
    controls=needsConfiguration(task)?button(svg('settings-2',16)+'继续配置','continue-config','task-neutral',`data-id="${task.id}"`):button(svg('play',16)+(task.status==='paused'?'继续':'开始'),'resume','secondary',`data-id="${task.id}"`);
  }
  if(task.status==='completed'&&!task.restartPlan)controls+=button(svg('rotate-ccw',16)+'重新开始','restart','secondary',`data-id="${task.id}"`);
  // 终止, 复制, 删除 and the rest live behind 更多 so the page keeps one primary action.
  controls+=button('<span class="task-menu-dots" aria-hidden="true"><i></i><i></i><i></i></span> 更多','task-menu','task-neutral task-menu-trigger',`data-id="${task.id}" aria-label="更多操作：${esc(task.name)}" aria-haspopup="menu" aria-controls="task-action-menu" aria-expanded="${taskMenuId===task.id}"`);
  return `<div class="task-controls">${controls}</div>`;
}
function taskName(task,heading='h2') {
  if(nameEdit?.id===task.id)return `<div class="task-name-editor"><input id="task-name-${esc(task.id)}" class="task-name-input" data-task-name="${esc(task.id)}" value="${esc(nameEdit.value)}" maxlength="80" aria-label="任务名称" aria-describedby="task-name-error-${esc(task.id)}" ${nameEdit.error?'aria-invalid="true"':''} ${nameEdit.saving?'readonly aria-busy="true"':''}><p id="task-name-error-${esc(task.id)}" class="field-alert" role="alert" ${nameEdit.error?'':'hidden'}>${esc(nameEdit.error)}</p></div>`;
  return `<${heading}><button type="button" class="task-title-link" data-action="edit-task-name" data-id="${esc(task.id)}" title="点击编辑任务名称" aria-label="编辑任务名称：${esc(task.name)}">${esc(task.name)}</button></${heading}>`;
}
function taskCard(task) {
  const closed=task.tabClosed||task.error==='绑定的标签页已关闭，请新建任务';
  const configuring=!running(task)&&needsConfiguration(task);
  if(closed)return `<article data-task-id="${task.id}" class="task-card closed-task"><h2>${esc(task.name)}</h2>${errorBox(task)}<div class="task-actions task-card-actions">${button(svg('notebook-text',16)+'阅卷记录','records','secondary',`data-id="${task.id}"`)}${deleteButton(task.id)}</div></article>`;
  const currentTab=task.id&&task.id===activeTabTask;
  const records=task.status==='completed'?button(svg('notebook-text',16)+'阅卷记录','records','task-neutral',`data-id="${task.id}"`):'';
  return `<article data-task-id="${task.id}" class="task-card ${task.status==='completed'?'is-completed':''} ${configuring?'is-configuring':''} ${currentTab?'is-current-tab':''}"><div class="task-name-row">${taskName(task)}${currentTab?'<span class="task-current-tab">当前标签页</span>':''}${button('<span class="task-menu-dots" aria-hidden="true"><i></i><i></i><i></i></span>','task-menu','task-neutral task-menu-trigger',`data-id="${task.id}" aria-label="更多操作：${esc(task.name)}" aria-haspopup="menu" aria-controls="task-action-menu" aria-expanded="${taskMenuId===task.id}"`)}</div>${taskStatus(task)}${configuring?'':`<div class="task-metrics"><strong>${taskCount(task)}</strong></div>`}<div class="task-actions task-card-actions task-card-footer">${button(configuring?'继续配置':'打开',configuring?'continue-config':'open','task-neutral task-detail',`data-id="${task.id}"`)}${records}</div></article>`;
}
function taskMenuItems(task,context='list'){
  const attrs=`data-id="${esc(task.id)}" role="menuitem" tabindex="-1"`;
  let items='';
  if(running(task))items+=button(svg('pause',16)+'暂停','pause','task-neutral',attrs);
  else if(task.status==='paused'&&!needsConfiguration(task))items+=button(svg('play',16)+'继续','resume','task-neutral',attrs);
  if(running(task)||task.status==='paused')items+=button(svg('close',16)+'终止','finish','task-neutral',attrs);
  if(task.status==='completed'&&!task.restartPlan)items+=button(svg('rotate-ccw',16)+'重新开始','restart','task-neutral',attrs);
  items+=button(svg('clipboard',16)+'复制任务','copy-task','task-neutral',attrs);
  if(!task.tabClosed&&task.error!=='绑定的标签页已关闭，请新建任务')items+=button(svg('external-link',16)+'打开标签页','focus','task-neutral',attrs);
  if(context==='monitor'&&taskProgress(task).total!==null)items+=button(svg('pencil',16)+'修改任务数','edit-total','task-neutral',attrs);
  return items+deleteButton(task.id).replace('<button ','<button role="menuitem" tabindex="-1" ');
}
// The task sheet is a modal dialog: everything outside it is inert, so a popover
// left in <body> would be drawn above the sheet but never receive the pointer —
// hover and clicks would fall through to the buttons underneath. Keep the menu
// inside the dialog while it is open and back in <body> once it closes.
function placeTaskMenu(){
  const menu=document.querySelector('#task-action-menu'),dialog=document.querySelector('#task-sheet');
  const host=dialog.open?dialog:document.body;
  if(menu.parentElement===host)return;
  const open=menu.matches(':popover-open');
  if(open)menu.hidePopover();
  host.append(menu);
  if(open)menu.showPopover();
}
function closeTaskMenu(){
  const menu=document.querySelector('#task-action-menu');
  if(menu.matches(':popover-open'))menu.hidePopover();
  taskMenuId=null;document.querySelectorAll('.task-menu-trigger[aria-expanded="true"]').forEach(node=>node.setAttribute('aria-expanded','false'));
}
function syncTaskMenu(){
  const menu=document.querySelector('#task-action-menu');
  if(!taskMenuId)return;
  const task=state.tasks.find(t=>t.id===taskMenuId),trigger=app.querySelector(`[data-action="task-menu"][data-id="${CSS.escape(taskMenuId)}"]`);
  if(!['list','monitor'].includes(view)||!task||!trigger){closeTaskMenu();return;}
  const items=taskMenuItems(task,view==='monitor'?'monitor':'list');
  if(taskMenuMarkup!==items){
    const focused=menu.contains(document.activeElement)?document.activeElement.dataset.action:null;
    menu.innerHTML=items;taskMenuMarkup=items;
    if(focused)(menu.querySelector(`[data-action="${CSS.escape(focused)}"]`)||menu.querySelector('[role="menuitem"]'))?.focus({preventScroll:true});
  }
  const rect=trigger.getBoundingClientRect(),menuWidth=menu.offsetWidth,menuHeight=menu.offsetHeight;
  const below=rect.bottom+6,above=rect.top-menuHeight-6;
  const top=below+menuHeight<=innerHeight-8?below:Math.max(8,above);
  menu.style.left=Math.max(8,Math.min(innerWidth-menuWidth-8,rect.right-menuWidth))+'px';
  menu.style.top=top+'px';
  trigger.setAttribute('aria-expanded','true');
}
let taskMenuPointerDown=null;
function openTaskMenu(trigger){
  if(taskMenuId===trigger.dataset.id||taskMenuPointerDown===trigger.dataset.id){taskMenuPointerDown=null;closeTaskMenu();return;}
  taskMenuPointerDown=null;
  closeTaskMenu();taskMenuId=trigger.dataset.id;
  placeTaskMenu();
  const menu=document.querySelector('#task-action-menu');
  taskMenuMarkup=taskMenuItems(state.tasks.find(t=>t.id===taskMenuId),view==='monitor'?'monitor':'list');menu.innerHTML=taskMenuMarkup;menu.showPopover();syncTaskMenu();
  menu.querySelector('[role="menuitem"]')?.focus({preventScroll:true});
}
function focusTaskName(id){
  document.getElementById('task-name-'+id)?.focus({preventScroll:true});
}
async function saveTaskName(){
  const edit=nameEdit;if(!edit||edit.saving)return;
  const task=state.tasks.find(task=>task.id===edit.id);
  if(!task){nameEdit=null;render();return;}
  if(edit.value.trim()===task.name){nameEdit=null;render();return;}
  edit.saving=true;
  try{
    const saved=await bridge({type:'RENAME_TASK',id:edit.id,name:edit.value});
    state.tasks=state.tasks.map(task=>task.id===saved.id?{...task,name:saved.name}:task);
    if(nameEdit===edit)nameEdit=null;
    render();toast('已保存配置');
  }catch(error){
    if(nameEdit!==edit)return;
    edit.error=error.message;edit.saving=false;render();focusTaskName(edit.id);
  }
}
function settingsEntry(){
  return `<div class="app-settings-entry">${button(svg('settings',20)+updateDot(),'settings-entry','secondary',`title="${websiteInfo.hasUpdate?'设置 · 有新版本':'设置'}" aria-label="${websiteInfo.hasUpdate?'设置，有新版本':'设置'}"`)}</div>`;
}
function dashboard() {
  const deletable=state.tasks.filter(task=>!running(task));
  const bulk=deletable.length>3?button(svg('trash-2',16)+'删除所有可删除的任务','delete-all','danger'):'';
  return `<div class="section-row"><h1>任务列表</h1><div class="section-actions">${bulk}${button(`${svg('plus')} 新建任务`, 'new')}</div></div><div class="task-list">${state.tasks.length ? visibleTasks().map(taskCard).join('') : '<div class="empty">暂无任务</div>'}</div><div class="task-pagination">${taskPagination()}</div>`;
}
function settingsModels(){
  const profiles=state.modelProfiles || [];
  return `<div class="settings-model-list">${profiles.map(p=>`<article class="settings-model-card"><button type="button" class="settings-model-edit" data-action="edit-model-profile" data-profile="${esc(p.id)}">${brand(p.provider)}<span><strong>${esc(p.name || p.model)}</strong><small>${esc(PROVIDERS[p.provider]?.name || p.provider)} · ${esc(p.model)}</small></span>${svg('pencil',16)}</button><button type="button" class="remove-ai ai-remove-button" data-action="delete-model-profile" data-profile="${esc(p.id)}" aria-label="删除 ${esc(p.model)}"><span class="ai-delete-icon" aria-hidden="true"></span></button></article>`).join('') || '<p class="settings-empty">暂无 AI 配置</p>'}</div><div class="new-ai-row">${button(svg('plus',16)+'配置新的AI','new-model-profile','secondary')}</div>`;
}
function trashContent(){
  const tasks=state.trash||[],pages=Math.ceil(tasks.length/tasksPerPage);trashPage=Math.min(trashPage,Math.max(0,pages-1));
  return `<div class="trash-toolbar"><p class="hint">仅保留阅卷记录和日志，任务不可恢复。</p>${button(svg('trash-2',16)+'清空回收站','empty-trash','danger',(state.trash||[]).length?'':'disabled')}</div><div class="task-list settings-trash">${tasks.slice(trashPage*tasksPerPage,(trashPage+1)*tasksPerPage).map(t=>`<article class="task-card"><h2>${esc(t.name)}</h2><p class="hint">${t.submitted} 份 · ${new Date(t.deletedAt).toLocaleString()}</p><div class="task-card-actions">${button(svg('notebook-text',16)+'阅卷记录','records','secondary',`data-id="${t.id}"`)}${button(svg('trash-2',16)+'永久删除','purge','danger',`data-id="${t.id}"`)}</div></article>`).join('')||'<p class="settings-empty">回收站为空</p>'}</div>${pages>1?`<div class="task-pagination">${button('上一页','trash-previous','secondary',trashPage===0?'disabled':'')}<span>${trashPage+1} / ${pages}</span>${button('下一页','trash-next','secondary',trashPage>=pages-1?'disabled':'')}</div>`:''}`;
}
function aboutPage(){
  const version=globalThis.chrome?.runtime?.getManifest?.().version;
  const language=i18n.getLanguage();
  return `<section class="about-page" aria-label="关于阅桥"><header class="about-heading"><img src="icons/yueqiao.svg" width="48" height="48" alt=""><div><h2>阅桥</h2>${version?`<p class="muted">${esc(version)}</p>`:''}</div></header><section class="about-language"><h3>语言</h3><div class="language-choices" data-i18n-skip>${button('中文','set-language','secondary'+(language==='zh'?' active':''),`data-language="zh" aria-pressed="${language==='zh'}"`)}${button('English','set-language','secondary'+(language==='en'?' active':''),`data-language="en" aria-pressed="${language==='en'}"`)}</div></section><div id="about-website-updates">${websiteUpdateContent()}</div><div id="about-website-announcements">${websiteAnnouncementContent()}</div><dl class="about-info"><div><dt>联系方式</dt><dd><a href="https://hwrite.cn/legal/contact.html" target="_blank" rel="noopener noreferrer">hwrite.cn/legal/contact.html ${svg('external-link',14)}</a></dd></div><div><dt>官网</dt><dd><a href="https://hwrite.cn/yq" target="_blank" rel="noopener noreferrer">hwrite.cn/yq ${svg('external-link',14)}</a></dd></div><div><dt>隐私政策</dt><dd><a href="https://hwrite.cn/yq/privacy.html" target="_blank" rel="noopener noreferrer">hwrite.cn/yq/privacy.html ${svg('external-link',14)}</a></dd></div><div><dt>服务条款</dt><dd><a href="https://hwrite.cn/yq/disclaimer.html" target="_blank" rel="noopener noreferrer">hwrite.cn/yq/disclaimer.html ${svg('external-link',14)}</a></dd></div><div><dt>GitHub</dt><dd><a href="https://github.com/eggegg2001/yueqiao" target="_blank" rel="noopener noreferrer">eggegg2001/yueqiao ${svg('external-link',14)}</a></dd></div></dl></section>`;
}
function settingsPage(){
  const label=settingsTabs.find(([id])=>id===settingsTab)[1];
  const content=settingsTab==='about'?aboutPage():settingsTab==='models'?settingsModels():settingsTab==='storage'?`<section class="group-card"><h2 class="grading-title">储存位置</h2><p class="hint">阅卷记录（包括答题卡图片）、运行日志的储存位置。</p><p class="storage-current-path" title="${esc(storageSettings?.active?storageSettings.name:'浏览器本地储存')}">${esc(storageSettings?.active?storageSettings.name:'浏览器本地储存')}</p><div class="storage-actions">${button(svg('folder-open',16)+'管理储存位置','data-storage','secondary')}</div></section>`:settingsTab==='general'?`<p class="page-subtitle">以下设置用于新建任务</p>${defaultScoringSettings()}<section class="group-card"><h2 class="grading-title">提醒</h2><label class="check-row"><input type="checkbox" id="field-reviewSound" data-action="toggle-review-sound" ${reviewSound?'checked':''}><span>人工复核时播放提示音</span></label><p class="hint">关闭后仍会闪烁扩展图标并弹出系统通知，只是不响铃。</p></section><div class="developer-entry">${button(svg('notebook-text',16)+'开发者日志','developer-logs','secondary')}</div><footer class="step-footer"><div class="step-actions">${button('保存','save-settings','next')}</div></footer>`:trashContent();
  return `<button class="back-link" data-action="leave-settings">${svg('back',16)} 返回</button><section class="question settings-page"><h1>设置</h1><div class="settings-tabs" role="tablist" aria-label="设置分类">${settingsTabs.map(([id,text])=>`<button type="button" role="tab" id="settings-tab-${id}" data-action="settings-tab" data-tab="${id}" ${id==='about'?`aria-label="${websiteInfo.hasUpdate?'关于，有新版本':'关于'}"`:''} aria-selected="${settingsTab===id}" aria-controls="settings-panel" tabindex="${settingsTab===id?'0':'-1'}">${text}${id==='about'?updateDot():''}</button>`).join('')}</div><div id="settings-panel" role="tabpanel" aria-labelledby="settings-tab-${settingsTab}" data-tab="${settingsTab}" tabindex="0" aria-label="${label}">${content}</div></section>`;
}
function platformIntro() {
  return `<div class="platform-intro"><p class="page-subtitle">请确认当前处在阅卷页</p><p class="platform-warning">请勿开启自动提交</p><div class="example-preview"><img class="grading-example" src="images/grading-example.png" alt="模拟阅卷示例：答题图片、分数框和提交按钮"><span aria-hidden="true">示例</span></div><button type="button" class="demo-link" data-action="open-demo">先用模拟阅卷页面尝试 ${svg('arrow',18)}</button></div>`;
}
function platformTargets(task) {
  const c=configNow(),labels={image:'答题图片',score:'分数框',submit:'提交按钮',question:'题号'},pending=localPick||task?.pendingPick;
  const page=task?`<div class="bound-page"><h2 class="bound-page-label">当前页面</h2><strong>${esc(pageName(task))}</strong></div>`:'';
  const targetOf=kind=>kind==='score'?c.scoreTargets[0]:kind==='image'?c.imageTarget:kind==='submit'?c.submitTarget:c.questionTarget;
  return page+`<div class="platform-targets" ${task?'':'inert aria-disabled="true"'}>`+['image','score','submit','question'].map(kind=>{
    const target=targetOf(kind),optional=kind==='question';
    const active=pending===kind,label=active?(target?'取消选择':'选择中，点击取消'):target?'重新选择':'选择'+labels[kind];
    const inputIcon=svg(({image:'image',score:'text-cursor-input',submit:'square-mouse-pointer',question:'clipboard-list'})[kind],20);
    const note=optional?'<p class="hint target-note">题号文字一旦变化，立即暂停阅卷并发出提醒，避免阅卷平台自动切换到其他题目。</p>':'';
    const questionNumber=String(task?.questionNumber?.text||'').trim();
    const status=active?'选择中…':kind==='question'&&questionNumber?`已选择 ${esc(questionNumber)}`:'已选择';
    return `<section class="target-section ${active?'is-picking':''} ${target?'is-selected':''}" data-target-section="${kind}" aria-label="${labels[kind]}"><div class="target-control"><div class="target-status" ${target?'':'hidden'}><strong>${inputIcon}${labels[kind]}</strong><div class="target-status-line"><span role="status">${status}</span>${kind==='image'&&target?button('预览原图','preview','text-button'):''}${optional&&target?button('移除','remove-target','text-button',`data-kind="question" aria-label="移除题号监测"`):''}</div></div>${button((!target&&!active?inputIcon:'')+label,'pick','pick-control secondary '+(active?'active':''),`data-kind="${kind}" aria-label="${label}${target?labels[kind]:''}" aria-pressed="${active}" ${task?'':'disabled'}`)}</div>${note}</section>`;
  }).join('')+'</div>';
}
// 第一次打开阅桥：先选界面语言，之后可在设置 → 关于里修改。
function languagePage() {
  return `<div class="wizard language-page" data-i18n-skip><section class="question"><h1>选择语言</h1><p class="language-subtitle">Select language</p><div class="step-actions language-choices">${button('中文','choose-language','secondary',`data-language="zh"`)}${button('English','choose-language','secondary',`data-language="en"`)}</div></section></div>`;
}
// 新建任务的第一步：先确认服务条款，再进入原有的第一步。
function disclaimerPage() {
  if(i18n.getLanguage()==='en')return `<div class="wizard disclaimer-page"><section class="question"><h1>Terms of Service</h1><div class="disclaimer-body">
      <div class="terms-warning" role="note"><strong>AI grading cannot replace humans. This program is for learning, testing and advancing AI grading only. <span class="terms-ban">Do not use it for formal exams!</span></strong></div>
      <h3>1. Scope of Use and Prohibited Uses</h3>
      <p>This program is intended only for learning, testing, research and technical exchange, to help explore and improve AI grading technology. <strong>It must not be used</strong> in any of the following situations:</p>
      <ul>
        <li>Any formal examination, including but not limited to the Zhongkao, Gaokao, postgraduate entrance examinations, civil service and public institution recruitment examinations, academic proficiency tests, qualification examinations, competitions and other examinations organized by national, local or industry authorities;</li>
        <li>Midterm, final, monthly, unit or in-class tests and other assessments organized by schools that count toward formal grades, credits or evaluations;</li>
        <li>Make-up examinations, deferred examinations, retakes, graduation thesis or project review, degree conferral and other matters related to academic recognition;</li>
        <li>Admissions, class placement, scholarships and awards, recommendations, student-status recognition, teacher evaluation and other high-stakes settings that require true and accurate scores;</li>
        <li>Entering, publishing, submitting or otherwise using AI-generated scores as formal grades without item-by-item human review, or using them for any automated decision-making;</li>
        <li>Presenting AI scores as human grading results, or making false claims or misleading others in the name of this program;</li>
        <li>Any form of cheating, impersonation, forging or tampering with scores, identity fraud, or infringement of others' privacy, personal information or other lawful rights;</li>
        <li>Any use that violates the laws and regulations of your region, examination discipline, school rules or the rules of the grading platform you use.</li>
      </ul>
      <h3>2. AI Results Are for Reference Only</h3>
      <p>This program uses third-party AI models to recognize answer sheets and give scores. Results may contain misjudgments, missed items, wrong scores, or submission errors due to model capability, question type, image quality, template matching, and other factors. AI grading is <strong>not reliable</strong> and has no official grading validity. Always check scores yourself; official scores are those from manual grading.</p>
      <h3>3. You Are Responsible for Grading Incidents</h3>
      <p>Any grading errors, score mistakes, submission errors or delays, missed or repeated grading, platform account or exam-related actions, and any other direct or indirect losses caused by using this program are borne by the user. The developer does not participate in or interfere with the grading process and assumes no liability. If you use this program for a formal exam or any other prohibited use, you bear all consequences yourself.</p>
      <h3>4. Open Source and Data Safety</h3>
      <p>This program is open source and the code is publicly reviewable (<a href="https://github.com/eggegg2001/yueqiao" target="_blank" rel="noopener noreferrer">github.com/eggegg2001/yueqiao</a>). The program runs no server and does not collect or upload your questions, reference answers, student answer sheets, scores, logs, or API keys. Except for calling the AI service you configure directly, all data is kept only in your browser and local storage.</p>
      <p>Any data leakage caused by third-party services you configure, browser extensions, your device environment, or others accessing your storage directory is unrelated to this program and its developer.</p>
      <h3>5. Compliance</h3>
      <p>Make sure you are authorized to process the answer-sheet data you grade and comply with local laws and regulations, exam rules, school rules, and the platform you use. Continuing to use the program means you have read, understood, and agreed to all of the above.</p>
    </div><footer class="step-footer"><div class="step-actions">${button('Next '+svg('arrow',16),'accept-disclaimer','next')}</div></footer></section></div>`;
  return `<div class="wizard disclaimer-page"><section class="question"><h1>服务条款</h1><div class="disclaimer-body">
      <div class="terms-warning" role="note"><strong>AI 阅卷无法取代人类，本程序仅供学习测试、推进 AI 阅卷发展。<span class="terms-ban">请勿用于正式考试！</span></strong></div>
      <h3>一、使用范围与禁止用途</h3>
      <p>本程序仅供学习、测试、研究与技术交流，用于探索和改进 AI 阅卷技术。<strong>严禁</strong>将本程序用于以下任何场景：</p>
      <ul>
        <li>任何正式考试，包括但不限于中考、高考、研究生招生考试、公务员及事业单位招录考试、学业水平考试、资格考试、竞赛考试等由国家、地方或行业统一组织的考试；</li>
        <li>学校组织的期中、期末、月考、单元测验、随堂测验等计入正式成绩、学分或评价的考试与考核；</li>
        <li>补考、缓考、重修、毕业设计（论文）评审、学位授予等与学业认定相关的环节；</li>
        <li>招生录取、分班编班、评奖评优、推优保送、学籍认定、教师考核等需要真实、准确成绩的高风险场合；</li>
        <li>未经人工逐份复核，直接将 AI 给出的分数作为正式成绩录入、发布、提交，或将其用于任何自动化决策；</li>
        <li>将 AI 评分结果冒充人工阅卷结果，或以本程序名义虚假宣传、误导他人；</li>
        <li>任何形式的作弊、替考、伪造或篡改成绩、冒用他人身份，以及侵犯他人隐私、个人信息或其他合法权益的用途；</li>
        <li>违反所在地区法律法规、考试纪律、学校规定或所用阅卷平台规定的任何用途。</li>
      </ul>
      <h3>二、AI 结果仅供参考</h3>
      <p>本程序通过第三方 AI 模型识别答题卡并给出分数，评分结果可能因模型能力、题目类型、图片清晰度、模板适配等原因出现误判、漏判、分数错误或提交异常。AI 阅卷<strong>并不靠谱</strong>，也不具备官方阅卷效力，请务必自行核对成绩，正式成绩以人工阅卷为准。</p>
      <h3>三、阅卷事故责任自负</h3>
      <p>因使用本程序产生的任何阅卷错误、成绩差错、提交错误或延误、漏阅重阅、平台账号或考试相关处置，以及其他直接或间接损失，均由使用者自行承担；开发者不参与、不干预阅卷过程，不承担任何责任。将本程序用于正式考试或其他禁止用途的，一切后果由使用者自行承担。</p>
      <h3>四、开源与数据安全</h3>
      <p>本程序已开源，代码公开可审查（<a href="https://github.com/eggegg2001/yueqiao" target="_blank" rel="noopener noreferrer">github.com/eggegg2001/yueqiao</a>）。本程序不设服务器，不收集、不上传你的题目、参考答案、学生答卷、成绩、日志或 API Key 等任何敏感数据；除按你的配置直接调用你选择的 AI 接口外，所有数据仅保存在本机浏览器和本地存储中。</p>
      <p>如因你自行配置的第三方服务、浏览器扩展、设备环境、存储目录被他人访问等原因产生数据泄露，与本程序及开发者无关。</p>
      <h3>五、使用合规</h3>
      <p>请确保你有权处理所阅卷的答题卡数据，并遵守所在地区法律法规、考试纪律、学校规定及所用平台的规定。继续使用即表示你已阅读、理解并同意以上全部内容。</p>
    </div><footer class="step-footer"><div class="step-actions">${button('下一步 '+svg('arrow',16),'accept-disclaimer','next')}</div></footer></section></div>`;
}
function confirmationPage() {
  const page = state.currentPage;
  return `<section class="question page-confirmation">${pageHeading('打开阅卷平台',taskNow())}${platformIntro()}<div class="platform-confirm"><div class="step-actions">${button('我已打开，继续','confirm-page','confirm-continue next',page?.available ? '' : 'disabled')}</div></div></section>`;
}
function materialFields(c) {
  return `<div class="fields-row">${field('科目','subject',c.subject,{optional:true,placeholder:'如数学'})}${field('年级','grade',c.grade,{optional:true,placeholder:'如初二'})}</div>${field('题型','questionType',c.questionType,{optional:true,placeholder:'如计算题、阅读简答、作文'})}${field('题目材料','material',c.material,{area:true,showLabel:true,optional:true,placeholder:'填写题干、阅读材料或题目背景。'})}`;
}
// 评分设置 fields are shared by the one-topic-per-page questionnaire, the sheet
// and the default settings, so every surface edits exactly the same keys.
const reviewBelowChoices=[['0','不检查'],['0.5','低于 50%'],['0.6','低于 60%'],['0.7','低于 70%'],['0.8','低于 80%'],['0.9','低于 90%']];
function reviewPolicyOf(c){return ['review','trust','retry'].includes(c.reviewPolicy)?c.reviewPolicy:'review';}
function retryTimesOf(c){const n=Math.round(Number(c.retryTimes)||1);return Math.max(1,Math.min(5,Number.isFinite(n)?n:1));}
// 旧任务可能存着 75% 这类不在预设里的阈值；照实回显，不能悄悄换成别的档位。
function reviewBelowValue(c){const n=Number(c.reviewBelow||0);return Number.isFinite(n)?n:0;}
function reviewBelowChoicesFor(value) {
  if(reviewBelowChoices.some(([v])=>Number(v)===value))return reviewBelowChoices;
  return [...reviewBelowChoices,[String(value),`低于 ${Math.round(value*100)}%`]].sort((a,b)=>Number(a[0])-Number(b[0]));
}
// The illustration is decorative SVG: theme colors come from the panel variables,
function scoringSwitch(topic,title,description,input) {
  return `<section class="grading-section scoring-toggle" data-topic="${topic}"><div class="scoring-toggle-head"><div class="scoring-toggle-copy"><h3>${title}</h3><p class="scoring-toggle-desc">${description}</p></div><label class="switch">${input}<span class="switch-track" aria-hidden="true"></span></label></div></section>`;
}
function scoringModeFields(c) {
  return `<section class="grading-section scoring-topic" data-topic="rounds"><h3>每题评分次数</h3><div class="grading-fields">${selectField('每题评分次数','rounds',c.rounds,[[1,'1 次'],[2,'2 次'],[3,'3 次']],{hideLabel:true})}</div></section>`+
    (Number(c.rounds)>1?`<section class="grading-section scoring-topic" data-topic="aggregation"><h3>多轮合分方式</h3><div class="grading-fields">${selectField('多轮合分方式','aggregation',c.aggregation,[['average','平均分'],['median','中位数'],['min','最低分'],['max','最高分'],['mode','众数，无唯一众数时取平均'],['confidence','取置信度最高的分数']],{hideLabel:true})}</div></section>`:'')+
    scoringSwitch('ocr','先识别文字后请求阅卷','先用识别模型转写学生作答，再按文字评分；关闭时直接看图评分。',`<input type="checkbox" id="field-ocrMode" data-ocr-mode role="switch" aria-label="先识别文字后请求阅卷" ${c.gradingMode==='ocr'?'checked':''}>`);
}
function reviewFields(c) {
  const value=reviewBelowValue(c);
  const floor=selectField('置信度最低值','reviewBelow',String(value),reviewBelowChoicesFor(value));
  // 不检查置信度时，如何处理及其全部依赖项都不出现。
  if(!(value>0))return floor;
  const policy=reviewPolicyOf(c),times=retryTimesOf(c);
  const aggregation=['review','average','mode','modeReview','confidence'].includes(c.retryAggregation)?c.retryAggregation:'modeReview';
  const aiNote=neverReviews({...c,reviewBelow:value,reviewPolicy:policy})?'AI 主动要求复核时不会暂停，照常按结果处理。':'AI 主动要求复核时会暂停等你核对。';
  const hint=policy==='trust'?`低于设定值也照常填分。${aiNote}`:policy==='retry'?`低于设定值时再请求 ${times} 次评分，第 1 次和这 ${times} 次一起按下面的方式合分。${aiNote}`:`低于设定值时这份答卷不填分，任务暂停并提示，等你核对后再继续。${aiNote}`;
  return floor+
    selectField('如何处理','reviewPolicy',policy,[['review','请求复核'],['trust','完全信任AI'],['retry','再次尝试']])+
    (policy==='retry'?selectField('再请求几次评分','retryTimes',times,[[1,'1 次（共 2 次）'],[2,'2 次（共 3 次）'],[3,'3 次（共 4 次）'],[4,'4 次（共 5 次）'],[5,'5 次（共 6 次）']]):'')+
    (policy==='retry'?selectField('多轮合分方式','retryAggregation',aggregation,[['review','分差过大（大于满分的 50%）人工复核，否则取平均'],['average','取平均'],['mode','取众数（无众数取平均）'],['modeReview','取众数（没有众数就复核）'],['confidence','取置信度最高的一轮']]):'')+
    `<p class="hint">${hint}</p>`;
}
function timingFields(c,withTimeout=false) {
  return field('提交后间隔','cardDelay',c.cardDelay ?? DEFAULT_CONFIG.cardDelay,{type:'number',unit:'秒',attrs:'min="0" max="59" step="any"'})+
    (withTimeout?field('换卷超时时间','nextTimeout',c.nextTimeout ?? DEFAULT_CONFIG.nextTimeout,{type:'number',unit:'秒',attrs:'required min="5" max="1800" step="any"',hint:'提交后超过此时间仍未出现新答卷，任务会暂停。'}):'')+
    field('单次请求超时','requestTimeout',c.requestTimeout ?? DEFAULT_CONFIG.requestTimeout,{type:'number',unit:'秒',attrs:'required min="10" max="240" step="any"',hint:'单次 AI 请求超过此时间仍未返回，任务会暂停。'});
}
// 问卷的三页、评分设置 bottomsheet 与默认评分设置都从这里取字段，只有外层容器不同。
function scoringModeSection(c) {return scoringModeFields(c);}
function reviewSection(c) {return `<div class="grading-fields">${reviewFields(c)}</div>`;}
function timingSection(c,withTimeout=true) {return `<div class="grading-fields">${timingFields(c,withTimeout)}</div>`;}
function scoringBlock(block,title,body) {
  return `<section class="grading-section scoring-block" data-block="${block}"><h3>${title}</h3>${body}</section>`;
}
function scoringControls(c) {
  return scoringBlock('scoring','评分方式',scoringModeSection(c))+
    scoringBlock('review','人工复核',reviewSection(c))+
    scoringBlock('timing','时间设置',timingSection(c));
}
// 评分设置 is its own page: it changes how every paper is graded, not which model is used.
function scoringSheet(c) {
  return scoringControls(c);
}
function countField(c){
  const countKey=taskNow()?.restartPlan?'restartCount':'paperCount';
  return field('本次阅卷份数',countKey,c[countKey]??'',{hideLabel:true,type:'number',unit:'份',placeholder:'请输入阅卷份数',attrs:'required min="1" step="1"'});
}
function runtimeFields(c) {
  return `<section class="group-card"><h2 class="grading-title">本次阅卷份数</h2>${countField(c)}</section>`;
}
function maxScoreField(c) {
  return `<section class="score-setting field"><label class="grading-title" for="field-maxScore">满分</label><span class="number-control"><span class="number-input-wrap"><input data-field="maxScore" id="field-maxScore" type="number" inputmode="decimal" value="${esc(c.maxScore)}" min="0.01" step="any" required aria-label="满分"><span class="number-unit" aria-hidden="true">分</span></span><span class="number-steppers"><button type="button" data-action="score-step" data-direction="1" aria-label="增加满分">+</button><button type="button" data-action="score-step" data-direction="-1" aria-label="减少满分">−</button></span></span></section>`;
}
function scoringSummary(c){
  const floor=Number(c.reviewBelow||0),policy=reviewPolicyOf(c);
  const tail=floor>0?`${Math.round(floor*100)}% 以下${policy==='trust'?'照填':policy==='retry'?`再试 ${retryTimesOf(c)} 次`:'复核'}`:'不查置信度';
  return `每题 ${Number(c.rounds||1)} 次 · ${tail}`;
}
function quickEditLinks(task,monitor=false) {
  const c=task.config,items=[
    ['1','阅卷页面',pageName(task),'external-link'],
    ['4',monitor?'修改AI':'AI',c.model?`${PROVIDERS[c.provider]?.name||c.provider} · ${c.model}`:'尚未选择 AI 模型','server'],
    ['3',monitor?'修改评分标准':'评分标准','参考答案、评分标准','clipboard-list'],
    // 评分设置按试改之后才配置：测试阅卷页不出现，正式阅卷页与任务页都有。
    ...(monitor||step===6?[['scoring',monitor?'修改评分设置':'评分设置',scoringSummary(c),'settings-2']]:[]),
  ];
  return `<div class="config-summaries" aria-label="任务配置">${items.map(([section,title,description,icon])=>`<button type="button" class="config-summary" data-action="open-sheet" data-section="${section}" >${svg(icon,20)}<span><strong>${title}</strong><small>${esc(description)}</small></span>${svg('chevron-left',16)}</button>`).join('')}</div>`;
}
function scoreResult(result) {
  const total = result.scores.reduce((a, b) => a + b, 0);
  return `<section class="score-result"><header><div><div class="small">AI 建议得分</div><div class="number-big">${Number(total.toFixed(8))}<small> / ${configNow().maxScore}</small></div>${result.scores.length > 1 ? `<div class="split-scores">各框：${result.scores.join(' / ')}</div>` : ''}</div><span class="small">${Math.round(result.confidence * 100)}%<br>模型自报把握</span></header><h3>学生作答</h3><div class="prewrap">${esc(result.student_answer || '空白作答')}</div><h3>评分依据</h3><div class="prewrap">${esc(result.feedback)}</div></section>`;
}
function wizardBody(task) {
  const c = configNow();
  if (quickEdit?.section === 'runtime') return runtimeFields(c);
  if (step === 1) {
    return platformTargets(task);
  }
  if (step === 3) return advanced('material','题干','',materialFields(c))+
    `<section class="group-card key-information"><h2 class="grading-title">答案</h2><p class="group-description">此页信息将和题目图片一并发给ai模型。</p>${maxScoreField(c)}`+
    `<section class="grading-section"><h3>参考答案</h3><div class="grading-fields">`+field('参考答案', 'reference', c.reference, { area:true, attrs:'required', placeholder:REFERENCE_EXAMPLE })+`</div></section>`+
    `<section class="grading-section"><h3>评分标准</h3><div class="grading-fields">`+field('评分标准', 'rubric', c.rubric, { area:true, placeholder:rubricExamples.map(example=>example.title+'\n'+example.text).join('\n\n'), placeholderExamples:rubricExamples })+`</div></section>`+
    `<section class="grading-section"><h3>其他评分要求</h3><div class="grading-fields">`+field('其他评分要求','otherRequirements',c.otherRequirements,{area:true,placeholder:'答没写不扣分。单位错不扣分。'})+`</div></section>`+
    `<details class="advanced grading-examples" data-detail="examples"><summary><div class="grading-examples-text"><h3>评价示例</h3><span class="hint">可以列举多个。每条写示范作答、对应得分和给分理由。</span></div></summary><div class="grading-fields advanced-body">`+field('评价示例','examples',c.examples,{area:true,optional:true,placeholder:'示例1：学生写 3×2-5=1(cm)，给 3 分。\n示例2：只写结果 1cm，未写过程，给 1 分。'})+`</div></details></section>`;
  if (step === 4) return modelPage(task,c);
  if (step === 5) return `${quickEditLinks(task)}<div class="runtime-openers">${button(svg('activity',18)+'运行动态','show-runtime','secondary')}${button(svg('terminal',18)+'运行日志','show-runtime','secondary','data-window="debug"')}</div>${!task.keyTest?'<div class="callout" role="status">请先测试阅卷 AI 连接。</div>':''}${task.status === 'trial' ? `<div class="phase"><i class="spinner"></i>${phaseText(task.phase,task.imageWait)}</div>` : ''}${task.trial ? (task.trial.submissionState==='review' ? `<div class="trial-summary"><span>AI 建议人工复核${task.trial.review?.reason?`：${esc(task.trial.review.reason)}`:''}</span></div>` : `<div class="trial-summary"><strong>${Number(task.trial.result.scores.reduce((sum,score) => sum + score,0).toFixed(8))}<small> / ${c.maxScore} 分</small></strong><span>试改得分</span></div>`) : ''}`;
  if (step === 7) return `<section class="group-card scoring-card">${scoringModeSection(c)}</section>`;
  if (step === 8) return `<section class="group-card">${reviewSection(c)}</section>`;
  if (step === 9) return `<section class="group-card">${timingSection(c,true)}</section>`;
  if (step === 10) return `<section class="group-card"><h2 class="grading-title">这次要阅多少份</h2><p class="group-description">只统计本轮新增提交，试改和之前几轮记录都会保留。</p>${countField(c)}</section>`;
  return `${quickEditLinks(task)}${runtimeFields(c)}`;
}
function primaryAction(task) {
  const blocked=running(task)||task.pendingPick||localPick||selectingProfile;
  let label='下一步 '+svg('arrow',16),action='next';
  if(step===4&&!validConnection(task)){label=task.status==='testing'?'连接中…':'测试连接';action='test';}
  if(step===5){label=task.status==='trial'?'试改中…':task.trial?'下一步 '+svg('arrow',16):'开始试改';action=task.trial?'next':'trial';}
  if(step===6){label='开始阅卷';action='start';}
  return button(label,action,'next',blocked?'disabled':'');
}

function wizard(task) {
  if (step === 0) return confirmationPage();
  const title=steps[step];
  const blocked=running(task) || task.pendingPick || localPick || selectingProfile;
  const questionnaire=questionnaireSteps.includes(step);
  const footer=quickEdit
    ? `<button class="previous" data-action="return-trial" ${running(task)?'disabled':''}>${svg('back',16)} 返回试改</button><div class="step-actions">${button('保存并返回','save-return','next',blocked?'disabled':'')}</div>`
    : `${step===1?'':`<button class="previous" data-action="previous" ${running(task)?'disabled':''}>${svg('back',16)} 上一步</button>`}<div class="step-actions">${questionnaire?button('全部跳过','skip-questionnaire','secondary',blocked?'disabled':''):''}${primaryAction(task)}</div>`;
  const subtitle=step===5?'<p class="page-subtitle">你已完成配置，请先试改一题。</p>':'';
  return `<div class="wizard"><section class="question">${pageHeading(title,task)}${subtitle}${errorBox(task)}<div class="form-fields">${wizardBody(task)}</div><footer class="step-footer">${footer}</footer></section></div>`;
}
// The reference answer sits directly under the task name so a teacher can see at
// a glance which question this task grades. 满分 sits on its left. Long answers
// collapse, not scroll away.
function referenceCard(task) {
  const reference=String(task.config?.reference||'').trim();
  const max=Number(task.config?.maxScore);
  const score=Number.isFinite(max)&&max>0?`${esc(Number(max.toFixed(8)))}<small> 分</small>`:'—';
  const questionNumber=String(task.questionNumber?.text||'').trim();
  const question=questionNumber?esc(questionNumber):(task.config?.questionTarget?'—':'未选择');
  const scoreBlock=`<div class="reference-maxscore"><div class="reference-meta"><h2 class="reference-title">满分</h2><p class="reference-score-value">${score}</p></div><div class="reference-meta"><h2 class="reference-title">题号</h2><p class="reference-question-value">${question}</p></div></div>`;
  if(!reference)return `<section class="reference-card is-empty"><div class="reference-card-row">${scoreBlock}<div class="reference-reference"><h2 class="reference-title">参考答案</h2><p class="reference-empty">尚未填写参考答案</p></div></div></section>`;
  const preview=reference.length>140?`${reference.slice(0,140)}…`:reference;
  return `<section class="reference-card"><div class="reference-card-row">${scoreBlock}<details class="advanced reference-detail" data-detail="reference"><summary><div class="reference-text"><h2 class="reference-title">参考答案</h2><p class="reference-preview">${esc(preview)}</p></div></summary><div class="advanced-body reference-body prewrap">${esc(reference)}</div></details></div></section>`;
}
function monitorOverview(task) {
  const configuring=!running(task)&&needsConfiguration(task);
  return `<section class="monitor-overview ${task.status==='completed'?'is-completed':''} ${configuring?'is-configuring':''}">${pageIdentity(task)}<div class="monitor-heading"><div class="task-name-row">${taskName(task,'h1')}${pageOpenButton(task)}</div></div>${referenceCard(task)}${reviewCard(task)}${configuring?'':`<p class="task-progress">${taskCountEditor(task)}</p>`}${taskStatus(task)}${taskControls(task)}<div class="monitor-config-content">${quickEditLinks(task,true)}</div></section>`;
}
function monitorRecords(task) {
  return `<div class="runtime-openers">${button(svg('activity',18)+'运行动态','show-runtime','secondary')}${button(svg('terminal',18)+'运行日志','show-runtime','secondary','data-window="debug"')}</div><section class="group-card"><div class="section-row"><h2 class="grading-title">阅卷记录</h2>${button('查看详情 '+svg('external-link',14),'records','text-button')}</div><div class="recent-records">${task.history.slice(-3).reverse().map((r,i)=>{const rounds=Array.isArray(r.result.rounds)?r.result.rounds:[];return `<div class="recent-record"><span><strong>第 ${(task.historyCount??task.history.length)-i} 份</strong><small>${new Date(r.at).toLocaleTimeString()}</small></span><b>${esc(r.result.scores.join(' / '))} 分</b><small>${r.submissionState==='clicked'?'已点击提交':r.submissionState==='blocked'?'未点击提交':r.submissionState==='review'?'人工复核，未填分':'待核对'}${rounds.length>1?` · ${rounds.length} 轮：${rounds.map(x=>x.scores.map(v=>Number(v)).join('/')).join(' → ')}`:''}</small></div>`;}).join('')||'<p class="hint">暂无阅卷记录</p>'}</div></section>`;
}
function monitor(task) {
  if(task.tabClosed||task.error==='绑定的标签页已关闭，请新建任务')return `${taskCard(task)}`;
  return `<div class="task-layout monitor-layout"><div class="task-summary">${monitorOverview(task)}</div><div class="task-secondary">${monitorRecords(task)}</div></div>`;
}
function renderSheet(){
  const dialog=document.querySelector('#config-sheet');
  if(!sheet){if(dialog.open)dialog.close();return;}
  const focused=dialog.contains(document.activeElement)?document.activeElement:null;
  const focus=focused?.matches('input,textarea,select')?{id:focused.id,start:focused.selectionStart,end:focused.selectionEnd}:null;
  const names={'3':'评分标准','4':view==='monitor'?'修改AI':'连接AI','1':'连接阅卷平台',runtime:'运行设置',scoring:'评分设置'};
  document.querySelector('#sheet-title').textContent=names[sheet.section];
  document.querySelector('#sheet-page-action').innerHTML=pageOpenButton(taskNow());
  const previous=step;step=Number(sheet.section);
  document.querySelector('#sheet-body').innerHTML=sheet.section==='runtime'?runtimeFields(configNow()):sheet.section==='scoring'?scoringSheet(configNow()):wizardBody(taskNow());step=previous;
  const confirm=dialog.querySelector('.sheet-footer .button'),needsTest=sheet.section==='4'&&!validConnection(taskNow());
  confirm.dataset.action=needsTest?'test':'sheet-confirm';confirm.textContent=needsTest?'测试连接':'确认';confirm.disabled=!canEditSection(taskNow(),sheet.section);
  if(!dialog.open)dialog.showModal();
  if(focus){const node=document.getElementById(focus.id);if(node&&dialog.contains(node)){node.focus({preventScroll:true});if(focus.start!==null&&(node.tagName==='TEXTAREA'||['text','password','url','search','tel'].includes(node.type)))try{node.setSelectionRange(focus.start,focus.end);}catch{}}}
}
function renderModelEditor(){
  const dialog=document.querySelector('#model-edit-sheet');
  if(!modelEditor){if(dialog.open)dialog.close();return;}
  const focused=dialog.contains(document.activeElement)?document.activeElement:null;
  const focus=focused?.matches('input,select')?{id:focused.id,start:focused.selectionStart,end:focused.selectionEnd}:null;
  document.querySelector('#model-edit-title').textContent=modelEditor.id?'编辑AI模型':'配置AI模型';
  document.querySelector('#model-edit-body').innerHTML=(field('配置名称','name',modelEditor.config.name||'',{placeholder:'如：DeepSeek 个人账号'})+modelForm(modelEditor.config,false,modelEditor.config)).replaceAll('field-','profile-field-');
  if(!dialog.open)dialog.showModal();
  if(focus){const input=document.getElementById(focus.id);input?.focus({preventScroll:true});if(focus.start!==null&&['text','password','url'].includes(input?.type))input.setSelectionRange(focus.start,focus.end);}
}
function closeModelEditor(){
  modelEditor=null;fieldErrors.clear();document.querySelector('#model-edit-sheet').close();
}
async function discoverProfileModels(quiet=false){
  const editor=modelEditor;if(!editor)return;
  const c={...editor.config},k=connectionKey(c);
  if(modelLoads.has(k))return;
  modelLoads.add(k);
  // Discovery can start on blur; keep the next input mounted while focus moves.
  const reload=document.querySelector('#model-edit-sheet [data-action="list-models"]');
  if(reload){reload.disabled=true;reload.setAttribute('aria-busy','true');}
  const status=document.querySelector('#model-edit-sheet .model-list-status');if(status)status.textContent='正在读取模型…';
  try{
    const items=await bridge({type:'LIST_MODEL_PROFILE_MODELS',profileId:editor.id,config:c});
    if(!items.length)throw Error('服务返回的模型列表为空');
    discoveredModels.set(k,{items,custom:discoveredModels.get(k)?.custom});
  }catch(error){discoveredModels.set(k,{...(discoveredModels.get(k)||{}),error:error.message});if(!quiet)toast(error.message);}
  finally{modelLoads.delete(k);if(modelEditor===editor)renderModelEditor();}
}
async function modelEditorAction(name,node){
  const c=modelEditor.config,dialog=document.querySelector('#model-edit-sheet');
  if(name==='close-model-editor'){closeModelEditor();return;}
  if(name==='save-model-editor'){
    const errors=[];
    if(!c.model?.trim())errors.push(['model','请选择模型']);
    if(requiresKey(c.provider)&&!c.apiKey?.trim())errors.push(['apiKey','请填写 API Key']);
    try{apiUrl(c);}catch(error){errors.push(['baseUrl',error.message]);}
    if(errors.length)throw Object.assign(Error(errors[0][1]),{fieldErrors:errors});
    node.disabled=true;node.textContent='保存中…';
    try{
      const result=await bridge({type:modelEditor.id?'SAVE_MODEL_PROFILE':'CREATE_MODEL_PROFILE',profileId:modelEditor.id,config:c,id:view==='settings'?null:currentId});
      if(result.task){state.tasks=state.tasks.map(t=>t.id===result.task.id?result.task:t);await loadKeys(currentId);}
      editingModels.delete(currentId);closeModelEditor();await refresh(true);toast('已保存配置');
    }finally{node.disabled=false;node.textContent='保存';}return;
  }
  const input=dialog.querySelector('[data-field="apiKey"]');
  if(name==='toggle-key'){
    const show=input.type==='password',keyId=`profile:${modelEditor.id}:apiKey`;
    if(show)visibleKeys.add(keyId);else visibleKeys.delete(keyId);renderModelEditor();return;
  }
  if(name==='clear-key'){c.apiKey='';renderModelEditor();dialog.querySelector('[data-field="apiKey"]').focus();return;}
  if(name==='paste-key'){
    try{input.value=await navigator.clipboard.readText();input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));}catch{toast('请在 API Key 输入框中按 Ctrl+V 粘贴');}return;
  }
  if(name==='list-models')await discoverProfileModels();
}
function scheduleConfigSave(){
  if(modelEditor||(!sheet&&!['wizard','settings'].includes(view)))return;
  clearTimeout(sheetSaveTimer);
  const id=currentId,sourceView=view;
  sheetSaveTimer=setTimeout(async()=>{try{
    if(id!==currentId||sourceView!==view||modelEditor||!Object.keys(edits).length)return;
    if(view==='settings')await saveSettings();else await save();
  }catch(error){if(error.fieldErrors)showFieldErrors(error);else toast(error.message);}},400);
}
function validateTiming(c){
  const errors=[];
  // 0 is the intended default: some platforms need no pause after submitting.
  for(const [key,min,max,label] of [['cardDelay',0,59,'提交后间隔'],['nextTimeout',5,1800,'换卷超时'],['requestTimeout',10,240,'单次请求超时']]){
    if(c[key]===''||!Number.isFinite(Number(c[key]))||Number(c[key])<min||Number(c[key])>max)errors.push([key,`请填写${label}（${min}～${max}）`]);
  }
  return errors;
}
function validateRuntime(c){
  const errors=[];
  const countKey=taskNow()?.restartPlan?'restartCount':'paperCount';
  try{restartCount(countKey==='restartCount'?(c.restartCount??taskNow().restartPlan.count):c.paperCount);}catch(error){errors.push([countKey,error.message]);}
  errors.push(...validateTiming(c));
  if(errors.length)throw Object.assign(Error(errors[0][1]),{fieldErrors:errors});
}
function autosize(node) {
  if(!node?.matches('textarea[data-autosize]') || !node.getClientRects().length)return;
  const scroll=taskScroll();
  node.style.height='auto';
  const examples=!node.value && node.parentElement.querySelector('.rubric-placeholders');
  node.style.height=`${Math.max(72,node.scrollHeight+2,examples?examples.scrollHeight+2:0)}px`;
  if(taskScroll()!==scroll)scrollTaskTo(scroll);
}
function prepareDisclosures() {
  for(const node of document.querySelectorAll('details[data-detail]')) {
    const summary=node.querySelector(':scope > summary');
    if(!summary.querySelector('.disclosure-control'))summary.insertAdjacentHTML('beforeend',`<span class="disclosure-control" aria-hidden="true"><span class="when-closed">展开</span><span class="when-open">收起</span>${svg('back',16)}</span>`);
  }
}
function syncTaskSurface(){
  const dialog=document.querySelector('#task-sheet'),home=document.querySelector('#task-home');
  const isTask=['disclaimer','new','wizard','monitor'].includes(view);
  if(isTask){
    if(!dialog.open){
      home.hidden=false;document.querySelector('#task-sheet-content').append(app);
      dialog.showModal();placeTaskMenu();document.querySelector('#task-sheet-content').scrollTop=0;
      window.scrollTo({top:taskHomeScroll,behavior:'instant'});
    }
  }else{
    if(dialog.open)dialog.close();
    placeTaskMenu();
    if(app.parentElement.id!=='main-page')document.querySelector('#main-page').prepend(app);
    home.hidden=true;
    syncWebsiteInfo();
  }
}
const taskScroll=()=>document.querySelector('#task-sheet').open?document.querySelector('#task-sheet-content').scrollTop:window.scrollY;
function scrollTaskTo(top){if(document.querySelector('#task-sheet').open)document.querySelector('#task-sheet-content').scrollTo(0,top);else window.scrollTo(0,top);}
function render() {
  if(view!=='list'&&view!=='monitor')closeTaskMenu();
  const taskDialog=document.querySelector('#task-sheet'),home=document.querySelector('#task-home');
  const isTask=['disclaimer','new','wizard','monitor'].includes(view);
  const openingTask=isTask&&!taskDialog.open;
  let restoredList=false;
  if(openingTask){
    taskHomeScroll=window.scrollY;
    // Freeze any list entrance already in progress before retaining its nodes
    // behind the sheet. Only the sheet itself should move while opening.
    for(const animation of app.getAnimations({subtree:true}))if(animation.id==='yue-task-motion')try{animation.finish();}catch{}
    // Retain the actual list nodes, including card geometry and pagination.
    // Replacing them with a simplified backdrop visibly changed the page.
    if(app.dataset.renderView==='list')home.replaceChildren(...app.childNodes);
    else if(!home.firstChild)home.innerHTML=`<main class="shell">${dashboard()}${settingsEntry()}</main>`;
    home.hidden=false;
  }else if(view==='list'&&taskDialog.open&&home.firstChild){
    app.replaceChildren(...home.childNodes);app.dataset.renderView='list';app.dataset.taskId='';
    syncTaskSurface();window.scrollTo({top:taskHomeScroll,behavior:'instant'});restoredList=true;
  }
  const list=view==='list' && app.dataset.renderView==='list' && app.querySelector('.shell > .task-list');
  if(list){
    const cards=visibleTasks().map(task=>({id:task.id,html:taskCard(task)}));
    const previous=[...list.querySelectorAll(':scope > [data-task-id]')].map(node=>node.dataset.taskId);
    const structureChanged=previous.length!==cards.length || cards.some((card,index)=>card.id!==previous[index]);
    // Only additions, removals and reordering need layout measurements/motion.
    // Routine phase, count and log updates patch text in the existing cards.
    if(structureChanged&&!restoredList)taskMotion.capture();
    updateTaskList(list,cards);
    syncTaskMenu();
    app.querySelector('.task-pagination').innerHTML=taskPagination();
    app.dataset.taskId=currentId || '';
    if(structureChanged||restoredList)taskMotion.update(`${view}:${currentId || ''}`,null,{pageFade,suppressMotion:restoredList});
    return;
  }
  const route=`${view}:${currentId}:${step}:${quickEdit?.section || ''}:${view==='settings'?settingsTab:''}`;
  if(errorRoute!==route){fieldErrors.clear();errorRoute=route;}
  const currentTask=taskNow();
  const liveConfig=configNow();
  for(const [key,min,max] of [['cardDelay',0,59],['nextTimeout',5,1800]])if(liveConfig[key]!==''&&Number.isFinite(Number(liveConfig[key]))&&Number(liveConfig[key])>=min&&Number(liveConfig[key])<=max)fieldErrors.delete(key);
  const pickPositions=new Map([...app.querySelectorAll('.pick-control')].map(node=>[node.dataset.kind,{rect:node.getBoundingClientRect(),selected:node.closest('.target-section').classList.contains('is-selected')}]));
  for(const [key,value] of [['image',currentTask?.config.imageTarget],['score',currentTask?.config.scoreTargets?.length===1],['submit',currentTask?.config.submitTarget],['question',currentTask?.config.questionTarget],['test',currentTask?.keyTest],['trial',currentTask?.trial]]){
    if(value)fieldErrors.delete(key);
  }
  taskMotion.capture();
  // Capture before replacing the DOM; queued toggle events can arrive after a rerender.
  for(const node of document.querySelectorAll('details[data-detail]'))if(!node.dataset.closing)detailStates.set(`${app.dataset.taskId || null}:${node.dataset.detail}`,node.open);
  const focused=document.activeElement;
  const focusField=focused?.matches('input,textarea,select')?{id:focused.id,start:focused.selectionStart,end:focused.selectionEnd}:null;
  const focusAction=focused?.matches('[data-action]') ? {action:focused.dataset.action,kind:focused.dataset.kind,id:focused.dataset.id,mode:focused.dataset.mode,profile:focused.dataset.profile,ocr:focused.dataset.ocr} : null;
  const task = taskNow();
  if(view==='wizard' && step===4 && !(state.modelProfiles || []).length)editingModels.add(currentId);
  let body = view==='language'?languagePage():view==='settings'?settingsPage():view === 'disclaimer' ? disclaimerPage() : view === 'new' ? confirmationPage() : view === 'wizard' && task ? wizard(task) : view === 'monitor' && task ? monitor(task) : dashboard();
  app.innerHTML = `<main class="shell">${body}${view==='list'?settingsEntry():''}</main>`;
  syncTaskSurface();
  app.dataset.taskId=currentId || '';
  app.dataset.renderView=view;
  syncTaskMenu();
  renderSheet();
  renderModelEditor();
  for (const node of document.querySelectorAll('[data-detail]')) {
    const key=`${currentId}:${node.dataset.detail}`;
    node.open = detailStates.get(key) || false;
  }
  prepareDisclosures();
  syncFieldErrors();
  for(const node of document.querySelectorAll('textarea[data-autosize]'))autosize(node);
  if(!reducedMotion())for(const node of app.querySelectorAll('.pick-control')){
    const old=pickPositions.get(node.dataset.kind),selected=node.closest('.target-section').classList.contains('is-selected');
    if(old && old.selected!==selected){
      const dx=old.rect.left-node.getBoundingClientRect().left;
      const motion=node.animate([{transform:`translateX(${dx}px)`},{transform:'translateX(0)'}],{duration:250,easing:'cubic-bezier(.23, 1, .32, 1)'});
      motion.id='yue-task-motion';motion.finished.catch(()=>{});
      appear(node.parentElement.querySelector('.target-status'),{duration:200});
    }
  }
  if(focusAction) [...document.querySelectorAll('[data-action]')].find(node=>node.dataset.action===focusAction.action && node.dataset.kind===focusAction.kind && node.dataset.id===focusAction.id && node.dataset.mode===focusAction.mode && node.dataset.profile===focusAction.profile && node.dataset.ocr===focusAction.ocr)?.focus({preventScroll:true});
  if(focusField){const node=document.getElementById(focusField.id);node?.focus({preventScroll:true});if(node && focusField.start!==null && (node.tagName==='TEXTAREA'||['text','password','url','search','tel'].includes(node.type)))node.setSelectionRange(focusField.start,focusField.end);}
  taskMotion.update(`${view}:${currentId || ''}`,null,{pageFade,suppressMotion:openingTask});
}
async function refresh(force = false) {
  if (refreshing) { refreshAgain = true; forceRefreshAgain ||= force; return; }
  refreshing = true;
  try {
    const before=taskNow();
    state = await bridge({ type:'STATE',compact:true,activeId:currentId,includeTrash:view==='settings'&&settingsTab==='trash',includeTabs:false });
    const after=taskNow();
    if(before?.pendingPick&&after&&!after.pendingPick&&JSON.stringify(before.config)!==JSON.stringify(after.config))toast('已保存配置');
    for(const id of savedKeys.keys())if(id&&!state.tasks.some(task=>task.id===id))savedKeys.delete(id);
    if(currentId && taskNow())await loadKeys(currentId);
    if(view==='settings'&&!currentId)await loadKeys(null);
    if(view==='settings'&&settingsTab==='storage')storageSettings=await bridge({type:'STORAGE_STATUS'});
    if(view==='settings'&&settingsTab==='general')try{reviewSound=(await chrome.storage.local.get('reviewSound')).reviewSound!==false;}catch{}
    updateTestDialog();
    if (view === 'wizard' && taskNow()?.status === 'running') view = 'monitor';
    // Never rebuild the page or the open sheet while the user is composing with
    // an IME or typing in a dialog: replacing the field cancels the composition
    // and drops focus, which made Chinese input look like Enter was pressed.
    const active=document.activeElement,editingDialog=active?.matches('input,textarea,select')&&active.closest('dialog[open]');
    if(!composing&&!editingDialog&&(force || view==='monitor' || (view==='wizard' && step===5) || !active?.matches('input,textarea,select'))) render();
  } catch (error) { toast(error.message); } finally {
    refreshing = false;
    if (refreshAgain) { const forceNext = forceRefreshAgain; refreshAgain = forceRefreshAgain = false; void refresh(forceNext); }
  }
}
async function saveSettings(){
  // 评分设置 always edits the stored defaults, even when settings were opened
  // from a task, so validation must look at that config rather than the task.
  const errors=validateTiming(settingsDefaultsConfig()).filter(([key])=>key==='cardDelay');
  if(errors.length)throw Object.assign(Error(errors[0][1]),{fieldErrors:errors});
  return save();
}
async function save(nextStep = step) {
  // 评分设置 only edits the defaults for new tasks, even when opened from a task.
  if(view==='settings'){
    const config={...edits},saved=await bridge({type:'SAVE_SETTINGS',config});state.settings=saved.config;await loadKeys(null);
    for(const [key,value] of Object.entries(config))if(edits[key]===value)delete edits[key];if(Object.keys(config).length)toast('已保存配置');return saved;
  }
  if (!currentId || !taskNow()) return;
  const draft = {...edits},config = { ...draft },savingId=currentId;
  delete config.restartCount;
  if(taskNameDraft?.trim()&&state.tasks.some(t=>t.id!==currentId&&t.name.trim().toLocaleLowerCase()===taskNameDraft.trim().toLocaleLowerCase()))throw Object.assign(Error('阅卷任务不能重名'),{fieldErrors:[['taskName','阅卷任务不能重名']]});
  const saved = await bridge({ type:'SAVE', id:currentId, config, wizardStep:nextStep,...(Object.hasOwn(draft,'restartCount')?{restartCount:draft.restartCount}:{}),...(taskNameDraft?.trim()?{name:taskNameDraft}:{}) });
  await loadKeys(saved.id);
  state.tasks = state.tasks.map(t => t.id === saved.id ? saved : t);
  // An input may arrive while Chrome storage is saving. Clear only the submitted draft.
  if(currentId===savingId)for(const [key,value] of Object.entries(draft))if(edits[key]===value)delete edits[key];
  if(Object.keys(draft).length)toast('已保存配置');
  return saved;
}
function validateStep(task, index = step) {
  const c = task.config;
  const errors=[];
  if (index === 1 && !c.imageTarget) errors.push(['image','请先选择答题图片']);
  if (index === 1 && c.scoreTargets.length !== 1) errors.push(['score','请选择一个分数框']);
  if (index === 1 && !c.submitTarget) errors.push(['submit','请先选择提交按钮']);
  if (index === 3 && (!Number.isFinite(Number(c.maxScore)) || !(c.maxScore > 0))) errors.push(['maxScore','满分必须大于 0']);
  if (index === 3 && !c.reference.trim()) errors.push(['reference','请填写参考答案']);
  
  if (index === 4) {
    if(!c.model?.trim())throw Object.assign(Error('未选择ai模型'),{fieldErrors:[[!editingModels.has(currentId)&&state.modelProfiles?.length?'choose-model':'model','未选择ai模型']]});
    try { validateModelSettings(c); }
    catch(error) {
      const ocr=error.message.includes('识别'),prefix=ocr?'ocr':'';
      const key=error.message.includes('API 地址')?'baseUrl':error.message.includes('阅卷方式') || error.message.includes('不支持')?'gradingMode':'model';
      errors.push([prefix?prefix+key[0].toUpperCase()+key.slice(1):key,error.message]);
    }
    if (requiresKey(c.provider) && !c.hasKey) errors.push(['apiKey','请填写评分模型 API Key']);
    if (c.gradingMode==='ocr' && requiresKey(c.ocrProvider) && !c.hasOcrKey) errors.push(['ocrApiKey','请填写识别模型 API Key']);
    if (!validConnection(task)) {
      const ocrUntested=c.gradingMode==='ocr' && !ocrConnectionTested(task);
      errors.push([ocrUntested?'ocrTest':'test',ocrUntested?'识别模型还没测试连接，请先测试连接':'请先测试连接，成功后继续']);
    }
  }
  // A task that already graded papers may be edited and resumed without another
  // trial; the gate only protects the very first run.
  const started=(task.submitted||0)>0 || (task.history||[]).length>0;
  if (index === 5 && !task.trial && !started) errors.push(['trial','请先完成当前配置的试改']);
  if(index===9)errors.push(...validateTiming(c));
  if(index===10){
    const countKey=taskNow()?.restartPlan?'restartCount':'paperCount';
    try{restartCount(countKey==='restartCount'?(c.restartCount??taskNow().restartPlan.count):c.paperCount);}catch(error){errors.push([countKey,error.message]);}
    errors.push(...validateTiming(c).filter(([key])=>key==='cardDelay'));
  }
  if(index===6)validateRuntime(c);
  if (errors.length) throw Object.assign(new Error(errors[0][1]),{fieldErrors:errors});
}
function errorTarget(key) {
  if(modelEditor)return document.querySelector(`#profile-field-${CSS.escape(key)}-control`) || document.querySelector(`#profile-field-${CSS.escape(key)}`) || document.querySelector('#model-edit-sheet [data-action="save-model-editor"]');
  const scope=sheet?document.querySelector('#config-sheet'):app;
  const timing=scope.querySelector('details[data-detail=timing]');if(['cardDelay','nextTimeout'].includes(key)&&timing)timing.open=true;
  if(key==='ocrTest')return scope.querySelector('[data-ocr-test]') || scope.querySelector('.ocr-settings');
  return scope.querySelector(`#field-${CSS.escape(key)}-control`) || scope.querySelector(`#field-${CSS.escape(key)}`) || (key==='choose-model'?scope.querySelector('[data-action="configure-model"]'):null) || scope.querySelector(`[data-action="pick"][data-kind="${key}"]`) || scope.querySelector(`[data-action="${key}"]`) || scope.querySelector('.step-actions .next');
}
function syncFieldErrors({animate=false,locate=false}={}) {
  for(const [key,message] of fieldErrors){
    const target=errorTarget(key);if(!target)continue;
    // Reveal advanced connection settings before locating an invalid field.
    for(let parent=target.parentElement;parent && parent!==app;parent=parent.parentElement){
      if(parent.matches('details')){parent.open=true;detailStates.set(`${currentId}:${parent.dataset.detail}`,true);}
    }
    const host=target.closest('.field,.ai-row,.target-section,.model-test-row,.new-ai-row') || target.parentElement;
    const id=`field-error-${key}`;
    let alert=document.getElementById(id);
    if(!alert){
      alert=document.createElement('span');alert.id=id;alert.className='field-alert';alert.role='alert';alert.textContent=message;
      host.append(alert);
      if(animate)appear(alert,{duration:160,y:reducedMotion()?0:4});
    }
    target.setAttribute('aria-invalid','true');
    const descriptions=new Set((target.getAttribute('aria-describedby') || '').split(' ').filter(Boolean));descriptions.add(id);
    target.setAttribute('aria-describedby',[...descriptions].join(' '));
  }
  if(locate && fieldErrors.size){
    const target=errorTarget(fieldErrors.keys().next().value);
    target?.focus({preventScroll:true});
    (target?.closest('.field,.ai-row,.target-section,.model-test-row') || target)?.scrollIntoView({block:'center',behavior:reducedMotion()?'instant':'smooth'});
  }
}
function clearFieldError(key) {
  if(!fieldErrors.delete(key))return;
  const target=errorTarget(key),alert=document.getElementById(`field-error-${key}`);
  target?.removeAttribute('aria-invalid');
  const descriptions=(target?.getAttribute('aria-describedby') || '').split(' ').filter(v=>v && v!==alert?.id);
  if(descriptions.length)target?.setAttribute('aria-describedby',descriptions.join(' '));else target?.removeAttribute('aria-describedby');
  alert?.remove();
}
function showFieldErrors(error) {
  for(const key of [...fieldErrors.keys()])clearFieldError(key);
  for(const [key,message] of error.fieldErrors)fieldErrors.set(key,message);
  syncFieldErrors({animate:true,locate:true});
}
function canSkip(task) {
  return false;
}
async function changeWizardPage(change) {
  const reduceMotion=reducedMotion;
  if (reduceMotion()) { change(); scrollTaskTo(0); return; }
  const wasInert = app.inert;
  let outgoing, incoming;
  app.inert = true;pageFade=true;
  try {
    outgoing = app.animate([{opacity:1},{opacity:0}], {duration:120,easing:'cubic-bezier(.23, 1, .32, 1)',fill:'forwards'});
    await outgoing.finished;
    change();
    scrollTaskTo(0);
    incoming = app.animate([{opacity:0},{opacity:1}], {duration:reduceMotion()?0:160,easing:'cubic-bezier(.23, 1, .32, 1)',fill:'both'});
    outgoing.cancel();
    await incoming.finished;
  } finally {
    outgoing?.cancel(); incoming?.cancel(); app.inert = wasInert;pageFade=false;
  }
}
async function action(name, node) {
  if(name==='close-task')name='list';
  if(name==='choose-language'){
    const language=node.dataset.language==='en'?'en':'zh';
    await i18n.saveLanguage(language);
    i18n.localizeAll();
    await changeWizardPage(()=>{view='list';render();});
    await refresh(true);
    void maybeShowFirstRunTour();
    return;
  }
  if(name==='set-language'){
    const language=node.dataset.language==='en'?'en':'zh';
    if(language===i18n.getLanguage())return;
    await i18n.saveLanguage(language);
    i18n.localizeAll();
    render();
    return;
  }
  const id = node.dataset.id || currentId;
  if(name==='check-updates'){await checkWebsite(true);return;}
  if(name==='dismiss-update'){dismissedUpdate=websiteInfo.release?.version||'';await chrome.storage.local.set({dismissedUpdateVersion:dismissedUpdate});syncWebsiteInfo();return;}
  if(name==='dismiss-announcement'){
    const id=currentAnnouncement()?.id;
    if(id&&!dismissedAnnouncements.includes(id)){dismissedAnnouncements=[...dismissedAnnouncements,id].slice(-100);try{await chrome.storage.local.set({dismissedAnnouncements});}catch{}}
    hideAnnouncementBar();
    setTimeout(()=>{if(!busy)syncAnnouncementBar();},300);
    return;
  }
  if(name==='dismiss-announcement-popup'){document.querySelector('#announcement-dialog').close();return;}
  if(name==='view-update'){
    settingsReturn={view:'list',step:0,currentId:null,scroll:window.scrollY};settingsTab='about';currentId=null;edits={};
    await changeWizardPage(()=>{view='settings';render();});return;
  }
  if(name==='task-previous'||name==='task-next'){taskPage=Math.max(0,taskPage+(name==='task-next'?1:-1));render();scrollTaskTo(0);return;}
  if(name==='trash-previous'||name==='trash-next'){trashPage=Math.max(0,trashPage+(name==='trash-next'?1:-1));render();scrollTaskTo(0);return;}
  if(id&&state.tasks.find(t=>t.id===id)?.summaryOnly)state=await bridge({type:'STATE',compact:true,activeId:id,includeTrash:false,includeTabs:false});
  if(modelEditor&&node.closest('#model-edit-sheet'))return modelEditorAction(name,node);
  if(name==='settings-entry'||name==='open-settings'){
    const active=taskNow()&&running(taskNow());
    if(currentId&&!active)await save();settingsReturn={view,step,currentId,scroll:taskScroll()};sheet=null;
    if(taskNow()?.pendingPick)await bridge({type:'CANCEL_PICK',id});
    if(active){currentId=null;edits={};}
    settingsTab='models';await loadKeys(currentId);await changeWizardPage(()=>{view='settings';render();});return;
  }
  if(name==='settings-tab'){
    if(!settingsTabs.some(([tab])=>tab===node.dataset.tab)||settingsTab===node.dataset.tab)return;
    if(Object.keys(edits).length)await saveSettings();
    settingsTab=node.dataset.tab;if(settingsTab==='trash')await refresh(true);if(settingsTab==='storage')storageSettings=await bridge({type:'STORAGE_STATUS'});fieldErrors.clear();render();
    const tab=document.querySelector(`#settings-tab-${settingsTab}`);tab?.focus({preventScroll:true});
    appear(document.querySelector('#settings-panel'),{duration:160,y:0});return;
  }
  if(name==='developer-logs'){await bridge({type:'OPEN_RECORDS',developer:true});return;}
  if(name==='data-storage'){await bridge({type:'OPEN_STORAGE'});return;}
  if(name==='save-settings'){await saveSettings();return;}
  if(name==='toggle-review-sound'){
    reviewSound=node.checked;
    try{await chrome.storage.local.set({reviewSound});}catch{}
    // Turning the sound on with a paper already waiting should ring right away.
    if(reviewSound)void chrome.runtime.sendMessage({type:'RESUME_REVIEW_ALERT'}).catch(()=>{});
    return;
  }
  if(name==='leave-settings'){
    if(Object.keys(edits).length)await saveSettings();
    const back=settingsReturn||{view:'list',step:0,currentId:null,scroll:0};settingsReturn=null;
    await changeWizardPage(()=>{view=back.view;step=back.step;currentId=back.currentId;render();});scrollTaskTo(back.scroll);return;
  }
  if(name==='open-review-settings'){
    const task=taskNow();
    if(!task)return;
    if(!canEditSection(task,'scoring')){toast('请先暂停任务');return;}
    currentId=task.id;await save();sheet={section:'scoring'};fieldErrors.clear();render();
    document.querySelector('#config-sheet [data-field="reviewBelow"]')?.focus();
    return;
  }
  if(name==='open-sheet'||name==='settings'||name==='quick-edit'){
    if(name==='settings'){
      currentId=id;edits={};taskNameDraft=null;await loadKeys(id);
      const t=taskNow();if(!t.trial){step=savedWizardStep(t);view='wizard';render();return;}
      view='monitor';
    }
    if(!canEditSection(taskNow(),node.dataset.section||'3')){toast('请先暂停任务');return;}
    await save();sheet={section:node.dataset.section||'3'};fieldErrors.clear();render();return;
  }
  if(name==='sheet-switch'){clearTimeout(sheetSaveTimer);await save();sheet.section=node.dataset.section;fieldErrors.clear();render();return;}
  if(name==='close-sheet'||name==='sheet-confirm'){
    clearTimeout(sheetSaveTimer);const saved=await save();
    if(name==='sheet-confirm'){if(sheet.section==='runtime')validateRuntime(saved.config);else validateStep(saved,Number(sheet.section));}
    if(taskNow()?.pendingPick)await bridge({type:'CANCEL_PICK',id});
    sheet=null;fieldErrors.clear();document.querySelector('#config-sheet').close();await refresh(true);return;
  }
  if(name==='purge'){const archived=state.trash.find(t=>t.id===id);if(!await confirmDeletion(archived,false,true))return;await bridge({type:'PURGE_ARCHIVE',id});await refresh(true);return;}
  if(name==='empty-trash'){
    const ids=(state.trash||[]).map(t=>t.id);if(!ids.length||trashBusy||!await confirmEmptyTrash(ids.length))return;
    trashBusy=true;
    const busy=document.querySelector('[data-action=empty-trash]');
    if(busy){busy.disabled=true;busy.setAttribute('aria-busy','true');busy.textContent='正在清空…';}
    try{await bridge({type:'PURGE_TRASH',ids});toast('已清空回收站');}finally{trashBusy=false;await refresh(true);}return;
  }
  if(name==='show-runtime'){await bridge({type:'SHOW_EXECUTION',id,window:node.dataset.window||'chat'});return;}
  if(name==='task-menu'){openTaskMenu(node);return;}
  if(name==='edit-task-name'){
    const task=state.tasks.find(task=>task.id===id);if(!task)return;
    nameEdit={id,value:task.name,error:'',saving:false};render();focusTaskName(id);
    document.getElementById('task-name-'+id)?.select();return;
  }
  if(name==='copy-task'){
    if(id===currentId&&Object.keys(edits).length)await save();
    node.disabled=true;
    try{
      const copy=await bridge({type:'COPY_TASK',id});
      if(copy?.id){
        quickEdit=null;sheet=null;taskNameDraft=null;currentId=copy.id;edits={};fieldErrors.clear();
        const task=await loadTaskForOpening(copy.id),wizardStep=openingWizardStep(task);
        step=wizardStep??savedWizardStep(task);view=wizardStep===null?'monitor':'wizard';
        render();await bridge({type:'FOCUS_TAB',id:copy.id});markActiveTabTask(copy.id);await refresh(true);
      }else await refresh(true);
      toast('已复制任务和标签页');
    }
    finally{node.disabled=false;}return;
  }
  if(name==='edit-total'){
    const task=state.tasks.find(t=>t.id===id),{done,total}=taskProgress(task),input=document.querySelector('#task-total-input');
    editingTotalId=id;input.value=total??'';input.min=String(Math.max(1,done));input.removeAttribute('aria-invalid');
    document.querySelector('#task-total-error').hidden=true;document.querySelector('#task-total-hint').textContent=`已阅卷 ${done} 份，总份数不能小于已阅卷份数。${task.status==='running'?'阅卷中修改会立即生效，无需暂停。':''}`;
    document.querySelector('#task-total-dialog').showModal();input.focus();input.select();return;
  }
  if(name==='score-step'){
    const input=document.querySelector('#field-maxScore'),raw=input.valueAsNumber;
    const value=Number.isFinite(raw)?raw:0,delta=Number(node.dataset.direction);
    input.value=String(Math.max(.01,Number((value+delta).toFixed(8))));
    input.dispatchEvent(new Event('input',{bubbles:true}));return;
  }
  if(name==='quick-edit'){
    await save();
    quickEdit={section:node.dataset.section,returnStep:step,scroll:taskScroll()};
    await changeWizardPage(()=>{step=quickEdit.section==='runtime'?5:Number(quickEdit.section)||step;render();});return;
  }
  if(name==='save-return' || name==='return-trial'){
    if(taskNow()?.pendingPick)await bridge({type:'CANCEL_PICK',id});
    if(name==='save-return'){
      if(quickEdit.section==='runtime'){
        const errors=[],config=configNow();
        for(const [key,min,max,label] of [['cardDelay',1,60,'提交间隔'],['nextTimeout',5,1800,'等待超时']]){
          const value=Number(config[key]);
          if(!Number.isFinite(value) || value<min || value>max)errors.push([key,`${label}应为 ${min}～${max}`]);
        }
        if(errors.length)throw Object.assign(new Error(errors[0][1]),{fieldErrors:errors});
      }else if(step!==4)validateStep({config:configNow()});
      const task=await save();
      if(step===4 && quickEdit.section!=='runtime')validateStep(task);
    }else edits={};
    const back=quickEdit;quickEdit=null;
    await save(back.returnStep);
    await changeWizardPage(()=>{step=back.returnStep;render();});scrollTaskTo(back.scroll);return;
  }
  if (name === 'skip-questionnaire') {
    // Skipping keeps whatever is already saved; unfinished edits are dropped.
    if(taskNow()?.pendingPick)await bridge({type:'CANCEL_PICK',id});
    edits={};await save(6);
    await changeWizardPage(()=>{step=6;render();});scrollTaskTo(0);return;
  }
  if (name === 'open-demo') {
    const bindCurrent = Boolean(currentId)&&(view==='wizard'&&[0,1].includes(step)||sheet?.section==='1');
    if (bindCurrent) await save();
    await bridge({ type:'OPEN_DEMO', ...(bindCurrent ? {id:currentId} : {}) });
    edits = {};if(bindCurrent){sheet=null;view='wizard';step=0;}await refresh(true); return;
  }
  if (name === 'new') { quickEdit=null;sheet=null;taskNameDraft=null;currentId=null;step=0;view='disclaimer';edits={};await refresh(true);return; }
  if (name === 'accept-disclaimer') { await changeWizardPage(()=>{view='new';render();});return; }
  if (name === 'list') {
    const returningId=currentId;
    if (view === 'wizard' && taskNow() && !running(taskNow())) { await save(); if (taskNow()?.pendingPick) await bridge({ type:'CANCEL_PICK', id:currentId }); }
    quickEdit=null;sheet=null;view = 'list'; edits = {}; currentId = null;await refresh(true);
    (returningId?app.querySelector(`[data-task-id="${CSS.escape(returningId)}"] .task-title-link`):null)?.focus({preventScroll:true});
    if(!returningId)app.querySelector('[data-action="new"]')?.focus({preventScroll:true});return;
  }
  if (name === 'confirm-page') {
    let task = await bridge(currentId ? {type:'BIND_CURRENT',id:currentId} : {type:'NEW_TASK'});
    currentId=task.id;state.tasks=state.tasks.filter(t=>t.id!==task.id);state.tasks.unshift(task);
    edits={};await save(1);await changeWizardPage(()=>{step=1;view='wizard';render();});return;
  }
  if (name === 'open' && state.tasks.find(t=>t.id===id)?.tabClosed) return;
  if (name === 'open') {
    quickEdit=null;sheet=null;taskNameDraft=null;currentId=id;edits={};
    const task=await loadTaskForOpening(id),wizardStep=openingWizardStep(task);
    step=wizardStep??savedWizardStep(task);view=wizardStep===null?'monitor':'wizard';
    render();await bridge({type:'FOCUS_TAB',id});markActiveTabTask(id);await refresh(true);return;
  }
  if (name === 'focus') { const result=await bridge({ type:'FOCUS_TAB', id });if(result?.alreadyCurrent)toast('已在此标签页');markActiveTabTask(id);await refresh(true);return; }
  if(name==='restart'){
    clearTimeout(sheetSaveTimer);
    const task=await bridge({type:'PREPARE_RESTART',id});
    currentId=id;state.tasks=state.tasks.map(t=>t.id===id?task:t);edits={};quickEdit=null;sheet=null;taskNameDraft=null;fieldErrors.clear();
    await loadKeys(id);view='wizard';step=6;render();return;
  }
  if (name === 'next' || name === 'previous' || name === 'skip') {
    if (name === 'skip') {
      if (!canSkip(taskNow())) throw new Error('此步骤需要完成后继续');
      // Skip retains the saved/default values; it never persists unfinished edits.
      edits = {};
    }
    if (taskNow()?.pendingPick) await bridge({type:'CANCEL_PICK',id});
    const task = await save(); if (name === 'next') validateStep(task);
    const position=wizardOrder.indexOf(step);
    const nextStep=wizardOrder[Math.max(0,Math.min(wizardOrder.length-1,position+(name==='previous'?-1:1)))];
    await save(nextStep);
    await changeWizardPage(()=>{step=nextStep;render();});return;
  }
  if (name === 'pick') {
    const kind=node.dataset.kind;
    if ((localPick || taskNow()?.pendingPick) === kind) {await cancelActivePick();return;}
    const request=++pickRequest;
    localPick=kind;render();
    try {await save();if(request===pickRequest)await bridge({type:'PICK',id,kind});}
    catch(error) {await bridge({type:'CANCEL_PICK',id}).catch(()=>{});throw error;}
    finally {if(request===pickRequest)localPick=null;await refresh(true);}
    return;
  }
  if (name === 'remove-target') { await bridge({ type:'CLEAR_TARGET', id, kind:node.dataset.kind, index:Number(node.dataset.index) }); await refresh(true); return; }
  if (name === 'preview') {
    const dialog=document.querySelector('#image-dialog'),image=document.querySelector('#original-image'),status=document.querySelector('#image-preview-status');
    image.hidden=true;image.removeAttribute('src');status.hidden=false;status.textContent='正在读取原图…';
    dialog.showModal();
    try {
      const original=await bridge({type:'PREVIEW',id});
      if(!dialog.open)return;
      image.src=original.dataUrl;await image.decode();
      if(!dialog.open)return;
      image.hidden=false;status.hidden=true;
    }catch(error){if(dialog.open){status.hidden=false;status.textContent=error.message;}}
    return;
  }
  if(name==='new-model-profile'){
    fieldErrors.clear();modelEditor={id:null,config:{...DEFAULT_CONFIG,modelScope:'network',apiKey:''}};renderModelEditor();return;
  }
  if(name==='edit-model-profile'){
    clearTimeout(sheetSaveTimer);await save();
    const profile=await bridge({type:'READ_MODEL_PROFILE',profileId:node.dataset.profile});
    fieldErrors.clear();modelEditor={id:profile.id,config:{...DEFAULT_CONFIG,...profile}};renderModelEditor();return;
  }
  if(name==='use-model-profile') {
    const profileId=node.dataset.profile,ocr=Boolean(node.dataset.ocr);
    if(!ocr && node.getAttribute('aria-pressed')==='true'){
      edits.model='';edits.modelProfileId='';await save();await refresh(true);return;
    }
    selectingProfile={profile:profileId,ocr};render();
    try{
      await save();
      const saved=await bridge({type:'USE_MODEL_PROFILE',id,profileId,ocr});
      await loadKeys(saved.id);
      state.tasks=state.tasks.map(t=>t.id===saved.id?saved:t);edits={};if(!ocr)editingModels.delete(id);
    }finally{selectingProfile=null;render();}
    const selected=document.querySelector(`.saved-ai-choice[data-profile="${CSS.escape(profileId)}"]`);
    selected?.focus({preventScroll:true});
    const marker=selected?.querySelector('.model-choice-state');
    if(marker)appear(marker,{duration:180,scale:.96});
    if(!ocr)clearFieldError('choose-model');
    toast('已保存配置');return;
  }
  if(name==='delete-model-profile') {
    const profile=(state.modelProfiles || []).find(p=>p.id===node.dataset.profile);
    if(!profile){await refresh(true);return;}
    if(!await confirmModelDeletion(profile))return;
    clearTimeout(sheetSaveTimer);await save();
    await bridge({type:'DELETE_MODEL_PROFILE',profileId:node.dataset.profile});await refresh(true);return;
  }
  if (name === 'clear-key') {
    const ocr=node.dataset.ocr==='true',input=node.closest('.key-input')?.querySelector('input');
    if(input){input.value='';input.focus();node.hidden=true;}
    if(ocr){edits.clearOcrKey=true;edits.ocrApiKey='';}else{edits.clearKey=true;edits.apiKey='';}
    await save();await refresh(true);return;
  }
  if(name==='configure-model'){
    fieldErrors.clear();modelEditor={id:null,config:{...DEFAULT_CONFIG,modelScope:'network',apiKey:''}};renderModelEditor();return;
  }
  if(name==='show-model-list'){await save();editingModels.delete(id);await refresh(true);return;}
  if(name==='toggle-key'){
    const input=document.querySelector(node.dataset.ocr==='true'?'#field-ocrApiKey':'#field-apiKey'),show=input.type==='password',keyId=`${currentId}:${input.dataset.field}`;if(show)visibleKeys.add(keyId);else visibleKeys.delete(keyId);input.type=show?'text':'password';node.setAttribute('aria-pressed',String(show));node.setAttribute('aria-label',show?'隐藏 API Key':'显示 API Key');node.innerHTML=svg(show?'eye-off':'eye',16);return;
  }
  if(name==='paste-key'){
    try{const input=document.querySelector(node.dataset.ocr==='true'?'#field-ocrApiKey':'#field-apiKey');input.value=await navigator.clipboard.readText();input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));}catch{toast('请在 API Key 输入框中按 Ctrl+V 粘贴');}return;
  }
  if(name==='list-models'){await discover(Boolean(node.dataset.ocr));return;}
  if(name==='test'){
    const task=await save();validateStep({...task,keyTest:task.keyTest||{}},4);testStarted=Date.now();testingId=id;
    setTestDialogState('waiting');document.querySelector('#test-dialog-feed').innerHTML='<div class="test-bubble test-user"><p>hi</p></div><div class="test-bubble"><strong>AI</strong><p><i class="spinner"></i> 正在等待回复…</p></div>';
    document.querySelector('#test-dialog').showModal();
    try{await bridge({type:'TEST_KEY',id});await refresh(true);}catch(error){setTestDialogState('failure');document.querySelector('#test-dialog-feed').append(Object.assign(document.createElement('p'),{className:'chat-error',textContent:error.message}));}return;
  }
  if(name==='trial'){
    try{await save();await bridge({type:'TRIAL',id});await refresh(true);return;}
    catch(error){
      if(/连接测试/.test(error.message)){await openAiForRepair(error.message);return;}
      throw error;
    }
  }
  if (name === 'start') {
    const task=await save();
    for (const index of [1,4,3,5]) {
      try { validateStep(task,index); }
      catch(error) {
        if(index===4 && error.fieldErrors?.some(([key,text])=>key==='ocrTest' || /识别模型/.test(text))){await openAiForRepair(error.message,'ocr');return;}
        step=index;await save(index);render();throw error;
      }
    }
    validateStep(task,6);
    if(neverReviews(task.config)&&!await confirmNoReview())return;
    try { await bridge({ type:'START', id }); }
    catch(error) {
      if(/识别模型|连接测试/.test(error.message)){await openAiForRepair(error.message,/识别模型/.test(error.message)?'ocr':'scoring');return;}
      throw error;
    }
    view = 'monitor'; launchConfirmed = false; await refresh(true); return;
  }
  if (name === 'resume') {
    const t=state.tasks.find(t=>t.id===id);
    for(const index of [1,4,3,5,6]){
      try{validateStep(t,index);}
      catch(error){
        if(index===4 && error.fieldErrors?.some(([key,text])=>key==='ocrTest' || /识别模型/.test(text))){currentId=id;edits={};taskNameDraft=null;view='wizard';step=6;await loadKeys(id);render();await openAiForRepair(error.message,'ocr');return;}
        currentId=id;edits={};taskNameDraft=null;view='wizard';step=index;await loadKeys(id);await save(index);render();throw error;
      }
    }
    if(t?.status!=='paused'&&neverReviews(t?.config)&&!await confirmNoReview())return;
    try{await bridge({type:'START',id});}
    catch(error){
      if(/识别模型|连接测试/.test(error.message)){currentId=id;edits={};taskNameDraft=null;view='wizard';step=6;await loadKeys(id);render();await openAiForRepair(error.message,/识别模型/.test(error.message)?'ocr':'scoring');return;}
      throw error;
    }
    await refresh(true);return;
  }
  if(name==='continue-config'){
    const task=state.tasks.find(task=>task.id===id);
    if(!task||running(task)){toast('请先暂停任务');return;}
    currentId=id;edits={};taskNameDraft=null;quickEdit=null;sheet=null;fieldErrors.clear();
    const fresh=await loadTaskForOpening(id);
    // The task can change between rendering its card and clicking it.
    step=fresh.status==='trial'?5:fresh.status==='testing'?4:savedWizardStep(fresh);
    view=fresh.status==='running'?'monitor':'wizard';
    render();return;
  }
  if (name === 'pause' || name === 'finish') {
    if(name==='finish'&&!await confirmFinish(state.tasks.find(t=>t.id===id)))return;
    await bridge({ type:name === 'pause' ? 'PAUSE' : 'FINISH', id }); await refresh(true); return;
  }
  if (name === 'edit') { view = 'wizard'; step = 0; render(); return; }
  if (name === 'records') {
    await bridge({type:'OPEN_RECORDS',id});return;
  }
  if(name==='export'){await bridge({type:'OPEN_RECORDS',id});return;}

  if (name === 'delete') {
    const latest = await bridge({type:'STATE'});
    const task = latest.tasks.find(t => t.id === id);
    if (!task) { await refresh(true); return; }
    const force = running(task);
    if (!await confirmDeletion(task, force)) return;
    deletingId = id; render();
    try {
      try { await bridge({ type:'DELETE', id, force }); }
      catch (error) {
        if (force || !error.message.includes('是否强制终止')) throw error;
        if (!await confirmDeletion(task, true)) return;
        await bridge({type:'DELETE',id,force:true});
      }
      view = 'list'; currentId = null; edits = {};
      await refresh(true);
    } finally {
      deletingId = null; render();
    }
  }
  if (name === 'delete-all') {
    const targets=state.tasks.filter(task=>!running(task));
    if(targets.length<=3)return;
    if(!await confirmDeleteAll(targets.length))return;
    let removed=0,failed=0;
    for(const task of targets){
      try{await bridge({type:'DELETE',id:task.id});removed++;}
      catch{failed++;}
    }
    await refresh(true);
    toast(failed?`已删除 ${removed} 个任务，${failed} 个删除失败`:`已删除 ${removed} 个任务`);
    return;
  }
}
document.addEventListener('toggle',event=>{
  const node=event.target;
  if(!node.matches('details[data-detail]') || !node.isConnected)return;
  if(!node.dataset.closing)detailStates.set(`${currentId}:${node.dataset.detail}`,node.open);
  if(node.open)for(const area of node.querySelectorAll('textarea[data-autosize]'))autosize(area);
},true);
let layoutWidth=0;
new ResizeObserver(entries=>{
  const width=entries[0].contentRect.width;
  if(width===layoutWidth)return;layoutWidth=width;
  for(const area of app.querySelectorAll('textarea[data-autosize]'))autosize(area);
}).observe(app);
let composing=false;
document.addEventListener('compositionstart',()=>{composing=true;},true);
document.addEventListener('compositionend',event=>{
  composing=false;
  // The browser may skip the final input event after composition; sync the field once.
  const target=event.target;
  if(target?.dataset?.field&&!target.matches('[data-task-name]'))target.dispatchEvent(new Event('input',{bubbles:true}));
},true);
document.addEventListener('input', event => {
  if(event.target.matches('[data-task-name]')){
    if(nameEdit&&!nameEdit.saving){nameEdit.value=event.target.value;nameEdit.error='';event.target.removeAttribute('aria-invalid');const error=event.target.parentElement.querySelector('.field-alert');error.hidden=true;}
    return;
  }
  if(modelEditor&&event.target.closest('#model-edit-sheet')){
    const key=event.target.dataset.field;if(!key)return;
    clearFieldError(key);if(key==='customModel')clearFieldError('model');
    modelEditor.config[key==='customModel'?'model':key]=event.target.value;
    if(key==='apiKey')event.target.closest('.key-input')?.querySelector('[data-action="clear-key"]')?.toggleAttribute('hidden',!event.target.value);
    return;
  }
  if (event.target.id === 'launch-confirm') launchConfirmed = event.target.checked;
  // 先识别文字后请求阅卷 is a switch over the stored 'image' / 'ocr' values.
  if(event.target.matches('[data-ocr-mode]')){edits.gradingMode=event.target.checked?'ocr':'image';scheduleConfigSave();return;}
  const key = event.target.dataset.field;
  if(event.isComposing){if(event.target.matches('textarea[data-autosize]'))autosize(event.target);return;}
  if(key)clearFieldError(key);
  if(event.target.id==='launch-confirm')clearFieldError('launch-confirm');
  if(event.target.matches('textarea[data-autosize]'))autosize(event.target);
  if(key==='taskName'){taskNameDraft=event.target.value;return;}
  if (key) { edits[key] = event.target.type==='checkbox'?event.target.checked:['maxScore','cardDelay','nextTimeout'].includes(key) && event.target.value===''?'':['maxScore','rounds','requestTimeout','cardDelay','nextTimeout','retryTimes'].includes(key) ? Number(event.target.value) : event.target.value; }
  if(key==='customModel')edits.model=event.target.value;
  if(key==='ocrCustomModel')edits.ocrModel=event.target.value;
  if(key==='customModel'){
    const slot=document.querySelector('.model-test-slot');if(slot)slot.innerHTML=modelTestRow(taskNow(),configNow());
    clearFieldError('model');clearFieldError('choose-model');
  }
  if(key&&['provider','baseUrl','model','customModel','apiKey','gradingMode','ocrProvider','ocrBaseUrl','ocrModel','ocrCustomModel','ocrApiKey'].includes(key)){
    const footer=view==='wizard'&&step===4&&!sheet?document.querySelector('.step-actions'):null;
    if(footer)footer.innerHTML=primaryAction(taskNow());
    if(sheet?.section==='4'){
      const confirm=document.querySelector('.sheet-footer .button'),needsTest=!validConnection(taskNow());
      confirm.dataset.action=needsTest?'test':'sheet-confirm';confirm.textContent=needsTest?'测试连接':'确认';
    }
    const slot=document.querySelector('.model-test-slot');if(slot)slot.innerHTML=modelTestRow(taskNow(),configNow());
  }
  if(key==='apiKey'){edits.clearKey=!event.target.value.trim();event.target.closest('.key-input')?.querySelector('[data-action=clear-key]')?.toggleAttribute('hidden',!event.target.value);}
  if(key==='ocrApiKey'){edits.clearOcrKey=!event.target.value.trim();event.target.closest('.key-input')?.querySelector('[data-action=clear-key]')?.toggleAttribute('hidden',!event.target.value);}
  if(key)scheduleConfigSave();
});
document.addEventListener('change', event => {
  const key=event.target.dataset.field,value=event.target.value;
  if(modelEditor&&event.target.closest('#model-edit-sheet')){
    const c=modelEditor.config;
    if(key==='modelScope'||key==='provider'){
      const scope=key==='modelScope'?value:modelScope(c),provider=key==='modelScope'?(scope==='network'?'deepseek':'ollama'):value,p=PROVIDERS[provider];
      Object.assign(c,{modelScope:scope,provider,baseUrl:scope==='lan'?'':p.url,model:key==='modelScope'&&scope!=='network'?'':p.model,apiKey:''});
      renderModelEditor();if(scope==='local')void discoverProfileModels(true);
    }
    if(key==='model'){
      const k=connectionKey(c);discoveredModels.set(k,{...(discoveredModels.get(k)||{}),custom:value==='__custom__'});
      c.model=value==='__custom__'?'':value;
      c.baseUrl=resolveModelConfig(c).baseUrl;
      renderModelEditor();
    }
    if(['apiKey','baseUrl'].includes(key)&&c.baseUrl&&(c.apiKey||!requiresKey(c.provider)))void discoverProfileModels(true);
    return;
  }
  if(key==='modelScope' || key==='ocrModelScope'){
    const ocr=key==='ocrModelScope';
    const provider=value==='network'?'deepseek':'ollama',p=PROVIDERS[provider];
    Object.assign(edits,ocr?{ocrModelScope:value,ocrProvider:provider,ocrBaseUrl:value==='lan'?'':p.url,ocrModel:value==='network'?p.model:'',ocrApiKey:'',clearOcrKey:true}:{modelScope:value,provider,baseUrl:value==='lan'?'':p.url,model:value==='network'?p.model:'',apiKey:'',clearKey:true});render();if(value==='local')void discover(ocr,true);
  }
  if(key==='provider' || key==='ocrProvider'){
    const p=PROVIDERS[value],ocr=key==='ocrProvider',c=configNow(),scope=modelScope(ocr?ocrConfig(c):c);
    Object.assign(edits,ocr?{ocrProvider:value,ocrBaseUrl:scope==='lan'?'':p.url,ocrModel:p.model,ocrApiKey:'',clearOcrKey:true}:{provider:value,baseUrl:scope==='lan'?'':p.url,model:p.model,apiKey:'',clearKey:true});render();
    if(scope==='local')void discover(ocr,true);
  }
  if(key==='model' || key==='ocrModel'){
    const ocr=key==='ocrModel',c0=ocr?ocrConfig(configNow()):configNow(),cached=discoveredModels.get(connectionKey(c0));if(cached)cached.custom=value==='__custom__';if(value==='__custom__')edits[key]='';
    else{const c=ocr?ocrConfig(configNow()):configNow();edits[ocr?'ocrBaseUrl':'baseUrl']=resolveModelConfig(c).baseUrl;}
    if(value==='__custom__'){
      const c=ocr?ocrConfig(configNow()):configNow();discoveredModels.set(connectionKey(c),{...(discoveredModels.get(connectionKey(c))||{}),custom:true});
    }
    render();
  }
  if(['apiKey','ocrApiKey','baseUrl','ocrBaseUrl'].includes(key)){
    const ocr=key.startsWith('ocr'),c=ocr?ocrConfig(configNow()):configNow();
    if(c.baseUrl && (c.apiKey || c.hasKey || !requiresKey(c.provider)))void discover(ocr,true);
  }
  // 评分设置的联动项改完立刻显示/隐藏后续问题，不用刷新。
  if(['gradingMode','rounds','aggregation','reviewBelow','reviewPolicy','retryTimes'].includes(key))render();
  if(key)scheduleConfigSave();
});
const disclosureAnimations=new WeakMap();
document.addEventListener('click', async event => {
  hideRecordsTip();
  const selectTrigger=event.target.closest('[data-action="open-icon-select"]');
  if(selectTrigger){openIconSelect(selectTrigger);return;}
  const option=event.target.closest('[data-action="choose-icon-option"]');
  if(option){
    const menu=option.closest('.icon-select-options'),select=document.getElementById(menu.dataset.selectId),trigger=document.getElementById(`${select.id}-control`);
    menu.hidePopover();trigger.focus({preventScroll:true});
    if(select.value!==option.dataset.value){select.value=option.dataset.value;select.dispatchEvent(new Event('input',{bubbles:true}));select.dispatchEvent(new Event('change',{bubbles:true}));}
    document.getElementById(`${select.id}-control`)?.focus({preventScroll:true});
    return;
  }
  const summary=event.target.closest('details[data-detail] > summary');
  if(summary){
    event.preventDefault();const node=summary.parentElement;
    const open=!node.open||Boolean(node.dataset.closing),start=node.getBoundingClientRect().height;
    disclosureAnimations.get(node)?.cancel();delete node.dataset.closing;
    if(open)node.open=true;else node.dataset.closing='true';
    detailStates.set(`${currentId}:${node.dataset.detail}`,open);
    for(const area of node.querySelectorAll('textarea[data-autosize]'))autosize(area);
    if(reducedMotion()||event.detail===0){node.open=open;node.style.height='';node.style.overflow='';delete node.dataset.closing;return;}
    const end=open?node.scrollHeight:summary.getBoundingClientRect().height;
    node.style.overflow='hidden';
    const animation=node.animate([{height:start+'px',opacity:.88},{height:end+'px',opacity:1}],{duration:200,easing:'cubic-bezier(.23,1,.32,1)'});disclosureAnimations.set(node,animation);
    animation.finished.then(()=>{if(disclosureAnimations.get(node)!==animation)return;node.open=open;node.style.overflow='';delete node.dataset.closing;detailStates.set(`${currentId}:${node.dataset.detail}`,open);}).catch(()=>{});return;
  }
  const node = event.target.closest('[data-action]'); if (!node || busy) return;
  if(node.closest('#task-action-menu'))closeTaskMenu();
  busy = true;
  try { await action(node.dataset.action, node); } catch (error) { if(error.fieldErrors)showFieldErrors(error);else toast(error.message); }
  finally { busy = false; }
});
// Esc belongs to the active picker before it belongs to a containing dialog.
document.addEventListener('focusout',event=>{
  if(!event.target.matches('[data-task-name]'))return;
  queueMicrotask(()=>{
    // A live refresh restores focus onto the replacement input. Only an actual
    // user departure saves; detaching an old input must not submit a draft.
    if(!event.target.isConnected||document.activeElement?.matches('[data-task-name]'))return;
    void saveTaskName();
  });
});
document.addEventListener('keydown',event=>{
  if(!event.target.matches('[data-task-name]')||!['Enter','Escape'].includes(event.key)||event.isComposing)return;
  event.preventDefault();event.stopImmediatePropagation();
  if(event.key==='Enter')void saveTaskName();
  else if(!nameEdit?.saving){const id=nameEdit?.id;nameEdit=null;render();app.querySelector(`[data-action="edit-task-name"][data-id="${CSS.escape(id||'')}"]`)?.focus({preventScroll:true});}
},true);
const taskActionMenu=document.querySelector('#task-action-menu');
taskActionMenu.addEventListener('toggle',()=>{
  if(!taskActionMenu.matches(':popover-open'))closeTaskMenu();
});
taskActionMenu.addEventListener('keydown',event=>{
  const items=[...taskActionMenu.querySelectorAll('[role="menuitem"]:not(:disabled)')];
  if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
    event.preventDefault();const index=items.indexOf(document.activeElement);
    items[event.key==='Home'?0:event.key==='End'?items.length-1:(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length]?.focus();
  }else if(event.key==='Escape'){
    event.preventDefault();event.stopPropagation();const id=taskMenuId;closeTaskMenu();
    app.querySelector(`[data-action="task-menu"][data-id="${CSS.escape(id||'')}"]`)?.focus({preventScroll:true});
  }else if(event.key==='Tab')closeTaskMenu();
});
window.addEventListener('resize',syncTaskMenu);
// Scroll events do not bubble; capture catches the task sheet's inner scroller too.
window.addEventListener('scroll',syncTaskMenu,{passive:true,capture:true});
document.addEventListener('pointerdown',event=>{
  const trigger=event.target.closest?.('[data-action="task-menu"]');
  taskMenuPointerDown=trigger&&taskMenuId===trigger.dataset.id?trigger.dataset.id:null;
},true);
document.addEventListener('keydown',event=>{
  if(event.key!=='Escape'||(!localPick&&!taskNow()?.pendingPick&&!pickCancellation))return;
  event.preventDefault();event.stopImmediatePropagation();
  void cancelActivePick().catch(error=>toast(error.message));
},true);
document.addEventListener('keydown',event=>{
  const option=event.target.closest('.icon-select-options [role="option"]'),trigger=event.target.closest('.icon-select-trigger');
  if(option&&event.key==='Escape'){
    event.preventDefault();event.stopPropagation();const menu=option.closest('.icon-select-options');menu.hidePopover();document.getElementById(`${menu.dataset.selectId}-control`)?.focus();return;
  }
  if(trigger&&['ArrowDown','ArrowUp'].includes(event.key)){event.preventDefault();openIconSelect(trigger);return;}
  if(option&&['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
    event.preventDefault();const options=[...option.parentElement.querySelectorAll('[role="option"]')],i=options.indexOf(option);
    options[event.key==='Home'?0:event.key==='End'?options.length-1:(i+(event.key==='ArrowDown'?1:-1)+options.length)%options.length].focus();return;
  }
  const tab=event.target.closest('[role="tab"][data-tab]');
  if(!tab||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
  event.preventDefault();const index=settingsTabs.findIndex(([id])=>id===tab.dataset.tab);
  const next=event.key==='Home'?0:event.key==='End'?settingsTabs.length-1:(index+(event.key==='ArrowRight'?1:-1)+settingsTabs.length)%settingsTabs.length;
  document.querySelector(`#settings-tab-${settingsTabs[next][0]}`)?.click();
});
function cancelPickerForDialog(event){
  event.preventDefault();event.stopPropagation();
  if(!localPick&&!taskNow()?.pendingPick&&!pickCancellation)return false;
  void cancelActivePick().catch(error=>toast(error.message));return true;
}
document.querySelector('#config-sheet').addEventListener('cancel',event=>{if(cancelPickerForDialog(event))return;void action('close-sheet',{dataset:{}}).catch(error=>toast(error.message));});
document.querySelector('#task-sheet').addEventListener('cancel',event=>{if(cancelPickerForDialog(event))return;if(!busy)void action('close-task',{dataset:{}}).catch(error=>toast(error.message));});
document.querySelector('#model-edit-sheet').addEventListener('cancel',event=>{event.preventDefault();closeModelEditor();});
for(const dialog of document.querySelectorAll('.bottom-sheet')){
  let pressedOutside=false;
  const outside=event=>{
    const rect=dialog.getBoundingClientRect();
    return event.target===dialog&&(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom);
  };
  dialog.addEventListener('pointerdown',event=>{pressedOutside=event.isPrimary&&event.button===0&&outside(event);});
  dialog.addEventListener('pointercancel',()=>{pressedOutside=false;});
  dialog.addEventListener('close',()=>{pressedOutside=false;});
  dialog.addEventListener('click',async event=>{
    const dismiss=pressedOutside&&outside(event);pressedOutside=false;
    if(!dismiss||!dialog.open||busy)return;
    event.preventDefault();event.stopPropagation();busy=true;
    try{if(dialog.id==='task-sheet')await action('close-task',{dataset:{}});else if(dialog.id==='config-sheet')await action('close-sheet',{dataset:{}});else closeModelEditor();}
    catch(error){toast(error.message);}finally{busy=false;}
  });
}
document.querySelector('#task-total-cancel').addEventListener('click',()=>document.querySelector('#task-total-dialog').close());
document.querySelector('#task-total-form').addEventListener('submit',async event=>{
  event.preventDefault();const input=document.querySelector('#task-total-input'),error=document.querySelector('#task-total-error'),confirm=document.querySelector('#task-total-confirm');
  if(confirm.disabled)return;confirm.disabled=true;
  try{await bridge({type:'SET_TASK_TOTAL',id:editingTotalId,total:input.value});document.querySelector('#task-total-dialog').close();toast('已保存配置');await refresh(true);}
  catch(e){error.textContent=e.message;error.hidden=false;input.setAttribute('aria-invalid','true');input.focus();appear(error,{duration:160,y:4});}
  finally{confirm.disabled=false;}
});
function cancelTest(){const id=testingId;testingId=null;if(id)void bridge({type:'CANCEL_TEST',id}).then(()=>refresh(true)).catch(error=>toast(error.message));}
document.querySelector('#close-test-dialog').addEventListener('click',async()=>{
  const dialog=document.querySelector('#test-dialog');
  if(dialog.dataset.result!=='success'){cancelTest();dialog.close();return;}
  await finishConnectionTest();
});
document.querySelector('#test-dialog').addEventListener('cancel',cancelTest);
document.querySelector('#test-dialog').addEventListener('close',()=>{if(!document.querySelector('#test-dialog').open)cancelTest();});
document.querySelector('#close-dialog').addEventListener('click', () => document.querySelector('#dialog').close());
document.querySelector('#close-image-dialog').addEventListener('click',()=>document.querySelector('#image-dialog').close());
{
  let refreshTimer,fullRefresh=false;
  const pendingSummaries=new Map();
  chrome.storage.onChanged.addListener((changes, area) => {
    if(area!=='local')return;
    const keys=Object.keys(changes);
    const relevant=keys.some(key=>['taskIds','modelProfiles','advancedSettings'].includes(key)||key.startsWith('summary:')||
      (key==='task:'+currentId&&changes[key].oldValue?.updatedAt!==changes[key].newValue?.updatedAt));
    if(!relevant)return;
    if(view==='list'&&!currentId&&!refreshing&&keys.some(key=>key.startsWith('summary:'))&&
       !keys.some(key=>['taskIds','modelProfiles','advancedSettings'].includes(key))){
      for(const key of keys)if(key.startsWith('summary:')&&changes[key].newValue)pendingSummaries.set(key.slice(8),changes[key].newValue);
    }else fullRefresh=true;
    if(!refreshTimer)refreshTimer=setTimeout(()=>{
      refreshTimer=null;
      const useSummaries=!fullRefresh&&!refreshing&&view==='list'&&!currentId&&pendingSummaries.size>0;
      fullRefresh=false;
      if(useSummaries)state.tasks=state.tasks.map(task=>pendingSummaries.get(task.id)||task);
      pendingSummaries.clear();
      if(useSummaries){if(!document.activeElement?.matches('input,textarea,select'))render();}
      else void refresh();
    },250);
  });
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id === chrome.runtime.id && message.type === 'PAGE_CHANGED' && (view === 'new' || view === 'disclaimer' || view==='monitor' || (view === 'wizard' && step === 0))) void refresh(true);
    // 用户切到某个任务绑定的阅卷标签页时，只高亮任务列表里的这个任务，不自动打开或切换。
    if (sender.id === chrome.runtime.id && message.type === 'TASK_TAB_ACTIVATED') markActiveTabTask(message.id || null);
  });
}
const TOUR_KEY='tourDone';
let tourNode=null;
function tourTarget(){return document.querySelector('.section-row [data-action="new"]');}
function positionTour(){
  if(!tourNode)return;
  const target=tourTarget();
  if(!target){closeTour();return;}
  const r=target.getBoundingClientRect(),spot=tourNode.querySelector('.tour-spot'),tip=tourNode.querySelector('.tour-tip');
  Object.assign(spot.style,{left:r.left-8+'px',top:r.top-8+'px',width:r.width+16+'px',height:r.height+16+'px'});
  const width=Math.min(280,window.innerWidth-32);
  tip.style.width=width+'px';
  tip.style.left=Math.max(16,Math.min(r.left-8,window.innerWidth-width-16))+'px';
  tip.style.top=r.bottom+18+'px';
}
function closeTour(){
  if(!tourNode)return;
  const node=tourNode;tourNode=null;node.remove();
  window.removeEventListener('resize',positionTour);
  try{void chrome.storage.local.set({[TOUR_KEY]:true});}catch{}
}
// First run only: dim the page and leave 新建任务 lit, so the next step is obvious.
// The layer never takes pointer events, so the highlighted button still works.
function showFirstRunTour(){
  if(tourNode||view!=='list'||state.tasks.length||!tourTarget())return;
  const layer=document.createElement('div');
  layer.className='tour-layer';
  layer.innerHTML='<div class="tour-spot"></div><div class="tour-tip"><p>点击此处开始</p><button type="button" class="tour-close">关闭提示</button></div>';
  document.body.append(layer);
  tourNode=layer;positionTour();
  layer.querySelector('.tour-close').addEventListener('click',closeTour);
  tourTarget()?.addEventListener('click',closeTour,{once:true});
  window.addEventListener('resize',positionTour);
}
async function maybeShowFirstRunTour(){
  if(view!=='list'||state.tasks.length)return;
  try{if((await chrome.storage.local.get(TOUR_KEY))[TOUR_KEY])return;}catch{return;}
  showFirstRunTour();
}
// The alarm rings until someone looks at the paused paper. Both the first open
// and any later re-render on screen count, so it never rings at a teacher who is
// already reading the review.
// The alarm rings until someone looks at the paused paper. Both the first open
// and any later re-render on screen count, so it never rings at a teacher who is
// already reading the review. A new review of the same task is a new alarm.
let silencedReview='';
function silenceReview(){
  if(document.visibilityState!=='visible')return;
  const task=taskNow(),review=task?.review;
  if(!task)return;
  // 人工复核和任务暂停共用同一套提醒，看到对应任务详情后即停止响铃。
  const paused=task.status==='paused'&&Boolean(task.error);
  if(!review&&!paused)return;
  const stamp=`${task.id}:${review?.at||task.error||''}`;
  if(silencedReview===stamp)return;
  silencedReview=stamp;
  void chrome.runtime.sendMessage({type:'STOP_REVIEW_ALERT',id:task.id}).catch(()=>{});
}
document.addEventListener('visibilitychange',silenceReview);
// 阅卷记录按钮的提示只自动弹一次，提醒可以发给 AI 总结。
const RECORDS_TIP_KEY='recordsAiTipShown';
let recordsTipShown=true,recordsTipNode=null;
function hideRecordsTip(){
  if(!recordsTipNode)return;
  const node=recordsTipNode;recordsTipNode=null;node.remove();
}
function maybeShowRecordsTip(){
  if(recordsTipShown||recordsTipNode||view!=='list')return;
  const target=app.querySelector('.task-list [data-action="records"]');
  if(!target)return;
  const rect=target.getBoundingClientRect();
  if(!rect.width||rect.bottom<0||rect.top>window.innerHeight)return;
  recordsTipShown=true;
  try{void chrome.storage.local.set({[RECORDS_TIP_KEY]:true});}catch{}
  const tip=document.createElement('div');
  tip.className='records-ai-tip';tip.setAttribute('role','tooltip');tip.textContent='发给 AI 总结';
  document.body.append(tip);recordsTipNode=tip;
  const width=tip.offsetWidth,height=tip.offsetHeight;
  const below=rect.top-height-10<8;
  tip.classList.toggle('is-below',below);
  tip.style.left=Math.max(12,Math.min(rect.left+rect.width/2-width/2,window.innerWidth-width-12))+'px';
  tip.style.top=(below?rect.bottom+10:rect.top-height-10)+'px';
  requestAnimationFrame(()=>tip.classList.add('is-visible'));
  setTimeout(()=>{if(recordsTipNode===tip)hideRecordsTip();},6000);
  window.addEventListener('scroll',hideRecordsTip,{capture:true,once:true,passive:true});
}
const paint=render;
render=()=>{paint();silenceReview();maybeShowRecordsTip();};
i18n.observe(document.documentElement);
// 弹窗公告关闭（按钮、链接或 Esc）后记为已读，不再弹出。
document.querySelector('#announcement-dialog').addEventListener('close',()=>{
  const dialog=document.querySelector('#announcement-dialog'),id=dialog.dataset.id;
  if(id&&!dismissedAnnouncements.includes(id)){dismissedAnnouncements=[...dismissedAnnouncements,id].slice(-100);try{void chrome.storage.local.set({dismissedAnnouncements});}catch{}}
  dialog.dataset.id='';
});
try{recordsTipShown=Boolean((await chrome.storage.local.get(RECORDS_TIP_KEY))[RECORDS_TIP_KEY]);}catch{recordsTipShown=true;}
await refresh(true);
// 打开面板时先问一次当前激活的是哪个任务的阅卷标签页，用来在列表里高亮它。
void bridge({type:'ACTIVE_TASK_TAB'}).then(result=>{markActiveTabTask(result?.id||null);}).catch(()=>{});
// A notification or a badged icon says which paper to open; use it once.
try{
  const {pendingReviewTask}=await chrome.storage.local.get('pendingReviewTask');
  if(pendingReviewTask && state.tasks.some(t=>t.id===pendingReviewTask)){
    await chrome.storage.local.remove('pendingReviewTask');
    currentId=pendingReviewTask;step=savedWizardStep(taskNow());view='monitor';render();
  }
}catch{}
silenceReview();
await maybeShowFirstRunTour();
void initWebsiteInfo();

