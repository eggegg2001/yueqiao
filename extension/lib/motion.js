// Apple Design / Animate: short, non-bouncing spatial feedback. No task operation
// waits for decoration; live data refreshes do not replay an entrance.
const ease='cubic-bezier(.23, 1, .32, 1)';
export const reducedMotion=()=>matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.reduceMotion==='true';
export function appear(node,{duration=200,delay=0,scale=1,y=0,opacity=0}={}) {
  if(!node || reducedMotion())return;
  const animation=node.animate([{opacity,transform:`translateY(${y}px) scale(${scale})`},{opacity:1,transform:'translateY(0) scale(1)'}],{duration,delay,easing:ease,fill:'backwards'});
  animation.id='yue-task-motion';
  animation.finished.catch(()=>{});
  return animation;
}
export function createTaskMotion(app) {
  let route=null,tab=null,snapshot=null;
  const ghosts=new Set();
  function capture(){
    snapshot=new Map([...app.querySelectorAll('.task-card[data-task-id]')].map(node=>{
      const rect=node.getBoundingClientRect(),style=getComputedStyle(node);
      return [node.dataset.taskId,{node,rect,opacity:Number(style.opacity),clone:node.cloneNode(true)}];
    }));
  }
  function update(nextRoute,nextTab,{pageFade=false,suppressMotion=false}={}) {
    const changed=route!==nextRoute,changedTab=tab!==nextTab;
    if(changed){for(const ghost of ghosts)ghost.remove();ghosts.clear();}
    const previous=snapshot || new Map();
    const list=app.querySelector('.task-list');
    if(!reducedMotion()&&!suppressMotion){
      if(list){
        const current=new Set();
        [...list.querySelectorAll('.task-card[data-task-id]')].forEach((node,index)=>{
          current.add(node.dataset.taskId);
          const old=changed?null:previous.get(node.dataset.taskId);
          if(!old)appear(node,{duration:250,delay:Math.min(index*35,105),y:8,scale:.985});
          else{
            const rect=node.getBoundingClientRect(),dy=old.rect.top-rect.top;
            const entering=old.node===node && node.getAnimations().some(animation=>animation.id==='yue-task-motion');
            if(Math.abs(dy)>.5 && !entering){
              appear(node,{duration:220,y:dy,opacity:1});
            }
          }
        });
        if(!changed)for(const [id,old] of previous)if(!current.has(id) && old.rect.bottom>0 && old.rect.top<innerHeight){
          const ghost=old.clone;ghost.removeAttribute('data-task-id');ghost.setAttribute('aria-hidden','true');ghost.inert=true;
          for(const node of [ghost,...ghost.querySelectorAll('[data-action]')])node.removeAttribute('data-action');
          ghost.classList.remove('task-card');ghost.classList.add('task-motion-ghost');
          Object.assign(ghost.style,{position:'fixed',top:`${old.rect.top}px`,left:`${old.rect.left}px`,width:`${old.rect.width}px`,height:`${old.rect.height}px`,margin:'0',padding:'20px',borderRadius:'10px',background:'var(--card-surface)',pointerEvents:'none',zIndex:'2'});
          document.body.append(ghost);ghosts.add(ghost);
          const animation=ghost.animate([{opacity:old.opacity,transform:'scale(1)'},{opacity:0,transform:'scale(.985)'}],{duration:180,easing:ease});
          animation.finished.catch(()=>{}).finally(()=>{ghost.remove();ghosts.delete(ghost);});
        }
      }
      if(changed && !list && !pageFade)appear(app.querySelector('.shell'),{duration:220,y:6});
      else if(!changed && changedTab && nextTab)appear(app.querySelector('.runtime-pane:not([hidden])'),{duration:160});
    }
    route=nextRoute;tab=nextTab;snapshot=null;
  }
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change',event=>{
    if(!event.matches)return;
    for(const ghost of ghosts)ghost.remove();ghosts.clear();
    for(const node of [app,...app.querySelectorAll('*')])for(const animation of node.getAnimations())if(animation.id==='yue-task-motion')animation.cancel();
  });
  return {capture,update};
}
