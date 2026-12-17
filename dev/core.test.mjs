import test from 'node:test';
import assert from 'node:assert/strict';
import { grade, request, listModels } from '../extension/lib/ai.js';
import { MODEL_CATALOG } from '../extension/lib/model-catalog.js';
import { modelsFor, imageCapable, ocrConfig, modelScope } from '../extension/lib/models.js';
import {sourceSummary,consoleValue} from '../extension/lib/console.js';
import {createLimiter,pageCommand} from '../extension/lib/async.js';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {waitForStableImage,retryPageRead} from '../extension/lib/image-wait.js';
import {readJSONResponse} from '../extension/lib/read-json.js';

test('large model responses stop reading before retaining an unbounded response body',async()=>{
  let cancelled=false;
  const response=new Response(new ReadableStream({pull(controller){controller.enqueue(new Uint8Array(600));},cancel(){cancelled=true;}}));
  await assert.rejects(readJSONResponse(response,new AbortController().signal,1000),/超过/);
  assert.equal(cancelled,true);
});

test('grading concurrency is bounded and cancelled queued tasks release their place',async()=>{
  const limiter=createLimiter(3),controllers=Array.from({length:12},()=>new AbortController());
  let active=0,peak=0,finished=0;
  const jobs=controllers.map(controller=>limiter.run(controller.signal,async()=>{active++;peak=Math.max(peak,active);await new Promise(resolve=>setTimeout(resolve,5));active--;finished++;}));
  controllers[7].abort(new Error('cancel queued'));
  const results=await Promise.allSettled(jobs);
  assert.equal(peak,3);assert.equal(active,0);assert.equal(finished,11);assert.equal(results[7].status,'rejected');
  await assert.rejects(limiter.run(controllers[7].signal,()=>{}),/cancel queued/);
});

test('a lost page read reconnects once with a fresh deadline and the same operation id',async()=>{
 const deliveries=[],retries=[];let reconnects=0;
 const response=await pageCommand({message:{type:'IMAGE_INFO'},timeoutMs:15,
  send:m=>{deliveries.push(m);return deliveries.length===1?new Promise(()=>{}):Promise.resolve({ok:true,data:{src:'image'}});},
  reconnect:async()=>{reconnects++;},onRetry:d=>retries.push(d)});
 assert.equal(response.data.src,'image');assert.equal(reconnects,1);assert.equal(retries[0].timedOut,true);
 assert.equal(deliveries.length,2);assert.equal(deliveries[0].operationId,deliveries[1].operationId);
 assert.ok(deliveries[1].expiresAt>deliveries[0].expiresAt);
});

test('a stalled read and even a stalled reconnection are bounded',async()=>{
 let sends=0;
 await assert.rejects(pageCommand({message:{type:'CHECK_SCORE'},timeoutMs:10,
  send:()=>{sends++;return new Promise(()=>{});},reconnect:()=>new Promise(()=>{})}),{code:'PAGE_RESPONSE_TIMEOUT'});
 assert.equal(sends,1);
});

test('uncertain writes and submissions never repeat after a timeout or lost receipt',async()=>{
 for(const type of ['FILL_SCORE','CLICK_SUBMIT']){
  let sends=0,reconnects=0;
  await assert.rejects(pageCommand({message:{type},timeoutMs:10,send:()=>{sends++;return new Promise(()=>{});},reconnect:async()=>{reconnects++;}}),{code:type==='CLICK_SUBMIT'?'SUBMIT_UNCERTAIN':'PAGE_RESPONSE_TIMEOUT'});
  assert.equal(sends,1);assert.equal(reconnects,0);
 }
 let sends=0;
 await assert.rejects(pageCommand({message:{type:'CLICK_SUBMIT'},send:()=>{sends++;throw Error('The message port closed before a response was received.');},reconnect:async()=>{throw Error('must not reconnect');}}),{code:'SUBMIT_UNCERTAIN'});
 assert.equal(sends,1);
});

test('a missing receiver can recover an undelivered fill, but a closed port cannot replay it',async()=>{
 let sends=0,reconnects=0;
 const result=await pageCommand({message:{type:'FILL_SCORE'},send:async()=>{if(++sends===1)throw Error('Could not establish connection. Receiving end does not exist.');return {ok:true};},reconnect:async()=>{reconnects++;}});
 assert.equal(result.ok,true);assert.equal(sends,2);assert.equal(reconnects,1);
 await assert.rejects(pageCommand({message:{type:'FILL_SCORE'},send:async()=>{throw Error('The message port closed before a response was received.');},reconnect:async()=>{throw Error('must not reconnect');}}),/message port closed/);
});

test('pausing a pending page command cancels recovery immediately',async()=>{
 const controller=new AbortController();let sends=0,reconnects=0;
 const pending=pageCommand({message:{type:'READ_IMAGE'},signal:controller.signal,send:()=>{sends++;return new Promise(()=>{});},reconnect:async()=>{reconnects++;}});
 await Promise.resolve();controller.abort(new Error('paused'));
 await assert.rejects(pending,/paused/);assert.equal(sends,1);assert.equal(reconnects,0);
});

async function pageContentHarness(){
 let listener,timers=0;
 class Input{
  constructor(){this.localName='input';this.disabled=false;this.readOnly=false;this._value='';this.events=[];this.listeners=[];this.focusCalls=0;this.blurCalls=0;}
  get value(){return this._value;}set value(v){this._value=v;}
  getAttribute(name){return name==='type'?'number':null;}
  getBoundingClientRect(){return {width:100,height:30,toJSON:()=>({width:100,height:30})};}
  focus(){this.focusCalls++;}blur(){this.blurCalls++;}addEventListener(type,fn){this.listeners.push([type,fn]);}dispatchEvent(e){this.events.push(e.type);for(const [type,fn]of this.listeners)if(type===e.type)fn(e);}
 }
 const input=new Input(),target={chain:['#score'],frameOrigin:'https://grading.test',tag:'input',inputType:'number',kind:'score'};
 let selected=input,clicks=0;
 const button={localName:'button',getAttribute:()=>null,getBoundingClientRect:()=>({width:100,height:30,toJSON:()=>({})}),click:()=>{clicks++;}};
 const submitTarget={chain:['#submit'],frameOrigin:'https://grading.test',tag:'button',kind:'submit'};
 runInNewContext(await readFile(new URL('../extension/content.js',import.meta.url),'utf8'),{
  chrome:{runtime:{id:'content-test',onMessage:{addListener:fn=>{listener=fn;}}}},
  crypto:globalThis.crypto,location:{origin:'https://grading.test',href:'https://grading.test/paper'},
  document:{querySelectorAll:selector=>[selector==='#submit'?button:selected]},getComputedStyle:()=>({visibility:'visible',display:'block'}),
  HTMLInputElement:Input,HTMLTextAreaElement:class{},Event,
  // A throttled/frozen page never fires this timer. Filling must not depend on it.
  setTimeout:()=>{timers++;return 1;},
 });
 return {input,target,submitTarget,clicks:()=>clicks,replace:()=>{selected=new Input();selected.value=input.value;},timers:()=>timers,send:message=>new Promise(resolve=>listener(message,{id:'content-test'},resolve))};
}

test('filling replies without any page timer; a separate read verifies the accepted value',async()=>{
 const page=await pageContentHarness();
 const response=await Promise.race([page.send({type:'FILL_SCORE',target:page.target,value:6,expiresAt:Date.now()+20000}),new Promise(resolve=>setTimeout(()=>resolve(null),100))]);
 assert.equal(response?.ok,true);assert.equal(response.data.written,true);assert.equal(page.input.value,'6');assert.equal(page.timers(),0);
 assert.deepEqual(page.input.events,['input','change']);
 assert.equal(page.input.focusCalls,0);assert.equal(page.input.blurCalls,0);assert.equal(response.protocol,2);
 const check=await page.send({type:'CHECK_SCORE',target:page.target,value:6,documentToken:response.data.documentToken});assert.equal(check.ok,true);
 page.input.value='';
 assert.equal((await page.send({type:'CHECK_SCORE',target:page.target,value:6,documentToken:response.data.documentToken})).ok,false);
});

async function filledPage(){
 const page=await pageContentHarness();
 const fill=await page.send({type:'FILL_SCORE',target:page.target,value:6});assert.equal(fill.ok,true);
 const proof={target:page.target,value:6,writeId:fill.data.writeId,documentToken:fill.data.documentToken};
 const checked=await page.send({type:'CHECK_SCORE',...proof});assert.equal(checked.ok,true);
 return {page,proof:{...proof,...checked.data},click:overrides=>page.send({type:'CLICK_SUBMIT',target:page.submitTarget,documentToken:fill.data.documentToken,scoreChecks:[{...proof,...checked.data}],...overrides})};
}

test('the final synchronous submit guard rejects empty and changed scores even after an earlier successful check',async()=>{
 for(const value of ['', '5']){
  const {page,click}=await filledPage();page.input.value=value;
  const response=await click();assert.equal(response.ok,false);assert.equal(response.clickAttempted,false);assert.equal(page.clicks(),0);assert.match(response.error,/分数为空或发生变化/);
 }
});

