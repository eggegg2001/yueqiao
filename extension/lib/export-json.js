// Stream to disk when available. Download fallback writes independently valid,
// bounded JSON parts instead of assembling every answer-card image in memory.
export async function exportJSON({name,header={},key='rows',loadPage,loadItem=async value=>value,onProgress=()=>{}}){
  let writer=null;
  if(globalThis.showSaveFilePicker){
    const handle=await showSaveFilePicker({suggestedName:name,types:[{description:'JSON',accept:{'application/json':['.json']}}]});
    writer=await handle.createWritable();
  }
  const prefix=JSON.stringify(header).slice(0,-1)+(Object.keys(header).length?',':'')+JSON.stringify(key)+':[';
  let parts=[],bytes=0,count=0,part=0,offset=0,upperSeq,afterCursor,snapshotTotal,first=true,split=false;
  const download=last=>{
    if(!parts.length&&count)return;
    const blob=new Blob([prefix,...parts,']}'],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');
    a.href=url;a.download=split||!last?name.replace(/\.json$/,`.part-${String(++part).padStart(3,'0')}.json`):name;
    a.click();setTimeout(()=>URL.revokeObjectURL(url),1500);parts=[];bytes=0;first=true;
  };
  try{
    if(writer)await writer.write(prefix);
    while(true){
      const data=await loadPage({offset,limit:20,upperSeq,...(offset?{exportPage:true,afterCursor,snapshotTotal}:{})});upperSeq??=data.maxSeq;afterCursor=data.nextCursor;snapshotTotal??=data.matched;
      if(!data.rows.length)break;
      for(const row of data.rows){
        const value=JSON.stringify(await loadItem(row)),size=new Blob([value]).size;
        if(!writer&&bytes&&bytes+size>8*1024*1024){split=true;download(false);}
        const chunk=(first?'':',')+value;first=false;
        if(writer)await writer.write(chunk);else{parts.push(chunk);bytes+=size;}
        count++;onProgress(count);
      }
      offset+=data.rows.length;
      if(offset>=data.matched)break;
      await new Promise(resolve=>setTimeout(resolve,0));
    }
    if(writer){await writer.write(']}');await writer.close();}else download(true);
    return {count,parts:split?part:1};
  }catch(error){if(writer)await writer.abort().catch(()=>{});throw error;}
}
