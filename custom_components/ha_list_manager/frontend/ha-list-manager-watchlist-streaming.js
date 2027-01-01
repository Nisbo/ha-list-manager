import "./ha-list-manager-watchlist-providers.js";
import "./ha-list-manager-tv-startup.js";

const prefix = "ha_list_manager/watchlist";
const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);
const local = (hass, key, values) => hass.localize?.(`component.ha_list_manager.config_panel.streaming.${key}`, values) || key;
const request = (hass, command, data = {}) => hass.callWS({
  type: `${prefix}/${command}`, language: hass.locale?.language || hass.language || "en", ...data,
});
const titleLabel = movie => `${movie.title}${movie.date ? ` (${movie.date.slice(0, 4)})` : ""}`;
const isPlayer = (id, state) => id.startsWith("media_player.") && !["unknown", "unavailable"].includes(state.state)
  && (Number(state.attributes?.supported_features) & 512);
const logo = provider => /^\/[\w.-]+$/.test(provider.logo || "")
  ? `<img width="24" height="24" alt="" src="https://image.tmdb.org/t/p/w45${escape(provider.logo)}" loading="lazy">` : "";
const btn = (key, text, primary = false) => `<button type="button" class="${primary ? "primary" : ""}" data-stream-action="${key}">${escape(text)}</button>`;

const closeButton = text => `<button type="button" class="stream-icon" data-stream-action="close"
  aria-label="${escape(text)}" title="${escape(text)}"><ha-icon icon="mdi:close" aria-hidden="true"></ha-icon></button>`;

const cardId = value => String(value ?? "").trim();
const watchlistParam = "halm_watchlist";
const guideParam = "halm_tv_guide";

function cardHref(path, id, mode, param) {
  path = String(path ?? "").trim() || (location.pathname + location.search + location.hash);
  id = cardId(id);
  if (!id || id.length > 80 || !path.startsWith("/") || path.startsWith("//") || /[\s\\]/.test(path)) return "";
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin) return "";
  // Only one card should be opened by a navigation link on this view.
  for (const key of [watchlistParam, guideParam]) {
    url.searchParams.delete(key);
    url.searchParams.delete(`${key}_mode`);
  }
  url.searchParams.set(param, id);
  url.searchParams.set(`${param}_mode`, mode);
  return `${url.pathname}${url.search}${url.hash}`;
}

function cardMode(id, param) {
  id = cardId(id);
  if (!id) return null;
  const params = new URLSearchParams(location.search);
  if (params.get(param) !== id) return null;
  const mode = params.get(`${param}_mode`);
  return mode === "normal" || mode === "large" || mode === "fullscreen" ? mode : null;
}

function clearCardLink(id, param) {
  if (!cardMode(id, param)) return;
  const url = new URL(location.href);
  url.searchParams.delete(param);
  url.searchParams.delete(`${param}_mode`);
  history.replaceState(history.state, "", url);
}

function followCardLink(event, href, prepare) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const navigate = () => {
    if (location.href !== href) history.pushState(null, "", href);
    window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
  };
  if (prepare) void Promise.resolve(prepare()).finally(navigate);
  else navigate();
}

