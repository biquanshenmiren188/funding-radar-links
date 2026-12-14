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
    if (classList.contains("ant-tag-green")) return "S";
    if (classList.contains("ant-tag-gold")) return "F";
    return null;
  }

  function cardElements(card) {
    const nameElement = card.querySelector(".ant-card-head .pair-name-link");
    const symbol = normalizeSymbol(nameElement?.textContent);
    if (!symbol) return null;

    const exchangeRow = Array.from(card.querySelectorAll("p"))
      .find(row => /^交易所\s*[:：]/.test(row.textContent.trim()));
    const tags = Array.from(exchangeRow?.querySelectorAll(".ant-tag") || [])
      .filter(tag => legType(tag.classList));
    if (tags.length !== 2) return null;
    // Only purple-square strategies carry two different asset names. A
    // hyphen in an ordinary symbol alone must not split a market in two.
    const parts = nameElement.textContent.trimStart().startsWith("🟪") &&
      tags.some(tag => normalizeExchange(tag.textContent) === "lighter") ? symbol.split("-") : [];
    const symbols = parts.length === 2 && parts.every(s => /^[a-z0-9_]{1,60}$/i.test(s)) ? parts : null;
    return { nameElement, symbol, tags, exchangeRow, symbols };
  }

  function readCard(card, { forProjection = false } = {}) {
    const elements = cardElements(card);
    if (!elements) return null;
    const { nameElement, symbol, tags } = elements;

    const mode = legType(tags[0].classList) + legType(tags[1].classList);
    const exchanges = Array.from(tags, tag => normalizeExchange(tag.textContent));
    const partial = forProjection && exchanges.includes("lighter");
    if (!partial && exchanges.includes(null)) return null;
    if (mode === "SS" && exchanges[0] === exchanges[1]) return null;
    const details = { nameElement, symbol, mode, exchanges, ...(elements.symbols && { symbols: elements.symbols }) };
    if (partial) {
      // An unknown opposite venue prevents a Radar link but cannot prevent
      // a verified Lighter leg from displaying its own hourly estimate.
      details.mode = [...mode].map((kind, i) => exchanges[i] ? kind : "-").join("");
      details.tags = tags;
    }
    return details;
  }

  function readBorrowCard(card) {
    const e = cardElements(card);
    if (!e || e.symbol.length > 60 || legType(e.tags[0].classList) !== "F" || legType(e.tags[1].classList) !== "S") return null;
    // Do not normalize GC into a native unified account: the collateral pool differs.
    const exchange = e.tags[1].textContent.trim().toLowerCase();
    if (!["binance", "bitget"].includes(exchange)) return null;
    if (![...e.exchangeRow.querySelectorAll("span")].some(el => el.textContent.trim() === "全")) return null;
    const position = [...card.querySelectorAll("p")].find(row => /^仓位数量\s*[:：]/.test(row.textContent.trim()));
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
      if (venue === "lighter") legs.push({ tag, venue, symbol: symbols?.[i] || symbol });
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
    url.searchParams.set("q", baseSymbol);
    if (symbols && (!Array.isArray(symbols) || symbols.length !== 2 ||
        !symbols.every(s => typeof s === "string" && /^[a-z0-9_]{1,60}$/i.test(s)))) {
      throw new Error("Invalid leg symbols");
    }
    url.searchParams.set("combo", symbols
      ? symbols.map((s, i) => `${venues[i]}.${mode[i]}.${venues[i] === "lighter" ? s.toUpperCase() : s}`).join(".")
      : `${mode}.${baseSymbol}.${venues[0]}.${venues[1]}`);
    return url.href;
  }

  root.FundingRadarLinking = { normalizeSymbol, normalizeExchange, readCard, makeRadarUrl, readLimitCard, readBorrowCard, DEFAULT_RADAR_ORIGIN };
  if (typeof module !== "undefined") module.exports = root.FundingRadarLinking;
})(globalThis);
