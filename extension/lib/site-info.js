import {readJSONResponse} from './read-json.js';
import {abortable} from './async.js';

const WEBSITE_BASE='https://hwrite.cn/yq/';
const WEBSITE_FEEDS={release:WEBSITE_BASE+'updates/latest.json',announcements:WEBSITE_BASE+'api/announcements'};
const CACHE_KEY='websiteInfoV2',INTERVAL=15*60*1000;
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
function parseAnnouncements(value,now=Date.now()){
  if(!value||value.schemaVersion!==1||!Array.isArray(value.items)||value.items.length>50)throw Error('公告格式无效');
  const ids=new Set();
  return value.items.map(item=>{
    if(!item||!text(item.id,100)||!text(item.title,160)||!text(item.body,6000)||ids.has(text(item.id,100)))throw Error('公告内容无效');
    ids.add(text(item.id,100));
    const publishedAt=text(item.publishedAt,40),expiresAt=text(item.expiresAt,40);
    if((publishedAt&&!Number.isFinite(Date.parse(publishedAt)))||(expiresAt&&!Number.isFinite(Date.parse(expiresAt))))throw Error('公告时间无效');
    if(item.url&&!announcementLink(item.url))throw Error('公告链接无效');
    return {id:text(item.id,100),title:text(item.title,160),body:text(item.body,6000),type:item.type==='popup'?'popup':'bar',publishedAt,expiresAt,url:announcementLink(item.url),buttonText:text(item.buttonText,40)};
  }).filter(item=>(!item.publishedAt||Date.parse(item.publishedAt)<=now)&&(!item.expiresAt||Date.parse(item.expiresAt)>now))
    .sort((a,b)=>(Date.parse(b.publishedAt)||0)-(Date.parse(a.publishedAt)||0)).slice(0,20);
}

export function createWebsiteClient({storage,fetcher=fetch,now=()=>Date.now(),version}){
  let pending=null;
  const present=cache=>{
    const data={...cache};
    data.announcements=(data.announcements||[]).filter(item=>(!item.publishedAt||Date.parse(item.publishedAt)<=now())&&(!item.expiresAt||Date.parse(item.expiresAt)>now()));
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
        getFeed('announcements').then(value=>parseAnnouncements(value,now()))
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
