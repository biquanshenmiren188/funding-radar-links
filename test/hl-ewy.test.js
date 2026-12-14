const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm'), fs = require('node:fs');
const {createClient} = require('../projection.js');
const linking = require('../linking.js');
const {resolveHlMarket} = require('../hl-cards.js');

const hour = 3600000, at = 1800000000000;
function snapshot(dex, funding) {
  return [{universe:[{name:dex+':OTHER'}, {name:dex+':EWY'}]},[{funding:'0.003'}, {funding}]];
}
test('EWY resolves xyz by default, preserves io and uses the correct hourly funding fraction exactly once',async()=>{
  const calls=[];
  const client=createClient(async (url, init)=>{
    assert.equal(url,'https://api.hyperliquid.xyz/info');
    assert.equal(init.credentials,'omit');
    const args=JSON.parse(init.body);
    assert.deepEqual(Object.keys(args).sort(),['dex','type']);
    assert.equal(args.type,'metaAndAssetCtxs');
    calls.push(args.dex);
    return {ok:true,json:async()=>snapshot(args.dex,args.dex==='io'?'0.00041':'-0.00203')};
  },()=>at+12345,async()=>{});
  const [defaultMarket,xyz,io]=await Promise.all(['EWY','XYZ:ewy','io:EWY'].map(name=>client('hyperliquid',name)));
  for (const result of [defaultMarket,xyz,io]) {
    assert.equal(result.ok,true,result.error);
    assert.equal(result.floor,-0.005);assert.equal(result.cap,0.005);
    assert.equal(result.end,at+hour);assert.equal(result.hours,1);
    assert.equal(result.kind,'official');
  }
  assert.equal(defaultMarket.symbol,'xyz:EWY');
  assert.equal(xyz.predicted,-0.00203);
  assert.equal(defaultMarket.predicted,xyz.predicted);
  assert.equal(io.symbol,'io:EWY');assert.equal(io.predicted,0.00041);
  assert.deepEqual(calls.sort(),['io','xyz']);
  for (const [exchange,name] of [['hyperliquid','bad:EWY'],['hyperliquid','io:AAA'],['lighter','io:EWY']])
    assert.equal((await client(exchange,name)).ok,false);
  assert.equal(calls.length,2);
});
test('A missing, delisted, malformed, ambiguous or out-of-bounds EWY must never use a different market',async()=>{
  for (const modify of [
    v=>{v[0].universe[1].isDelisted=true},
    v=>{v[0].universe[1].name='xyz:EWY'},
    v=>{v[0].universe[0].name='io:EWY'},
    v=>v[1].shift(),
    ...[null,false,' ','NaN','0.0051','-0.0051'].map(x=>v=>{v[1][1].funding=x})
  ]) {
    const v=snapshot('io','0');modify(v);
    const client=createClient(async(_url,init)=>{
      assert.equal(JSON.parse(init.body).dex,'io');return {ok:true,json:async()=>v};
    },()=>at+1000,async()=>{});
    const r=await client('hyperliquid','io:EWY');
    assert.equal(r.ok,false);assert.equal(r.predicted,undefined);
  }
  let now=at+hour-1;
  const client=createClient(async()=>({ok:true,json:async()=>{now++;return snapshot('xyz','0')}}),()=>now,async()=>{});
  assert.equal((await client('hyperliquid','EWY')).ok,false);
});
test('Wait for verified card identity before querying. Explicit markets, conflicts and the Lighter side stay separate',async()=>{
  const listeners=[],requests=[];
  let reads=0,pairs=[];
  const ctx={URL,AbortController,importScripts(){},readHlCardMarkets(){},resolveHlMarket,
    FundingRadarLimits:{createClient:()=>async(coin,dex)=>({state:'open',reason:'ok',coin,dex})},
    FundingRadarProjection:{createClient:()=>async(exchange,symbol)=>{requests.push([exchange,symbol]);return {ok:true,symbol}}},
    chrome:{runtime:{id:'x',onMessage:{addListener:f=>listeners.push(f)},onInstalled:{addListener(){}},onStartup:{addListener(){}}},
      storage:{local:{get:async()=>({siteOrigin:'https://test.example'})}},
      scripting:{executeScript:async()=>{reads++;return [{result:pairs}]}}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../background.js'),'utf8'),ctx);
  const sender={id:'x',url:'https://test.example/',tab:{id:3},frameId:0};
  async function send(type,options={},from=sender){
    return new Promise(resolve=>assert.ok(listeners.some(f=>f({type,requestId:'4',symbol:'EWY',exchange:'hyperliquid',...options},from,resolve))));
  }
  const project='funding-projection';
  const first=await send(project,{},{...sender,frameId:2});assert.equal(first.ok,false);assert.equal(reads,0);
  assert.equal((await send(project,{exchange:'lighter'})).symbol,'EWY');assert.equal(reads,0);
  assert.equal((await send(project,{symbol:'io:EWY'})).symbol,'io:EWY');assert.equal(reads,0);
  assert.equal((await send(project)).symbol,'xyz:EWY');
  const pair={name:'EWY',type:'FF',buyEx:'lighter',sellEx:'gc-hl',bEffectiveHlDex:'io'};
  pairs=[pair];
  assert.equal((await send(project)).symbol,'io:EWY');
  assert.equal((await send('hl-limit-query')).market,'io:EWY');
  pairs=[{...pair,bEffectiveHlDex:'default'}];
  assert.equal((await send('hl-limit-query')).market,'xyz:EWY');
  const count=requests.length;
  for (pairs of [null, [pair,{...pair,bEffectiveHlDex:'xyz'}],[{...pair,bMarketSymbol:'xyz:EWY'}]]) {
    assert.equal((await send(project)).ok,false);
    assert.equal((await send('hl-limit-query')).state,'unknown');
  }
  assert.equal(requests.length,count);
  pairs=[{...pair,name:'BTC-EWY',type:'FR'}];
  assert.equal((await send(project,{cardTitle:'BTC-EWY'})).symbol,'io:EWY');
});
function card(name,venues){
  const tags=venues.map(textContent=>({textContent,classList:{contains:c=>c==='ant-tag-gold'}}));
  return {querySelector:()=>({textContent:name}),querySelectorAll:()=>[{textContent:'交易所: ',querySelectorAll:()=>tags}]};
}
test('EWY routes only the HL future to its builder. Confirmed io links expire and cannot override an explicit market',()=>{
  const sample=card('EWY',['lighter','gc-hl']);
  const route=(c=sample)=>new URL(linking.makeRadarUrl(linking.readCard(c))).searchParams.get('combo');
  assert.equal(route(),'FF.EWY.lighter.hyperliquid');
  linking.rememberEwy('EWY','io:EWY',Date.now()-123000);assert.equal(route(),'FF.EWY.lighter.hyperliquid');
  linking.rememberEwy('EWY','io:EWY',Date.now());
  assert.equal(route(),'lighter.F.EWY.hyperliquid.F.io:EWY');
  assert.equal(route(card('xyz:EWY',['hl','lighter'])),'hyperliquid.F.xyz:EWY.lighter.F.EWY');
  const explicit=card('IO:EWY',['hl','lighter']);
  assert.equal(route(explicit),'hyperliquid.F.io:EWY.lighter.F.EWY');
  assert.deepEqual(linking.readLimitCard(explicit).legs.map(l=>l.symbol),['IO:EWY','EWY']);
  assert.equal(linking.readCard(card('io:EWY',['bybit','lighter'])),null);
  assert.equal(route(card('EWY',['bybit','lighter'])),'FF.EWY.bybit.lighter');
  linking.rememberEwy('EWY',null);assert.equal(route(),'FF.EWY.lighter.hyperliquid');
  linking.rememberEwy('BTC-EWY','io:EWY',Date.now());
  assert.equal(route(card('🟪BTC-EWY',['lighter','hl'])),'lighter.F.BTC.hyperliquid.F.io:EWY');
});
