(function (root) {
  "use strict";

  const DEFAULT_RADAR_ORIGIN = "https://47.79.37.237";
  const radarExchanges = new Set(["binance", "bybit", "gate", "okx", "bitget", "aster", "hyperliquid", "lighter"]);
  const gcExchanges = new Set(["binance", "bybit", "gate", "okx", "hl", "aster", "lighter"]);

  function normalizeExchange(value) {
    let exchange = String(value || "").trim().toLowerCase();
    if (exchange.startsWith("gc-")) {
      exchange = exchange.slice(3);
      if (!gcExchanges.has(exchange)) return null;
    }
    if (exchange === "hl") exchange = "hyperliquid";
    return radarExchanges.has(exchange) ? exchange : null;
  }

  function normalizeSymbol(value) {
    return String(value || "")
      .trim()
      .replace(/^(?:\p{Extended_Pictographic}|\uFE0F|\u200D|\s)+/u, "")
      .trim();
  }

  function legType(classList) {
    const spot = classList.contains("ant-tag-green");
    const future = classList.contains("ant-tag-gold");
    return spot === future ? null : spot ? "S" : "F";
  }

  const legSymbol = /^[\p{L}\p{N}_]{1,60}$/u;
  function cardElements(card) {
    const nameElement = card.querySelector(".ant-card-head .pair-name-link");
    const symbol = normalizeSymbol(nameElement?.textContent);
    if (!symbol) return null;

    // Old and new venue rows can briefly coexist while a card is refreshed.
    // Do not mix their markets, or guess a side from conflicting tag colors.
    const rows = Array.from(card.querySelectorAll("p"))
      .filter(row => /^\s*(?:交易所|Exchange)\s*[:：]/.test(row.textContent));
    if (rows.length !== 1) return null;
    const exchangeRow = rows[0];
    const tags = Array.from(exchangeRow.querySelectorAll(".ant-tag"))
      .filter(tag => tag.classList.contains("ant-tag-green") || tag.classList.contains("ant-tag-gold"));
    if (tags.length !== 2 || tags.some(tag => !legType(tag.classList))) return null;
    // Only purple-square strategies carry two different asset names. A
    // hyphen in an ordinary symbol alone must not split a market in two.
    const spread = nameElement.textContent.trimStart().startsWith("🟪");
    const parts = spread && symbol.includes("-") ? symbol.split("-") : null;
    if (spread && (symbol === "ERR_NAME" || (parts && (parts.length !== 2 || !parts.every(s => legSymbol.test(s)))))) return null;
    // The badge does not say which side has a delivery date. A perpetual
    // lookup by ticker alone would silently substitute the wrong instrument.
    const delivery = card.querySelector('.ant-card-head .ant-tag[title="该卡片包含交割合约"]')?.textContent?.trim() === "交割";
    return { nameElement, symbol, tags, exchangeRow, symbols: parts, delivery };
  }

  // Use the same full title as the configured-market lookup. A successful
  // manual 查 or 算 can identify an io card even when its label omits the DEX.
  const ewyMarkets = new Map();
  function rememberEwy(title, market, checkedAt) {
    if (!title || !/^(?:EWY|EWY-[a-z0-9_]{1,60}|[a-z0-9_]{1,60}-EWY)$/i.test(title)) return;
    const key = title.toUpperCase();
    if (market !== "xyz:EWY" && market !== "io:EWY") { ewyMarkets.delete(key); return; }
    const old = ewyMarkets.get(key);
    if (Number.isFinite(checkedAt) && (!old || checkedAt >= old.checkedAt)) ewyMarkets.set(key, { market, checkedAt });
    if (ewyMarkets.size > 100) ewyMarkets.delete(ewyMarkets.keys().next().value);
  }
  function ewyLeg(d) {
    if (!d?.exchanges || d.exchanges.filter(e => e === "hyperliquid").length !== 1) return null;
    const i = d.exchanges.indexOf("hyperliquid");
    if (d.mode[i] !== "F") return null;
    const name = d.symbols?.[i] || d.symbol;
    if (!/^(?:(?:io|xyz):)?EWY$/i.test(name)) return null;
    const saved = ewyMarkets.get(d.symbol.toUpperCase());
    const recent = saved && Date.now() >= saved.checkedAt && Date.now() - saved.checkedAt < 120000;
    const market = name.includes(":") ? name.split(":")[0].toLowerCase() + ":EWY" : recent ? saved.market : "xyz:EWY";
    return { index: i, market };
  }

  function readCard(card, { forProjection = false } = {}) {
    const elements = cardElements(card);
    if (!elements || elements.delivery) return null;
    const { nameElement, symbol, tags } = elements;

    const mode = legType(tags[0].classList) + legType(tags[1].classList);
    const exchanges = Array.from(tags, tag => normalizeExchange(tag.textContent));
    // Gate stock spot has no equivalent Radar market. Keep the verified
    // contract on the other side, without substituting ordinary Gate spot.
    const stockSpot = tags.some((tag, i) => mode[i] === "S" && /^(?:gc-)?gates$/i.test(tag.textContent.trim()));
    const partial = forProjection && (exchanges.includes("lighter") || (stockSpot && exchanges.includes(null) &&
      exchanges.some((ex, i) => ex && mode[i] === "F")));
    if (!partial && exchanges.includes(null)) return null;
    if (mode === "SS" && exchanges[0] === exchanges[1]) return null;
    const details = { nameElement, symbol, mode, exchanges, ...(elements.symbols && { symbols: elements.symbols }) };
    if (/^(?:io|xyz):EWY$/i.test(symbol)) {
      const hl = ewyLeg(details);
      if (!hl) return null;
      details.symbols = ["EWY","EWY"];
      details.symbols[hl.index] = hl.market;
    }
    if (partial) {
      // Only supported legs may request a rate. The full link still needs both venues.
      details.mode = [...mode].map((kind, i) => exchanges[i] ? kind : "-").join("");
    }
    // The optional index row can disappear without the two venue tags changing.
    if (forProjection) details.tags = tags;
    return details;
  }

  function readBorrowCard(card) {
    const e = cardElements(card);
    if (!e || e.symbol.length > 60 || legType(e.tags[0].classList) !== "F" || legType(e.tags[1].classList) !== "S") return null;
    // Do not normalize GC into a native unified account: the collateral pool differs.
    const exchange = e.tags[1].textContent.trim().toLowerCase();
    if (!["binance", "bitget"].includes(exchange)) return null;
    if (![...e.exchangeRow.querySelectorAll("span")].some(el => el.textContent.trim() === "全")) return null;
    const position = [...card.querySelectorAll("p")].find(row => /^(?:仓位数量|Position Amount)\s*[:：]/.test(row.textContent.trim()));
    const quantity = position?.textContent.split(/[:：]/).slice(1).join(":").split("/")[1]?.trim().replace(/,/g, "");
    if (!quantity || !Number.isFinite(Number(quantity)) || Number(quantity) <= 0) return null;
    return { nameElement: e.nameElement, symbol: e.symbol, exchange };
  }

  function readLimitCard(card) {
    const elements = cardElements(card);
    if (!elements || elements.symbol.length > 60) return null;
    const { nameElement, symbol, tags, symbols } = elements;
    const legs = [];
    tags.forEach((tag, i) => {
      if (legType(tag.classList) !== "F") return;
      const venue = normalizeExchange(tag.textContent);
      // The HL resolver needs the full title to match the configured DEX.
      if (venue === "hyperliquid") legs.push({ tag, venue: "hl", symbol });
      if (venue === "lighter" && !elements.delivery) {
        const peer = tags[1-i];
        const qualified = /^(?:io|xyz):EWY$/i.test(symbol) && normalizeExchange(peer.textContent) === "hyperliquid" && legType(peer.classList) === "F";
        legs.push({ tag, venue, symbol: qualified ? "EWY" : symbols?.[i] || symbol });
      }
    });
    return legs.length ? { nameElement, symbol, legs } : null;
  }

  function makeRadarUrl({ symbol, symbols, mode, exchanges }, radarOrigin = DEFAULT_RADAR_ORIGIN) {
    if (!(["FF", "FS", "SF", "SS"].includes(mode)) || !symbol || exchanges?.length !== 2) {
      throw new Error("Invalid card details");
    }
    const venues = exchanges.map(normalizeExchange);
    if (venues.some(value => value === null)) throw new Error("Unsupported Radar exchange");
    if (mode === "SS" && venues[0] === venues[1]) throw new Error("SS requires two different exchanges");
    const base = new URL(radarOrigin);
    if (!["http:", "https:"].includes(base.protocol) || !base.hostname) {
      throw new Error("Invalid Radar site address");
    }
    const url = new URL("/radar/", base.origin);
    url.searchParams.set("tab", mode);
    url.searchParams.set("mode", mode);
    // Radar indexes Lighter by the uppercase base, including mixed-case
    // spot assets (weETH/USDC, rhQQQ/USDC). Keep the card's original text.
    const baseSymbol = venues.includes("lighter") && !symbols ? symbol.toUpperCase() : symbol;
    const hl = ewyLeg({ symbol, symbols, mode, exchanges: venues });
    if (symbols && (!Array.isArray(symbols) || symbols.length !== 2)) throw new Error("Invalid leg symbols");
    if (hl && (hl.market === "io:EWY" || symbols)) {
      symbols = [...(symbols || ["EWY","EWY"])];
      symbols[hl.index] = hl.market;
    }
    url.searchParams.set("q", hl?.market === "io:EWY" ? hl.market : baseSymbol);
    if (symbols && !symbols.every((s,i) => typeof s === "string" && (legSymbol.test(s) || (hl?.index === i && s === hl.market)))) {
      throw new Error("Invalid leg symbols");
    }
    url.searchParams.set("combo", symbols
      ? symbols.map((s, i) => `${venues[i]}.${mode[i]}.${venues[i] === "lighter" ? s.toUpperCase() : s}`).join(".")
      : `${mode}.${baseSymbol}.${venues[0]}.${venues[1]}`);
    return url.href;
  }

  root.FundingRadarLinking = { normalizeSymbol, normalizeExchange, readCard, makeRadarUrl, ewyLeg, rememberEwy, readLimitCard, readBorrowCard, DEFAULT_RADAR_ORIGIN };
  if (typeof module !== "undefined") module.exports = root.FundingRadarLinking;
})(globalThis);
