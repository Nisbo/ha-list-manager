import "./ha-list-manager-frontend-refresh.js";
import "./ha-list-manager-tv-startup.js";

// Text is loaded and formatted by Home Assistant from translations/*.json.
function haListManagerTvRemoteCardTextLocale(hass = null) {
  return String(hass?.locale?.language || hass?.language || "en").replace("_", "-");
}
function haListManagerTvRemoteCardText(key, values = {}, hass = null) {
  return hass?.localize?.(`component.ha_list_manager.config_panel.${key}`, values) || "";
}
function haListManagerTvRemoteCardTextLoadTranslations(hass) {
  if (!hass?.loadBackendTranslation) return Promise.resolve();
  // Share only in-flight requests: HA owns the resources and language cache.
  // Its native cache marks a category loaded before the first request resolves.
  const pending = globalThis[Symbol.for("ha-list-manager.native-translations")] ||= new WeakMap();
  const connection = hass.connection || hass;
  let languages = pending.get(connection);
  if (!languages) { languages = new Map(); pending.set(connection, languages); }
  const language = String(hass.language || haListManagerTvRemoteCardTextLocale(hass));
  let request = languages.get(language);
  if (!request) {
    // Let HA finish clearing its category cache when a user switches language.
    request = Promise.resolve().then(() => hass.loadBackendTranslation("config_panel", "ha_list_manager")).catch(() => {
      // A failed scoped load remains marked as loaded in HA's native cache.
      // Loading the category restores it and enables HA's reconnect refresh.
      return hass.loadBackendTranslation("config_panel");
    });
    languages.set(language, request);
    const clear = () => { if (languages.get(language) === request) languages.delete(language); };
    request.then(clear, clear);
  }
  return request;
}
function haListManagerTvRemoteCardTextUpdateTranslations(element, hass) {
  if (!hass) return false;
  const previous = element._nativeTranslationState;
  const language = String(hass.language || haListManagerTvRemoteCardTextLocale(hass));
  const connection = hass.connection || hass;
  const changed = !previous || previous.language !== language || previous.connection !== connection;
  const wasReady = previous?.ready;
  let state = previous;
  if (changed) {
    state = { language, connection, previousLocalize: previous?.localize, switched: Boolean(previous && previous.language !== language), localize: hass.localize, renderedLocalize: hass.localize, ready: false };
    // Preloaded resources are immediately usable, including in an editor.
    state.ready = Boolean(haListManagerTvRemoteCardText("ui.cancel", {}, hass)) && (!state.switched || hass.localize !== state.previousLocalize);
    element._nativeTranslationState = state;
    haListManagerTvRemoteCardTextLoadTranslations(hass).then((localize) => {
      if (element._nativeTranslationState !== state) return;
      state.needsRefresh = Boolean(localize && localize !== state.renderedLocalize);
      const current = element._hass;
      if (!current || String(current.language || haListManagerTvRemoteCardTextLocale(current)) !== language || (current.connection || current) !== connection) return;
      if (haListManagerTvRemoteCardText("ui.cancel", {}, current) && (!state.switched || current.localize !== state.previousLocalize) && (!state.ready || (state.needsRefresh && current.localize !== state.renderedLocalize))) {
        state.ready = true;
        state.needsRefresh = false;
        state.renderedLocalize = current.localize;
        haListManagerTvRemoteCardTextUpdateMetadata(current);
        element._render();
      }
    }).catch((error) => {
      if (element._nativeTranslationState === state) console.warn(error);
    });
  } else if (!state.ready && haListManagerTvRemoteCardText("ui.cancel", {}, hass) && (!state.switched || hass.localize !== state.previousLocalize)) {
    state.ready = true;
  }
  const refresh = state.ready && state.needsRefresh && hass.localize !== state.renderedLocalize;
  if (state.ready && (changed || !wasReady || refresh)) { state.renderedLocalize = hass.localize; state.needsRefresh = false; }
  state.localize = hass.localize;
  if (state.ready && (changed || !wasReady || refresh)) haListManagerTvRemoteCardTextUpdateMetadata(hass);
  return state.ready && (changed || !wasReady || refresh);
}
function haListManagerTvRemoteCardTextUpdateMetadata(hass) {
  const metadata = window.customCards?.find((card) => card.type === "ha-list-manager-tv-remote-card");
  if (metadata) {
    metadata.name = haListManagerTvRemoteCardText("tv_remote.title", {}, hass) || metadata.name;
    metadata.description = haListManagerTvRemoteCardText("tv_remote.description", {}, hass);
  }
}

const ELEMENT = "ha-list-manager-tv-remote-card";
const API = "ha_list_manager";
const ICON = "mdi:remote-tv";
const DEFAULTS = { title_icon: ICON, target_mode: "preferred", collapsible: true, start_collapsed: false,
  show_target_name: true, station_font_size: 14, station_display: "logo_name", logo_background: false,
  show_last_requested: true, power_position: "header", extra_position: "top_left", artwork_background: false };