test('replacement inputs and trusted user edits invalidate the write proof even when the numeric score is identical',async()=>{
 for(const change of [p=>p.replace(),p=>p.input.dispatchEvent({type:'input',isTrusted:true})]){
  const {page,click}=await filledPage();change(page);
  const response=await click();assert.equal(response.ok,false);assert.equal(response.clickAttempted,false);assert.equal(page.clicks(),0);
 }
});

test('only current write proofs allow one click and input listeners do not accumulate per paper',async()=>{
 const {page,click,proof}=await filledPage();assert.equal((await click()).ok,true);assert.equal(page.clicks(),1);
 const second=await page.send({type:'FILL_SCORE',target:page.target,value:6});assert.notEqual(second.data.writeId,proof.writeId);
 assert.equal(page.input.listeners.length,1);
 assert.equal((await click()).ok,false);assert.equal(page.clicks(),1);
});

test('missing, expired and stale-frame submit proofs are rejected without clicking',async()=>{
 const {page,click,proof}=await filledPage();
 for(const checks of [[],[{...proof,frameId:1,checkedAt:Date.now()-2100}],[{...proof,documentToken:'old-document'}]]){
  const response=await click({scoreChecks:checks});assert.equal(response.ok,false);assert.equal(response.clickAttempted,false);
 }
 assert.equal(page.clicks(),0);
});

test('expired page writes and stale document commands cannot fill or submit after thawing',async()=>{
 const page=await pageContentHarness();
 for(const type of ['FILL_SCORE','CLICK_SUBMIT']){
  const expired=await page.send({type,target:page.target,value:6,expiresAt:Date.now()-1});
  assert.equal(expired.ok,false);assert.match(expired.error,/过期/);
  const stale=await page.send({type,target:page.target,value:6,documentToken:'previous-document'});
  assert.equal(stale.ok,false);assert.match(stale.error,/已刷新/);
 }
 assert.equal(page.input.value,'');assert.deepEqual(page.input.events,[]);
});

function imageWaitHarness({timeoutMs=30000,probe=()=>({documentToken:'doc',imageVersion:'1',width:700,height:350}),read=()=>({hash:'old',documentToken:'doc',imageVersion:'1'}),seen=hash=>hash==='old'}={}){
 let clock=0,reads=0,polls=0;const reports=[],controller=new AbortController();
 return {reports,controller,get reads(){return reads;},get polls(){return polls;},get time(){return clock;},run:()=>waitForStableImage({timeoutMs,now:()=>clock,signal:controller.signal,
  wait:async ms=>{clock+=ms;},probe:async()=>{polls++;return probe(clock);},read:async()=>{reads++;return read(clock,reads);},seen,report:async status=>reports.push(status)})};
}

test('unchanged submitted images use lightweight polling and bounded fifteen-second full rereads',async()=>{
 const h=imageWaitHarness();await assert.rejects(h.run(),/当前图片与已处理答卷相同/);
 assert.equal(h.polls,25);assert.equal(h.reads,2);assert.ok(h.reports.length<=4);
});

test('a same-URL image load revision triggers acquisition immediately, followed by two matching reads',async()=>{
 const h=imageWaitHarness({probe:t=>({documentToken:'doc',imageVersion:t<2400?'1':'2',width:700,height:350}),
  read:t=>({hash:t<2400?'old':'new',documentToken:'doc',imageVersion:t<2400?'1':'2'})});
 const result=await h.run();assert.equal(result.hash,'new');assert.equal(h.reads,3);assert.equal(h.time,3050);
 assert.equal(h.reports.at(-1).reason,'stable');
});

test('only the accepted second read retains full image data and cancellation performs no acquisition',async()=>{
 const retains=[],controller=new AbortController();
 const run=()=>waitForStableImage({signal:controller.signal,probe:async()=>({documentToken:'doc',imageVersion:'1'}),
  read:async retainData=>{retains.push(retainData);return {hash:'new',documentToken:'doc',imageVersion:'1',...(retainData?{dataUrl:'original-image'}:{})};},seen:async()=>false,wait:async()=>{}});
 assert.equal((await run()).dataUrl,'original-image');assert.deepEqual(retains,[false,true]);
 controller.abort(new Error('paused'));await assert.rejects(run(),/paused/);assert.equal(retains.length,2);
});

test('same-URL platforms without load events still reread contents instead of caching an old answer forever',async()=>{
 const h=imageWaitHarness({read:t=>({hash:t<2400?'old':'new',documentToken:'doc',imageVersion:'1'})});
 assert.equal((await h.run()).hash,'new');assert.equal(h.time,16250);assert.equal(h.reads,3);
});

test('changing bytes never pass stability, and refresh/invalid selectors surface their actual reason',async()=>{
 const changing=imageWaitHarness({timeoutMs:4000,read:(_t,n)=>({hash:'hash-'+n,documentToken:'doc',imageVersion:'1'}),seen:()=>false});
 await assert.rejects(changing.run(),/图片内容仍在变化/);
 const invalid=imageWaitHarness({probe:()=>{throw Error('DOM 定位已失效或不唯一，请暂停任务并重新选择');}});
 await assert.rejects(invalid.run(),/定位已失效/);assert.ok(invalid.polls<10);assert.equal(invalid.reads,0);assert.equal(invalid.time,30000);
 const unresponsive=imageWaitHarness({probe:()=>{throw Object.assign(Error('自动重连后仍超时'),{code:'PAGE_RESPONSE_TIMEOUT'});}});
 await assert.rejects(unresponsive.run(),/仍超时/);assert.ok(unresponsive.polls>1);assert.equal(unresponsive.time,30000);
});

test('a delayed replacement node or frozen receiver can recover after the old two-minute deadline',async()=>{
 const h=imageWaitHarness({timeoutMs:600000,probe:t=>{
  if(t<10000)throw Object.assign(Error('页面超时'),{code:'PAGE_RESPONSE_TIMEOUT'});
  if(t<180000)throw Error('DOM 定位已失效或不唯一，请暂停任务并重新选择');
  return {documentToken:'doc',imageVersion:'2'};
 },read:()=>({hash:'new',documentToken:'doc',imageVersion:'2'})});
 assert.equal((await h.run()).hash,'new');assert.equal(h.reads,2);
 assert.ok(h.time>=180000&&h.time<191000);assert.ok(h.polls<25);
});

test('leaving the bound site stops image recovery immediately',async()=>{
 const h=imageWaitHarness({probe:()=>{throw Error('标签页已离开原阅卷网站');}});
 await assert.rejects(h.run(),/离开原阅卷/);assert.equal(h.polls,1);assert.equal(h.reads,0);
});

test('verification returns the actual image after transient errors and stops on cancellation',async()=>{
 const controller=new AbortController(),delays=[];
 let reads=0;
 const options={signal:controller.signal,report:async()=>{},wait:async ms=>delays.push(ms),
  read:async()=>{if(++reads<3)throw Error('暂未加载');return {hash:'different'};}};
 assert.equal((await retryPageRead(options)).hash,'different');assert.deepEqual(delays,[1200,2400]);
 await assert.rejects(retryPageRead({...options,read:async()=>{throw Error('暂未加载');},
  wait:async()=>controller.abort(Error('用户暂停'))}),/用户暂停/);
});
test('an identical prior image remains protected even if a different node or URL is displayed',async()=>{
 const h=imageWaitHarness({timeoutMs:4000,probe:t=>({documentToken:'doc',imageVersion:String(t),width:700,height:350})});
 await assert.rejects(h.run(),/已处理答卷相同/);assert.equal(h.reports.some(r=>r.reason==='stable'),false);
});
import {connectionSignature,trialSignature,updateValidation} from '../extension/lib/validation.js';
import {defaultTaskName,validateTaskName} from '../extension/lib/task-names.js';
import { DEFAULT_CONFIG, apiUrl, modelListUrls, buildPrompt, jsonObjects, parseResult, validateScores, aggregateResults, validateConfig, validateModelSettings, validateScoringSettings, neverReviews, autoResumeError, AUTO_RESUME_LIMIT, redact } from '../extension/lib/core.js';
const config = { ...DEFAULT_CONFIG, maxScore:10, reference:'参考答案', rubric:'观点 4 分，分析 6 分', model:'vision-test', apiKey:'test-key', imageTarget:{}, scoreTargets:[{}], submitTarget:{} };
const good = { student_answer:'他说："{并非指令}"。', feedback:'观点完整，分析缺一个要点。', scores:[8], confidence:.9, needs_review:false };

test('task names remain unique across deletion gaps, concurrent defaults and manual rename',()=>{
 const tasks=[{id:'a',name:'阅卷任务 1'},{id:'b',name:'阅卷任务 3'},{id:'c',name:'Math'}];
 assert.equal(defaultTaskName(tasks),'阅卷任务 2');
 tasks.push({id:'d',name:defaultTaskName(tasks)});assert.equal(defaultTaskName(tasks),'阅卷任务 4');
 assert.throws(()=>validateTaskName('  math ',tasks,'a'),/重名/);assert.equal(validateTaskName('Math',tasks,'c'),'Math');assert.throws(()=>validateTaskName(' ',tasks,'a'),/任务名称/);
});
test('trial accepts blank formal runtime settings while automatic grading requires them',()=>{
 const blank={...config,limit:'',cardDelay:'',nextTimeout:''};
 assert.doesNotThrow(()=>validateConfig(blank,{runtime:false}));assert.throws(()=>validateConfig(blank),/超出允许范围/);
});

