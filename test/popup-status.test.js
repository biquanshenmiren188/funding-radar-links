const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm"), fs = require("node:fs");
const origin = "https://dashboard.example.test";
const version = require("../manifest.json").version;
async function open(tab, response, siteOrigin = origin) {
  const fields = new Map(), sent = [], queries = [];
  const document = {querySelector(id) {
    if (!fields.has(id)) fields.set(id,{classList:{toggle(){}},addEventListener(){},querySelector:()=>({})});
    return fields.get(id);
  }};
  const chrome = {
    runtime:{getManifest:()=>({version})},
    storage:{local:{get:async()=>({siteOrigin})}},
    tabs:{query:async q=>{queries.push({...q});return [tab];},
      sendMessage:async(id,msg,options)=>{sent.push([id,{...msg},{...options}]);return response;}}
  };
  vm.runInNewContext(fs.readFileSync(require.resolve("../popup.js"),"utf8"),{
    document,chrome,URL,FundingRadarLimits:require("../limits.js")
  });
  await new Promise(resolve=>setImmediate(resolve));
  return {text:fields.get("#tool-status").textContent,sent,queries};
}
test("popup only contacts the active configured origin and top frame",async()=>{
  const tab={id:7,url:origin+"/dashboard"};
  const check=await open(tab,{version,cards:2,links:2,limits:1,estimates:3});
  assert.deepEqual(check.queries,[{active:true,currentWindow:true,url:origin+"/*"}]);
  assert.deepEqual(check.sent,[[7,{type:"funding-radar-ui-status"},{frameId:0}]]);
  assert.match(check.text,/已加载.*探 2.*查 1.*算 3/);
  for(const url of [origin+":8443/","https://other.test/",undefined]){
    assert.equal((await open({...tab,url})).sent.length,0);
  }
  assert.equal((await open(tab,{},null)).queries.length,0);
});
test("popup distinguishes empty pages from stale or absent content scripts",async()=>{
  const tab={id:7,url:origin+"/"}, empty={version,cards:0,links:0,limits:0,estimates:0};
  assert.match((await open(tab,empty)).text,/已加载.*暂无卡片/);
  for(const result of [null,{...empty,version:"old"},{...empty,cards:-1},{...empty,links:"private"}]){
    assert.match((await open(tab,result)).text,/请刷新看板/);
  }
});
