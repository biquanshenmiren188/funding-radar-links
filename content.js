(function () {
  "use strict";
  if (globalThis.__fundingRadarLinksStarted) return;
  globalThis.__fundingRadarLinksStarted = true;

  const linking = globalThis.FundingRadarLinking;
  const pending = new Set();
  const indexPending = new Set();
  const watchedRows = new WeakMap();
  const ownTitles = new WeakMap();
  const isIdentityRow = row => /^\s*(?:交易所|Exchange|仓位数量|Position Amount)\s*[:：]/.test(row.textContent);
  const isIndexRow = row => globalThis.FundingRadarProjectionInline?.isIndexRow(row);
  const limits = globalThis.FundingRadarLimits;
  const results = new Map();
  const manualLimits = new Map();
  const limitFlights = new Map();
  const released = limits.createReleaseTracker();
  const notifier = globalThis.FundingRadarAlerts.createNotifier();
  let releaseAlert = true;
  let releaseCoins = [];
  const expiries = new Map();
  let autoSettings = limits.settings();
  let autoTimer;
  let stopped = false;

  function renderAll() { document.querySelectorAll(".ant-card").forEach(queue); }
  const limitKey = leg => leg.venue + ":" + leg.symbol.toUpperCase();
  function limitEnabled(key) {
    if (manualLimits.has(key)) return manualLimits.get(key);
    // Existing automatic scopes and notifications are specific to HL.
    return key.startsWith("hl:") && autoSettings.enabled &&
      (autoSettings.mode === "all" || autoSettings.coins.includes(key.slice(3)));
  }
  function presentLimits() {
    const keys = new Set();
    document.querySelectorAll(".ant-card").forEach(card => {
      for (const leg of linking.readLimitCard(card)?.legs || []) keys.add(limitKey(leg));
    });
    return keys;
  }
  function stopSymbol(key) {
    limitFlights.delete(key); // Invalidate late responses, including a stop/start race.
    results.delete(key);
    clearTimeout(expiries.get(key)); expiries.delete(key);
    released.reset(key);
  }
  function toggleLimit(key) {
    const enabled = !limitEnabled(key);
    manualLimits.set(key, enabled);
    if (enabled) querySymbol(key);
    else { stopSymbol(key); if (key.startsWith("hl:")) notifier.clear(); }
    renderAll();
    if (!autoTimer) scheduleAuto();
  }
  async function querySymbol(key) {
    const isHL = key.startsWith("hl:");
    const symbol = key.slice(key.indexOf(":") + 1);
    if (limitFlights.has(key) || stopped || !limitEnabled(key)) return;
    const token = {};
    limitFlights.set(key, token);
    clearTimeout(expiries.get(key));
    results.set(key, { state: "loading", reason: `正在查询 ${isHL ? "HL" : "Lighter"} 公共持仓上限` });
    renderAll();
    let result;
    try {
      result = await chrome.runtime.sendMessage({ type: isHL ? "hl-limit-query" : "lighter-limit-query", symbol });
      if (!["open", "restricted", "unknown"].includes(result?.state) || !Number.isFinite(result.checkedAt)) throw new Error("查询未返回有效结果");
    } catch (_) {
      result = { state: "unknown", reason: "查询失败，请刷新页面后重试", checkedAt: Date.now() };
    }
    if (stopped || limitFlights.get(key) !== token || !limitEnabled(key)) return;
    limitFlights.delete(key);
    results.set(key, result);
    if (isHL) linking.rememberEwy?.(symbol, result.market, result.checkedAt);
    // A response arriving after the tab hides must not consume a release notification.
    if (isHL && (!document.hidden || result.state !== "open")) {
      const shouldAlert = released(key, result);
      if (shouldAlert && releaseAlert && releaseCoins.includes(symbol)) {
        const cards = [...document.querySelectorAll(".ant-card")].filter(card =>
          linking.readLimitCard(card)?.legs.some(leg => limitKey(leg) === key));
        notifier.notify(symbol, cards);
      }
    }
    expiries.set(key, setTimeout(renderAll, Math.max(0, result.checkedAt + limits.FRESH_MS - Date.now()) + 50));
    renderAll();
  }
  function scheduleAuto(immediate = false) {
    clearTimeout(autoTimer); autoTimer = undefined;
    if (stopped || document.hidden || (!autoSettings.enabled && ![...manualLimits.values()].some(Boolean))) return;
    if (autoSettings.mode !== "all" && !autoSettings.coins.length && ![...manualLimits.values()].some(Boolean)) return;
    autoTimer = setTimeout(() => {
      autoTimer = undefined;
      for (const key of presentLimits()) if (limitEnabled(key)) querySymbol(key);
      scheduleAuto();
    }, immediate ? 0 : autoSettings.interval * 1000);
  }
  function visibilityChanged() { if (document.hidden) notifier.clear(); risk.visibilityChanged(); projection?.visibilityChanged(); renderAll(); scheduleAuto(true); }

  function updateLimit(card, details) {
    const legs = details?.legs || [];
    card.querySelectorAll(".funding-radar-limit-status").forEach(el => el.remove());
    card.querySelectorAll(".funding-radar-limit-button").forEach(el => {
      if (!legs.some(leg => leg.tag === el.previousElementSibling)) el.remove();
    });
    for (const leg of legs) {
      const { tag, symbol } = leg;
      const venue = leg.venue === "hl" ? "HL" : "Lighter";
      const key = limitKey(leg);
      const active = limitEnabled(key);
      const result = active ? results.get(key) : null;
      const age = result && Date.now() - result.checkedAt;
      const fresh = result && age >= 0 && age < limits.FRESH_MS;
      const state = fresh && ["open", "restricted"].includes(result.state) ? result.state : "idle";
      const label = { open: "可", restricted: "限", idle: "查" }[state];
      let button = tag.nextElementSibling;
      if (!button?.classList.contains("funding-radar-limit-button")) {
        button = document.createElement("button");
        button.type = "button";
        button.className = "funding-radar-link funding-radar-limit-button";
        button.addEventListener("click", event => {
          event.preventDefault(); event.stopPropagation();
          const current = linking.readLimitCard(card)?.legs.find(l => l.tag === button.previousElementSibling);
          if (current) toggleLimit(limitKey(current));
        });
        tag.insertAdjacentElement("afterend", button);
      }
      if (button.textContent !== label) button.textContent = label;
      button.dataset.state = state;
      button.setAttribute("aria-pressed", String(active));
      button.setAttribute("aria-busy", String(active && limitFlights.has(key)));
      button.setAttribute("aria-label", `${active ? "停止" : "开启"} ${symbol} ${venue} 自动限仓查询${state !== "idle" ? "，当前" + label : ""}`);
      const time = fresh ? new Date(result.checkedAt).toLocaleTimeString("zh-CN", { hour12: false }) : "";
      const status = !active ? "点击立即查询并开启自动刷新" : limitFlights.has(key) ? "正在查询，点击停止"
        : fresh && state !== "idle" ? `${result.reason} · 查询 ${time}；点击停止`
        : `${fresh ? result.reason || "暂未查到" : "结果已过期"}，自动查询已开启，点击停止`;
      button.title = `${venue} ${symbol}：${status}（间隔 ${autoSettings.interval} 秒）`;
    }
  }

  let radarOrigin = linking.DEFAULT_RADAR_ORIGIN;
  let observer;
  let frame;
  let storageListener;

  const risk = globalThis.FundingRadarInlineRisk.create({ linking });
  const projection = globalThis.FundingRadarProjectionInline?.create({ linking, limits, marketChanged: queue });
  function updateBorrow(card) { risk.render(card); }

  function clearHeader(header) {
    const name = header.querySelector(".pair-name-link");
    if (name && ownTitles.has(name)) {
      if (ownTitles.get(name) === name.title) name.removeAttribute("title");
      ownTitles.delete(name);
    }
    header.classList.remove("funding-radar-header");
  }

  function updateCard(card) {
    // A reused paragraph can lose its label entirely. Remember the old role
    // so that one final render clears stale controls, even after a text edit.
    for (const row of card.querySelectorAll("p")) {
      if (isIdentityRow(row)) watchedRows.set(row, "identity");
      else if (isIndexRow(row)) watchedRows.set(row, "index");
      else watchedRows.delete(row);
    }
    projection?.render(card);
    const details = linking.readCard(card);
    const limitDetails = linking.readLimitCard(card);
    const borrowDetails = linking.readBorrowCard(card);
    const oldLink = card.querySelector("a.funding-radar-link");
    if (!details && !limitDetails && !borrowDetails) {
      oldLink?.remove();
      updateLimit(card, null);
      updateBorrow(card, null);
      card.querySelectorAll(".funding-radar-header").forEach(clearHeader);
      return;
    }

    let link = null;
    if (details) {
      const href = linking.makeRadarUrl(details, radarOrigin);
      link = oldLink || document.createElement("a");
      if (!oldLink) {
        link.className = "funding-radar-link";
        link.textContent = "探";
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      const hl = linking.ewyLeg?.(details);
      link.title = `在资金费雷达查看 ${details.symbol}（${details.mode} · ${details.exchanges.join(" / ")}${hl ? " · " + hl.market : ""}）`;
      if (hl && !link.ewyRefresh) {
        link.ewyRefresh = () => {
          const current = linking.readCard(card);
          if (current && linking.ewyLeg?.(current)) link.href = linking.makeRadarUrl(current, radarOrigin);
        };
        link.addEventListener("focus", link.ewyRefresh);
        link.addEventListener("pointerenter", link.ewyRefresh);
      }
      link.setAttribute("aria-label", `探：${link.title}`);
      if (link.href !== href) link.href = href;
      if (link.previousElementSibling !== details.nameElement || link.parentElement !== details.nameElement.parentElement) {
        details.nameElement.insertAdjacentElement("afterend", link);
      }
    } else oldLink?.remove();
    updateLimit(card, limitDetails);
    updateBorrow(card, borrowDetails, link || borrowDetails?.nameElement);
    const nameElement = (details || limitDetails || borrowDetails).nameElement;
    if (!nameElement.title || ownTitles.get(nameElement) === nameElement.title) {
      const title = nameElement.textContent.trim();
      if (nameElement.title !== title) nameElement.title = title;
      ownTitles.set(nameElement, title);
    } else ownTitles.delete(nameElement);
    if (!nameElement.parentElement.classList.contains("funding-radar-header")) {
      nameElement.parentElement.classList.add("funding-radar-header");
    }
  }

  function flush() {
    frame = undefined;
    let count = 0;
    const identitiesChanged = pending.size > 0;
    for (const card of pending) {
      pending.delete(card); indexPending.delete(card);
      if (card.isConnected) updateCard(card);
      if (++count >= 12) break;
    }
    for (const card of indexPending) {
      if (count >= 24) break;
      indexPending.delete(card);
      if (card.isConnected) projection?.updateIndex(card);
      count++;
    }
    if (identitiesChanged && !pending.size && (manualLimits.size || limitFlights.size || results.size)) {
      const present = presentLimits();
      for (const key of new Set([...manualLimits.keys(), ...limitFlights.keys(), ...results.keys()])) {
        if (!present.has(key)) { stopSymbol(key); manualLimits.delete(key); }
      }
    }
    if (pending.size || indexPending.size) frame = requestAnimationFrame(flush);
  }

  function queue(card) {
    pending.add(card);
    if (frame === undefined) frame = requestAnimationFrame(flush);
  }

  function queueFrom(node) {
    if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
    if (!node) return;
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    // Price/position text changes do not change the destination. Observe only card identity changes.
    if (node.closest(".funding-radar-link, .funding-radar-limit-status, .funding-radar-alert-notice, .funding-radar-risk, .funding-radar-risk-detail, .funding-radar-projection, .funding-radar-projection-detail")) return;
    const row = node.closest("p");
    if (projection && row && isIndexRow(row) && watchedRows.get(row) !== "identity") {
      watchedRows.set(row, "index");
      const card = row.closest(".ant-card");
      if (card && !pending.has(card)) {
        indexPending.add(card);
        if (frame === undefined) frame = requestAnimationFrame(flush);
      }
      return;
    }
    if (row && !watchedRows.has(row) && !isIdentityRow(row) && !row.classList.contains("mmr-row")) return;
    if (node.matches(".ant-card")) queue(node);
    else {
      const card = node.closest(".ant-card");
      if (card) queue(card);
      else node.querySelectorAll(".ant-card").forEach(queue);
    }
  }

  function reportTools(message, sender, reply) {
    if (message?.type !== "funding-radar-ui-status" || stopped ||
        sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup.html")) return;
    const count = selector => document.querySelectorAll(selector).length;
    reply({
      version: chrome.runtime.getManifest().version,
      cards: count(".ant-card-head .pair-name-link"),
      links: count("a.funding-radar-link"),
      limits: count(".funding-radar-limit-button"),
      estimates: count(".funding-radar-projection-button:not([hidden])")
    });
  }

  function stop() {
    stopped = true;
    risk.stop();
    projection?.stop();
    notifier.clear();
    clearTimeout(autoTimer);
    expiries.forEach(timer => clearTimeout(timer));
    results.clear();
    manualLimits.clear(); limitFlights.clear();
    document.removeEventListener("visibilitychange", visibilityChanged);
    chrome.runtime?.onMessage?.removeListener(reportTools);
    observer?.disconnect();
    if (storageListener) chrome.storage.onChanged.removeListener(storageListener);
    if (frame !== undefined) cancelAnimationFrame(frame);
    pending.clear();
    indexPending.clear();
    document.querySelectorAll(".funding-radar-link, .funding-radar-limit-status").forEach(link => link.remove());
    document.querySelectorAll(".funding-radar-header").forEach(clearHeader);
    globalThis.__fundingRadarLinksStarted = false;
  }

  chrome.storage.local.get(["siteOrigin", "radarOrigin", "hlAutoQuery", "hlReleaseAlert", "hlReleaseCoins", "fundingAutoQuery"]).then(({ siteOrigin, radarOrigin: savedRadarOrigin, hlAutoQuery, hlReleaseAlert, hlReleaseCoins, fundingAutoQuery }) => {
    if (location.origin !== siteOrigin) {
      stop();
      return;
    }
    releaseAlert = hlReleaseAlert !== false;
    releaseCoins = limits.parseCoins(hlReleaseCoins);
    autoSettings = limits.settings(hlAutoQuery);
    document.addEventListener("visibilitychange", visibilityChanged);
    scheduleAuto(true);
    risk.start();
    projection?.start(fundingAutoQuery);
    radarOrigin = savedRadarOrigin || linking.DEFAULT_RADAR_ORIGIN;
    document.querySelectorAll(".ant-card").forEach(queue);
    observer = new MutationObserver(records => {
      for (const record of records) {
        queueFrom(record.target);
        for (const node of record.addedNodes) queueFrom(node);
        for (const node of record.removedNodes || []) {
          if (node.nodeType === Node.ELEMENT_NODE && (node.matches(".ant-card") || node.querySelector(".ant-card"))) queueFrom(node);
        }
      }
    });
    observer.observe(document.body, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    storageListener = (changes, area) => {
      if (area !== "local") return;
      if (changes.siteOrigin && changes.siteOrigin.newValue !== location.origin) {
        stop();
        return;
      }
      if (changes.hlReleaseCoins) { releaseCoins = limits.parseCoins(changes.hlReleaseCoins.newValue); notifier.clear(); }
      if (changes.hlReleaseAlert) { releaseAlert = changes.hlReleaseAlert.newValue !== false; if (!releaseAlert) notifier.clear(); }
      if (changes.fundingAutoQuery) projection?.configure(changes.fundingAutoQuery.newValue);
      if (changes.hlAutoQuery) {
        autoSettings = limits.settings(changes.hlAutoQuery.newValue);
        for (const key of new Set([...results.keys(), ...limitFlights.keys()])) if (!limitEnabled(key)) stopSymbol(key);
        renderAll(); scheduleAuto(true);
      }
      if (changes.radarOrigin) {
        radarOrigin = changes.radarOrigin.newValue || linking.DEFAULT_RADAR_ORIGIN;
        document.querySelectorAll(".ant-card").forEach(updateCard);
      }
    };
    chrome.storage.onChanged.addListener(storageListener);
    chrome.runtime?.onMessage?.addListener(reportTools);
  }).catch(error => {
    console.error("Funding Radar Links failed to start", error);
    stop();
  });
})();
