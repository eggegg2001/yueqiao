// API Key at-rest encryption. Keys live in chrome.storage.local (a LevelDB
// inside the browser profile), so a disk-scanning trojan searching for "sk-…"
// would otherwise read every key in plain text. Every stored key is wrapped in
// AES-256-GCM with a random per-profile master key. The master key is itself
// stored locally, so this defeats plain-text scanning, not a targeted attacker
// who already reads and decrypts this extension's storage.
const PREFIX='enc:v1:',KEY_FIELD='vaultRoot';
const b64=bytes=>btoa(String.fromCharCode(...bytes));
const unb64=text=>Uint8Array.from(atob(text),ch=>ch.charCodeAt(0));
let keyPromise=null;
async function masterKey(){
  if(!crypto?.subtle)return null;
  if(!keyPromise)keyPromise=(async()=>{
    const stored=(await chrome.storage.local.get(KEY_FIELD))[KEY_FIELD];
    if(typeof stored==='string'&&stored){
      try{return await crypto.subtle.importKey('raw',unb64(stored),{name:'AES-GCM'},false,['encrypt','decrypt']);}catch{}
    }
    const raw=crypto.getRandomValues(new Uint8Array(32));
    const key=await crypto.subtle.importKey('raw',raw,{name:'AES-GCM'},false,['encrypt','decrypt']);
    await chrome.storage.local.set({[KEY_FIELD]:b64(raw)});
    return key;
  })().catch(error=>{keyPromise=null;throw error;});
  return keyPromise;
}
export const isSealed=value=>typeof value==='string'&&value.startsWith(PREFIX);
export async function sealText(value){
  const text=String(value??'');
  if(!text||isSealed(text))return text;
  const key=await masterKey();if(!key)return text;
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const body=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},key,new TextEncoder().encode(text)));
  const packed=new Uint8Array(iv.length+body.length);packed.set(iv);packed.set(body,iv.length);
  return PREFIX+b64(packed);
}
export async function openText(value){
  const text=String(value??'');
  if(!isSealed(text))return text;
  try{
    const key=await masterKey();if(!key)return '';
    const packed=unb64(text.slice(PREFIX.length));
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:packed.slice(0,12)},key,packed.slice(12));
    return new TextDecoder().decode(plain);
  }catch{return '';}
}
const KEY_FIELDS=['apiKey','ocrApiKey'];
async function mapFields(object,fn){
  if(!object||typeof object!=='object')return object;
  const copy={...object};let changed=false;
  for(const field of KEY_FIELDS){
    if(!(field in copy))continue;
    const next=await fn(copy[field]);
    if(next!==copy[field])changed=true;
    copy[field]=next;
  }
  return changed?copy:object;
}
export const sealConfig=config=>mapFields(config,sealText);
export const openConfig=config=>mapFields(config,openText);
export async function sealProfiles(profiles){return Promise.all((profiles||[]).map(profile=>mapFields(profile,sealText)));}
export async function openProfiles(profiles){return Promise.all((profiles||[]).map(profile=>mapFields(profile,openText)));}
