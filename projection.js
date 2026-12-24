(function (root) {
  "use strict";
  const MINUTE = 60000;
  // Protocol funding rule checked 2026-12-14. The API already returns the
  // hourly fraction. Never cap or rescale a rate to make it pass validation.
  const HL_HOURLY_CAP = 0.005;
  function ewyName(coin) {
    const match = /^(?:(xyz|io):)?EWY$/i.exec(coin);
    return match ? (match[1] || "xyz").toLowerCase() + ":EWY" : null;
  }
  // OKX publishes one sample per minute with a seconds component in ts.
  // Lookup uses the same minute buckets as weightedHistory; retain raw timestamps
  // for freshness, pagination and conflicting-sample validation.
  const minuteBucket = t => Math.floor(t / MINUTE) * MINUTE;
  const EXCHANGES = ["binance", "aster", "bybit", "bitget", "gate", "okx", "hyperliquid", "lighter"];
  // User's constant recent-premium scenario. 5/10-minute window selected on
  // development data only; all six adopted at the user's explicit request,
  // including Bitget/Gate where independent error did not consistently improve.
  // Never changes a venue's accrued-history weights or funding formula.
  const FORECAST_METHODS = Object.freeze({ binance: "mean10", aster: "mean10", gate: "mean10",
    bybit: "mean5", bitget: "mean10", okx: "mean10", hyperliquid: "official", lighter: "official" });
  const UNVERIFIED = Object.freeze({});
  // 0.005 percentage points, exclusively the historical sampling uncertainty.
  // Future market movement is not bounded by this threshold.
  const MAX_SAMPLING_ERROR = 0.00005;
  const finite = value => value !== "" && value !== null && value !== undefined && Number.isFinite(Number(value));
  function number(value) { if (!finite(value)) throw new Error("官方数据字段缺失"); return Number(value); }
  const clamp = (x, low, high) => Math.max(low, Math.min(high, x));
  // Gate API adapter, established by historical settlement and live-rate replays.
  // Premium stamped t pairs with the mark/index closes of the candle at t - 1m.
  // Do not use t's candle close: that introduces a minute of look-ahead.
  // This normalization is an empirical API finding, not a documented fee formula.
  function gatePremiumRows(premium, marks, indices) {
    function indexed(rows) {
      if (!Array.isArray(rows)) throw new Error("Gate 历史数据返回异常");
      const map = new Map();
      for (const row of rows) {
        const t = number(row.t) * 1000, close = number(row.c);
        if (map.has(t) && map.get(t) !== close) throw new Error("Gate 同一分钟历史数据冲突");
        map.set(t, close);
      }
      return map;
    }
    const p = indexed(premium), m = indexed(marks), ind = indexed(indices), result = [];
    for (const [t, value] of p) {
      const previous = t - MINUTE;
      if (!m.has(previous) || !ind.has(previous)) continue; // gap repair handles missing inputs
      const mark = m.get(previous), index = ind.get(previous);
      if (mark <= 0 || index <= 0) throw new Error("Gate 标记价或指数价异常");
      const normalized = value * mark / index;
      if (!Number.isFinite(normalized)) throw new Error("Gate 溢价换算异常");
      result.push({ t, p: normalized, close: normalized });
    }
    return result;
  }
  // Stocks: premium_index already supplies the minute premium. A second
  // mark/index correction distorts it. See audit/gate-stocks-20261224.json.
  function gateStockNumber(value) {
    if (typeof value !== "number" && !(typeof value === "string" && value.trim()))
      throw new Error("Gate 股票永续缺少有效参数");
    return number(value);
  }
  function gateStockPremiumRows(premium) {
    if (!Array.isArray(premium)) throw new Error("Gate 股票永续历史数据异常");
    const minutes = new Map();
    for (const row of premium) {
      const t = gateStockNumber(row?.t) * 1000, close = gateStockNumber(row?.c);
      if (!Number.isSafeInteger(t) || t <= 0 || t % MINUTE !== 0) throw new Error("Gate 分钟边界异常");
      if (minutes.has(t) && minutes.get(t).close !== close) throw new Error("Gate 同一分钟溢价冲突");
      minutes.set(t, {t, p:close, close});
    }
    return [...minutes.values()];
  }
  function weightedHistory(config, rows, minutes, asOf) {
    const { start, samples, equal, sampleOffset = 0 } = config;
    const byMinute = new Map();
    let latest;
    for (const row of [...rows].sort((a, b) => a.t - b.t)) {
      if (row.t > asOf) continue;
      const index = Math.floor((row.t - start) / MINUTE) - sampleOffset;
      if (index < 0 || index >= minutes) continue;
      if (![row.t, row.p, row.close].every(Number.isFinite)) throw new Error("溢价数据异常");
      const old = byMinute.get(index);
      if (old && old.t !== row.t) throw new Error("同一分钟存在多个溢价采样，口径未核实");
      byMinute.set(index, row);
    }
    let past = 0, weight = 0, low = 0, high = 0, ema30;
    for (let i = 0; i < minutes; i++) {
      const r = byMinute.get(i);
      if (!r || (r.count !== undefined && r.count !== samples)) {
        const stamp = new Date(start + (i + sampleOffset) * MINUTE).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
        throw new Error(`本周期历史溢价有缺口：${stamp}（UTC+8）${r ? `采样 ${r.count}/${samples}` : "尚未返回"}，等待官方补齐后自动重试`);
      }
      latest = r; // The extrapolation anchor must belong to validated, completed history.
      ema30 = i === 0 ? r.p : (2 / 31) * r.p + (29 / 31) * ema30;
      const first = i * samples + 1;
      const w = equal ? samples : (first + first + samples - 1) * samples / 2;
      past += r.p * w; weight += w;
      if (config.bounded) {
        if (![r.low, r.high].every(Number.isFinite) || r.low > r.high || r.p < r.low || r.p > r.high || r.close < r.low || r.close > r.high) throw new Error("溢价高低值异常");
        // Every positive-weight five-second observation lies inside its minute's
        // extrema. This encloses all unknown intra-minute orderings, not a CI.
        low += r.low * w; high += r.high * w;
      } else { low += r.p * w; high += r.p * w; }
    }
    return { past, weight, latest, low, high, ema30 };
  }
  // Uses the same sample alignment and weights as live projections, for historical audits.
  function reconstruct(config, rows) {
    const { past, weight } = weightedHistory(config, rows, config.hours * 60, config.end);
    return fee(past / weight, config);
  }
  function reconstructRange(config, rows) {
    const { low, high, weight } = weightedHistory({ ...config, bounded: true }, rows, config.hours * 60, config.end);
    return [fee(low / weight, config), fee(high / weight, config)];
  }
  // Bybit quotes base interest per eight hours, including on short-interval markets.
  function bybitBaseInterest(coin) {
    return ["USDC", "ETHBTC"].includes(coin) ? 0 : 0.0001;
  }
  function fee(premium, config) {
    const { interest, divisor, floor, cap } = config;
    return clamp((premium + clamp(interest - premium, -0.0005, 0.0005)) / divisor, floor, cap);
  }
  function validateConfig(config, now) {
    const { start, end, hours, samples, floor, cap, interest, divisor } = config;
    if (![start, end, hours, samples, floor, cap, interest, divisor, now].every(Number.isFinite) ||
        ![1, 2, 4, 8].includes(hours) || end - start !== hours * 3600000 ||
        now < start || now >= end || floor >= cap || divisor <= 0 || ![1, 12].includes(samples)) throw new Error("结算周期或费率参数未核实");
  }
  // Explicitly a current-only scenario, not a reconstruction of missing history.
  // Keep the exchange timestamp: generating a result must never renew old data.
  function projectCurrentPremium(config, now) {
    validateConfig(config, now);
    const premium = config.livePremium, premiumAt = config.livePremiumAt ?? config.serverTime, parameterAt = config.serverTime;
    if (!Number.isFinite(parameterAt) || parameterAt <= 0 || now - parameterAt >= 120000 || parameterAt > now + 30000) throw new Error("官方费率参数已过期");
    if (!Number.isFinite(premium) || !Number.isFinite(premiumAt) || premiumAt <= 0 ||
        now - premiumAt >= 120000 || premiumAt > now + 30000) throw new Error("当前溢价指数缺失或已过期");
    const predicted = fee(premium, config);
    return { kind: "current-only", predicted, currentPremium: premium, forecastPremium: premium,
      forecastMethod: "current-only", premiumAt, parameterAt, sourceTime: config.livePremiumSourceTime ?? premiumAt,
      validUntil: Math.min(config.end, premiumAt + 120000, parameterAt + 120000),
      average: premium, observedMinutes: 0, totalMinutes: config.hours * 60,
      end: config.end, hours: config.hours, floor: config.floor, cap: config.cap,
      officialRate: config.officialRate, checkedAt: now,
      method: `${(config.exchange || "交易所").toUpperCase()} ${config.livePremiumSource || "当前官方溢价指数"} · 历史未就绪时的简化估算`,
      assumption: "假设整期溢价均为当前水平，未计入真实历史累计；非最终结算费率" };
  }
  // The scenario uses a real, fixed-length recent window, including minutes
  // from the prior settlement cycle when necessary. It never substitutes a
  // shorter window, future candles, or mark/index basis for premium index.
  function recentPremium(config, rows, elapsed, windowMinutes) {
    if (![5, 10].includes(windowMinutes)) throw new Error("近期溢价窗口未核实");
    const last = config.start + (elapsed - 1 + (config.sampleOffset || 0)) * MINUTE;
    const first = last - (windowMinutes - 1) * MINUTE;
    const byMinute = new Map();
    for (const r of rows) {
      const t = minuteBucket(r.t);
      if (t < first || t > last) continue;
      const old = byMinute.get(t);
      if (old && old.t !== r.t) throw new Error("近期同一分钟存在多个溢价采样");
      byMinute.set(t, r);
    }
    let sum = 0;
    for (let t = first; t <= last; t += MINUTE) {
      const r = byMinute.get(t);
      if (!r || !Number.isFinite(r.p) || (r.count !== undefined && r.count !== config.samples)) {
        throw new Error(`最近 ${windowMinutes} 分钟溢价有缺口，等待补齐后自动重试`);
      }
      sum += r.p;
    }
    return sum / windowMinutes;
  }
  // All inputs are decimal fractions, never display percentages. OHLC averages are
  // approximations of unavailable five-second samples, explicitly labelled in UI.
  function project(config, rows, now) {
    const { start, end, hours, samples, equal, floor, cap, interest, divisor } = config;
    validateConfig(config, now);
    const expectedAsOf = Math.floor(now / MINUTE) * MINUTE - (config.forecastLagMinutes || 0) * MINUTE;
    let elapsed = Math.floor((expectedAsOf - start) / MINUTE);
    if (elapsed < 1) throw new Error("本周期首个完整分钟尚未发布，稍后重试");
    if (!rows.length) throw new Error("最新溢价尚未更新，稍后重试");
    const maxLag = config.maxHistoryLagMinutes || 0;
    if (maxLag) {
      const indexed = new Map(rows.map(r => [minuteBucket(r.t), r]));
      const expected = elapsed;
      while (elapsed > 0) {
        const r = indexed.get(start + (elapsed - 1 + (config.sampleOffset || 0)) * MINUTE);
        if (r && (r.count === undefined || r.count === samples)) break;
        elapsed--;
      }
      if (!elapsed) throw new Error(`本周期已开始 ${expected} 分钟，尚无可用完整分钟，等待官方补齐后自动重试`);
      if (expected - elapsed > maxLag) throw new Error(`官方完整历史延迟超过 ${maxLag} 分钟，等待更新后自动重试`);
    }
    const dataAsOf = start + elapsed * MINUTE;
    const historyLagMinutes = Math.max(0, (expectedAsOf - dataAsOf) / MINUTE);
    const { past, weight, latest, low, high, ema30 } = weightedHistory(config, rows, elapsed, dataAsOf);
    if (!latest || now - latest.t > 120000 + maxLag * MINUTE) throw new Error("最新溢价尚未更新，稍后重试");
    if (config.verifyGate && weight > 0 &&
        (!Number.isFinite(config.officialRate) || Math.abs(fee(past / weight, config) - config.officialRate) > (config.gateStock ? 0.00000005001 : 0.00000050001))) {
      throw new Error("Gate 本周期计算与官方费率尚未同步，正在重新核对");
    }
    const n = hours * 60 * samples;
    const total = equal ? n : n * (n + 1) / 2;
    const futureWeight = total - weight;
    const forecastMethod = config.forecastMethod || "last";
    if (!["last", "minute", "ema30", "mean5", "mean10"].includes(forecastMethod)) throw new Error("外推方法未核实");
    const windowMinutes = forecastMethod === "mean5" ? 5 : forecastMethod === "mean10" ? 10 : 0;
    const forecastPremium = windowMinutes ? recentPremium(config, rows, elapsed, windowMinutes) : forecastMethod === "minute" ? latest.p : forecastMethod === "ema30" ? ema30 : latest.close;
    const anchorLabel = windowMinutes ? `最近 ${windowMinutes} 个完整分钟的平均溢价指数` : forecastMethod === "minute" ? "最新完整分钟的 OHLC 近似均值" : forecastMethod === "ema30" ? "本周期完整分钟的 EMA30 平滑溢价（系数 2/31）" : "最新完整分钟的末次溢价";
    const average = (past + forecastPremium * futureWeight) / total;
    const lower = fee((low + forecastPremium * futureWeight) / total, config);
    const upper = fee((high + forecastPremium * futureWeight) / total, config);
    const predicted = fee(average, config);
    const samplingError = Math.max(predicted - lower, upper - predicted, 0);
    return { predicted, lower, upper, samplingError, rangeOnly: !!config.bounded && samplingError > MAX_SAMPLING_ERROR,
      currentPremium: latest.close, forecastPremium, forecastMethod, premiumAt: latest.t, dataAsOf, historyLagMinutes, futureWeightRatio: futureWeight / total, average,
      observedMinutes: elapsed, totalMinutes: hours * 60, end, hours, floor, cap,
      officialRate: config.officialRate, checkedAt: now,
      method: config.gateStock ? "Gate 股票 / ETF 永续 · 官方分钟溢价直接加权 · 已核对官方当前费率"
        : config.verifyGate ? "Gate 分钟溢价按标记价/指数价换算 · 时间递增加权 · 已核对官方当前费率" : samples === 12 ? "分钟 OHLC 近似 5 秒采样；用每分钟高低值计算采样误差区间" : "官方分钟溢价采样",
      assumption: `以${anchorLabel}外推剩余时间；分钟内保持同一数据快照，未来行情变化仍可造成较大偏差，非最终结算费率` };
  }
  function createClient(fetcher = fetch, clock = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), { queryTimeoutMs = 20000, fallbackAfterMs = 30000, okxFallbackAfterMs = fallbackAfterMs, currentPremiumTimeoutMs = 5000, socketFactory } = {}) {
    const flights = new Map(), cache = new Map(), history = new Map(), requests = new Map();
    const lanes = new Map(), currentOnly = new Map();
    let lighter;
    function lighterClient() {
      const api = root.FundingRadarLighter || (typeof module !== "undefined" && require("./lighter.js"));
      return lighter ??= api.createClient(fetcher, clock, socketFactory);
    }
    function publish(entry, progress) {
      entry.progress = progress;
      for (const listener of entry.listeners || []) { try { listener(progress); } catch (_) {} }
    }
    function bounded(promise, signal) {
      if (signal.aborted) return Promise.reject(signal.reason);
      return new Promise((resolve, reject) => {
        const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
        signal.addEventListener("abort", abort, { once: true });
        Promise.resolve(promise).then(value => { signal.removeEventListener("abort", abort); resolve(value); }, error => { signal.removeEventListener("abort", abort); reject(error); });
      });
    }
    function consume(entry, signal, onProgress) {
      const consumer = Symbol(); entry.consumers.add(consumer);
      if (onProgress) {
        entry.listeners.add(onProgress);
        if (entry.interimResult) { try { onProgress({ stage: "current-only", result: entry.interimResult }); } catch (_) {} }
        if (entry.progress) { try { onProgress(entry.progress); } catch (_) {} }
      }
      return bounded(entry.promise, signal).finally(() => {
        entry.consumers.delete(consumer);
        if (onProgress) entry.listeners.delete(onProgress);
        // Shared metadata remains alive while another market still needs it.
        if (!entry.settled && !entry.consumers.size) entry.controller.abort(new Error("本轮查询已结束"));
      });
    }
    async function requestJson(url, body, signal, onProgress) {
      signal.throwIfAborted();
      const requestKey = url + (body ? "#" + JSON.stringify(body) : "");
      const old = requests.get(requestKey);
      if (old && !old.controller.signal.aborted && (!old.settled || clock() - old.at < 9000)) {
        if (old.settled) { onProgress?.({ stage: "cache", endpoint: new URL(url).pathname, queueMs: 0, requestMs: 0 }); return consume(old, signal); }
        return consume(old, signal, onProgress);
      }
      const host = new URL(url).host;
      const previous = lanes.get(host) || Promise.resolve();
      const entry = { at: clock(), controller: new AbortController(), consumers: new Set(), listeners: new Set(), settled: false };
      const requestSignal = entry.controller.signal;
      const queuedAt = clock(), endpoint = new URL(url).pathname;
      publish(entry, { stage: "queued", endpoint });
      const promise = previous.catch(() => {}).then(async () => {
        requestSignal.throwIfAborted();
        const began = clock(), queueMs = began - queuedAt;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            publish(entry, { stage: attempt ? "retry" : "request", endpoint, attempt: attempt + 1, queueMs });
            const attemptSignal = AbortSignal.any([requestSignal, AbortSignal.timeout(10000)]);
            const response = await bounded(fetcher(url, { signal: attemptSignal, credentials: "omit", redirect: "error", cache: "no-store",
              ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) }), attemptSignal);
            if (!response.ok) {
              if (response.status === 429 || response.status >= 500) {
                if (attempt < 2) {
                  publish(entry, { stage: "retry", endpoint, attempt: attempt + 1, queueMs });
                  await bounded(sleep(Math.min(10000, Math.max(1000 * 2 ** attempt, Number(response.headers?.get("retry-after")) * 1000 || 0))), requestSignal); continue;
                }
              }
              throw new Error(`官方接口 HTTP ${response.status}`);
            }
            const data = await bounded(response.json(), attemptSignal);
            if ((data.code !== undefined && !["0", "00000", 0].includes(data.code)) || (data.retCode !== undefined && data.retCode !== 0)) throw new Error("官方接口暂未返回有效数据");
            publish(entry, { stage: "received", endpoint, attempts: attempt + 1, queueMs, requestMs: clock() - began });
            return data;
          } catch (e) {
            publish(entry, { stage: "failed-attempt", endpoint, attempt: attempt + 1, queueMs, requestMs: clock() - began });
            requestSignal.throwIfAborted();
            if (attempt < 2 && ["TimeoutError", "AbortError", "TypeError"].includes(e.name)) {
              publish(entry, { stage: "retry", endpoint, attempt: attempt + 1, queueMs });
              await bounded(sleep(1000 * 2 ** attempt), requestSignal); continue;
            }
            throw e;
          }
        }
      });
      entry.promise = promise;
      promise.then(() => { entry.settled = true; entry.at = clock(); }, () => { entry.settled = true; });
      const lane = promise.then(() => sleep(250), () => sleep(250));
      lanes.set(host, lane);
      lane.then(() => { if (lanes.get(host) === lane) lanes.delete(host); });
      requests.set(requestKey, entry);
      promise.catch(() => { if (requests.get(requestKey)?.promise === promise) requests.delete(requestKey); });
      if (requests.size > 200) requests.delete(requests.keys().next().value);
      return consume(entry, signal, onProgress);
    }
    const url = (base, path, params) => `${base}${path}?${new URLSearchParams(params)}`;
    function one(rows, field, value) {
      const found = Array.isArray(rows) ? rows.filter(x => x[field] === value) : [];
      if (found.length !== 1) throw new Error("官方目录未匹配到唯一合约");
      return found[0];
    }
    async function hyperliquid(coin, signal, progress) {
      const json = (url, body) => requestJson(url, body, signal, progress);
      const endpoint = "https://api.hyperliquid.xyz/info";
      const market = ewyName(coin);
      if (market) {
        // The native predictedFundings list omits builder markets.
        const started = clock(), dex = market.split(":")[0];
        const snapshot = await json(endpoint, { type: "metaAndAssetCtxs", dex });
        const book = snapshot?.[0]?.universe, rows = snapshot?.[1];
        const asset = one(book, "name", market);
        if (asset.isDelisted || !Array.isArray(rows) || rows.length !== book.length) throw new Error("HL 市场停用或上下文不匹配");
        const funding = rows[book.indexOf(asset)]?.funding;
        if (typeof funding !== "number" && !(typeof funding === "string" && funding.trim())) throw new Error("HL 官方小时费率缺失");
        const predicted = number(funding), now = clock();
        const end = (Math.floor(started / 3600000) + 1) * 3600000;
        if (now < started || now >= end || Math.abs(predicted) > HL_HOURLY_CAP) throw new Error("HL 跨结算时间或官方费率超出当前规则，请重查");
        return { ok: true, exchange: "hyperliquid", symbol: market, predicted, officialRate: predicted, kind: "official",
          hours: 1, end, checkedAt: now, floor: -HL_HOURLY_CAP, cap: HL_HOURLY_CAP,
          method: `HL ${market} · 官方合约行情 funding · 每小时费率`,
          assumption: "当前费率随采样变化，实际收付以整点结算为准" };
      }
      const contexts = await json(endpoint, { type: "metaAndAssetCtxs" });
      const instrument = one(contexts[0]?.universe, "name", coin);
      if (instrument.isDelisted || coin.includes(":")) throw new Error("HL 合约不在原生永续范围");
      const predictions = await json(endpoint, { type: "predictedFundings" });
      const item = one(predictions, 0, coin);
      const p = one(item[1], 0, "HlPerp")[1];
      const predicted = number(p.fundingRate), now = clock();
      let end = number(p.nextFundingTime);
      // The live HlPerp feed can label its prediction with the already-settled
      // hour boundary. Confirm that boundary with fundingHistory, then use the
      // documented hourly schedule; never advance arbitrary stale timestamps.
      if (end === Math.floor(now / 3600000) * 3600000 && Number(p.fundingIntervalHours) === 1) {
        const settled = await json(endpoint, { type: "fundingHistory", coin, startTime: end - 3600000 });
        const latest = Array.isArray(settled) ? Math.max(...settled.filter(r => r.coin === coin && finite(r.time)).map(r => Number(r.time))) : NaN;
        if (Math.floor(latest / 3600000) * 3600000 !== end) throw new Error("HL 最新结算边界尚未核实");
        end += 3600000;
      }
      if (end <= now || end - now > 3600000 || Math.abs(predicted) > HL_HOURLY_CAP) throw new Error("HL 官方预测已过期或参数异常");
      return { ok: true, exchange: "hyperliquid", symbol: coin, predicted, officialRate: predicted,
        kind: "official", hours: 1, end, checkedAt: now, floor: -HL_HOURLY_CAP, cap: HL_HOURLY_CAP,
        method: "HL 官方 predictedFundings · HlPerp · 已为每小时费率，不再除以 8",
        assumption: "官方当前预测，会随后续溢价变化；非最终结算费率" };
    }
    async function metadata(exchange, coin, signal, progress) {
      const json = (url, body) => requestJson(url, body, signal, progress);
      if (UNVERIFIED[exchange]) throw new Error(UNVERIFIED[exchange]);
      const symbol = `${coin}USDT`;
      let hours, end, floor, cap, interest = 0.0001, officialRate, serverTime, livePremium, gateStock = false;
      if (exchange === "binance" || exchange === "aster") {
        const base = exchange === "binance" ? "https://fapi.binance.com" : "https://fapi.asterdex.com";
        const p = await json(url(base, "/fapi/v1/premiumIndex", { symbol }));
        if (p.symbol !== symbol) throw new Error("合约身份不匹配");
        const info = one(await json(`${base}/fapi/v1/fundingInfo`), "symbol", symbol);
        hours = number(info.fundingIntervalHours); end = number(p.nextFundingTime);
        cap = number(exchange === "binance" ? info.adjustedFundingRateCap : info.fundingFeeCap);
        floor = number(exchange === "binance" ? info.adjustedFundingRateFloor : info.fundingFeeFloor);
        interest = number(p.interestRate); officialRate = number(p.lastFundingRate); serverTime = number(p.time);
      } else if (exchange === "bybit") {
        const base = "https://api.bybit.com";
        const data = await json(url(base, "/v5/market/instruments-info", { category: "linear", symbol }));
        const info = one(data.result?.list, "symbol", symbol);
        if (info.baseCoin !== coin || info.quoteCoin !== "USDT" || info.contractType !== "LinearPerpetual" || info.status !== "Trading" || info.isPreListing) throw new Error("该合约不是已核实的普通永续");
        const ticker = await json(url(base, "/v5/market/tickers", { category: "linear", symbol }));
        const p = one(ticker.result?.list, "symbol", symbol);
        hours = p.fundingIntervalHour === undefined || p.fundingIntervalHour === ""
          ? number(info.fundingInterval) / 60 : number(p.fundingIntervalHour);
        end = number(p.nextFundingTime);
        floor = number(info.lowerFundingRate); cap = number(info.upperFundingRate);
        interest = bybitBaseInterest(coin);
        officialRate = number(p.fundingRate); serverTime = number(ticker.time);
      } else if (exchange === "bitget") {
        const base = "https://api.bitget.com";
        const info = one((await json(url(base, "/api/v3/market/instruments", { category: "USDT-FUTURES", symbol }))).data, "symbol", symbol);
        if (info.baseCoin !== coin || info.category !== "USDT-FUTURES" || info.quoteCoin !== "USDT" ||
            !["crypto", "stock"].includes(info.symbolType) || String(info.isReality).toLowerCase() === "yes" ||
            info.type !== "perpetual" || info.status !== "online") throw new Error("该合约未核实支持官方溢价历史");
        // Bitget stock perpetuals have 0% base interest since 2026-03-02.
        // Reality spot/rTokens are excluded: their premium request falls back to market candles.
        // https://www.bitget.com/zh-CN/support/articles/12560603859428
        interest = info.symbolType === "stock" ? 0 : 0.0001;
        const data = await json(url(base, "/api/v2/mix/market/current-fund-rate", { productType: "USDT-FUTURES", symbol }));
        const p = one(data.data, "symbol", symbol);
        hours = number(p.fundingRateInterval); end = number(p.nextUpdate);
        cap = number(p.maxFundingRate); floor = number(p.minFundingRate); officialRate = number(p.fundingRate); serverTime = number(data.requestTime);
      } else if (exchange === "okx") {
        const instId = `${coin}-USDT-SWAP`;
        const p = one((await json(url("https://www.okx.com", "/api/v5/public/funding-rate", { instId }))).data, "instId", instId);
        if (p.formulaType !== "withRate") throw new Error("该合约资金费公式尚未适配");
        end = number(p.fundingTime); hours = (end - number(p.prevFundingTime)) / 3600000;
        interest = number(p.interestRate); floor = number(p.minFundingRate); cap = number(p.maxFundingRate);
        officialRate = number(p.fundingRate); serverTime = number(p.ts);
        // A missing current premium must not break a valid historical calculation.
        livePremium = finite(p.premium) ? Number(p.premium) : null;
      } else if (exchange === "gate") {
        const p = await json(`https://api.gateio.ws/api/v4/futures/usdt/contracts/${encodeURIComponent(coin + "_USDT")}`);
        gateStock = p.contract_type === "stocks";
        if (p.name !== coin + "_USDT" || p.type !== "direct" || (p.contract_type && !gateStock) ||
            p.is_pre_market || p.in_delisting || p.status !== "trading") throw new Error("该合约当前不在已核实的永续范围");
        if (gateStock) {
          if (p.is_pre_market !== false || p.in_delisting !== false || gateStockNumber(p.interest_rate) !== 0 ||
              ![3600, 14400, 28800].includes(gateStockNumber(p.funding_interval)) ||
              gateStockNumber(p.funding_next_apply) % 60 !== 0 || gateStockNumber(p.funding_rate_limit) <= 0 ||
              Math.abs(gateStockNumber(p.funding_rate)) > gateStockNumber(p.funding_rate_limit))
            throw new Error("Gate 股票永续参数未核实");
        }
        hours = number(p.funding_interval) / 3600; end = number(p.funding_next_apply) * 1000;
        cap = number(p.funding_rate_limit); floor = -cap; interest = number(p.interest_rate) / 3;
        officialRate = number(p.funding_rate); serverTime = clock();
      } else {
        throw new Error("HL 暂无可回补的本周期历史溢价接口，不能按当前指数冒充整周期估算");
      }
      if (Math.abs(clock() - serverTime) > 120000) throw new Error("官方行情时间已过期");
      const samples = ["binance", "aster", "bitget"].includes(exchange) ? 12 : 1;
      return { exchange, hours, end, start: end - hours * 3600000, floor, cap, interest, officialRate,
        forecastMethod: FORECAST_METHODS[exchange],
        divisor: 8 / hours, samples,
        // Bybit's 1m close stamped at start + 1m is the first settlement sample.
        // Confirmed against 1h, 4h, 8h completed periods; OKX uses [start, end).
        sampleOffset: ["bybit", "gate"].includes(exchange) ? 1 : 0,
        // Bybit's audited settlement alignment uses the candle stamped at the
        // sample endpoint. That candle itself must finish before a live forecast.
        forecastLagMinutes: exchange === "bybit" ? 1 : 0,
        verifyGate: exchange === "gate", gateStock, maxHistoryLagMinutes: 5,
        bounded: samples === 12, livePremium,
        equal: ["binance", "aster"].includes(exchange) && hours === 1, serverTime };
    }
    async function currentPremium(exchange, coin, config, signal, progress) {
      if (exchange === "okx") return; // funding-rate already includes its exact current premium.
      const json = (u, body) => requestJson(u, body, signal, progress);
      const symbol = coin + "USDT";
      let rows, source = "最新官方分钟溢价收盘值";
      if (exchange === "gate") {
        const base = "https://api.gateio.ws";
        // Gate forbids limit together with from/to. Join only the documented
        // minute preceding each premium sample, as in the audited history adapter.
        const premium = await json(url(base, "/api/v4/futures/usdt/premium_index", { contract: coin + "_USDT", interval: "1m", limit: 3 }));
        const marks = await json(url(base, "/api/v4/futures/usdt/candlesticks", { contract: "mark_" + coin + "_USDT", interval: "1m", limit: 5 }));
        const indices = await json(url(base, "/api/v4/futures/usdt/candlesticks", { contract: "index_" + coin + "_USDT", interval: "1m", limit: 5 }));
        rows = gatePremiumRows(premium, marks, indices).map(r => ({ t: r.t, value: r.close, at: r.t }));
        source = "官方分钟溢价按前一分钟标记价/指数价换算";
      } else {
        let data;
        if (exchange === "binance" || exchange === "aster") {
          data = await json(url(exchange === "binance" ? "https://fapi.binance.com" : "https://fapi.asterdex.com", "/fapi/v1/premiumIndexKlines", { symbol, interval: "1m", limit: 2 }));
        } else if (exchange === "bybit") {
          const r = await json(url("https://api.bybit.com", "/v5/market/premium-index-price-kline", { category: "linear", symbol, interval: "1", limit: 2 }));
          if (r.result?.symbol !== symbol || r.result?.category !== "linear") throw new Error("当前溢价合约身份不匹配");
          data = r.result.list;
        } else if (exchange === "bitget") {
          data = (await json(url("https://api.bitget.com", "/api/v3/market/candles", { category: "USDT-FUTURES", symbol, interval: "1m", type: "premium", limit: 2 }))).data;
        }
        if (!Array.isArray(data)) throw new Error("当前溢价数据格式异常");
        rows = data.map(r => {
          const t = number(r[0]), value = number(r[4]);
          if (t % MINUTE !== 0) throw new Error("当前溢价分钟边界异常");
          // For a completed 1m candle its close belongs to the interval end,
          // not its open. Never use a future closeTime for an unfinished candle.
          let end = t + MINUTE;
          if (["binance", "aster"].includes(exchange) && finite(r[6])) {
            if (Number(r[6]) !== t + MINUTE - 1) throw new Error("当前溢价收盘时间异常");
            end = Number(r[6]);
          }
          return { t, value, at: end <= clock() ? end : t };
        });
      }
      const unique = new Map();
      for (const r of rows) {
        if (![r.t, r.at, r.value].every(Number.isFinite) || r.t > clock()) continue;
        if (unique.has(r.t) && unique.get(r.t).value !== r.value) throw new Error("当前溢价同一分钟采样冲突");
        unique.set(r.t, r);
      }
      const latest = [...unique.values()].sort((a, b) => b.t - a.t)[0];
      if (!latest) throw new Error("当前溢价尚未返回");
      config.livePremium = latest.value; config.livePremiumAt = latest.at;
      config.livePremiumSourceTime = latest.t; config.livePremiumSource = source;
    }
    async function candles(exchange, coin, start, end, signal, progress, gateStock) {
      const json = (url, body) => requestJson(url, body, signal, progress);
      const symbol = coin + "USDT";
      let data;
      if (["binance", "aster"].includes(exchange)) {
        data = await json(url(exchange === "binance" ? "https://fapi.binance.com" : "https://fapi.asterdex.com", "/fapi/v1/premiumIndexKlines", { symbol, interval: "1m", startTime: start, endTime: end, limit: 1000 }));
      } else if (exchange === "bitget") {
        data = (await json(url("https://api.bitget.com", "/api/v3/market/candles", { category: "USDT-FUTURES", symbol, interval: "1m", type: "premium", startTime: start, endTime: end, limit: 1000 }))).data;
      } else if (exchange === "bybit") {
        data = (await json(url("https://api.bybit.com", "/v5/market/premium-index-price-kline", { category: "linear", symbol, interval: "1", start, end, limit: 1000 }))).result?.list;
      } else if (exchange === "gate") {
        data = await json(url("https://api.gateio.ws", "/api/v4/futures/usdt/premium_index", { contract: coin + "_USDT", from: Math.floor(start / 1000), to: Math.floor(end / 1000), interval: "1m", limit: 1000 }));
        if (gateStock) return gateStockPremiumRows(data);
        const priceParams = { from: Math.floor((start - MINUTE) / 1000), to: Math.floor(end / 1000), interval: "1m" };
        const marks = await json(url("https://api.gateio.ws", "/api/v4/futures/usdt/candlesticks", { ...priceParams, contract: "mark_" + coin + "_USDT" }));
        const indices = await json(url("https://api.gateio.ws", "/api/v4/futures/usdt/candlesticks", { ...priceParams, contract: "index_" + coin + "_USDT" }));
        return gatePremiumRows(data, marks, indices);
      } else if (exchange === "okx") {
        let cursor = "", rows = [];
        for (let page = 0; page < 6; page++) {
          const part = (await json(url("https://www.okx.com", "/api/v5/public/premium-history", { instId: coin + "-USDT-SWAP", limit: 100, ...(cursor ? { after: cursor } : {}) }))).data;
          if (!Array.isArray(part) || !part.length) break;
          rows.push(...part.map(r => ({ t: number(r.ts), p: number(r.premium), close: number(r.premium) })));
          const oldest = Math.min(...part.map(r => number(r.ts)));
          if (minuteBucket(oldest) <= start || String(oldest) === cursor) break;
          cursor = String(oldest);
        }
        return rows;
      }
      if (!Array.isArray(data)) throw new Error("历史溢价返回异常");
      return data.map(r => ({ t: number(r[0]), p: exchange === "bybit" ? number(r[4]) : r.slice(1, 5).map(number).reduce((a, b) => a + b, 0) / 4,
        low: number(r[3]), high: number(r[2]),
        close: number(r[4]), ...(["binance", "aster"].includes(exchange) ? { count: number(r[8]) } : {}) }));
    }
    async function query(exchange, coin, { signal: consumerSignal = new AbortController().signal, onProgress } = {}) {
      consumerSignal.throwIfAborted();
      const ewy = exchange === "hyperliquid" && typeof coin === "string" && ewyName(coin);
      if (!EXCHANGES.includes(exchange) || typeof coin !== "string" || (!ewy && !/^[\p{L}\p{N}_-]{1,60}$/u.test(coin))) return { ok: false, error: "币种或交易所未识别" };
      coin = ewy || coin.toUpperCase();
      const key = exchange + ":" + coin, hasHistory = !["hyperliquid", "lighter"].includes(exchange);
      const allowanceMs = exchange === "okx" ? okxFallbackAfterMs : fallbackAfterMs;
      const old = cache.get(key);
      if (old?.ok && old.kind !== "current-only" && exchange !== "bybit" && hasHistory && old.end > clock() &&
          Math.floor(old.checkedAt / MINUTE) === Math.floor(clock() / MINUTE)) return old;
      if (old && clock() - old.checkedAt < (old.ok ? 9000 : 5000) && (!old.end || clock() < old.end) &&
          (old.kind !== "current-only" || clock() < old.validUntil)) return old;
      const inFlight = flights.get(key);
      if (inFlight && !inFlight.controller.signal.aborted) return consume(inFlight, consumerSignal, onProgress);
      const entry = { controller: new AbortController(), consumers: new Set(), listeners: new Set(), settled: false };
      const began = clock(), timings = [];
      const progress = detail => {
        if (detail.stage === "current-only") entry.interimResult = detail.result;
        if (["received", "failed-attempt"].includes(detail.stage)) {
          const previous = timings.at(-1);
          if (previous?.endpoint === detail.endpoint && previous.stage === "failed-attempt") timings.pop();
          timings.push(detail); if (timings.length > 40) timings.shift();
        }
        publish(entry, { ...detail, elapsedMs: clock() - began });
      };
      const task = (async () => {
        const controller = entry.controller;
        // A request deadline ends network work but does not cancel its consumers.
        // User cancellation remains separate and can never produce a fallback.
        const budget = hasHistory ? new AbortController() : controller;
        const signal = hasHistory ? AbortSignal.any([controller.signal, budget.signal]) : controller.signal;
        let state = hasHistory ? currentOnly.get(key) : null;
        if (state && state.end <= began) { currentOnly.delete(key); state = null; }
        let timeoutMs = hasHistory && !state ? allowanceMs : queryTimeoutMs;
        const expire = () => budget.abort(new Error(`计算超过 ${timeoutMs / 1000} 秒，本轮已结束，稍后自动重试`));
        let deadline = setTimeout(expire, timeoutMs), config, historyStarted = false;
        const decorate = result => ({ ok: true, exchange, symbol: coin, ...result,
          diagnostics: { elapsedMs: clock() - began, requests: [...timings] } });
        try {
          if (exchange === "lighter") return decorate(await lighterClient().project(coin, signal, progress));
          if (exchange === "hyperliquid") return { ...await hyperliquid(coin, signal, progress), diagnostics: { elapsedMs: clock() - began, requests: timings } };
          config = await metadata(exchange, coin, signal, progress);
          if (hasHistory) {
            validateConfig(config, clock());
            if (state && (config.gateStock || state.start !== config.start || state.hours !== config.hours)) {
              currentOnly.delete(key); state = null;
              timeoutMs = allowanceMs;
              clearTimeout(deadline); deadline = setTimeout(expire, Math.max(0, timeoutMs - (clock() - began)));
            }
            if (exchange !== "okx" && !config.gateStock) {
              // Obtain a small, separate current snapshot before a long history
              // request can occupy the venue lane. Its failure never blocks an
              // otherwise valid normal projection or fabricates history points.
              const probe = new AbortController();
              const probeSignal = AbortSignal.any([signal, probe.signal]);
              const probeDeadline = setTimeout(() => probe.abort(new Error("当前溢价查询超时")), currentPremiumTimeoutMs);
              try { await currentPremium(exchange, coin, config, probeSignal, progress); }
              catch (_) { signal.throwIfAborted(); }
              finally { clearTimeout(probeDeadline); if (!probe.signal.aborted) probe.abort(); }
            }
            if (state) {
              // Refresh the current-only number immediately while the same bounded
              // query repairs history; a final normal result replaces it in-place.
              try { progress({ stage: "current-only", result: decorate(projectCurrentPremium(config, clock())) }); } catch (_) {}
              if (clock() < state.nextHistoryAt) return decorate(projectCurrentPremium(config, clock()));
            }
          }
          historyStarted = true;
          let saved = history.get(key);
          if (saved?.start !== config.start || saved?.hours !== config.hours || !!saved?.gateStock !== config.gateStock) saved = null;
          const merged = new Map((saved?.rows || []).map(r => [r.t, r]));
          const complete = r => r && [r.t, r.p, r.close].every(Number.isFinite) && (r.count === undefined || r.count === config.samples) &&
            (!config.bounded || ([r.low, r.high].every(Number.isFinite) && r.low <= r.p && r.p <= r.high && r.low <= r.close && r.close <= r.high));
          function gaps(overlap) {
            const count = Math.max(0, Math.floor((Math.floor(config.serverTime / MINUTE) * MINUTE - (config.forecastLagMinutes || 0) * MINUTE - config.start) / MINUTE));
            const byMinute = new Map([...merged.values()].map(r => [minuteBucket(r.t), r]));
            const wanted = [];
            const windowMinutes = config.forecastMethod === "mean5" ? 5 : config.forecastMethod === "mean10" ? 10 : 0;
            const anchorStart = windowMinutes ? Math.min(0, count - windowMinutes - (config.maxHistoryLagMinutes || 0)) : 0;
            for (let i = anchorStart; i < count; i++) {
              const t = config.start + (i + (config.sampleOffset || 0)) * MINUTE;
              if (!complete(byMinute.get(t)) || (overlap && i >= count - 3)) wanted.push(t);
            }
            const ranges = [];
            for (const t of wanted) {
              const last = ranges.at(-1);
              if (last && last.end + 1 === t) last.end = t + MINUTE - 1;
              else ranges.push({ start: t, end: t + MINUTE - 1 });
            }
            return ranges;
          }
          async function fetchRanges(ranges) {
            // OKX only exposes a backwards cursor, not independent bounded ranges.
            if (exchange === "okx" && ranges.length > 1) ranges = [{ start: ranges[0].start, end: ranges.at(-1).end }];
            for (const range of ranges) {
              progress({ stage: "history", from: range.start, to: Math.min(range.end, config.serverTime) });
              const part = await candles(exchange, coin, range.start, Math.min(range.end, config.serverTime), signal, progress, config.gateStock);
              for (const r of part) if (!complete(merged.get(r.t)) || complete(r)) merged.set(r.t, r);
              // Preserve validated minutes even when a later gap or request fails.
              // Gate consistency repairs replace the whole three-series snapshot.
              if (exchange !== "gate") history.set(key, { start: config.start, hours: config.hours,
                rows: [...merged.values()].filter(r => r.t >= config.start - 15 * MINUTE && r.t < config.end && complete(r)) });
              if (history.size > 100) history.delete(history.keys().next().value);
            }
          }
          await fetchRanges(gaps(true));
          let rows = [...merged.values()].filter(r => r.t >= config.start - 15 * MINUTE);
          let result;
          try { result = project(config, rows, config.serverTime); }
          catch (e) {
            if (!e.message.includes("缺口") && !e.message.includes("尚未同步")) throw e;
            // Retry only missing minutes; Gate revalidates its joined snapshot.
            const venueHost = { gate: "api.gateio.ws", bybit: "api.bybit.com", okx: "www.okx.com", binance: "fapi.binance.com", aster: "fapi.asterdex.com", bitget: "api.bitget.com" }[exchange];
            for (const k of requests.keys()) {
              const u = new URL(k);
              if (venueHost && u.host === venueHost &&
                  (u.searchParams.get("symbol") === coin + "USDT" || u.searchParams.get("instId") === coin + "-USDT-SWAP" ||
                   [coin + "_USDT", "mark_" + coin + "_USDT", "index_" + coin + "_USDT"].includes(u.searchParams.get("contract")) ||
                   u.pathname.endsWith("/contracts/" + encodeURIComponent(coin + "_USDT")))) requests.delete(k);
            }
            await bounded(sleep(700), signal);
            if (exchange === "gate") {
              const { livePremium, livePremiumAt, livePremiumSourceTime, livePremiumSource } = config;
              const next = await metadata(exchange, coin, signal, progress);
              if (next.gateStock !== config.gateStock || next.end !== config.end) {
                historyStarted = false;
                throw new Error("Gate 合约类型或结算周期改变，等待下一次读取");
              }
              config = { ...next, livePremium, livePremiumAt, livePremiumSourceTime, livePremiumSource };
              merged.clear(); // new settlement cycle or a corrected input must not retain an old join
            }
            progress({ stage: "repair" });
            await fetchRanges(gaps(false));
            rows = [...merged.values()].filter(r => r.t >= config.start - 15 * MINUTE);
            result = project(config, rows, config.serverTime);
          }
          if (clock() >= config.end || clock() - result.checkedAt >= 120000) throw new Error("周期已切换或响应超时，请重新计算");
          history.set(key, { start: config.start, hours: config.hours, gateStock: config.gateStock, rows: rows.filter(complete) });
          if (history.size > 100) history.delete(history.keys().next().value);
          if (hasHistory) currentOnly.delete(key);
          return decorate(result);
        } catch (e) {
          // A stock estimate requires a complete history and a matching official rate.
          if (hasHistory && historyStarted && !config?.gateStock && !controller.signal.aborted) {
            if (!state && !budget.signal.aborted) {
              // A fast HTTP failure or a detected gap must not bypass the initial
              // thirty-second history allowance. The original deadline keeps running.
              progress({ stage: "history-wait", error: e.message });
              await bounded(new Promise(() => {}), signal).catch(() => {});
            }
            if (!controller.signal.aborted) {
              // Record the completed allowance even if this particular premium is
              // unavailable; a later fresh snapshot need not wait another 30 seconds.
              const failures = (state?.failures || 0) + 1;
              currentOnly.set(key, { start: config.start, end: config.end, hours: config.hours, failures,
                nextHistoryAt: clock() + Math.min(120000, 30000 * 2 ** Math.min(failures - 1, 2)) });
              if (currentOnly.size > 100) currentOnly.delete(currentOnly.keys().next().value);
              try { return decorate(projectCurrentPremium(config, clock())); }
              catch (fallbackError) { e = new Error(`${e.message || "历史未就绪"}；${fallbackError.message}`); }
            }
          }
          return { ok: false, error: e.message || "查询失败，稍后重试", checkedAt: clock(), diagnostics: { elapsedMs: clock() - began, requests: timings } };
        } finally {
          clearTimeout(deadline);
          if (hasHistory && !budget.signal.aborted) budget.abort(new Error("本轮查询已结束"));
        }
      })();
      entry.promise = task;
      flights.set(key, entry);
      task.then(result => {
        entry.settled = true;
        if (!entry.controller.signal.aborted) { cache.set(key, result); if (cache.size > 100) cache.delete(cache.keys().next().value); }
        if (flights.get(key) === entry) flights.delete(key);
      }, () => { entry.settled = true; if (flights.get(key) === entry) flights.delete(key); });
      return consume(entry, consumerSignal, onProgress);
    }
    query.lighterLimit = symbol => lighterClient().limit(symbol);
    return query;
  }
  root.FundingRadarProjection = { project, projectCurrentPremium, reconstruct, reconstructRange, fee, bybitBaseInterest, recentPremium, gatePremiumRows, gateStockPremiumRows, createClient, EXCHANGES, FORECAST_METHODS, UNVERIFIED, MAX_SAMPLING_ERROR };
  if (typeof module !== "undefined") module.exports = root.FundingRadarProjection;
})(globalThis);
