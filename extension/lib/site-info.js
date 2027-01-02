import {readJSONResponse} from './read-json.js';
import {abortable} from './async.js';

const WEBSITE_BASE='https://hwrite.cn/yq/';
const WEBSITE_FEEDS={release:WEBSITE_BASE+'updates/latest.json',announcements:WEBSITE_BASE+'api/announcements'};
const CACHE_KEY='websiteInfoV3',INTERVAL=15*60*1000;
const text=(value,max)=>typeof value==='string'?value.trim().slice(0,max):'';
function validVersion(value){return typeof value==='string'&&/^\d{1,5}(?:\.\d{1,5}){0,3}$/.test(value)&&value.split('.').every(part=>Number(part)<=65535);}
function newerVersion(candidate,current){
  if(!validVersion(candidate)||!validVersion(current))return false;
  const a=candidate.split('.').map(Number),b=current.split('.').map(Number);
  for(let i=0;i<4;i++){if((a[i]||0)!==(b[i]||0))return (a[i]||0)>(b[i]||0);}
  return false;
}
function siteLink(value){
  if(typeof value!=='string'||!value.trim()||value.length>2048)return '';
  try{
    const url=new URL(value,WEBSITE_BASE),base=new URL(WEBSITE_BASE);
    if(url.protocol!=='https:'||url.origin!==base.origin||!url.pathname.startsWith(base.pathname)||url.username||url.password)return '';
    return url.href;
  }catch{return '';}
}
function announcementLink(value){
  if(typeof value!=='string'||!value.trim()||value.length>2048)return '';
  try{
    const url=new URL(value);
    if((url.protocol!=='https:'&&url.protocol!=='http:')||!url.hostname||url.username||url.password)return '';
    return url.href;
  }catch{return '';}
}
function parseRelease(value){
  if(!value||value.schemaVersion!==1||!validVersion(value.version))throw Error('版本信息格式无效');
  const downloadUrl=siteLink(value.downloadUrl);
  if(!downloadUrl)throw Error('下载地址无效');
  return {version:value.version,downloadUrl,publishedAt:text(value.publishedAt,40),notes:text(value.notes,6000)};
}
// 后台只维护一条公告。内容为空表示没有公告。已读记录用公告 id：后台每次保存都会生成新 id，所以内容相同也能再推送一次；
// 旧数据没有 id 时退回按内容算 key。
function announcementKey(content,type,url,buttonText){
  const source=[content,type,url,buttonText].join('\n');let hash=2166136261;
  for(let i=0;i<source.length;i++){hash^=source.charCodeAt(i);hash=Math.imul(hash,16777619);}
  return 'a'+(hash>>>0).toString(36);
}
function parseAnnouncements(value){
  if(!value||value.schemaVersion!==1)throw Error('公告格式无效');
  let id,content,type,url,buttonText;
  if(Array.isArray(value.items)){
    // 旧版 items 数组格式，仅在后台切换期间兼容。
    const item=value.items.find(entry=>entry&&(text(entry.title,160)||text(entry.body,6000)));
    id=item?.id;
    content=item?[text(item.title,160),text(item.body,6000)].filter(Boolean).join('\n'):'';
    type=item?.type;url=item?.url;buttonText=item?.buttonText;
  }else{
    if(typeof value.content!=='string')throw Error('公告内容无效');
    id=value.id;content=text(value.content,6000);type=value.type;url=value.url;buttonText=value.buttonText;
  }
  if(url&&!announcementLink(url))throw Error('公告链接无效');
  if(!content)return [];
  const link=announcementLink(url),kind=type==='popup'?'popup':'bar',label=text(buttonText,40),announcementId=text(id,100);
  return [{key:announcementId||announcementKey(content,kind,link,label),id:announcementId,content,type:kind,url:link,buttonText:label}];
}

export function createWebsiteClient({storage,fetcher=fetch,now=()=>Date.now(),version}){
  let pending=null;
  const present=cache=>{
    const data={...cache};
    data.announcements=Array.isArray(data.announcements)?data.announcements:[];
    return {...data,currentVersion:version,hasUpdate:newerVersion(data.release?.version,version)};
  };
  async function status(){return present((await storage.get(CACHE_KEY))[CACHE_KEY]||{});}
  async function getFeed(kind){
    const signal=AbortSignal.timeout(8000);
    const response=await abortable(()=>fetcher(WEBSITE_FEEDS[kind],{signal,credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer',redirect:'error'}),signal);
    if(!response.ok)throw Error(`HTTP ${response.status}`);
    return readJSONResponse(response,signal,64*1024);
  }
  function check({force=false}={}){
    if(pending)return pending;
    pending=(async()=>{
      const cache=(await storage.get(CACHE_KEY))[CACHE_KEY]||{};
      if(!force&&cache.lastAttempt&&now()-cache.lastAttempt<INTERVAL)return present(cache);
      const results=await Promise.allSettled([
        getFeed('release').then(parseRelease),
        getFeed('announcements').then(parseAnnouncements)
      ]);
      const next={...cache,lastAttempt:now(),releaseError:'',announcementsError:''};
      for(const [index,kind] of ['release','announcements'].entries()){
        const result=results[index];
        if(result.status==='fulfilled'){next[kind]=result.value;next[kind+'CheckedAt']=now();}
        else next[kind+'Error']=kind==='release'?'暂时无法检查更新，请稍后重试。':'公告暂时无法获取。';
      }
      await storage.set({[CACHE_KEY]:next});return present(next);
    })().finally(()=>{pending=null;});
    return pending;
  }
  return {status,check};
}
