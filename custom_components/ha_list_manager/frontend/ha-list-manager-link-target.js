import "./ha-list-manager-ha-navigation.js";

(() => {
  const entityPrefix = "ha-entity:";
  const runPrefix = "ha-run:";
  const searchPrefix = "ha-search:";
  const searchPlaceholder = "{suche}";
  const devicePrefix = "/config/devices/device/";
  const automationPrefix = "/config/automation/show/";
  const scriptPrefix = "/config/script/show/";
  const dashboardResources = "/config/lovelace/resources?sort=url";
  const customPage = "custom";
  const toolsPath = "/config/tools";
  const toolsAliases = [toolsPath, "/config/developer-tools", "/developer-tools"];
  const toolsGroup = url => toolsAliases.find(base => url === base || url.startsWith(`${base}/`));
  // Home Assistant renders these routes in ha-panel-tools. The optional
  // action history and debug console were added in Core 2026.11.
  const toolsTabs = [
    ["yaml", "yaml.title"],
    ["state", "states.title"],
    ["action", "actions.title"],
    ["action-history", "action_history.title", "logbook"],
    ["template", "templates.title"],
    ["event", "events.title"],
    ["debug-console", "debug_console.title", "debug_console"],
    ["statistics", "statistics.title"],
    ["assist", "assist.tab"],
  ];
  const supportsOptionalToolsTabs = version => {
    const [,year,month] = /^(\d{4})\.(\d{1,2})(?:\.|$)/.exec(version || "") || [];
    return Number(year) > 2026 || Number(year) === 2026 && Number(month) >= 11;
  };
  const escape = value => String(value ?? "").replace(/[&<>"']/g, char =>
    ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"}[char]));
  const entity = url => /^ha-entity:[a-z0-9_]+\.[a-z0-9_]+$/.test(url) ? url.slice(entityPrefix.length) : "";
  const runnable = url => /^ha-run:(automation|script)\.[a-z0-9_]+$/.test(url) ? url.slice(runPrefix.length) : "";
  const searchParts = value => {
    const match = /^(https?:\/\/[^/?#]+)([^?#]*)(?:\?([^#]*))?/i.exec(value);
    if (!match || match[1].includes("@") || /[\s\\\x00-\x1f\x7f]|%(?![\da-f]{2})/iu.test(value)) return null;
    try {
      const address = new URL(value);
      if (!address.hostname || address.username || address.password) return null;
      const segments = [...match[2].matchAll(/[^/]+/g)].map(part => ({
        start:match[1].length + part.index, length:part[0].length, path:true,
      }));
      const queryStart = match[1].length + match[2].length + 1;
      const values = [...(match[3] || "").matchAll(/(?:^|&)[^&=]+=([^&]+)/g)].map(part => ({
        start:queryStart + part.index + part[0].length - part[1].length, length:part[1].length,
      }));
      return {address, segments, values};
    } catch { return null; }
  };
  const search = url => {
    if (!url.startsWith(searchPrefix) || url.length > 2048) return null;
    const template = url.slice(searchPrefix.length);
    const index = template.indexOf(searchPlaceholder);
    if (index < 0 || index !== template.lastIndexOf(searchPlaceholder)) return null;
    const parts = searchParts(template);
    const part = parts && [...parts.segments, ...parts.values].find(({start,length}) =>
      start <= index && index + searchPlaceholder.length <= start + length);
    return part ? {template, address:parts.address, part} : null;
  };
  const searchUrl = (url, term) => {
    const target = search(url);
    if (!target || !term.trim()) return "";
    try {
      const replacement = encodeURIComponent(term.trim());
      const {start,length,path} = target.part;
      if (path && /^(?:\.|%2e){1,2}$/i.test(
        target.template.slice(start,start+length).replace(searchPlaceholder, () => replacement)
      )) return "";
      return new URL(target.template.replace(searchPlaceholder, () => replacement)).href;
    } catch { return ""; }
  };
  const path = url => {
    if (url.length > 2048 || /[\s\\\x00-\x1f\x7f]|%(?![\da-f]{2})/iu.test(url)) return "";
    const pathname = url.split(/[?#]/, 1)[0].replace(/\/$/, "");
    if (!/^\/[\p{L}\p{N}_.%~/-]+$/u.test(pathname)) return "";
    try {
      const parts = pathname.slice(1).split("/").map(decodeURIComponent);
      return !["api", "auth"].includes(parts[0].toLowerCase()) &&
        parts.every(part => /^[\p{L}\p{N}_.~ -]+$/u.test(part) && ![".", ".."].includes(part)) ? url : "";
    } catch { return ""; }
  };
  const rootFor = url => url.slice(1).split(/[/?#]/, 1)[0];
  const panelFor = (url, hass) => {
    const root = rootFor(url);
    return Object.hasOwn(hass?.panels || {}, root) ? hass.panels[root] : undefined;
  };
  const enteredPath = value => {
    const target = value.trim();
    const absolute = /^(https?:\/\/[^/?#]+)(\/.*)$/iu.exec(target);
    if (!absolute) return path(target);
    try {
      const origin = new URL(absolute[1]);
      return origin.origin === location.origin && !origin.username && !origin.password && !absolute[1].includes("\\")
        ? path(absolute[2]) : "";
    } catch { return ""; }
  };
  const isDashboard = panel => panel?.component_name === "lovelace";
  const canOpen = (url, hass) => {
    const actionId = runnable(url);
    if (actionId) return Boolean(hass?.user?.is_admin && hass.states?.[actionId]);
    const id = entity(url);
    if (id) return Boolean(hass?.states?.[id]);
    const target = path(url);
    if (!target) return true;
    const root = rootFor(target);
    const panel = panelFor(target, hass);
    if (["config", "developer-tools", "ha_list_manager"].includes(root)) return Boolean(hass?.user?.is_admin);
    return Boolean(panel && (!panel.require_admin || hass?.user?.is_admin));
  };
  const run = (url, hass) => {
    const entity_id = runnable(url);
    if (!entity_id || !canOpen(url, hass)) return;
    return entity_id.startsWith("automation.")
      ? hass.callService("automation", "trigger", {entity_id, skip_condition:true})
      : hass.callService("script", "turn_on", {entity_id});
  };
  const type = (url, hass) => url.startsWith(searchPrefix) ? "search"
    : entity(url) ? "entity"
    : /[?#]/.test(url) && path(url) ? "panel"
    : url.startsWith(devicePrefix) ? "device"
    : url.startsWith(automationPrefix) || runnable(url).startsWith("automation.") ? "automation"
    : url.startsWith(scriptPrefix) || runnable(url).startsWith("script.") ? "script"
    : path(url) ? (isDashboard(panelFor(url, hass)) || url.startsWith("/lovelace") ? "dashboard" : "panel")
    : "web";
  const labelForPanel = (hass, key, panel) =>
    hass.localize?.(`panel.${panel?.title || key}`) || panel?.title || key;
  const isListedPanel = panel => Boolean(panel.title && panel.show_in_sidebar !== false);
  const groups = {
    general:"system", backup:"system", about:"system",
    devices:"devices", integration_credentials:"devices",
    automations:"automations", connectivity:"connectivity", integration_mqtt:"connectivity",
    network_discovery:"connectivity",
  };
  const pageGroup = (section, url) => url === "/config/system" ? "system" : groups[section] || "settings";

  async function browserTitle(url, signal) {
    const response = await fetch(url, {signal, credentials:"omit", referrerPolicy:"no-referrer"});
    const contentType = response.headers.get("content-type") || "";
    if (!response.ok || !response.body || !/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(contentType)) return "";
    const reader = response.body.getReader();
    let remaining = 64 * 1024;
    let html = "";
    try {
      const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
      let decoder;
      try { decoder = new TextDecoder(charset); } catch { decoder = new TextDecoder(); }
      while (remaining > 0) {
        const {value, done} = await reader.read();
        if (done) break;
        html += decoder.decode(value.subarray(0, remaining), {stream:true});
        remaining -= value.length;
        if (/<\/(?:title|head)\s*>/i.test(html)) break;
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    const template = document.createElement("template");
    template.innerHTML = html;
    return template.content.querySelector("title")?.textContent || "";
  }

  async function pageTitle(hass, url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2400);
    try {
      const response = hass.user?.is_admin
        ? await Promise.race([
          hass.callWS({type:"ha_list_manager/links/page_title", url}),
          new Promise(resolve => controller.signal.addEventListener("abort", () => resolve({}), {once:true})),
        ])
        : {title:await browserTitle(url, controller.signal)};
      return {...response, title:String(response.title || "").replace(/\s+/gu, " ").trim().slice(0, 200).trim()};
    } catch { return {}; }
    finally { clearTimeout(timer); }
  }

  async function reviewCertificate(owner, {hass, t, url, current, retry}) {
    if (!hass.user?.is_admin || !current()) return;
    const root = owner.getRootNode();
    if (root.querySelector("[data-link-certificate-dialog]")) return;
    const popup = document.createElement("dialog");
    popup.className = "dialog link-certificate-dialog";
    popup.dataset.linkCertificateDialog = "";
    popup.setAttribute("aria-label", t("certificate_review"));
    popup.innerHTML = `<header><h2>${escape(t("certificate_review"))}</h2></header>
      <p class="field-help" role="status">${escape(t("target_loading"))}</p>
      <dl hidden></dl><p data-certificate-instructions hidden>${escape(t("certificate_verify_help"))}</p>
      <footer class="dialog-actions">
        <button type="button" class="ha-button primary" data-trust-certificate disabled>${escape(t("certificate_trust"))}</button>
        <button type="button" class="ha-button" data-cancel-certificate autofocus>${escape(t("cancel"))}</button>
      </footer>`;
    const status = popup.querySelector('[role="status"]');
    const confirm = popup.querySelector("[data-trust-certificate]");
    popup.addEventListener("close", () => popup.remove(), {once:true});
    popup.querySelector("[data-cancel-certificate]").addEventListener("click", () => popup.close());
    root.append(popup);
    popup.showModal();
    try {
      const {certificate} = await hass.callWS({type:"ha_list_manager/links/certificate", url});
      if (!popup.open || !current()) { popup.close(); return; }
      if (!certificate) { status.textContent = t("certificate_unavailable"); return; }
      const details = popup.querySelector("dl");
      const expiry = new Intl.DateTimeFormat(hass.locale?.language || hass.language, {dateStyle:"medium"})
        .format(new Date(certificate.expires_at));
      details.innerHTML = [
        ["certificate_address", certificate.authority], ["certificate_subject", certificate.subject],
        ["certificate_issuer", certificate.issuer], ["certificate_fingerprint", certificate.fingerprint],
        ["certificate_expiry", expiry],
      ].map(([label,value]) => `<dt>${escape(t(label))}</dt><dd>${escape(value)}</dd>`).join("");
      details.hidden = false;
      popup.querySelector("[data-certificate-instructions]").hidden = false;
      status.textContent = certificate.previous && certificate.previous !== certificate.fingerprint
        ? t("certificate_changed") : t("check_certificate");
      confirm.disabled = false;
      confirm.addEventListener("click", async () => {
        if (!current()) { popup.close(); return; }
        confirm.disabled = true;
        try {
          const result = await hass.callWS({type:"ha_list_manager/links/trust_certificate", url,
            fingerprint:certificate.fingerprint, previous:certificate.previous});
          if (!popup.open) return;
          if (!result.trusted) { status.textContent = t("certificate_review_again"); return; }
          popup.close();
          if (current()) await retry();
        } catch { status.textContent = t("certificate_unavailable"); }
      }, {once:true});
    } catch { status.textContent = t("certificate_unavailable"); }
  }

  function showCertificateReview(host, options) {
    if (!host) return;
    host.replaceChildren();
    host.hidden = !options?.hass.user?.is_admin;
    if (host.hidden) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ha-button";
    button.style.color = "var(--error-color, #db4437)";
    button.style.borderColor = "currentColor";
    button.textContent = options.t("certificate_review");
    button.addEventListener("click", () => void reviewCertificate(button, options));
    host.append(button);
  }

  function markup(t, url, fieldAttributes) {
    return `<div data-link-target-editor>
      <label class="field"><span>${escape(t("target_type"))}</span><select data-link-kind></select></label>
      <label class="field" data-link-web><span>${escape(t("url"))}</span>
        <input ${fieldAttributes} data-link-web-url type="url" inputmode="url" maxlength="2048" placeholder="https://" value="${escape(path(url) || entity(url) || runnable(url) || url.startsWith(searchPrefix) ? "" : url)}"></label>
      <div data-link-search-editor hidden>
        <label class="field"><span>${escape(t("search_example_url"))}</span>
          <input data-link-search-example type="text" inputmode="url" autocomplete="off" spellcheck="false"
            maxlength="2048" placeholder="https://example.org/?q=Testwort"></label>
        <p class="field-help">${escape(t("search_example_help"))}</p>
        <button class="ha-button" type="button" data-link-search-mark>${escape(t("search_mark"))}</button>
        <p data-link-search-preview class="field-help" role="status" style="overflow-wrap:anywhere" hidden></p>
        <label class="field"><span>${escape(t("search_suggestions_optional"))}</span>
          <textarea data-link-search-suggestions rows="3" maxlength="12000"
            placeholder="${escape(t("search_suggestions_help"))}"></textarea></label>
      </div>
      <div data-link-target-picker hidden></div>
      <p data-link-duplicate class="field-help" role="status" style="color:var(--error-color, #db4437)" hidden></p>
      <p data-link-certificate-trust class="field-help" role="status" hidden></p>
      <div data-link-title-certificate class="field-help" hidden></div>
      <p class="field-help" data-link-target-status role="status" hidden></p>
    </div>`;
  }

  function bind(root, {hass, t, url, listId, entryId, duplicateMessage = "", titleField,
    suggestWebTitle = false, webTitleState = {}, searchState = {}, suggestions = [], onChange}) {
    const kind = root.querySelector("[data-link-kind]");
    const web = root.querySelector("[data-link-web]");
    const input = root.querySelector("[data-link-web-url]");
    const searchEditor = root.querySelector("[data-link-search-editor]");
    const searchExample = root.querySelector("[data-link-search-example]");
    const searchPreview = root.querySelector("[data-link-search-preview]");
    const searchSuggestions = root.querySelector("[data-link-search-suggestions]");
    const picker = root.querySelector("[data-link-target-picker]");
    const status = root.querySelector("[data-link-target-status]");
    const duplicateNotice = root.querySelector("[data-link-duplicate]");
    const certificateNotice = root.querySelector("[data-link-title-certificate]");
    const trustNotice = root.querySelector("[data-link-certificate-trust]");
    const visibleSearchPlaceholder = `[${t("search_term")}]`;
    const showTemplate = value => value.replaceAll(searchPlaceholder, () => visibleSearchPlaceholder);
    const readTemplate = value => value.replaceAll(visibleSearchPlaceholder, searchPlaceholder);
    let destination = url || "";
    let automaticallyNamed = "";
    let duplicateTimer;
    let duplicateRevision = 0;
    let trustRequest;
    let renderRequest;
    let devices;
    let panelTranslations;
    const options = ["web", "search", "dashboard", "panel"];
    if (hass.user?.is_admin) options.push("device", "automation", "script");
    options.push("entity");
    kind.replaceChildren(...options.map(key => new Option(t(`target_${key}`), key)));
    kind.value = destination ? type(destination, hass) : searchState.active ? "search" : "web";
    searchState.active = kind.value === "search";
    searchExample.value = showTemplate(searchState.example ?? search(destination)?.template ?? "");
    searchSuggestions.value = searchState.suggestions ?? suggestions.join("\n");
    searchSuggestions.addEventListener("input", () => { searchState.suggestions = searchSuggestions.value; });

    const message = key => {
      status.hidden = !key;
      status.textContent = key ? t(key) : "";
    };
    const setDuplicateNotice = value => {
      duplicateNotice.textContent = value;
      duplicateNotice.hidden = !value;
    };
    const showDuplicate = value => {
      clearTimeout(duplicateTimer);
      duplicateRevision += 1;
      setDuplicateNotice(value);
    };
    const checkDuplicate = () => {
      showDuplicate("");
      const target = destination.trim();
      if (!listId || !target || (kind.value === "web" && !input.validity.valid)) return;
      const revision = duplicateRevision;
      const current = () => root.isConnected && root.closest("dialog")?.open !== false &&
        revision === duplicateRevision;
      duplicateTimer = setTimeout(async () => {
        if (!current()) return;
        try {
          const result = await hass.callWS({type:"ha_list_manager/links/duplicate_preview",
            language:hass.locale?.language || hass.language || "en",
            list_id:listId, ...(entryId ? {entry_id:entryId} : {}), url:target});
          if (current()) setDuplicateNotice(result.message || "");
        } catch { /* Saving still checks duplicates when the preview is unavailable. */ }
      }, 220);
    };
    const set = (next, label = "") => {
      const changed = next.trim() !== destination.trim();
      destination = next;
      if (titleField && label && (!titleField.value || titleField.value === automaticallyNamed)) {
        titleField.value = automaticallyNamed = label;
        titleField.dispatchEvent(new Event("input", {bubbles:true}));
      }
      onChange(next, kind.value === "web");
      if (changed) checkDuplicate();
    };
    const showSearchPreview = () => {
      const target = search(destination);
      searchPreview.hidden = !target;
      searchPreview.textContent = target ? t("search_template_preview", {
        url:showTemplate(target.template),
      }) : "";
    };
    const setSearch = value => {
      searchState.example = readTemplate(value);
      const target = search(searchPrefix + searchState.example.trim());
      if (target) {
        const displayed = showTemplate(searchState.example);
        if (displayed !== searchExample.value) searchExample.value = displayed;
      }
      set(target ? searchPrefix + target.template : "");
      showSearchPreview();
      return Boolean(target);
    };
    searchExample.addEventListener("input", () => {
      setSearch(searchExample.value);
      message("");
    });
    root.querySelector("[data-link-search-mark]").addEventListener("click", () => {
      const value = searchExample.value;
      if (search(searchPrefix + readTemplate(value.trim()))) return;
      const parts = searchParts(value.trim());
      if (!parts) { message("search_example_invalid"); return; }
      const offset = value.length - value.trimStart().length;
      let start = searchExample.selectionStart - offset;
      let end = searchExample.selectionEnd - offset;
      if (start === end && parts.values.length === 1) {
        start = parts.values[0].start;
        end = start + parts.values[0].length;
      }
      if (!([...parts.segments, ...parts.values].some(part =>
        part.start <= start && start < end && end <= part.start + part.length))) {
        message("search_select_value");
        return;
      }
      const example = value.trim();
      const template = example.slice(0,start) + searchPlaceholder + example.slice(end);
      if (setSearch(template)) message("");
      else message("search_example_invalid");
    });
    const assignWebTitle = value => {
      titleField.value = value;
      titleField.dispatchEvent(new Event("input", {bubbles:true}));
      webTitleState.generated = value;
    };
    const clearCertificateTrust = () => {
      trustRequest = null;
      trustNotice.hidden = true;
      trustNotice.textContent = "";
    };
    const refreshCertificateTrust = async () => {
      clearCertificateTrust();
      const target = destination.trim();
      if (!hass.user?.is_admin || kind.value !== "web" || !/^https:\/\//i.test(target) || !input.validity.valid) return;
      const request = trustRequest = {};
      try {
        const {certificate} = await hass.callWS({type:"ha_list_manager/links/certificates", url:target});
        if (!certificate || trustRequest !== request || !root.isConnected) return;
        const expired = Date.parse(certificate.expires_at) <= Date.now();
        trustNotice.textContent = t(expired ? "certificate_trust_expired" : "certificate_trust_saved",
          {authority:certificate.authority});
        trustNotice.hidden = false;
      } catch { /* Link editing also works when the status cannot be loaded. */ }
    };
    const resolveWebTitle = async () => {
      if (!suggestWebTitle || kind.value !== "web" || titleField.value.trim()) return;
      const target = destination.trim();
      if (!/^https?:\/\//i.test(target) || /[\s\\]/u.test(target) || !input.validity.valid) return;
      let parsed;
      try { parsed = new URL(target); } catch { return; }
      if (parsed.username || parsed.password) return;
      if (webTitleState.request?.url !== target) webTitleState.request = {url:target, title:pageTitle(hass, target)};
      const request = webTitleState.request;
      const result = await request.title;
      const current = () => root.isConnected && webTitleState.request === request &&
        kind.value === "web" && destination.trim() === target;
      if (!current() || titleField.value.trim()) return;
      showCertificateReview(certificateNotice, result.certificate_error ? {hass, t, url:target, current,
        retry:() => {
          webTitleState.request = null;
          void refreshCertificateTrust();
          return resolveWebTitle();
        }} : null);
      if (result.certificate_error && !certificateNotice.hidden) {
        certificateNotice.prepend(document.createTextNode(t("check_certificate") + " "));
      }
      if (result.title) assignWebTitle(result.title);
    };
    const fillChoices = (field, entries, value, prompt) => {
      field.replaceChildren();
      if (prompt) field.add(new Option(t("target_choose"), ""));
      const groups = new Map();
      for (const [id, text, group] of entries) {
        const option = new Option(text, id);
        if (!group) field.add(option);
        else {
          if (!groups.has(group)) {
            const parent = document.createElement("optgroup");
            parent.label = group;
            groups.set(group, parent);
            field.append(parent);
          }
          groups.get(group).append(option);
        }
      }
      field.value = value;
    };
    const select = (caption, entries, value, handler, prompt = true) => {
      const label = document.createElement("label");
      label.className = "field";
      const title = document.createElement("span");
      title.textContent = t(caption);
      const field = document.createElement("select");
      field.dataset.linkChoice = caption;
      fillChoices(field, entries, value, prompt);
      field.addEventListener("change", () => handler(field.value, field.selectedOptions[0]?.textContent));
      label.append(title, field);
      picker.append(label);
      return field;
    };

    const render = () => {
      const request = renderRequest = {};
      picker.replaceChildren();
      message("");
      const isWeb = kind.value === "web";
      web.hidden = !isWeb;
      input.disabled = !isWeb;
      input.required = isWeb && input.hasAttribute("name");
      const isSearch = kind.value === "search";
      searchEditor.hidden = !isSearch;
      picker.hidden = isWeb || isSearch;
      if (isSearch) showSearchPreview();
      if (isWeb || isSearch) return;

      if (kind.value === "dashboard") {
        const dashboard = destination.split("/")[1] || "";
        const dashboards = Object.entries(hass.panels || {}).filter(([key, panel]) =>
          isDashboard(panel) && (isListedPanel(panel) || (panel.url_path || key) === dashboard)
        ).map(
          ([key, panel]) => [panel.url_path || key, labelForPanel(hass, key, panel)]
        ).filter(([key]) => canOpen(`/${key}`, hass));
        let viewField, viewRequest;
        const loadViews = async (target, title, initial = false) => {
          viewField?.closest("label").remove();
          if (!initial) set(target ? `/${target}` : "", target ? title : "");
          const token = viewRequest = {};
          message(target ? "target_loading" : "");
          if (!target) return;
          let views;
          try {
            const config = await hass.callWS({type:"lovelace/config", ...(target === "lovelace" ? {} : {url_path:target})});
            views = config.views;
          } catch { /* The dashboard itself also works without explicit views. */ }
          if (renderRequest !== request || viewRequest !== token || !picker.isConnected) return;
          message("");
          const base = `/${target}`;
          const choices = [[base, t("target_dashboard_root")], ...(views || []).map((view, index) =>
            [`${base}/${encodeURIComponent(view.path || String(index))}`, view.title || view.path || t("target_view_number", {number:index + 1})]
          )].filter(([url]) => path(url));
          if (destination.startsWith(`${base}/`) && !choices.some(([url]) => url === destination)) {
            choices.push([destination, t("target_saved")]);
          }
          if (choices.length > 1) viewField = select("target_view", choices, destination, (next, name) =>
            set(next, next === base ? title : name), false);
        };
        select("target_dashboard", dashboards, dashboard, loadViews);
        const current = dashboards.find(([key]) => key === dashboard);
        if (current) void loadViews(...current, true);
        else if (destination) message("target_saved");
        return;
      }

      if (kind.value === "panel") {
        const admin = hass.user?.is_admin;
        const loaded = new Set(hass.config?.components || []);
        const selectedPage = () => {
          const base = toolsGroup(destination);
          if (!admin || !base) return destination;
          const suffix = destination.slice(base.length);
          return !suffix || toolsTabs.some(([tab]) => suffix === `/${tab}`) ? toolsPath : destination;
        };
        const panelChoices = localize => {
          const panels = new Map(Object.entries(hass.panels || {}).filter(([key, panel]) =>
            !key.startsWith("_") && !isDashboard(panel) && isListedPanel(panel)
          ).map(([key, panel]) => [`/${panel.url_path || key}`, [labelForPanel(hass, key, panel), "areas"]])
            .filter(([url]) => !toolsGroup(url) && path(url) && canOpen(url, hass)));
          if (admin) {
            const defaults = {"/config/system":"target_system", "/config/logs":"target_system_logs", "/config/backup":"target_system_backup"};
            for (const [section, url, translation, domains] of globalThis.HaListManagerHaNavigation || []) {
              if (url === toolsPath) continue;
              if (domains.length && !domains.some(domain => loaded.has(domain))) continue;
              if (url === "/config/apps" && !loaded.has("hassio")) continue;
              const label = localize?.(translation) || hass.localize?.(translation) || (defaults[url] && t(defaults[url]));
              if (label) panels.set(url, [label, pageGroup(section, url)]);
            }
            panels.set(toolsPath, [t("target_tools"), "settings"]);
            if (loaded.has("lovelace")) panels.set(dashboardResources, [t("target_dashboard_resources"), "settings"]);
          }
          const order = ["areas", "system", "devices", "automations", "connectivity", "settings"];
          return [[customPage, t("target_custom_page")], ...[...panels]
            .sort((a, b) => order.indexOf(a[1][1]) - order.indexOf(b[1][1]) || a[1][0].localeCompare(b[1][0]))
            .map(([url, [label, group]]) => [url, label, group ? t(`target_group_${group}`) : ""])];
        };
        let tabs, customField, fragmentLocalize, choseCustom = false;
        const draftCustom = () => {
          if (!customField) return;
          const raw = customField.querySelector("input").value.trim();
          const next = enteredPath(raw);
          const allowed = next && canOpen(next, hass);
          set(allowed ? next : "");
          message(!raw ? "" : !next ? "target_custom_invalid" : !allowed ? "target_custom_access" : "");
        };
        const renderCustom = show => {
          if (!show) {
            customField?.remove();
            customField = null;
            message("");
            return;
          }
          if (customField) return;
          customField = document.createElement("label");
          customField.className = "field";
          customField.innerHTML = `<span>${escape(t("target_custom_path"))}</span>
            <input data-link-custom-path type="text" inputmode="url" autocomplete="off" spellcheck="false"
              maxlength="2048" placeholder="/config/tools/template">
            <small class="field-help">${escape(t("target_custom_help"))}</small>`;
          const field = customField.querySelector("input");
          field.value = destination;
          field.addEventListener("input", () => { choseCustom = true; draftCustom(); });
          picker.append(customField);
        };
        const renderToolsTabs = () => {
          if (!admin || field.value !== toolsPath) {
            tabs?.closest("label").remove();
            tabs = null;
            return;
          }
          const available = supportsOptionalToolsTabs(hass.config?.version);
          const choices = [[toolsPath, t("target_tools_home")], ...toolsTabs
            .filter(([, , component]) => !component || available && loaded.has(component))
            .map(([tab, key]) => {
              const translation = `ui.panel.config.tools.tabs.${key}`;
              return [`${toolsPath}/${tab}`, fragmentLocalize?.(translation) || hass.localize?.(translation)
                || t(`target_tools_tab_${tab.replaceAll("-", "_")}`)];
            })];
          const savedBase = toolsGroup(destination);
          const current = toolsPath + destination.slice(savedBase.length);
          const known = choices.some(([value]) => value === current);
          if (!known) choices.push([destination, t("target_saved")]);
          if (tabs) fillChoices(tabs, choices, known ? current : destination, false);
          else tabs = select("target_tools_tab", choices, known ? current : destination, (next, label) =>
            set(next, next === toolsPath ? t("target_tools") : label), false);
        };
        const choices = panelChoices();
        const selection = entries => {
          const page = selectedPage();
          return choseCustom || (page && !entries.some(([url]) => url === page)) ? customPage : page;
        };
        const field = select("target_page", choices, selection(choices), (next, label) => {
          choseCustom = next === customPage;
          if (!choseCustom) set(next, label);
          renderCustom(choseCustom);
          if (choseCustom) {
            draftCustom();
            customField.querySelector("input").focus();
          }
          renderToolsTabs();
        });
        renderCustom(field.value === customPage);
        renderToolsTabs();
        if (admin && hass.loadFragmentTranslation) {
          panelTranslations ??= hass.loadFragmentTranslation("config").catch(() => undefined);
          void panelTranslations.then(localize => {
            if (renderRequest !== request || !field.isConnected || !localize) return;
            fragmentLocalize = localize;
            const translated = panelChoices(localize);
            fillChoices(field, translated, selection(translated), true);
            renderCustom(field.value === customPage);
            renderToolsTabs();
          });
        }
        return;
      }

      const selectedKind = kind.value;
      const actionable = selectedKind === "automation" || selectedKind === "script";
      const native = document.createElement("ha-selector");
      native.hass = hass;
      native.selector = selectedKind === "device" ? {device:{}} : {entity: actionable ? {filter:{domain:selectedKind}} : {}};
      native.label = t(`target_${selectedKind}`);
      native.value = selectedKind === "entity" ? entity(destination)
        : runnable(destination) || destination.split("/").at(-1) || undefined;
      const setAction = (id, mode) => {
        const prefix = selectedKind === "automation" ? automationPrefix : scriptPrefix;
        set(id ? (mode === "run" ? runPrefix : prefix) + id : "", hass.states?.[id]?.attributes?.friendly_name || id);
      };
      let actionMode;
      let actionId = native.value;
      native.addEventListener("value-changed", async event => {
        const id = event.detail.value;
        if (actionable) {
          actionId = id;
          setAction(actionId, actionMode.value);
          return;
        }
        if (!id) { set(""); return; }
        if (selectedKind === "entity") {
          set(entityPrefix + id, hass.states?.[id]?.attributes?.friendly_name || id);
          return;
        }
        const next = devicePrefix + encodeURIComponent(id);
        set(next);
        try {
          devices ??= hass.devices ? Promise.resolve(Object.values(hass.devices))
            : hass.callWS({type:"config/device_registry/list"}).catch(() => []);
          const device = (await devices).find(record => record.id === id);
          if (renderRequest === request && picker.isConnected && destination === next) {
            set(next, device?.name_by_user || device?.name || "");
          }
        } catch { /* A device link can still be saved by its selected ID. */ }
      });
      if (selectedKind === "device") {
        const field = document.createElement("div");
        field.className = "field dialog-field";
        const caption = document.createElement("span");
        caption.textContent = t("target_devices");
        field.append(caption, native);
        picker.append(field);
      } else {
        picker.append(native);
      }
      if (actionable) {
        actionMode = select("target_click_action", [
          ["run", t("target_run")], ["show", t("target_show")],
        ], !destination || runnable(destination) ? "run" : "show",
        mode => setAction(actionId, mode), false);
      }
    };

    kind.addEventListener("change", () => {
      showCertificateReview(certificateNotice);
      if (webTitleState.generated && titleField.value === webTitleState.generated) assignWebTitle("");
      searchState.active = kind.value === "search";
      if (searchState.active) {
        if (!searchExample.value && input.value.trim()) searchExample.value = input.value;
        setSearch(searchExample.value);
      } else {
        set(kind.value === "web" ? input.value : kind.value === "panel" ? path(destination) : "");
      }
      render();
      void refreshCertificateTrust();
    });
    input.addEventListener("input", () => {
      clearCertificateTrust();
      showCertificateReview(certificateNotice);
      if (webTitleState.generated && titleField.value === webTitleState.generated &&
          webTitleState.request?.url !== input.value.trim()) assignWebTitle("");
      set(input.value);
    });
    if (suggestWebTitle) {
      titleField.addEventListener("input", () => { webTitleState.generated = ""; });
    }
    input.addEventListener("change", () => {
      void refreshCertificateTrust();
      void resolveWebTitle();
    });
    render();
    onChange(destination, kind.value === "web");
    if (duplicateMessage) showDuplicate(duplicateMessage);
    else checkDuplicate();
    void refreshCertificateTrust();
    void resolveWebTitle();
    return {get value() { return destination.trim(); }, get web() { return kind.value === "web"; },
      get search() { return kind.value === "search"; },
      get suggestions() { return searchSuggestions.value; },
      resolveWebTitle, refreshCertificateTrust, showDuplicate,
      useForNewEntry() {
        entryId = undefined;
        checkDuplicate();
      }};
  }

  globalThis.HaListManagerLinkTarget = {entity, runnable, run, path, search, searchUrl,
    canOpen, markup, bind, reviewCertificate, showCertificateReview};
})();
