import { DEFAULT_CONFIG, apiUrl, modelListUrls, buildPrompt, buildOcrPrompt, jsonObjects, parseResult, aggregateResults, validateModelSettings, ManualReviewError, neverReviews, retryAttempts } from './core.js';
import { resolveModelConfig, ocrConfig } from './models.js';
import {abortable} from './async.js';
import {readJSONResponse} from './read-json.js';
import './i18n.js';
const tr=(text,vars)=>globalThis.__yueI18n?globalThis.__yueI18n.t(text,vars):(vars?text.replace(/\{(\w+)\}/g,(m,k)=>k in vars?String(vars[k]):m):text);

async function httpError(response,config,signal,action='模型接口',purpose='chat') {
  const status=response.status;
  let serviceCode='';
  // Read only a bounded machine code. Provider messages may echo credentials,
  // prompts or student answers and must never enter the task/developer logs.
  if(status!==402 && (response.body?.getReader || typeof response.json==='function')){
    try{
      const data=await readJSONResponse(response,AbortSignal.any([signal,AbortSignal.timeout(1500)]),16*1024),code=data?.error?.code;
      if(typeof code==='string' && /^[A-Za-z][A-Za-z0-9_.-]{0,95}$/.test(code) && !/sk-|Bearer/i.test(code) && (!config.apiKey || !code.includes(config.apiKey)))serviceCode=code;
    }catch{}
  }
  signal.throwIfAborted();
  const hint=status===402
    ? '账户余额不足或需要付费。请前往当前模型服务商平台检查余额并预充值，到账后重试。'
    : status===401 || status===403 ? '请检查 Key 与访问权限。'
    : status===429 ? '请求过于频繁或额度不足，请稍后再试。'
    : status===404 ? '请检查 API 访问地址、模型 ID 或接入点 ID。'
    : status===400 ? '请求格式或参数不被支持，请确认访问地址与接口格式一致。'
    : '请检查模型 ID、图片支持与服务状态。';
  const doubao=config.provider==='doubao'&&status!==402?' 豆包请核对火山方舟的 API Key、地域及已开通模型，也可填写控制台提供的 ep- 接入点 ID。':'';
  const safe=value=>String(value).split(config.apiKey||'\u0000').join('***');
  const text=tr('{action}返回 HTTP {status}{codeSuffix}。{hint}{doubao}\n请求地址：{url}\n模型：{model}',{action:tr(action),status,codeSuffix:serviceCode?`（${serviceCode}）`:'',hint:tr(hint),doubao:tr(doubao),url:safe(apiUrl(config,purpose)),model:safe(config.model)});
  return Object.assign(new Error(text),{code:'MODEL_HTTP_ERROR',status,serviceCode});
}

