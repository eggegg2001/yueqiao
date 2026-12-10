export function defaultTaskName(tasks) {
  const used=new Set(tasks.map(t=>t.name.trim().toLocaleLowerCase()));
  for(let index=1;;index++){const name=`阅卷任务 ${index}`;if(!used.has(name.toLocaleLowerCase()))return name;}
}
export function validateTaskName(name,tasks,id) {
  const value=String(name||'').trim();
  if(!value || value.length>80)throw Error('任务名称需为 1～80 个字');
  if(tasks.some(t=>t.id!==id&&t.name.trim().toLocaleLowerCase()===value.toLocaleLowerCase()))throw Error('阅卷任务不能重名');
  return value;
}
