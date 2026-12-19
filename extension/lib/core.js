import { PROVIDERS, modelInfo, imageCapable, requiresKey, resolveModelConfig, ocrConfig } from './models.js';
import './i18n.js';
const tr=(text,vars)=>globalThis.__yueI18n?globalThis.__yueI18n.t(text,vars):(vars?text.replace(/\{(\w+)\}/g,(m,k)=>k in vars?String(vars[k]):m):text);
export { PROVIDERS } from './models.js';

export class ManualReviewError extends Error {
  // The model usually answers with a usable score and a confidence even when it
  // asks for review. Pausing discards that answer, so keep it on the error and
  // show it, otherwise the teacher sees a reason with no number to check.
  constructor(reason, detail = {}){
    super(tr('需要人工复核：{reason}',{reason:String(reason).slice(0,300)}));
    this.name='ManualReviewError';
    this.code='MANUAL_REVIEW_REQUIRED';
    this.review = { reason: String(reason).slice(0,2000), ...detail };
  }
}

export const DEFAULT_CONFIG = {
  material: '', reference: '', rubric: '', maxScore: '',
  provider: 'deepseek', baseUrl: PROVIDERS.deepseek.url, model: PROVIDERS.deepseek.model,
  apiKey: '', keyVersion: '', modelProfileId: '', ocrModelProfileId: '', requestTimeout: 240, cardDelay: 0, nextTimeout: 600, paperCount: '',
  rounds: 1, scoreTargets: [], imageTarget: null, submitTarget: null, questionTarget: null,
  subject:'', grade:'', questionType:'', examples:'', otherRequirements:'',
  gradingMode:'image', aggregation:'average',
  // Below this self-reported confidence the paper is handled by reviewPolicy:
  // ask a teacher, keep the answer, or ask the model again. 0 turns the check off.
  // The default is a 80% floor: anything less confident waits for a teacher.
  reviewBelow: 0.8,
  // 'review' pauses for a teacher | 'trust' fills as returned | 'retry' asks again.
  reviewPolicy: 'retry',
  // Extra attempts when reviewPolicy is 'retry'. 1 means two answers in total
  // (the first one plus one more); 5 means six. The first answer always joins
  // the aggregation below.
  retryTimes: 2,
  // How the first answer and all retries are combined: 'review' = stop for a
  // teacher when the total spread exceeds half the max score (otherwise average),
  // 'average' | 'mode' | 'modeReview' (mode, or stop when no unique mode) | 'confidence'.
  // The default is modeReview: take the mode, and let a teacher decide a tie.
  retryAggregation: 'modeReview',
  ocrProvider:'qwen', ocrBaseUrl:PROVIDERS.qwen.url, ocrModel:PROVIDERS.qwen.model, ocrApiKey:'', ocrKeyVersion:'',
};

// Ranges shared by task validation, saved defaults and the settings page.
const CONFIG_RANGES = { requestTimeout:[10,240], cardDelay:[0,59], nextTimeout:[5,1800] };
const MAX_RETRY_TIMES = 5;

// Round and clamp instead of rejecting, so an old or hand-edited value can never
// block a run: the contract says retryTimes is clamped to 1..5.
export function retryAttempts(config){
  const value=Math.round(Number(config?.retryTimes));
  return Number.isFinite(value)?Math.min(MAX_RETRY_TIMES,Math.max(1,value)):1;
}

// Dice overlap over character bigrams. Used to tell "the same question with a
// different answer card" (small drift) from "a different question" (new stem).
export function textSimilarity(a,b){
  const norm=value=>String(value??'').replace(/\s+/g,'');
  const left=norm(a),right=norm(b);
  if(left===right)return 1;
  if(left.length<2||right.length<2)return 0;
  const grams=value=>{const counts=new Map();for(let i=0;i<value.length-1;i++){const gram=value.slice(i,i+2);counts.set(gram,(counts.get(gram)||0)+1);}return counts;};
  const leftGrams=grams(left),rightGrams=grams(right);
  let shared=0;
  for(const [gram,count] of leftGrams)shared+=Math.min(count,rightGrams.get(gram)||0);
  return 2*shared/(left.length-1+right.length-1);
}

