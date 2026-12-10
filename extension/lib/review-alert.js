// An offscreen extension document can play sound when the panel is closed or the
// grading tab is in the background. Chrome disposes it after 30 seconds of silence.
let creating=null;
export async function playReviewAlert(eventId){
  const url=chrome.runtime.getURL('review-alert.html');
  if(!creating)creating=(async()=>{
    const contexts=await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT'],documentUrls:[url]});
    if(!contexts.length)await chrome.offscreen.createDocument({url:'review-alert.html',reasons:['AUDIO_PLAYBACK'],justification:'需要人工复核时播放三声提示音，提醒用户返回阅卷任务。'});
  })().finally(()=>{creating=null;});
  await creating;
  const response=await chrome.runtime.sendMessage({target:'review-alert',type:'PLAY_REVIEW_ALERT',eventId});
  if(!response?.ok)throw Error(response?.error||'未能播放人工复核提示音');
}
