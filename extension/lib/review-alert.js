// An offscreen extension document can play sound when the panel is closed or the
// grading tab is in the background. Chrome disposes it after 30 seconds of silence.
// The alarm loops until stopped, so the player stays alive while it rings.
const url=chrome.runtime.getURL('review-alert.html');
let creating=null;
const contexts=()=>chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT'],documentUrls:[url]});
// Closing belongs to the service worker: an offscreen document asking to close
// itself can race the message that is still being answered.
async function closeDocument(){
  try{if((await contexts()).length)await chrome.offscreen.closeDocument();}catch{}
}
export async function playReviewAlert(eventId){
  if(!creating)creating=(async()=>{
    if(!(await contexts()).length)await chrome.offscreen.createDocument({url:'review-alert.html',reasons:['AUDIO_PLAYBACK'],justification:'需要人工复核时持续播放提示音，直到教师处理这份答卷。'});
  })().finally(()=>{creating=null;});
  await creating;
  const response=await chrome.runtime.sendMessage({target:'review-alert',type:'PLAY_REVIEW_ALERT',eventId});
  if(!response?.ok)throw Error(response?.error||'未能播放人工复核提示音');
}
export async function stopReviewAlert(eventId){
  // Nothing ringing: do not open an offscreen document just to tell it to stop.
  if(!(await contexts()).length)return;
  await chrome.runtime.sendMessage({target:'review-alert',type:'STOP_REVIEW_ALERT',eventId}).catch(()=>{});
  await closeDocument();
}

// The sidebar can be closed with the window, so the alarm has to be visible on
// the browser itself: a badged icon and a system notification that survives until
// the teacher deals with the paper.
const BADGE='!',DEFAULT_TITLE='阅桥：有答卷等待人工复核';
export async function showReviewBadge(text=BADGE,title=DEFAULT_TITLE){
  try{
    await chrome.action.setBadgeBackgroundColor({color:'#b42318'});
    await chrome.action.setBadgeText({text});
    await chrome.action.setTitle({title:text?title:'打开阅桥'});
  }catch{}
}
export async function clearReviewBadge(){
  try{
    await chrome.action.setBadgeText({text:''});
    await chrome.action.setTitle({title:'打开阅桥'});
  }catch{}
}
// Blink a few times so the change catches the eye, then leave it lit.
export async function blinkReviewBadge(times=6,title=DEFAULT_TITLE){
  for(let i=0;i<times;i++){
    await showReviewBadge(i%2?'':BADGE,title);
    await new Promise(resolve=>setTimeout(resolve,600));
  }
  await showReviewBadge(BADGE,title);
}
export async function notifyReview(taskId,title,message){
  try{
    await chrome.notifications.create(`review-${taskId}`,{
      type:'basic',iconUrl:'icons/yueqiao-128.png',title,message,
      // Stays in the system tray until the teacher dismisses or opens it.
      requireInteraction:true,priority:2,
      buttons:[{title:'打开阅桥'}],
    });
  }catch{}
}
export async function clearReviewNotification(taskId){
  try{if(taskId)await chrome.notifications.clear(`review-${taskId}`);}catch{}
}
export async function reviewSoundEnabled(){
  try{const stored=await chrome.storage.local.get('reviewSound');return stored.reviewSound!==false;}catch{return true;}
}
export async function setReviewSound(enabled){
  await chrome.storage.local.set({reviewSound:enabled!==false});
}
