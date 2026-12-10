import {abortable} from './async.js';
export async function readJSONResponse(response,signal,maxBytes=2*1024*1024){
  const tooLarge=()=>Object.assign(Error('模型响应超过 2 MiB，已停止读取，请检查模型服务'),{code:'RESPONSE_TOO_LARGE'});
  if(Number(response.headers?.get('content-length'))>maxBytes)throw tooLarge();
  if(!response.body?.getReader)return abortable(()=>response.json(),signal);
  const reader=response.body.getReader(),chunks=[];let size=0;
  try{
    while(true){const {done,value}=await abortable(()=>reader.read(),signal);if(done)break;size+=value.byteLength;if(size>maxBytes)throw tooLarge();chunks.push(value);}
    return JSON.parse(await new Blob(chunks).text());
  }catch(error){void reader.cancel().catch(()=>{});throw error;}
}
