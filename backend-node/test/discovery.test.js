'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const discovery = require('../src/discovery');
const network = require('../src/network');
const sha='a'.repeat(40),treeSha='b'.repeat(40);
const raw=(repo,file)=>`https://raw.githubusercontent.com/${repo}/${sha}/${file}`;
const repo=(full_name,extra={})=>({full_name,license:{spdx_id:'MIT'},default_branch:'main',description:'TVBox 配置文件',...extra});
const entry=(file,mode='100644')=>({path:file,mode,type:'blob',size:500});
const updated = date => [{commit:{committer:{date}}}];

test.beforeEach(async(t)=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mytv-discovery-test-'));
  const oldPaths = {cacheDir:discovery.cacheDir,keyFile:discovery.keyFile};
  discovery.cacheDir=path.join(root,'cache');
  discovery.keyFile=path.join(root,'key');
  const previous=process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY='';
  t.after(async()=>{
    Object.assign(discovery,oldPaths);
    if(previous===undefined)delete process.env.DEEPSEEK_API_KEY;else process.env.DEEPSEEK_API_KEY=previous;
    await fs.rm(root,{recursive:true,force:true});
  });
});

test('single-line file key and environment override',async()=>{
  await fs.writeFile(discovery.keyFile,'file-key\n');
  assert.equal(await discovery.apiKey(),'file-key');
  process.env.DEEPSEEK_API_KEY='env-key';
  assert.equal(await discovery.apiKey(),'env-key');
  process.env.DEEPSEEK_API_KEY='';
  await fs.writeFile(discovery.keyFile,'first\nsecond');assert.equal(await discovery.apiKey(),'');
  await fs.writeFile(discovery.keyFile,'a'.repeat(1025));assert.equal(await discovery.apiKey(),'');
});

test('discovery is scoped, deduplicated and pinned to a commit',async(t)=>{
  const items=[repo('Studio/TVBox'),repo('Studio/private',{private:true}),repo('Studio/none',{license:{spdx_id:'NOASSERTION'}}),
    repo('Studio/app',{description:'Weather'}),repo('Studio/TVBox-NSFW')];
  const commit={sha,commit:{tree:{sha:treeSha}}};
  const tree={tree:[entry('tvbox.json'),entry('config/api.json'),entry('node_modules/config.json'),entry('package.json'),entry('config.txt','120000')]};
  let i=0;const responses=[{items},{items},{items},[commit],tree,updated('2000-01-01'),updated(new Date().toISOString())];const calls=[];
  t.mock.method(discovery,'github',async(url)=>{calls.push(url);return responses[i++];});
  const urls=await discovery.discover();
  assert.deepEqual(urls,[raw('Studio/TVBox','config/api.json')]);
  assert.equal(calls.length,7);assert.ok(calls[4].includes('/git/trees/'+treeSha));
  assert.equal(new URL(calls[5],'https://api.github.com').searchParams.get('path'),'tvbox.json');
});

test('model plans one actual scoped search with deterministic baselines',async(t)=>{
  process.env.DEEPSEEK_API_KEY='test';
  t.mock.method(discovery,'deepseekJson',async()=>({query_index:2}));
  const calls=[];
  t.mock.method(discovery,'github',async(url)=>{calls.push(url);return {items:[]};});
  assert.deepEqual(await discovery.discover(),[]);
  const terms=calls.map(u=>new URL(u,'https://api.github.com').searchParams.get('q'));
  assert.ok(terms[0].startsWith(discovery.DIRECT_QUERY+' pushed:>='));
  const cutoff = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
  assert.deepEqual(terms.slice(1), [discovery.BASE_QUERY, discovery.SEARCH_OPTIONS[2]].map(term => term+' pushed:>='+cutoff+discovery.SCOPE));
});

test('invalid model plan uses fixed default search',async(t)=>{
  process.env.DEEPSEEK_API_KEY='test';
  for(const plan of [{query_index:-1},{query_index:true},{query_index:'http://private.invalid'},{query_index:0,command:'other'},null]){
    t.mock.method(discovery,'deepseekJson',async()=>plan);
    assert.equal(await discovery.supplementalQuery(),discovery.SEARCH_OPTIONS[0]);
    discovery.deepseekJson.mock.restore();
  }
});

test('partial discovery survives network/API errors',async(t)=>{
  const responses=[new Error(),{items:[repo('TVBox/a'),repo('TVBox/b')]},{items:[]},new Error(),
    [{sha,commit:{tree:{sha:treeSha}}}],{tree:[entry('config.json')]},updated(new Date().toISOString())];
  let i=0;t.mock.method(discovery,'github',async()=>{const r=responses[i++];if(r instanceof Error)throw r;return r;});
  assert.deepEqual(await discovery.discover(),[raw('TVBox/b','config.json')]);
});

test('immutable index cache samples across lists and retains a listed verified source',async(t)=>{
  const urls=Array.from({length:13},(_,i)=>`https://s${i}.example.org/api.php/provide/vod`);
  const config=raw('studio/config','api/tvbox.json');
  const sites=urls.map(api=>({type:1,api}));sites.push({type:3,api:'https://extra.example.org/api/vod'},
    {type:1,api:'https://127.0.0.1/api/vod'},{type:1,api:urls[0]+'?token=private'});
  let count=0;t.mock.method(network,'get',async()=>{count++;return [Buffer.from(JSON.stringify({sites})),config,''];});
  assert.deepEqual(await discovery.indexSites([config],Infinity),[0,4,8,12].map(i=>urls[i]));
  assert.equal(discovery.sourceIndex(urls[2]),config);
  await discovery.rememberVerified(urls[2]);
  assert.equal((await discovery.indexSites([config],0))[0],urls[2]);assert.equal(count,1);
});

test('rank sends only public metadata and honors a complete index order',async(t)=>{
  process.env.DEEPSEEK_API_KEY='unit-test-key';
  const urls=[raw('studio/tvbox','tvbox.json'),'https://private.invalid/?credential=private-key',raw('studio/config','api.json')];
  let data;
  t.mock.method(discovery,'jsonRequest',async(url,args)=>{
    assert.equal(url,'https://api.deepseek.com/chat/completions');
    data=JSON.parse(args.body);return {choices:[{message:{content:'{"order":[1,0]}'}}]};
  });
  assert.deepEqual(await discovery.rank([...urls,urls[0]]),[urls[2],urls[1],urls[0]]);
  assert.equal(JSON.stringify(data).includes('private-key'),false);
  assert.equal(JSON.stringify(data).includes('unit-test-key'),false);
  assert.deepEqual(JSON.parse(data.messages[1].content)[0],{index:0,repo:'studio/tvbox',path:'tvbox.json'});
});

test('rank falls back without key or on malformed model response',async(t)=>{
  const urls=[raw('studio/tvbox','tvbox.json'),raw('studio/config','api.json')];
  assert.deepEqual(await discovery.rank([...urls,urls[0]]),urls);
  process.env.DEEPSEEK_API_KEY='test';
  for(const result of [{order:[1,1]},{order:[false,true]},{order:[1,0],url:'extra'},null]){
    t.mock.method(discovery,'deepseekJson',async()=>result);assert.deepEqual(await discovery.rank(urls),urls);
    discovery.deepseekJson.mock.restore();
  }
});