const STATION_DISPLAYS = ["logo_name", "logo", "name"];
const POWER_POSITIONS = ["header", "top_left"];
const EXTRA_POSITIONS = ["top_left", "top_right", "bottom_left", "bottom_right"];
const EMPTY = { stations: {}, targets: [] };
const path = key => `component.${API}.config_panel.tv_remote.${key}`;
const escape = input => String(input ?? "").replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const icon = name => `<ha-icon icon="${escape(name)}" aria-hidden="true"></ha-icon>`;
const language = hass => hass?.locale?.language || hass?.language || "en";
const channelName = value => value.trim().normalize("NFC").toLowerCase();
const available = state => Boolean(state && state.state !== "unavailable");
const controlAvailable = (hass, entity) => !entity || available(hass.states?.[entity]);
const powerState = (hass, entity) => {
  const state = hass.states?.[entity]?.state;
  if (state === "off" || state === "standby") return "off";
  if (state === "on" || (entity?.startsWith("media_player.") &&
      ["idle", "playing", "paused", "buffering"].includes(state))) return "on";
  return "";
};
const actionIcons = {
  toggle: "mdi:toggle-switch-outline", script: "mdi:script-text-outline",
  cover_open: "mdi:arrow-up", cover_close: "mdi:arrow-down", cover_stop: "mdi:stop",
};
const number = (input, fallback, min, max) => {
  const value = Number(input);
  return input != null && input !== "" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
};
const requests = new WeakMap();

function getCatalog(hass, revision) {
  const connection = hass.connection || hass;
  const user = hass.user?.id;
  const lang = language(hass);
  const pending = requests.get(connection);
  if (pending && pending.user === user && pending.lang === lang && pending.revision === revision) return pending.request;
  const entry = { user, lang, revision, request: Promise.resolve().then(() =>
    hass.callWS({ type: `${API}/tv_remote/catalog`, language: lang })) };
  requests.set(connection, entry);
  const clear = () => { if (requests.get(connection) === entry) requests.delete(connection); };
  entry.request.then(clear, clear);
  return entry.request;
}

class HaListManagerTvRemoteCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.config = DEFAULTS;
    this.catalog = EMPTY;
    this.onReady = () => { void this.load(); };
    this.shadowRoot.addEventListener("click", event => this.handleClick(event));
    this.shadowRoot.addEventListener("change", event => {
      if (!event.target.matches("[data-target]")) return;
      this.pending?.controller?.abort();
      this.selected = event.target.value;
      this.notice = null;
      this._render();
    });
    this.shadowRoot.addEventListener("error", event => {
      if (!event.target.matches("img[data-logo]")) return;
      event.target.closest(".logo").hidden = true;
      event.target.closest(".station").querySelector(".station-name").hidden = false;
    }, true);
  }

  static getStubConfig(hass) {
    if (hass) this.editorHass = hass;
    return { type: `custom:${ELEMENT}`, ...DEFAULTS };
  }

  static async getConfigForm(hass = this.editorHass) {
    // The native editor invokes getConfigForm without hass. The preview and
    // getStubConfig supply the connection for the destination choices.
    const targets = hass?.callWS ? (await getCatalog(hass).catch(() => null))?.targets || [] : [];
    const select = options => ({ select: { mode: "dropdown", options } });
    const font = (name, min, max) => ({
      name, default: DEFAULTS[name], selector: { number: { min, max, step: 1, mode: "box", unit_of_measurement: "px" } },
    });
    const translate = (key, localize) =>
      (typeof localize === "function" ? localize(path(key)) : hass?.localize?.(path(key))) || undefined;
    const options = {
      target_mode: ["preferred", "fixed"], station_display: STATION_DISPLAYS,
      power_position: POWER_POSITIONS, extra_position: EXTRA_POSITIONS,
    };
    const prefix = { target_mode: "mode", station_display: "station", power_position: "position", extra_position: "position" };
    const choice = name => ({ name, default: DEFAULTS[name], selector: select(options[name].map(value =>
      ({ value, label: translate(`${prefix[name]}_${value}`) || value }))) });
    return {
      schema: [
        choice("target_mode"),
        { name: "target", selector: targets.length
          ? { select: { mode: "dropdown", options: [
            { value: "", label: translate("mode_automatic") || "–" },
            ...targets.map(target => ({ value: target.id, label: target.name })),
          ] } } : { text: {} } },
        { name: "title", selector: { text: {} } },
        { name: "title_icon", default: ICON, selector: { icon: {} } },
        { name: "title_icon_color_rgb", selector: { color_rgb: {} } },
        choice("station_display"),
        font("station_font_size", 12, 24),
        choice("power_position"),
        choice("extra_position"),
        ...["logo_background", "show_target_name", "show_last_requested", "artwork_background", "collapsible", "start_collapsed"].map(name => ({
          name, default: DEFAULTS[name], selector: { boolean: {} },
        })),
      ],
      computeLabel: (field, localize) => {
        if (Object.hasOwn(prefix, field.name)) field.selector.select.options.forEach(option => {
          option.label = translate(`${prefix[field.name]}_${option.value}`, localize) || option.label;
        });
        if (field.name === "target" && field.selector?.select) {
          field.selector.select.options[0].label = translate("mode_automatic", localize) || "–";
        }
        return translate(`option_${field.name}`, localize);
      },
      computeHelper: (field, localize) => translate(`help_${field.name}`, localize),
    };
  }

  setConfig(config) {
    const previous = this.config;
    this.config = { ...DEFAULTS, ...config };
    if (previous.target !== this.config.target || previous.target_mode !== this.config.target_mode) {
      this.pending?.controller?.abort();
      this.selected = this.notice = null;
    }
    if (this.collapsed === undefined || previous.start_collapsed !== this.config.start_collapsed
        || previous.title !== this.config.title || previous.target !== this.config.target) this.restoreCollapse();
    this._render();
  }

  set preview(value) {
    this.isPreview = Boolean(value);
    this._render();
  }

  get collapseKey() {
    return `${ELEMENT}:${this._hass?.user?.id || ""}:${globalThis.location?.pathname || ""}:${this.config.title || ""}:${this.config.target || ""}:collapsed`;
  }

  restoreCollapse() {
    this.collapsed = Boolean(this.config.start_collapsed);
    try {
      const value = localStorage.getItem(this.collapseKey);
      if (this._hass && (value === "0" || value === "1")) this.collapsed = value === "1";
    } catch {
      // The card can also run without browser storage.
    }
  }

  set hass(hass) {
    const previous = this._hass;
    this._hass = this.constructor.editorHass = hass;
    const contextChanged = !previous || previous.connection !== hass.connection || previous.user?.id !== hass.user?.id;
    if (contextChanged) {
      this.pending?.controller?.abort();
      this.restoreCollapse();
      this.selected = this.pending = this.notice = null;
      this.catalog = EMPTY;
      this.loadError = "";
      if (this.isConnected) this.start();
    } else if (this.catalog.targets.some(target => {
      const online = available(hass.states?.[target.entity]);
      return available(previous.states?.[target.entity]) !== online ||
        (!online && powerState(previous, target.power_status) !== powerState(hass, target.power_status));
    })) {
      void this.load();
    }
    const target = this.target;
    const controlsChanged = !contextChanged && target && (
      powerState(previous, target.power_status) !== powerState(hass, target.power_status) ||
      Object.values(target.power || {}).some(entity =>
        controlAvailable(previous, entity) !== controlAvailable(hass, entity)) ||
      target.actions?.some(({ entity, kind }) => controlAvailable(previous, entity) !== controlAvailable(hass, entity) ||
        (kind === "toggle" && powerState(previous, entity) !== powerState(hass, entity))));
    if (haListManagerTvRemoteCardTextUpdateTranslations(this, hass)) {
      this._render();
      return;
    }
    if (controlsChanged) this.syncControls();
    this.syncArtwork();
  }

  t(key, values) { return haListManagerTvRemoteCardText(`tv_remote.${key}`, values, this._hass); }
  startupText(key, values) { return haListManagerTvRemoteCardText(`tv_guide.startup_${key}`, values, this._hass); }

  connectedCallback() {
    if (!this.frame) {
      this.shadowRoot.innerHTML = `<style>${STYLE}</style><ha-card>
        <img class="artwork" alt="" aria-hidden="true" referrerpolicy="no-referrer" hidden><div class="frame"></div></ha-card>`;
      this.frame = this.shadowRoot.querySelector(".frame");
      this.artwork = this.shadowRoot.querySelector(".artwork");
      const updateArtwork = visible => {
        this.artwork.hidden = !visible;
        this.frame.classList.toggle("has-artwork", visible);
      };
      this.artwork.addEventListener("load", () => updateArtwork(Boolean(this.artwork.naturalWidth)));
      this.artwork.addEventListener("error", () => updateArtwork(false));
    }
    if (this._hass) {
      this.start();
      haListManagerTvRemoteCardTextUpdateTranslations(this, this._hass);
    }
    this._render();
  }

  disconnectedCallback() {
    this.pending?.controller?.abort();
    this.stop();
    this.pending = this._nativeTranslationState = null;
    globalThis.HaListManagerFrontendRefresh?.detach(this);
  }

  stop() {
    this.subscriptionToken = this.loadToken = null;
    this.connection?.removeEventListener?.("ready", this.onReady);
    this.unsubscribe?.();
    this.unsubscribe = this.connection = null;
  }

  start() {
    this.stop();
    const token = this.subscriptionToken = {};
    const connection = this.connection = this._hass.connection;
    connection?.addEventListener?.("ready", this.onReady);
    globalThis.HaListManagerFrontendRefresh?.attach(this);
    void this.load();
    if (!connection?.subscribeMessage) return;
    Promise.resolve().then(() => this.subscriptionToken === token && connection.subscribeMessage(event => {
      if (this.subscriptionToken !== token || event?.data?.tv_guide_favorites) return;
      void this.load(event?.time_fired || Symbol());
    }, { type: `${API}/subscribe`, event_type: `${API}_tv_guide_changed` })).then(unsubscribe => {
      if (!unsubscribe) return;
      if (this.subscriptionToken === token) this.unsubscribe = unsubscribe;
      else unsubscribe();
    }).catch(() => {});
  }

  async load(revision) {
    if (!this.isConnected || !this._hass) return;
    const token = this.loadToken = {};
    try {
      const data = await getCatalog(this._hass, revision);
      if (this.loadToken !== token) return;
      if (this.pending?.controller && !data.targets.some(target => target.id === this.pending.target)) this.pending.controller.abort();
      this.catalog = data;
      this.loadError = "";
    } catch (error) {
      if (this.loadToken !== token) return;
      this.loadError = error?.message || this.t("load_failed");
    }
    this._render();
  }

  get target() {
    const { targets } = this.catalog;
    const pending = this.pending?.controller && targets.find(target => target.id === this.pending.target);
    if (pending) return pending;
    const named = targets.find(target => target.id === this.config.target)
      || targets.find(target => target.name === this.config.target);
    if (this.config.target_mode === "fixed") return named;
    return targets.find(target => target.id === this.selected)
      || named || targets.find(target => target.available) || targets[0];
  }

  getCardSize() {
    if (this.config.collapsible && this.collapsed) return 1;
    return 2 + Math.ceil((this.target?.stations.length || 0) / 4) * 2;
  }

  getGridOptions() { return { columns: 12, rows: "auto", min_columns: 6, min_rows: 1 }; }

  async handleClick(event) {
    const button = event.target.closest("button");
    if (!button || button.disabled || button.hidden) return;
    if (button.hasAttribute("data-collapse")) {
      this.pending?.controller?.abort();
      this.collapsed = !this.collapsed;
      try { if (!this.isPreview) localStorage.setItem(this.collapseKey, this.collapsed ? "1" : "0"); }
      catch {
        // Keep the new state for this view even without browser storage.
      }
      this._render();
      this.dispatchEvent(new Event("iron-resize", { bubbles: true, composed: true }));
      return;
    }
    if (button.hasAttribute("data-retry")) { void this.load(); return; }
    if (button.hasAttribute("data-startup-accept")) { this.pending?.accept?.(); return; }
    if (button.hasAttribute("data-startup-cancel")) { this.pending?.cancel?.(); return; }
    const target = this.target;
    if (!target || this.isPreview) return;
    const command = button.dataset.control;
    const key = Number(button.dataset.station);
    const station = !command && target.available && target.stations.includes(key) && this.catalog.stations[key];
    if (!command && !station) return;
    if (this.pending) {
      if (!station || !this.pending.replaceable || this.pending.target !== target.id ||
          (this.pending.feed === station.feed && this.pending.station === station.id)) return;
      this.pending.controller.abort();
    }
    const controller = station ? new AbortController() : null;
    const pending = this.pending = { target: target.id, feed: station?.feed, station: station?.id, command, controller };
    this.notice = { target: target.id, message: station ? this.t("sending", { name: station.name }) : this.t("control_sending") };
    this.syncControls();
    try {
      const request = {
        type: `${API}/tv_remote/${command ? "control" : "tune"}`, target_id: target.id,
        ...(command ? { command } : { feed_id: station.feed, station_id: station.id }),
        language: language(this._hass),
      };
      if (station) {
        const result = await globalThis.HaListManagerTvStartup(
          phase => this._hass.callWS({ ...request, startup: phase || "check" }),
          async ({ target_id, job_id }, cancel) => {
            try {
              return await this._hass.callWS({ type: `${API}/tv_guide/startup`, target_id, job_id, cancel, language: request.language });
            } catch (error) {
              if (this._hass.connection?.connected !== false && error?.code !== 3) throw error;
            }
          },
          (phase, { accept, cancel, seconds } = {}) => {
            pending.accept = accept;
            pending.cancel = accept ? () => controller.abort() : cancel;
            pending.replaceable = Boolean(cancel);
            pending.startup = Boolean(pending.cancel);
            this.notice = { target: target.id, message: pending.startup
              ? this.startupText(phase, { target: target.name, seconds }) : this.t("sending", { name: station.name }) };
            this.syncControls();
          }, controller.signal,
        );
        controller.signal.throwIfAborted();
        if (result?.action === "cancelled") {
          this.notice = { target: target.id, message: this.startupText("cancelled") };
          return;
        }
      } else await this._hass.callWS(request);
      if (this.pending !== pending) return;
      if (station) void this.load(Symbol());
      this.notice = { target: target.id, message: station ? this.t("sent", { name: station.name }) : this.t("control_sent") };
    } catch (error) {
      if (this.pending !== pending) return;
      if (controller?.signal.aborted) this.notice = { target: target.id, message: this.startupText("cancelled") };
      else {
        this.notice = { target: target.id, error: true, message: error?.message || this.t(command ? "control_failed" : "tune_failed") };
        void this.load();
      }
    } finally {
      if (this.pending === pending) {
        this.pending = null;
        if (this.target?.id === pending.target) this.syncControls();
        else this._render();
      }
    }
  }

  renderControls(target, t) {
    const button = (id, label, symbol, name = label) => `<button type="button" class="remote-control"
      data-control="${escape(id)}" aria-label="${name}" title="${name}">
      ${icon(symbol)}${label ? `<span>${label}</span>` : ""}</button>`;
    const power = Object.keys(target?.power || {}).map(command =>
      button(command, t("power_label_" + command), "mdi:power", t("power_" + command))).join("");
    const actions = (target?.actions || []).map(action => {
      const label = escape(action.name);
      const name = label || escape(this._hass.states?.[action.entity]?.attributes?.friendly_name ||
        haListManagerTvRemoteCardText(`tv_guide.extra_${action.kind}`, {}, this._hass));
      return button(action.id, label, action.icon || actionIcons[action.kind], name);
    }).join("");
    const position = EXTRA_POSITIONS.includes(this.config.extra_position) ? this.config.extra_position : DEFAULTS.extra_position;
    return {
      power: power ? `<div class="power-controls" role="group" aria-label="${t("power_controls")}">${power}</div>` : "",
      actions: actions ? `<div class="extra-controls${position.endsWith("_right") ? " align-right" : ""}" role="group" aria-label="${t("extra_controls")}">${actions}</div>` : "",
      bottom: position.startsWith("bottom_"),
    };
  }

  syncArtwork() {
    if (!this.artwork) return;
    const entity = this.target?.entity;
    const player = this.config.artwork_background === true && entity?.startsWith("media_player.")
      ? this._hass?.states?.[entity] : null;
    let source = "";
    if (player && !["off", "standby", "unknown", "unavailable"].includes(player.state)) {
      for (const picture of [player.attributes?.entity_picture_local, player.attributes?.entity_picture]) {
        if (typeof picture !== "string" || !picture.trim()) continue;
        try {
          const url = new URL(picture, document.baseURI);
          if (url.protocol === "https:" || url.protocol === "http:") {
            source = url.href;
            break;
          }
        } catch { /* Invalid artwork URLs use the normal card background. */ }
      }
    }
    if (source === (this.artwork.getAttribute("src") || "")) return;
    // Keep artwork changes independent of the controls and their layout.
    this.artwork.hidden = true;
    this.frame.classList.remove("has-artwork");
    if (source) this.artwork.src = source;
    else this.artwork.removeAttribute("src");
  }

  syncControls() {
    if (!this.frame) return;
    // Keep the touched and focused nodes mounted while commands and HA state updates arrive.
    const target = this.target;
    const focus = this.shadowRoot.activeElement;
    const keyboardFocus = focus?.matches(":focus-visible");
    const powerGroup = this.frame.querySelector(".power-controls");
    const state = powerState(this._hass, target?.power_status);
    const actions = new Map((target?.actions || []).map(action => [action.id, action]));
    powerGroup?.classList.toggle("is-on", state === "on");
    const setState = (button, attribute, value) => {
      if (value) button.setAttribute(attribute, value);
      else button.removeAttribute(attribute);
    };
    for (const button of this.frame.querySelectorAll("[data-station], [data-control]")) {
      const { control, station } = button.dataset;
      const row = this.catalog.stations[station];
      const action = actions.get(control);
      const selected = target?.last_requested;
      const requested = this.config.show_last_requested !== false && row &&
        selected?.feed === row.feed && selected?.station === row.id;
      if (row) {
        button.classList.toggle("requested", Boolean(requested));
        setState(button, "aria-description", requested ? this.t("last_requested") : "");
      }
      if (control === "on" || control === "off") button.hidden = state === control;
      const pressed = action?.kind === "toggle" ? powerState(this._hass, action.entity) : "";
      setState(button, "aria-pressed", pressed ? String(pressed === "on") : "");
      const usable = row ? target.available : controlAvailable(this._hass, action?.entity || target?.power?.[control]);
      button.disabled = this.isPreview || !usable;
      const pending = this.pending;
      const executing = pending?.target === target?.id &&
        (row ? pending.feed === row.feed && pending.station === row.id : pending.command === control);
      setState(button, "aria-busy", executing ? "true" : "");
      setState(button, "aria-disabled", pending && !(row && pending.replaceable && !executing) ? "true" : "");
    }
    if (keyboardFocus && focus.hidden) powerGroup?.querySelector("button:not([hidden]):enabled")?.focus({ preventScroll: true });
    const startup = this.frame.querySelector(".startup-actions");
    const starting = Boolean(startup && this.pending?.startup && this.pending.target === target?.id);
    const status = this.notice?.target === target?.id ? this.notice : null;
    const feedback = this.frame.querySelector(".feedback");
    if (feedback) {
      const message = starting ? "" : status?.message || "";
      if (feedback.textContent !== message) feedback.textContent = message;
      feedback.classList.toggle("error", Boolean(status?.error));
    }
    if (startup) {
      startup.hidden = !starting;
      const progress = startup.querySelector("[role=status]");
      if (progress.textContent !== (status?.message || "")) progress.textContent = status?.message || "";
      progress.classList.toggle("error", Boolean(this.pending?.accept));
      startup.querySelector("[data-startup-accept]").hidden = !this.pending?.accept;
    }
    const warning = this.frame.querySelector(".message");
    if (warning) {
      const key = this.catalog === EMPTY ? "loading" : !target
        ? this.config.target_mode === "fixed" ? "fixed_missing" : "no_targets"
        : !target.available ? "target_unavailable" : !target.stations.length ? "no_mappings" : "";
      const message = this.loadError || (key ? this.t(key) : "");
      warning.hidden = !message;
      warning.querySelector("span").textContent = message;
      warning.querySelector("button").hidden = !this.loadError && target?.available !== false;
    }
  }

  _render() {
    if (!this.frame || !this._hass) return;
    const t = (key, values) => escape(this.t(key, values));
    const { config, catalog } = this;
    const target = this.target;
    const collapsed = config.collapsible && this.collapsed;
    const title = escape(config.title || this.t("title") || "TV Remote");
    const color = config.title_icon_color_rgb;
    this.style.setProperty("--remote-icon-color", Array.isArray(color) && color.length === 3 && color.every(channel =>
      typeof channel === "number" && Number.isFinite(channel)) ? `rgb(${color.map(channel => number(channel, 0, 0, 255)).join(",")})` : "var(--primary-color)");
    this.style.setProperty("--remote-station-size", `${number(config.station_font_size, 14, 12, 24)}px`);
    const focus = this.shadowRoot.activeElement;
    const focusStation = focus?.dataset.station;
    const stations = (target?.stations || []).map(key => [key, catalog.stations[key]]).filter(([, row]) => row);
    const names = new Map();
    for (const [, row] of stations) {
      const key = channelName(row.name);
      names.set(key, (names.get(key) || 0) + 1);
    }
    const showTarget = config.show_target_name !== false && target;
    const canChooseTarget = !collapsed && target && config.target_mode !== "fixed" && catalog.targets.length > 1;
    const targetControl = canChooseTarget ? `<select data-target aria-label="${t("target_label")}">${catalog.targets.map(item =>
      `<option value="${escape(item.id)}" ${item.id === target.id ? "selected" : ""}>${escape(item.name)}</option>`).join("")}</select>` : "";
    const inlineChooser = showTarget && canChooseTarget;
    const heading = `<span class="title-text">${title}</span>${showTarget && !inlineChooser
      ? `<span class="target-name">${escape(target.name)}</span>` : ""}`;
    const controls = collapsed ? {} : this.renderControls(target, t);
    const bodyPower = config.power_position === "top_left" ? controls.power || "" : "";
    const topActions = controls.bottom ? "" : controls.actions || "";
    const bottomActions = controls.bottom ? controls.actions || "" : "";
    const markup = `<header class="card-header">
      <span class="title-icon">${icon(config.title_icon || ICON)}</span>
      <div class="title-copy">
        ${config.collapsible ? `<button type="button" class="heading" data-collapse aria-expanded="${!collapsed}" aria-controls="remote-body">${heading}</button>`
          : `<h2 class="heading">${heading}</h2>`}
        ${inlineChooser ? `<div class="target-inline">${targetControl}</div>` : ""}
      </div>
      ${config.power_position === "top_left" ? "" : controls.power || ""}
    </header><div class="body" id="remote-body" ${collapsed ? "hidden" : ""}>${collapsed ? "" : `
      ${canChooseTarget && !showTarget ? `<label class="target-controls">${t("target_label")}${targetControl}</label>` : ""}
      ${bodyPower || topActions ? `<div class="controls-row top-controls">${bodyPower}${topActions}</div>` : ""}
      <div class="startup-actions" hidden>
        <p class="startup-progress" role="status"></p>
        <div class="controls-row">
          <button type="button" class="remote-control" data-startup-accept>${escape(this.startupText("accept"))}</button>
          <button type="button" class="remote-control" data-startup-cancel>${escape(this.startupText("cancel"))}</button>
        </div>
      </div>
      ${stations.length ? `<div class="stations">${stations.map(([key, row]) => {
        const showLogo = row.logo && config.station_display !== "name";
        const showName = config.station_display !== "logo" || !showLogo;
        const showSource = names.get(channelName(row.name)) > 1;
        const label = escape(showSource ? `${row.name} · ${row.source}` : row.name);
        return `<button type="button" class="station" data-station="${key}" aria-label="${label}" ${showName ? "" : `title="${label}"`}>
          ${showLogo ? `<span class="logo${config.logo_background ? " logo-background" : ""}">
            <img data-logo src="${escape(row.logo)}" alt="" loading="lazy" referrerpolicy="no-referrer"></span>` : ""}
          <span class="station-name" ${showName ? "" : "hidden"}>${escape(row.name)}</span>
          ${showSource ? `<small ${showName ? "" : "hidden"}>${escape(row.source)}</small>` : ""}</button>`;
      }).join("")}</div>` : ""}
      ${bottomActions ? `<div class="controls-row bottom-controls">${bottomActions}</div>` : ""}
      <p class="message" role="status"><span></span> <button type="button" data-retry>${t("retry")}</button></p>
      <p class="feedback" role="status" aria-live="polite"></p>`}</div>`;
    const changed = markup !== this.markup;
    if (changed) {
      this.markup = markup;
      this.frame.innerHTML = markup;
    }
    this.syncControls();
    this.syncArtwork();
    if (!changed) return;
    if (focus?.hasAttribute("data-collapse")) this.frame.querySelector("[data-collapse]")?.focus({ preventScroll: true });
    else if (focus?.hasAttribute("data-target")) this.frame.querySelector("[data-target]")?.focus({ preventScroll: true });
    else if (focusStation !== undefined) this.frame.querySelector(`[data-station="${Number(focusStation)}"]`)?.focus({ preventScroll: true });
    else if (focus?.dataset.control) {
      const buttons = [...this.frame.querySelectorAll("[data-control]")];
      const next = buttons.find(button => button.dataset.control === focus.dataset.control && !button.hidden)
        || this.frame.querySelector(".power-controls button:not([hidden]):enabled");
      next?.focus({ preventScroll: true });
    }
  }
}