const styles = `
  dialog.halm-stream { box-sizing:border-box; width:min(660px,calc(100vw - 24px)); max-height:calc(100dvh - 24px);
    overflow:auto; border:0; border-radius:var(--ha-dialog-border-radius,24px); padding:24px;
    background:var(--ha-card-background,var(--card-background-color)); color:var(--primary-text-color); }
  dialog.halm-stream::backdrop { background:#0008; }
  .halm-stream h2 { margin:0; flex:1; }
  .halm-stream header { margin-bottom:16px; }
  .halm-stream footer { margin-top:20px; }
  .halm-stream [hidden] { display:none !important; }
  .halm-stream .stream-icon { display:inline-grid; place-items:center; width:36px; border:0; padding:0; }
  .halm-stream .stream-tabs { display:flex; gap:4px; border-bottom:1px solid var(--divider-color); margin-bottom:16px; }
  .halm-stream .stream-tabs button { border:0; border-radius:0; border-bottom:2px solid transparent; }
  .halm-stream .stream-tabs [aria-selected="true"] { border-bottom-color:var(--primary-color); color:var(--primary-color); }
  .halm-stream .stream-panel { border:1px solid var(--divider-color); border-radius:10px; padding:12px; margin:12px 0; min-width:0; }
  .halm-stream .stream-panel summary { cursor:pointer; font-weight:600; }
  .halm-stream .stream-panel small, .halm-stream .stream-meta { color:var(--secondary-text-color); }
  .halm-stream .stream-panel p { margin:8px 0; }
  .halm-stream .stream-template { padding-top:2px; margin-top:8px; }
  .halm-stream .stream-template + .stream-template { border-top:1px solid var(--divider-color); margin-top:14px; padding-top:8px; }
  .halm-stream .stream-template select { width:auto; flex:0 1 auto; min-width:0; }
  .halm-stream .stream-picker-results { display:grid; grid-template-rows:minmax(0,1fr) auto;
    block-size:clamp(136px, 42dvh, 344px); margin-block-start:8px; position:relative; }
  .halm-stream .stream-picker-results .stream-choices { min-height:0; max-height:none; margin:0;
    grid-auto-rows:max-content; align-content:start; }
  .halm-stream .stream-picker-results .stream-choices[inert] { opacity:.55; }
  .halm-stream .stream-picker-actions { margin-top:8px; }
  .halm-stream .stream-picker-actions[data-hidden] { visibility:hidden; }
  .halm-stream .stream-picker-status { position:absolute; inset:0 0 auto; margin:0;
    padding:8px 0; color:var(--secondary-text-color); }
  .halm-stream .stream-picker-status[data-error] { color:var(--error-color); }
  .halm-stream .stream-choices .stream-guide-hit { display:grid; grid-template-columns:32px minmax(0,1fr);
    align-items:center; gap:8px; border-radius:10px; }
  .halm-stream .stream-guide-hit img { width:32px; height:28px; margin:0; border-radius:0; }
  .halm-stream .stream-guide-hit > span { min-width:0; overflow-wrap:anywhere; }
  .halm-stream .stream-guide-meta { display:block; margin-top:3px; color:var(--secondary-text-color); }
  .halm-stream .stream-providers h3 { font-size:1rem; margin:0 0 8px; }
  .halm-stream .stream-providers dl { display:grid; gap:12px; margin:4px 0; }
  .halm-stream .stream-providers dl > div { display:grid; gap:4px 9px; align-items:start; }
  .halm-stream .stream-providers dt { font-weight:650; font-size:.88rem; }
  .halm-stream .stream-providers dd { display:flex; flex-wrap:wrap; gap:4px; margin:0; min-width:0; }
  .halm-stream .stream-providers .stream-provider { display:inline-flex; align-items:center; gap:5px; max-width:100%;
    border-radius:6px; min-height:34px; padding:3px 6px; font-size:.88rem; text-align:start; overflow-wrap:anywhere; }
  .halm-stream .stream-provider img { flex:none; width:20px; height:20px; border-radius:4px; }
  .halm-stream .stream-provider ha-icon { --mdc-icon-size:20px; }
  .halm-stream .stream-provider[aria-pressed="true"] { border-color:var(--primary-color);
    color:var(--primary-color); background:color-mix(in srgb,var(--primary-color) 12%,transparent); }
  .halm-stream .stream-providers details { margin-top:12px; }
  .halm-stream .stream-providers summary { font-size:.88rem; }
  @media (min-width:540px) {
    .halm-stream .stream-providers dl > div { grid-template-columns:145px minmax(0,1fr); }
  }
  .halm-stream .stream-selected { margin:12px 0; justify-content:space-between; }
  .halm-stream .stream-selected:has(.stream-back) { justify-content:flex-start; flex-wrap:nowrap; }
  .halm-stream .stream-selected strong { min-width:0; overflow-wrap:anywhere; }
  .halm-stream .stream-title-details { display:flex; align-items:flex-start; gap:12px; margin:12px 0 16px; }
  .halm-stream .stream-title-details img { flex:none; width:clamp(64px,18vw,112px); aspect-ratio:2/3;
    object-fit:cover; border-radius:8px; background:var(--secondary-background-color); }
  .halm-stream .stream-title-details p { flex:1; min-width:0; margin:0; white-space:pre-line; overflow-wrap:anywhere; }
  .halm-stream .stream-watchlist-link { display:inline-flex; align-items:center; gap:6px; min-height:36px;
    box-sizing:border-box; color:var(--primary-color); padding:6px 12px; border:1px solid var(--divider-color);
    border-radius:20px; font:inherit; line-height:normal; text-decoration:none; }
  .halm-stream .stream-watchlist-link ha-icon { --mdc-icon-size:18px; width:18px; height:18px; }
  .halm-stream .stream-choices { margin-top:8px; }
  .halm-stream .stream-result-heading { justify-content:space-between; }
  .halm-stream .stream-result-heading p { flex:1; }
  .halm-stream [data-stream-message]:empty { margin:0; }
  .halm-stream [data-stream-keyboard][data-error] { color:var(--error-color); }
  .halm-stream .stream-overrides { display:grid; gap:8px; padding:0; list-style:none; }
  .halm-stream .stream-override-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px;
    margin:0; overflow-wrap:anywhere; }
  .halm-stream .stream-override-row > div:first-child { flex:1 1 190px; min-width:0; }
  .halm-stream .stream-override-row small { display:block; }
  .halm-stream [data-stream-remove] { border-color:var(--error-color); }
  .halm-stream header, .halm-stream footer, .halm-stream .stream-row, [data-stream-admin] .stream-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  .halm-stream header { justify-content:space-between; }
  .halm-stream label { display:grid; gap:6px; margin:12px 0; }
  .halm-stream input:not([type=checkbox]), .halm-stream select {
    box-sizing:border-box; width:100%; min-height:42px; padding:8px 12px; font:inherit;
    border-radius:8px; border:1px solid var(--divider-color); background:var(--secondary-background-color); color:inherit; }
  .halm-stream button, [data-stream-admin] button { font:inherit; color:inherit; min-height:36px; border-radius:20px;
    border:1px solid var(--divider-color); background:transparent; padding:6px 12px; cursor:pointer; }
  .halm-stream button:disabled { opacity:.5; cursor:default; }
  .halm-stream .stream-back { display:inline-flex; align-items:center; gap:4px; flex:none; }
  .halm-stream .stream-back ha-icon { --mdc-icon-size:18px; }
  .halm-stream .stream-picker-search { display:flex; align-items:center; gap:8px; }
  .halm-stream .stream-picker-field { position:relative; flex:1; min-width:0; }
  .halm-stream .stream-picker-field input { padding-inline-end:40px; }
  .halm-stream .stream-picker-search > button { min-height:42px; white-space:nowrap; }
  .halm-stream button.stream-picker-clear { position:absolute; inset-inline-end:3px; inset-block-start:50%;
    transform:translateY(-50%); display:grid; place-items:center; width:36px; border:0; padding:0;
    color:var(--secondary-text-color); }
  .halm-stream button.primary, [data-stream-admin] button.primary { background:var(--primary-color); color:var(--text-primary-color); }
  .halm-stream .stream-choices { max-height:245px; overflow:auto; display:grid; align-items:start; gap:4px; }
  .halm-stream .stream-choices button, [data-stream-admin] td:first-child { text-align:start; }
  .halm-stream .stream-choices img, [data-stream-admin] img { vertical-align:middle; object-fit:contain; border-radius:5px; margin-inline-end:8px; }
  .halm-stream [data-stream-message] { color:var(--secondary-text-color); }
  .halm-stream [data-stream-message][data-error] { color:var(--error-color); }
  [data-stream-admin] .stream-search {
    position:relative; margin-top:14px; display:flex; align-items:center;
  }
  [data-stream-admin] .stream-search input {
    box-sizing:border-box; width:100%; min-height:42px; padding:8px 40px 8px 12px; font:inherit;
    border-radius:8px; border:1px solid var(--divider-color);
    background:var(--secondary-background-color); color:var(--primary-text-color);
  }
  [data-stream-admin] .stream-search input::-webkit-search-cancel-button { display:none; }
  [data-stream-admin] .stream-search button {
    display:grid; place-items:center; position:absolute; inset-inline-end:4px;
    min-height:34px; min-width:34px; border:0; padding:4px;
  }
  [data-stream-admin] [hidden] { display:none !important; }
  [data-stream-admin] .stream-catalog-note { margin:4px 0 12px; color:var(--secondary-text-color); }
  [data-stream-admin] .stream-experimental { margin:0 0 14px; padding:10px 12px; border-inline-start:3px solid var(--warning-color,#f0a000);
    border-radius:6px; background:color-mix(in srgb,var(--warning-color,#f0a000) 10%,transparent); }
  [data-stream-admin] .stream-experimental strong { color:var(--warning-color,#f0a000); }
  [data-stream-admin] .stream-experimental p { margin:4px 0 0; line-height:1.45; }
  [data-stream-admin] .stream-catalog-missing { display:block; margin-top:4px; color:var(--secondary-text-color); }
  [data-stream-admin] button:disabled { opacity:.5; cursor:default; }
  [data-stream-admin] table { width:100%; border-collapse:collapse; margin-top:12px; }
  [data-stream-admin] td { padding:8px; border-top:1px solid var(--divider-color); }
  [data-stream-admin] td:last-child { text-align:end; }
`;

function playerSelect(hass, t) {
  const options = Object.entries(hass.states || {}).filter(([id, state]) => isPlayer(id, state))
    .map(([id, state]) => `<option value="${escape(id)}">${escape(state.attributes.friendly_name || id)}</option>`).join("");
  return `<label>${escape(t("player"))}<select name="player">
    <option value="">${escape(t("choose_player"))}</option>${options}</select></label>`;
}

async function sendUrl(hass, t, entity_id, media_content_id) {
  if (!entity_id) throw new Error(t("choose_player"));
  let parsed;
  try { parsed = new URL(media_content_id); } catch { throw new Error(t("invalid_test_url")); }
  if (!parsed.hostname || parsed.username || parsed.password || /[\s\\]/.test(media_content_id)
      || ["javascript:", "data:", "file:", "blob:", "vbscript:"].includes(parsed.protocol)) {
    throw new Error(t("invalid_test_url"));
  }
  await hass.callService("media_player", "play_media", { media_content_id, media_content_type: "url" }, { entity_id });
}

function showDialog(root, dialog) {
  const previous = root.activeElement;
  dialog.addEventListener("close", () => { dialog.remove(); previous?.focus?.({ preventScroll: true }); }, { once: true });
  root.append(dialog);
  dialog.showModal();
}