test('trial grading does not require a formal quantity and ignores obsolete config.limit',()=>{
 assert.equal(Object.hasOwn(DEFAULT_CONFIG,'limit'),false);
 for(const limit of [undefined,'',0,1,20,-1,100000])assert.doesNotThrow(()=>validateConfig({...config,limit}));
});

test('grading changes preserve connection validation and invalidate only the trial',async()=>{
 const connection=await connectionSignature(config),trial=await trialSignature(config);
 for(const patch of [{reference:'新答案'},{rubric:'新评分标准'},{maxScore:6.5},{material:'新材料'},{imageTarget:{chain:['img']}}]){
  const task={status:'ready',keyTest:{signature:connection},trial:{signature:trial}};
  await updateValidation(task,{...config,...patch});assert.ok(task.keyTest);assert.equal(task.trial,null);
 }
});
test('runtime and UI changes retain both validation results',async()=>{
 const connection=await connectionSignature(config),trial=await trialSignature(config);
 for(const patch of [{limit:200,cardDelay:3,nextTimeout:90},{requestTimeout:180},{modelScope:'network',keyVersion:'new-version'},{step:1,rounding:'up'}]){
  const task={status:'ready',keyTest:{signature:connection},trial:{signature:trial}};
  await updateValidation(task,{...config,...patch});assert.ok(task.keyTest);assert.ok(task.trial);assert.equal(task.status,'ready');
 }
});
test('actual connection and active OCR changes invalidate validation including replaced credentials',async()=>{
 const connection=await connectionSignature(config),trial=await trialSignature(config);
 for(const patch of [{apiKey:'replacement-key'},{model:'different-model'},{baseUrl:'https://other.test/v1'},{provider:'custom'}]){
  const task={status:'ready',keyTest:{signature:connection},trial:{signature:trial}};
  await updateValidation(task,{...config,...patch});assert.equal(task.keyTest,null);assert.equal(task.trial,null);
 }
 const ocr={...config,gradingMode:'ocr',ocrApiKey:'one-key'};
 assert.notEqual(await connectionSignature(ocr),await connectionSignature({...ocr,ocrApiKey:'another-key'}));
 assert.equal(await connectionSignature(config),await connectionSignature({...config,baseUrl:config.baseUrl+'/chat/completions/'}));
});

// 0.15.123 §2.1/§2.2：默认置信度 80%，评分设置不再让试改/连接验证失效。
test('the default confidence floor is 80% while 0 / 0.5 / 1 keep their old meanings',async()=>{
 assert.equal(DEFAULT_CONFIG.reviewBelow,.8,'confidence below 80% pauses by default');
 for(const reviewBelow of [0,.5,1])assert.doesNotThrow(()=>validateScoringSettings({...config,reviewBelow}),`reviewBelow ${reviewBelow}`);
 for(const reviewBelow of ['0','0.8','1'])assert.doesNotThrow(()=>validateScoringSettings({...config,reviewBelow}),`reviewBelow "${reviewBelow}"`);
 for(const reviewBelow of [-.1,1.1,1.0001,'x'])assert.throws(()=>validateScoringSettings({...config,reviewBelow}),/置信度/,`reviewBelow ${reviewBelow}`);
 // 0 turns the check off; the 80% default pauses a 42% paper; 1 only lets a 100% paper through.
 await withGradeStub([lowResult],async()=>{
  assert.deepEqual((await grade({...config,reviewBelow:0},gradedImage,new AbortController().signal)).scores,[8]);
 });
 await withGradeStub([lowResult],async()=>{
  await assert.rejects(grade({...config,reviewBelow:DEFAULT_CONFIG.reviewBelow,reviewPolicy:'review'},gradedImage,new AbortController().signal),error=>{
   assert.equal(error.code,'MANUAL_REVIEW_REQUIRED');assert.equal(error.review.threshold,.8);return true;
  });
  // 默认「再次尝试」会重试并填分，不因置信度低暂停。
  assert.deepEqual((await grade({...config,reviewBelow:DEFAULT_CONFIG.reviewBelow},gradedImage,new AbortController().signal)).scores,[8]);
 });
 await withGradeStub([{...good,scores:[8],confidence:.99}],async()=>{
  await assert.rejects(grade({...config,reviewBelow:1,reviewPolicy:'review'},gradedImage,new AbortController().signal),{code:'MANUAL_REVIEW_REQUIRED'});
 });
 await withGradeStub([{...good,scores:[8],confidence:1}],async()=>{
  assert.deepEqual((await grade({...config,reviewBelow:1},gradedImage,new AbortController().signal)).scores,[8],'exactly on the floor counts as confident');
 });
});

test('grading-settings answers keep a passed trial valid and leave the task status alone',async()=>{
 const connection=await connectionSignature(config),trial=await trialSignature(config);
  for(const patch of [{rounds:2},{rounds:3,aggregation:'median'},{aggregation:'mode'},{gradingMode:'ocr'}]){
  const label=JSON.stringify(patch);
  assert.equal(await trialSignature({...config,...patch}),trial,`trial signature must ignore ${label}`);
  const task={status:'ready',keyTest:{signature:connection},trial:{signature:trial}};
  await updateValidation(task,{...config,...patch});
  assert.ok(task.keyTest,`keyTest survives ${label}`);assert.ok(task.trial,`trial survives ${label}`);assert.equal(task.status,'ready',`status survives ${label}`);
 }
});

test('answers, rubric, full score and all three page targets still invalidate a passed trial',async()=>{
 const trial=await trialSignature(config);
 const changed=[
  {reference:'新参考答案'},{rubric:'新评分标准'},{maxScore:6.5},
  {imageTarget:{selector:'#answer-image'}},{imageTarget:{kind:'image'}},
  {scoreTargets:[{selector:'#score-input'}]},{scoreTargets:[{selector:'#score-input'},{selector:'#score-2'}]},
  {submitTarget:{selector:'#submit-button'}},
 ];
 // The empty/placeholder targets from the base config must be distinguishable, so start from concrete ones too.
 const base={...config,imageTarget:{selector:'#answer-image'},scoreTargets:[{selector:'#score-input'}],submitTarget:{selector:'#submit-button'}};
 const baseTrial=await trialSignature(base);
 assert.notEqual(baseTrial,trial);
 const baseChanged=[{reference:'新参考答案'},{rubric:'新评分标准'},{maxScore:6.5},{imageTarget:{selector:'#other'}},{scoreTargets:[{selector:'#other'}]},{submitTarget:{selector:'#other'}}];
 for(const patch of baseChanged)assert.notEqual(await trialSignature({...base,...patch}),baseTrial,`trial signature must change with ${JSON.stringify(patch)}`);
 for(const patch of changed)assert.notEqual(await trialSignature({...config,...patch}),trial,`trial signature must change with ${JSON.stringify(patch)}`);
});

test('flipping the OCR switch is not a connection change, but the OCR endpoint, model or key is',async()=>{
 const image={...config,gradingMode:'image'},ocr={...config,gradingMode:'ocr'};
 assert.equal(await connectionSignature(image),await connectionSignature(ocr),'only the switch changed');
 assert.equal(await trialSignature(image),await trialSignature(ocr),'the switch does not affect the trial either');
 const c={...config,gradingMode:'ocr',ocrProvider:'custom',ocrBaseUrl:'https://ocr.test/v1',ocrModel:'ocr-a',ocrApiKey:'ocr-key'};
 const signature=await connectionSignature(c);
 assert.equal(await connectionSignature({...c,gradingMode:'image'}),signature,'turning the switch off is not a connection change');
 assert.notEqual(await connectionSignature({...c,ocrBaseUrl:'https://ocr.test/v2'}),signature,'OCR address');
 assert.notEqual(await connectionSignature({...c,ocrModel:'ocr-b'}),signature,'OCR model');
 assert.notEqual(await connectionSignature({...c,ocrApiKey:'other-ocr-key'}),signature,'OCR key');
 assert.notEqual(await connectionSignature({...c,ocrProvider:'deepseek'}),signature,'OCR provider');
});

test('extracts the final complete JSON without breaking escaped quotes or braces', () => {
  const response = '说明：'+JSON.stringify({ ...good, scores:[7] })+'\n终稿：'+JSON.stringify(good);
  assert.equal(jsonObjects(response).length,2);
  assert.deepEqual(parseResult(response, config).scores,[8]);
  const escaped = { feedback:'a " } still string', scores:[8] };
  assert.deepEqual(jsonObjects(JSON.stringify(escaped)),[escaped]);
});
test('does not fall back to an earlier valid score when the final result is invalid', () => {
  assert.throws(() => parseResult(JSON.stringify(good)+JSON.stringify({ ...good, scores:[11] }), config),/范围/);
  assert.throws(() => parseResult('{"scores":[8]', config), /完整/);
  assert.throws(() => parseResult(JSON.stringify({ ...good, needs_review:true }), config),{code:'MANUAL_REVIEW_REQUIRED'});
  assert.throws(() => parseResult(JSON.stringify({ ...good, needs_review:'true' }), config),/needs_review/);
});
test('requires numeric score values, correct count and total while accepting decimal scores', () => {
  assert.throws(() => validateScores(['8'],config),/无效/);
  assert.throws(() => validateScores([NaN],config),/无效/);
  assert.throws(() => validateScores([8,1],config),/数量/);
  assert.deepEqual(validateScores([7.5],config),[7.5]);
  assert.deepEqual(validateScores([7.3],{ ...config, step:1 }),[7.3]);
  assert.deepEqual(parseResult(JSON.stringify({...good,scores:[5.5]}),{...config,step:1}).scores,[5.5]);
  assert.throws(() => validateScores([-0.5],config),/范围/);
  assert.throws(() => validateScores([Infinity],config),/无效/);
  assert.throws(() => validateScores([6,5],{ ...config, scoreTargets:[{},{}] }),/总分/);
  assert.throws(() => parseResult(JSON.stringify({ ...good, confidence:'0.8' }),config),/confidence/);
});

