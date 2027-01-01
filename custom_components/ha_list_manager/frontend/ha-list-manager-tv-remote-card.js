import "./ha-list-manager-watchlist-streaming.js";
import "./ha-list-manager-frontend-refresh.js";
import "./ha-list-manager-tv-card-group.js";
import "./ha-list-manager-tv-startup.js";
import "./ha-list-manager-card-viewport.js";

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

const tvCardGroup = globalThis.HaListManagerTvCardGroup;
const ELEMENT = "ha-list-manager-tv-remote-card";
const API = "ha_list_manager";
const ICON = "mdi:remote-tv";
const DEFAULTS = { title_icon: ICON, target_mode: "preferred", collapsible: true, start_collapsed: false,
  show_target_name: true, station_font_size: 14, station_display: "logo_name", logo_background: false,
  show_last_requested: true, power_position: "header", extra_position: "top_left", artwork_background: false, show_dpad: true, show_media_control: false, show_watchlist: true, show_expand: true, icon_expand: true, watchlist_mode: "large",
  show_watchlist_link_button: false, show_tv_guide_link_button: false, show_apps: true, app_display: "inline", show_keyboard: false };
const STATION_DISPLAYS = ["logo_name", "logo", "name"];
const APP_DISPLAYS = ["inline", "icon", "large_icon", "stacked"];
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
    this.onReady = () => { this.closeKeyboard(); void this.load(); };
    this.onFullscreenChange = () => {
      if (this.nativeFullscreen && !this.ownsFullscreen()) void this.setFullscreen(false);
    };
    this.onViewportEscape = event => {
      if (event.key !== "Escape" || (!this.fullscreen && !this.large) || this.nativeFullscreen
          || this.shadowRoot.querySelector("dialog[open]")) return;
      event.preventDefault();
      if (this.fullscreen) void this.setFullscreen(false);
      else this.setLarge(false);
    };
    this.onLargeResize = () => this.updateLargeBounds();
    this.shadowRoot.addEventListener("click", event => this.handleClick(event));
    this.shadowRoot.addEventListener("input", event => {
      if (!event.target.matches("[data-keyboard-input]") || !this.keyboard) return;
      this.keyboard.text = event.target.value;
      this.keyboard.edited = true;
      this.keyboard.pending = true;
      this.queueKeyboard();
      this.syncKeyboard();
    });
    this.shadowRoot.addEventListener("keydown", event => {
      if (event.isComposing || !event.target.matches("[data-keyboard-input]")) return;
      if (event.key === "Enter") {
        event.preventDefault();
        void this.sendKeyboard(false);
      }
    });
    this.shadowRoot.addEventListener("change", event => {
      if (!event.target.matches("[data-target]")) return;
      this.pending?.controller?.abort();
      this.selected = event.target.value;
      this.notice = null;
      this._render();
    });
    this.shadowRoot.addEventListener("error", event => {
      if (event.target.matches("img[data-app-logo]")) {
        const { fallbackLogo } = event.target.dataset;
        if (fallbackLogo) {
          delete event.target.dataset.fallbackLogo;
          event.target.src = fallbackLogo;
          return;
        }
        event.target.hidden = true;
        event.target.nextElementSibling.hidden = false;
        return;
      }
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
      target_mode: ["preferred", "fixed"], station_display: STATION_DISPLAYS, app_display: APP_DISPLAYS,
      power_position: POWER_POSITIONS, extra_position: EXTRA_POSITIONS,
      watchlist_mode: ["large", "fullscreen", "auto"], tv_guide_mode: ["large", "fullscreen", "auto"],
    };
    const prefix = { target_mode: "mode", station_display: "station", app_display: "app_display", power_position: "position",
      extra_position: "position", watchlist_mode: "watchlist_mode", tv_guide_mode: "watchlist_mode" };
    const choice = (name, defaultValue = DEFAULTS[name]) => ({ name, default: defaultValue, selector: select(options[name].map(value =>
      ({ value, label: translate(`${prefix[name]}_${value}`) || value }))) });
    const toggles = (...names) => names.map(name => ({
      name, default: DEFAULTS[name], selector: { boolean: {} },
    }));
    return {
      schema: [
        choice("target_mode"),
        { name: "target", selector: targets.length
          ? { select: { mode: "dropdown", options: [
            { value: "", label: translate("mode_automatic") || "–" },
            ...targets.map(target => ({ value: target.id, label: target.name })),
          ] } } : { text: {} } },
        ...toggles("show_target_name"),
        { name: "appearance", type: "expandable", flatten: true, expanded: false, icon: "mdi:palette-outline", schema: [
          { name: "title", selector: { text: {} } },
          { name: "title_icon", default: ICON, selector: { icon: {} } },
          { name: "title_icon_color_rgb", selector: { color_rgb: {} } },
          choice("station_display"),
          font("station_font_size", 12, 24),
          ...toggles("logo_background", "show_last_requested", "artwork_background", "icon_expand", "show_expand", "collapsible", "start_collapsed"),
        ] },
        { name: "controls", type: "expandable", flatten: true, expanded: false, icon: "mdi:remote", schema: [
          ...toggles("show_dpad", "show_keyboard", "show_media_control", "show_watchlist"),
          ...toggles("show_apps"),
          choice("app_display"),
          choice("power_position"),
          choice("extra_position"),
        ] },
        tvCardGroup.fields([
          { name: "watchlist_link", type: "constant" },
          { name: "watchlist_path", selector: { navigation: {} } },
          { name: "watchlist_id", selector: { text: {} } },
          choice("watchlist_mode"),
          ...toggles("show_watchlist_link_button"),
          { name: "tv_guide_link", type: "constant" },
          { name: "tv_guide_path", selector: { navigation: {} } },
          { name: "tv_guide_id", selector: { text: {} } },
          choice("tv_guide_mode", "large"),
          ...toggles("show_tv_guide_link_button"),
        ]),
      ],
      computeLabel: (field, localize) => {
        if (Object.hasOwn(prefix, field.name)) field.selector.select.options.forEach(option => {
          option.label = translate(`${prefix[field.name]}_${option.value}`, localize) || option.label;
        });
        if (field.name === "target" && field.selector?.select) {
          field.selector.select.options[0].label = translate("mode_automatic", localize) || "–";
        }
        return tvCardGroup.formText(field, localize, hass, "option") || translate(`option_${field.name}`, localize);
      },
      computeHelper: (field, localize) => field.type === "expandable" ? undefined :
        tvCardGroup.formText(field, localize, hass, "help") || translate(`help_${field.name}`, localize),
    };
  }

  setConfig(config) {
    const previous = this.config;
    this.config = { ...DEFAULTS, ...config };
    tvCardGroup.update(this);
    if (this.fullscreen && this.config.show_expand === false) void this.setFullscreen(false);
    if (this.large && this.config.icon_expand === false) this.setLarge(false);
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
    tvCardGroup.update(this);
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
      this.closeKeyboard();
      this.pending?.controller?.abort();
      this.restoreCollapse();
      this.selected = this.pending = this.notice = null;
      this.catalog = EMPTY;
      this.mediaControl = null;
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
    this.syncMediaControl();
    this.syncKeyboard();
  }

  t(key, values) { return haListManagerTvRemoteCardText(`tv_remote.${key}`, values, this._hass); }
  startupText(key, values) { return haListManagerTvRemoteCardText(`tv_guide.startup_${key}`, values, this._hass); }

  get connectedWhileHidden() { return tvCardGroup.hidesInDashboard(this); }

  connectedCallback() {
    tvCardGroup.update(this);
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
    let parent = this.parentNode;
    while (parent && parent.localName !== "hui-panel-view") parent = parent.parentNode || parent.host;
    if (parent) {
      this.panelObserver = new ResizeObserver(([entry]) => {
        const wide = entry.contentRect.width > 500;
        if (this.hasAttribute("data-wide-panel") === wide) return;
        this.toggleAttribute("data-wide-panel", wide);
        this._render();
      });
      this.panelObserver.observe(this.shadowRoot.querySelector("ha-card"));
    }
    if (this._hass) {
      this.start();
      haListManagerTvRemoteCardTextUpdateTranslations(this, this._hass);
    }
    document.addEventListener("fullscreenchange", this.onFullscreenChange);
    document.addEventListener("keydown", this.onViewportEscape);
    this._render();
  }

  disconnectedCallback() {
    this.closeKeyboard();
    tvCardGroup.disconnect(this);
    this.panelObserver?.disconnect();
    this.panelObserver = null;
    this.removeAttribute("data-wide-panel");
    document.removeEventListener("fullscreenchange", this.onFullscreenChange);
    document.removeEventListener("keydown", this.onViewportEscape);
    for (const dialog of this.shadowRoot.querySelectorAll("dialog[open]")) dialog.close();
    this.setLarge(false, false);
    void this.setFullscreen(false, false);
    this.pending?.controller?.abort();
    this.stop();
    this.pending = this._nativeTranslationState = this.mediaControl = null;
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

  mediaSearchTarget() {
    const target = this.target;
    if (!target) return {};
    const player = this._hass.states?.[target.entity];
    const stations = [...target.stations.map(key => this.catalog.stations[key]), ...(target.station_aliases || [])];
    return {
      player: target.entity,
      remoteTarget: target,
      canPlayTitles: target.entity.startsWith("media_player.") && Boolean(Number(player?.attributes?.supported_features) & 512),
      canTune: station => target.available && stations.some(row => row?.feed === station.feed && row.id === station.id),
    };
  }

  cardLinks() {
    const streaming = globalThis.HaListManagerWatchlistStreaming;
    const currentMode = this.fullscreen || this.ownsFullscreen() ? "fullscreen" : this.large ? "large" : "normal";
    const linkMode = mode => mode === "auto" ? currentMode : mode === "fullscreen" ? "fullscreen" : "large";
    const watchlistUrl = streaming.watchlistHref(this.config.watchlist_path, this.config.watchlist_id, linkMode(this.config.watchlist_mode));
    const guideUrl = streaming.guideHref(this.config.tv_guide_path, this.config.tv_guide_id, linkMode(this.config.tv_guide_mode));
    const onThisView = url => url && new URL(url, location.origin).pathname === location.pathname;
    const watchlistShortcut = !watchlistUrl || onThisView(watchlistUrl) ? tvCardGroup.cardShortcut(this, "watchlist") : null;
    const guideShortcut = onThisView(guideUrl) ? tvCardGroup.cardShortcut(this, "guide") : null;
    return {
      watchlistUrl: watchlistShortcut ? "" : watchlistUrl,
      openWatchlist: watchlistShortcut?.open,
      watchlistConfigured: Boolean(watchlistUrl),
      guideUrl: guideShortcut ? "" : guideUrl,
      openGuide: guideShortcut?.open,
    };
  }

  async beforeCardOpen() {
    this.closeKeyboard();
    await this.setFullscreen(false);
    this.setLarge(false);
  }

  mediaSearchOptions() {
    return { ...this.mediaSearchTarget(), ...this.cardLinks(), beforeCardOpen: () => this.beforeCardOpen() };
  }

  renderDirectLinks() {
    const { show_watchlist_link_button: watchlist, show_tv_guide_link_button: guide } = this.config;
    if (!watchlist && !guide) return "";
    const { watchlistUrl, guideUrl, openWatchlist, openGuide, watchlistConfigured } = this.cardLinks();
    const link = (href, open, key, glyph) => {
      if (!href && !open) return "";
      const label = escape(haListManagerTvRemoteCardText(`streaming.${key}`, {}, this._hass));
      const content = `aria-label="${label}" title="${label}">${icon(glyph)}`;
      if (open) return `<button type="button" class="remote-control" data-remote-group-link="${key}"
        ${this.isPreview ? "disabled" : ""} ${content}</button>`;
      const action = this.isPreview ? 'aria-disabled="true"' : `href="${escape(href)}"`;
      return `<a class="remote-control" data-remote-direct-link ${action} ${content}</a>`;
    };
    const buttons = (watchlist && watchlistConfigured ? link(watchlistUrl, openWatchlist, "open_watchlist", "mdi:filmstrip-box-multiple") : "")
      + (guide ? link(guideUrl, openGuide, "open_tv_guide", "mdi:television-guide") : "");
    return buttons ? `<div class="remote-direct-links">${buttons}</div>` : "";
  }

  ownsFullscreen() {
    return document.fullscreenElement === this || this.getRootNode()?.fullscreenElement === this;
  }

  async setFullscreen(active, render = true, { grouped = false } = {}) {
    if (!grouped) {
      const transition = tvCardGroup.fullscreen(this, active, { render });
      if (transition) return transition;
    }
    if (Boolean(this.fullscreen) === active) return;
    const run = this.fullscreenRun = (this.fullscreenRun || 0) + 1;
    const { captureScroll, restoreScroll } = globalThis.HaListManagerCardViewport;
    const positions = this.fullscreenScroll;
    this.fullscreenScroll = active ? captureScroll(this) : null;
    this.fullscreen = active;
    this.toggleAttribute("data-fullscreen", active);
    tvCardGroup.syncVisibility(this);
    if (render) this._render();
    if (active && !grouped && this.requestFullscreen) {
      let opening;
      try {
        opening = this.fullscreenOpening = this.requestFullscreen();
        await opening;
        if (this.isConnected && run === this.fullscreenRun) this.nativeFullscreen = this.ownsFullscreen();
      } catch { /* The fixed card can fill the viewport without native fullscreen. */ }
      finally {
        if (this.fullscreenOpening === opening) this.fullscreenOpening = null;
      }
    } else if (!active) {
      this.nativeFullscreen = false;
      if (this.fullscreenOpening) await this.fullscreenOpening.catch(() => {});
      if (run !== this.fullscreenRun) return;
      if (this.ownsFullscreen()) await document.exitFullscreen().catch(() => {});
      if (render && this.isConnected && run === this.fullscreenRun) restoreScroll(positions);
    }
  }

  updateLargeBounds() {
    const { largeBounds } = globalThis.HaListManagerCardViewport;
    for (const [side, value] of Object.entries(largeBounds(this.largeView))) {
      this.style.setProperty(`--remote-large-${side}`, `${value}px`);
    }
  }

  setLarge(active, render = true) {
    if (Boolean(this.large) === active) return;
    const { captureScroll, restoreScroll, largeView } = globalThis.HaListManagerCardViewport;
    if (active) {
      this.largeScroll = captureScroll(this);
      this.largeView = largeView(this);
      if (typeof ResizeObserver !== "undefined") {
        this.largeObserver = new ResizeObserver(this.onLargeResize);
        for (const element of Object.values(this.largeView)) {
          if (element) this.largeObserver.observe(element);
        }
      }
      window.addEventListener("resize", this.onLargeResize);
      window.visualViewport?.addEventListener("resize", this.onLargeResize);
      document.addEventListener("transitionend", this.onLargeResize, true);
      this.updateLargeBounds();
    } else {
      this.largeObserver?.disconnect();
      this.largeObserver = this.largeView = null;
      window.removeEventListener("resize", this.onLargeResize);
      window.visualViewport?.removeEventListener("resize", this.onLargeResize);
      document.removeEventListener("transitionend", this.onLargeResize, true);
    }
    this.large = active;
    this.toggleAttribute("data-large", active);
    tvCardGroup.syncVisibility(this);
    if (render) this._render();
    if (!active) {
      if (render) restoreScroll(this.largeScroll);
      this.largeScroll = null;
    }
  }

  getCardSize() {
    if (this.config.collapsible && this.collapsed && !this.fullscreen && !this.large) return 1;
    const target = this.target;
    return 2 + (this.config.show_dpad !== false && target?.navigation != null ? 3 : 0)
      + Math.ceil((target?.stations.length || 0) / 4) * 2;
  }

  getGridOptions() { return { columns: 12, rows: "auto", min_columns: 6, min_rows: 1 }; }

  async handleClick(event) {
    if (tvCardGroup.handleClick(this, event)) return;
    const directLink = event.target.closest("a[data-remote-direct-link][href]");
    if (directLink) {
      globalThis.HaListManagerWatchlistStreaming.followCardLink(event, directLink.href, () => this.beforeCardOpen());
      return;
    }
    const button = event.target.closest("button");
    if (!button || button.disabled || button.hidden) return;
    if (button.dataset.remoteGroupLink && !this.isPreview) {
      const { openWatchlist, openGuide } = this.cardLinks();
      const open = button.dataset.remoteGroupLink === "open_watchlist" ? openWatchlist : openGuide;
      await open?.();
      return;
    }
    if (button.hasAttribute("data-fullscreen-toggle")) {
      if ((this.config.show_expand !== false || this.fullscreen) && !this.isPreview) await this.setFullscreen(!this.fullscreen);
      return;
    }
    if (button.hasAttribute("data-large-toggle")) {
      if ((this.config.icon_expand !== false || this.large) && !this.isPreview) {
        const wasLarge = Boolean(this.large);
        if (this.fullscreen) await this.setFullscreen(false);
        if (this.isConnected && !this.fullscreen) this.setLarge(!wasLarge);
      }
      return;
    }
    if (button.hasAttribute("data-media-control-toggle")) {
      this.mediaControlExpanded = !this.mediaControlExpanded;
      this._render();
      return;
    }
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
    if (button.hasAttribute("data-keyboard-toggle")) {
      if (this.keyboard) this.closeKeyboard();
      else if (target.keyboard) {
        this.keyboard = { target: target.id, player: target.keyboard.player, text: "" };
      }
      this._render();
      this.frame.querySelector("[data-keyboard-input]")?.focus({ preventScroll: true });
      return;
    }
    if (button.hasAttribute("data-keyboard-send")) {
      await this.sendKeyboard(false);
      return;
    }
    if (button.hasAttribute("data-remote-streaming")) {
      globalThis.HaListManagerWatchlistStreaming.openDialog(this.shadowRoot, this._hass, this.mediaSearchOptions());
      return;
    }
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
      ${symbol ? icon(symbol) : ""}${label ? `<span>${label}</span>` : ""}</button>`;
    const power = Object.keys(target?.power || {}).map(command =>
      button(command, t("power_label_" + command), "mdi:power", t("power_" + command))).join("");
    const actions = (target?.actions || []).map(action => {
      const label = escape(action.name);
      const name = label || escape(this._hass.states?.[action.entity]?.attributes?.friendly_name ||
        haListManagerTvRemoteCardText(`tv_guide.extra_${action.kind}`, {}, this._hass));
      return button(action.id, label, action.icon || actionIcons[action.kind], name);
    }).join("");
    const keyboardButton = this.config.show_keyboard && target?.keyboard
      ? `<button type="button" class="remote-control" data-keyboard-toggle aria-expanded="${Boolean(this.keyboard)}"
        aria-label="${t("keyboard")}" title="${t("keyboard")}" ${this.isPreview ? "disabled" : ""}>${icon("mdi:keyboard-outline")}</button>` : "";
    const navigation = this.config.show_dpad !== false && target?.navigation != null
      ? `<div class="remote-navigation"><div class="dpad" role="group" aria-label="${t("dpad")}">${Object.entries({
          up: "mdi:chevron-up", left: "mdi:chevron-left", select: null,
          right: "mdi:chevron-right", down: "mdi:chevron-down",
        }).map(([direction, symbol]) => {
          const label = t(`dpad_${direction}`);
          return button(`navigate_${direction}`, direction === "select" ? label : "", symbol, label);
        }).join("")}${keyboardButton}</div>${keyboardButton ? this.renderKeyboard(t) : ""}</div>` : "";
    const position = EXTRA_POSITIONS.includes(this.config.extra_position) ? this.config.extra_position : DEFAULTS.extra_position;
    return {
      power: power ? `<div class="power-controls" role="group" aria-label="${t("power_controls")}">${power}</div>` : "",
      actions: actions ? `<div class="extra-controls${position.endsWith("_right") ? " align-right" : ""}" role="group" aria-label="${t("extra_controls")}">${actions}</div>` : "",
      bottom: position.startsWith("bottom_"),
      navigation,
    };
  }

  renderKeyboard(t) {
    if (!this.keyboard) return "";
    return `<div class="remote-keyboard">
      <div class="keyboard-entry">
        <input type="text" data-keyboard-input maxlength="250" autocomplete="off" aria-label="${t("keyboard_text")}"
          placeholder="${t("keyboard_text")}" value="${escape(this.keyboard.text)}">
        <button type="button" class="remote-control" data-keyboard-send hidden>${t("keyboard_send")}</button>
      </div><p data-keyboard-status role="status"></p>
    </div>`;
  }

  keyboardFocus() {
    return this._hass?.states?.[this.target?.keyboard?.focus]?.state;
  }

  cancelKeyboardTimer() {
    if (this.keyboardTimer != null) clearTimeout(this.keyboardTimer);
    this.keyboardTimer = null;
  }

  closeKeyboard() {
    this.cancelKeyboardTimer();
    this.keyboard = null;
  }

  queueKeyboard() {
    this.cancelKeyboardTimer();
    const draft = this.keyboard;
    if (!draft?.pending || draft.liveFailed || this.keyboardFocus() !== "on") return;
    this.keyboardTimer = setTimeout(() => {
      this.keyboardTimer = null;
      if (this.keyboard === draft) void this.sendKeyboard(true);
    }, 250);
  }

  async sendKeyboard(live) {
    const draft = this.keyboard;
    const target = this.target;
    const focus = this.keyboardFocus();
    if (!draft?.edited || this.keyboardSending || !this.isConnected || this.isPreview
        || this._hass.connection?.connected === false || draft.target !== target?.id
        || draft.player !== target.keyboard?.player || focus === "off"
        || (live && (!draft.pending || draft.liveFailed || focus !== "on"))) return;
    this.cancelKeyboardTimer();
    draft.pending = false;
    draft.error = false;
    this.keyboardSending = true;
    this.syncKeyboard();
    try {
      await this._hass.callWS({ type: `${API}/watchlist/streaming/keyboard`, player: draft.player,
        text: draft.text, require_focus: live });
    } catch {
      draft.error = true;
      if (live) draft.liveFailed = true;
    } finally {
      this.keyboardSending = false;
      if (this.keyboard === draft) this.syncKeyboard();
      this.queueKeyboard();
    }
  }

  syncKeyboard() {
    const focus = this.keyboardFocus();
    const connected = this._hass?.connection?.connected !== false;
    const ready = focus === "on" && connected;
    const inactive = Boolean(this.keyboard) && focus === "off" && connected;
    const toggle = this.frame?.querySelector("[data-keyboard-toggle]");
    if (toggle) {
      toggle.toggleAttribute("data-keyboard-ready", ready);
      toggle.toggleAttribute("data-keyboard-inactive", inactive);
      if (ready || inactive) toggle.setAttribute("aria-description", this.t(ready ? "keyboard_ready" : "keyboard_unfocused"));
      else toggle.removeAttribute("aria-description");
    }
    const draft = this.keyboard;
    if (!draft) return;
    if (!ready) {
      draft.pending = false;
      this.cancelKeyboardTimer();
    }
    const live = ready && !draft.liveFailed;
    const send = this.frame?.querySelector("[data-keyboard-send]");
    if (send) {
      send.hidden = live || focus === "off" || !connected;
      send.disabled = send.hidden || !draft.edited || this.keyboardSending;
    }
    const status = this.frame?.querySelector("[data-keyboard-status]");
    if (!status) return;
    const key = focus === "off" ? "keyboard_unfocused" : draft.error ? "keyboard_failed"
      : live ? "keyboard_live" : "keyboard_manual";
    status.toggleAttribute("data-keyboard-ready", key === "keyboard_live");
    status.toggleAttribute("data-keyboard-inactive", focus === "off");
    const text = this.t(key);
    if (status.textContent !== text) status.textContent = text;
  }

  get wideControls() { return this.large || this.fullscreen || this.hasAttribute("data-wide-panel"); }

  renderAppButtons(target, t) {
    const apps = target?.apps || [];
    if (this.config.show_apps === false || !apps.length) return "";
    const display = APP_DISPLAYS.includes(this.config.app_display) ? this.config.app_display : DEFAULTS.app_display;
    const largeIcon = display === "large_icon";
    const iconOnly = display === "icon" || largeIcon;
    return `<div class="remote-apps ${display}" role="group" aria-label="${t("apps")}">${apps.map(app => {
      const label = t("open_app", { name: app.source });
      const provider = /^\/[a-zA-Z0-9_.-]+$/.test(app.logo || "")
        ? `https://image.tmdb.org/t/p/${largeIcon ? "w92" : "w45"}${app.logo}` : "";
      const custom = this.catalog.app_logos?.[app.custom_logo];
      const source = custom ? `data:image/png;base64,${custom}` : provider;
      const logo = source
        ? `<img data-app-logo src="${escape(source)}" ${custom && provider ? `data-fallback-logo="${escape(provider)}"` : ""} alt="" loading="lazy"
            referrerpolicy="no-referrer"><span hidden>${icon("mdi:apps")}</span>`
        : icon("mdi:apps");
      return `<button type="button" class="remote-control" data-control="app:${escape(app.id)}"
        title="${label}" aria-label="${label}">${logo}${iconOnly ? "" : `<span class="remote-app-name">${escape(app.source)}</span>`}</button>`;
    }).join("")}</div>`;
  }

  renderMediaControl(target, t) {
    if (this.config.show_media_control !== true || !target?.entity?.startsWith("media_player.")) return "";
    const expandedCard = this.wideControls;
    const open = expandedCard || Boolean(this.mediaControlExpanded);
    return `<section class="media-control">
      ${expandedCard ? "" : `<button type="button" class="remote-control media-control-toggle"
        data-media-control-toggle aria-expanded="${open}" aria-controls="remote-media-control">
        ${icon("mdi:play-box-outline")}<span>${t("media_control")}</span>${icon(open ? "mdi:chevron-up" : "mdi:chevron-down")}</button>`}
      <div id="remote-media-control" ${open ? `data-media-entity="${escape(target.entity)}"` : "hidden"}
        ${this.isPreview ? "inert" : ""}></div>
    </section>`;
  }

  syncMediaControl() {
    const host = this.frame?.querySelector("[data-media-entity]");
    const entity = host?.dataset.mediaEntity;
    if (!entity || entity !== this.target?.entity || this.config.show_media_control !== true) {
      this.mediaControl = null;
      host?.replaceChildren();
      return;
    }
    const current = this.mediaControl;
    if (current?.entity === entity) {
      if (current.card) {
        current.card.hass = this._hass;
        if (current.card.parentNode !== host) host.replaceChildren(current.card);
      } else {
        host.textContent = current.error ? this.t("media_control_failed") : this.t("media_control_loading");
      }
      return;
    }
    const request = this.mediaControl = { entity };
    host.textContent = this.t("media_control_loading");
    void Promise.resolve().then(async () => {
      const helpers = await window.loadCardHelpers();
      if (this.mediaControl !== request || !this.isConnected) return;
      request.card = helpers.createCardElement({ type: "media-control", entity });
      this.syncMediaControl();
    }).catch(() => {
      if (this.mediaControl !== request || !this.isConnected) return;
      request.error = true;
      this.syncMediaControl();
    });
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
    const apps = new Map((target?.apps || []).map(app => [`app:${app.id}`, app]));
    const appSources = this._hass.states?.[target?.entity]?.attributes?.source_list;
    powerGroup?.classList.toggle("is-on", state === "on");
    const setState = (button, attribute, value) => {
      if (value) button.setAttribute(attribute, value);
      else button.removeAttribute(attribute);
    };
    for (const button of this.frame.querySelectorAll("[data-station], [data-control]")) {
      const { control, station } = button.dataset;
      const row = this.catalog.stations[station];
      const action = actions.get(control);
      const app = apps.get(control);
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
      const entity = control?.startsWith("navigate_") ? target?.navigation : action?.entity || target?.power?.[control];
      const usable = row ? target.available : app ? target.available && appSources?.includes(app.source) : controlAvailable(this._hass, entity);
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
    const collapsible = config.collapsible && !this.fullscreen && !this.large;
    const collapsed = collapsible && this.collapsed;
    if (this.keyboard && (collapsed || this.isPreview || !config.show_keyboard || config.show_dpad === false
      || target?.navigation == null || this.keyboard.target !== target.id
      || this.keyboard.player !== target.keyboard?.player)) this.closeKeyboard();
    const title = escape(config.title || this.t("title") || "TV Remote");
    const color = config.title_icon_color_rgb;
    this.style.setProperty("--remote-icon-color", Array.isArray(color) && color.length === 3 && color.every(channel =>
      typeof channel === "number" && Number.isFinite(channel)) ? `rgb(${color.map(channel => number(channel, 0, 0, 255)).join(",")})` : "var(--primary-color)");
    this.style.setProperty("--remote-station-size", `${number(config.station_font_size, 14, 12, 24)}px`);
    const focus = this.shadowRoot.activeElement;
    const keyboardSelection = focus?.hasAttribute("data-keyboard-input") && [focus.selectionStart, focus.selectionEnd];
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
    const mediaControl = collapsed ? "" : this.renderMediaControl(target, t);
    const navigation = controls.navigation || "";
    const apps = collapsed ? "" : this.renderAppButtons(target, t);
    const viewingControls = mediaControl || navigation || apps
      ? `<div class="viewing-controls${mediaControl && navigation ? " has-media-control" : ""}">
        ${this.wideControls ? mediaControl + navigation : navigation + mediaControl}${apps}</div>` : "";
    const bodyPower = config.power_position === "top_left" ? controls.power || "" : "";
    const topActions = controls.bottom ? "" : controls.actions || "";
    const bottomActions = controls.bottom ? controls.actions || "" : "";
    const directLinks = collapsed ? "" : this.renderDirectLinks();
    const streaming = config.show_watchlist !== false && Boolean(target) && !tvCardGroup.showsMediaSearch(this, collapsed);
    const streamLabel = escape(haListManagerTvRemoteCardText("streaming.media_search", {}, this._hass));
    const fullscreenLabel = escape(haListManagerTvRemoteCardText(
      this.fullscreen ? "tv_guide.close_fullscreen" : "tv_guide.fullscreen", {}, this._hass));
    const largeLabel = escape(haListManagerTvRemoteCardText(
      this.large ? "tv_guide.close_large" : "tv_guide.open_large", {}, this._hass));
    const titleIcon = icon(config.title_icon || ICON);
    const switcher = tvCardGroup.controls(this, collapsed);
    const leading = `${config.icon_expand !== false || this.large ? `<button type="button" class="title-icon" data-large-toggle
        ${this.isPreview ? "disabled" : ""} title="${largeLabel}" aria-label="${largeLabel}"
        aria-pressed="${Boolean(this.large)}">${titleIcon}</button>` : `<span class="title-icon">${titleIcon}</span>`}
      <div class="title-copy">
        ${collapsible ? `<button type="button" class="heading" data-collapse aria-expanded="${!collapsed}" aria-controls="remote-body">${heading}</button>`
          : `<h2 class="heading">${heading}</h2>`}
        ${inlineChooser ? `<div class="target-inline">${targetControl}</div>` : ""}
      </div>`;
    const trailing = `${config.power_position === "top_left" ? "" : controls.power || ""}
      ${config.show_expand !== false || this.fullscreen ? `<button type="button" class="square fullscreen-button" data-fullscreen-toggle
        ${this.isPreview ? "disabled" : ""} title="${fullscreenLabel}" aria-label="${fullscreenLabel}"
        aria-pressed="${Boolean(this.fullscreen)}">${icon(this.fullscreen ? "mdi:fullscreen-exit" : "mdi:fullscreen")}</button>` : ""}`;
    const markup = `<header class="card-header${switcher ? " halm-group-header" : ""}">${tvCardGroup.header(leading, switcher, trailing)}
    </header><div class="body" id="remote-body" ${collapsed ? "hidden" : ""}>${collapsed ? "" : `
      ${canChooseTarget && !showTarget ? `<label class="target-controls">${t("target_label")}${targetControl}</label>` : ""}
      ${bodyPower || topActions || streaming || directLinks ? `<div class="controls-row top-controls">${bodyPower}${topActions}
        ${streaming ? `<button type="button" class="remote-control" data-remote-streaming ${this.isPreview ? "disabled" : ""}
          aria-label="${streamLabel}" title="${streamLabel}">${icon("mdi:magnify")}</button>` : ""}${directLinks}</div>` : ""}
      <div class="remote-layout">${viewingControls}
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
      }).join("")}</div>` : ""}</div>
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
    this.syncMediaControl();
    this.syncKeyboard();
    if (!changed) return;
    if (focus?.hasAttribute("data-collapse")) this.frame.querySelector("[data-collapse]")?.focus({ preventScroll: true });
    else if (focus?.hasAttribute("data-large-toggle")) this.frame.querySelector("[data-large-toggle]")?.focus({ preventScroll: true });
    else if (focus?.hasAttribute("data-fullscreen-toggle")) this.frame.querySelector("[data-fullscreen-toggle]")?.focus({ preventScroll: true });
    else if (focus?.hasAttribute("data-media-control-toggle")) this.frame.querySelector("[data-media-control-toggle]")?.focus({ preventScroll: true });
    else if (keyboardSelection) {
      const input = this.frame.querySelector("[data-keyboard-input]");
      input?.focus({ preventScroll: true });
      input?.setSelectionRange(...keyboardSelection);
    } else if (focus?.hasAttribute("data-keyboard-toggle") || focus?.hasAttribute("data-keyboard-send")) {
      const key = focus.hasAttribute("data-keyboard-send") ? "send" : "toggle";
      this.frame.querySelector(`[data-keyboard-${key}]`)?.focus({ preventScroll: true });
    }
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
  ${tvCardGroup.styles}
  :host{display:block;min-width:0}
  ha-card{display:block;container-type:inline-size;overflow:hidden;position:relative}
  .frame{position:relative}
  :host([data-fullscreen]){position:fixed;inset:0;z-index:1000;box-sizing:border-box;
    background:var(--ha-card-background,var(--card-background-color,#1c1c1c));
    padding:${globalThis.HaListManagerCardViewport.safeAreaPadding}}
  :host([data-large]:not([data-fullscreen])){position:fixed;inset:var(--remote-large-top,56px)
    var(--remote-large-right,0px) 0 var(--remote-large-left,0px);z-index:9998;padding:16px;box-sizing:border-box;
    background:var(--primary-background-color,#111);max-width:none!important}
  :host([data-large]) ha-card,:host([data-large]) .frame,:host([data-fullscreen]) ha-card,:host([data-fullscreen]) .frame{height:100%}
  :host([data-fullscreen]) ha-card{border:0;border-radius:0}
  :host(:is([data-fullscreen],[data-large])) .frame{overflow:auto;overscroll-behavior:contain}
  :host(:is([data-fullscreen],[data-large])) .card-header{position:sticky;top:0;z-index:1;
    background:var(--remote-control-surface,var(--ha-card-background,var(--card-background-color)))}
  .artwork{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:.24;pointer-events:none}
  .has-artwork{
    --remote-control-surface:color-mix(in srgb,var(--card-background-color) 76%,transparent);
    --remote-station-surface:color-mix(in srgb,var(--ha-card-background,var(--card-background-color)) 76%,transparent)
  }
  .card-header{display:flex;align-items:center;gap:8px;height:74px;padding:12px 14px;box-sizing:border-box}
  .square{display:grid;place-items:center;width:42px;height:42px;flex:none;padding:0}
  .fullscreen-button{border:1px solid transparent;border-radius:12px;background:transparent;cursor:pointer}
  .fullscreen-button ha-icon{--mdc-icon-size:20px}
  .fullscreen-button:focus-visible{outline:2px solid var(--primary-color);outline-offset:2px}
  @media (hover:hover) and (pointer:fine){.card-header .fullscreen-button:hover:not(:disabled){
    background:color-mix(in srgb,var(--remote-icon-color,var(--primary-color)) 12%,transparent)}}
  button,select{font:inherit;color:inherit}
  button{touch-action:manipulation;-webkit-tap-highlight-color:transparent}
  .title-icon{display:grid;place-items:center;width:35px;height:35px;box-sizing:border-box;padding:5px;border-radius:50%;
    color:var(--remote-icon-color,var(--primary-color));flex:0 0 35px}
  button.title-icon{border:0;background:transparent;cursor:pointer}
  button.title-icon:focus-visible{outline:2px solid var(--primary-color);outline-offset:2px}
  @media (hover:hover) and (pointer:fine){button.title-icon:hover:not(:disabled){
    background:color-mix(in srgb,var(--remote-icon-color,var(--primary-color)) 12%,transparent)}}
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
  .halm-group-header + .body{border-top:0}
  .power-controls,.extra-controls,.controls-row{display:flex;align-items:center;gap:6px}
  .controls-row{flex-wrap:wrap}
  .top-controls{margin-bottom:10px}
  .remote-direct-links{display:flex;gap:6px;margin-inline-start:auto}
  .remote-direct-links a{box-sizing:border-box;color:var(--primary-text-color);text-decoration:none}
  .remote-direct-links a[aria-disabled=true]{opacity:.5;cursor:default}
  .bottom-controls{margin-top:10px}
  .dpad{display:grid;grid-template-columns:repeat(3,44px);gap:4px;justify-content:center;margin:0 0 12px}
  .dpad .remote-control{min-height:44px;padding:0}
  .viewing-controls{margin-bottom:12px}
  .viewing-controls .dpad{margin:0}
  .remote-keyboard{display:grid;justify-items:center;gap:6px;margin-top:8px}
  .keyboard-entry{display:flex;flex-wrap:wrap;justify-content:center;gap:6px;width:100%;padding-inline:6px;box-sizing:border-box}
  .keyboard-entry [data-keyboard-send][hidden]{display:none}
  .keyboard-entry input{min-width:0;flex:1 1 10ch;max-width:250px;padding:8px;color:var(--primary-text-color);
    background:var(--card-background-color);border:1px solid var(--divider-color);border-radius:8px;font:inherit}
  .remote-keyboard p{margin:0;padding-inline:6px;text-align:center;color:var(--secondary-text-color);font-size:12px}
  .remote-keyboard p[data-keyboard-ready]{color:var(--success-color,#43a047)}
  .remote-keyboard p[data-keyboard-inactive]{color:var(--error-color,#db4437)}
  .remote-apps{display:flex;flex-wrap:wrap;justify-content:center;gap:6px;margin-top:8px;grid-column:1/-1}
  .remote-apps img{width:24px;height:24px;border-radius:4px;object-fit:contain;flex:none}
  .remote-apps img[hidden],.remote-apps span[hidden]{display:none}
  .remote-apps.icon .remote-control{width:44px;min-height:44px;padding:4px}
  .remote-apps.large_icon .remote-control{width:58px;min-height:58px;padding:4px}
  .remote-apps.large_icon img{width:48px;height:48px}
  .remote-apps.large_icon ha-icon{--mdc-icon-size:40px}
  .remote-apps.stacked{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,94px),1fr));gap:8px}
  .remote-apps.stacked .remote-control{flex-direction:column;min-width:0;min-height:78px;
    padding:9px 5px;text-align:center;font-weight:600;background:var(--remote-station-surface,var(--ha-card-background,var(--card-background-color)))}
  .remote-apps.stacked img{width:34px;height:34px}
  .remote-apps.stacked ha-icon{--mdc-icon-size:26px}
  .viewing-controls:not(.has-media-control) .media-control{margin-inline:auto}
  .media-control{width:min(100%,400px);min-width:0}
  .media-control-toggle{width:100%;justify-content:flex-start}
  .media-control-toggle ha-icon:last-child{margin-inline-start:auto}
  [data-media-entity]{min-width:0;color:var(--secondary-text-color);font-size:14px}
  .media-control-toggle + [data-media-entity]{margin-top:8px}
  :host(:not([data-large],[data-fullscreen],[data-wide-panel])) .has-media-control .media-control{width:100%;margin-top:12px}
  :host(:is([data-large],[data-fullscreen],[data-wide-panel])) .has-media-control{
    display:grid;grid-template-columns:minmax(0,400px) auto;justify-content:center;align-items:center;gap:20px}
  @container (max-width:500px){
    :host(:is([data-large],[data-fullscreen])) .has-media-control{grid-template-columns:minmax(0,400px);gap:12px}
  }
  @container (min-width:760px){
    :host(:is([data-large],[data-fullscreen],[data-wide-panel])) .remote-layout:has(> .viewing-controls):has(> .stations){
      display:grid;grid-template-columns:204px minmax(0,1fr);align-items:start;gap:14px}
    :host(:is([data-large],[data-fullscreen],[data-wide-panel])) .remote-layout:has(> .viewing-controls > .media-control):has(> .stations){
      grid-template-columns:clamp(250px,33%,450px) minmax(0,1fr)}
    .remote-layout > .startup-actions{grid-column:1/-1;order:-1}
    :host(:is([data-large],[data-fullscreen],[data-wide-panel])) .remote-layout:has(> .stations) .viewing-controls{
      display:grid;grid-template-columns:minmax(0,1fr);gap:12px;margin:0}
    :host([data-large]:not([data-fullscreen])) .remote-layout:has(> .stations) .viewing-controls{
      --remote-controls-viewport:calc(100dvh - var(--remote-large-top,56px) - 32px)}
    :host(:is([data-large],[data-fullscreen])) .remote-layout:has(> .stations) .viewing-controls{
      position:sticky;top:86px;max-height:calc(var(--remote-controls-viewport,100dvh) - 98px);
      overflow:auto;scrollbar-width:thin}
    :host(:is([data-large],[data-fullscreen],[data-wide-panel])) .remote-layout:has(> .stations) .media-control{width:100%}
    :host(:is([data-large],[data-fullscreen],[data-wide-panel])) .remote-layout:has(> .stations) .dpad{
      grid-template-columns:repeat(3,60px);gap:6px;padding:10px 0;border:1px solid var(--divider-color);border-radius:10px}
    :host(:is([data-large],[data-fullscreen],[data-wide-panel])) .remote-layout:has(> .stations) .dpad .remote-control{
      min-height:60px;font-size:16px}
    :host(:is([data-large],[data-fullscreen],[data-wide-panel])) .remote-layout:has(> .stations) .dpad ha-icon{
      --mdc-icon-size:24px}
  }
  .dpad [data-control=navigate_up]{grid-column:2}
  .dpad [data-control=navigate_left]{grid-row:2;grid-column:1}
  .dpad [data-control=navigate_select]{grid-row:2;grid-column:2}
  .dpad [data-control=navigate_right]{grid-row:2;grid-column:3}
  .dpad [data-control=navigate_down]{grid-row:3;grid-column:2}
  .dpad [data-keyboard-toggle]{grid-row:3;grid-column:1;position:relative}
  [data-keyboard-toggle][aria-expanded=true]{color:var(--primary-color);border-color:currentColor;
    background:color-mix(in srgb,var(--primary-color) 12%,var(--card-background-color))}
  [data-keyboard-toggle]:is([data-keyboard-ready],[data-keyboard-inactive])::after{content:"";position:absolute;inset-block-start:5px;inset-inline-end:5px;
    width:8px;height:8px;border-radius:50%;background:var(--success-color,#43a047)}
  [data-keyboard-toggle][data-keyboard-inactive]::after{background:var(--error-color,#db4437)}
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