function confirmRemotePlayback(root, hass, target, question, url, targets = []) {
  const t = (key, values) => local(hass, key, values);
  const startupText = (key, values) => hass.localize?.(
    `component.ha_list_manager.config_panel.tv_guide.startup_${key}`, values,
  );
  const dialog = document.createElement("dialog");
  dialog.className = "halm-stream";
  dialog.setAttribute("aria-label", question);
  dialog.innerHTML = `<style>${styles}</style><h2>${escape(question)}</h2>
    ${target ? "" : `<label>${escape(t("player"))}<select name="target" autofocus>
      <option value="">${escape(t("choose_player"))}</option>
      ${targets.map(row => `<option value="${escape(row.id)}">${escape(row.name)}</option>`).join("")}
    </select></label>`}
    <p data-stream-message role="status"></p><footer>
      ${btn("confirm", t("open_player"), true)}${btn("close", t("cancel"))}</footer>`;
  const status = dialog.querySelector("[data-stream-message]");
  const confirm = dialog.querySelector("[data-stream-action=confirm]");
  const cancel = dialog.querySelector("[data-stream-action=close]");
  const chooser = dialog.querySelector("[name=target]");
  if (chooser) {
    confirm.disabled = true;
    chooser.addEventListener("change", () => { confirm.disabled = !chooser.value; });
  }
  const controller = new AbortController();
  const language = hass.locale?.language || hass.language || "en";
  let cancelJob;
  const dismiss = () => cancelJob ? cancelJob() : dialog.close();
  cancel.addEventListener("click", dismiss);
  dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
  dialog.addEventListener("close", () => controller.abort(), { once: true });
  confirm.addEventListener("click", async () => {
    const destination = target || targets.find(row => row.id === chooser?.value);
    if (!destination) return;
    confirm.disabled = true;
    if (chooser) chooser.disabled = true;
    status.removeAttribute("data-error");
    status.textContent = t("loading");
    try {
      await globalThis.HaListManagerTvStartup(
        (startup = "check") => hass.callWS({ type: "ha_list_manager/tv_remote/play_url", target_id: destination.id, url, startup, language }),
        ({ target_id, job_id }, cancel) => hass.callWS({ type: "ha_list_manager/tv_guide/startup", target_id, job_id, cancel, language }),
        (phase, { accept, cancel, seconds } = {}) => {
          cancelJob = cancel;
          confirm.hidden = !accept;
          status.textContent = phase === "sending" ? t("loading") : startupText(phase, { target: destination.name, seconds });
          if (accept) {
            confirm.textContent = startupText("accept");
            confirm.disabled = false;
            confirm.addEventListener("click", accept, { once: true });
            confirm.focus();
          }
        },
        controller.signal,
      );
      dialog.close();
    } catch (error) {
      if (!dialog.open) return;
      cancelJob = null;
      status.setAttribute("data-error", "");
      status.textContent = error?.message || t("failed");
      confirm.hidden = true;
      cancel.focus();
    }
  }, { once: true });
  showDialog(root, dialog);
}

function openUrlTest(root, hass) {
  const t = key => local(hass, key);
  const dialog = document.createElement("dialog");
  dialog.className = "halm-stream";
  dialog.innerHTML = `<style>${styles}</style><header><h2>${escape(t("test_url"))}</h2>
    ${closeButton(t("close"))}</header>
    <form><label>${escape(t("test_url_label"))}<input name="url" type="text" inputmode="url"
      autocomplete="off" spellcheck="false" maxlength="4096" required autofocus></label>
      ${playerSelect(hass, t)}
      <footer><button type="submit" class="primary">${escape(t("send_test_url"))}</button>${btn("close", t("cancel"))}</footer>
      <p data-stream-message role="status"></p></form>`;
  const form = dialog.querySelector("form");
  const submit = form.querySelector('[type="submit"]');
  const message = form.querySelector("[data-stream-message]");
  form.elements.player.required = true;
  let sending = false;
  const updateSubmit = () => { submit.disabled = sending || !form.elements.player.value; };
  form.elements.player.addEventListener("change", updateSubmit);
  updateSubmit();
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    sending = true;
    updateSubmit();
    message.removeAttribute("data-error");
    message.textContent = t("sending_url");
    try {
      await sendUrl(hass, t, form.elements.player.value, form.elements.url.value.trim());
      message.textContent = t("sent");
    } catch (error) {
      message.setAttribute("data-error", "");
      message.textContent = error?.message || t("failed");
    } finally {
      sending = false;
      updateSubmit();
    }
  });
  dialog.querySelectorAll("[data-stream-action=close]").forEach(button => button.addEventListener("click", () => dialog.close()));
  showDialog(root, dialog);
}

function bindTabs(dialog, tablist, onSelect) {
  const tabs = [...tablist.querySelectorAll('[role="tab"]')];
  function select(index) {
    tabs.forEach((tab, position) => {
      const active = position === index;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      dialog.querySelector(`#${tab.getAttribute("aria-controls")}`).hidden = !active;
    });
    onSelect?.(index);
  }
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => select(index));
    tab.addEventListener("keydown", event => {
      const destination = { ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
      if (destination === undefined) return;
      event.preventDefault();
      select(destination);
      tabs[destination].focus();
    });
  });
}

function titlePicker(t, withGuide) {
  const tabs = [["saved", "saved_titles", "find_saved_titles"]];
  if (withGuide) tabs.push(["guide", "guide_tab", "find_programme"]);
  tabs.push(["online", "online_titles", "find_movie"]);
  return `<div data-stream-finder>
    <div class="stream-tabs" role="tablist" aria-label="${escape(t("title_source"))}">${tabs.map(([key, title], index) => `
      <button type="button" role="tab" id="stream-picker-${key}-tab" aria-controls="stream-picker-${key}"
        aria-selected="${index === 0}" ${index ? 'tabindex="-1"' : ""}>${escape(t(title))}</button>`).join("")}</div>
    ${tabs.map(([key, , label], index) => `<div id="stream-picker-${key}" role="tabpanel"
      aria-labelledby="stream-picker-${key}-tab" ${index ? "hidden" : ""}>
      <form autocomplete="off">
        <label for="stream-query-${key}">${escape(t(label))}</label>
        <div class="stream-picker-search"><div class="stream-picker-field">
          <input type="text" role="searchbox" inputmode="search" id="stream-query-${key}" name="query" maxlength="200"
            autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" ${key === "online" ? "required" : ""}>
          <button type="button" class="stream-picker-clear" aria-label="${escape(t("clear_search"))}"
            title="${escape(t("clear_search"))}" hidden><ha-icon icon="mdi:close-circle" aria-hidden="true"></ha-icon></button></div>
          ${key === "online" ? `<button type="submit" disabled>${escape(t("search_button"))}</button>` : ""}
        </div>
      </form>
      <div class="stream-picker-results">
        <div class="stream-choices"></div>
        <div class="stream-row stream-picker-actions" data-hidden>
          <button type="button" data-picker-prev>${escape(t("previous_page"))}</button>
          <button type="button" data-picker-next>${escape(t("next_page"))}</button>
        </div>
        <p class="stream-picker-status" role="status" hidden></p>
      </div>
    </div>`).join("")}</div>`;
}

