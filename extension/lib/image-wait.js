// Poll lightweight page state while waiting; fetch original bytes only when the
// image changes or the bounded same-URL fallback is due. Never cache a grading
// image across fill/submit checks, and never waive the two-read stability check.
import {DEFAULT_CONFIG} from './core.js';

function permanentImageError(error){
 return /来源已变化|不受支持|不支持 canvas|暂不支持|超过.*(?:MiB|3200 万)|标签页.*关闭|离开原阅卷|旧版脚本/.test(error.message);
}
function retryDelay(failures){
 return Math.min(10000,1200*2**Math.min(4,failures-1));
}

// Only retry the read. The caller checks the returned identity before advancing
// to a fill or click, so retrying cannot replay any grading or submission.
export async function retryPageRead({read,signal,wait,report}){
 let failures=0;
 while(true){
  signal.throwIfAborted();
  try{return await read(failures);}
  catch(error){
   signal.throwIfAborted();
   if(permanentImageError(error))throw error;
   failures++;
   if(failures===1||failures%6===0)await report(error,failures);
   await wait(retryDelay(failures),signal);
  }
 }
}

export async function waitForStableImage({probe,read,seen,wait,report=async()=>{},signal,timeoutMs=DEFAULT_CONFIG.nextTimeout*1000,refreshMs=15000,now=Date.now}){
 const startedAt=now();let reads=0,polls=0,lastCheck=null,lastReason='',lastReport='',reportedAt=-Infinity,failures=0;
 const status=async(reason,message,extra={})=>{
  lastReason=message;
  const reportKey=reason;
  if(reportKey===lastReport&&now()-reportedAt<15000)return;
  lastReport=reportKey;reportedAt=now();
  await report({reason,message,startedAt,elapsedMs:now()-startedAt,reads,polls,...extra});
 };
 const original=async(retainData=true)=>{reads++;return read(retainData);};
 signal.throwIfAborted();
 await status('loading','正在读取下一份答题图片…');
 while(now()-startedAt<timeoutMs){
  signal.throwIfAborted();
  try{
   polls++;const info=await probe(),key=JSON.stringify([info.documentToken,info.imageVersion,info.width,info.height]);
   if(lastCheck?.key===key&&now()-lastCheck.at<refreshMs){
    await status('duplicate','当前图片与已处理答卷相同，等待平台换卷…',{imageHash:lastCheck.hash});
   }else{
    const first=await original(false);lastCheck=null;
    if(await seen(first.hash)){
     lastCheck={key,hash:first.hash,at:now()};
     await status('duplicate','当前图片与已处理答卷相同，等待平台换卷…',{imageHash:first.hash});
    }else{
     await status('confirming','正在核对新答题图片…',{imageHash:first.hash});
     await wait(650,signal);
     const second=await original();
     if(first.hash===second.hash&&first.documentToken===second.documentToken&&first.imageVersion===second.imageVersion){
      signal.throwIfAborted();
      await status('stable','答题图片已就绪',{imageHash:second.hash,documentToken:second.documentToken,imageVersion:second.imageVersion,bytes:second.bytes,mime:second.mime,width:second.width,height:second.height,firstReadMs:first.acquisitionMs,secondReadMs:second.acquisitionMs,firstImageHash:first.hash,secondImageHash:second.hash});
      return second;
     }
     await status('changing','图片内容仍在变化，等待加载完成…');
    }
   }
   failures=0;
  }catch(error){
   signal.throwIfAborted();
   if(permanentImageError(error))throw error;
   failures++;
   await status('read_error','正在等待答题图片，自动重试中…',{error:error.message,retries:failures});
   lastReason=error.message;
  }
  await wait(Math.min(failures?retryDelay(failures):1200,Math.max(0,timeoutMs-(now()-startedAt))),signal);
 }
 throw Error('等待下一份答题图片超时：'+lastReason);
}
