importScripts("limits.js", "astro-reader.js", "rough-risk.js", "lighter.js", "projection.js");
const queryLimit = FundingRadarLimits.createClient();
importScripts("hl-cards.js");
const hlPairReads = new Map();
function getHlPairs(tabId, origin) {
  const key = JSON.stringify([tabId, origin]);
  if (!hlPairReads.has(key)) {
    const read = chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] }, world: "MAIN", func: readHlCardMarkets, args: [origin]
    }).then(rows => rows[0]?.result).finally(() => hlPairReads.delete(key));
    hlPairReads.set(key, read);
  }
  return hlPairReads.get(key);
}
// Only a requested EWY calculation or limit check uses the existing card
// resolver. Never send the dashboard configuration to an exchange.
function ewyContract(symbol, title, pairs) {
  if (/^(xyz|io):EWY$/i.test(symbol)) return symbol.split(":")[0].toLowerCase() + ":EWY";
  if (!Array.isArray(pairs)) return null;
  const matches = pairs.filter(p => {
    if (typeof p?.name !== "string") return false;
    const parts = p.name.toUpperCase().split("-").map(s => s.trim().replace(/USDT$/, ""));
    return parts.join("-") === title || (parts.length === 2 && parts.every(s => s === title));
  });
  if (!matches.length && title === "EWY") return "xyz:EWY";
  const name = resolveHlMarket(title, matches);
  return name === "EWY" ? "xyz:EWY" : ["xyz:EWY", "io:EWY"].includes(name) ? name : null;
}
const SCRIPT_ID = "funding-radar-links";
const riskReads = new Map();
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "read-frontend-risk") return;
  (async () => {
    const { siteOrigin } = await chrome.storage.local.get("siteOrigin");
    if (sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.id) || sender.frameId !== 0 ||
        !siteOrigin || new URL(sender.url).origin !== siteOrigin) throw new Error("来源未授权");
    const tabId = sender.tab.id;
    const key = `${tabId}:${siteOrigin}`;
    if (!riskReads.has(key)) {
      const pending = (async () => {
        const result = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: "MAIN", func: readAstroRiskSnapshot, args: [siteOrigin] });
        const value = result[0]?.result;
        if (!value || !Array.isArray(value.pairs) || !value.accounts) throw new Error("读取失败：请刷新看板；软件升级后可能需要重新适配");
        return { ok: true, report: FundingRadarRoughRisk.analyze(value) };
      })();
      riskReads.set(key, pending);
      pending.then(() => riskReads.delete(key), () => riskReads.delete(key));
    }
    return riskReads.get(key);
  })().then(sendResponse, () => sendResponse({ ok: false, error: "读取失败或软件版本不匹配，请刷新看板后重试" }));
  return true;
});

async function syncScript() {
  const { siteOrigin } = await chrome.storage.local.get("siteOrigin");
  const registered = await chrome.scripting.getRegisteredContentScripts();
  if (registered.length) {
    await chrome.scripting.unregisterContentScripts({ ids: registered.map(script => script.id) });
  }
  if (!siteOrigin) return;

  const url = new URL(siteOrigin);
  const match = `${url.protocol}//${url.hostname}/*`;
  if (!(await chrome.permissions.contains({ origins: [match] }))) return;

  await chrome.scripting.registerContentScripts([{
    id: SCRIPT_ID,
    matches: [match],
    js: ["linking.js", "limits.js", "alerts.js", "risk-inline.js", "projection-inline.js", "content.js"],
    css: ["content.css"],
    runAt: "document_idle",
    persistAcrossSessions: true
  }]);
}