export async function request(config, image, prompt, signal, options = {}) {
  const startedAt=performance.now();
  config=resolveModelConfig(config);
  const native = config.provider === 'ollama';
  const responses=!native && new URL(apiUrl(config)).pathname.endsWith('/responses');
  const content = image ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: image.dataUrl } }] : prompt;
  const body = native
    ? { model: config.model, stream: false, messages: [{ role: 'user', content: prompt, ...(image ? { images: [image.dataUrl.split(',')[1]] } : {}) }] }
    : responses?{model:config.model,stream:false,input:[{role:'user',content:image?[{type:'input_text',text:prompt},{type:'input_image',image_url:image.dataUrl}]:prompt}],store:false}
    : { model: config.model, stream: false, messages: [{ role: 'user', content }] };
  if(options.system){if(responses)body.instructions=options.system;else body.messages.unshift({role:'system',content:options.system});}
  if(options.maxTokens){if(native)body.options={num_predict:options.maxTokens};else body[responses?'max_output_tokens':'max_tokens']=options.maxTokens;}
  // Ark Responses defaults to thinking. A 64-token greeting test must not
  // exhaust its output budget on reasoning before it can answer the greeting.
  if(responses && config.provider==='doubao' && options.connectionTest)body.thinking={type:'disabled'};
  const timeout = AbortSignal.timeout(Number(config.requestTimeout || 240) * 1000);
  const combined = AbortSignal.any([signal, timeout]);
  let response,data;
  try {
    response = await abortable(()=>fetch(apiUrl(config), { method: 'POST', signal: combined, credentials: 'omit',
      headers: { 'Content-Type': 'application/json', ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey.trim()}` } : {}) }, body: JSON.stringify(body) }),combined);
    if(!response.ok)throw await httpError(response,config,combined);
    if(response.ok){
      try{data=await readJSONResponse(response,combined);}
      catch(error){if(combined.aborted||error.code==='RESPONSE_TOO_LARGE')throw error;throw new Error('模型接口未返回有效 JSON，请检查服务地址和接口格式');}
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (timeout.aborted) throw new Error(`模型请求超过 ${config.requestTimeout} 秒，请暂停后重试或调整超时`);
    if(error.code==='MODEL_HTTP_ERROR'||error.code==='RESPONSE_TOO_LARGE'||error.message==='模型接口未返回有效 JSON，请检查服务地址和接口格式')throw error;
    throw new Error('无法连接模型服务，请检查 API 地址、网络和服务是否允许扩展访问');
  }
  if(responses && ['incomplete','failed','cancelled','queued','in_progress'].includes(data.status))throw new Error(data.status==='incomplete'?'模型回复未完成，可能达到输出限制；未采用不完整结果。':'Responses 接口未返回已完成的回复，请检查服务状态。');
  let text = native ? data.message?.content : responses ? (typeof data.output_text==='string'?data.output_text:(Array.isArray(data.output)?data.output:[]).filter(item=>item.type==='message'&&item.role==='assistant').flatMap(item=>Array.isArray(item.content)?item.content:[]).filter(part=>part.type==='output_text').map(part=>part.text||'').join('')) : data.choices?.[0]?.message?.content;
  if (Array.isArray(text)) text = text.map(part => part.text || '').join('');
  if (typeof text !== 'string' || !text.trim()) throw new Error('模型接口没有返回可读取的回答');
  return { text, httpStatus:response.status, elapsedMs:Math.round(performance.now()-startedAt), usage: data.usage || (native ? { prompt_tokens: data.prompt_eval_count, completion_tokens: data.eval_count } : null) };
}

export async function grade(config, image, signal, onRound = () => {}, onResponse = () => {}) {
  config={...DEFAULT_CONFIG,...config};
  validateModelSettings(config,true);
  let studentText=null;
  const exchange=async(round,prompt,meta)=>{
    signal.throwIfAborted();
    await onRound(round,prompt,meta);
    const response=await request(meta.config,meta.image,prompt,signal);
    signal.throwIfAborted();
    await onResponse(round,response,meta);
    return response;
  };
  if(config.gradingMode==='ocr') {
    const response=await exchange(0,buildOcrPrompt(),{stage:'ocr',config:ocrConfig(config),image});
    const value=jsonObjects(response.text).filter(v=>v && ('student_answer' in v || 'needs_review' in v)).at(-1);
    if(value?.needs_review===true && !neverReviews(config)) throw new ManualReviewError(value.feedback || '无法可靠识别学生作答',{reason:String(value.feedback||'').slice(0,2000),scores:[],confidence:null,student_answer:typeof value.student_answer==='string'?value.student_answer.slice(0,20000):''});
    if(!value || typeof value.student_answer!=='string' || typeof value.needs_review!=='boolean' || typeof value.feedback!=='string' || !value.feedback.trim()) throw new Error('识别模型未返回有效的学生作答 JSON');
    studentText=value.student_answer;
  }
  const scoringImage=config.gradingMode==='ocr'?null:image;
  const checkTranscript=result=>{
    if(studentText!==null && result.student_answer!==studentText) throw new Error('评分模型改写了 OCR 原文，已停止，请核对识别内容');
    return result;
  };
  // Round numbers keep increasing across retries so the panel and the tool log
  // show "第 N 轮" for every extra request, exactly like an extra configured round.
  let round=0;
  const scoreOnce=async()=>{
    round++;
    const response=await exchange(round,buildPrompt(config,round,studentText),{stage:'grading',config,image:scoringImage});
    return {...checkTranscript(parseResult(response.text,config)),usage:response.usage};
  };
  const withText=result=>studentText!==null?{...result,ocrText:studentText}:result;
  const results = [];
  for (let index = 0; index < Number(config.rounds); index++) results.push(await scoreOnce());
  const final={...aggregateResults(results,config),...(studentText!==null?{ocrText:studentText}:{})};
  // Only the teacher's own confidence floor is filtered by reviewPolicy. A model
  // that answered needs_review stopped inside parseResult when manual review is
  // enabled by the scoring settings; otherwise its answer is used as returned.
  const floor=Number(config.reviewBelow||0);
  if(!(floor>0) || !(final.confidence<floor)) return final;
  const percent=value=>`${Math.round(Number(value)*100)}%`;
  const lowDetail=(value,reason)=>({reason,scores:value.scores,confidence:value.confidence,student_answer:value.student_answer||'',feedback:value.feedback||'',threshold:floor});
  const lowReason=value=>tr('模型自报置信度 {confidence}，低于你设定的 {threshold}，未填分。',{confidence:percent(value.confidence),threshold:percent(floor)});
  const policy=config.reviewPolicy||'review';
  if(policy==='trust') return final;
  if(policy!=='retry') throw new ManualReviewError(lowReason(final),lowDetail(final,lowReason(final)));
  // 'retry': ask the model again; the first answer always joins the aggregation.
  const retries=retryAttempts(config),combined=[final];
  for(let index=0;index<retries;index++){
    signal.throwIfAborted();
    combined.push(await scoreOnce());
  }
  const answer=combined[0].student_answer;
  // 多轮合分只看每轮的分数和置信度。同一张图片多识别几次，文字略有出入是正常的，
  // 不做一致性校验；记录里取第一轮的文字，各轮原文保留在 rounds 里。
  const aggregation=config.retryAggregation||'modeReview';
  const totalOf=result=>result.scores.reduce((sum,value)=>sum+value,0);
  const rounds=combined.map((item,index)=>({round:index+1,scores:item.scores,confidence:item.confidence,student_answer:item.student_answer||''}));
  const retryDetail=reason=>({reason,scores:combined.at(-1).scores,confidence:final.confidence,student_answer:answer,
    feedback:combined.map(item=>item.feedback).join('\n\n'),threshold:floor,attempts:combined.length,rounds});
  if(aggregation==='review'){
    const totals=combined.map(totalOf);
    const highest=Math.max(...totals),lowest=Math.min(...totals),span=Number(config.maxScore||0)*.5;
    if(highest-lowest>span+1e-8){
      const round2=value=>Number(Number(value).toFixed(2));
      const reason=tr('多轮评分分差过大：最高 {high} 分、最低 {low} 分，超过满分的 50%（{span} 分），未填分。',{high:round2(highest),low:round2(lowest),span:round2(span)});
      throw new ManualReviewError(reason,retryDetail(reason));
    }
  }
  if(aggregation==='modeReview'){
    // 每个分数框都要有唯一众数；任何一框并列都不猜，交给老师。
    const tied=combined[0].scores.some((_,index)=>{
      const counts=new Map();
      for(const item of combined)counts.set(item.scores[index],(counts.get(item.scores[index])||0)+1);
      const most=Math.max(...counts.values());
      return [...counts.values()].filter(count=>count===most).length!==1;
    });
    if(tied){
      const reason=tr('多轮评分没有唯一众数，已尝试 {count} 次，未填分。',{count:combined.length});
      throw new ManualReviewError(reason,retryDetail(reason));
    }
  }
  // 'review' already checked the spread; when it passes, average like before.
  // 'modeReview' only gets here when every box has a unique mode, so it uses mode.
  const effective=aggregation==='review'?'average':aggregation==='modeReview'?'mode':aggregation;
  const result=withText(aggregateResults(combined,{...config,aggregation:effective}));
  // 再次尝试的合分结果就是最终结果；重试后置信度仍然偏低不再单独转人工复核。
  return aggregation==='modeReview'?{...result,aggregation:'modeReview'}:result;
}

export async function listModels(config,signal=new AbortController().signal) {
  const combined=AbortSignal.any([signal,AbortSignal.timeout(Number(config.requestTimeout||240)*1000)]);
  const headers=config.apiKey?{Authorization:`Bearer ${config.apiKey.trim()}`}:{},urls=modelListUrls(config);
  let firstError;
  for(let index=0;index<urls.length;index++){
    const last=index===urls.length-1;
    let response;
    try{response=await abortable(()=>fetch(urls[index],{credentials:'omit',signal:combined,headers}),combined);}
    catch(error){if(combined.aborted)throw error;firstError ||= error;break;}
    if(!response.ok){
      const error=await httpError(response,config,combined,'读取模型列表失败，服务商接口','models');
      // A bare host may only expose the versioned path; try it before giving up.
      if(response.status===404&&!last){firstError ||= error;continue;}
      throw error;
    }
    const notJSON=Error('该地址返回的不是 JSON，可能填成了网页地址或缺少 /v1。');
    let data;
    try{data=await readJSONResponse(response,combined);}
    catch(error){if(combined.aborted)throw error;if(!last){firstError ||= notJSON;continue;}throw notJSON;}
    const values=config.provider==='ollama'?data.models?.map(m=>m.name||m.model):data.data?.map(m=>m.id);
    if(!Array.isArray(values)) throw new Error('服务没有返回兼容的模型列表，请手动填写模型 ID');
    return [...new Set(values.filter(v=>typeof v==='string'&&v.trim()).map(v=>v.slice(0,2000)))].slice(0,500);
  }
  throw firstError || new Error('无法读取模型列表，请检查访问地址');
}

// A connection test is the one place where retrying costs nothing: nothing has
// been filled or submitted, and a just-started backend, a cold proxy or a
// half-loaded tunnel routinely fails the first request. Every failure is retried,
// including 401/402/404 (a service that is still booting answers those too), and
// only the last attempt's error is reported.
const CONNECTION_ATTEMPTS=5;
// One attempt gets a generous timeout, wider than a grading request's reminder.
const CONNECTION_TIMEOUT=60;

export async function connectWithRetry({config,options={},signal,wait,onAttempt=async()=>{},request:attempt=null}){
  const send=attempt||request;
  let lastError;
  for(let attemptCount=1;attemptCount<=CONNECTION_ATTEMPTS;attemptCount++){
    signal.throwIfAborted();
    // Back off before retrying: 1s, 2s, 4s, 8s. Abort wins immediately.
    if(attemptCount>1)await wait(1000*2**(attemptCount-2),signal);
    signal.throwIfAborted();
    await onAttempt(attemptCount,CONNECTION_ATTEMPTS,lastError);
    try{return await send({...config,requestTimeout:CONNECTION_TIMEOUT},null,'hi',signal,options);}
    catch(error){
      if(signal.aborted)throw signal.reason;
      lastError=error;
    }
  }
  throw lastError;
}
