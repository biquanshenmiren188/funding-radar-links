(function (root) {
  "use strict";
  const DETAILS = "https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails";
  const STREAM = "wss://mainnet.zklighter.elliot.ai/stream";
  const HOUR = 3600000;
  const validSymbol = symbol => typeof symbol === "string" && /^[a-z0-9_-]{1,60}$/i.test(symbol);
  const clamp = (x, bound) => Math.max(-bound, Math.min(bound, x));

  function decimal(value) {
    if (!(typeof value === "number" || (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value))) ||
        !Number.isFinite(Number(value))) throw new Error("Lighter 公开数据缺少有效数值");
    return Number(value);
  }

  // Old, inactive IDs can share a ticker with a new listing. Never match a
  // spot listing, a stripped multiplier, a partial name or the first duplicate.
  function contract(rows, symbol) {
    if (!validSymbol(symbol)) throw new Error("Lighter 合约名称无效");
    const matches = rows.filter(r => r?.market_type === "perp" && validSymbol(r.symbol) &&
      r.symbol.toUpperCase() === symbol.toUpperCase());
    const active = matches.filter(r => r.status === "active");
    const market = active.length === 1 ? active[0] : matches.length === 1 ? matches[0] : null;
    if (!market || !Number.isSafeInteger(market.market_id) || market.market_id < 0 ||
        rows.some(other => other !== market && other?.market_id === market.market_id)) {
      throw new Error("未匹配到唯一的 Lighter 永续合约");
    }
    return market;
  }

  function classify(market) {
    const config = market.market_config;
    const restricted = reason => ({ state: "restricted", reason });
    if (market.status === "inactive") return restricted("该永续合约已停用");
    if (market.is_frozen === true) return restricted("该合约已冻结");
    if (config?.force_reduce_only === true) return restricted("当前只允许减仓");
    if (market.status !== "active" || market.is_frozen !== false || config?.hidden !== false ||
        config.force_reduce_only !== false || config.trading_hours) {
      throw new Error("Lighter 市场状态或交易时段待确认");
    }
    // Only REST supplies the two quantities in the same base units. The
    // similarly named WS fields and two-sided open_interest_usd don't.
    const oi = decimal(market.open_interest), cap = decimal(market.open_interest_limit);
    if (oi < 0 || cap <= 0) throw new Error("Lighter 未提供有效公共限额");
    const ratio = (100 * oi / cap).toFixed(2);
    const percent = oi < cap && ratio === "100.00" ? "<100" : ratio;
    const usage = `公共持仓 ${oi} / ${cap} ${market.symbol}（${percent}%）`;
    return oi >= cap ? restricted(usage + "，已触及上限")
      : { state: "open", reason: usage + "，未触及上限。未检查个人账户" };
  }

  // https://docs.lighter.xyz/trading/funding
  // Inputs and result here are percentage points. market_stats.premium is
  // already the running average * funding_premium_multiplier. Only the small
  // clamp still needs that multiplier. Do not apply it to the base interest.
  function rawHourlyPercent(premium, market) {
    const multiplier = decimal(market.funding_premium_multiplier) / 100;
    const small = decimal(market.funding_clamp_small) * multiplier;
    const big = decimal(market.funding_clamp_big);
    const interest = decimal(market.base_interest_rate);
    const p = decimal(premium);
    if (multiplier <= 0 || multiplier > 1 || small < 0 || big <= 0 || small > big || Math.abs(interest) > big) {
      throw new Error("Lighter 资金费参数异常");
    }
    return clamp(p + clamp(interest - p, small), big) / 8;
  }

  function truncate(rate) {
    // The public feed truncates to 0.0001 percentage point toward zero.
    // Remove only arithmetic noise around integer ticks before truncation.
    return Math.trunc(rate * 10000 + Math.sign(rate) * 1e-8) / 10000 || 0;
  }

  function hourlyPercent(premium, market) {
    return truncate(rawHourlyPercent(premium, market));
  }

  // Empirical check for opening-hour estimates only, not a settlement rule.
  // Until the feed switches to the raw formula it can weight the previous
  // receipt as one extra observation for samples 1 to 9. The random sample may
  // or may not have happened. Check both possible counts, before truncation.
  function matchesOpeningEstimate(current, previous, raw, elapsed) {
    const completed = Math.floor(elapsed / 60000);
    return [completed, completed + 1].some(n =>
      n > 0 && n < 10 && truncate((previous + n * raw) / (n + 1)) === current);
  }

  // The stream carries milliseconds, while /fundings represents the same
  // settlement in seconds. Accept only that exact second, never a future row.
  function receiptAt(row, start, timestamp) {
    const t = row?.funding_timestamp;
    return Number.isSafeInteger(t) && t >= start && t < start + 1000 && t <= timestamp;
  }

  function projection(market, message, now) {
    const { timestamp, market_stats: stats } = message;
    const row = stats?.[market.market_id];
    if (market.status !== "active" || market.is_frozen !== false || market.market_config?.hidden !== false ||
        !row || row.market_id !== market.market_id || row.symbol !== market.symbol) {
      throw new Error("Lighter 永续合约与实时市场不匹配或不可用");
    }
    const start = Math.floor(now / HOUR) * HOUR;
    if (!Number.isSafeInteger(timestamp) || timestamp > now + 5000 || now - timestamp > 15000) {
      throw new Error("Lighter 实时行情已过期");
    }
    // At rollover every premium resets to zero, while current_funding_rate
    // still echoes the last receipt. Even if the rate equals the interest
    // floor by coincidence, it isn't a new forecast until a sample arrives.
    const waiting = { ok: false, waitingForSample: true, checkedAt: now,
      error: "等待 Lighter 本小时首个溢价样本，约 10 秒后自动重查" };
    if (timestamp < start || timestamp >= start + HOUR || !receiptAt(row, start, timestamp)) {
      if (now - start < 90000 && receiptAt(row, start - HOUR, timestamp)) return waiting;
      if (timestamp >= start + HOUR && receiptAt(row, start + HOUR, timestamp)) return waiting;
      throw new Error("Lighter 结算时间与本小时不匹配");
    }
    for (const field of ["base_interest_rate", "funding_clamp_small", "funding_clamp_big"]) {
      if (decimal(row[field]) !== decimal(market[field])) throw new Error("Lighter 实时资金费参数与目录不一致");
    }
    const current = decimal(row.current_funding_rate), previous = decimal(row.funding_rate);
    const premium = decimal(row.premium);
    if (timestamp - start < 90000 && premium === 0 && current === previous &&
        !Object.values(stats).some(r => receiptAt(r, start, timestamp) && Number.isFinite(Number(r.premium)) && Number(r.premium) !== 0)) {
      return waiting;
    }
    const raw = rawHourlyPercent(premium, market);
    const held = truncate(raw);
    if (Math.abs(current) > decimal(market.funding_clamp_big) / 8 ||
        (current !== held && !matchesOpeningEstimate(current, previous, raw, timestamp - start))) {
      throw new Error("Lighter 官方预估与溢价复算结果不一致");
    }
    // current_funding_rate is already hourly. funding_rate is the previous
    // receipt, never a substitute. Convert percentage points to a ratio once.
    const predicted = current / 100, cap = decimal(market.funding_clamp_big) / 800;
    return {
      kind: "official", hours: 1, end: start + HOUR, checkedAt: Math.min(now, timestamp),
      predicted, officialRate: predicted, previousRate: previous / 100, heldRate: held / 100,
      floor: -cap, cap, currentPremium: premium / 100,
      multiplier: market.funding_premium_multiplier / 100, dataAsOf: timestamp,
      method: current === held ? "本小时溢价均值按合约利率与限幅复算，与官方预估一致"
        : "实测小时初官方预估受上期影响，本小时均值推算仅供对照",
      assumption: "每小时整点结算，后续采样会改变预估。实际收付以结算时的指数价格和持仓为准。"
    };
  }

  function firstSnapshot(socketFactory, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const socket = socketFactory(STREAM);
      function finish(error, data) {
        signal.removeEventListener("abort", abort);
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        try { socket.close(); } catch (_) {}
        if (error) reject(error);
        else resolve(data);
      }
      const abort = () => finish(signal.reason);
      const failed = () => finish(new Error("Lighter 公开行情连接失败"));
      signal.addEventListener("abort", abort, { once: true });
      socket.onerror = socket.onclose = failed;
      socket.onopen = () => {
        try { socket.send(JSON.stringify({ type: "subscribe", channel: "market_stats/all" })); }
        catch (_) { failed(); }
      };
      socket.onmessage = event => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === "ping") return socket.send(JSON.stringify({ type: "pong" }));
          if (data.type === "error") return failed();
          if (data.channel !== "market_stats:all" || data.type !== "subscribed/market_stats") return;
          if (!data.market_stats || typeof data.market_stats !== "object" || Array.isArray(data.market_stats)) return failed();
          finish(null, data);
        } catch (_) { failed(); }
      };
    });
  }

  // All cards and tabs share the same two public snapshots. One stopped card
  // must not cancel another card's lookup. Drop the socket with the last user.
  function shared(clock, endpoint, load) {
    let latest;
    return async function read(signal, progress) {
      signal.throwIfAborted();
      const now = clock();
      if (!latest || latest.abandoned || (latest.done &&
          (now < latest.at || now >= latest.until || Math.floor(now / HOUR) !== Math.floor(latest.at / HOUR)))) {
        const entry = { controller: new AbortController(), users: 0, at: now };
        latest = entry;
        const timeout = setTimeout(() => entry.controller.abort(new Error("Lighter 公开行情请求超时")), 8000);
        entry.promise = load(entry.controller.signal, now).then(data => {
          entry.until = now + 9000;
          return data;
        }, error => {
          entry.until = clock() + 5000;
          throw error;
        }).finally(() => { clearTimeout(timeout); entry.done = true; });
      }
      const entry = latest;
      entry.users++;
      const cached = entry.done;
      progress?.({ stage: cached ? "cache" : "request", endpoint });
      let abort;
      try {
        const stop = new Promise((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
        });
        const data = await Promise.race([entry.promise, stop]);
        if (!cached) progress?.({ stage: "received", endpoint, requestMs: clock() - now, queueMs: 0 });
        return data;
      } finally {
        signal.removeEventListener("abort", abort);
        if (!--entry.users && !entry.done) {
          entry.abandoned = true;
          entry.controller.abort();
        }
      }
    };
  }

  function createClient(fetcher = fetch, clock = Date.now, socketFactory = url => new WebSocket(url)) {
    let retryAt = 0;
    const catalogue = shared(clock, "orderBookDetails", async (signal, checkedAt) => {
      if (checkedAt < retryAt) throw new Error("Lighter 公开接口限频，稍后自动重试");
      const response = await fetcher(DETAILS, { credentials: "omit", cache: "no-store", redirect: "error", signal });
      if (response.status === 429) {
        const seconds = Number(response.headers?.get("retry-after"));
        retryAt = clock() + Math.max(60, Number.isFinite(seconds) ? seconds : 0) * 1000;
      }
      if (!response.ok) throw new Error("Lighter 合约目录 HTTP " + response.status);
      const data = await response.json();
      if (data?.code !== 200 || !Array.isArray(data.order_book_details)) throw new Error("Lighter 合约目录格式异常");
      return { rows: data.order_book_details, checkedAt };
    });
    const snapshot = shared(clock, "market_stats/all", signal => firstSnapshot(socketFactory, signal));
    return {
      async limit(symbol) {
        try {
          if (!validSymbol(symbol)) throw new Error("Lighter 合约名称无效");
          const { rows, checkedAt } = await catalogue(new AbortController().signal);
          const market = contract(rows, symbol);
          return { ...classify(market), checkedAt, market: "lighter:" + market.market_id };
        } catch (error) {
          return { state: "unknown", checkedAt: clock(), reason: error.message || "Lighter 暂时无法查询" };
        }
      },
      async project(symbol, signal, progress) {
        if (!validSymbol(symbol)) throw new Error("Lighter 合约名称无效");
        const { rows } = await catalogue(signal, progress);
        const market = contract(rows, symbol);
        if (market.status !== "active") throw new Error("Lighter 合约已停用");
        return projection(market, await snapshot(signal, progress), clock());
      }
    };
  }

  root.FundingRadarLighter = { contract, classify, hourlyPercent, projection, createClient };
  if (typeof module !== "undefined") module.exports = root.FundingRadarLighter;
})(globalThis);
