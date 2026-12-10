(() => {
  const played=new Map();
  let queue=Promise.resolve();
  async function beep(){
    const context=new AudioContext();
    let timeout;
    try{
      await Promise.race([context.resume(),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('浏览器未允许播放提示音')),2000);})]);
      clearTimeout(timeout);
      if(context.state!=='running')throw Error('浏览器未允许播放提示音');
      const start=context.currentTime+.03;
      for(let i=0;i<3;i++){
        const tone=context.createOscillator(),gain=context.createGain(),at=start+i*.3;
        tone.type='sine';tone.frequency.value=1100;
        gain.gain.setValueAtTime(0,at);
        gain.gain.linearRampToValueAtTime(.2,at+.008);
        gain.gain.setValueAtTime(.2,at+.13);
        gain.gain.linearRampToValueAtTime(0,at+.16);
        tone.connect(gain);gain.connect(context.destination);tone.start(at);tone.stop(at+.17);
      }
      await new Promise(resolve=>setTimeout(resolve,900));
    }finally{clearTimeout(timeout);await context.close();}
  }
  chrome.runtime.onMessage.addListener((message,sender,respond)=>{
    if(sender.id!==chrome.runtime.id||message?.target!=='review-alert'||message.type!=='PLAY_REVIEW_ALERT'||typeof message.eventId!=='string')return false;
    let result=played.get(message.eventId);
    if(!result){
      result=queue.then(beep).then(()=>({ok:true}),error=>({ok:false,error:error.message}));
      queue=result.then(()=>{});played.set(message.eventId,result);
      if(played.size>128)played.delete(played.keys().next().value);
    }
    result.then(respond);return true;
  });
})();
