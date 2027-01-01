(() => {
  const states = new WeakMap();
  const storageKey = "ha-list-manager:shopping-debug-device";
  const text = (card, key, values) => card._hass?.localize?.(`component.ha_list_manager.config_panel.shopping_debug.${key}`, values) || "";
  const escape = value => String(value ?? "").replace(/[&<>'"]/g, char =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]);

  function identifier() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, "0")).join("");
  }

  let browserId;
  function deviceId() {
    if (browserId) return browserId;
    try {
      browserId = localStorage.getItem(storageKey);
      if (!/^[a-f0-9]{32}$/.test(browserId || "")) {
        browserId = identifier();
        localStorage.setItem(storageKey, browserId);
      }
    } catch { browserId ||= identifier(); }
    return browserId;
  }

  const views = new Map();
  function viewId(path) {
    if (!path) return undefined;
    if (!views.has(path)) {
      let id = identifier();
      try {
        const key = `${storageKey}:view:${path}`;
        const saved = localStorage.getItem(key);
        if (/^[a-f0-9]{32}$/.test(saved || "")) id = saved;
        else localStorage.setItem(key, id);
      } catch { /* The anonymous ID remains valid for this browser tab. */ }
      views.set(path, id);
    }
    return views.get(path);
  }

  function resourceTimings(start, end) {
    const entries = performance.getEntriesByType?.("resource");
    if (!entries) return undefined;
    const resources = [];
    for (const entry of entries) {
      if (entry.startTime >= end || entry.responseEnd <= start) continue;
      try {
        // Keep only a plain script/style basename. Never send the URL or its parameters.
        const name = new URL(entry.name).pathname.split("/").pop();
        if (/^[a-zA-Z0-9._-]{1,90}\.(?:js|mjs|css)$/i.test(name)) {
          resources.push({ name, ms: Math.round(entry.duration) });
        }
      } catch { /* Skip malformed resource entries. */ }
    }
    return resources.sort((left, right) => right.ms - left.ms).slice(0, 20);
  }

  function detach(card) {
    const state = states.get(card);
    if (state?.open) card._unlockScroll();
    states.delete(card);
    return Boolean(state?.open);
  }

  function syncScope(card) {
    const state = states.get(card);
    if (!state) return false;
    if (card._config.allow_debugging !== true || state.list !== card._listId()
        || state.user !== card._hass?.user?.id || (state.open && !card._hass?.user?.is_admin)) {
      return detach(card);
    }
    return false;
  }

  function stateFor(card) {
    syncScope(card);
    let state = states.get(card);
    if (!state) {
      state = { list: card._listId(), user: card._hass?.user?.id, sessionRevision: 0,
        pending: [], offset: 0, pageSize: 25, entries: [], selected: new Set(), expanded: new Set() };
      states.set(card, state);
    }
    return state;
  }

  function request(card, state, endpoint, data) {
    return card._hass.callWS({ type: `ha_list_manager/shopping_debug/${endpoint}`, list_id: state.list, ...data });
  }

  function begin(card, reason) {
    const state = stateFor(card);
    if (reason === "reconnect" && state.load) {
      state.load.reconnected = true;
      state.load.token ||= state.token;
      finish(card, state, "interrupted");
    }
    void flush(card, state);
    const load = state.load ||= { start: performance.now(), startedAt: Date.now(), reason, reasons: [], peers: new Set(), path: globalThis.location?.pathname, attempts: 0, reconnected: reason === "reconnect" };
    load.attempts++;
    if (load.reasons.length < 20) load.reasons.push(reason);
    load.ready = false;
    return load.attempt = { load, sessionRevision: state.sessionRevision, requests: {} };
  }

  function track(card, attempt, type, promise) {
    const start = performance.now();
    const name = type.replace("ha_list_manager/", "");
    return promise.then(result => {
      if (name === "items/list" && attempt.load.attempt === attempt) {
        const state = states.get(card);
        if (state?.load === attempt.load && state.sessionRevision === attempt.sessionRevision) {
          state.token = attempt.load.token = result.debug_session || null;
        }
      }
      return result;
    }).finally(() => {
      const ms = Math.round(performance.now() - start);
      attempt.requests[name] = ms;
      if (attempt.slowestMs === undefined || ms > attempt.slowestMs) {
        attempt.slowest = name;
        attempt.slowestMs = ms;
      }
    });
  }

  function parallelDone(attempt) { attempt.afterParallel = performance.now(); }

  function settle(card, successful, counts = null, interrupted = false) {
    const state = states.get(card);
    if (!state?.load) return;
    if (successful) {
      state.load.ready = true;
      state.load.counts = counts;
    } else finish(card, state, interrupted || card._hass.connection?.connected === false ? "interrupted" : "failed");
  }

  function rendered(card) {
    const state = states.get(card);
    if (!state?.load?.ready) return;
    if (card.isConnected) finish(card, state, "loaded");
    else state.load = null;
  }

  function environment(card) {
    const ua = navigator.userAgent || "";
    const chrome = ua.match(/(?:Chrome|CriOS)\/([\d.]+)/)?.[1];
    const webkit = ua.match(/AppleWebKit\/([\d.]+)/)?.[1];
    const browser = ua.includes("; wv)") && chrome ? `Android WebView ${chrome}`
      : chrome ? `Chrome ${chrome}`
      : ua.includes("Safari/") && ua.includes("Version/") ? `Safari ${ua.match(/Version\/([\d.]+)/)?.[1] || ""}`.trim()
      : ua.match(/(?:Firefox|FxiOS)\/[\d.]+/)?.[0].replace("/", " ") || (webkit ? `WebKit ${webkit}` : "Unknown");
    const android = ua.match(/Android ([\d.]+)/)?.[1];
    // Reduced Chrome user agents substitute a fixed Android version and model.
    const os = ua.includes("Android") ? (android && !ua.includes("Android 10; K") ? `Android ${android}` : "Android")
      : /iPhone|iPad|iPod/.test(ua) ? `iOS ${ua.match(/OS ([\d_]+)/)?.[1]?.replaceAll("_", ".") || ""}`.trim()
      : ua.includes("Windows") ? "Windows" : ua.includes("Macintosh") ? "macOS" : ua.includes("Linux") ? "Linux" : "Unknown";
    return { browser, os, card_width: card.clientWidth, viewport_width: window.innerWidth, viewport_height: window.innerHeight,
      screen_width: globalThis.screen?.width, screen_height: globalThis.screen?.height, ha_version: card._hass.config?.version,
      card_version: card.constructor.debugVersion };
  }

  function finish(card, state, outcome) {
    const load = state.load;
    state.load = null;
    const token = load.token === undefined ? state.token : load.token;
    if (!token || states.get(card) !== state || load.attempt.sessionRevision !== state.sessionRevision) return;
    const now = performance.now();
    const { attempt } = load;
    state.pending.push({ token, entry: {
      id: identifier(), device: deviceId(), started_at_ms: load.startedAt, outcome, reason: load.reason, attempts: load.attempts, reconnected: load.reconnected,
      duration_ms: Math.round(now - load.start), requests_ms: attempt.requests, slowest: attempt.slowest, slowest_ms: attempt.slowestMs,
      after_parallel_ms: attempt.afterParallel === undefined ? undefined : Math.round(now - attempt.afterParallel),
      counts: load.counts, ...environment(card),
      view: viewId(load.path), parallel_cards: load.peers.size, attempt_reasons: load.reasons,
      resources: card._config.debug_frontend_resources === true ? resourceTimings(load.start, now) : undefined,
    } });
    // Retain a small retry buffer when the connection drops. The database
    // deduplicates retried submissions by measurement ID.
    if (state.pending.length > 25) state.pending.shift();
    void flush(card, state);
  }

  async function flush(card, state) {
    if (state.sending || !state.pending.length || card._hass.connection?.connected === false) return;
    state.sending = true;
    try {
      while (state.pending.length && states.get(card) === state && card._config.allow_debugging === true
          && card._listId() === state.list && card._hass.user?.id === state.user) {
        const measurement = state.pending[0];
        await request(card, state, "record", measurement);
        if (state.pending[0] === measurement) state.pending.shift();
      }
    } catch { /* Retry after the next load or reconnect. */ }
    finally { state.sending = false; }
  }

  function formatDate(card, row) {
    return new Date(row.started_at_ms ?? row.at).toLocaleString(card._hass.locale?.language || card._hass.language || undefined);
  }

  const requestLabels = {
    "lists/list": "request_lists", "items/list": "request_items", "categories/order/get": "request_categories",
    "labels/list": "request_labels", "chips/list": "request_chips", "dishes/list": "request_dishes",
    "products/list": "request_products", "notifications/assignments/list": "request_notifications",
    "chips/important/list": "request_important",
  };
  const statisticLabels = {
    products: "request_products", categories: "request_categories", labels: "request_labels", chips: "request_chips",
    open_items: "open_items", completed_items: "completed_items", products_total: "request_products",
    categories_saved: "categories_saved", categories_dynamic: "categories_dynamic", labels_total: "request_labels",
    items_shopping: "items_shopping", items_bring: "items_bring",
  };
  function duration(ms) { return Number.isFinite(ms) ? `${ms} ms` : "—"; }

  function measurementLines(card, row) {
    const t = (key, values) => text(card, key, values);
    const requestLabel = key => t(requestLabels[key]) || key;
    const lines = [
      [t(row.reason), t(row.outcome), Number.isFinite(row.attempts) && t("attempt_count", { p0: row.attempts }),
        t(row.reconnected ? "reconnected_yes" : "reconnected_no")].filter(Boolean).join(" · "),
    ];
    if (row.attempts > 1 && row.attempt_reasons?.length) lines.push(`${t("attempt_reasons")} · ${row.attempt_reasons.map(reason => t(reason)).join(" → ")}`);
    if (row.slowest) lines.push(`${t("slowest")} · ${requestLabel(row.slowest)} (${duration(row.slowest_ms)})`);
    if (row.after_parallel_ms !== undefined) lines.push(`${t("after_parallel")} · ${duration(row.after_parallel_ms)}`);
    if (row.parallel_cards !== undefined) lines.push(t("parallel_cards", { p0: row.parallel_cards }));
    if (row.viewport_width && row.viewport_height) lines.push(`${t("viewport")} · ${row.viewport_width} × ${row.viewport_height}`);
    if (row.screen_width && row.screen_height) lines.push(`${t("screen")} · ${row.screen_width} × ${row.screen_height}`);
    if (row.card_width) lines.push(`${t("card_width")} · ${row.card_width} px`);
    if (row.ha_version) lines.push(`Home Assistant ${row.ha_version}${row.card_version ? ` · ${t("card_version")} ${row.card_version}` : ""}`);
    if (Object.keys(row.requests_ms || {}).length) {
      lines.push(t("request_times"), ...Object.entries(row.requests_ms).map(([key, ms]) => `  ${requestLabel(key)} · ${duration(ms)}`));
    }
    if (row.resources) {
      lines.push(t("resources_heading"), ...(row.resources.length
        ? row.resources.map(resource => `  ${resource.name} · ${duration(resource.ms)}`) : [`  ${t("resources_empty")}`]));
    }
    if (Object.keys(row.counts || {}).length) {
      lines.push(`${t("measurement_statistics")} · ${Object.entries(row.counts).map(([key, count]) => `${t(statisticLabels[key])} ${count}`).join(" · ")}`);
    }
    return lines;
  }

  function alias(card, value, prefix) {
    if (!value) return "";
    const number = value.match(/^(?:View|Device) (\d+)$/)?.[1];
    return number ? text(card, `${prefix}_alias`, { p0: number }) : value;
  }

  function exportText(card, state) {
    if (!state.report) return "";
    if (state.format === "json") return JSON.stringify(state.report, null, 2);
    const blocks = state.report.measurements.map(row => [
      [formatDate(card, row), row.os, row.browser, duration(row.duration_ms)].filter(Boolean).join(" · "),
      [row.user, alias(card, row.device, "device"), alias(card, row.view, "view")].filter(Boolean).join(" · "),
      ...measurementLines(card, row),
    ].join("\n"));
    if (state.report.current_statistics) {
      blocks.push([text(card, "current_statistics"), ...Object.entries(state.report.current_statistics)
        .map(([key, count]) => `${text(card, statisticLabels[key]) || key} · ${count}`)].join("\n"));
    }
    return blocks.join("\n\n");
  }

  async function manage(card, state, action, values = {}) {
    if (state.busy || !state.list) return;
    state.busy = true;
    state.error = false;
    card._render();
    try {
      const result = await request(card, state, "manage", { action, offset: state.offset, ...values });
      if (states.get(card) !== state) return;
      if (action === "export") {
        if (state.open) state.report = result;
        state.notice = "";
      } else {
        // An older items/list response must not re-enable recording following
        // a session command completed in this browser.
        if (["start", "stop", "clear"].includes(action) && state.token !== result.token) state.sessionRevision++;
        state.token = result.token;
        state.entries = result.entries;
        state.offset = result.offset ?? state.offset;
        state.pageSize = result.page_size ?? state.pageSize;
        state.total = result.total ?? state.entries.length;
        state.more = result.more;
        state.loaded = true;
        state.confirm = "";
        state.report = null;
        const visible = new Set(state.entries.map(row => row.id));
        state.expanded = new Set([...state.expanded].filter(id => visible.has(id)));
        if (action === "clear") state.selected.clear();
        else if (action === "delete") values.entry_ids.forEach(id => state.selected.delete(id));
      }
    } catch { state.error = true; }
    finally {
      state.busy = false;
      if (card.isConnected && states.get(card) === state && state.open) card._render();
    }
  }

  function historyTable(card, state) {
    const t = key => escape(text(card, key));
    const disabled = state.busy ? "disabled" : "";
    const allChecked = state.entries.every(row => state.selected.has(row.id));
    return `<div class="shopping-debug-table"><table aria-label="${t("report")}"><thead><tr>
      <th scope="col"><input type="checkbox" data-shopping-debug-select-page aria-label="${t("select_page")}" ${allChecked ? "checked" : ""} ${disabled}></th>
      ${["time", "duration", "cause", "user", "client"].map(key => `<th scope="col">${t(key)}</th>`).join("")}
    </tr></thead><tbody>${state.entries.map(row => {
      const id = escape(row.id);
      const expanded = state.expanded.has(row.id);
      return `<tr data-shopping-debug-row="${id}">
        <td><input type="checkbox" data-shopping-debug-select="${id}" aria-label="${t("select_entry")} ${escape(formatDate(card, row))}" ${state.selected.has(row.id) ? "checked" : ""} ${disabled}></td>
        <td><button type="button" class="shopping-debug-details" data-shopping-debug-details="${id}" aria-expanded="${expanded}">
          <ha-icon icon="mdi:chevron-${expanded ? "up" : "down"}"></ha-icon>${escape(formatDate(card, row))}</button></td>
        <td>${duration(row.duration_ms)}</td><td>${t(row.reason)}<small>${t(row.outcome)}</small></td>
        <td>${escape(row.user)}</td><td>${escape(row.browser || "—")}<small>${escape([row.os, alias(card, row.device, "device"), alias(card, row.view, "view")].filter(Boolean).join(" · "))}</small></td>
      </tr>${expanded ? `<tr><td colspan="6"><div class="shopping-debug-detail-text">${escape(measurementLines(card, row).join("\n"))}</div></td></tr>` : ""}`;
    }).join("")}</tbody></table></div>`;
  }

  function dialog(card) {
    const state = states.get(card);
    if (!state?.open || !card._hass?.user?.is_admin) return "";
    const t = (key, values) => escape(text(card, key, values));
    const disabled = state.busy ? "disabled" : "";
    const button = (action, label, off = false, values) => `<button type="button" data-shopping-debug-action="${action}" ${off ? "disabled" : disabled}>${t(label, values)}</button>`;
    const count = { p0: state.selected.size };
    const pages = Math.ceil(state.total / state.pageSize);
    const preview = exportText(card, state);
    return `<div class="backdrop" data-shopping-debug-backdrop><section class="dialog shopping-debug-dialog" role="dialog" aria-modal="true" aria-labelledby="shopping-debug-title">
      <header><h2 id="shopping-debug-title">${t("title")}</h2><button type="button" class="icon-button" data-shopping-debug-close aria-label="${t("close")}"><ha-icon icon="mdi:close"></ha-icon></button></header>
      <p class="field-help" role="status">${t(state.error ? "error" : state.busy ? "loading" : state.token ? "active" : "inactive")}</p>
      <p class="field-help">${t("stop_help")}</p>
      <div class="shopping-debug-actions">${button(state.token ? "stop" : "start", state.token ? "stop" : "start", !state.loaded)}
        ${button("history", "refresh")}</div>
      <h3>${t("report")}</h3>
      ${state.entries.length ? historyTable(card, state) : `<p class="field-help">${t("empty")}</p>`}
      ${pages > 1 ? `<nav class="shopping-debug-actions" aria-label="${t("report")}">${button("previous", "newer", !state.offset)}
        <span>${t("page", { p0: Math.floor(state.offset / state.pageSize) + 1, p1: pages })}</span>${button("next", "older", !state.more)}</nav>` : ""}
      <div class="shopping-debug-actions">${button("delete", "delete_selected", !state.selected.size, count)}
        ${button("clear", "clear", !state.total)}
        ${button("export", "export_selected", !state.selected.size, count)}</div>
      ${state.confirm ? `<p role="status">${t(state.confirm === "clear" ? "confirm_clear" : "confirm_selected", count)}</p>
        <div class="shopping-debug-actions">${button("confirm", "delete_confirm")}${button("cancel", "cancel")}</div>` : ""}
      <label class="shopping-debug-option"><input type="checkbox" data-shopping-debug-anonymous ${state.anonymize === false ? "" : "checked"} ${disabled}> ${t("anonymize")}</label>
      <label class="shopping-debug-option"><input type="checkbox" data-shopping-debug-statistics ${state.statistics ? "checked" : ""} ${disabled}> ${t("statistics")}</label>
      ${state.previewOpen ? `<label class="shopping-debug-format"><span>${t("format")}</span><select data-shopping-debug-format ${disabled}>
        <option value="text">${t("text_format")}</option><option value="json" ${state.format === "json" ? "selected" : ""}>JSON</option></select></label>
        ${preview ? `<label><span>${t("export_text")}</span><textarea data-shopping-debug-report rows="9" readonly>${escape(preview)}</textarea></label>` : ""}
        <div class="shopping-debug-actions">${button("copy", "copy", !preview)}</div>` : ""}
      ${state.notice ? `<p class="field-help" role="status">${t(state.notice)}</p>` : ""}
    </section></div>`;
  }

  function close(card) {
    const state = states.get(card);
    if (!state?.open) return false;
    state.open = false;
    state.confirm = state.notice = "";
    state.previewOpen = false;
    state.report = null;
    state.anonymize = true;
    state.format = "text";
    state.selected.clear();
    state.expanded.clear();
    card._unlockScroll();
    card._render();
    card.shadowRoot.querySelector("[data-toggle-header-menu]")?.focus({ preventScroll: true });
    return true;
  }

  function bind(card) {
    const root = card.shadowRoot;
    const listen = (selector, type, handler) => card._listen(root.querySelector(selector), type, handler);
    listen("[data-shopping-debug-open]", "click", () => {
      if (!card._hass.user?.is_admin) return;
      const state = stateFor(card);
      card._headerMenuOpen = false;
      state.open = true;
      state.offset = 0;
      card._lockScroll();
      void manage(card, state, "history");
      root.querySelector("[data-shopping-debug-close]")?.focus({ preventScroll: true });
    });
    const state = states.get(card);
    if (!state?.open) return;
    listen("[data-shopping-debug-close]", "click", () => close(card));
    listen("[data-shopping-debug-backdrop]", "click", event => { if (event.target === event.currentTarget) close(card); });
    listen("[data-shopping-debug-backdrop]", "keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(card); }
    });

    const page = root.querySelector("[data-shopping-debug-select-page]");
    if (page) page.indeterminate = state.entries.some(row => state.selected.has(row.id)) && !page.checked;
    listen("[data-shopping-debug-select-page]", "change", event => select(card, state, state.entries.map(row => row.id), event.target.checked));
    for (const node of root.querySelectorAll("[data-shopping-debug-select]")) {
      card._listen(node, "change", event => select(card, state, [node.dataset.shoppingDebugSelect], event.target.checked));
    }
    for (const row of root.querySelectorAll("[data-shopping-debug-row]")) {
      card._listen(row, "click", event => {
        if (event.target.closest("input")) return;
        const id = row.dataset.shoppingDebugRow;
        if (state.expanded.has(id)) state.expanded.delete(id);
        else state.expanded.add(id);
        card._render();
      });
    }
    for (const [selector, field] of [["anonymous", "anonymize"], ["statistics", "statistics"], ["format", "format"]]) {
      listen(`[data-shopping-debug-${selector}]`, "change", event => {
        state[field] = field === "format" ? event.target.value : event.target.checked;
        state.notice = "";
        if (field !== "format" && state.previewOpen) return prepare(card, state);
        card._render();
      });
    }
    for (const node of root.querySelectorAll("[data-shopping-debug-action]")) {
      card._listen(node, "click", () => action(card, state, node.dataset.shoppingDebugAction));
    }
  }

  function select(card, state, ids, checked) {
    if (checked && new Set([...state.selected, ...ids]).size > 250) {
      state.notice = "selection_limit";
      card._render();
      return;
    }
    for (const id of ids) {
      if (checked) state.selected.add(id);
      else state.selected.delete(id);
    }
    state.confirm = state.notice = "";
    if (state.previewOpen) return prepare(card, state);
    card._render();
  }

  function prepare(card, state) {
    state.report = null;
    if (!state.selected.size) {
      state.previewOpen = false;
      card._render();
      return;
    }
    state.previewOpen = true;
    return manage(card, state, "export", { entry_ids: [...state.selected], offset: 0,
      anonymize: state.anonymize !== false, include_statistics: Boolean(state.statistics) });
  }

  async function action(card, state, command) {
    if (["delete", "clear", "cancel"].includes(command)) {
      state.confirm = command === "cancel" ? "" : command;
      card._render();
    } else if (command === "confirm" && state.confirm) {
      const values = state.confirm === "delete" ? { entry_ids: [...state.selected] } : {};
      if (state.confirm === "clear") state.offset = 0;
      state.previewOpen = false;
      await manage(card, state, state.confirm, values);
    } else if (command === "previous" || command === "next") {
      state.offset += (command === "next" ? 1 : -1) * state.pageSize;
      await manage(card, state, "history");
      if (state.previewOpen) await prepare(card, state);
    } else if (command === "export") {
      await prepare(card, state);
    } else if (command === "copy") {
      const preview = exportText(card, state);
      if (!preview) return;
      try { await navigator.clipboard.writeText(preview); state.notice = "copied"; }
      catch { state.notice = "copy_manually"; }
      card._render();
      if (state.notice === "copy_manually") {
        const output = card.shadowRoot.querySelector("[data-shopping-debug-report]");
        output?.focus();
        output?.select();
      }
    } else {
      await manage(card, state, command);
      if (state.previewOpen) await prepare(card, state);
    }
  }

  function counts(card) {
    const openItems = card._items.reduce((total, item) => total + Number(!item.completed), 0);
    return { open_items: openItems, completed_items: card._items.length - openItems,
      categories: card._categories.length, labels: card._labels.length, chips: card._chips.length, products: card._products.length };
  }

  function indicator(card) {
    return `<small data-shopping-debug-indicator ${states.get(card)?.token ? "" : "hidden"}>${escape(text(card, "recording"))}</small>`;
  }

  function updateIndicator(card) {
    const node = card.shadowRoot?.querySelector("[data-shopping-debug-indicator]");
    if (node) node.hidden = !states.get(card)?.token;
  }

  globalThis.HaListManagerShoppingDebug = {
    begin, track, parallelDone, settle, rendered, dialog, bind, close, counts, indicator, updateIndicator, syncScope, detach,
  };
})();
