import {apiUrl} from './core.js';
import {PROVIDERS,requiresKey,ocrConfig,modelScope} from './models.js';

export async function makeModelProfile(config,ocr=false) {
  const c=ocr?ocrConfig(config):config;
  const provider=c.provider,model=String(c.model || '').trim(),baseUrl=String(c.baseUrl || '').trim().replace(/\/+$/,'');
  const apiKey=String(c.apiKey || '').trim();
  if(!PROVIDERS[provider] || !model || (requiresKey(provider)&&!apiKey))return null;
  try{apiUrl({...c,baseUrl,model});}catch{return null;}
  return {id:crypto.randomUUID(),provider,baseUrl,model,apiKey,modelScope:modelScope(c)};
}

export function publicModelProfile(profile) {
  const {id,name,provider,baseUrl,model,updatedAt}=profile;
  return {id,name,provider,baseUrl,model,updatedAt,modelScope:modelScope(profile),hasKey:Boolean(profile.apiKey)};
}

export function modelProfilePatch(profile,ocr=false) {
  return ocr?{ocrModelProfileId:profile.id,ocrProvider:profile.provider,ocrBaseUrl:profile.baseUrl,ocrModel:profile.model,ocrApiKey:profile.apiKey,clearOcrKey:!profile.apiKey,ocrModelScope:modelScope(profile)}
    :{modelProfileId:profile.id,provider:profile.provider,baseUrl:profile.baseUrl,model:profile.model,apiKey:profile.apiKey,clearKey:!profile.apiKey,modelScope:modelScope(profile)};
}

export function sameModelConnection(a,b) {
  return ['provider','model','apiKey'].every(key=>String(a[key]||'').trim()===String(b[key]||'').trim()) && String(a.baseUrl||'').trim().replace(/\/+$/,'')===String(b.baseUrl||'').trim().replace(/\/+$/,'');
}

// New tasks reference an independent profile ID; legacy tasks match credentials too.
export function modelProfileChange(config,profile,replacement=null) {
  const patch={};
  for(const ocr of [false,...(config.gradingMode==='ocr'?[true]:[])]) {
    const c=ocr?ocrConfig(config):config;
    const id=config[ocr?'ocrModelProfileId':'modelProfileId'];
    if(id?id!==profile.id:!sameModelConnection(c,profile))continue;
    Object.assign(patch,replacement?modelProfilePatch(replacement,ocr):ocr?{ocrModelProfileId:'',ocrModel:'',ocrApiKey:'',clearOcrKey:true}:{modelProfileId:'',model:'',apiKey:'',clearKey:true});
  }
  return Object.keys(patch).length?patch:null;
}

export function invalidateModelTests(task) {
  task.keyTest=null;task.trial=null;
  if(task.status!=='completed')task.status='draft';
  task.phase='';task.error='';
}
