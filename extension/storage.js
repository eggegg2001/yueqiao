import {registerLocation} from './lib/data-location.js';
import './lib/i18n.js';
const i18n=globalThis.__yueI18n;
await i18n.loadLanguage();
i18n.observe(document.documentElement);
const $=s=>document.querySelector(s);
let busy=false,refreshing=false,messageTimer;
async function send(type,extra={}){const r=await chrome.runtime.sendMessage({type,...extra});if(!r.ok)throw Error(r.error);return r.data;}
function success(text){$('#message').textContent=text;$('#message').hidden=false;clearTimeout(messageTimer);messageTimer=setTimeout(()=>$('#message').hidden=true,1600);}
function error(e){$('#storage-error').textContent=e.message;$('#storage-error').hidden=false;}
async function refresh(){
  if(refreshing)return;refreshing=true;
  try{
    const status=await send('STORAGE_STATUS'),name=status.active?status.name:'浏览器本地储存';
    if($('#location-name').textContent!==name)$('#location-name').textContent=name;
    $('#location-name').title=name;
    const locked=busy||status.migration.running||status.activeTasks>0;
    $('#choose').disabled=locked;$('#choose').setAttribute('aria-busy',String(busy||status.migration.running));
    $('#choose').title=status.activeTasks?'请先暂停所有阅卷任务':status.migration.running?'正在整理数据':'';
  }catch(e){error(e);}finally{refreshing=false;}
}
async function operation(fn){busy=true;$('#choose').disabled=true;$('#storage-error').hidden=true;try{await fn();}catch(e){if(e.name!=='AbortError')error(e);}finally{busy=false;await refresh();}}
$('#choose').addEventListener('click',()=>{
  if(!window.showDirectoryPicker){error(Error('当前浏览器不支持选择文件夹，请使用新版 Chrome'));return;}
  // File System Access must start directly from the user's click.
  let picking;try{picking=showDirectoryPicker({id:'yueqiao-data',mode:'readwrite'});}catch(e){error(e);return;}
  void operation(async()=>{const handle=await picking,rootId=await registerLocation(handle);await send('STORAGE_SET',{rootId});success('已更新储存位置');});
});
await refresh();setInterval(refresh,1500);