test('a review pause keeps the score and confidence the model did return', () => {
  const asked = { ...good, needs_review:true, student_answer:'3~6秒', feedback:'识别度低，建议复核', scores:[0], confidence:0.42 };
  try { parseResult(JSON.stringify(asked), config); throw Error('should have asked for review'); }
  catch (error) {
    assert.equal(error.code, 'MANUAL_REVIEW_REQUIRED');
    assert.deepEqual(error.review.scores, [0]);
    assert.equal(error.review.confidence, 0.42);
    assert.equal(error.review.student_answer, '3~6秒');
    assert.equal(error.review.reason, '识别度低，建议复核');
  }
  // Missing or malformed fields degrade to "not given" instead of failing the pause.
  try { parseResult(JSON.stringify({ needs_review:true, feedback:'看不清', scores:'x', confidence:9 }), config); }
  catch (error) { assert.deepEqual(error.review.scores, []); assert.equal(error.review.confidence, null); }
});

test('the confidence floor pauses before filling and is validated', async () => {
  const original=globalThis.fetch;
  try{
    globalThis.fetch=async()=>Response.json({choices:[{message:{content:JSON.stringify({...good,confidence:.42})}}]});
    const signal=()=>new AbortController().signal;
    const image={dataUrl:'data:image/png;base64,dGVzdA=='};
    // 0 means "off": the paper is filled as before.
    assert.equal((await grade({...config,reviewBelow:0},image,signal())).scores[0],8);
    assert.equal((await grade({...config,reviewBelow:.4},image,signal())).scores[0],8);
    await assert.rejects(grade({...config,reviewBelow:.8,reviewPolicy:'review'},image,signal()),error=>{
      assert.equal(error.code,'MANUAL_REVIEW_REQUIRED');
      assert.deepEqual(error.review.scores,[8]);
      assert.equal(error.review.confidence,.42);
      assert.match(error.review.reason,/42%.*80%/);
      return true;
    });
    // 默认设置（再次尝试、取众数）重试后仍低于阈值也直接填分，不再暂停复核。
    assert.equal((await grade({...config,reviewBelow:.8},image,signal())).scores[0],8);
    assert.throws(()=>validateConfig({...config,reviewBelow:1.4}),/置信度/);
  } finally { globalThis.fetch=original; }
});

// 0.15.122 契约 §2.1/§2.2：评分设置字段与低置信度处理。
// 用假 fetch 按调用顺序返回结果，走真实的 request/parseResult/合分路径，不打真网络。
function gradingStub(results){
  const original=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,options)=>{
    const body=JSON.parse(options.body),content=body.messages?.[0]?.content;
    const prompt=typeof content==='string'?content:Array.isArray(content)?content.map(part=>part.text||'').join(' '):'';
    const step=results[Math.min(calls.length,results.length-1)];
    calls.push({url:String(url),prompt,model:body.model});
    const value=typeof step==='function'?step({call:calls.length,prompt}):step;
    return Response.json({choices:[{message:{content:JSON.stringify(value)}}]});
  };
  return {calls,restore(){globalThis.fetch=original;}};
}
async function withGradeStub(results,run){
  const stub=gradingStub(results);
  try{return await run(stub);}finally{stub.restore();}
}
const gradedImage={dataUrl:'data:image/png;base64,dGVzdA=='};
const lowResult={...good,scores:[8],confidence:.42};
const confidentResult={...good,scores:[6],confidence:.95};
const floorConfig={...config,reviewBelow:.8};

test('cardDelay accepts zero through fifty-nine and the new review fields reject values outside the contract', () => {
  assert.equal(DEFAULT_CONFIG.cardDelay,0,'the default interval is now zero seconds');
  for(const cardDelay of [0,.5,58.5,59])assert.doesNotThrow(()=>validateConfig({...config,cardDelay}));
  for(const cardDelay of [-1,-.5,59.5,60,NaN])assert.throws(()=>validateConfig({...config,cardDelay}),`cardDelay ${cardDelay}`);
  assert.equal(DEFAULT_CONFIG.reviewPolicy,'retry');
  assert.equal(DEFAULT_CONFIG.retryTimes,2);
  assert.equal('retryFallback' in DEFAULT_CONFIG,false,'the multi-round fallback setting is gone');
  assert.equal('reflectionEnabled' in DEFAULT_CONFIG,false,'reflection is gone');
  assert.equal(DEFAULT_CONFIG.retryAggregation,'modeReview','modeReview (mode, tie pauses for review) is the default');
  for(const reviewPolicy of ['review','trust','retry'])assert.doesNotThrow(()=>validateConfig({...config,reviewPolicy}));
  assert.doesNotThrow(()=>validateConfig({...config,retryFallback:'trust',reflectionEnabled:true}),'old saved tasks carrying removed keys still validate');
  for(const retryAggregation of ['review','average','mode','modeReview','confidence'])assert.doesNotThrow(()=>validateConfig({...config,retryAggregation}));
  for(const reviewPolicy of ['',null,'auto','RETRY','yes'])assert.throws(()=>validateConfig({...config,reviewPolicy}),`reviewPolicy ${reviewPolicy}`);
  for(const retryAggregation of ['',null,'median','mean','review '])assert.throws(()=>validateConfig({...config,retryAggregation}),`retryAggregation ${retryAggregation}`);
  // 旧任务没有这些字段时按默认值放行。
  const legacy={...config};
  for(const key of ['reviewPolicy','retryTimes','retryAggregation'])delete legacy[key];
  assert.doesNotThrow(()=>validateConfig(legacy));
});

test('retryTimes is rounded and clamped to one through five extra requests', async () => {
  for(const [retryTimes,retries] of [[0,1],[-4,1],[9,5],['3',3],[2.4,2],[2.6,3]]){
    await withGradeStub([lowResult],async stub=>{
      const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes},gradedImage,new AbortController().signal);
      assert.deepEqual(result.scores,[8],`retryTimes ${retryTimes} still fills the aggregated score`);
      assert.equal(result.confidence,.42);
      assert.equal(stub.calls.length,1+retries,`retryTimes ${retryTimes}`);
    });
  }
});

test('reviewPolicy trust fills a low-confidence paper without another request', async () => {
  await withGradeStub([lowResult],async stub=>{
    const result=await grade({...floorConfig,reviewPolicy:'trust'},gradedImage,new AbortController().signal);
    assert.deepEqual(result.scores,[8]);assert.equal(result.confidence,.42);
    assert.equal(stub.calls.length,1,'trust never retries');
  });
});

test('reviewPolicy review pauses with the scores, confidence, answer and threshold the model returned', async () => {
  await withGradeStub([lowResult],async stub=>{
    await assert.rejects(grade({...floorConfig,reviewPolicy:'review'},gradedImage,new AbortController().signal),error=>{
      assert.equal(error.code,'MANUAL_REVIEW_REQUIRED');
      assert.deepEqual(error.review.scores,[8]);
      assert.equal(error.review.confidence,.42);
      assert.equal(error.review.threshold,.8);
      assert.equal(error.review.student_answer,good.student_answer);
      assert.ok(error.review.feedback);
      assert.equal(stub.calls.length,1);
      return true;
    });
  });
});

test('one retry above the floor is combined with the first answer and continues the round callbacks', async () => {
  await withGradeStub([{...lowResult,confidence:.75},confidentResult],async stub=>{
    const rounds=[];
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:1,retryAggregation:'average'},gradedImage,new AbortController().signal,round=>rounds.push(round));
    assert.deepEqual(result.scores,[7],'the first answer and the retry are averaged');
    assert.ok(Math.abs(result.confidence-.85)<1e-9);
    assert.deepEqual(rounds,[1,2],'the retry is announced as the next round');
    assert.match(stub.calls[1].prompt,/第 2 次/,'the request says which round it is');
    assert.equal(stub.calls.length,2);
  });
});