function bindTitlePicker(dialog, hass, t, choose, guide) {
  const picker = dialog.querySelector("[data-stream-finder]");
  const fields = [...picker.querySelectorAll("input[name=query]")];
  let sharedQuery = "";
  let loadLiveProgrammes;
  if (guide) {
    for (const field of fields) field.addEventListener("input", () => { sharedQuery = field.value; });
  }
  bindTabs(dialog, picker.querySelector('[role="tablist"]'), index => {
    const field = fields[index];
    if (!guide) return;
    if (field.value === sharedQuery) {
      if (field.id === "stream-query-guide" && !sharedQuery.trim()) loadLiveProgrammes?.();
      return;
    }
    field.value = sharedQuery;
    field.dispatchEvent(new Event("input"));
  });
  for (const key of guide ? ["saved", "guide", "online"] : ["saved", "online"]) {
    const panel = picker.querySelector(`#stream-picker-${key}`);
    const form = panel.querySelector("form");
    const queryField = form.elements.query;
    const clear = form.querySelector(".stream-picker-clear");
    const submit = form.querySelector('[type="submit"]');
    const choices = panel.querySelector(".stream-choices");
    const pager = panel.querySelector(".stream-picker-actions");
    const prev = pager.querySelector("[data-picker-prev]");
    const next = pager.querySelector("[data-picker-next]");
    const status = panel.querySelector("[role=status]");
    const localTitles = key === "saved";
    const programmes = key === "guide";
    const liveSearch = localTitles || programmes;
    const offsets = new Map([[1, 0]]);
    let asOf;
    let query = "";
    let page = 1;
    let generation = 0;
    let timer;

    async function load(requestedPage) {
      if (!dialog.open) return;
      const current = ++generation;
      pager.toggleAttribute("data-hidden", true);
      choices.inert = true;
      status.hidden = choices.childElementCount > 0;
      status.removeAttribute("data-error");
      status.textContent = t("loading");
      try {
        const data = programmes ? await hass.callWS({ type: "ha_list_manager/tv_guide/search", query, live_only: !query,
          offset: offsets.get(requestedPage), ...(asOf !== undefined ? { as_of: asOf } : {}),
          language: hass.locale?.language || hass.language || "en" })
          : await request(hass, localTitles ? "catalog" : "search",
            localTitles ? { query, page: requestedPage } : { kind: "all", query, page: requestedPage });
        if (!dialog.open || generation !== current) return;
        const rows = localTitles ? data.titles : data.results;
        const more = programmes ? data.next_offset != null : data.more;
        if (programmes) {
          asOf = data.as_of;
          if (more) offsets.set(requestedPage + 1, data.next_offset);
        }
        page = requestedPage;
        choices.replaceChildren(...rows.map(row => {
          const button = document.createElement("button");
          button.type = "button";
          if (programmes) {
            button.className = "stream-guide-hit";
            const fallback = '<ha-icon icon="mdi:television" aria-hidden="true"></ha-icon>';
            button.innerHTML = `${row.station.logo ? `<img src="${escape(row.station.logo)}" alt=""
              loading="lazy" referrerpolicy="no-referrer">` : fallback}
              <span><strong>${escape(row.programme.title)}</strong>
                <small class="stream-guide-meta">${escape(guide.label(row))}</small></span>`;
            const image = button.querySelector("img");
            image?.addEventListener("error", () => { image.outerHTML = fallback; }, { once: true });
          } else {
            button.innerHTML = `${logo({ logo: row.poster })}${escape(titleLabel(row))}`;
          }
          button.onclick = () => programmes ? guide.choose(row, button) : choose(row);
          return button;
        }));
        choices.scrollTop = 0;
        choices.inert = false;
        pager.toggleAttribute("data-hidden", page === 1 && !more);
        prev.disabled = page === 1;
        next.disabled = !more;
        status.hidden = rows.length > 0;
        status.textContent = rows.length ? "" : t(programmes ? (query ? "no_programmes" : "no_live_programmes")
          : localTitles ? "no_saved_titles" : "no_results");
      } catch (error) {
        if (!dialog.open || generation !== current) return;
        choices.replaceChildren();
        choices.inert = false;
        status.hidden = false;
        status.setAttribute("data-error", "");
        status.textContent = error?.message || t("failed");
        if (requestedPage > 1) {
          prev.disabled = false;
          next.disabled = true;
          page = requestedPage;
          pager.removeAttribute("data-hidden");
        }
      }
    }

    const submitQuery = () => {
      clearTimeout(timer);
      query = queryField.value.trim();
      if (programmes) {
        offsets.clear();
        offsets.set(1, 0);
        asOf = undefined;
      }
      if (liveSearch || query) void load(1);
    };
    form.addEventListener("submit", event => {
      event.preventDefault();
      submitQuery();
    });
    const onInput = event => {
      clearTimeout(timer);
      generation++;
      if (!liveSearch) choices.replaceChildren();
      choices.inert = true;
      pager.toggleAttribute("data-hidden", true);
      status.hidden = true;
      clear.hidden = !queryField.value;
      if (submit) submit.disabled = !queryField.value.trim();
      if (!liveSearch || event?.isComposing) return;
      if (queryField.value.trim()) timer = setTimeout(submitQuery, 220);
      else submitQuery();
    };
    queryField.addEventListener("input", onInput);
    if (liveSearch) queryField.addEventListener("compositionend", onInput);
    clear.onclick = () => {
      queryField.value = "";
      if (guide) sharedQuery = "";
      onInput();
      queryField.focus();
    };
    dialog.addEventListener("close", () => clearTimeout(timer), { once: true });
    prev.onclick = () => void load(page - 1);
    next.onclick = () => void load(page + 1);
    if (programmes) loadLiveProgrammes = submitQuery;
    if (localTitles) void load(1);
  }
}

function providerButtons(hass, t, { providers, subscriptions }) {
  const translations = (key, values) => hass.localize?.(`component.ha_list_manager.config_panel.watchlist.${key}`, values);
  const byOffer = {};
  const regional = providers.filter(provider => provider.offer);
  regional.forEach(provider => {
    (byOffer[provider.offer] ||= []).push({ ...provider, id: String(provider.id) });
  });
  const grouped = globalThis.HaListManagerWatchlistProviders.groups(byOffer, {
    own: subscriptions?.own?.map(String),
    household: subscriptions?.household?.map(String),
  });
  const visible = [
    [translations("in_my_subscriptions"), grouped.mine],
    [translations("in_household_subscriptions"), grouped.shared],
    [translations("provider_free"), grouped.free],
    [t("custom_providers"), providers.filter(provider => !provider.offer)],
  ];
  const other = ["flatrate", "rent", "buy"].map(type => [translations(`provider_${type}`), grouped[type]]);
  const rows = groups => groups.filter(([, items]) => items.length).map(([label, items]) =>
    `<div><dt>${escape(label)}</dt><dd>${items.map(row => `<button type="button" class="stream-provider"
      data-provider-id="${escape(row.id)}" aria-pressed="false">${logo(row) || '<ha-icon icon="mdi:television" aria-hidden="true"></ha-icon>'}
      <span>${escape(row.name)}${row.withAds ? ` · ${escape(translations("provider_with_ads"))}` : ""}</span></button>`).join("")}</dd></div>`).join("");
  const primary = rows(visible);
  const remaining = rows(other);
  return `<section class="stream-panel stream-providers">
    <h3>${escape(t("provider_tab_label"))}</h3>
    ${primary ? `<dl>${primary}</dl>` : ""}
    ${remaining ? `<details><summary>${escape(translations("other_providers"))}</summary><dl>${remaining}</dl></details>` : ""}
  </section>`;

}

