(() => {
  if(window.top!==window || !globalThis.chrome?.runtime?.id || globalThis.__yueExecutionInstalled)return;
  globalThis.__yueExecutionInstalled=true;
  let observer,task=null,revision=0,polling=false,lastUpdate=0,archiveBusy=false,archiveAfter=0;
  const images=new Map(),openDetails=new Set(),events=new Map(),detailContents=new Map();
  const windows={chat:{title:'运行动态'},debug:{title:'运行日志'}};
  let pendingUpdate=null,debugDirty=false,chatDirty=false;
  const dragging=()=>Object.values(windows).some(p=>p.drag||p.resize);
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const short=v=>{const text=String(v||'').replace(/\s+/g,' ').trim();return text.length>70?text.slice(0,70)+'…':text;};
  const send=async(type,extra={})=>{const response=await chrome.runtime.sendMessage({type,id:task?.id,...extra});if(!response?.ok)throw Error(response?.error||'无法读取执行记录');return response.data;};
  const reduced=()=>matchMedia('(prefers-reduced-motion: reduce)').matches;
  const messageMotion={duration:240,easing:'cubic-bezier(.23,1,.32,1)'};
  function stopChatScroll(){
    const p=windows.chat,feed=p.root?.querySelector('.feed');
    if(!feed)return;
    p.scrolling=false;feed.scrollTo({top:feed.scrollTop,behavior:'instant'});
  }
  function followChat(smooth=true){
    const p=windows.chat;if(!p.root)return;
    const feed=p.root.querySelector('.feed');
    if(p.collapsed||!p.visible)return;
    const top=Math.max(0,feed.scrollHeight-feed.clientHeight);
    if(Math.abs(feed.scrollTop-top)<1)return;
    p.scrolling=smooth&&!reduced();
    feed.scrollTo({top,behavior:p.scrolling?'smooth':'instant'});
    p.root.querySelector('.follow').hidden=true;
  }
  const styles=`
    .heading h2{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    :host{all:initial;position:fixed;z-index:2147483645;color-scheme:light;display:block;font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1a1c1f}
    *{box-sizing:border-box}[hidden]{display:none!important}button{font:inherit;color:inherit;cursor:pointer}button:focus-visible,summary:focus-visible,header:focus-visible{outline:2px solid #737373;outline-offset:-3px}
    .window{font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#1a1c1f;height:100%;display:flex;flex-direction:column;background:#fff;border:1px solid #e8e8e8;border-radius:16px;box-shadow:0 16px 56px #0002,0 3px 12px #0001;overflow:hidden}
    header{display:flex;align-items:center;gap:10px;padding:12px 14px;min-height:64px;cursor:grab;touch-action:none;user-select:none;flex:none}header:active{cursor:grabbing}h2{font-size:15px;font-weight:600;margin:0;letter-spacing:-.3px}.heading{flex:1;min-width:0}.drag-hint{display:block;color:#767676;font-size:11px;line-height:1.5}.grip{width:8px;height:18px;flex:none;background:radial-gradient(circle,#969696 1px,transparent 1.2px) 0 0/4px 6px;opacity:.8}.status{font-size:12px;color:#656565;white-space:nowrap}.status.active{color:#267044}
    .header-button{border:0;background:#f6f6f6;border-radius:8px;min-width:38px;height:28px;padding:0 7px;font-size:12px}.header-button:hover{background:#ededed}.header-button:active{background:#e3e3e3}:host([data-dragging]) .window{box-shadow:0 22px 64px #0003,0 4px 16px #0002}
    .feed{overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:4px 16px 18px;flex:1;min-height:0}.entry{margin-top:16px}.role{font-size:12px;color:#656565;margin-bottom:5px}.bubble{padding:10px 12px;background:#f0f0f0;border-radius:12px;overflow-wrap:anywhere}.me{margin-left:38px}.me .role{text-align:right}.ai{margin-right:26px}.ai .bubble{padding:14px 16px}.system{font-size:12px;color:#656565;margin:12px 0}.error{color:#b42318}.score{font-size:20px;font-weight:600;margin-bottom:3px}p{margin:0;white-space:pre-wrap}img.answer{display:block;max-width:100%;max-height:170px;object-fit:contain;margin:8px auto 0;border-radius:6px;background:white}.image-state{display:block;font-size:12px;color:#656565;margin-top:8px}
    .message-time{display:block;margin-top:5px;color:#656565;font-size:11px;line-height:1.5;font-variant-numeric:tabular-nums}.me .message-time{text-align:right}
    details>summary{cursor:pointer;list-style:none}summary::-webkit-details-marker{display:none}.more{font-size:12px;color:#767676;display:block;margin-top:6px}details[open] .more{display:none}.full{font:12px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;white-space:pre-wrap;overflow-wrap:anywhere;margin:10px 0 0;padding:10px;background:#f6f6f6;border-radius:8px;max-height:280px;overflow:auto}
    .waiting{color:#767676}.waiting-time{margin-top:4px;font-size:12px;color:#656565;font-variant-numeric:tabular-nums}.empty{text-align:center;color:#767676;padding:32px 0;font-size:12px}.follow{position:absolute;bottom:12px;left:50%;transform:translateX(-50%);padding:6px 12px;border:1px solid #e3e3e3;border-radius:20px;background:#fff;box-shadow:0 2px 8px #0001;font-size:12px}
    .debug-toolbar{display:flex;gap:10px;align-items:center;padding:0 14px 10px;flex:none;font-size:12px;color:#656565}.debug-toolbar button{margin-left:auto}.debug-context{font:11px/1.6 Consolas,"SFMono-Regular","Microsoft YaHei",monospace;padding:10px 12px;margin:0 14px 10px;background:#f6f6f6;border-radius:8px;white-space:pre-wrap;overflow-wrap:anywhere;flex:none}.debug-feed{padding:0 14px 14px}.debug-event{margin:0 0 10px;padding:10px 12px;background:#f6f6f6;border-radius:8px;font:12px/1.7 Consolas,"SFMono-Regular","Microsoft YaHei",monospace;overflow-wrap:anywhere}.debug-event.error,.debug-event.uncertain{background:#fff0ee}.event-meta{color:#656565;font-size:11px;font-variant-numeric:tabular-nums}.debug-event strong{display:block;font-weight:600;margin:4px 0}.debug-event pre{font:inherit;white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0 0}.archive-error{padding:0 14px 10px;font-size:12px;color:#b42318}.debug-live{font:12px/1.6 Consolas,"Microsoft YaHei",monospace;padding:0 14px 12px;color:#656565;flex:none}
    .reply-label{font-size:12px;color:#656565;margin-top:12px;margin-bottom:4px}.confidence{font-size:12px;color:#656565;margin-top:4px}.detail-trigger{display:inline-flex;align-items:center;border:1px solid #cfcfcf;border-radius:7px;padding:5px 12px;margin-top:12px;background:white;color:#343434;font-size:12px;min-height:30px}.detail-trigger:hover{background:#e5e5e5}.close-window{flex:none}.runtime-detail{padding:0;border:0;border-radius:16px;width:min(720px,calc(100vw - 32px));max-height:84dvh;background:white;color:#1a1c1f;box-shadow:0 20px 80px #0003}.runtime-detail::backdrop{background:#0005}.runtime-detail header{cursor:default;position:sticky;top:0;background:white}.runtime-detail pre{font:13px/1.8 Consolas,"Microsoft YaHei",monospace;white-space:pre-wrap;overflow-wrap:anywhere;padding:0 20px 20px;margin:0}.runtime-detail[open]{animation:detail-enter 180ms cubic-bezier(.23,1,.32,1)}@keyframes detail-enter{from{opacity:0;transform:scale(.97)}to{opacity:1;transform:none}}@media(max-width:600px){header{gap:6px;padding:12px}.status{display:none}}@media(prefers-reduced-motion:reduce){.runtime-detail[open]{animation:none}}
    .resize-handle{position:absolute;right:3px;bottom:3px;display:grid;place-items:center;width:26px;height:26px;padding:3px;border:0;border-radius:5px;background:#fff;color:#767676;cursor:nwse-resize;touch-action:none;z-index:2}.resize-handle:hover,.resize-handle:active{background:#ededed;color:#343434}.resize-handle:focus-visible{outline:2px solid #737373;outline-offset:1px}.resize-handle svg{width:20px;height:20px;pointer-events:none}:host([data-resizing]){user-select:none}:host([data-resizing]) .window{pointer-events:none}
    :host([data-collapsed]) header{min-height:64px}:host([data-collapsed]) .feed,:host([data-collapsed]) .debug-toolbar,:host([data-collapsed]) .debug-context,:host([data-collapsed]) .archive-error,:host([data-collapsed]) .debug-live,:host([data-collapsed]) .follow,:host([data-collapsed]) .resize-handle{display:none}
  `;
  const imageStyles=`.answer-slot{position:relative;display:grid;place-items:center;height:170px;width:100%;margin:8px auto 0;overflow:hidden;border-radius:6px;background:#fff;color:#656565;contain:layout paint}.answer-slot img.answer{position:absolute;inset:0;width:100%;height:100%;max-width:none;max-height:none;margin:0;object-fit:contain}.answer-slot .image-state{margin:0;padding:12px;text-align:center}.feed{overflow-anchor:none;scrollbar-gutter:stable}`;
  function bounds(p,x,y){return {x:Math.max(12,Math.min(x,innerWidth-p.size.w-12)),y:Math.max(12,Math.min(y,innerHeight-p.size.h-12))};}
  function paintDrag(p){
    // Pointer bursts share one compositor update; never read layout here.
    p.dragFrame=0;if(!p.drag||!p.drag.next)return;
    const {x,y}=p.drag.next;p.position={x,y};
    p.host.style.transform=`translate3d(${x-p.drag.x}px,${y-p.drag.y}px,0)`;
  }
  function finishDrag(p,key){
    if(!p.drag)return;
    cancelAnimationFrame(p.dragFrame);paintDrag(p);
    const point=p.position||{x:p.drag.x,y:p.drag.y};p.position=point;p.drag=null;
    p.host.style.left=point.x+'px';p.host.style.top=point.y+'px';p.host.style.transform='';p.host.style.willChange='';p.host.removeAttribute('data-dragging');
    void persist(key);
    flushUpdates();
  }
  function flushUpdates(){
    if(!dragging()){
      if(pendingUpdate){const latest=pendingUpdate;pendingUpdate=null;update(latest.state,latest.select);}
      else if(debugDirty){debugDirty=false;renderDebug();void syncArchive();}
      if(chatDirty&&task)renderChat(false);
    }
  }
  function resizeTo(p,w,h){
    const r=p.position||p.host.getBoundingClientRect(),maxW=Math.max(1,innerWidth-r.x-12),maxH=Math.max(1,innerHeight-r.y-12);
    p.customSize={w:Math.min(maxW,Math.max(Math.min(280,maxW),w)),h:Math.min(maxH,Math.max(Math.min(220,maxH),h))};
    p.size={...p.customSize};p.host.style.width=p.size.w+'px';p.host.style.height=p.size.h+'px';
  }
  function paintResize(p){
    p.resizeFrame=0;if(!p.resize?.next)return;
    resizeTo(p,p.resize.next.w,p.resize.next.h);
  }
  function finishResize(p,key){
    if(!p.resize)return;
    cancelAnimationFrame(p.resizeFrame);paintResize(p);p.resize=null;p.host.removeAttribute('data-resizing');
    void persist(key);flushUpdates();
  }
  function place(){
    if(!windows.chat.host)return;
    const wide=innerWidth>=1050,total=Math.min(1136,innerWidth-40),normalHeight=Math.min(680,innerHeight-24);
    const stackedHeight=Math.max(64,Math.min(340,(innerHeight-36)/2));
    const ch=windows.chat.collapsed?64:wide?normalHeight:stackedHeight,dh=windows.debug.collapsed?64:wide?normalHeight:stackedHeight;
    const sizes=wide?{chat:{w:400,h:Math.min(ch,520),x:(innerWidth-total)/2,y:(innerHeight-Math.min(ch,520))/2},debug:{w:total-416,h:dh,x:(innerWidth-total)/2+416,y:(innerHeight-dh)/2}}:{chat:{w:Math.min(480,innerWidth-24),h:ch,x:(innerWidth-Math.min(480,innerWidth-24))/2,y:(innerHeight-ch-dh-12)/2},debug:{w:Math.min(640,innerWidth-24),h:dh,x:(innerWidth-Math.min(640,innerWidth-24))/2,y:(innerHeight-ch-dh-12)/2+ch+12}};
    const visible=Object.entries(windows).filter(([,p])=>p.visible);
    if(visible.length===1){const [key,p]=visible[0],s=sizes[key];s.h=p.collapsed?64:key==='chat'?Math.min(520,normalHeight):normalHeight;s.x=(innerWidth-s.w)/2;s.y=(innerHeight-s.h)/2;}
    for(const [key,p] of Object.entries(windows)){
      if(!p.host)continue;
      if(p.drag||p.resize)continue;
      const s=sizes[key];
      if(p.customSize){s.w=Math.min(p.customSize.w,Math.max(1,innerWidth-24));s.h=p.collapsed?64:Math.min(p.customSize.h,Math.max(1,innerHeight-24));if(visible.length===1){s.x=(innerWidth-s.w)/2;s.y=(innerHeight-s.h)/2;}}
      if(p.size?.w!==s.w)p.host.style.width=s.w+'px';
      if(p.size?.h!==s.h)p.host.style.height=s.h+'px';p.size={w:s.w,h:s.h};
      const point=bounds(p,p.position?.x??s.x,p.position?.y??s.y);if(p.position)p.position=point;
      if(p.host.style.left!==point.x+'px')p.host.style.left=point.x+'px';
      if(p.host.style.top!==point.y+'px')p.host.style.top=point.y+'px';
    }
  }
  function persist(key){
    if(!task)return;const p=windows[key],r=p.position||p.host.getBoundingClientRect();
    const message={id:task.id,window:key,position:{x:r.x,y:r.y,collapsed:p.collapsed,auto:!p.position,...(p.customSize?{width:p.customSize.w,height:p.customSize.h}:{})}};
    // Rapid collapse/expand or keyboard moves must persist in interaction order.
    p.persistQueue=(p.persistQueue||Promise.resolve()).then(()=>send('EXECUTION_POSITION',message)).catch(()=>{});
    return p.persistQueue;
  }
  function raise(p){if(!p.visible)return;try{p.host.hidePopover();p.host.showPopover();for(const w of Object.values(windows))if(w.detailHost?.matches(':popover-open')){w.detailHost.hidePopover();w.detailHost.showPopover();}}catch{}}
  function releasePreviewImages(){
    images.clear();
    for(const slot of windows.chat.root?.querySelectorAll('[data-image]')||[]){delete slot.dataset.imageState;slot.innerHTML='<span class="image-state">图片按需加载</span>';}
  }
  function hideWindow(p){closeDetail(p);p.visible=false;if(p===windows.chat)releasePreviewImages();else p.root?.querySelector('.feed').replaceChildren();if(p.host){p.host.style.display='none';try{p.host.hidePopover();}catch{}}}
  function closeDetail(p){if(!p.detailHost)return;p.detailHost.hidden=true;p.detailHost.style.display='none';try{p.detailHost.hidePopover();}catch{}p.detailTrigger?.focus({preventScroll:true});}
  function showDetail(p,trigger){
    if(!p.detailHost){
      p.detailHost=document.createElement('div');p.detailHost.dataset.yueRuntimeDetail='';
      p.detailHost.setAttribute('popover','manual');
      p.detailHost.style.cssText='all:initial;position:fixed;inset:0;margin:auto;width:min(720px,calc(100vw - 32px));height:fit-content;max-height:84dvh;padding:0;border:0;background:transparent;overflow:visible;z-index:2147483647;color-scheme:light';
      p.detailRoot=p.detailHost.attachShadow({mode:'open'});
      p.detailRoot.innerHTML=`<style>${styles}.runtime-detail{display:block;width:100%;max-height:84dvh;overflow:auto}.runtime-detail header{display:flex;align-items:center;justify-content:space-between;z-index:1}.close-detail{margin-left:auto;flex:none}</style><section class="runtime-detail" role="dialog" aria-modal="false" aria-label="详细内容"><header><h2>详细内容</h2><button class="header-button close-detail" type="button" aria-label="关闭详细内容">关闭</button></header><pre></pre></section>`;
      globalThis.__yueI18n?.observe(p.detailRoot);
      p.detailRoot.querySelector('.close-detail').addEventListener('click',()=>closeDetail(p));
      p.detailHost.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closeDetail(p);}});
    }
    if(!p.detailHost.isConnected)document.documentElement.append(p.detailHost);
    p.detailRoot.querySelector('pre').textContent=detailContents.get(trigger.dataset.full)||'';p.detailTrigger=trigger;
    p.detailHost.hidden=false;p.detailHost.style.display='block';try{p.detailHost.showPopover();}catch{}
    if(!reduced())p.detailRoot.querySelector('.runtime-detail').animate([{opacity:0,transform:'translateY(4px) scale(.98)'},{opacity:1,transform:'none'}],{duration:180,easing:'cubic-bezier(.23,1,.32,1)'});
    p.detailRoot.querySelector('.close-detail').focus({preventScroll:true});
  }
  function ensureWindow(key){
    const p=windows[key];
    if(p.host){if(!p.host.isConnected)document.documentElement.append(p.host);return;}
    p.host=document.createElement('div');p.host.dataset[key==='chat'?'yueExecution':'yueExecutionDebug']='';
    p.host.style.cssText='all:initial;position:fixed;inset:auto;max-width:none;max-height:none;margin:0;padding:0;border:0;background:transparent;overflow:visible;z-index:2147483646;display:block';
    p.root=p.host.attachShadow({mode:'open'});
    p.visible=key!=='debug';p.host.style.display=p.visible?'block':'none';
    p.root.innerHTML=`<style>${styles}${imageStyles}</style><section class="window" role="dialog" aria-modal="false" aria-label="${p.title}"><header tabindex="0" aria-label="点击拖动${p.title}，也可用方向键移动"><span class="grip" aria-hidden="true"></span><div class="heading"><h2>${p.title}</h2><span class="drag-hint">点击拖动 · 右下角缩放</span></div><span class="status"></span><button class="header-button toggle" type="button" aria-label="收起${p.title}" aria-expanded="true">收起</button><button class="header-button close-window" type="button" aria-label="关闭${p.title}">关闭</button></header>${key==='debug'?'<div class="debug-toolbar"><span class="event-count">0 条记录</span><button class="header-button export" type="button">查看完整日志</button></div><pre class="debug-context"></pre><p class="archive-error" role="status" hidden></p>':''}<div class="feed ${key==='debug'?'debug-feed':''}" ${key==='chat'?'role="log" aria-live="polite" aria-relevant="additions text"':'role="region" aria-label="完整技术日志" tabindex="0"'}></div>${key==='debug'?'<div class="debug-live"></div>':''}<button class="follow" type="button" hidden>查看最新</button><button class="resize-handle" type="button" aria-label="调整${p.title}大小" title="拖动调整大小，也可用方向键微调"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M7 19 19 7M13 19 19 13"/></svg></button></section>`;
    globalThis.__yueI18n?.observe(p.root);
    document.documentElement.append(p.host);try{p.host.setAttribute('popover','manual');if(p.visible)p.host.showPopover();}catch{}
    const header=p.root.querySelector('header');
    header.addEventListener('pointerdown',e=>{
      if(e.button!==0 || e.target.closest('button')||dragging())return;
      if(key==='chat')stopChatScroll();
      for(const animation of p.host.getAnimations())animation.cancel();
      raise(p);const r=p.host.getBoundingClientRect();p.drag={pointerId:e.pointerId,x:r.x,y:r.y,dx:e.clientX-r.x,dy:e.clientY-r.y};p.host.style.willChange='transform';p.host.toggleAttribute('data-dragging',true);header.setPointerCapture(e.pointerId);
    });
    header.addEventListener('pointermove',e=>{
      if(!p.drag||e.pointerId!==p.drag.pointerId)return;
      p.drag.next=bounds(p,e.clientX-p.drag.dx,e.clientY-p.drag.dy);
      if(!p.dragFrame)p.dragFrame=requestAnimationFrame(()=>paintDrag(p));
    });
    const finish=e=>{if(p.drag&&e.pointerId===p.drag.pointerId)finishDrag(p,key);};
    header.addEventListener('pointerup',finish);header.addEventListener('pointercancel',finish);header.addEventListener('lostpointercapture',finish);
    header.addEventListener('keydown',e=>{
      const steps={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};if(e.target!==header||!steps[e.key])return;
      if(p.drag)return;
      e.preventDefault();const r=p.position||p.host.getBoundingClientRect(),[x,y]=steps[e.key],step=e.shiftKey?40:10;
      p.position=bounds(p,r.x+x*step,r.y+y*step);place();void persist(key);
    });
    const resize=p.root.querySelector('.resize-handle');
    resize.addEventListener('pointerdown',e=>{
      if(e.button!==0||p.collapsed||dragging())return;
      e.preventDefault();e.stopPropagation();if(key==='chat')stopChatScroll();
      for(const animation of p.host.getAnimations())animation.cancel();
      raise(p);const r=p.host.getBoundingClientRect();p.position={x:r.x,y:r.y};
      p.resize={pointerId:e.pointerId,x:e.clientX,y:e.clientY,w:r.width,h:r.height};
      p.host.toggleAttribute('data-resizing',true);resize.setPointerCapture(e.pointerId);
    });
    resize.addEventListener('pointermove',e=>{
      if(!p.resize||e.pointerId!==p.resize.pointerId)return;
      p.resize.next={w:p.resize.w+e.clientX-p.resize.x,h:p.resize.h+e.clientY-p.resize.y};
      if(!p.resizeFrame)p.resizeFrame=requestAnimationFrame(()=>paintResize(p));
    });
    const finishSize=e=>{if(p.resize&&e.pointerId===p.resize.pointerId)finishResize(p,key);};
    for(const event of ['pointerup','pointercancel','lostpointercapture'])resize.addEventListener(event,finishSize);
    resize.addEventListener('keydown',e=>{
      const steps={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
      if(!steps[e.key]||dragging()||p.collapsed)return;
      e.preventDefault();e.stopPropagation();if(key==='chat')stopChatScroll();
      for(const animation of p.host.getAnimations())animation.cancel();
      const r=p.host.getBoundingClientRect(),[x,y]=steps[e.key],step=e.shiftKey?40:10;
      p.position={x:r.x,y:r.y};resizeTo(p,r.width+x*step,r.height+y*step);void persist(key);
    });
    p.root.querySelector('.toggle').addEventListener('click',()=>{if(key==='chat')stopChatScroll();p.collapsed=!p.collapsed;if(key==='chat'){if(p.collapsed)releasePreviewImages();else renderChat(false);}else{if(p.collapsed)p.root.querySelector('.feed').replaceChildren();else renderDebug();}syncWindow(p);place();void persist(key);});
    p.root.querySelector('.close-window').addEventListener('click',()=>{if(key==='chat')stopChatScroll();hideWindow(p);place();});
    p.root.addEventListener('click',e=>{const trigger=e.target.closest('[data-full]');if(trigger)showDetail(p,trigger);});
    const feed=p.root.querySelector('.feed');
    feed.addEventListener('scroll',()=>{p.root.querySelector('.follow').hidden=p.collapsed||p.scrolling||feed.scrollHeight-feed.scrollTop-feed.clientHeight<60;});
    if(key==='chat'){
      feed.addEventListener('scrollend',()=>{p.scrolling=false;p.root.querySelector('.follow').hidden=p.collapsed||feed.scrollHeight-feed.scrollTop-feed.clientHeight<60;});
      for(const type of ['wheel','touchstart','pointerdown'])feed.addEventListener(type,()=>{if(p.scrolling)stopChatScroll();},{passive:true});
      feed.addEventListener('keydown',e=>{if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(e.key))stopChatScroll();});
    }
    p.root.querySelector('.follow').addEventListener('click',()=>{if(key==='chat')followChat();else feed.scrollTop=feed.scrollHeight;});
    if(key==='debug')p.root.querySelector('.export').addEventListener('click',()=>void exportLogs());
    if(p.visible&&!reduced())p.host.animate([{opacity:0,transform:'translateY(6px) scale(.98)'},{opacity:1,transform:'none'}],{duration:200,easing:'cubic-bezier(.23,1,.32,1)'});
  }
  function syncWindow(p){
    p.host.toggleAttribute('data-collapsed',Boolean(p.collapsed));const button=p.root.querySelector('.toggle');
    button.textContent=p.collapsed?'展开':'收起';button.setAttribute('aria-expanded',String(!p.collapsed));button.setAttribute('aria-label',`${p.collapsed?'展开':'收起'}${p.title}`);
  }
  function ensure(){
    for(const key of Object.keys(windows)){ensureWindow(key);syncWindow(windows[key]);}place();
    if(observer)return;
    observer=new MutationObserver(()=>{
      const root=document.documentElement;if(!root)return;
      for(const p of Object.values(windows))if(p.host&&!p.host.isConnected){
        root.append(p.host);observer.observe(root,{childList:true});if(p.visible)raise(p);place();
      }
    });
    observer.observe(document,{childList:true});observer.observe(document.documentElement,{childList:true});
  }
  function image(hash){return `<div class="answer-slot" data-image="${esc(hash)}"><span class="image-state" role="status">获取图片…</span></div>`;}
  function details(id,summary,full){detailContents.set(id,String(full||''));return `${summary}<button class="detail-trigger" type="button" data-full="${esc(id)}">详细</button>`;}
  function messageTime(at){
    const date=new Date(at);
    if(!Number.isFinite(date.getTime()))return '';
    return `<time class="message-time" datetime="${date.toISOString()}" title="${esc(date.toLocaleString())}">${date.toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit'})}</time>`;
  }
  function updateWaitTimes(root){
    for(const node of root?.querySelectorAll('[data-wait-since]')||[]){
      const elapsed=Math.max(0,Math.floor((Date.now()-Number(node.dataset.waitSince))/1000));
      const text=`${elapsed} 秒${node.dataset.aiWait==='true'&&task.requestTimeout?` / 超时 ${task.requestTimeout} 秒`:''}`;
      if(node.textContent!==text)node.textContent=text;
    }
  }
  function entry(id,at,role,body,cls='',showTime=true){return {id,at,html:`<article class="entry ${cls}" data-entry="${esc(id)}">${role?`<div class="role">${esc(role)}</div>`:''}<div class="bubble">${body}</div>${showTime?messageTime(at):''}</article>`};}
  function messages(t){
    const rows=[],start=t.consoleRun.startedAt;
    for(const turn of t.conversation||[]){
      rows.push(entry(turn.id+'-me',turn.startedAt,'',details(turn.id+'-prompt',`<p>${turn.stage==='ocr'?'请识别这张答题卡。':'请按评分标准阅卷。'}</p>`+(turn.hasImage?image(turn.imageHash):''),turn.prompt),'me'));
      const candidate=turn.reply?.scores || (typeof turn.reply?.score==='number'?[turn.reply.score]:null);
      const scores=Array.isArray(candidate)&&candidate.every(n=>typeof n==='number'&&Number.isFinite(n))?candidate:null;
      const summary=turn.state==='waiting'?`<p class="waiting">思考中</p><p class="waiting-time" data-wait-since="${turn.startedAt}" data-ai-wait="true"></p>`:turn.error?`<p class="error">${esc(turn.error)}</p>`:`${turn.reply?.needs_review?'<p class="error">需人工复核</p>':''}${scores?`<p class="score">${esc(Number(scores.reduce((a,b)=>a+b,0).toFixed(8)))}分</p>`:''}${typeof turn.reply?.confidence==='number'?`<p class="confidence">${Math.round(turn.reply.confidence*100)}% · 置信度</p>`:''}${turn.reply?.student_answer?`<p class="reply-label">学生作答</p><p>${esc(turn.reply.student_answer)}</p>`:''}<p class="reply-label">评分依据</p><p>${esc(turn.reply?.feedback || '已收到回复')}</p>`;
      rows.push(entry(turn.id+'-ai',turn.completedAt||turn.startedAt+.1,turn.model,turn.state==='waiting'?summary:details(turn.id+'-reply',summary,turn.error || turn.rawReply),'ai',turn.state!=='waiting'));
    }
    if(t.error){
      const at=t.traceErrorAt||(t.consoleEvents||[]).findLast(event=>event.phase==='task'&&event.status==='error')?.at||(t.conversation||[]).findLast(turn=>turn.error)?.completedAt||start;
      rows.push({id:'task-error',at,html:`<div class="system error" data-entry="task-error">${esc(t.error)}${messageTime(at)}</div>`});
    }
    return rows.sort((a,b)=>a.at-b.at);
  }
  function hydrateImage(hash,entry){
    if(dragging()){chatDirty=true;return;}
    if(entry.state==='loading')return;
    for(const slot of windows.chat.root?.querySelectorAll('[data-image]')||[]){
      if(slot.dataset.image!==hash||slot.dataset.imageState===entry.state)continue;
      slot.dataset.imageState=entry.state;
      if(entry.state==='ready'){
        const img=entry.image.parentElement?entry.image.cloneNode():entry.image;
        slot.replaceChildren(img);
      }else slot.querySelector('.image-state').textContent=entry.state==='missing'?'图片缓存已释放':'图片暂不可用';
    }
  }
  async function loadImage(hash){
    if(!hash||document.hidden||!windows.chat.visible||windows.chat.collapsed)return;
    if(images.has(hash)){hydrateImage(hash,images.get(hash));return;}
    const entry={state:'loading'},owner=task.id;images.set(hash,entry);
    const current=()=>owner===task?.id&&images.get(hash)===entry;
    try{
      const data=await send('EXECUTION_IMAGE',{hash});if(!current())return;
      if(data){
        const img=new Image();img.className='answer';img.alt='本次答题卡图片';img.src=data;
        await img.decode();if(!current())return;
        entry.image=img;entry.state='ready';
      }else entry.state='missing';
    }catch{if(!current())return;entry.state='error';}
    hydrateImage(hash,entry);
  }
  function renderChat(changed){
    if(document.hidden||!windows.chat.visible||windows.chat.collapsed){chatDirty=true;return;}
    chatDirty=false;
    const p=windows.chat,root=p.root;if(!root)return;
    const feed=root.querySelector('.feed'),follow=changed||p.scrolling||feed.scrollHeight-feed.scrollTop-feed.clientHeight<80;
    const reading=!follow?[...feed.children].find(n=>n.getBoundingClientRect().bottom>feed.getBoundingClientRect().top):null;
    const anchor=reading?{id:reading.dataset.entry,top:reading.getBoundingClientRect().top}:null;
    for(const node of feed.querySelectorAll('details')){if(node.open)openDetails.add(node.dataset.detail);else openDetails.delete(node.dataset.detail);}
    detailContents.clear();
    const rows=messages(task),wanted=new Set(rows.map(r=>r.id)),entrances=[];
    let contentChanged=false;
    for(const node of [...feed.children])if(!wanted.has(node.dataset.entry)){node.remove();contentChanged=true;}
    rows.forEach((row,index)=>{
      let node=[...feed.children].find(n=>n.dataset.entry===row.id);
      if(node?.dataset.html!==row.html){
        const animateMessage=!changed&&follow&&p.visible&&!p.collapsed&&(!node||row.id.endsWith('-ai')&&node.querySelector('.waiting'));
        const template=document.createElement('template');template.innerHTML=row.html;const replacement=template.content.firstElementChild;replacement.dataset.html=row.html;
        if(node)node.replaceWith(replacement);node=replacement;
        contentChanged=true;if(animateMessage)entrances.push(node);
      }
      if(feed.children[index]!==node)feed.insertBefore(node,feed.children[index]||null);
    });
    updateWaitTimes(root);
    entrances.forEach((node,index)=>{
      const gentle=reduced();
      const animation=node.animate(gentle?[{opacity:.5},{opacity:1}]:[{opacity:0,transform:'translateY(8px)'},{opacity:1,transform:'translateY(0)'}],{...messageMotion,duration:gentle?120:messageMotion.duration,delay:gentle?0:Math.min(index,2)*40,fill:'backwards'});
      animation.id='yue-message-enter';animation.finished.catch(()=>{});
    });
    if(!rows.length)feed.innerHTML='<p class="empty">等待阅卷 AI…</p>';
    if(changed)followChat(false);
    else if(follow&&contentChanged)followChat();
    else if(anchor){const retained=[...feed.children].find(n=>n.dataset.entry===anchor.id);if(retained)feed.scrollTop+=retained.getBoundingClientRect().top-anchor.top;}
    root.querySelector('.follow').hidden=follow||windows.chat.collapsed;
    // Retain each displayed image for as long as its message remains in the feed.
    const hashes=new Set([...feed.querySelectorAll('[data-image]')].map(n=>n.dataset.image));
    for(const hash of images.keys())if(!hashes.has(hash))images.delete(hash);
    for(const node of feed.querySelectorAll('[data-image]'))void loadImage(node.dataset.image);
  }
  function mergeEvents(list){for(const e of list||[])if(['run','trial'].includes(e.mode)&&(!events.has(e.id)||events.get(e.id).partial||!e.partial))events.set(e.id,e);const ordered=[...events.values()].sort((a,b)=>a.seq-b.seq);for(const e of ordered.slice(0,-200))events.delete(e.id);}
  function renderDebug(){
    if(!task||!windows.debug.root)return;
    if(document.hidden||!windows.debug.visible||windows.debug.collapsed){debugDirty=true;return;}
    if(dragging()){debugDirty=true;return;}debugDirty=false;
    const p=windows.debug,root=p.root,feed=root.querySelector('.feed'),follow=feed.scrollHeight-feed.scrollTop-feed.clientHeight<80;
    root.querySelector('.debug-context').textContent=`任务: ${task.name||task.id}\ntaskId: ${task.id}\n当前 runId: ${task.consoleRun.id}\nmode: ${task.consoleRun.mode}    startedAt: ${new Date(task.consoleRun.startedAt).toISOString()}`;
    const sorted=[...events.values()].sort((a,b)=>a.seq-b.seq);
    for(const node of [...feed.children])if(!events.has(node.dataset.event))node.remove();
    const shown=new Map([...feed.children].map(node=>[node.dataset.event,node]));
    for(const e of sorted){
      const existing=shown.get(e.id);
      if(existing && !(existing.dataset.partial==='true'&&!e.partial))continue;
      const node=existing||document.createElement('article');node.className='debug-event '+e.status;node.dataset.event=e.id;node.dataset.seq=e.seq;node.dataset.partial=String(Boolean(e.partial));
      node.innerHTML=`<div class="event-meta">#${e.seq} · ${esc(new Date(e.at).toLocaleTimeString('zh-CN',{hour12:false})+'.'+String(new Date(e.at).getMilliseconds()).padStart(3,'0'))} · ${esc(new Date(e.at).toISOString())} · [${esc(e.phase)} / ${esc(e.status)}]<br>runId: ${esc(e.runId)}</div><strong>${esc(e.message)}</strong><pre>${esc(JSON.stringify(e.details,null,2))}</pre>`;
      if(!existing){const last=feed.lastElementChild,next=last&&Number(last.dataset.seq)>e.seq?[...feed.children].find(n=>Number(n.dataset.seq)>e.seq):null;feed.insertBefore(node,next);}
    }
    root.querySelector('.event-count').textContent=`最近 ${sorted.length} 条 · 完整日志已保存`;
    const active=(task.conversation||[]).findLast(turn=>turn.startedAt>=task.consoleRun.startedAt&&turn.state==='waiting');
    root.querySelector('.debug-live').innerHTML=`status: ${esc(task.status)} · phase: ${esc(task.phase||'idle')}${['trial','running'].includes(task.status)?` · <span data-wait-since="${active?.startedAt||task.consoleRun.startedAt}" data-ai-wait="${Boolean(active)}"></span>`:''}`;
    if(follow)feed.scrollTop=feed.scrollHeight;root.querySelector('.follow').hidden=follow||p.collapsed;
  }
  async function syncArchive(){
    if(archiveBusy||!task||document.hidden||!windows.debug.visible||windows.debug.collapsed||archiveAfter>=(task.consoleSeq??Infinity))return;if(dragging()){debugDirty=true;return;}archiveBusy=true;
    const owner=task.id,requestedSeq=task.consoleSeq||0;
    try{
      const data=await send('EXECUTION_LOGS',{id:owner,afterSeq:archiveAfter});
      if(task?.id!==owner||data?.taskId!==owner)return;
      mergeEvents(data.events);archiveAfter=Math.max(requestedSeq,data.events.at(-1)?.seq||0);
      renderDebug();const warning=windows.debug.root.querySelector('.archive-error');warning.hidden=!task.consoleArchiveError;warning.textContent=task.consoleArchiveError||'';
    }catch(error){if(task?.id===owner){const node=windows.debug.root.querySelector('.archive-error');node.hidden=false;node.textContent='日志同步失败，将重试：'+error.message;}}
    finally{archiveBusy=false;if(task&&task.id!==owner)void syncArchive();}
  }
  async function exportLogs(){
    try{await send('EXECUTION_RECORDS');}
    catch(error){const node=windows.debug.root?.querySelector('.archive-error');if(node){node.hidden=false;node.textContent=error.message;}}
  }
  function update(t,select=false){
    if(!t?.consoleRun||t.consoleRun.mode==='test')return;
    const selectedId=pendingUpdate?.select?pendingUpdate.state.id:task?.id;
    if(selectedId&&selectedId!==t.id&&!select)return;
    const changed=task?.id!==t.id;
    if(!changed&&(t.revision||0)<revision)return;
    if(dragging()){
      // Keep grading messages current without rebuilding long feeds under the pointer.
      if(!pendingUpdate||pendingUpdate.state.id!==t.id||(t.revision||0)>=(pendingUpdate.state.revision||0))pendingUpdate={state:t,select:select||Boolean(pendingUpdate?.select)};
      return;
    }
    task=t;revision=t.revision||0;lastUpdate=Date.now();
    if(changed){
      stopChatScroll();
      hideWindow(windows.debug);
      for(const [key,p] of Object.entries(windows)){closeDetail(p);const saved=t[key==='chat'?'executionPosition':'executionDebugPosition'];p.customSize=Number.isFinite(saved?.width)&&Number.isFinite(saved?.height)?{w:saved.width,h:saved.height}:null;p.position=saved&&!saved.auto?{x:saved.x,y:saved.y}:null;p.collapsed=key==='debug'?true:Boolean(saved?.collapsed);if(p.root)p.root.querySelector('.feed').replaceChildren();}
      images.clear();openDetails.clear();
    }
    if(changed){archiveAfter=0;events.clear();detailContents.clear();windows.debug.root?.querySelector('.feed').replaceChildren();}
    ensure();mergeEvents(t.consoleEvents);renderChat(changed);renderDebug();void syncArchive();
    for(const p of Object.values(windows)){p.host.dataset.taskId=t.id;p.root.querySelector('h2').textContent=p.title+' · '+(t.name||t.id);const status=p.root.querySelector('.status');status.textContent=({trial:'试改中',running:'阅卷中',ready:'试改完成',paused:'已暂停',completed:'已结束',draft:t.error?'已停止':'待开始'})[t.status]||'';status.classList.toggle('active',['running','trial'].includes(t.status));}
    place();
  }
  function remove(){stopChatScroll();observer?.disconnect();observer=null;pendingUpdate=null;debugDirty=false;chatDirty=false;for(const p of Object.values(windows)){cancelAnimationFrame(p.dragFrame);cancelAnimationFrame(p.resizeFrame);p.dragFrame=p.resizeFrame=0;closeDetail(p);p.detailHost?.remove();p.detailHost=p.detailRoot=null;p.host?.remove();p.visible=false;p.host=p.root=null;p.size=null;p.position=null;p.drag=null;p.resize=null;p.customSize=null;}task=null;revision=0;images.clear();events.clear();}
  chrome.runtime.onMessage.addListener((message,sender)=>{
    if(sender.id!==chrome.runtime.id)return;
    if(message.type==='EXECUTION_UPDATE')update(message.task,Boolean(message.select));
    if(message.type==='EXECUTION_OPEN'){
      const key=message.window==='debug'?'debug':'chat',p=windows[key],wasOpen=task?.id===message.task.id&&p.host&&p.visible&&!p.collapsed;
      update(message.task,true);p.visible=true;p.host.style.display='block';p.collapsed=false;syncWindow(p);place();raise(p);p.root.querySelector('header').focus({preventScroll:true});
      if(key==='chat')renderChat(false);else{renderDebug();void syncArchive();}
      if(wasOpen&&!reduced()){for(const a of p.host.getAnimations())a.cancel();p.host.animate([{transform:'translateX(0)'},{transform:'translateX(-6px)'},{transform:'translateX(6px)'},{transform:'translateX(-3px)'},{transform:'translateX(0)'}],{duration:240,easing:'ease-in-out'});}
    }
    if(['START_PICK','STOP_PICK'].includes(message.type))for(const p of Object.values(windows))if(p.host)p.host.style.visibility=message.type==='START_PICK'?'hidden':'visible';
    if(message.type==='SET_MARKS')queueMicrotask(()=>{if(!dragging())for(const p of Object.values(windows))if(p.host&&p.visible)raise(p);});
    if(message.type==='EXECUTION_REMOVE'&&task?.id===message.id)remove();
  });
  addEventListener('resize',()=>{for(const [key,p] of Object.entries(windows)){finishDrag(p,key);finishResize(p,key);}place();});
  addEventListener('blur',()=>{for(const [key,p] of Object.entries(windows)){finishDrag(p,key);finishResize(p,key);}});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)releasePreviewImages();else if(task){renderChat(false);renderDebug();void syncArchive();}});
  chrome.runtime.sendMessage({type:'EXECUTION_STATE'}).then(r=>{if(r?.ok&&r.data)update(r.data);}).catch(()=>{});
  setInterval(()=>{
    if(document.hidden||!task||!windows.chat.root||dragging())return;
    for(const p of Object.values(windows))updateWaitTimes(p.root);
    if(archiveAfter<(task.consoleSeq||0))void syncArchive();
    if(polling||!['trial','running'].includes(task.status)||Date.now()-lastUpdate<15000)return;
    polling=true;void send('EXECUTION_STATE').then(t=>{if(t)update(t);}).catch(()=>{}).finally(()=>{polling=false;});
  },1000);
})();
