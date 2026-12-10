import test from 'node:test';
import assert from 'node:assert/strict';
import {newerVersion,parseRelease,parseAnnouncements,createWebsiteClient,WEBSITE_FEEDS} from '../extension/lib/site-info.js';

const release={schemaVersion:1,version:'0.15.86',downloadUrl:'dist/yue-ai-extension-0.15.86.zip',notes:'更新说明'};
const notice={schemaVersion:1,items:[{id:'one',title:'公告',body:'第一行\n第二行',publishedAt:'2026-11-01T00:00:00Z'}]};
function memory(){const values={};return {values,async get(key){return {[key]:structuredClone(values[key])};},async set(value){Object.assign(values,structuredClone(value));}};}
test('versions compare numeric components and reject malformed versions',()=>{
  assert.equal(newerVersion('0.15.100','0.15.99'),true);assert.equal(newerVersion('1.0','1.0.0.0'),false);
  for(const v of ['v1.2','1.2-beta','1.2.3.4.5','70000.0','',null])assert.equal(newerVersion(v,'0.15.85'),false);
  assert.equal(newerVersion('0.15.84','0.15.85'),false);
});
test('remote feed permits only first-party HTTPS links and versioned schemas',()=>{
  assert.equal(parseRelease(release).downloadUrl,'https://eggegg.ccwu.cc/yueqiao/dist/yue-ai-extension-0.15.86.zip');
  for(const downloadUrl of ['javascript:alert(1)','http://eggegg.ccwu.cc/yueqiao/a','https://other.test/a','https://user@eggegg.ccwu.cc/yueqiao/a','../private','//evil.test/pkg.zip'])assert.throws(()=>parseRelease({...release,downloadUrl}));
  assert.throws(()=>parseRelease({...release,schemaVersion:2}));
  assert.equal(parseAnnouncements({...notice,items:[{...notice.items[0],body:'<script>alert(1)</script>'}]}).at(0).body,'<script>alert(1)</script>');
});
test('announcements expire, hide future entries and reject duplicate IDs',()=>{
  const now=Date.parse('2026-11-11T00:00:00Z');
  const values={schemaVersion:1,items:[notice.items[0],{id:'future',title:'未来',body:'x',publishedAt:'2027-01-01T00:00:00Z'},{id:'expired',title:'过期',body:'x',expiresAt:'2026-11-10T00:00:00Z'}]};
  assert.deepEqual(parseAnnouncements(values,now).map(n=>n.id),['one']);
  assert.throws(()=>parseAnnouncements({...notice,items:[notice.items[0],notice.items[0]]}));
  assert.throws(()=>parseAnnouncements({items:[]}));
});
test('opening deduplicates requests and caches them, manual checking bypasses cache without private data',async()=>{
  const storage=memory(),requests=[];
  const client=createWebsiteClient({storage,version:'0.15.85',fetcher:async(url,options)=>{requests.push({url,options});return Response.json(url===WEBSITE_FEEDS.release?release:notice);}});
  const [a,b]=await Promise.all([client.check(),client.check()]);assert.equal(requests.length,2);assert.equal(a.hasUpdate,true);assert.deepEqual(a,b);
  await client.check();assert.equal(requests.length,2);await client.check({force:true});assert.equal(requests.length,4);
  for(const {options} of requests){assert.equal(options.credentials,'omit');assert.equal(options.referrerPolicy,'no-referrer');assert.equal(options.redirect,'error');assert.equal(options.body,undefined);assert.equal(options.headers,undefined);}
});
test('failure retains last valid data while each feed can succeed independently',async()=>{
  const storage=memory();let broken=false;
  const client=createWebsiteClient({storage,version:'0.15.85',fetcher:async url=>broken?(url===WEBSITE_FEEDS.release?Response.json({bad:true}):Response.json({schemaVersion:1,items:[]})):Response.json(url===WEBSITE_FEEDS.release?release:notice)});
  await client.check();broken=true;const next=await client.check({force:true});
  assert.equal(next.hasUpdate,true);assert.equal(next.release.version,release.version);assert.match(next.releaseError,/无法/);assert.deepEqual(next.announcements,[]);assert.equal(next.announcementsError,'');
  const unavailable=createWebsiteClient({storage,version:'0.15.86',fetcher:async()=>{throw Error('offline');}});
  const offline=await unavailable.check({force:true});assert.equal(offline.hasUpdate,false);assert.match(offline.releaseError,/无法/);assert.match(offline.announcementsError,/无法/);
});
test('oversized feeds are rejected and expired cached announcements disappear',async()=>{
  const storage=memory();let now=Date.parse('2026-11-11T00:00:00Z'),oversized=false;
  const client=createWebsiteClient({storage,now:()=>now,version:'0.15.85',fetcher:async url=>oversized?Response.json({padding:'x'.repeat(66000)}):Response.json(url===WEBSITE_FEEDS.release?release:{schemaVersion:1,items:[{...notice.items[0],expiresAt:'2026-11-11T00:01:00Z'}]})});
  assert.equal((await client.check()).announcements.length,1);now+=120000;assert.equal((await client.status()).announcements.length,0);
  oversized=true;const data=await client.check({force:true});assert.equal(data.release.version,release.version);assert.match(data.releaseError,/无法/);
});
