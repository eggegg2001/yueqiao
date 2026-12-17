(() => {
  if (!globalThis.chrome?.runtime?.onMessage) return;
  if (globalThis.__yueContentInstalled) return;
  globalThis.__yueContentInstalled = true;
  const documentToken = crypto.randomUUID();
  const protocol = 2, scoreWrites = new WeakMap();
  const imageStates=new WeakMap();let imageSequence=0;
  let picker = null;

  function uniqueSelector(node, root) {
    const valid = selector => { try { return root.querySelectorAll(selector).length === 1 && root.querySelector(selector) === node; } catch { return false; } };
    if (node.id && valid(`#${CSS.escape(node.id)}`)) return `#${CSS.escape(node.id)}`;
    for (const attr of ['data-testid', 'data-test', 'name', 'aria-label']) {
      if (node.getAttribute(attr)) {
        const s = `${node.localName}[${attr}=${JSON.stringify(node.getAttribute(attr))}]`;
        if (valid(s)) return s;
      }
    }
    const pieces = [];
    for (let item = node; item && item.nodeType === 1; item = item.parentElement) {
      const siblings = item.parentElement ? [...item.parentElement.children].filter(v => v.localName === item.localName) : [item];
      pieces.unshift(`${item.localName}:nth-of-type(${siblings.indexOf(item) + 1})`);
      const s = pieces.join(' > ');
      if (valid(s)) return s;
    }
    throw new Error('无法生成唯一 DOM 定位，请选择更明确的元素');
  }

  function descriptor(node, kind) {
    const chain = [];
    for (let item = node; item;) {
      const root = item.getRootNode();
      chain.unshift(uniqueSelector(item, root));
      item = root instanceof ShadowRoot ? root.host : null;
    }
    return { chain, tag: node.localName, inputType: node.getAttribute('type') || '', kind,
      label: (node.getAttribute('aria-label') || node.getAttribute('alt') || node.getAttribute('placeholder') || node.getAttribute('name') || node.textContent || node.localName).trim().slice(0, 100),
      frameUrl: location.href, frameOrigin: location.origin };
  }

  function resolveExact(target) {
    if (!target?.chain?.length || target.frameOrigin !== location.origin) throw new Error('页面来源已变化，请重新选择 DOM');
    let root = document, element;
    for (const [index, selector] of target.chain.entries()) {
      const matches = root.querySelectorAll(selector);
      if (matches.length !== 1) throw new Error('DOM 定位已失效或不唯一，请暂停任务并重新选择');
      element = matches[0];
      if (index < target.chain.length - 1) {
        if (!element.shadowRoot) throw new Error('Shadow DOM 已变化，请重新选择');
        root = element.shadowRoot;
      }
    }
    if (element.localName !== target.tag) throw new Error('选中的元素类型发生变化，请重新选择');
    return element;
  }

  function imageNodes(container) {
    return [...container.querySelectorAll('img')].filter(visible);
  }
  function resolve(target) {
    try { return resolveExact(target); }
    catch (error) {
      if (target?.kind !== 'image' || !target.imageAnchor) throw error;
      const anchor = resolveExact(target.imageAnchor), images = imageNodes(anchor);
      if (images.length !== 1) throw new Error('答题图片已变化且定位不唯一，请重新选择');
      return images[0];
    }
  }
  function imageDescriptor(node) {
    const value=descriptor(node,'image');
    if (node instanceof HTMLImageElement) {
      for (let anchor=node.parentElement;anchor && !['body','html'].includes(anchor.localName);anchor=anchor.parentElement) {
        if ((anchor.id || anchor.hasAttribute('data-testid') || anchor.hasAttribute('data-test')) && imageNodes(anchor).length===1) {
          value.imageAnchor=descriptor(anchor,'anchor');break;
        }
      }
    }
    return value;
  }

  function visible(node) {
    const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }

  function imageSource(node) {
    if (!visible(node)) throw new Error('答题图片当前不可见');
    if (node instanceof HTMLImageElement) {
      if (!node.complete || !node.naturalWidth) throw new Error('答题图片尚未加载完成');
      return node.currentSrc || node.src;
    }
    const match = getComputedStyle(node).backgroundImage.match(/^url\(["']?(.*?)["']?\)$/);
    if (match) return new URL(match[1], location.href).href;
    if(node.matches('canvas,object,embed,iframe'))throw new Error('不支持 canvas / PDF 画布');
    throw new Error('答题区域尚未显示单张背景图片');
  }

  function retryBrokenImage(node,state){
    if(!(node instanceof HTMLImageElement)||!node.complete)return;
    if(node.naturalWidth){state.failure=null;return;}
    const url=node.currentSrc||node.src;
    if(!/^https?:/i.test(url))return;
    const attr=node.getAttribute('srcset')?'srcset':'src';
    const value=node.getAttribute(attr);
    if(!value)return;
    const now=Date.now();
    if(state.failure?.url!==url)state.failure={url,next:now+2500,delay:5000};
    const failure=state.failure;
    if(now<failure.next)return;
    failure.next=now+failure.delay;
    failure.delay=Math.min(60000,failure.delay*2);
    // Let the browser select the same source with the page's own credentials
    // and referrer. Preserve the platform's signed URL and responsive markup.
    node.setAttribute(attr,value);
  }

  // A data URL contains the entire scan. The exact source stays in this frame;
  // a matching node revision identifies it in replies to the worker.
  function imageAddress(node,src){
    const state=imageStates.get(node);
    if(src.startsWith('data:')&&state){
      if(state.src!==src)throw new Error('读取时答题图片发生变化，请稍后重试');
      return 'inline-image:'+state.id+':'+state.revision;
    }
    return src;
  }
  function imageInfo(target,stateOnly=false,recover=false){
    const node=resolve(target);let state=imageStates.get(node);
    if(!state){
      state={id:++imageSequence,revision:0,src:null};imageStates.set(node,state);
      // Listener belongs to the node, so replaced answer nodes remain garbage
      // collectable. Loading the same URL still changes the revision.
      node.addEventListener('load',()=>{state.revision++;});
      node.addEventListener('error',()=>{state.revision++;});
    }
    if(recover)retryBrokenImage(node,state);
    const src=imageSource(node);
    if(state.src!==src){state.src=src;state.revision++;}
    const rect=node.getBoundingClientRect();
    return {...(stateOnly?{}:{src:imageAddress(node,src)}),documentToken,imageVersion:`${state.id}:${state.revision}`,intrinsicSize:Boolean(node.naturalWidth&&node.naturalHeight),width:node.naturalWidth||Math.round(rect.width),height:node.naturalHeight||Math.round(rect.height)};
  }

  function imagesAtPoint(x, y, path) {
    const containsPoint = node => {
      if (!(node instanceof HTMLImageElement) || !visible(node)) return false;
      const rect = node.getBoundingClientRect();
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };
    // Descend into open shadow hosts even when an unrelated overlay receives the click.
    const roots = new Set([document]);
    for (const node of path) if (node.getRootNode() instanceof ShadowRoot) roots.add(node.getRootNode());
    const hits = new Set();
    for (const root of roots) {
      for (const node of root.elementsFromPoint?.(x, y) || []) {
        hits.add(node);
        if (node.shadowRoot) roots.add(node.shadowRoot);
      }
    }
    const images = [...hits].filter(containsPoint);
    if (images.length) return images;
    // Hit-testing excludes pointer-events:none images. Check their geometry instead;
    // do not hide overlays or change the platform's DOM / mouse handling.
    const underneath = new Set();
    for (const root of roots) for (const node of root.querySelectorAll('img')) {
      if (containsPoint(node)) underneath.add(node);
    }
    return [...underneath];
  }

  function candidate(event, kind) {
    const path = event.composedPath().filter(n => n instanceof Element);
    if (kind === 'image') {
      const direct=path.find(node=>node instanceof HTMLImageElement);
      if(direct)return direct;
      const images=imagesAtPoint(event.clientX,event.clientY,path);
      if(images.length===1)return images[0];
      if(images.length>1)return null;
      const container=path[0];
      if(container && /^url\(/.test(getComputedStyle(container).backgroundImage))return container;
      for (let scope=container,depth=0;scope && depth<4 && !['body','html'].includes(scope.localName);scope=scope.parentElement,depth++) {
        const choices=imageNodes(scope).filter(n=>{const r=n.getBoundingClientRect();return event.clientX>=r.left && event.clientX<=r.right && event.clientY>=r.top && event.clientY<=r.bottom;});
        if(choices.length===1)return choices[0];
        if(choices.length>1)return null;
      }
      return null;
    }
    if (kind === 'score') return path.find(n => n.matches('input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]),textarea,[contenteditable=true]')) || null;
    if (kind === 'question') return path.find(n => n instanceof Element && !['HTML','BODY'].includes(n.localName.toUpperCase())) || null;
    return path.find(n => n.matches('button,input[type=submit],input[type=button],[role=button],a')) || null;
  }

  const roleNames={image:'答题图片',score:'分数框',submit:'提交按钮',question:'题号'};
  const selectionFill='background-color:rgba(220,38,38,.08);background-image:radial-gradient(circle,rgba(220,38,38,.32) .65px,transparent .85px);background-size:6px 6px;background-clip:padding-box;';
  let markTargets=[],markHost=null,markRoot=null,markObserver=null,markTimer=0,markRaf=0;
  function queueMarks(){if(!document.hidden&&!markRaf)markRaf=requestAnimationFrame(()=>{markRaf=0;drawMarks();});}
  function setMarks(targets) {
    if(markRoot && JSON.stringify(markTargets)===JSON.stringify(targets)){drawMarks();return;}
    markTargets=targets;markObserver?.disconnect();clearInterval(markTimer);cancelAnimationFrame(markRaf);markRaf=0;
    window.removeEventListener('scroll',queueMarks,true);window.removeEventListener('resize',queueMarks,true);
    document.removeEventListener('load',queueMarks,true);document.removeEventListener('visibilitychange',queueMarks);
    markHost?.remove();markHost=markRoot=null;
    if(!targets.length)return;
    markHost=document.createElement('div');markHost.dataset.yueMarks='';
    markHost.style.cssText='all:initial;position:fixed;inset:0;width:100%;height:100%;margin:0;padding:0;border:0;max-width:none;max-height:none;background:transparent;pointer-events:none;overflow:visible;z-index:2147483646';
    markRoot=markHost.attachShadow({mode:'closed'});
    markRoot.innerHTML=`<style>*{box-sizing:border-box;pointer-events:none}[hidden]{display:none!important}.mark{position:fixed;border:4px solid #dc2626;border-radius:3px;${selectionFill}}.mark-label{position:absolute;left:-4px;top:-34px;font:600 16px/26px "Microsoft YaHei",system-ui,sans-serif;color:white;background:#dc2626;border-radius:3px 3px 0 0;padding:3px 10px;white-space:nowrap}</style>`;
    for(const target of targets){const box=document.createElement('div');box.className='mark';box.dataset.kind=target.kind;box.hidden=true;const label=document.createElement('span');label.className='mark-label';label.textContent=roleNames[target.kind];box.append(label);markRoot.append(box);}
    document.documentElement.append(markHost);
    try{markHost.setAttribute('popover','manual');markHost.showPopover();}catch{markHost.removeAttribute('popover');}
    markObserver=new MutationObserver(records=>{if(!markHost.isConnected||records.some(r=>r.target!==markHost&&r.target!==picker?.host&&!r.target.matches?.('[data-yue-execution],[data-yue-execution-debug]')))queueMarks();});
    markObserver.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['src','style','class','hidden','id']});
    window.addEventListener('scroll',queueMarks,true);window.addEventListener('resize',queueMarks,true);
    document.addEventListener('load',queueMarks,true);document.addEventListener('visibilitychange',queueMarks);
    // Re-resolve after open Shadow DOM changes and animations, including wholesale div replacement.
    markTimer=setInterval(queueMarks,1500);drawMarks();
  }
  function drawMarks() {
    if(!markRoot)return;
    if(!markHost.isConnected)document.documentElement.append(markHost);
    try{if(markHost.hasAttribute('popover') && !markHost.matches(':popover-open'))markHost.showPopover();}catch{}
    const rects=markTargets.map(target=>{
      try{
        if(picker)return null;
        const node=resolve(target),r=node.getBoundingClientRect(),style=getComputedStyle(node);
        return r.width>0&&r.height>0&&style.visibility!=='hidden'&&style.display!=='none'?r:null;
      }catch{return null;}
    });
    for(const [i,box] of markRoot.querySelectorAll('.mark').entries()){
        const r=rects[i];
        if(box.hidden!==!r)box.hidden=!r;
        if(!r)continue;
        Object.assign(box.style,{left:r.left+'px',top:r.top+'px',width:r.width+'px',height:r.height+'px'});
        box.querySelector('span').style.top=r.top<36?'0px':'-34px';
    }
  }

  const pickerEvents = ['pointermove', 'click', 'contextmenu', 'keydown', 'pointerdown', 'pointerup', 'mousedown', 'mouseup'];
  function stopPicker() {
    const session = picker;
    if (!session) return;
    picker = null;
    for (const name of pickerEvents) document.removeEventListener(name, session.listener, true);
    window.removeEventListener('scroll', session.reposition, true);
    window.removeEventListener('resize', session.reposition, true);
    cancelAnimationFrame(session.raf);
    cancelAnimationFrame(session.labelRaf);
    session.animation?.cancel();
    for(const style of session.cursorStyles)style.remove();
    session.host.remove();
    drawMarks();
  }

  function startPicker(kind) {
    stopPicker();
    const host = document.createElement('div');
    host.dataset.yuePicker = kind;
    host.style.cssText = 'all:initial;position:fixed;inset:0;width:100%;height:100%;max-width:none;max-height:none;border:0;padding:0;margin:0;background:transparent;pointer-events:none;overflow:visible;z-index:2147483647';
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `<style>
      :host{pointer-events:none}*{box-sizing:border-box;pointer-events:none}[hidden]{display:none!important}
      .veil{position:fixed;inset:0;background:rgba(15,23,42,.45)}.box{position:fixed;border:4px solid #dc2626;${selectionFill}border-radius:3px;box-shadow:0 0 0 9999px rgba(15,23,42,.45);transition:left 180ms cubic-bezier(.16,1,.3,1),top 180ms cubic-bezier(.16,1,.3,1),width 180ms cubic-bezier(.16,1,.3,1),height 180ms cubic-bezier(.16,1,.3,1)}
      .box.initial{transition:none}.box i{position:absolute;width:7px;height:7px;border:4px solid #dc2626}
      .box i:nth-child(1){left:-4px;top:-4px;border-right:0;border-bottom:0}.box i:nth-child(2){right:-4px;top:-4px;border-left:0;border-bottom:0}.box i:nth-child(3){right:-4px;bottom:-4px;border-left:0;border-top:0}.box i:nth-child(4){left:-4px;bottom:-4px;border-right:0;border-top:0}
      .element-label{position:fixed;background:#dc2626;color:white;padding:3px 7px;border-radius:3px;font:12px/1.5 "Microsoft YaHei",system-ui,sans-serif;white-space:nowrap;max-width:calc(100vw - 8px);overflow:hidden;text-overflow:ellipsis;opacity:0;transform:translateY(3px);transition:opacity 120ms ease,transform 120ms ease}
      .element-label.shown{opacity:1;transform:translateY(0)}
      .tip{position:fixed;top:12px;left:50%;transform:translateX(-50%);background:rgba(15,23,42,.92);color:white;padding:8px 14px;border-radius:999px;font:13px/1.6 "Microsoft YaHei",system-ui,sans-serif;max-width:calc(100vw - 24px);text-align:center}
      @media(prefers-reduced-motion:reduce){.box,.element-label{transition:none}}
    </style><div class="veil"></div><div class="box initial" hidden><i></i><i></i><i></i><i></i></div><div class="element-label" hidden></div><div class="tip"></div>`;
    const veil = shadow.querySelector('.veil'), box = shadow.querySelector('.box'), label = shadow.querySelector('.element-label'), tip = shadow.querySelector('.tip');
    const names = { image: '答题图片', score: '分数输入框', submit: '提交按钮', question: '题号' };
    tip.textContent = `点击选择${names[kind]}，Esc / 右键取消`;
    document.documentElement.append(host);
    try { host.setAttribute('popover', 'manual'); host.showPopover(); }
    catch { host.removeAttribute('popover'); }
    const session = { host, listener:null, reposition:null, raf:0, labelRaf:0, target:null, pending:null, committing:false, animation:null, cursorStyles:new Set() };
    picker = session;
    function cursorFor(root) {
      if([...session.cursorStyles].some(style=>style.getRootNode()===root))return;
      const style=document.createElement('style');style.dataset.yueCursor='';
      style.textContent='html,body,body *,:host,:host *{cursor:crosshair!important}';
      (root instanceof Document ? root.documentElement : root).append(style);session.cursorStyles.add(style);
    }
    cursorFor(document);drawMarks();
    function paint(target) {
      if (picker !== session || session.committing) return;
      if (!target?.isConnected || !visible(target)) {
        box.hidden = label.hidden = true; veil.hidden=false; session.target = null; return;
      }
      const rect = target.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) { box.hidden = label.hidden = true; veil.hidden=false; session.target = null; return; }
      const changed = session.target !== target,first=box.hidden;
      if (box.hidden) box.classList.add('initial');
      box.hidden = label.hidden = false; veil.hidden=true;
      Object.assign(box.style, { left:`${rect.left}px`, top:`${rect.top}px`, width:`${rect.width}px`, height:`${rect.height}px` });
      if (box.classList.contains('initial')) { void box.offsetWidth; box.classList.remove('initial'); }
      if(first&&!matchMedia('(prefers-reduced-motion: reduce)').matches){
        session.animation?.cancel();
        session.animation=box.animate([{transform:'scale(.9)',opacity:.45},{transform:'scale(1)',opacity:1}],{duration:240,easing:'cubic-bezier(.16,1,.3,1)'});
        session.animation.finished.catch(()=>{});
      }
      const classes = [...target.classList].slice(0,2).map(name => `.${name}`).join('');
      label.textContent = `${target.localName}${target.id ? '#' + target.id : ''}${classes}`.slice(0,80) + `  ${Math.round(rect.width)}×${Math.round(rect.height)}`;
      if (changed) label.classList.remove('shown');
      const labelWidth = label.offsetWidth, labelHeight = label.offsetHeight;
      Object.assign(label.style, {
        left:`${Math.max(4, Math.min(rect.left, innerWidth-labelWidth-4))}px`,
        top:`${Math.max(4, Math.min(rect.top > labelHeight+6 ? rect.top-labelHeight-4 : rect.bottom+4, innerHeight-labelHeight-4))}px`
      });
      cancelAnimationFrame(session.labelRaf);
      session.labelRaf = requestAnimationFrame(() => { if (picker === session) label.classList.add('shown'); });
      session.target = target;
    }
    function schedule(target) {
      session.pending = target;
      if (session.raf || session.committing) return;
      session.raf = requestAnimationFrame(() => { session.raf = 0; paint(session.pending); });
    }
    function cancel() {
      stopPicker(); chrome.runtime.sendMessage({ type:'PICK_CANCELLED' }).catch(() => {});
    }
    const listener = event => {
      if (picker !== session) return;
      if (event.type === 'keydown') {
        if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); cancel(); }
        return;
      }
      if (event.type === 'contextmenu') { event.preventDefault(); event.stopImmediatePropagation(); cancel(); return; }
      if (session.committing) { event.preventDefault(); event.stopImmediatePropagation(); return; }
      for(const n of event.composedPath())if(n instanceof Element && n.getRootNode() instanceof ShadowRoot)cursorFor(n.getRootNode());
      const target = candidate(event, kind);
      if (event.type === 'pointermove') {
        schedule(target || (kind === 'image' ? null : event.composedPath().find(node => node instanceof Element))); return;
      }
      event.preventDefault(); event.stopImmediatePropagation();
      if (event.type !== 'click') return;
      if (event.button !== 0) return;
      if (!target) { tip.textContent = kind === 'image' ? '此处未找到唯一图片，请换个位置，Esc / 右键取消' : `请选择${names[kind]}，Esc / 右键取消`; return; }
      try {
        if (kind === 'image') imageSource(target);
        const value = kind==='image'?imageDescriptor(target):descriptor(target, kind);
        cancelAnimationFrame(session.raf); session.raf = 0;
        paint(target); session.committing = true;
        tip.textContent = '已选择';
        const send = () => {
          if (picker !== session) return;
          stopPicker(); chrome.runtime.sendMessage({ type:'PICK_SELECTED', kind, target:value }).catch(() => {});
        };
        if (matchMedia('(prefers-reduced-motion: reduce)').matches) { send(); return; }
        session.animation?.cancel();
        session.animation = box.animate([
          {transform:'scale(1)',backgroundColor:'rgba(220,38,38,.08)'}, {transform:'scale(.975)',backgroundColor:'rgba(220,38,38,.28)',offset:.4}, {transform:'scale(1)',backgroundColor:'rgba(220,38,38,.08)'}
        ], {duration:280,easing:'ease-out'});
        session.animation.finished.then(send).catch(() => {});
      } catch (error) { tip.textContent = error.message; }
    };
    session.listener = listener;
    session.reposition = () => { if (!session.committing) schedule(session.target); };
    for (const name of pickerEvents) document.addEventListener(name, listener, true);
    window.addEventListener('scroll', session.reposition, true);
    window.addEventListener('resize', session.reposition, true);
  }

  async function readImage(target,hashOnly) {
    const node = resolve(target), src = imageSource(node),address=imageAddress(node,src);
    const bundledImage = location.href.split(/[?#]/)[0] === chrome.runtime.getURL('demo/index.html') && src.startsWith(chrome.runtime.getURL('demo/cards/'));
    if (!bundledImage && !/^(https?:|data:image\/|blob:)/i.test(src)) throw new Error('图片地址类型不受支持');
    const response = await fetch(src, { credentials: 'include', signal: AbortSignal.timeout(45000), cache: 'no-store' });
    if (!response.ok) throw new Error('页面无法读取原图');
    const maxBytes=15*1024*1024;
    const tooLarge=()=>new Error('单张原图超过 15 MiB，请使用较小的图片');
    if(Number(response.headers.get('content-length'))>maxBytes){
      await response.body?.cancel();throw tooLarge();
    }
    let size=0;
    const limited=response.body.pipeThrough(new TransformStream({transform(chunk,controller){
      size+=chunk.byteLength;
      if(size>maxBytes)throw tooLarge();
      controller.enqueue(chunk);
    }}));
    const blob=await new Response(limited,{headers:{'Content-Type':response.headers.get('content-type')||''}}).blob();
    if(hashOnly && crypto.subtle){
      const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer())),b=>b.toString(16).padStart(2,'0')).join('');
      const header=Array.from(new Uint8Array(await blob.slice(0,12).arrayBuffer()));
      if(imageSource(resolve(target))!==src)throw new Error('读取时答题图片发生变化，请稍后重试');
      return {hash,header,src:address,documentToken,bytes:blob.size};
    }
    const dataUrl = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(blob); });
    if (imageSource(resolve(target)) !== src) throw new Error('读取时答题图片发生变化，请稍后重试');
    return { src:address, dataUrl, documentToken, bytes: blob.size, mime: blob.type };
  }

  // A new answer card is normal; another question is not. Return the text of the
  // question region around the selected controls so the worker can compare it:
  // image bytes and per-paper details must never be used to judge the question.
  const silentText=new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','PRE','CODE','TEXTAREA','SVG']);
  function parentOf(node){
    if(node.parentElement)return node.parentElement;
    const root=node.getRootNode?.();
    return root instanceof ShadowRoot?root.host:null;
  }
  function questionRegion(target){
    const node=resolve(target);
    let deepest=node;
    for(let item=parentOf(node);item;item=parentOf(item)){
      deepest=item;
      if(item.querySelector?.('h1,h2,h3,h4,h5,h6,[role=heading]'))return item;
      if(item===document.body||item===document.documentElement)break;
    }
    return deepest;
  }
  function regionText(root){
    let text='',visited=0;
    const visit=node=>{
      for(const child of node.childNodes||[]){
        if(visited>600)return;
        if(child.nodeType===3){text+=child.nodeValue;visited++;continue;}
        if(child.nodeType!==1)continue;
        visited++;
        if(silentText.has(child.localName.toUpperCase()))continue;
        if(typeof child.getClientRects==='function'&&!child.getClientRects().length)continue;
        if(child.shadowRoot)visit(child.shadowRoot);
        visit(child);
      }
    };
    visit(root);
    return text.replace(/[\s​﻿]+/g,' ').trim().slice(0,1500);
  }
  // Headings carry the question itself. Comparing them separately keeps the
  // fixed chrome around a score box (labels, buttons) from masking a switch.
  function regionHeading(root){
    const parts=[];
    for(const node of root.querySelectorAll?.('h1,h2,h3,h4,h5,h6,[role=heading]')||[]){
      if(typeof node.getClientRects==='function'&&!node.getClientRects().length)continue;
      parts.push(node.textContent.replace(/\s+/g,' ').trim());
    }
    return parts.filter(Boolean).join(' | ').slice(0,600);
  }
  function questionInfo(target){
    const region=questionRegion(target);
    return {text:regionText(region),heading:regionHeading(region),path:location.pathname,url:location.href.slice(0,300),documentToken};
  }
  function questionText(target){
    const node=resolve(target);
    const raw=node instanceof HTMLInputElement||node instanceof HTMLTextAreaElement?node.value:node.textContent;
    return String(raw??'').replace(/\s+/g,' ').trim().slice(0,300);
  }
  // The teacher picks the element that shows the current question number. Any
  // change to its text means the platform moved on, so the worker pauses at once
  // instead of grading the next question into this question's score box.
  let questionMonitor=null;
  function stopQuestionMonitor(){
    const current=questionMonitor;questionMonitor=null;
    if(!current)return;
    clearInterval(current.timer);clearTimeout(current.scheduled);
    current.observer?.disconnect();
  }
  function watchQuestion(message){
    stopQuestionMonitor();
    if(!message.target)return {watching:false};
    const baseline=String(message.baseline??questionText(message.target)).replace(/\s+/g,' ').trim().slice(0,300);
    if(!baseline)throw new Error('题号内容为空，请重新选择题号');
    const session={target:message.target,baseline,missingSince:0,sent:false,scheduled:0,documentToken};
    const report=(text,reason)=>{
      if(session.sent)return;
      session.sent=true;
      stopQuestionMonitor();
      void chrome.runtime.sendMessage({type:'QUESTION_CHANGED',target:session.target,baseline:session.baseline,text,reason,documentToken}).catch(()=>{});
    };
    const check=()=>{
      if(questionMonitor!==session||session.sent)return;
      let text;
      try{text=questionText(session.target);session.missingSince=0;}
      catch{
        // A re-render can briefly detach the node; only report a lasting loss.
        if(!session.missingSince)session.missingSince=Date.now();
        if(Date.now()-session.missingSince>=1500)report('', '题号控件已消失或无法定位');
        return;
      }
      if(text!==session.baseline)report(text, '题号文字已变化');
    };
    const schedule=()=>{
      if(session.scheduled||questionMonitor!==session||session.sent)return;
      session.scheduled=setTimeout(()=>{session.scheduled=0;check();},60);
    };
    session.observer=new MutationObserver(schedule);
    session.observer.observe(document.documentElement,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['value']});
    session.timer=setInterval(check,400);
    questionMonitor=session;
    check();
    return {watching:true,baseline};
  }

  function ensureInput(node, target) {
    if (!visible(node) || node.disabled || node.readOnly || node.getAttribute('aria-disabled') === 'true') throw new Error('分数框不可用，请检查页面状态');
    if (target.inputType !== (node.getAttribute('type') || '')) throw new Error('分数框类型已变化');
    if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node.isContentEditable)) throw new Error('分数框不是可编辑控件');
  }

  function checkScore(check, report, afterFill = false) {
    if(check.documentToken && check.documentToken !== documentToken) throw new Error('分数框所在页面已刷新，未点击提交');
    const node=resolve(check.target);ensureInput(node,check.target);
    const state=scoreWrites.get(node),value=node.isContentEditable?node.textContent:node.value;
    report('回读并核对分数框',{期望值:check.value,实际值:value,填分凭据:check.writeId,页面文档:documentToken},'info');
    if(check.writeId && (!state?.write || state.write.id!==check.writeId))throw new Error('分数框已被替换或填分凭据失效，未点击提交');
    if(check.writeId && state.write.revision!==state.revision)throw new Error('填分后检测到手动输入，未点击提交');
    if(String(value).trim()==='' || Number(value)!==Number(check.value))throw new Error(afterFill?'页面未接受填入的分数，已停止提交':'提交前分数为空或发生变化，未点击提交');
    return {documentToken,value,writeId:state?.write?.id,checkedAt:Date.now()};
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (!chrome.runtime?.id || sender.id !== chrome.runtime.id) return;
    if (!['PING','START_PICK','STOP_PICK','SET_MARKS','IMAGE_INFO','IMAGE_STATE','READ_IMAGE','CHECK_DOM','FILL_SCORE','CHECK_SCORE','CLICK_SUBMIT','QUESTION_INFO','QUESTION_TEXT','WATCH_QUESTION','UNWATCH_QUESTION'].includes(message.type)) return;
    let clickAttempted=false;
    const traceSteps=[],report=(message,details={},status='success')=>traceSteps.push({at:Date.now(),message,details,status});
    const run = async () => {
      if(Number.isFinite(message.expiresAt)&&Date.now()>=message.expiresAt)throw new Error('页面指令已过期，未执行；任务暂停后不会补做旧指令');
      if(message.documentToken&&message.documentToken!==documentToken)throw new Error('阅卷页面已刷新，未执行旧页面的指令');
      switch (message.type) {
        case 'PING': return { documentToken, url: location.href };
        case 'START_PICK': startPicker(message.kind); return true;
        case 'STOP_PICK': stopPicker(); return true;
        case 'SET_MARKS': setMarks(message.targets || []); return true;
        case 'IMAGE_INFO': return imageInfo(message.target,false,message.recover);
        case 'IMAGE_STATE': return imageInfo(message.target,true,true);
        case 'QUESTION_INFO': return questionInfo(message.target);
        case 'QUESTION_TEXT': return {text:questionText(message.target),documentToken};
        case 'WATCH_QUESTION': return watchQuestion(message);
        case 'UNWATCH_QUESTION': stopQuestionMonitor(); return {watching:false};
        case 'READ_IMAGE': return readImage(message.target,message.hashOnly);
        case 'CHECK_DOM': {
          const node = resolve(message.target);
          if (!visible(node) || node.disabled || node.getAttribute('aria-disabled') === 'true') throw new Error('选中的控件当前不可用');
          if (message.target.kind === 'score') ensureInput(node, message.target);
          report('控件已定位且可用',{元素:node.localName,类型:node.getAttribute('type') || '',禁用:Boolean(node.disabled),只读:Boolean(node.readOnly),定位链:message.target.chain,页面文档:documentToken,可见区域:node.getBoundingClientRect().toJSON()});
          return { documentToken,tag:node.localName };
        }
        case 'FILL_SCORE': {
          const node = resolve(message.target); ensureInput(node, message.target);
          report('已定位可编辑的分数框',{元素:node.localName,类型:node.getAttribute('type') || '',原值:node.isContentEditable?node.textContent:node.value,定位链:message.target.chain,页面文档:documentToken,可见区域:node.getBoundingClientRect().toJSON()});
          let state=scoreWrites.get(node);
          if(!state){state={revision:0,write:null};scoreWrites.set(node,state);node.addEventListener('input',event=>{if(event.isTrusted)state.revision++;});}
          state.write=null;
          if(Number.isFinite(message.expiresAt)&&Date.now()>=message.expiresAt)throw new Error('填分指令已过期，未写入分数');
          const value = String(message.value);
          if (node.isContentEditable) node.textContent = value;
          else {
            const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value);
          }
          report('已写入分数',{写入值:value,方式:node.isContentEditable?'textContent':'原生 value setter'});
          state.write={id:message.operationId||crypto.randomUUID(),revision:state.revision};
          node.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          report('已触发 input 事件',{bubbles:true,composed:true});
          node.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          report('已触发 change，保持用户焦点，交由扩展后台等待并回读',{后台等待毫秒:120,主动focus:false,主动blur:false,填分凭据:state.write.id});
          return { documentToken, value, written:true,writeId:state.write.id };
        }
        case 'CHECK_SCORE': {
          return checkScore(message,report,message.afterFill);
        }
        case 'CLICK_SUBMIT': {
          const node = resolve(message.target);
          if (message.documentToken && message.documentToken !== documentToken) throw new Error('提交页面已刷新，已停止以避免误提交');
          if (!visible(node) || node.disabled || node.getAttribute('aria-disabled') === 'true') throw new Error('提交按钮不可用');
          if(!Array.isArray(message.scoreChecks)||!message.scoreChecks.length)throw new Error('缺少提交前填分凭据，未点击提交');
          for(const check of message.scoreChecks){
            if(!check.writeId || !check.documentToken || !Number.isFinite(check.checkedAt))throw new Error('缺少有效填分凭据，未点击提交');
            if((check.frameId??0)===(message.submitFrameId??0))checkScore(check,report);
            else {
              if(Date.now()-check.checkedAt>2000 || check.checkedAt>Date.now())throw new Error('跨框架核分凭据已过期，未点击提交');
              report('跨框架分数已由后台紧邻提交前核对',{框架:check.frameId,核对时间:check.checkedAt,有效期毫秒:2000},'info');
            }
          }
          // No await between the final same-frame score checks and click.
          report('提交按钮已定位，页面文档与按钮状态校验通过',{元素:node.localName,文档:documentToken,期望文档:message.documentToken,禁用:Boolean(node.disabled),可见:true,定位链:message.target.chain,可见区域:node.getBoundingClientRect().toJSON()});
          clickAttempted=true;node.click();report('已执行按钮 click()；平台是否接收需核对回执',{方法:'HTMLElement.click()',clicked:true,平台接收状态:'未验证，需平台回执或人工核对'});return { clicked: true, documentToken };
        }
        default: throw new Error('未知页面指令');
      }
    };
    run().then(data => respond({ ok: true, protocol,data,traceSteps })).catch(error => respond({ ok: false,protocol,clickAttempted,error: error.message || '页面操作失败',traceSteps }));
    return true;
  });
})();
