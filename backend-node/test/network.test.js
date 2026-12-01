'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const network = require('../src/network');

const raw = 'https://raw.githubusercontent.com/studio/tvbox/'+'a'.repeat(40)+'/repo/config.json';

test('non-public addresses and mixed public/private DNS answers are rejected', async (t) => {
  for (const ip of ['127.0.0.1','10.2.3.4','169.254.169.254','100.64.2.1','0.0.0.0','224.0.0.1',
    '::1','::','::127.0.0.1','::ffff:127.0.0.1','0:0:0:0:0:ffff:7f00:1','fe80::1','fc00::1','2001:db8::1']) {
    assert.equal(network.isPublicIp(ip),false,ip);
  }
  for (const ip of ['1.1.1.1','8.8.8.8','2606:4700:4700::1111','::ffff:808:808']) {
    assert.equal(network.isPublicIp(ip),true,ip);
  }
  t.mock.method(network,'resolver',async () => [{address:'1.1.1.1',family:4},{address:'127.0.0.1',family:4}]);
  await assert.rejects(network.publicUrl('http://example.org/'),/non-public/);
});

test('official raw fallback stays in the same budget and preserves document base', async (t) => {
  const calls=[];
  t.mock.method(network,'_readUrl',async (...args)=>{
    calls.push(args);
    if(calls.length===1)throw new network.TransportError('reset');
    return [Buffer.from('{}'),'https://api.github.com/','text/plain'];
  });
  const result=await network.get(raw,2048);
  assert.deepEqual(result,[Buffer.from('{}'),raw,'text/plain']);
  assert.equal(calls[1][0],'https://api.github.com/repos/studio/tvbox/contents/repo/config.json?ref='+'a'.repeat(40));
  assert.equal(calls[1][2].Accept,'application/vnd.github.raw+json');
  assert.equal(calls[1][5],0);
  assert.equal(calls[1][4]-calls[0][4],5000);
});

test('a longer budget stretches the total time and the wait between chunks', async (t) => {
  const calls=[];
  t.mock.method(network,'_readUrl',async (...args)=>{calls.push(args);return [Buffer.from('{}'),args[0],'application/json'];});
  const url='https://api.github.com/search/repositories?q=tvbox';
  const before=performance.now();
  await network.get(url,1024,{timeout:20000});
  assert.ok(Math.abs(calls[0][4]-before-20000)<1000);
  assert.equal(calls[0][6],10000);
  await network.get(url,1024);
  assert.equal(calls[1][6],4000);
  await assert.rejects(network.get(url,1024,{timeout:60000}),/invalid timeout/);
});

test('samples, unpinned documents and rejected responses never trigger raw retry', async (t) => {
  const rejected=[raw.replace('a'.repeat(40),'main'),raw.replace('config.json','media.ts'),raw+'?key=private',
    raw+'#fragment',raw.replace('/repo/','/%2e%2e/'),raw.replace('repo/config','repo%2fconfig'),
    raw.replace('raw.githubusercontent.com','raw.githubusercontent.com.evil.example')];
  for(const url of rejected)assert.equal(network._githubDocument(url),null,url);
  let calls=0;
  t.mock.method(network,'_readUrl',async()=>{calls++;throw new network.TransportError('reset');});
  await assert.rejects(network.get(raw,1024,{headers:{Range:'bytes=0-511'}}));
  assert.equal(calls,1);
  network._readUrl.mock.restore();
  calls=0;
  t.mock.method(network,'_readUrl',async()=>{calls++;throw new network.FetchError('response too large');});
  await assert.rejects(network.get(raw,1024),/response too large/);
  assert.equal(calls,1);
});

test('four redirects succeed, fifth is rejected and each target is rechecked', async(t)=>{
  let count=4;
  const checked=[];
  t.mock.method(network,'_target',async(url)=>{checked.push(url);return {url,addresses:[]};});
  t.mock.method(network,'_once',async(u)=>{
    const i=Number(u.pathname.slice(1));
    return i<count ? {redirect:'/'+(i+1)} : {body:Buffer.from('ok'),contentType:'text/plain'};
  });
  assert.deepEqual((await network.get('http://example.org/0',512)).slice(0,2),[Buffer.from('ok'),'http://example.org/4']);
  assert.equal(checked.length,5);
  checked.length=0;count=5;
  await assert.rejects(network.get('http://example.org/0',512),/too many redirects/);
  assert.equal(checked.length,5);
});
