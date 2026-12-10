// Fail closed when an unexpected file is added to the extension or public source tree.
import {readFile,readdir,lstat} from 'node:fs/promises';
import {resolve,dirname,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const normalize=path=>path.split(sep).join('/');
async function listFiles(dir){
  const files=[];
  for(const entry of await readdir(dir,{withFileTypes:true})){
    const path=resolve(dir,entry.name),info=await lstat(path);
    if(info.isSymbolicLink())throw Error('Symbolic links are not allowed in release inputs: '+normalize(relative(root,path)));
    if(info.isDirectory())files.push(...await listFiles(path));
    else if(info.isFile())files.push(normalize(relative(root,path)));
    else throw Error('Unsupported release entry: '+normalize(relative(root,path)));
  }
  return files;
}
export async function verifyExtension(){
  const allowed=JSON.parse(await readFile(resolve(root,'dev/extension-files.json'),'utf8'));
  const files=(await listFiles(resolve(root,'extension'))).sort();
  assert.deepEqual(files,allowed,'Extension contents changed; review and update dev/extension-files.json explicitly.');
  for(const file of files){
    if(!/\.(?:js|css|html|json|svg|md|txt)$/.test(file))continue;
    const text=await readFile(resolve(root,file),'utf8');
    assert.ok(!/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bsk-[a-zA-Z0-9]{24,}|\bgh[pousr]_[a-zA-Z0-9]{20,}/.test(text),'Possible credential in '+file);
    if(file.endsWith('.js'))for(const [,spec]of text.matchAll(/(?:from\s*|import\s*\(?\s*)['"](\.[^'"\n]+)['"]/g)){
      const path=resolve(dirname(resolve(root,file)),spec);
      assert.ok(path.startsWith(resolve(root,'extension')+sep),'Module escapes extension: '+file);
      assert.ok((await lstat(path)).isFile(),'Missing imported module in '+file);
    }
    if(file.endsWith('.html')||file.endsWith('.css')){
      const refs=file.endsWith('.html')?[...text.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)].map(m=>m[1]):[...text.matchAll(/url\(\s*["']?([^\s)"']+)/g)].map(m=>m[1]);
      for(const ref of refs){
        if(ref.startsWith('#')||ref.startsWith('data:'))continue;
        assert.ok(!/^(?:https?:)?\/\//i.test(ref),'Remote page asset in '+file);
        const path=resolve(dirname(resolve(root,file)),ref.split(/[?#]/)[0]);
        assert.ok(path.startsWith(resolve(root,'extension')+sep),'Asset escapes extension: '+file);
        assert.ok((await lstat(path)).isFile(),'Missing page asset in '+file+': '+ref);
      }
    }
  }
  const manifest=JSON.parse(await readFile(resolve(root,'extension/manifest.json'),'utf8'));
  for(const key of ['background','action','side_panel'])assert.ok(manifest[key]);
  assert.ok(!manifest.update_url&&!manifest.externally_connectable,'Unexpected external integration in manifest');
  console.log(`Release inputs: ${files.length} extension files; module and page assets verified.`);
}
export async function verifyRepository(){
  const allowed=JSON.parse(await readFile(resolve(root,'dev/repository-files.json'),'utf8'));
  const files=[];
  for(const entry of await readdir(root,{withFileTypes:true})){
    // Build outputs and local tooling state are never source-release inputs.
    if(['.git','dist','node_modules'].includes(entry.name))continue;
    const path=resolve(root,entry.name),info=await lstat(path);
    assert.ok(!info.isSymbolicLink(),'Repository contains a symbolic link: '+entry.name);
    if(info.isDirectory())files.push(...await listFiles(path));else files.push(entry.name);
  }
  assert.deepEqual(files.sort(),allowed,'Unexpected public repository files; review dev/repository-files.json.');
  console.log(`Public source inputs: ${files.length} reviewed files.`);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  await verifyExtension();
  if(process.argv.includes('--repository'))await verifyRepository();
}