function openDialog(root, hass, { provider, movie, player, remoteTarget, reload, watchlistUrl, guideUrl, beforeCardOpen,
  openWatchlist, openGuide, canPlayTitles = true, canTune, mediaSearch = false } = {}) {
  const t = (key, values) => local(hass, key, values);
  const countries = new Intl.DisplayNames([(hass.locale?.language || hass.language || "en").replaceAll("_", "-")], { type: "region" });
  const countryName = code => /^[A-Z]{2}$/.test(code || "") ? countries.of(code) : code;
  const admin = Boolean(provider);
  const picker = !admin && !movie;
  const withGuide = picker && (mediaSearch || Boolean(remoteTarget));
  const deferTarget = withGuide && !remoteTarget;
  let pickingProviders = [];
  const dialog = document.createElement("dialog");
  dialog.className = "halm-stream";
  const region = provider?.region || "";
  const fixedPlayer = player || "";
  const activePlayer = () => fixedPlayer || field("player")?.value;
  let chosen = movie || null;
  let offer = provider || null;
  let result = null;
  let lastLookup = 0;
  const selectedCountry = () => field("region")?.value.trim().toUpperCase() || undefined;
  const params = () => ({ kind: chosen.kind, media_id: chosen.id, provider: String(offer.id) });
  const field = key => dialog.querySelector(`[name="${key}"]`);
  const section = key => dialog.querySelector(`[data-stream-section="${key}"]`);
  const input = (key, value = "", type = "text") =>
    `<label>${escape(t(key))}<input name="${key}" type="${type}" value="${escape(value)}" maxlength="${key === "region" ? 2 : 4096}"></label>`;
  const formatField = key => `${input(key, provider?.[key])}<div class="stream-row">
    <select name="${key}_token" aria-label="${escape(t("placeholder"))}">${["title", "original_title", "year", "region", "tmdb_id", "imdb_id"]
      .map(token => `<option value="${token}">${escape(t(token))}</option>`).join("")}</select>
    ${btn(`token-${key}`, t("insert_placeholder"))}</div>`;
  dialog.innerHTML = `<style>${styles}</style><header><h2>${escape(t(admin ? "edit_provider" : withGuide ? "media_search" : "streaming"))}</h2>
    ${closeButton(t("close"))}</header>
    ${admin ? `<aside class="stream-panel" aria-label="${escape(t("experimental_links_title"))}">
      <strong>${escape(t("experimental_links_title"))}</strong>
      <p class="stream-meta">${escape(t("experimental_links_help"))}</p>
    </aside>
    <div class="stream-tabs" data-stream-tabs role="tablist" aria-label="${escape(t("edit_provider"))}">
      <button type="button" role="tab" id="stream-provider-tab" aria-controls="stream-provider" aria-selected="true">${escape(t("provider_tab"))}</button>
      <button type="button" role="tab" id="stream-test-tab" aria-controls="stream-test" aria-selected="false" tabindex="-1">${escape(t("test_tab"))}</button>
    </div>
    <div id="stream-provider" role="tabpanel" aria-labelledby="stream-provider-tab">
      ${input("name", provider.name)}
      ${String(provider.id).startsWith("custom-") ? "" : `<label><span><input name="automatic" type="checkbox"
        aria-describedby="stream-tmdb-note" ${provider.automatic === false ? "" : "checked"}> ${escape(t("automatic"))}</span></label>
        <p id="stream-tmdb-note" class="stream-meta">${escape(t("tmdb_hint"))}</p>`}
      <details class="stream-panel"><summary>${escape(t("app_mapping"))}</summary>
        <label>${escape(t("app"))}<input name="app" value="${escape(provider.app || "")}" list="stream-apps" maxlength="120">
        <datalist id="stream-apps"></datalist></label></details>
      <details class="stream-panel"><summary>${escape(t("formats"))}</summary>
        <div class="stream-template">${formatField("direct")}</div>
        <div class="stream-template">${formatField("search")}</div></details>
    </div>` : ""}
    <div ${admin ? 'id="stream-test" role="tabpanel" aria-labelledby="stream-test-tab" hidden' : ""}>
      ${deferTarget ? "" : !fixedPlayer ? playerSelect(hass, t)
        : `<p>${escape(hass.states?.[fixedPlayer]?.attributes?.friendly_name || fixedPlayer)}</p>`}
      ${admin ? `<details class="stream-panel"><summary>${escape(t("test_region"))}</summary>
        ${input("region", region)}<p class="stream-meta">${escape(t("test_region_help"))}</p></details>` : ""}
      ${!movie ? `<div data-stream-section="finder">
        ${admin ? `<form data-stream-query><label>${escape(t("find_movie"))}<input name="query" type="search" maxlength="200" required></label>
          <button type="submit">${escape(t("search_button"))}</button></form>
          <div class="stream-choices" data-stream-section="movies"></div>
          <div data-stream-section="more" hidden>${btn("more-titles", t("more_titles"))}</div>` : titlePicker(t, withGuide)}
      </div>` : ""}
      <div class="stream-row stream-selected" data-stream-section="selected" hidden>
        ${picker ? `<button type="button" class="stream-back primary" data-stream-action="change-title">
          <ha-icon icon="mdi:arrow-left" aria-hidden="true"></ha-icon>${escape(t("back"))}</button>` : ""}
        <strong data-stream-section="title"></strong>
        ${admin && !movie ? btn("change-title", t("change_title")) : ""}</div>
      <div class="stream-title-details" data-stream-section="title-details" hidden></div>
      ${withGuide ? "" : `<p class="stream-meta" data-stream-section="tmdb-note" hidden>${escape(t("tmdb_hint"))}</p>`}
      <div data-stream-section="offers"></div>
      <div data-stream-section="links"></div>
    </div>
    <p data-stream-message role="status"></p>
    <footer>${admin ? btn("save", t("save"), true) : ""}
      ${picker && watchlistUrl ? `<a class="stream-watchlist-link" href="${escape(watchlistUrl)}">
        <ha-icon icon="mdi:filmstrip-box-multiple" aria-hidden="true"></ha-icon>${escape(t("open_watchlist"))}</a>` : ""}
      ${picker && openWatchlist ? `<button type="button" class="stream-watchlist-link" data-stream-action="open-watchlist">
        <ha-icon icon="mdi:filmstrip-box-multiple" aria-hidden="true"></ha-icon>${escape(t("open_watchlist"))}</button>` : ""}
      ${picker && guideUrl ? `<a class="stream-watchlist-link" href="${escape(guideUrl)}">
        <ha-icon icon="mdi:television-guide" aria-hidden="true"></ha-icon>${escape(t("open_tv_guide"))}</a>` : ""}
      ${picker && openGuide ? `<button type="button" class="stream-watchlist-link" data-stream-action="open-guide">
        <ha-icon icon="mdi:television-guide" aria-hidden="true"></ha-icon>${escape(t("open_tv_guide"))}</button>` : ""}
      ${btn("close", t("cancel"))}</footer>`;

  if (admin) bindTabs(dialog, dialog.querySelector("[data-stream-tabs]"), index => {
    dialog.querySelector('[data-stream-action="save"]').hidden = index !== 0;
    message("");
  });

  const message = (value, error = false) => {
    const status = dialog.querySelector("[data-stream-message]");
    status.textContent = value || "";
    status.toggleAttribute("data-error", error);
  };
  const makeChoices = (container, rows, label, action) => {
    container.replaceChildren(...rows.map(row => {
      const button = document.createElement("button");
      button.type = "button";
      button.innerHTML = label(row);
      button.addEventListener("click", () => void run(() => action(row)));
      return button;
    }));
  };

  const populateApps = () => {
    const list = dialog.querySelector("#stream-apps");
    if (!list) return;
    list.replaceChildren(...(hass.states?.[activePlayer()]?.attributes?.source_list || []).map(app => new Option(app, app)));
  };
  const updateDeviceActions = () => {
    const hasPlayer = Boolean(activePlayer());
    for (const button of dialog.querySelectorAll("[data-stream-action]")) {
      if (["play", "play-search", "play-override", "open-app", "keyboard"].includes(button.dataset.streamAction)) {
        button.disabled = !hasPlayer;
      }
    }
    const status = dialog.querySelector("[data-stream-keyboard]");
    if (status) status.hidden = true;
  };
  field("player")?.addEventListener("change", () => {
    populateApps();
    updateDeviceActions();
  });
  populateApps();
  let running = false;
  async function run(action) {
    if (running) return;
    running = true;
    message("");
    try { await action(); }
    catch (error) { if (dialog.open) message(error?.message || t("failed"), true); }
    finally { running = false; }
  }

  async function choose(next) {
    chosen = next;
    section("title").textContent = titleLabel(chosen);
    section("selected").hidden = false;
    const details = section("title-details");
    const poster = /^\/[A-Za-z0-9]+\.(?:jpg|jpeg|png|webp)$/.test(next.poster || "") ? next.poster : "";
    const overview = next.overview?.trim();
    details.hidden = !poster && !overview;
    details.innerHTML = `${poster ? `<img src="https://image.tmdb.org/t/p/w185${escape(poster)}"
      alt="" decoding="async" referrerpolicy="no-referrer">` : ""}${overview ? `<p>${escape(overview)}</p>` : ""}`;
    section("links").replaceChildren();
    if (section("finder")) {
      section("finder").hidden = true;
      section("selected").querySelector('[data-stream-action="change-title"]').focus();
    }
    if (admin) {
      await lookup();
      return;
    }
    if (!canPlayTitles) {
      message(t("title_playback_unavailable"));
      return;
    }
    message(t("loading"));
    const data = await request(hass, "streaming/catalog", { kind: next.kind, media_id: next.id });
    if (!dialog.open || chosen !== next) return;
    pickingProviders = data.providers;
    section("offers").innerHTML = pickingProviders.length ? providerButtons(hass, t, data) : "";
    if (!withGuide) section("tmdb-note").hidden = !pickingProviders.some(row => /^\d+$/.test(row.id) && row.automatic !== false);
    message(pickingProviders.length ? "" : t("no_offers"));
  }

  section("offers").addEventListener("click", event => {
    const button = event.target.closest("[data-provider-id]");
    if (!button || running) return;
    const selected = pickingProviders.find(row => String(row.id) === button.dataset.providerId);
    if (!selected) return;
    offer = selected;
    result = null;
    section("links").replaceChildren();
    for (const item of section("offers").querySelectorAll("[data-provider-id]")) {
      item.setAttribute("aria-pressed", String(item === button));
    }
    void run(lookup);
  });

  async function lookup() {
    const generation = ++lastLookup;
    message(t("loading"));
    const test = admin ? { region: selectedCountry(), direct: field("direct").value.trim(),
      search: field("search").value.trim(), automatic: !!field("automatic")?.checked } : {};
    const data = await request(hass, "streaming/resolve", { ...params(), ...test });
    if (!dialog.open || generation !== lastLookup) return;
    result = data;
    const direct = data.override || data.automatic?.url || data.direct || "";
    const origin = data.override ? "override" : data.automatic ? "automatic_link" : data.direct ? "template_link" : "";
    const urlField = (key, value, readonly = true) => `<label>${escape(t(key))}<input name="${key}" value="${escape(value)}" ${readonly ? "readonly" : ""}></label>`;
    const availability = data.automatic?.offer && !data.override
      ? hass.localize?.(`component.ha_list_manager.config_panel.watchlist.provider_${data.automatic.offer}`) : "";
    const meta = [countryName(data.region), availability, origin && t(origin)].filter(Boolean).map(escape).join(" · ");
    const keyboard = !deferTarget && hass.services?.apple_tv?.set_keyboard_text;
    const app = !deferTarget && (admin || offer.app);
    const confirmPlayback = async (url, search = false) => {
      const question = t(search ? "confirm_provider_search" : "confirm_provider_play", { title: chosen.title, provider: offer.name });
      if (remoteTarget) {
        confirmRemotePlayback(root, hass, remoteTarget, question, url);
        return;
      }
      const catalog = await hass.callWS({ type: "ha_list_manager/tv_remote/catalog", language: hass.locale?.language || hass.language || "en" });
      if (!dialog.open || !dialog.isConnected || generation !== lastLookup) return;
      const targets = catalog.targets.filter(row => row.available && hass.states?.[row.entity] && isPlayer(row.entity, hass.states[row.entity]));
      if (!targets.length) {
        message(t("no_playback_targets"));
        return;
      }
      confirmRemotePlayback(root, hass, null, question, url, targets);
    };
    const moreActions = `
      ${app || keyboard || (withGuide && direct && data.search) ? `<details class="stream-panel"><summary>${escape(t("more_actions"))}</summary>
        ${withGuide && direct && data.search ? `<p>${btn("play-search", t("search_player"))}</p>` : ""}
        ${app ? `<p>${btn("open-app", t("open_app"))}</p>` : ""}
        ${keyboard ? `<p class="stream-meta">${escape(t("keyboard_help"))}</p>
          ${btn("keyboard", t("keyboard"))}<p data-stream-keyboard role="status" hidden></p>` : ""}
      </details>` : ""}`;
    if (withGuide) {
      section("links").innerHTML = moreActions;
      section("links").querySelector("[data-stream-action=play-search]")?.addEventListener("click", event => {
        event.stopPropagation();
        void run(() => confirmPlayback(data.search, true));
      });
      message(direct || data.search ? "" : t(data.lookup_failed ? "lookup_failed" : "no_link"));
      if (direct || data.search) await confirmPlayback(direct || data.search, !direct);
      return;
    }
    section("links").innerHTML = `
      <section class="stream-panel">
        <div class="stream-row stream-result-heading">
          <strong>${escape(t("test_result"))}</strong>
          ${admin ? `<button type="button" class="stream-icon" data-stream-action="resolve" aria-label="${escape(t("resolve"))}" title="${escape(t("resolve"))}">
            <ha-icon icon="mdi:refresh" aria-hidden="true"></ha-icon></button>` : ""}
        </div>
        ${meta ? `<p class="stream-meta">${meta}</p>` : ""}
        ${direct ? urlField("title_url", direct) : admin && !data.lookup_failed
          ? `<p class="stream-meta">${escape(t("no_provider_link", { provider: field("name").value.trim() || offer.name }))}</p>` : ""}
        ${data.search ? urlField("search_url", data.search) : ""}
        <div class="stream-row">${direct ? btn("play", t("open_player"), true) : ""}
          ${data.search ? btn("play-search", t("search_player")) : ""}</div>
      </section>
      ${moreActions}
      ${admin && data.region ? `<details class="stream-panel" ${data.override ? "open" : ""}>
        <summary>${escape(t("override_section"))}</summary>
        <p class="stream-meta">${escape(t("override_scope", {
          title: titleLabel(chosen), provider: field("name").value.trim() || offer.name, country: countryName(data.region),
        }))}</p>
        ${urlField("override_url", direct, false)}
        <div class="stream-row">${btn("play-override", t("try_override"))}
          ${btn("save-override", t("save_override"))}
          ${data.override ? btn("clear-override", t("clear_override")) : ""}</div>
        <p data-stream-override-message role="status" hidden></p>
      </details>` : ""}`;
    updateDeviceActions();
    message(data.lookup_failed ? t("lookup_failed") : !admin && !direct && !data.search ? t("no_link") : "");
  }

  const play = async key => {
    const value = field(key)?.value.trim();
    if (!value) throw new Error(t("no_link"));
    await sendUrl(hass, t, activePlayer(), value);
    message(t("sent"));
  };

  let titleSearch = null;
  async function searchTitles(more = false) {
    const query = field("query").value.trim();
    if (!query) return;
    if (admin && !/^\d+$/.test(provider.id)) {
      message(t("custom_provider_search"));
      return;
    }
    const region = selectedCountry();
    if (!more || !titleSearch || titleSearch.query !== query || titleSearch.region !== region) {
      titleSearch = { query, region, page: 1, results: [] };
    }
    const search = titleSearch;
    const data = await request(hass, "streaming/search", { query, region, provider: String(provider.id), page: search.page });
    if (!dialog.open || titleSearch !== search) return;
    search.page++;
    search.results.push(...data.results);
    makeChoices(section("movies"), search.results, row =>
      `${logo({ logo: row.poster })}${escape(titleLabel(row))}`, choose);
    section("more").hidden = !data.more;
    if (data.incomplete) message(t("provider_search_incomplete"), true);
    else if (!data.results.length) message(t("no_provider_titles"));
  }
  dialog.querySelector("[data-stream-query]")?.addEventListener("submit", event => {
    event.preventDefault();
    void run(() => searchTitles());
  });
  const resetTitleSearch = () => {
    titleSearch = null;
    message("");
    section("movies")?.replaceChildren();
    if (section("more")) section("more").hidden = true;
  };
  if (admin) {
    field("query")?.addEventListener("input", resetTitleSearch);
    field("region").addEventListener("input", resetTitleSearch);
  }
  dialog.addEventListener("click", event => {
    const action = event.target.closest("[data-stream-action]")?.dataset.streamAction;
    if (action === "close") { dialog.close(); return; }
    if (action === "open-watchlist") { dialog.close(); void openWatchlist(); return; }
    if (action === "open-guide") { dialog.close(); void openGuide(); return; }
    if (action === "change-title") {
      lastLookup++;
      chosen = null;
      offer = provider || null;
      result = null;
      section("links").replaceChildren();
      section("offers").replaceChildren();
      if (!withGuide) section("tmdb-note").hidden = true;
      section("title-details").replaceChildren();
      section("title-details").hidden = true;
      section("selected").hidden = true;
      section("finder").hidden = false;
      section("finder").querySelector(picker ? '[role="tabpanel"]:not([hidden]) input[name="query"]' : 'input[name="query"]').focus();
      message("");
      return;
    }
    if (action?.startsWith("token-")) {
      const target = field(action.slice(6));
      const token = field(`${target.name}_token`).value;
      target.setRangeText(`{${token}}`, target.selectionStart, target.selectionEnd, "end");
      target.focus();
      return;
    }
    if (!action) return;
    void run(async () => {
      if (action === "more-titles") await searchTitles(true);
      else if (action === "resolve") await lookup();
      else if (action === "play" || action === "play-search" || action === "play-override") {
        await play({ play: "title_url", "play-search": "search_url", "play-override": "override_url" }[action]);
      }
      else if (action === "open-app" || action === "keyboard") {
        const entity_id = activePlayer();
        if (action === "keyboard") {
          const status = dialog.querySelector("[data-stream-keyboard]");
          status.hidden = false;
          status.removeAttribute("data-error");
          status.textContent = t("keyboard_sending");
          try {
            if (!entity_id) throw new Error(t("choose_player"));
            await request(hass, "streaming/keyboard", { player: entity_id, text: chosen.title.slice(0, 250) });
            status.textContent = t("sent");
          } catch (error) {
            status.setAttribute("data-error", "");
            status.textContent = error?.code === "keyboard_unavailable" || error?.message === "streaming.keyboard_unavailable"
              ? t("keyboard_unavailable") : error?.message || t("failed");
          }
          return;
        } else {
          if (!entity_id) throw new Error(t("choose_player"));
          const source = field("app")?.value.trim() || offer.app;
          if (!source || !hass.states?.[entity_id]?.attributes?.source_list?.includes(source)) throw new Error(t("app_missing"));
          await hass.callService("media_player", "select_source", { source }, { entity_id });
        }
        message(t("sent"));
      } else if (action === "save") {
        const name = field("name").value.trim();
        await request(hass, "streaming/save", { provider: String(offer.id), rule: {
          name, logo: offer.logo || "", automatic: !!field("automatic")?.checked,
          direct: field("direct").value, search: field("search").value, app: field("app").value,
        } });
        reload?.();
        dialog.close();
      } else if (action === "save-override" || action === "clear-override") {
        if (!result?.region) return;
        const url = action === "clear-override" ? "" : field("override_url").value.trim();
        if (action === "save-override" && !url) {
          field("override_url").focus();
          throw new Error(t("no_link"));
        }
        const { kind, media_id, provider: id } = params();
        await request(hass, "streaming/save", { provider: id, override: {
          kind, media_id, region: result.region, url, title: titleLabel(chosen).slice(0, 240),
        } });
        await lookup();
        const status = dialog.querySelector("[data-stream-override-message]");
        if (status) {
          status.closest("details").open = true;
          status.hidden = false;
          status.textContent = t(action === "clear-override" ? "override_removed" : "override_saved");
        }
      }
    });
  });
  for (const link of dialog.querySelectorAll("a.stream-watchlist-link")) link.addEventListener("click", event =>
    followCardLink(event, link.href, () => {
      dialog.close();
      return beforeCardOpen?.();
    }));
  showDialog(root, dialog);
  if (chosen) void run(() => choose(chosen));
  else if (picker) {
    const format = new Intl.DateTimeFormat(hass.locale?.language || hass.language || "en", {
      weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
      timeZone: hass.config?.time_zone,
    });
    const live = programme => programme.start * 1000 <= Date.now() && programme.end * 1000 > Date.now();
    const formatTime = instant => format.format(instant * 1000);
    const label = ({ programme, station }) =>
      [station.name, formatTime(programme.start), live(programme) && t("programme_live")].filter(Boolean).join(" · ");
    const guide = withGuide ? { label, choose: (hit, trigger) => void run(async () => {
      await import("./ha-list-manager-tv-guide-card.js");
      if (!dialog.open || !dialog.isConnected || !trigger.isConnected) return;
      const guide = document.createElement("ha-list-manager-tv-guide-card");
      guide.openStandaloneProgramme(root, dialog, hass, hit, trigger, remoteTarget, canTune);
    }) } : null;
    bindTitlePicker(dialog, hass, t, row => void run(() => choose(row)), guide);
  }
}