export function apiUrl(config, purpose = 'chat') {
  config = resolveModelConfig(config);
  const raw = String(config.baseUrl || '').trim().replace(/\/+$/, '');
  // Relay addresses are usually pasted as `host` or `host/v1`; assume HTTPS.
  const value = !raw || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url;
  try { url = new URL(value); } catch { throw new Error('请输入有效的 API 地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('API 地址只支持不含账号、查询参数或锚点的 HTTP / HTTPS 地址');
  }
  // Allow pasting a full chat endpoint, and avoid duplicating its suffix.
  const root = value.replace(/\/(chat\/completions|responses|models|api\/chat|api\/tags)$/, '');
  if (config.provider === 'ollama') return root + (purpose === 'models' ? '/api/tags' : '/api/chat');
  return root + (purpose === 'models' ? '/models' : /\/responses$/.test(value)?'/responses':'/chat/completions');
}

// Relays frequently publish only the versioned path. Try the address as given
// first, then the /v1 form, so pasting a bare host still finds the models.
export function modelListUrls(config) {
  const primary = apiUrl(config, 'models'), urls = [primary];
  if (config.provider === 'ollama') return urls;
  try {
    const path = new URL(primary).pathname.replace(/\/+$/, '');
    if (!/\/(v\d+|api\/v\d+)\/models$/.test(path)) {
      const alternate = primary.replace(/\/models$/, '/v1/models');
      if (alternate !== primary) urls.push(alternate);
    }
  } catch {}
  return urls;
}

export function validateConfig(c,{runtime=true}={}) {
  if (!c.imageTarget || !c.submitTarget || !c.scoreTargets?.length) throw new Error('请先选择图片、分数框和提交按钮');
  if (c.scoreTargets.length !== 1) throw new Error('每个任务只能选择一个分数框，请重新选择');
  if (!c.reference?.trim()) throw new Error('请填写参考答案');
  // 评分标准 is optional: 参考答案 alone is enough to grade.
  const max = Number(c.maxScore);
  if (!Number.isFinite(max) || max <= 0) throw new Error('满分必须大于 0');
  validateModelSettings(c,true);
  validateScoringSettings(c);
  // A formal run has to state its timing explicitly; a trial may leave it blank.
  for (const [key, [min, maxValue]] of Object.entries(CONFIG_RANGES)) {
    if(!runtime && key!=='requestTimeout')continue;
    if (String(c[key] ?? '').trim() === '' || !Number.isFinite(Number(c[key])) || Number(c[key]) < min || Number(c[key]) > maxValue) throw new Error(`${key} 超出允许范围`);
  }
}

// True when the current scoring settings can never pause a paper for manual
// review: the confidence floor is off, the model is fully trusted, or retries
// end with an aggregation that never stops (average / mode / confidence). A model
// asking for review itself (needs_review) follows the same setting: when this is
// true, the decision is left to the teacher's configuration and the AI cannot
// pause the run on its own.
export function neverReviews(c) {
  const config = { ...DEFAULT_CONFIG, ...(c || {}) };
  const floor = Number(config.reviewBelow || 0);
  if (!(floor > 0)) return true;
  const policy = config.reviewPolicy || 'review';
  if (policy === 'trust') return true;
  if (policy !== 'retry') return false;
  const aggregation = config.retryAggregation || 'modeReview';
  return aggregation !== 'review' && aggregation !== 'modeReview';
}

// 页面刷新、图片更新或控件重渲染导致的一次性核对失败：没有点击提交，重新读取并填分即可恢复，
// 不应把整个任务停成"已暂停"等人值守。切题、手动改分、定位失效等需要人处理的情况不在其列。
const AUTO_RESUME_ERRORS = [
  /图片读取期间页面发生变化/,
  /读取时图片或页面发生变化/,
  /读取时答题图片发生变化/,
  /AI 评分期间答题图片或页面已变化/,
  /填分后答题图片已变化/,
  /页面未接受填入的分数/,
  /分数框所在页面已刷新/,
  /填分后页面已刷新/,
  /阅卷页面已刷新，未执行旧页面的指令/,
  /分数框已被替换或填分凭据失效/,
  /提交前分数为空或发生变化/,
  /填分指令已过期/,
  /分数框不可用，请检查页面状态/,
  /分数框类型已变化/,
  /分数框不是可编辑控件/,
  /选中的控件当前不可用/,
];
// 模型服务波动或返回残缺内容：等几秒后把同一张答卷重新请求一遍即可恢复，
// 不应把任务停成"已暂停"等人值守。余额不足、Key 无效、请求格式错误等
// 重试不会好转的错误不在其列，仍立即暂停并提醒。
const RETRYABLE_AI_ERRORS = [
  /无法连接模型服务/,
  /模型请求超过 \d+ 秒/,
  /模型接口未返回有效 JSON/,
  /模型接口没有返回可读取的回答/,
  /AI 未返回完整的评分 JSON/,
  /AI 返回的 needs_review/,
  /AI 回复缺少学生作答/,
  /AI 返回的 confidence/,
  /AI 返回了无效或超出范围的分数/,
  /AI 返回的分项总分超过满分/,
  /分项数量错误/,
  /识别模型未返回有效的学生作答 JSON/,
  /模型回复未完成/,
  /Responses 接口未返回已完成的回复/,
];
export function transientAiError(error) {
  if (!error) return false;
  if (error.code === 'MANUAL_REVIEW_REQUIRED' || error.code === 'QUESTION_CHANGED') return false;
  if (error.code === 'MODEL_HTTP_ERROR') {
    const status = Number(error.status);
    return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
  }
  return RETRYABLE_AI_ERRORS.some(pattern => pattern.test(String(error.message || error)));
}
export const AUTO_RESUME_LIMIT = 5;
export function autoResumeError(error) {
  if (error?.code === 'QUESTION_CHANGED') return false;
  if (transientAiError(error)) return true;
  const message = String(error?.message || error || '');
  if (/手动输入|已切到另一道题|请重新选择|重新选择 DOM|页面来源已变化|DOM 定位已失效|Shadow DOM 已变化|选中的元素类型发生变化/.test(message)) return false;
  if (/提交按钮不可用|提交页面已刷新/.test(message)) return error?.code === 'SUBMIT_BLOCKED';
  return AUTO_RESUME_ERRORS.some(pattern => pattern.test(message));
}

// Scoring preferences are also saved as defaults for new tasks, where targets
// and criteria are absent. Blank timing fields mean "not filled in yet".
export function validateScoringSettings(c) {
  if (![1, 2, 3].includes(Number(c.rounds))) throw new Error('每题评分次数应为 1～3 次');
  if (!['average','median','min','max','mode','confidence'].includes(c.aggregation || 'average')) throw new Error('多轮合分方式无效');
  const reviewBelow=Number(c.reviewBelow||0);
  if(!Number.isFinite(reviewBelow) || reviewBelow<0 || reviewBelow>1) throw new Error('置信度复核条件应为 0～1 之间的数值');
  // Tasks saved before these settings existed have no key at all. Any other
  // unusable value (blank, null, wrong word) is a real mistake and is rejected.
  if(!['review','trust','retry'].includes(c.reviewPolicy===undefined?'review':c.reviewPolicy)) throw new Error('人工复核方式应为请求复核、完全信任 AI 或再次尝试');
  if(!['review','average','mode','modeReview','confidence'].includes(c.retryAggregation===undefined?'modeReview':c.retryAggregation)) throw new Error('多轮重试的合分方式无效');
  for (const [key, [min, maxValue]] of Object.entries(CONFIG_RANGES)) {
    if (String(c[key] ?? '').trim() === '') continue;
    if (!Number.isFinite(Number(c[key])) || Number(c[key]) < min || Number(c[key]) > maxValue) throw new Error(`${key} 超出允许范围`);
  }
}

export function validateModelSettings(c, credentials=false) {
  if (!c.model?.trim()) throw new Error('请填写评分模型 ID');
  if (!['image','ocr'].includes(c.gradingMode || 'image')) throw new Error('阅卷方式无效');
  apiUrl(c);
  if ((c.gradingMode || 'image')==='image' && !imageCapable(modelInfo(c))) throw new Error('该模型不支持 Base64 看图，请启用先识别再评分或选择视觉模型');
  if(credentials && requiresKey(c.provider) && !c.apiKey?.trim()) throw new Error('请填写评分模型 API Key');
  if(c.gradingMode==='ocr') {
    const ocr=ocrConfig(c);
    if(!ocr.model.trim()) throw new Error('请填写识别模型 ID');
    apiUrl(ocr);
    if(!imageCapable(modelInfo(ocr))) throw new Error('识别模型必须支持 Base64 图片');
    if(credentials && requiresKey(ocr.provider) && !ocr.apiKey.trim()) throw new Error('请填写识别模型 API Key');
  }
}

export {buildPrompt,buildOcrPrompt} from './prompts.js';

// Scan complete JSON objects while respecting strings and escaped quotes.
export function jsonObjects(text) {
  const results = [];
  let depth = 0, start = -1, quoted = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (depth && quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (depth && ch === '"') { quoted = true; continue; }
    if (ch === '{') { if (!depth) start = i; depth++; }
    if (ch === '}' && depth && --depth === 0) {
      try { results.push(JSON.parse(text.slice(start, i + 1))); } catch { /* A later complete object can still be valid. */ }
    }
  }
  return results;
}

function validateScores(scores, c) {
  if (!Array.isArray(scores) || scores.length !== c.scoreTargets.length) throw new Error(`分项数量错误，应有 ${c.scoreTargets.length} 个分数`);
  const max = Number(c.maxScore);
  for (const score of scores) {
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > max + 1e-8) throw new Error('AI 返回了无效或超出范围的分数');
  }
  if (scores.reduce((a, b) => a + b, 0) > max + 1e-7) throw new Error('AI 返回的分项总分超过满分');
  return scores;
}

