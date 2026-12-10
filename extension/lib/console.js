// Keep diagnostic values useful without recording credentials or signed image URLs.
export function sourceSummary(value) {
  if(String(value).startsWith('data:'))return String(value).split(',')[0]+',（原图内容单独预览）';
  try{const url=new URL(value);url.username='';url.password='';url.hash='';for(const key of [...url.searchParams.keys()])url.searchParams.set(key,'已隐藏');return url.href;}catch{return String(value || '').slice(0,2000);}
}
export function consoleValue(value,keys=[],{full=false}={}) {
  if(Array.isArray(value))return (full?value:value.slice(0,40)).map(v=>consoleValue(v,keys,{full}));
  if(value && typeof value==='object')return Object.fromEntries((full?Object.entries(value):Object.entries(value).slice(0,50)).map(([k,v])=>[k,/^(authorization|apiKey|ocrApiKey|token|password)$/i.test(k)?'***':consoleValue(v,keys,{full})]));
  if(typeof value!=='string')return value;
  let text=value;for(const key of keys.filter(Boolean).sort((a,b)=>b.length-a.length))text=text.split(key).join('***');
  text=text.replace(/Bearer\s+[^\s"',}]+/gi,'Bearer ***').replace(/sk-[A-Za-z0-9_-]{8,}/g,'sk-***');
  return full?text:text.slice(0,8000);
}
export function previewTrace(event){
  const {search,external,...value}=event,details=consoleValue(event.details||{}),text=JSON.stringify(details);
  return {...value,details:text.length>32768?{摘要:text.slice(0,32768),完整内容:'请在完整日志页查看'}:details,partial:true};
}
export function targetDetails(target) {
  return {角色:({image:'答题图片',score:'分数框',submit:'提交按钮'})[target?.kind],元素:target?.tag,类型:target?.inputType || '',定位链:target?.chain || [],框架:target?.frameId,页面来源:target?.frameOrigin};
}