function openOverrides(root, hass, providers, defaultRegion) {
  const t = (key, values) => local(hass, key, values);
  const countries = new Intl.DisplayNames([(hass.locale?.language || hass.language || "en").replaceAll("_", "-")], { type: "region" });
  const providerName = id => providers.find(provider => String(provider.id) === id)?.name || id;
  const label = row => row.title || `TMDB #${row.media_id}`;
  const dialog = document.createElement("dialog");
  dialog.className = "halm-stream";
  dialog.innerHTML = `<style>${styles}</style><header><h2>${escape(t("managed_title_links"))}</h2>
    ${closeButton(t("close"))}</header>
    <div data-override-list>
      <label>${escape(t("find_saved_links"))}<input type="search" name="filter"></label>
      <ul class="stream-overrides"></ul>
      <p data-override-empty hidden>${escape(t("no_saved_links"))}</p>
      ${btn("add-title-link", t("add_title_link"), true)}
    </div>
    <div data-override-editor hidden>
      <form data-override-query><label>${escape(t("find_movie"))}<input name="query" type="search" maxlength="200" required></label>
        <button type="submit">${escape(t("search_button"))}</button></form>
      <div class="stream-choices" data-override-titles></div>
      <form data-override-form>
        <label>${escape(t("title"))}<input name="title" maxlength="240" required></label>
        <label>${escape(t("provider_tab_label"))}<select name="provider" required>
          <option value="">${escape(t("choose_provider"))}</option></select></label>
        <label>${escape(t("test_region"))}<input name="region" maxlength="2" pattern="[A-Za-z]{2}" required></label>
        <label>${escape(t("override_url"))}<input name="url" inputmode="url" maxlength="4096" required></label>
        <div class="stream-row"><button type="submit" class="primary">${escape(t("save_override"))}</button>
          ${btn("cancel-override", t("cancel"))}</div>
      </form>
    </div>
    <p data-stream-message role="status"></p><footer>${btn("close", t("close"))}</footer>`;

  const list = dialog.querySelector("[data-override-list]");
  const editor = dialog.querySelector("[data-override-editor]");
  const form = editor.querySelector("[data-override-form]");
  const query = editor.querySelector("[data-override-query]");
  const titles = editor.querySelector("[data-override-titles]");
  const status = dialog.querySelector("[data-stream-message]");
  const filter = list.querySelector("input");
  let links = [];
  let active = null;
  let removing = null;
  let busy = false;

  const message = (text, error = false) => {
    status.textContent = text;
    status.toggleAttribute("data-error", error);
  };
  const render = () => {
    const needle = filter.value.trim().toLocaleLowerCase();
    const rows = links.filter(row => [label(row), providerName(row.provider), countries.of(row.region), row.region, row.url]
      .some(value => value.toLocaleLowerCase().includes(needle)));
    list.querySelector("ul").innerHTML = rows.map(row => {
      const rowIndex = links.indexOf(row);
      return `<li class="stream-panel stream-override-row" data-override-index="${rowIndex}">
        <div><strong>${escape(label(row))}</strong><small>${escape(providerName(row.provider))} · ${escape(countries.of(row.region))}</small>
          <small>${escape(row.url)}</small></div>
        <div class="stream-row">${btn("edit-title-link", t("edit"))}
          ${btn("remove-title-link", t("delete_override"))}</div>
        ${removing === row ? `<div class="stream-panel" data-stream-remove>
          <p>${escape(t("confirm_override_delete", { title: label(row) }))}</p><div class="stream-row">
            ${btn("confirm-remove-title-link", t("delete_override"))}${btn("abort-remove-title-link", t("cancel"))}</div></div>` : ""}
      </li>`;
    }).join("");
    list.querySelector("[data-override-empty]").hidden = rows.length > 0;
  };
  const load = async () => {
    const data = await request(hass, "streaming/overrides");
    links = data.links.sort((a, b) => label(a).localeCompare(label(b)));
    render();
  };
  const run = async action => {
    if (busy) return;
    busy = true;
    message("");
    try { await action(); }
    catch (error) { message(error?.message || t("failed"), true); }
    finally { busy = false; }
  };
  const openEditor = row => {
    active = row;
    removing = null;
    list.hidden = true;
    editor.hidden = false;
    query.hidden = Boolean(row);
    query.reset();
    titles.replaceChildren();
    form.reset();
    form.elements.provider.replaceChildren(new Option(t("choose_provider"), ""),
      ...providers.map(item => new Option(item.name, String(item.id))));
    if (row && !providers.some(item => String(item.id) === row.provider)) {
      form.elements.provider.add(new Option(providerName(row.provider), row.provider));
    }
    form.elements.title.value = row?.title || "";
    form.elements.provider.value = row?.provider || "";
    form.elements.region.value = row?.region || defaultRegion || "";
    form.elements.url.value = row?.url || "";
    form.elements.provider.disabled = form.elements.region.disabled = Boolean(row);
    form.hidden = !row;
    (row ? form.elements.url : query.elements.query).focus();
  };
  const closeEditor = () => {
    active = null;
    editor.hidden = true;
    list.hidden = false;
    render();
    filter.focus();
  };
  filter.addEventListener("input", render);
  query.addEventListener("submit", event => {
    event.preventDefault();
    void run(async () => {
      const { results } = await request(hass, "search", { kind: "all", query: query.elements.query.value.trim() });
      if (!dialog.open || editor.hidden) return;
      titles.replaceChildren(...results.map(row => {
        const button = document.createElement("button");
        button.type = "button";
        button.innerHTML = `${logo({ logo: row.poster })}${escape(titleLabel(row))}`;
        button.onclick = () => {
          active = { kind: row.kind, media_id: row.id };
          form.elements.title.value = titleLabel(row).slice(0, 240);
          form.hidden = false;
          titles.replaceChildren();
          form.elements.provider.focus();
        };
        return button;
      }));
      if (!results.length) message(t("no_results"));
    });
  });
  const save = (row, url) => request(hass, "streaming/save", {
    provider: row.provider, override: { kind: row.kind, media_id: row.media_id, region: row.region, title: row.title, url },
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!active) return;
    const url = form.elements.url.value.trim();
    if (!url || !form.elements.title.value.trim()) { message(t("invalid"), true); return; }
    void run(async () => {
      await save({ ...active, provider: form.elements.provider.value, region: form.elements.region.value.trim().toUpperCase(),
        title: form.elements.title.value.trim() }, url);
      await load();
      closeEditor();
      message(t("override_saved"));
    });
  });
  dialog.addEventListener("click", event => {
    const action = event.target.closest("[data-stream-action]")?.dataset.streamAction;
    if (action === "close") { dialog.close(); return; }
    if (busy) return;
    const row = links[Number(event.target.closest("[data-override-index]")?.dataset.overrideIndex)];
    if (action === "add-title-link") openEditor(null);
    if (action === "edit-title-link" && row) openEditor(row);
    if (action === "cancel-override") closeEditor();
    if (action === "remove-title-link" && row) {
      removing = row;
      render();
      list.querySelector("[data-stream-action=confirm-remove-title-link]")?.focus();
    }
    if (action === "abort-remove-title-link") {
      removing = null;
      render();
      filter.focus();
    }
    if (action === "confirm-remove-title-link" && row === removing) void run(async () => {
      await save(row, "");
      removing = null;
      await load();
      message(t("override_removed"));
      filter.focus();
    });
  });
  showDialog(root, dialog);
  void run(load);
}