test('retries that stay below the floor fill the aggregated score instead of pausing for review', async () => {
  await withGradeStub([lowResult,{...lowResult,scores:[5],confidence:.3}],async stub=>{
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:1,retryAggregation:'mode'},gradedImage,new AbortController().signal);
    assert.deepEqual(result.scores,[6.5],'no unique mode falls back to the average');
    assert.ok(Math.abs(result.confidence-.36)<1e-9);
    assert.equal(stub.calls.length,2);
  });
  // 再次尝试 2 次、取众数（无众数取平均）时，三轮置信度都很低也不复核。
  await withGradeStub([.3,.2,.1].map(confidence=>({...good,scores:[7],confidence,student_answer:'同一份作答'})),async stub=>{
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:2,retryAggregation:'mode'},gradedImage,new AbortController().signal);
    assert.deepEqual(result.scores,[7]);
    assert.equal(stub.calls.length,3);
  });
  // 默认设置是取众数（没有众数就复核）：有唯一众数取众数，三轮并列则暂停。
  await withGradeStub([8,6,6].map((score,index)=>({...good,scores:[score],confidence:index?0.85:0.75,student_answer:'同一份作答'})),async stub=>{
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:2},gradedImage,new AbortController().signal);
    assert.deepEqual(result.scores,[6]);
    assert.equal(result.aggregation,'modeReview');
    assert.equal(stub.calls.length,3);
  });
  await withGradeStub([8,6,7].map((score,index)=>({...good,scores:[score],confidence:index?0.85:0.75,student_answer:'同一份作答'})),async stub=>{
    await assert.rejects(grade({...floorConfig,reviewPolicy:'retry',retryTimes:2},gradedImage,new AbortController().signal),error=>{
      assert.equal(error.code,'MANUAL_REVIEW_REQUIRED');
      assert.match(error.review.reason,/没有唯一众数/);
      return true;
    });
    assert.equal(stub.calls.length,3);
  });
});

test('modeReview takes the unique mode and pauses only when a score box has no unique mode', async () => {
  await withGradeStub([8,6,6].map((score,index)=>({...good,scores:[score],confidence:index?0.85:0.75,student_answer:'同一份作答'})),async()=>{
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:2,retryAggregation:'modeReview'},gradedImage,new AbortController().signal);
    assert.deepEqual(result.scores,[6]);
    assert.equal(result.aggregation,'modeReview');
  });
  await withGradeStub([8,6,7].map((score,index)=>({...good,scores:[score],confidence:index?0.85:0.75,student_answer:'同一份作答'})),async stub=>{
    await assert.rejects(grade({...floorConfig,reviewPolicy:'retry',retryTimes:2,retryAggregation:'modeReview'},gradedImage,new AbortController().signal),error=>{
      assert.equal(error.code,'MANUAL_REVIEW_REQUIRED');
      assert.match(error.review.reason,/没有唯一众数/);
      assert.equal(error.review.rounds.length,3,'every round is kept for the teacher');
      return true;
    });
    assert.equal(stub.calls.length,3);
  });
});

test('neverReviews tells the panel when the scoring settings can never pause for manual review', () => {
  const base={...config,reviewBelow:.8,reviewPolicy:'retry',retryAggregation:'modeReview'};
  assert.equal(neverReviews(base),false,'the default modeReview still pauses on a tie');
  assert.equal(neverReviews({...base,retryAggregation:'review'}),false,'the spread review still pauses');
  assert.equal(neverReviews({...base,reviewPolicy:'review'}),false,'review policy still pauses');
  for(const patch of [{reviewBelow:0},{reviewPolicy:'trust'},{retryAggregation:'average'},{retryAggregation:'mode'},{retryAggregation:'confidence'}]){
    assert.equal(neverReviews({...base,...patch}),true,JSON.stringify(patch));
  }
  assert.equal(neverReviews({...base,reviewPolicy:'review',reviewBelow:0}),true,'0 turns the confidence check off');
  assert.equal(neverReviews(undefined),false,'missing settings fall back to the default');
});

test('several retries with average keep decimals, average the confidence and one student answer', async () => {
  // The first reading has to sit below the floor: a confidence exactly on the
  // floor counts as confident and would stop before any retry.
  const answers=[8,6,7,5].map((score,index)=>({...good,scores:[score],confidence:[.75,.9,.85,.9][index],student_answer:'同一份作答'}));
  await withGradeStub(answers,async stub=>{
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:3,retryAggregation:'average'},gradedImage,new AbortController().signal);
    assert.equal(stub.calls.length,4,'the first round plus three retries');
    assert.deepEqual(result.scores,[6.5]);
    assert.ok(Math.abs(result.confidence-.85)<1e-9,'the confidence is the average of the four readings');
    assert.equal(result.student_answer,'同一份作答');
  });
});

test('mode takes the unique per-box mode and falls back to the average on a tie', async () => {
  await withGradeStub([8,6,6,6].map((score,index)=>({...good,scores:[score],confidence:index?0.85:0.75,student_answer:'同一份作答'})),async()=>{
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:3,retryAggregation:'mode'},gradedImage,new AbortController().signal);
    assert.deepEqual(result.scores,[6]);
  });
  await withGradeStub([8,6,6,8].map((score,index)=>({...good,scores:[score],confidence:index?0.85:0.75,student_answer:'同一份作答'})),async()=>{
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:3,retryAggregation:'mode'},gradedImage,new AbortController().signal);
    assert.deepEqual(result.scores,[7],'no unique mode falls back to the average');
  });
});

test('confidence aggregation takes the whole result of the most confident round', async () => {
  const rows=[[6,.5],[9,.9],[4,.7]].map(([score,confidence],index)=>({...good,scores:[score],confidence,student_answer:'同一份作答',feedback:`第${index+1}次理由`}));
  await withGradeStub(rows,async()=>{
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:2,retryAggregation:'confidence'},gradedImage,new AbortController().signal);
    assert.deepEqual(result.scores,[9],'scores come from the 90% round');
    assert.equal(result.confidence,.9);
    assert.equal(result.confidenceRound,2);
  });
});

test('review aggregation pauses only when the totals spread beyond half the maximum score', async () => {
  await withGradeStub([10,4,4].map(score=>({...good,scores:[score],confidence:.3,student_answer:'同一份作答'})),async()=>{
    await assert.rejects(grade({...floorConfig,reviewPolicy:'retry',retryTimes:2,retryAggregation:'review'},gradedImage,new AbortController().signal),error=>{
      assert.equal(error.code,'MANUAL_REVIEW_REQUIRED');
      assert.match(error.review.reason,/分差过大/);
      return true;
    });
  });
  await withGradeStub([10,5,5].map((score,index)=>({...good,scores:[score],confidence:index?0.85:0.75,student_answer:'同一份作答'})),async()=>{
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:2,retryAggregation:'review'},gradedImage,new AbortController().signal);
    assert.deepEqual(result.scores,[6.66666667],'a five-point spread is not more than half of ten');
  });
});

test('multi-round retries aggregate by scores and confidence only, whatever student text each round produced', async () => {
  // 同一张图多识别几次，学生作答的文字有出入是正常的，不参与合分也不触发复核。
  const rows=[['甲',8,.75],['乙',6,.85],['丙',6,.9]].map(([answer,score,confidence])=>({...good,scores:[score],confidence,student_answer:answer}));
  await withGradeStub(rows,async()=>{
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:2,retryAggregation:'mode'},gradedImage,new AbortController().signal);
    assert.deepEqual(result.scores,[6]);
    assert.equal(result.student_answer,'甲','the first round keeps the recorded answer');
  });
  await withGradeStub([['甲',8,.5],['乙',4,.9],['丙',9,.6]].map(([answer,score,confidence])=>({...good,scores:[score],confidence,student_answer:answer})),async()=>{
    const result=await grade({...floorConfig,reviewPolicy:'retry',retryTimes:2,retryAggregation:'confidence'},gradedImage,new AbortController().signal);
    assert.deepEqual(result.scores,[4],'confidence aggregation picks the most confident round');
    assert.equal(result.confidenceRound,2);
  });
});

test('a model that asks for review itself always goes to a teacher, whatever the review policy says', async () => {
  for(const reviewPolicy of ['trust','retry','review']){
    await withGradeStub([{...good,needs_review:true,feedback:'图片模糊',confidence:.99}],async stub=>{
      await assert.rejects(grade({...floorConfig,reviewPolicy,retryTimes:2},gradedImage,new AbortController().signal),{code:'MANUAL_REVIEW_REQUIRED'});
      assert.equal(stub.calls.length,1,`${reviewPolicy} never retries a self-declared review`);
    });
  }
});

test('a retry that rewrites the OCR transcript stops the paper', async () => {
  const ocr={student_answer:'13千米',feedback:'识别完成',needs_review:false};
  const rows=[ocr,{...good,scores:[8],confidence:.42,student_answer:'13千米'},{...good,scores:[6],confidence:.9,student_answer:'13 千米'}];
  await withGradeStub(rows,async()=>{
    const ocrConfig={...floorConfig,gradingMode:'ocr',ocrProvider:'custom',ocrBaseUrl:'https://ocr.test/v1',ocrModel:'vision-test',ocrApiKey:'ocr-key',reviewPolicy:'retry',retryTimes:1};
    await assert.rejects(grade(ocrConfig,gradedImage,new AbortController().signal),/改写/);
  });
});

test('pausing during a retry stops immediately without another request', async () => {
  const controller=new AbortController();
  await withGradeStub([lowResult,()=>{controller.abort(Error('用户暂停'));return confidentResult;}],async stub=>{
    await assert.rejects(grade({...floorConfig,reviewPolicy:'retry',retryTimes:3},gradedImage,controller.signal),/用户暂停/);
    assert.equal(stub.calls.length,2,'no further retry starts after the pause');
  });
});