const STYLE = `
  :host{display:block;min-width:0}
  ha-card{display:block;container-type:inline-size;overflow:hidden;position:relative}
  .frame{position:relative}
  .artwork{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:.24;pointer-events:none}
  .has-artwork{
    --remote-control-surface:color-mix(in srgb,var(--card-background-color) 76%,transparent);
    --remote-station-surface:color-mix(in srgb,var(--ha-card-background,var(--card-background-color)) 76%,transparent)
  }
  .card-header{display:flex;align-items:center;gap:8px;height:74px;padding:12px 14px;box-sizing:border-box}
  button,select{font:inherit;color:inherit}
  button{touch-action:manipulation;-webkit-tap-highlight-color:transparent}
  .title-icon{display:grid;place-items:center;width:35px;height:35px;box-sizing:border-box;padding:5px;border-radius:50%;
    color:var(--remote-icon-color,var(--primary-color));flex:0 0 35px}
  .title-icon ha-icon{--mdc-icon-size:25px}
  .title-copy{display:grid;flex:1;min-width:0}
  .heading{display:flex;flex-direction:column;justify-content:center;gap:3px;width:100%;min-width:0;min-height:42px;
    margin:0;padding:0;border:0;border-radius:12px;background:none;text-align:start;
    font-family:var(--paper-font-body1_-_font-family,inherit);font-size:24px;font-weight:400;line-height:1.25}
  button.heading{cursor:pointer}
  .title-copy:has(.target-inline) .heading{min-height:0}
  .title-text,.target-name{display:block;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .target-name,.target-inline select{color:var(--secondary-text-color);font-size:13px;font-weight:400;line-height:18px}
  .target-inline{min-width:0;height:20px}
  select{box-sizing:border-box;max-width:100%;min-width:0;white-space:nowrap;text-overflow:ellipsis}
  .target-inline select{height:20px;padding:0;border:0;background:transparent}
  .target-controls{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px;color:var(--secondary-text-color);font-size:14px}
  .target-controls select{min-height:40px;padding:4px 8px;border:1px solid var(--divider-color);
    border-radius:8px;background:var(--card-background-color);color:var(--primary-text-color)}
  button.heading:focus-visible{outline:2px solid var(--remote-icon-color,var(--primary-color));outline-offset:2px}
  @media (hover:hover) and (pointer:fine){button.heading:hover{background:color-mix(in srgb,var(--remote-icon-color,var(--primary-color)) 12%,transparent)}}
  @container (max-width:600px){.card-header{padding-inline:12px}.heading{font-size:21px}}
  .body{border-top:1px solid var(--divider-color);padding:12px 14px}
  .power-controls,.extra-controls,.controls-row{display:flex;align-items:center;gap:6px}
  .controls-row{flex-wrap:wrap}
  .top-controls{margin-bottom:10px}
  .bottom-controls{margin-top:10px}
  .extra-controls{flex:1 1 0;flex-wrap:wrap;min-width:min(100%,80px)}
  .extra-controls.align-right{justify-content:flex-end}
  .remote-control{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:40px;min-height:40px;
    padding:4px 9px;border:1px solid var(--divider-color);border-radius:10px;background:var(--remote-control-surface,var(--card-background-color));
    font-size:14px;cursor:pointer;max-width:100%;overflow-wrap:anywhere;text-align:start}
  .power-controls .remote-control{padding:4px 10px;border-radius:999px;font-weight:600;white-space:nowrap;gap:4px}
  .power-controls.is-on .remote-control:not(:disabled){color:var(--primary-color);border-color:currentColor;
    background:color-mix(in srgb,var(--primary-color) 12%,var(--card-background-color))}
  .power-controls .remote-control ha-icon{--mdc-icon-size:16px}
  @container (max-width:280px){.power-controls .remote-control{padding-inline:7px}.power-controls .remote-control ha-icon{display:none}}
  .remote-control ha-icon{--mdc-icon-size:20px;flex:none}
  .remote-control[aria-pressed=true]{
    border-color:var(--primary-color);background:color-mix(in srgb,var(--primary-color) 12%,var(--card-background-color))}
  .remote-control[aria-busy=true]{border-style:dashed}
  [data-startup-accept]{border-color:var(--primary-color);background:color-mix(in srgb,var(--primary-color) 32%,var(--card-background-color))}
  .startup-progress.error{color:var(--error-color,#db4437)}
  @media (hover:hover) and (pointer:fine){.remote-control:hover:not(:disabled){
    box-shadow:inset 0 0 0 2px color-mix(in srgb,var(--primary-text-color,currentColor) 24%,transparent)}}
  .remote-control:disabled{opacity:.52;cursor:default}
  .remote-control[aria-disabled=true]:not(:disabled){cursor:wait}
  .stations{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,94px),1fr));gap:8px}
  @container (min-width:720px){.stations{grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:10px}}
  .station{display:flex;flex-direction:column;justify-content:center;align-items:center;gap:6px;min-width:0;min-height:78px;
    padding:9px 5px;border:1px solid var(--divider-color);border-radius:10px;background:var(--remote-station-surface,var(--ha-card-background,var(--card-background-color)));cursor:pointer}
  .station.requested{border-color:var(--primary-color);background:color-mix(in srgb,var(--primary-color) 12%,var(--card-background-color))}
  .station:focus-visible{outline:2px solid var(--primary-color);outline-offset:2px}
  @media (hover:hover) and (pointer:fine){.station:hover:not(:disabled){
    box-shadow:inset 0 0 0 2px color-mix(in srgb,var(--primary-text-color,currentColor) 24%,transparent)}}
  .station:disabled{opacity:.52;cursor:default}
  .station[aria-disabled=true]{cursor:wait}
  .station[aria-busy=true]{border-color:var(--primary-color)}
  .logo{position:relative;display:block;flex:0 0 34px;width:min(72px,100%);overflow:hidden}
  .logo img{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:contain}
  .logo-background{border-radius:5px;background:color-mix(in srgb,white 25%,var(--ha-card-background,var(--card-background-color,#222)))}
  .logo-background img{box-sizing:border-box;padding:3px}
  [hidden]{display:none!important}
  .station-name{font-size:var(--remote-station-size,14px);line-height:1.2;font-weight:600;overflow-wrap:anywhere}
  .station small,.message,.feedback{color:var(--secondary-text-color)}
  .station small{overflow-wrap:anywhere}
  .message,.feedback{margin:0;font-size:14px;overflow-wrap:anywhere}
  .stations ~ .message,.feedback:not(:empty){margin-top:8px}
  .message button{min-height:40px;border:0;background:none;color:var(--primary-color);cursor:pointer}
  .feedback.error{color:var(--error-color,#db4437)}
`;

if (!customElements.get(ELEMENT)) customElements.define(ELEMENT, HaListManagerTvRemoteCard);
window.customCards ||= [];
if (!window.customCards.some(card => card.type === ELEMENT)) {
  window.customCards.push({ type: ELEMENT, name: "HA List Manager · TV Remote", preview: true });
}
