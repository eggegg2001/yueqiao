import {apiUrl,digest,DEFAULT_CONFIG} from './core.js';
import {resolveModelConfig,ocrConfig} from './models.js';

// Fields that only change how the next paper is treated can be saved mid-run.
// Review settings belong here: they are read per paper and never re-run a paper
// that is already being graded.
const liveFields=new Set(['material','reference','rubric','examples','otherRequirements','subject','grade','questionType','maxScore','cardDelay','nextTimeout','reviewBelow','reviewPolicy','retryTimes','retryFallback','retryAggregation']);
export const isLiveConfigUpdate=input=>Object.keys(input).every(key=>liveFields.has(key));

const stable=value=>JSON.stringify(value,(_,v)=>v && !Array.isArray(v) && typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
function connection(config){
  const c=resolveModelConfig(config);
  let endpoint;try{endpoint=apiUrl(c);}catch{endpoint=String(c.baseUrl||'').trim();}
  return {provider:c.provider,endpoint,model:String(c.model||'').trim(),apiKey:String(c.apiKey||'').trim()};
}
// Hash credentials as part of identity, without persisting them in validation records.
export async function connectionSignature(config){
  const c={...DEFAULT_CONFIG,...config};
  return digest(stable({scoring:connection(c),ocr:c.gradingMode==='ocr'?connection(ocrConfig(c)):null}));
}
export async function trialSignature(config){
  const c={...DEFAULT_CONFIG,...config};
  const fields=['material','reference','rubric','maxScore','subject','grade','questionType','examples','otherRequirements','rounds','aggregation','reflectionEnabled','gradingMode','imageTarget','scoreTargets','submitTarget'];
  return digest(stable({connection:await connectionSignature(c),grading:Object.fromEntries(fields.map(key=>[key,c[key]]))}));
}
export async function updateValidation(task,config){
  const connection=await connectionSignature(config),trial=await trialSignature(config);
  if(task.keyTest && task.keyTest.signature!==connection)task.keyTest=null;
  if(task.trial && task.trial.signature!==trial){task.trial=null;if(!['running','completed'].includes(task.status))task.status='draft';}
}