test('grading propagates manual-review alerts without grading further rounds',async()=>{
  const original=globalThis.fetch;
  try{
    let calls=0;
    globalThis.fetch=async()=>{calls++;return Response.json({choices:[{message:{content:JSON.stringify({...good,needs_review:true,feedback:'图片模糊，请人工核对'})}}]});};
    await assert.rejects(grade({...config,rounds:3},{dataUrl:'data:image/png;base64,dGVzdA=='},new AbortController().signal),{code:'MANUAL_REVIEW_REQUIRED'});
    assert.equal(calls,1);
  }finally{globalThis.fetch=original;}
});
test('independent round averaging preserves decimals and still checks excess totals', () => {
  const c = { ...config, maxScore:1, scoreTargets:[{},{}] };
  assert.deepEqual(aggregateResults([{ ...good,scores:[1,0] },{ ...good,scores:[0,1] }],c).scores,[.5,.5]);
  assert.throws(() => aggregateResults([{ ...good,scores:[1,1] },{ ...good,scores:[1,1] }],c),/总分/);
  assert.deepEqual(aggregateResults([{ ...good,scores:[7] },{ ...good,scores:[8] }],config).scores,[7.5]);
});
test('normalizes API endpoints and rejects credential-bearing or non-http URLs', () => {
  assert.equal(apiUrl(config),'https://api.deepseek.com/chat/completions');
  assert.equal(apiUrl({ ...config,baseUrl:'https://example.com/v1/chat/completions/' }),'https://example.com/v1/chat/completions');
  assert.equal(apiUrl({ ...config,provider:'ollama',baseUrl:'http://127.0.0.1:11434' }),'http://127.0.0.1:11434/api/chat');
  assert.equal(apiUrl({...config,provider:'doubao',baseUrl:'https://ark.cn-beijing.volces.com/api/v3/responses/'}),'https://ark.cn-beijing.volces.com/api/v3/responses');
  assert.equal(apiUrl({...config,baseUrl:'https://gateway.test/v3/responses'},'models'),'https://gateway.test/v3/models');
  assert.equal(apiUrl({...config,baseUrl:'https://gateway.test/v3/models'}),'https://gateway.test/v3/chat/completions');
  assert.equal(apiUrl({...config,provider:'spark',model:'xf-spark-x2-flash',baseUrl:'https://gateway.test/v3/responses'}),'https://gateway.test/v3/responses');
  for (const baseUrl of ['file:///tmp','https://user:pass@example.com','https://x.com?key=abc']) assert.throws(() => apiUrl({ ...config,baseUrl }));
});

test('relay model discovery falls back to the versioned path and reports non-JSON replies', async () => {
  const original = globalThis.fetch, seen = [];
  try {
    globalThis.fetch = async url => {
      seen.push(String(url));
      if (String(url).endsWith('/v1/models')) return { ok:true, headers:new Headers({'content-type':'application/json'}), json:async () => ({ data:[{id:'gpt-4o'},{id:'claude-3-7-sonnet'}] }) };
      return { ok:false, status:404, headers:new Headers(), json:async () => ({}) };
    };
    assert.deepEqual(await listModels({ ...config, provider:'relay', baseUrl:'relay.example.com' }), ['gpt-4o','claude-3-7-sonnet']);
    assert.deepEqual(seen, ['https://relay.example.com/models','https://relay.example.com/v1/models']);

    seen.length = 0;
    globalThis.fetch = async url => {
      seen.push(String(url));
      return { ok:true, headers:new Headers(), json:async () => { throw SyntaxError('Unexpected token <'); } , text:async()=>'<html>' };
    };
    await assert.rejects(listModels({ ...config, provider:'relay', baseUrl:'relay.example.com/v1' }), /不是 JSON/);
    assert.deepEqual(seen, ['https://relay.example.com/v1/models']);

    seen.length = 0;
    globalThis.fetch = async () => ({ ok:false, status:401, headers:new Headers(), json:async () => ({ error:{ code:'invalid_api_key' } }) });
    await assert.rejects(listModels({ ...config, provider:'relay', baseUrl:'relay.example.com' }), /Key 与访问权限/);
  } finally { globalThis.fetch = original; }
});

test('relay addresses work without scheme or version path', () => {
  assert.equal(apiUrl({...config,provider:'relay',baseUrl:'relay.example.com'}),'https://relay.example.com/chat/completions');
  assert.equal(apiUrl({...config,provider:'relay',baseUrl:'relay.example.com/'},'models'),'https://relay.example.com/models');
  assert.equal(apiUrl({...config,provider:'relay',baseUrl:'relay.example.com/v1'},'models'),'https://relay.example.com/v1/models');
  assert.deepEqual(modelListUrls({...config,provider:'relay',baseUrl:'relay.example.com'}),['https://relay.example.com/models','https://relay.example.com/v1/models']);
  assert.deepEqual(modelListUrls({...config,provider:'relay',baseUrl:'https://relay.example.com/v1'}),['https://relay.example.com/v1/models']);
  assert.deepEqual(modelListUrls({...config,provider:'relay',baseUrl:'https://relay.example.com/api/v3'}),['https://relay.example.com/api/v3/models']);
  assert.deepEqual(modelListUrls({...config,provider:'relay',baseUrl:'https://relay.example.com/v1/chat/completions'}),['https://relay.example.com/v1/models']);
  assert.deepEqual(modelListUrls({...config,provider:'ollama',baseUrl:'http://127.0.0.1:11434'}),['http://127.0.0.1:11434/api/tags']);
});

test('Responses uses input_text/input_image and reads final assistant output without reasoning or tool calls',async()=>{
 const original=globalThis.fetch,requests=[];
 const c={...config,provider:'doubao',baseUrl:'https://ark.cn-beijing.volces.com/api/v3/responses',model:'doubao-seed-2-1-lite-260915'};
 try{
  globalThis.fetch=async(url,options)=>{requests.push({url,options,body:JSON.parse(options.body)});return Response.json({status:'completed',output:[{type:'reasoning',summary:[{text:'private reasoning'}]},{type:'web_search_call'},{type:'message',role:'assistant',content:[{type:'output_text',text:'你好'}]}],usage:{output_tokens:2}});};
  const response=await request(c,null,'hi',new AbortController().signal,{system:'只回复你好',maxTokens:64,connectionTest:true});
  assert.equal(response.text,'你好');assert.equal(response.usage.output_tokens,2);
  assert.equal(requests[0].url,c.baseUrl);assert.equal(requests[0].options.headers.Authorization,`Bearer ${c.apiKey}`);
  assert.deepEqual(requests[0].body,{model:c.model,stream:false,input:[{role:'user',content:'hi'}],store:false,instructions:'只回复你好',max_output_tokens:64,thinking:{type:'disabled'}});
  await request(c,{dataUrl:'data:image/png;base64,dGVzdA=='},'评分',new AbortController().signal);
  assert.deepEqual(requests[1].body.input[0].content,[{type:'input_text',text:'评分'},{type:'input_image',image_url:'data:image/png;base64,dGVzdA=='}]);
  assert.equal('thinking' in requests[1].body,false);assert.equal('tools' in requests[1].body,false);assert.equal('messages' in requests[1].body,false);
 }finally{globalThis.fetch=original;}
});

test('Responses grading and OCR share the real pipeline and incomplete answers cannot submit a partial score',async()=>{
 const original=globalThis.fetch,requests=[];const c={...config,provider:'doubao',baseUrl:'https://ark.cn-beijing.volces.com/api/v3/responses',model:'doubao-seed-2-1-lite-260915',gradingMode:'ocr',ocrProvider:'doubao',ocrBaseUrl:'https://ark.cn-beijing.volces.com/api/v3/responses',ocrModel:'ep-ocr-test',ocrApiKey:'ocr-secret',rounds:1};
 try{
  globalThis.fetch=async(url,options)=>{const body=JSON.parse(options.body);requests.push(body);const result=body.model==='ep-ocr-test'?{student_answer:'13千米',feedback:'识别完成',needs_review:false}:{scores:[6],student_answer:'13千米',feedback:'正确',confidence:.98,needs_review:false};return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(result)}]}]});};
  const result=await grade(c,{dataUrl:'data:image/png;base64,dGVzdA=='},new AbortController().signal);assert.deepEqual(result.scores,[6]);assert.equal(requests.length,2);assert.equal(requests[0].input[0].content[1].type,'input_image');assert.equal(typeof requests[1].input[0].content,'string');
  globalThis.fetch=async()=>Response.json({status:'incomplete',output_text:'{"scores":[6]}'});
  await assert.rejects(request(c,null,'hi',new AbortController().signal),/回复未完成/);
 }finally{globalThis.fetch=original;}
});

