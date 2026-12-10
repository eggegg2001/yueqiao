export function restartCount(value) {
  if(value===null||value===undefined||String(value).trim()==='')throw Error('请填写本次阅卷份数');
  const count=Number(value);
  if(!Number.isSafeInteger(count)||count<1)throw Error('阅卷份数必须是大于 0 的整数');
  return count;
}
export function prepareRestart(task) {
  if(task.tabClosed)throw Error('绑定的标签页已关闭，请新建任务');
  if(task.status!=='completed')throw Error('仅已结束的任务可以重新开始');
  return {count:'',preparedAt:Date.now()};
}
export function startRunSession(task) {
  if(task.restartPlan)return {startedAt:Date.now(),startSubmitted:task.submitted,limit:restartCount(task.restartPlan.count)};
  if(task.status==='paused'&&task.runSession){runLimitReached(task);return task.runSession;}
  return {startedAt:Date.now(),startSubmitted:task.submitted,limit:restartCount(task.config?.paperCount)};
}
export function runLimitReached(task) {
  const limit=restartCount(task.runSession?.limit),start=task.runSession.startSubmitted;
  if(!Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(task.submitted)||task.submitted<start)throw Error('任务阅卷进度无效，请重新配置本次阅卷份数');
  return task.submitted-start>=limit;
}
export function taskProgress(task){
  const session=task.runSession;
  const value=session?session.limit:task.config?.paperCount,total=Number(value);
  return {done:Math.max(0,task.submitted-(session?.startSubmitted||0)),total:Number.isSafeInteger(total)&&total>0?total:null};
}
export function changeTaskTotal(task,value){
  const total=restartCount(value),{done}=taskProgress(task);
  if(total<done)throw Error(`总份数不能小于已阅卷的 ${done} 份`);
  return {config:{...task.config,paperCount:String(total)},...(task.runSession?{runSession:{...task.runSession,limit:total}}:{})};
}
