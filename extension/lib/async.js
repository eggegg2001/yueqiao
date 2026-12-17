// Bound even message channels and response readers that do not honor AbortSignal.
export function abortable(operation,signal) {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const finish=(callback,value)=>{signal.removeEventListener('abort',cancel);callback(value);};
    const cancel=()=>finish(reject,signal.reason);
    signal.addEventListener('abort',cancel,{once:true});
    Promise.resolve().then(()=>{signal.throwIfAborted();return operation();}).then(value=>finish(resolve,value),error=>finish(reject,error));
  });
}

// Only reads may be replayed after a lost reply. A queued DOM write can still
// reach the page later, so every delivery also carries a wall-clock deadline.
export async function pageCommand({message,send,reconnect,signal,timeoutMs=20000,onRetry=()=>{},operationId=crypto.randomUUID()}) {
  const reads=new Set(['PING','IMAGE_INFO','IMAGE_STATE','READ_IMAGE','CHECK_DOM','CHECK_SCORE','QUESTION_INFO','QUESTION_TEXT']);
  for(let attempt=0;attempt<2;attempt++){
    signal?.throwIfAborted();
    const timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(new DOMException('Page response timeout','TimeoutError')),timeoutMs);
    const bounded=signal?AbortSignal.any([signal,timeout.signal]):timeout.signal;
    const expiresAt=Date.now()+timeoutMs;
    try{
      if(attempt)await abortable(reconnect,bounded);
      return await abortable(()=>send({...message,operationId,expiresAt}),bounded);
    }catch(error){
      if(signal?.aborted)throw signal.reason;
      const timedOut=timeout.signal.aborted;
      if(message.type==='CLICK_SUBMIT')throw Object.assign(new Error('提交指令的回执丢失，状态不确定；已暂停，请人工核对，扩展不会重发点击'),{code:'SUBMIT_UNCERTAIN',cause:error});
      // A missing receiver means the command was never delivered. Other write
      // failures are uncertain and must not repeat input/change events.
      const notDelivered=/Receiving end does not exist|Could not establish connection/i.test(error.message||'');
      if(!attempt&&(reads.has(message.type)||(message.type==='FILL_SCORE'&&notDelivered))){
        await onRetry({operationId,type:message.type,timedOut,reason:error.message});
        continue;
      }
      if(timedOut)throw Object.assign(new Error(message.type==='FILL_SCORE'?'填分回执超时，任务已暂停，未点击提交。请核对页面分数后继续。':'阅卷页面暂时未响应，自动重连后仍超时，任务已暂停。请检查页面是否仍在加载。'),{code:'PAGE_RESPONSE_TIMEOUT',cause:error});
      throw error;
    }finally{clearTimeout(timer);}
  }
}
export function createLimiter(limit){
  let active=0;const pending=[];
  const drain=()=>{while(active<limit&&pending.length){const entry=pending.shift();entry.signal.removeEventListener('abort',entry.cancel);if(entry.signal.aborted){entry.reject(entry.signal.reason);continue;}active++;entry.resolve();}};
  return {async run(signal,operation){
    signal.throwIfAborted();
    await new Promise((resolve,reject)=>{const entry={signal,resolve,reject};entry.cancel=()=>{const index=pending.indexOf(entry);if(index>=0){pending.splice(index,1);reject(signal.reason);}};signal.addEventListener('abort',entry.cancel,{once:true});pending.push(entry);drain();});
    try{signal.throwIfAborted();return await operation();}finally{active--;drain();}
  }};
}