test('HTTP errors expose the exact endpoint and bounded service code while discarding provider message bodies',async()=>{
 const original=globalThis.fetch,c={...config,provider:'doubao',baseUrl:'https://gateway.test/v3/responses',model:'ep-my-model'};let calls=0;
 try{
  globalThis.fetch=async()=>{calls++;return Response.json({error:{code:'InvalidEndpointOrModel.NotFound',message:`SECRET-STUDENT-ANSWER Bearer ${c.apiKey}`}}, {status:404});};
  await assert.rejects(request(c,null,'hi',new AbortController().signal),e=>{assert.match(e.message,/HTTP 404.*InvalidEndpointOrModel.NotFound/);assert.ok(e.message.includes(c.baseUrl));assert.match(e.message,/ep-my-model/);assert.doesNotMatch(e.message,/SECRET-STUDENT-ANSWER|Bearer|test-key/);return true;});assert.equal(calls,1);
  await assert.rejects(listModels(c),e=>e.message.includes('https://gateway.test/v3/models'));
  globalThis.fetch=async()=>new Response('not JSON; secret data',{status:404});
  await assert.rejects(request(c,null,'hi',new AbortController().signal),e=>e.message.includes('HTTP 404')&&!e.message.includes('secret data'));
 }finally{globalThis.fetch=original;}
});
test('validates scoring configuration and includes teacher rubric and matching score count', () => {
  validateConfig(config);
  assert.throws(() => validateConfig({ ...config,reference:'' }),/参考答案/);
  assert.throws(() => validateConfig({ ...config,scoreTargets:[{},{}] }),/只能选择一个/);
  validateConfig({ ...config,maxScore:6.5,step:3 });
  for (const maxScore of [0,-1,NaN,Infinity]) assert.throws(() => validateConfig({ ...config,maxScore }),/满分/);
  assert.throws(() => validateConfig({ ...config,rounds:4 }),/每题评分次数/);
  const prompt = buildPrompt({ ...config,scoreTargets:[{},{}] },2);
  assert.match(prompt,/打分框共 2 个/); assert.match(prompt,/第 2 次独立评分/); assert.ok(prompt.includes(config.rubric));
  assert.match(prompt,/needs_review/);
  assert.doesNotMatch(prompt,/整数倍|步长|undefined/);
  assert.match(prompt,/允许小数分/);
});
test('redacts API keys from error messages', () => {
  assert.equal(redact('error private-key value','private-key'),'error *** value');
  assert.ok(!redact('Bearer secret-long-key sk-longsecretkey').includes('secret-long-key'));
});

test('HTTP 402 guides prepayment for connection, grading and discovery without leaking response content or retrying',async()=>{
  const originalFetch=globalThis.fetch;let calls=0,bodyReads=0;
  try{
    globalThis.fetch=async()=>{
      calls++;
      return {ok:false,status:402,json(){bodyReads++;throw Error('private provider payload');},text(){bodyReads++;return 'private provider payload';}};
    };
    const check=error=>{
      assert.match(error.message,/HTTP 402/);
      assert.match(error.message,/余额/);
      assert.match(error.message,/服务商平台.*预充值.*重试/);
      assert.doesNotMatch(error.message,/private provider payload|test-key/);
      return true;
    };
    await assert.rejects(request(config,null,'hi',new AbortController().signal),check);
    await assert.rejects(grade({...config,rounds:3},{dataUrl:'data:image/png;base64,dGVzdA=='},new AbortController().signal),check);
    await assert.rejects(listModels(config),check);
    assert.equal(calls,3);assert.equal(bodyReads,0);
    for(const [status,pattern]of [[401,/Key 与访问权限/],[429,/请求过于频繁/]]){
      globalThis.fetch=async()=>({ok:false,status});
      await assert.rejects(request(config,null,'hi',new AbortController().signal),error=>pattern.test(error.message)&&!error.message.includes('预充值'));
    }
  }finally{globalThis.fetch=originalFetch;}
});

test('conversation callbacks expose each actual request and reply without adding API calls', async () => {
  const originalFetch = globalThis.fetch, events = [];
  let requests = 0;
  try {
    globalThis.fetch = async (url, options) => {
      requests++; const body = JSON.parse(options.body);
      events.push(['request',body.messages[0].content[0].text]);
      return new Response(JSON.stringify({ choices:[{ message:{ content:JSON.stringify(good) } }] }), { status:200,headers:{'Content-Type':'application/json'} });
    };
    const result = await grade({ ...config, rounds:2 }, { dataUrl:'data:image/png;base64,dGVzdA==' }, new AbortController().signal,
      (round,prompt) => events.push(['sending',prompt]), (round,response) => events.push(['reply',response.text]));
    assert.equal(requests,2);assert.equal(result.needs_review,false);
    assert.deepEqual(events.map(event=>event[0]),['sending','request','reply','sending','request','reply']);
    assert.equal(events[0][1],events[1][1]);assert.deepEqual(JSON.parse(events[2][1]),good);
    let observed;
    globalThis.fetch = async () => { requests++;return new Response(JSON.stringify({ choices:[{ message:{content:'无效评分'} }] })); };
    await assert.rejects(grade(config,{dataUrl:'data:image/png;base64,dGVzdA=='},new AbortController().signal,()=>{},(round,response)=>{observed=response.text;}),/完整/);
    assert.equal(observed,'无效评分');assert.equal(requests,3);
  } finally { globalThis.fetch = originalFetch; }
});

test('request timeout covers unresponsive fetch and JSON body; cancellation stops waiting for body',async()=>{
 const originalFetch=globalThis.fetch,hold=setInterval(()=>{},1000);
 try{
  for(const stage of ['headers','body']){
   globalThis.fetch=async()=>stage==='headers'?new Promise(()=>{}):{ok:true,json:()=>new Promise(()=>{})};
   await assert.rejects(request({...config,requestTimeout:.02},null,'hi',new AbortController().signal),/超过/);
  }
  const controller=new AbortController();
  const pending=request(config,null,'hi',controller.signal);
  setTimeout(()=>controller.abort(new Error('测试暂停')),10);
  await assert.rejects(pending,/测试暂停/);
  globalThis.fetch=async()=>new Response('<html>错误页面</html>');
  await assert.rejects(request(config,null,'hi',new AbortController().signal),/有效 JSON/);
 }finally{globalThis.fetch=originalFetch;clearInterval(hold);}
});

test('bundled catalogue contains only protocol facts and new tasks default to DeepSeek',()=>{
 assert.equal(DEFAULT_CONFIG.provider,'deepseek');assert.equal(DEFAULT_CONFIG.baseUrl,'https://api.deepseek.com');
 assert.equal(DEFAULT_CONFIG.model,'deepseek-flash');
 assert.equal(DEFAULT_CONFIG.requestTimeout,240);
 assert.equal(Object.keys(MODEL_CATALOG.providers).length,10);
 const allowed=['modelId','displayName','isMultimodal','supportsBase64Image','apiModelId','httpBaseUrl'];
 for(const row of Object.values(MODEL_CATALOG.providers).flat()){
  assert.ok(row.modelId);assert.equal(row.displayName,row.modelId);assert.ok(Object.keys(row).every(k=>allowed.includes(k)));
 }
 assert.equal(apiUrl({...config,provider:'spark',model:'xf-spark-x2-flash',baseUrl:'https://spark-api-open.xf-yun.com/v1'}),'https://spark-api-open.xf-yun.com/agent/v1/chat/completions');
});

test('known text-only models require OCR and both models validate their own credentials',()=>{
 const text=modelsFor('zhipu').find(m=>!imageCapable(m));
 const c={...config,provider:'zhipu',model:text.modelId,baseUrl:'https://open.bigmodel.cn/api/paas/v4'};
 assert.throws(()=>validateModelSettings(c,true),/不支持/);
 validateModelSettings({...c,gradingMode:'ocr',ocrApiKey:'ocr-key'},true);
 assert.throws(()=>validateModelSettings({...c,gradingMode:'ocr'},true),/识别模型 API Key/);
 assert.throws(()=>validateModelSettings({...c,gradingMode:'ocr',ocrModel:'',ocrApiKey:'ocr-key'},true),/识别模型 ID/);
 assert.throws(()=>validateModelSettings({...c,gradingMode:'ocr',ocrBaseUrl:'',ocrApiKey:'ocr-key'},true),/API 地址/);
 assert.throws(()=>validateModelSettings({...c,gradingMode:'ocr',ocrProvider:'zhipu',ocrModel:text.modelId,ocrApiKey:'ocr-key'},true),/识别模型必须/);
});

test('teacher context, examples and extra requirements enter each independent prompt',()=>{
 const p=buildPrompt({...config,subject:'数学',grade:'初二',questionType:'计算题',examples:'答案A：4分',otherRequirements:'缺少单位扣1分'});
 for(const text of ['学科：数学','年级：初二','题型：计算题','答案A：4分','缺少单位扣1分','仅凭字形'])assert.ok(p.includes(text));
 assert.throws(()=>parseResult(JSON.stringify({...good,student_answer:''}),config),/空白/);
});

test('five aggregation policies preserve decimal scores and ignore legacy step rounding',()=>{
 const rows=[1,2,2].map(score=>({...good,scores:[score]}));
 for(const [aggregation,value] of [['average',1.66666667],['median',2],['min',1],['max',2],['mode',2]]){
  assert.deepEqual(aggregateResults(rows,{...config,aggregation}).scores,[value]);
 }
 const tie=[1,2,3].map(score=>({...good,scores:[score]}));
 assert.deepEqual(aggregateResults(tie,{...config,aggregation:'mode'}).scores,[2]);
 const halves=[1,2].map(score=>({...good,scores:[score]}));
 assert.deepEqual(aggregateResults(halves,{...config,step:1,rounding:'up'}).scores,[1.5]);
 assert.deepEqual(aggregateResults(halves,{...config,step:1,rounding:'down'}).scores,[1.5]);
});