function bindAdmin(host, hass) {
  const t = (key, values) => local(hass, key, values);
  const locale = (hass.locale?.language || hass.language || "en").replaceAll("_", "-");
  const countries = new Intl.DisplayNames([locale], { type: "region" });
  host.innerHTML = `<style>${styles}</style><ha-card class="settings-card">
    <aside class="stream-experimental" role="note" aria-label="${escape(t("experimental_feature_title"))}">
      <strong>${escape(t("experimental_feature_title"))}</strong>
      <p>${escape(t("experimental_feature_help"))}</p>
    </aside>
    <strong data-stream-country></strong>
    <p class="stream-catalog-note">${escape(t("catalog_source"))}<br>${escape(t("catalog_refresh_help"))}</p>
    <div class="stream-row"><button type="button" class="primary" data-stream-add>${escape(t("add_provider"))}</button>
      <button type="button" data-stream-overrides>${escape(t("managed_title_links"))}</button>
      <button type="button" data-stream-test-url>${escape(t("test_url"))}</button>
      <button type="button" data-stream-refresh disabled>${escape(t("refresh_catalog"))}</button></div>
    <div class="stream-search">
      <input type="search" data-stream-search placeholder="${escape(t("search_providers"))}"
        aria-label="${escape(t("search_providers"))}" autocomplete="off">
      <button type="button" data-stream-clear title="${escape(t("clear_search"))}" aria-label="${escape(t("clear_search"))}" hidden>
        <ha-icon icon="mdi:close-circle" aria-hidden="true"></ha-icon></button>
    </div>
    <p data-stream-status role="status" hidden></p>
    <p data-stream-empty role="status" hidden>${escape(t("no_matching_providers"))}</p>
    <table aria-label="${escape(t("providers"))}"><tbody></tbody></table>
  </ha-card>`;
  const country = host.querySelector("[data-stream-country]");
  const table = host.querySelector("tbody");
  const status = host.querySelector("[data-stream-status]");
  const empty = host.querySelector("[data-stream-empty]");
  const search = host.querySelector("[data-stream-search]");
  const clear = host.querySelector("[data-stream-clear]");
  const refresh = host.querySelector("[data-stream-refresh]");
  let region;
  let providers = [];
  let canRefresh = false;
  let loading = false;
  let loaded = false;
  const searchKey = value => value.normalize("NFD")
    .replace(/\p{Mark}/gu, "").replaceAll("+", " plus ").toLocaleLowerCase(locale);
  const filter = () => {
    const terms = searchKey(search.value).trim().split(/\s+/);
    let matches = 0;
    for (const row of table.rows) {
      row.hidden = !terms.every(term => row.dataset.providerName.includes(term));
      if (!row.hidden) matches++;
    }
    clear.hidden = !search.value;
    empty.hidden = !loaded || !search.value.trim() || matches > 0;
  };
  const clearSearch = () => {
    search.value = "";
    filter();
    search.focus();
  };
  search.addEventListener("input", filter);
  search.addEventListener("keydown", event => {
    if (event.key === "Escape" && search.value) {
      event.preventDefault();
      clearSearch();
    }
  });
  clear.addEventListener("click", clearSearch);

  const edit = provider => openDialog(host.getRootNode(), hass, { provider: { ...provider, region }, reload: load });
  const load = async (force = false) => {
    if (loading) return;
    loading = true;
    refresh.disabled = true;
    status.hidden = false;
    status.textContent = t("loading");
    try {
      const data = await request(hass, "streaming/catalog", force ? { refresh: true } : {});
      if (!host.isConnected) return;
      region = data.region;
      providers = data.providers;
      canRefresh = data.can_refresh;
      country.textContent = region ? t("region_label", { country: countries.of(region) }) : t("choose_region");
      table.innerHTML = data.providers.map((provider, i) => `<tr data-provider-name="${escape(searchKey(provider.name))}">
        <td>${logo(provider)}${escape(provider.name)}${provider.catalog_missing
          ? `<small class="stream-catalog-missing">${escape(t("catalog_missing"))}</small>` : ""}</td>
        <td><button type="button" data-stream-edit="${i}">${escape(t("edit"))}</button></td></tr>`).join("");
      for (const button of table.querySelectorAll("[data-stream-edit]")) {
        button.onclick = () => edit(data.providers[Number(button.dataset.streamEdit)]);
      }
      loaded = true;
      filter();
      const message = data.catalog_failed ? t(data.catalog_checked_at ? "catalog_refresh_failed_cached" : "catalog_refresh_failed")
        : force ? t("catalog_refreshed") : "";
      status.textContent = message;
      status.hidden = !message;
    } catch (error) {
      if (host.isConnected) status.textContent = error?.message || t("failed");
    } finally {
      loading = false;
      refresh.disabled = !canRefresh;
    }
  };
  host.querySelector("[data-stream-overrides]").onclick = () => openOverrides(host.getRootNode(), hass, providers, region);
  host.querySelector("[data-stream-test-url]").onclick = () => openUrlTest(host.getRootNode(), hass);
  host.querySelector("[data-stream-add]").onclick = () => edit({
    id: `custom-${Array.from(crypto.getRandomValues(new Uint8Array(18)), byte => byte.toString(16).padStart(2, "0")).join("")}`,
  });
  refresh.addEventListener("click", () => void load(true));
  void load();
}

globalThis.HaListManagerWatchlistStreaming = {
  openDialog, bindAdmin, followCardLink,
  watchlistHref: (path, id, mode) => cardHref(path, id, mode, watchlistParam),
  watchlistMode: id => cardMode(id, watchlistParam),
  clearWatchlistLink: id => clearCardLink(id, watchlistParam),
  guideHref: (path, id, mode) => cardHref(path, id, mode, guideParam),
  guideMode: id => cardMode(id, guideParam),
  clearGuideLink: id => clearCardLink(id, guideParam),
};
