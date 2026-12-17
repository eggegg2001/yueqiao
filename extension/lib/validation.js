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
// Scoring and recognition are two separate connections, so their signatures stay
// apart: the panel has to name the model that still needs a test, and switching
// "先识别文字后请求阅卷" on or off is not itself a change of any connection.
export async function connectionParts(config){
  const c={...DEFAULT_CONFIG,...config};
  const scoring=await digest(stable(connection(c))),ocr=await digest(stable(connection(ocrConfig(c))));
  return {scoring,ocr,signature:await digest(stable({scoring,ocr}))};
}
export async function connectionSignature(config){
  return (await connectionParts(config)).signature;
}
// Only what decides whether this question is graded right: the question material,
// the answer key, the criteria, the full score and the three page targets. Rounds,
// aggregation, reflection and OCR mode are scoring preferences — the questionnaire
// edits them on its first page, so they must never discard a finished trial.
const trialFields=['material','reference','rubric','maxScore','subject','grade','questionType','examples','otherRequirements','imageTarget','scoreTargets','submitTarget'];
export async function trialSignature(config){
  const c={...DEFAULT_CONFIG,...config};
  return digest(stable({connection:await connectionSignature(c),grading:Object.fromEntries(trialFields.map(key=>[key,c[key]]))}));
}
// A key test is still good for the scoring model when the half it recorded matches
// the current connection. Older records only carry the combined digest, so compare
// that whole digest for them.
export function scoringConnectionHolds(tested,parts){
  return Boolean(tested) && (tested.scoringSignature===undefined ? tested.signature===parts.signature : tested.scoringSignature===parts.scoring);
}
// The recognition model counts as tested only when the test run actually reached it.
export function ocrConnectionHolds(tested,parts){
  return Boolean(tested?.ocrSignature) && tested.ocrSignature===parts.ocr;
}
export async function updateValidation(task,config){
  const parts=await connectionParts(config),trial=await trialSignature(config),tested=task.keyTest;
  // A key test covers the scoring model and, when it ran in OCR mode, the recognition
  // model too. Retire only the half that really changed; the other half was tested
  // and still holds, so a scoring-only edit leaves the whole test alone.
  if(tested){
    if(!scoringConnectionHolds(tested,parts))task.keyTest=null;
    else if(tested.ocrSignature && tested.ocrSignature!==parts.ocr)task.keyTest={...tested,ocrSignature:null,signature:parts.signature};
  }
  if(task.trial && task.trial.signature!==trial){task.trial=null;if(!['running','completed'].includes(task.status))task.status='draft';}
}
