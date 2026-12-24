const test = require("node:test");
const assert = require("node:assert/strict");
const { createClient, reconstruct, gateStockPremiumRows } = require("../projection.js");
const periods = require("../audit/gate-stocks-20261224.json");

test("Gate stock perpetual: reconstruct all sampled hourly, four-hour and eight-hour settlements", () => {
  assert.equal(periods.length, 46);
  assert.equal(new Set(periods.map(p => p.coin)).size, 16);
  assert.deepEqual(new Set(periods.map(p => p.hours)), new Set([1, 4, 8]));
  assert.equal(periods.filter(p => Number(p.actual) !== 0).length, 26);
  for (const {coin, end, hours, cap, interest, actual, minutes} of periods) {
    assert.equal(minutes.length, hours * 60);
    const start = end - hours * 3600;
    const rows = gateStockPremiumRows(minutes.map((c,i) => ({t:start+60*(i+1), c})));
    const value = reconstruct({start:start*1000,end:end*1000,hours,samples:1,sampleOffset:1,cap,
      floor:-cap,divisor:8/hours,interest:Number(interest)/3}, rows);
    assert.equal(Number(value.toFixed(7)), Number(actual), coin + " at " + end);
  }
});

const start = 1798041600;
function sample(changes={}, rates=Array(20).fill("0.0012")) {
  const calls=[];
  const now = (start + 20*60+5)*1000;
  const fetcher=async (input, init)=>{
    const u = new URL(input);
    calls.push(u);
    assert.equal(init.credentials, "omit");
    assert.equal(init.method || "GET", "GET");
    const json = u.pathname.endsWith("/contracts/KORU_USDT")
      ? {name:"KORU_USDT",type:"direct",contract_type:"stocks",status:"trading",is_pre_market:false,
        in_delisting:false,interest_rate:"0",funding_interval:28800,funding_next_apply:start+28800,
        funding_rate_limit:"0.01",funding_rate:"0.0007",...changes}
      : rates.map((c,i)=>({c,t:start+60*(i+1)})).filter(r=>r.c!==null);
    return {ok:true,json:async()=>json};
  };
  const query=createClient(fetcher,()=>now,async()=>{}, {fallbackAfterMs:100,queryTimeoutMs:100});
  return {calls, run:()=>query("gate","KORU")};
}
test("stock perpetual takes minute closes directly without applying the ordinary Gate basis adjustment",async()=>{
  const h=sample(), r=await h.run();
  assert.equal(r.ok,true,r.error);
  assert.equal(r.observedMinutes,20);
  assert.ok(Math.abs(r.predicted - .0007)<1e-12);
  assert.match(r.method,/股票/);
  assert.equal(h.calls.length,2);
  assert.ok(h.calls[1].pathname.endsWith("/premium_index"));
  assert.equal(h.calls[1].searchParams.get("contract"),"KORU_USDT");
  const zero=await sample({funding_rate:"0"},Array(20).fill("0")).run();
  assert.equal(zero.ok,true);assert.equal(zero.predicted,0);
});
test("do not request premium history on unknown products, incomplete flags or changed stock terms",async()=>{
  for (const patch of [{name:"OTHER_USDT"},{type:"inverse"},{contract_type:"forex"},{contract_type:"indices"},
    {contract_type:"futures"},{is_pre_market:true},{in_delisting:true},{status:"halted"},
    {is_pre_market:undefined},{in_delisting:undefined},{interest_rate:null},{interest_rate:"0.0003"},
    {funding_rate_limit:""},{funding_rate:null},{funding_interval:0}]) {
    const h=sample(patch),r=await h.run();
    assert.equal(r.ok,false,JSON.stringify(patch));assert.equal(h.calls.length,1);
  }
});
test("a conflict, gap or mismatch cannot turn into a stock funding estimate",async()=>{
  for (const rows of [[{t:start,c:" " }],[{t:start,c:false}],[{t:start+1,c:"0"}],
    [{t:start,c:"0"},{t:start,c:"0.0001"}]]) assert.throws(()=>gateStockPremiumRows(rows));
  const rates=Array(20).fill("0.0012");rates[4]=null;
  for(const h of [sample({},rates),sample({funding_rate:"0.02"}),sample({funding_rate:"0.00075"})]) {
    const r=await h.run();assert.equal(r.ok,false);assert.equal(r.predicted,undefined);
  }
});