chrome.runtime.onInstalled.addListener(() => { syncScript().catch(console.error); });
chrome.runtime.onStartup.addListener(() => { syncScript().catch(console.error); });
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "sync-script") return;
  syncScript().then(() => sendResponse({ ok: true }), error => sendResponse({ ok: false, error: String(error) }));
  return true;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!["hl-limit-query", "lighter-limit-query"].includes(message?.type)) return;
  (async () => {
    const { siteOrigin } = await chrome.storage.local.get("siteOrigin");
    if (sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.id) || sender.frameId !== 0 ||
        !siteOrigin || new URL(sender.url).origin !== siteOrigin || typeof message.symbol !== "string" || message.symbol.length > 60) {
      throw new Error("查询来源未授权");
    }
    if (message.type === "lighter-limit-query") return queryProjection.lighterLimit(message.symbol);
    const pairs = /^(xyz|io):EWY$/i.test(message.symbol) ? [] : await getHlPairs(sender.tab.id, siteOrigin);
    const resolved = Array.isArray(pairs) && resolveHlMarket(message.symbol, pairs);
    const market = /^(?:(xyz|io):)?EWY$/i.test(message.symbol)
      ? ewyContract(message.symbol, message.symbol.toUpperCase(), pairs)
      : resolved === "EWY" ? "xyz:EWY" : resolved;
    if (!market) return { state: "unknown", reason: "未能从看板配置唯一确认 HL 合约与市场", checkedAt: Date.now() };
    const [dex, coin] = market.includes(":") ? market.split(":") : ["", market];
    const result = await queryLimit(coin, dex);
    return { ...result, market, reason: market + " · " + result.reason };
  })().then(sendResponse, () => sendResponse({ state: "unknown", reason: "无法查询，请刷新看板或重新保存插件设置", checkedAt: Date.now() }));
  return true;
});

const queryProjection = FundingRadarProjection.createClient();
const projectionRequests = new Map();
chrome.tabs?.onRemoved?.addListener(tabId => {
  for (const [key, entry] of projectionRequests) if (entry.tabId === tabId) {
    entry.controller.abort(); projectionRequests.delete(key);
  }
});
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!["funding-projection", "funding-projection-cancel"].includes(message?.type)) return;
  (async () => {
    const { siteOrigin } = await chrome.storage.local.get("siteOrigin");
    if (sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.id) || sender.frameId !== 0 ||
        !siteOrigin || new URL(sender.url).origin !== siteOrigin) throw new Error("查询来源未授权");
    const requestId = message.requestId;
    if (typeof requestId !== "string" || requestId.length > 100) throw new Error("请求编号无效");
    const key = sender.tab.id + ":" + requestId;
    if (message.type === "funding-projection-cancel") {
      projectionRequests.get(key)?.controller.abort();
      projectionRequests.delete(key);
      return { ok: true };
    }
    const entry = { controller: new AbortController(), tabId: sender.tab.id };
    projectionRequests.get(key)?.controller.abort();
    projectionRequests.set(key, entry);
    try {
      let symbol = message.symbol;
      if (message.exchange === "hyperliquid" && typeof symbol === "string" && /^EWY$/i.test(symbol)) {
        const title = message.cardTitle ?? symbol;
        if (typeof title !== "string" || !/^(?:EWY|EWY-[a-z0-9_]{1,60}|[a-z0-9_]{1,60}-EWY)$/i.test(title)) {
          return { ok: false, error: "HL 卡片名称无法确认" };
        }
        const pairs = await getHlPairs(sender.tab.id, siteOrigin);
        entry.controller.signal.throwIfAborted();
        symbol = ewyContract(symbol, title.toUpperCase(), pairs);
        if (!symbol) return { ok: false, error: "无法唯一确认 HL 的 EWY 市场，请核对卡片配置" };
      }
      return await queryProjection(message.exchange, symbol, {
        signal: entry.controller.signal,
        onProgress: progress => {
          if (!entry.controller.signal.aborted) chrome.tabs.sendMessage(sender.tab.id,
            { type: "funding-projection-progress", requestId, progress }, { frameId: 0 }).catch(() => {});
        }
      });
    } finally { if (projectionRequests.get(key) === entry) projectionRequests.delete(key); }
  })().then(sendResponse, () => sendResponse({ ok: false, error: "无法查询，请刷新看板或重新保存插件设置" }));
  return true;
});