// Keep whatever the model did return so the review card can show a number and a
// confidence instead of only prose. Never validated here: these values are shown
// to a teacher, not filled into the page.
function reviewDetail(v){
  const scores=Array.isArray(v.scores)?v.scores.filter(s=>typeof s==='number'&&Number.isFinite(s)):typeof v.score==='number'&&Number.isFinite(v.score)?[v.score]:[];
  const confidence=typeof v.confidence==='number'&&Number.isFinite(v.confidence)&&v.confidence>=0&&v.confidence<=1?v.confidence:null;
  return { scores, confidence, student_answer: typeof v.student_answer==='string'?v.student_answer.slice(0,20000):'' };
}

export function parseResult(text, c) {
  const candidates = jsonObjects(text).filter(v => v && ('scores' in v || 'score' in v || v.needs_review === true));
  if (!candidates.length) throw new Error('AI 未返回完整的评分 JSON，请检查模型和提示词');
  const v = candidates.at(-1);
  if (typeof v.needs_review !== 'boolean') throw new Error('AI 返回的 needs_review 必须是 true 或 false');
  if (v.needs_review === true && !neverReviews(c)) throw new ManualReviewError(v.feedback || '模型无法可靠识别当前图片', reviewDetail(v));
  const scores = v.scores ?? (c.scoreTargets.length === 1 ? [v.score] : null);
  validateScores(scores, c);
  if (typeof v.student_answer !== 'string' || typeof v.feedback !== 'string' || !v.feedback.trim()) throw new Error('AI 回复缺少学生作答或有效评分理由');
  if(!v.student_answer.trim() && scores.some(score=>score!==0)) throw new Error('AI 将空白作答判为非零分，已停止，请人工核对');
  if (typeof v.confidence !== 'number' || !Number.isFinite(v.confidence) || v.confidence < 0 || v.confidence > 1) throw new Error('AI 返回的 confidence 应为 0～1 的数字');
  return { student_answer: v.student_answer, feedback: v.feedback, scores, confidence: v.confidence, needs_review: false };
}