test('OCR sends only the image to its own service, then text scoring uses the scoring service',async()=>{
 const original=globalThis.fetch,requests=[],stages=[];
  const c={...config,provider:'custom',baseUrl:'https://score.test/v1',gradingMode:'ocr',ocrProvider:'custom',ocrBaseUrl:'https://ocr.test/v1',ocrModel:'vision-test',ocrApiKey:'separate-ocr-key',rounds:2};
 try{
  globalThis.fetch=async(url,options)=>{
   const body=JSON.parse(options.body),content=body.messages[0].content,prompt=typeof content==='string'?content:content[0].text;
   const ocr=prompt.startsWith('【答题卡识别】');
   requests.push({url,body,key:options.headers.Authorization});
   const result=ocr?{student_answer:good.student_answer,feedback:'识别完成',needs_review:false}:{...good,scores:[7]};
   return Response.json({choices:[{message:{content:JSON.stringify(result)}}]});
  };
  const result=await grade(c,{dataUrl:'data:image/png;base64,dGVzdA=='},new AbortController().signal,(round,prompt,meta)=>stages.push(meta.stage));
  assert.deepEqual(stages,['ocr','grading','grading']);
  assert.equal(requests.length,3);assert.equal(requests[0].key,'Bearer separate-ocr-key');
  assert.equal(requests[0].url,'https://ocr.test/v1/chat/completions');
  assert.ok(Array.isArray(requests[0].body.messages[0].content));
  assert.ok(!requests[0].body.messages[0].content[0].text.includes(c.rubric));
  assert.ok(requests[0].body.messages[0].content[0].text.includes('在识别学生作答的时候，不要受参考答案影响。'));
  assert.ok(requests.slice(1).every(r=>r.body.messages[0].content.includes('在识别学生作答的时候，不要受参考答案影响。若学生的作答难以识别，就降低置信度，不要强行与参考答案和评分标准匹配')));
  assert.ok(requests.slice(1).every(r=>r.url==='https://score.test/v1/chat/completions'&&r.key==='Bearer test-key'&&typeof r.body.messages[0].content==='string'));
  assert.deepEqual(result.scores,[7]);assert.equal(result.ocrText,good.student_answer);
 }finally{globalThis.fetch=original;}
});

test('unreadable OCR, transcript changes and cancellation stop later stages',async()=>{
 const original=globalThis.fetch;
 const c={...config,gradingMode:'ocr',ocrProvider:'custom',ocrBaseUrl:'https://ocr.test/v1',ocrModel:'vision-test'};
 try{
  let calls=0;
  globalThis.fetch=async()=>{calls++;return Response.json({choices:[{message:{content:JSON.stringify({student_answer:'?',feedback:'无法辨认',needs_review:true})}}]});};
  await assert.rejects(grade(c,{dataUrl:'data:image/png;base64,dGVzdA=='},new AbortController().signal),{code:'MANUAL_REVIEW_REQUIRED'});assert.equal(calls,1);
  calls=0;globalThis.fetch=async()=>{calls++;return Response.json({choices:[{message:{content:JSON.stringify({student_answer:'原文',feedback:'识别完成',needs_review:false})+JSON.stringify({needs_review:true,feedback:'终稿无法识别'})}}]});};
  await assert.rejects(grade(c,{dataUrl:'data:image/png;base64,dGVzdA=='},new AbortController().signal),{code:'MANUAL_REVIEW_REQUIRED'});assert.equal(calls,1);
  calls=0;globalThis.fetch=async()=>{calls++;return Response.json({choices:[{message:{content:JSON.stringify(calls===1?{student_answer:'原文',feedback:'识别完成',needs_review:false}:good)}}]});};
  await assert.rejects(grade(c,{dataUrl:'data:image/png;base64,dGVzdA=='},new AbortController().signal),/改写/);assert.equal(calls,2);
  calls=0;const controller=new AbortController();
  globalThis.fetch=async()=>{calls++;return Response.json({choices:[{message:{content:JSON.stringify({...good,student_answer:'原文'})}}]});};
  await assert.rejects(grade(c,{dataUrl:'data:image/png;base64,dGVzdA=='},controller.signal,()=>{},()=>controller.abort()),{name:'AbortError'});assert.equal(calls,1);
 }finally{globalThis.fetch=original;}
});

test('Spark request uses catalog API model mapping and local model discovery reads actual service IDs',async()=>{
 const original=globalThis.fetch;
 try{
  let observed;
  globalThis.fetch=async(url,options)=>{observed={url,body:JSON.parse(options.body)};return Response.json({choices:[{message:{content:'OK'}}]});};
  await request({...config,provider:'spark',baseUrl:'https://spark-api-open.xf-yun.com/v1',model:'xf-spark-x2-flash'},null,'连接测试',new AbortController().signal);
  assert.equal(observed.body.model,'spark-x');assert.match(observed.url,/agent\/v1\/chat\/completions$/);
  globalThis.fetch=async(url)=>{observed=url;return Response.json({models:[{name:'vision-a'},{name:'vision-a'},{name:'text-b'}]});};
  assert.deepEqual(await listModels({...config,provider:'ollama',baseUrl:'http://127.0.0.1:11434'},new AbortController().signal),['vision-a','text-b']);
  assert.equal(observed,'http://127.0.0.1:11434/api/tags');
 }finally{globalThis.fetch=original;}
});

test('model service scope is independent of the bundled catalogue',()=>{
 assert.equal(modelScope({provider:'ollama',baseUrl:'http://127.0.0.1:11434'}),'local');
 assert.equal(modelScope({provider:'ollama',baseUrl:'http://192.168.1.10:11434'}),'lan');
 assert.equal(modelScope({provider:'custom',baseUrl:'http://192.168.1.10',modelScope:'lan'}),'lan');
});

test('console redacts credentials and signed source queries without storing image payloads in source summaries',()=>{
 const url=sourceSummary('https://user:pass@example.test/a.png?token=secret&student=123#anchor');
 assert.ok(!url.includes('secret')&&!url.includes('123')&&!url.includes('user')&&!url.includes('pass')&&!url.includes('anchor'));
 assert.ok(!sourceSummary('data:image/png;base64,PRIVATE-IMAGE').includes('PRIVATE-IMAGE'));
 assert.deepEqual(consoleValue({apiKey:'secret',nested:['Bearer secret','secret']},['secret']),{apiKey:'***',nested:['Bearer ***','***']});
 const complete={prompt:'a'.repeat(12000)+'secret',nested:Array.from({length:60},(_,i)=>({i,apiKey:'secret',value:'secret'}))};
 const output=consoleValue(complete,['secret'],{full:true});
 assert.equal(output.prompt.length,12003);assert.equal(output.nested.length,60);
 assert.ok(output.nested.every(v=>v.apiKey==='***'&&v.value==='***'));
});
test('autoResumeError only retries pre-click page changes and rejected score fills',()=>{
 for(const message of [
  '页面未接受填入的分数，已停止提交',
  '图片读取期间页面发生变化',
  '读取时图片或页面发生变化，请重试',
  '读取时答题图片发生变化，请稍后重试',
  'AI 评分期间答题图片或页面已变化，未执行填分提交',
  '填分后答题图片已变化，未点击提交',
  '填分后页面已刷新，未执行提交',
  '阅卷页面已刷新，未执行旧页面的指令',
  '分数框所在页面已刷新，未点击提交',
  '分数框已被替换或填分凭据失效，未点击提交',
  '提交前分数为空或发生变化，未点击提交',
  '填分指令已过期，未写入分数',
  '分数框不可用，请检查页面状态',
  '分数框类型已变化',
  '分数框不是可编辑控件',
  '选中的控件当前不可用',
 ])assert.equal(autoResumeError(new Error(message)),true,message);
 for(const message of [
  '余额不足，API 请求失败',
  '等待下一份答题图片超时，任务已暂停。',
  '提交按钮不可用',
  '提交页面已刷新，已停止以避免误提交',
  '填分后检测到手动输入，未点击提交',
  '检测到阅卷页面已切到另一道题，已暂停。请回到原来的题目再继续。',
  '页面来源已变化，请重新选择 DOM',
  'DOM 定位已失效或不唯一，请暂停任务并重新选择',
  '选中的元素类型发生变化，请重新选择',
  '页面指令超时',
 ])assert.equal(autoResumeError(new Error(message)),false,message);
 assert.equal(autoResumeError(Object.assign(new Error('图片读取期间页面发生变化'),{code:'QUESTION_CHANGED'})),false,'question switches are never automatic');
 assert.equal(autoResumeError(Object.assign(new Error('提交按钮不可用'),{code:'SUBMIT_BLOCKED'})),true,'definite pre-click blockage is safe to retry');
 assert.ok(AUTO_RESUME_LIMIT>=3);
 assert.equal(autoResumeError(undefined),false);
});
