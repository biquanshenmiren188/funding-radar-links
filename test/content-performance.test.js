const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
test('index mutations coalesce and use the index-only renderer instead of all card features',async()=>{
 let observer,frame, indexUpdates=0, fullUpdates=0;
 const card={isConnected:false};
 const row={textContent:'实时指数: -1 | -2',closest:selector=>selector==='.ant-card'?card:null};
 const node={nodeType:1,closest:selector=>selector==='p'?row:null};
 const context={console,Node:{TEXT_NODE:3,ELEMENT_NODE:1},location:{origin:'https://local.test'},
  document:{hidden:false,body:{},querySelectorAll:()=>[card],addEventListener(){},removeEventListener(){}},
  requestAnimationFrame:fn=>{frame=fn;return 1},cancelAnimationFrame(){},setTimeout(){},clearTimeout(){},
  MutationObserver:class{constructor(fn){observer=fn}observe(){}disconnect(){}},
  FundingRadarLinking:{DEFAULT_RADAR_ORIGIN:'https://radar.test',readCard(){fullUpdates++;throw Error('unexpected full render')}},
  FundingRadarLimits:{settings:()=>({enabled:false}),parseCoins:()=>[],createReleaseTracker:()=>()=>false},
  FundingRadarAlerts:{createNotifier:()=>({clear(){}})},
  FundingRadarInlineRisk:{create:()=>({start(){},stop(){},render(){},visibilityChanged(){}})},
  FundingRadarProjectionInline:{isIndexRow:require('../projection-inline.js').isIndexRow,create:()=>({start(){},stop(){},updateIndex(){indexUpdates++},render(){fullUpdates++}})},
  chrome:{storage:{local:{get:async()=>({siteOrigin:'https://local.test'})},onChanged:{addListener(){},removeListener(){}}}}
 };
 vm.runInNewContext(fs.readFileSync(require.resolve('../content.js'),'utf8'),context);
 await new Promise(r=>setImmediate(r));frame();card.isConnected=true;
 observer(Array.from({length:100},()=>({target:node,addedNodes:[]})));frame();
 assert.equal(indexUpdates,1);assert.equal(fullUpdates,0);
 row.textContent='溢价指数: -0.0098 | 0.1879';
 observer(Array.from({length:100},()=>({target:node,addedNodes:[]})));frame();
 assert.equal(indexUpdates,2);assert.equal(fullUpdates,0);
 row.textContent='Premium Index: -0.0098 | 0.1879';
 observer(Array.from({length:100},()=>({target:node,addedNodes:[]})));frame();
 assert.equal(indexUpdates,3);assert.equal(fullUpdates,0);
});
test('recognize only exact index labels, never similarly named prices or forecasts',()=>{
 const {isIndexRow}=require('../projection-inline.js');
 for(const textContent of ['溢价指数: --  |  --','实时指数： 0 | 0',' Premium Index: 0 | 0']) assert.ok(isIndexRow({textContent}));
 for(const textContent of ['Premium Index Price: 0 | 0','Funding: 0 | 0','预估溢价指数: 0 | 0']) assert.ok(!isIndexRow({textContent}));
});

const {indexPair}=require('../projection-inline.js');
function span(textContent,own=false){
 return {tagName:"SPAN",textContent,classList:{contains:c=>own&&c==="funding-radar-projection"}};
}
test("2.1.1 index labels can be separate from signed, percent or missing values",()=>{
 for(const [raw,values] of [[" +0.004% ｜ −0.011% ",["+0.004%","−0.011%"]],["-- | -0.124",["--","-0.124"]],["—|.05",["—",".05"]]]){
  const source=span(raw);
  assert.deepEqual(indexPair({children:[span("溢价指数："),source,span("0 | 0",true)]}),{source,values});
 }
});
test("keep ambiguous index values and non-index badges in the original dashboard",()=>{
 for(const children of [[span("1|2"),span("3|4")],[span("1|2|3")],[span(" | 2")],[span("1 | 编辑")],
    [span("1 | 2",true)],[{tagName:"BUTTON",textContent:"1 | 2"}],[span("溢价指数: 1 | 2")]]){
  assert.equal(indexPair({children}),null);
 }
});

test("only our popup can read aggregate tool counts, never card content",async()=>{
 let listener, storage;
 const {version}=require("../manifest.json");
 const runtime={id:"mock",getURL:path=>"chrome-extension://mock/"+path,getManifest:()=>({version}),
   onMessage:{addListener:f=>listener=f,removeListener:f=>{if(listener===f)listener=undefined}}};
 const counts={".ant-card-head .pair-name-link":2,"a.funding-radar-link":2,
   ".funding-radar-limit-button":1,".funding-radar-projection-button:not([hidden])":3};
 const context={console,location:{origin:"https://local.test"},clearTimeout,
   document:{hidden:false,body:{},querySelectorAll:s=>Array(counts[s]||0).fill({textContent:"private"}),addEventListener(){},removeEventListener(){}},
   MutationObserver:class{observe(){}disconnect(){}},
   FundingRadarLinking:{DEFAULT_RADAR_ORIGIN:"https://radar.test"},
   FundingRadarLimits:require("../limits.js"),FundingRadarAlerts:{createNotifier:()=>({clear(){}})},
   FundingRadarInlineRisk:{create:()=>({start(){},stop(){},render(){},visibilityChanged(){}})},
   chrome:{runtime,storage:{local:{get:async()=>({siteOrigin:"https://local.test"})},onChanged:{addListener:f=>storage=f,removeListener(){}}}}};
 vm.runInNewContext(fs.readFileSync(require.resolve("../content.js"),"utf8"),context);
 await new Promise(r=>setImmediate(r));
 const sender={id:runtime.id,url:runtime.getURL("popup.html")}, msg={type:"funding-radar-ui-status"};
 const replies=[];
 for(const source of [{...sender,id:"other"},{...sender,url:"https://local.test/"},sender])listener(msg,source,v=>replies.push({...v}));
 assert.deepEqual(replies,[{version,cards:2,links:2,limits:1,estimates:3}]);
 storage({siteOrigin:{newValue:"https://other.test"}},"local");
 assert.equal(listener,undefined);
});