export function aggregateResults(results, c) {
  if (results.length === 1) return results[0];
  // 取置信度最高的一轮：整份结果都来自同一个模型回复，不跨轮拼接。
  let best=0;
  for(let i=1;i<results.length;i++) if(Number(results[i].confidence)>Number(results[best].confidence)) best=i;
  const scores = results[0].scores.map((_, i) => {
    const values=results.map(r=>r.scores[i]).sort((a,b)=>a-b),mean=values.reduce((a,b)=>a+b,0)/values.length;
    let raw=mean;
    if(c.aggregation==='median') raw=values.length%2 ? values[(values.length-1)/2] : (values[values.length/2-1]+values[values.length/2])/2;
    if(c.aggregation==='min') raw=values[0];
    if(c.aggregation==='max') raw=values.at(-1);
    if(c.aggregation==='confidence') raw=results[best].scores[i];
    if(c.aggregation==='mode') {
      const counts=new Map();for(const v of values) counts.set(v,(counts.get(v)||0)+1);
      const maxCount=Math.max(...counts.values()),modes=[...counts].filter(([,n])=>n===maxCount);
      if(modes.length===1) raw=modes[0][0]; // No unique mode: use the average.
    }
    return Number(raw.toFixed(8));
  });
  // Keep the range and total checks after aggregation.
  validateScores(scores, c);
  return { student_answer: results[0].student_answer, feedback: results.map((r, i) => `第 ${i + 1} 轮：${r.feedback}`).join('\n\n'),
    scores, confidence: c.aggregation==='confidence' ? Number(results[best].confidence) : results.reduce((s, r) => s + r.confidence, 0) / results.length,
    needs_review: false, rounds: results, aggregation:c.aggregation || 'average', ...(c.aggregation==='confidence'?{confidenceRound:best+1}:{}) };
}

export async function digest(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
}

export function redact(text, key = '') {
  let value = String(text || '未知错误');
  if (key) value = value.split(key).join('***');
  return value.replace(/Bearer\s+[^\s"',}]+/gi, 'Bearer ***').replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***').slice(0, 800);
}
