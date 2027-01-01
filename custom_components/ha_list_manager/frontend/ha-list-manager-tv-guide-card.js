import "./ha-list-manager-frontend-refresh.js";
import "./ha-list-manager-tv-card-group.js";
import "./ha-list-manager-card-viewport.js";
import "./ha-list-manager-dialog-sections.js?v=1.1.0b3-labels";
import "./ha-list-manager-watchlist-providers.js";
import "./ha-list-manager-watchlist-streaming.js";
import "./ha-list-manager-tv-startup.js";

// Text is loaded and formatted by Home Assistant from translations/*.json.
function haListManagerTvGuideCardTextLocale(hass = null) {
  return String(hass?.locale?.language || hass?.language || "en").replace("_", "-");
}
function haListManagerTvGuideCardText(key, values = {}, hass = null) {
  return hass?.localize?.(`component.ha_list_manager.config_panel.${key}`, values) || "";
}
function haListManagerTvGuideCardTextLoadTranslations(hass) {
  if (!hass?.loadBackendTranslation) return Promise.resolve();
  // Share only in-flight requests: HA owns the resources and language cache.
  // Its native cache marks a category loaded before the first request resolves.
  const pending = globalThis[Symbol.for("ha-list-manager.native-translations")] ||= new WeakMap();
  const connection = hass.connection || hass;
  let languages = pending.get(connection);
  if (!languages) { languages = new Map(); pending.set(connection, languages); }
  const language = String(hass.language || haListManagerTvGuideCardTextLocale(hass));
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
function haListManagerTvGuideCardTextUpdateTranslations(element, hass) {
  if (!hass) return false;
  const previous = element._nativeTranslationState;
  const language = String(hass.language || haListManagerTvGuideCardTextLocale(hass));
  const connection = hass.connection || hass;
  const changed = !previous || previous.language !== language || previous.connection !== connection;
  const wasReady = previous?.ready;
  let state = previous;
  if (changed) {
    state = { language, connection, previousLocalize: previous?.localize, switched: Boolean(previous && previous.language !== language), localize: hass.localize, renderedLocalize: hass.localize, ready: false };
    // Preloaded resources are immediately usable, including in an editor.
    state.ready = Boolean(haListManagerTvGuideCardText("ui.cancel", {}, hass)) && (!state.switched || hass.localize !== state.previousLocalize);
    element._nativeTranslationState = state;
    haListManagerTvGuideCardTextLoadTranslations(hass).then((localize) => {
      if (element._nativeTranslationState !== state) return;
      state.needsRefresh = Boolean(localize && localize !== state.renderedLocalize);
      const current = element._hass;
      if (!current || String(current.language || haListManagerTvGuideCardTextLocale(current)) !== language || (current.connection || current) !== connection) return;
      if (haListManagerTvGuideCardText("ui.cancel", {}, current) && (!state.switched || current.localize !== state.previousLocalize) && (!state.ready || (state.needsRefresh && current.localize !== state.renderedLocalize))) {
        state.ready = true;
        state.needsRefresh = false;
        state.renderedLocalize = current.localize;
        haListManagerTvGuideCardTextUpdateMetadata(current);
        element._render();
      }
    }).catch((error) => {
      if (element._nativeTranslationState === state) console.warn(error);
    });
  } else if (!state.ready && haListManagerTvGuideCardText("ui.cancel", {}, hass) && (!state.switched || hass.localize !== state.previousLocalize)) {
    state.ready = true;
  }
  const refresh = state.ready && state.needsRefresh && hass.localize !== state.renderedLocalize;
  if (state.ready && (changed || !wasReady || refresh)) { state.renderedLocalize = hass.localize; state.needsRefresh = false; }
  state.localize = hass.localize;
  if (state.ready && (changed || !wasReady || refresh)) haListManagerTvGuideCardTextUpdateMetadata(hass);
  return state.ready && (changed || !wasReady || refresh);
}
function haListManagerTvGuideCardTextUpdateMetadata(hass) {
  const metadata = window.customCards?.find((card) => card.type === "ha-list-manager-tv-guide-card");
  if (metadata) {
    metadata.name = haListManagerTvGuideCardText("tv_guide.title", {}, hass) || metadata.name;
    metadata.description = haListManagerTvGuideCardText("tv_guide.admin_intro", {}, hass);
  }
}

const tvCardGroup = globalThis.HaListManagerTvCardGroup;
const ELEMENT = "ha-list-manager-tv-guide-card";
const API = "ha_list_manager";
const ICON = "mdi:television-guide";
const WATCHLIST_CARD = "ha-list-manager-watchlist-card";
const FAVORITE_RGB = [234, 181, 74];
const REQUESTED_RGB = [107, 170, 122];
const DEFAULTS = { collapsible: true, start_collapsed: false, show_expand: true, icon_expand: true,
  hide_header_in_panel_and_fullscreen: false, title_icon: ICON, station_display: "logo_name", alternate_row_colors: true,
  highlight_favorites: true, target_mode: "preferred", show_last_requested: false, close_details: "never" };
const LIVE_PLAYER_KEY = "ha-list-manager:tv-guide:player";
const STATION_DISPLAYS = ["logo_name", "logo", "name"];
const HOUR_WIDTHS = [112, 176, 264, 396, 594];
const TEXT_SCALES = [0.875, 1, 1.125, 1.25, 1.5];
const DEFAULT_TEXT_SIZE = 1;
const TEXT_SIZE_KEY = "ha-list-manager:tv-guide:text-size";
const eveningMinutes = value => {
  const parts = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(value ?? "");
  return parts ? Number(parts[1]) * 60 + Number(parts[2]) : null;
};
const escape = value => String(value ?? "").replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const icon = name => `<ha-icon icon="${escape(name)}" aria-hidden="true"></ha-icon>`;
const LIVE_STATUS_CONTENT = `${icon("mdi:alert-circle-outline")}<span></span>`;
const titleKey = title => `${title.kind}:${title.id}`;
const searchName = title => String(title || "").normalize("NFKC").trim().toLowerCase();
const titleYear = title => /^\d{4}/.exec(title.date || "")?.[0];
const liveDestination = (value, destinations) =>
  destinations.find(item => item.id === value) || destinations.find(item => item.name === value);
const isProgrammeLive = (programme, now = Date.now() / 1000) => programme.start <= now && now < programme.end;
const fixedStationTarget = (config, destinations) => {
  if (config.target_mode !== "fixed" || !config.default_player) return;
  const target = liveDestination(config.default_player, destinations);
  return target?.id.startsWith("target:") ? target : undefined;
};

class HaListManagerTvGuideCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.config = DEFAULTS;
    this.request = 0;
    this.view = "now";
    this.zoom = 1;
    this.textSize = DEFAULT_TEXT_SIZE;
    this.modalScrollLocks = [];
    try {
      const stored = localStorage.getItem(TEXT_SIZE_KEY);
      if (/^\d+$/.test(stored) && Number(stored) < TEXT_SCALES.length) this.textSize = Number(stored);
    } catch { /* The guide can also run with browser storage disabled. */ }
    this.pendingJump = true;
    this.onVisible = () => { if (!document.hidden) this.tick(); };
    this.onGuideLocation = () => this.applyGuideLink();
    this.onReconnect = () => {
      void this.load();
      void this.loadRequestedStation();
    };
    this.onResize = () => this.updatePanelHeight();
    this.onLargeViewportScroll = () => { if (this.large) this.updatePanelHeight(); };
    this.onKeydown = event => {
      if (event.key !== "Escape" || this.dialog.open || this.searchDialog.open || this.favoritesDialog.open || this.favoriteConfirmDialog.open
          || this.shadowRoot.querySelector("dialog.halm-group-dialog[open], dialog.halm-stream[open]")) return;
      if (this.expanded && !this.nativeFullscreen) this.closeFullscreen();
      else if (this.large && !this.expanded) this.setLarge(false);
    };
    this.onFullscreen = () => {
      if (this.nativeFullscreen && !this.ownsFullscreen()) this.closeFullscreen();
    };
  }

  static getStubConfig(hass) {
    if (hass) this.editorHass = hass;
    return { type: `custom:${ELEMENT}`, ...DEFAULTS };
  }

  static async getConfigForm(hass = this.editorHass) {
    const text = (key, localize) => {
      const section = key.endsWith("_hide_header_in_panel_and_fullscreen") ? "watchlist" : "tv_guide";
      const path = `component.${API}.config_panel.${section}.${key}`;
      const translate = typeof localize === "function" ? localize : hass?.localize;
      return translate?.(path) || undefined;
    };
    let destinations = [];
    try {
      if (hass?.callWS) destinations = await hass.callWS({ type: `${API}/tv_guide/destinations` });
    } catch { /* The editor can still use a destination name when the list is unavailable. */ }
    const destinationOptions = localize => [
      { value: "", label: text("live_target_automatic", localize) || "–" },
      ...destinations.map(({ id, name, legacy }) => ({
        value: id, label: legacy ? `${name} (${text("live_legacy_script", localize) || "Script"})` : name,
      })),
    ];
    const targetModes = localize => ["preferred", "fixed"].map(value =>
      ({ value, label: text(`live_target_${value}`, localize) || value }));
    const closeModes = localize => ["never", "tune", "success"].map(value =>
      ({ value, label: text(`live_close_${value}`, localize) || value }));
    return {
      schema: [
        { name: "title", selector: { text: {} } },
        { name: "title_icon", selector: { icon: {} }, default: ICON },
        { name: "title_icon_color_rgb", selector: { color_rgb: {} } },
        ...["collapsible", "start_collapsed", "icon_expand", "show_expand", "hide_header_in_panel_and_fullscreen"].map(name =>
          ({ name, selector: { boolean: {} }, default: DEFAULTS[name] })),
        { name: "station_display", default: DEFAULTS.station_display, selector: { select: {
          mode: "dropdown", options: STATION_DISPLAYS.map(value => ({ value, label: text(`station_${value}`) || value })),
        } } },
        { name: "alternate_row_colors", selector: { boolean: {} }, default: DEFAULTS.alternate_row_colors },
        { name: "highlight_favorites", selector: { boolean: {} }, default: DEFAULTS.highlight_favorites },
        { name: "favorite_color_rgb", selector: { color_rgb: {} }, default: FAVORITE_RGB },
        { name: "primetime_start", selector: { time: { no_second: true } } },
        { name: "primetime_end", selector: { time: { no_second: true } } },
        { name: "primetime_color_rgb", selector: { color_rgb: {} } },
        { name: "target_mode", default: DEFAULTS.target_mode, selector: { select: {
          mode: "dropdown", options: targetModes(),
        } } },
        { name: "default_player", selector: destinations.length ? { select: {
          mode: "dropdown", options: destinationOptions(),
        } } : { text: {} } },
        { name: "show_last_requested", selector: { boolean: {} }, default: DEFAULTS.show_last_requested },
        { name: "last_requested_color_rgb", selector: { color_rgb: {} }, default: REQUESTED_RGB },
        { name: "close_details", default: DEFAULTS.close_details, selector: { select: {
          mode: "dropdown", options: closeModes(),
        } } },
        tvCardGroup.fields([{ name: "tv_guide_id", selector: { text: {} } }]),
      ],
      computeLabel: (field, localize) => {
        // The native form provides its current localizer when it renders the field.
        if (field.name === "station_display") {
          for (const option of field.selector.select.options) {
            option.label = text(`station_${option.value}`, localize) || option.label;
          }
        }
        if (field.name === "target_mode") field.selector.select.options = targetModes(localize);
        if (field.name === "close_details") field.selector.select.options = closeModes(localize);
        if (field.name === "default_player" && field.selector.select) field.selector.select.options = destinationOptions(localize);
        return tvCardGroup.formText(field, localize, hass, "option") || text(`option_${field.name}`, localize);
      },
      computeHelper: (field, localize) => field.type === "expandable" ? undefined :
        tvCardGroup.formText(field, localize, hass, "help") || text(`help_${field.name}`, localize),
    };
  }

  setConfig(config) {
    const previous = this.config;
    if (this.view === "evening" && config.primetime_start !== this.config.primetime_start) this.pendingJump = true;
    const restoreCollapse = this.collapsed === undefined || config.title !== this.config.title
      || Boolean(config.start_collapsed) !== this.config.start_collapsed;
    const closeDetails = config.close_details ?? (config.close_after_tune === true ? "tune" : DEFAULTS.close_details);
    this.config = { ...DEFAULTS, ...config, close_details: closeDetails };
    tvCardGroup.update(this);
    this.toggleAttribute("data-hide-header", this.config.hide_header_in_panel_and_fullscreen === true);
    this.toggleAttribute("data-striped-rows", this.config.alternate_row_colors !== false);
    this.toggleAttribute("data-highlight-favorites", this.config.highlight_favorites !== false);
    if (restoreCollapse) this.restoreCollapse();
    if (this.large && !this.config.icon_expand && this.linkedGuideMode !== "large") this.setLarge(false, false);
    if (previous.tv_guide_id !== this.config.tv_guide_id) this.applyGuideLink();
    this._render();
    if (this.isConnected && (previous.target_mode !== this.config.target_mode ||
        previous.default_player !== this.config.default_player ||
        previous.show_last_requested !== this.config.show_last_requested)) void this.loadRequestedStation();
  }

  set preview(active) {
    this.toggleAttribute("data-edit-preview", Boolean(active));
    tvCardGroup.update(this);
  }

  get collapseKey() {
    return `${ELEMENT}:${this._hass?.user?.id || ""}:${location.pathname}:${this.config.title || ""}:collapsed`;
  }

  restoreCollapse() {
    this.collapsed = Boolean(this.config.start_collapsed);
    if (!this._hass) return;
    try {
      const saved = localStorage.getItem(this.collapseKey);
      if (saved === "0" || saved === "1") this.collapsed = saved === "1";
    } catch { /* Browser storage is optional. */ }
  }

  set hass(hass) {
    if (hass) this.constructor.editorHass = hass;
    const previous = this._hass;
    this._hass = hass;
    const userChanged = !previous || previous.user?.id !== hass.user?.id;
    if (userChanged && this.linkedGuideMode !== "normal") this.restoreCollapse();
    if (previous && (previous.connection !== hass.connection || previous.user?.id !== hass.user?.id)) {
      this.programmeWatchlist?.startup?.controller.abort();
      this.liveDestinations = [];
      this.stationDestinations = [];
      this.stationRequest = null;
      this.favoriteRules = null;
      this.dialog?.close();
      this.searchDialog?.close();
      this.favoritesDialog?.close();
      this.favoriteConfirmDialog?.close();
    }
    if (this.embeddedWatchlist) this.embeddedWatchlist.hass = hass;
    const translated = haListManagerTvGuideCardTextUpdateTranslations(this, hass);
    if (this.isConnected) globalThis.HaListManagerFrontendRefresh?.attach(this);
    if (this.isConnected && (previous?.connection !== hass.connection || previous?.user?.id !== hass.user?.id)) {
      this.data = null;
      this.start();
    } else if (translated || userChanged) this._render();
  }

  get connectedWhileHidden() { return tvCardGroup.hidesInDashboard(this); }

  // The remote mounts the same guide dialogs without starting a second timeline.
  openStandaloneProgramme(root, picker, hass, hit, trigger, target, canTune) {
    const lifetime = new AbortController();
    this.standaloneProgramme = { lifetime, trigger, destination: target ? `target:${target.id}` : "", canTune };
    this._hass = hass;
    this.style.display = "contents";
    picker.addEventListener("close", () => this.remove(), { once: true, signal: lifetime.signal });
    root.append(this);
    this.showProgramme(hit.station, hit.programme, trigger);
  }

  closeStandaloneWhenIdle() {
    if (!this.standaloneProgramme || !this.isConnected || this.dialog.open || this.searchDialog.open || this.favoriteConfirmDialog.open) return;
    this.remove();
    this.standaloneProgramme.trigger?.focus({ preventScroll: true });
  }

  initDialogs() {
    if (!this.frame) {
      const dialogs = globalThis.HaListManagerDialogSections;
      this.shadowRoot.innerHTML = `<style>${dialogs.confirmationIconStyles()}${STYLE}${dialogs.confirmationDialogStyles(".guide-favorite-confirm")}</style><ha-card><div class="frame"></div></ha-card><dialog></dialog><dialog class="guide-search-dialog"></dialog><dialog class="guide-favorites-dialog"></dialog><dialog class="guide-favorite-confirm" role="alertdialog" aria-labelledby="tv-favorite-confirm-heading" aria-describedby="tv-favorite-confirm-message"></dialog>`;
      this.frame = this.shadowRoot.querySelector(".frame");
      this.dialog = this.shadowRoot.querySelector("dialog");
      this.searchDialog = this.shadowRoot.querySelector(".guide-search-dialog");
      this.favoritesDialog = this.shadowRoot.querySelector(".guide-favorites-dialog");
      this.favoriteConfirmDialog = this.shadowRoot.querySelector(".guide-favorite-confirm");
      this.shadowRoot.addEventListener("click", event => this.click(event));
      this.dialog.addEventListener("error", event => {
        const image = event.target;
        if (!image.matches(".programme-preview")) return;
        const next = Number(image.dataset.fallback || 0);
        const url = this.detailProgramme?.image_fallbacks?.[next];
        if (url) {
          image.dataset.fallback = next + 1;
          image.src = url;
        } else image.remove();
      }, true);
      this.dialog.addEventListener("submit", event => {
        if (event.target.matches(".watchlist-search")) {
          event.preventDefault();
          void this.searchWatchlist();
        } else if (event.target.matches(".guide-live-form")) {
          event.preventDefault();
          void this.tuneStation(event.target);
        }
      });
      this.searchDialog.addEventListener("submit", event => {
        event.preventDefault();
        void this.searchProgrammes();
      });
      this.searchDialog.addEventListener("close", () => {
        if (this.searchDialog.open) return;
        const search = this.guideSearch;
        this.guideSearch = null;
        this.searchDialog.replaceChildren();
        if (search?.restoreFocus) {
          const target = search.trigger?.isConnected ? search.trigger : this.frame.querySelector("[data-action=guide-search]");
          target?.focus({ preventScroll: true });
        }
        this.unlockModalScroll();
        this.closeStandaloneWhenIdle();
      });
      this.favoritesDialog.addEventListener("close", () => {
        if (this.favoritesDialog.open) return;
        const state = this.guideFavorites;
        this.guideFavorites = null;
        this.favoritesDialog.replaceChildren();
        if (state?.restoreFocus) this.frame.querySelector("[data-action=guide-favorites]")?.focus({ preventScroll: true });
        this.unlockModalScroll();
      });
      this.favoriteConfirmDialog.addEventListener("close", () => {
        const { returnValue } = this.favoriteConfirmDialog;
        const confirmation = this.favoriteConfirmation;
        this.favoriteConfirmation = null;
        this.favoriteConfirmDialog.replaceChildren();
        this.unlockModalScroll();
        if (returnValue !== "remove" && confirmation?.trigger?.isConnected) {
          confirmation.trigger.focus({ preventScroll: true });
        }
        confirmation?.resolve(returnValue === "remove");
        this.closeStandaloneWhenIdle();
      });
      for (const type of ["pointerover", "pointerout", "focusin", "focusout"]) {
        this.frame.addEventListener(type, event => this.trackProgrammeHighlight(event));
      }
      this.shadowRoot.addEventListener("change", event => {
        if (event.target.matches("[data-day]") && event.target.value && event.target.validity.valid) {
          this.select("day", event.target.value, { keepTime: true });
        }
      });
      this.dialog.addEventListener("close", () => {
        if (this.dialog.open) return;
        this.programmeWatchlist?.startup?.controller.abort();
        this.detailProgramme = null;
        this.detailStation = null;
        this.programmeWatchlist = null;
        this.embeddedWatchlist = null;
        this.dialog.replaceChildren();
        this.guideTrigger?.focus({ preventScroll: true });
        this.unlockModalScroll();
        if (this.favoritesDialog.open && this.guideFavorites?.dirty) void this.loadGuideFavorites(this.guideFavorites);
        this.closeStandaloneWhenIdle();
      });
    }
  }

  connectedCallback() {
    this.initDialogs();
    if (this.standaloneProgramme) {
      this.frame.closest("ha-card").hidden = true;
      this.clockTimer = setInterval(() => {
        if (document.hidden) return;
        const now = Date.now() / 1000;
        this.updateProgrammeTiming(now);
        if (this.searchDialog.open && this.guideSearch?.timingUntil <= now) this.updateSearchTiming(now);
      }, 1_000);
      return;
    }
    tvCardGroup.update(this);
    this.guideViewPath = location.pathname;
    window.addEventListener("location-changed", this.onGuideLocation);
    window.addEventListener("popstate", this.onGuideLocation);
    if (this.textSize !== DEFAULT_TEXT_SIZE) this.style.setProperty("--tv-text-scale", TEXT_SCALES[this.textSize]);
    document.addEventListener("visibilitychange", this.onVisible);
    document.addEventListener("fullscreenchange", this.onFullscreen);
    document.addEventListener("keydown", this.onKeydown);
    window.addEventListener("resize", this.onResize);
    window.visualViewport?.addEventListener("resize", this.onResize);
    window.visualViewport?.addEventListener("scroll", this.onLargeViewportScroll);
    this.resizeObserver = new ResizeObserver(this.onResize);
    this.resizeObserver.observe(this);
    this.updatePanelHeight();
    this.clockTimer = setInterval(() => { if (!document.hidden) this.tick(); }, 1_000);
    if (this._hass) this.start();
    this.applyGuideLink();
  }

  disconnectedCallback() {
    if (this.standaloneProgramme) {
      this.standaloneProgramme.lifetime.abort();
      this.programmeWatchlist?.startup?.controller.abort();
      clearInterval(this.clockTimer);
      this.dialog?.close();
      this.searchDialog?.close();
      this.favoriteConfirmDialog?.close();
      this.unlockModalScroll();
      return;
    }
    tvCardGroup.disconnect(this);
    this.programmeWatchlist?.startup?.controller.abort();
    ++this.request;
    this.day = null;
    this.view = "now";
    this.pendingJump = true;
    this.locatedProgramme = null;
    this.pendingProgrammeJump = false;
    this.stopSubscription();
    this.stationRequest = null;
    this.stationDestinations = [];
    document.removeEventListener("visibilitychange", this.onVisible);
    document.removeEventListener("fullscreenchange", this.onFullscreen);
    document.removeEventListener("keydown", this.onKeydown);
    window.removeEventListener("location-changed", this.onGuideLocation);
    window.removeEventListener("popstate", this.onGuideLocation);
    window.removeEventListener("resize", this.onResize);
    window.visualViewport?.removeEventListener("resize", this.onResize);
    window.visualViewport?.removeEventListener("scroll", this.onLargeViewportScroll);
    this.resizeObserver?.disconnect();
    clearInterval(this.clockTimer);
    this.dialog?.close();
    this.searchDialog?.close();
    this.favoritesDialog?.close();
    this.favoriteConfirmDialog?.close();
    this.unlockModalScroll();
    this.linkedGuideMode = this.linkedGuideScroll = this.linkedGuideCollapsed = null;
    this.closeFullscreen(false);
    this.setLarge(false, false);
    globalThis.HaListManagerFrontendRefresh?.detach(this);
  }

  trackProgrammeHighlight(event) {
    const isPointer = event.type.startsWith("pointer");
    if (isPointer && event.pointerType === "touch") return;
    const findProgramme = target => target?.closest?.(".track .programme") || null;
    const entering = event.type === "pointerover" || event.type === "focusin";
    const previous = findProgramme(entering ? event.relatedTarget : event.target);
    const next = findProgramme(entering ? event.target : event.relatedTarget);
    if (previous === next) return;
    if (isPointer) this.hoveredProgramme = next;
    else this.focusedProgramme = next?.matches(":focus-visible") ? next : null;
    this.highlightProgramme(this.hoveredProgramme || this.focusedProgramme);
  }

  highlightProgramme(programme) {
    const row = programme?.closest(".timeline-row");
    if (row !== this.highlightedRow) {
      this.highlightedRow?.classList.remove("highlighted");
      row?.classList.add("highlighted");
      this.highlightedRow = row;
    }
    const highlight = this.frame.querySelector(".axis-highlight");
    if (!highlight) return;
    highlight.hidden = !programme;
    if (!programme || !this.data) return;
    const { start, end } = this.data;
    const from = Math.max(start, Number(programme.dataset.start));
    const to = Math.min(end, Number(programme.dataset.end));
    highlight.style.insetInlineStart = `${(from - start) / (end - start) * 100}%`;
    highlight.style.width = `${(to - from) / (end - start) * 100}%`;
  }

  updatePanelHeight() {
    const timeline = this.frame?.querySelector(".timeline");
    if (this.position?.pending && timeline?.clientWidth) {
      timeline.scrollLeft = this.position.left;
      timeline.scrollTop = this.position.top;
      // The old day's grid stays visible while new listings load. Keep the
      // original offsets pending until the new grid can restore them too.
      this.position.pending = this.dataDay !== this.day;
    }
    if (this.pendingJump && this.dataDay === this.day && this.data && timeline?.clientWidth) {
      const timeOffset = (this.anchorTime() - this.data.start) * this.hourWidth / 3600;
      const centerOffset = this.view === "now" ? this.timelineCenterOffset(timeline) : 0;
      const left = Math.max(0, Math.min(timeline.scrollWidth - timeline.clientWidth, timeOffset - centerOffset));
      timeline.scrollLeft = left;
      this.pendingJump = Math.abs(timeline.scrollLeft - left) > 1;
    }
    if (this.expanded) return;
    if (this.large) {
      const rect = this.largeViewport?.getBoundingClientRect();
      const headerBottom = this.largeHeader?.getBoundingClientRect().bottom || 0;
      const visibleTop = window.visualViewport?.offsetTop || 0;
      this.style.setProperty("--tv-large-top", `${Math.max(visibleTop, headerBottom)}px`);
      this.style.setProperty("--tv-large-left", `${rect?.width > 0 ? Math.max(0, rect.left) : 0}px`);
      this.style.setProperty("--tv-large-right", `${rect?.width > 0 ? Math.max(0, window.innerWidth - rect.right) : 0}px`);
      return;
    }
    let node = this.parentNode;
    let editing = this.hasAttribute("data-edit-preview");
    while (node && node.localName !== "hui-panel-view") {
      editing ||= node.localName === "hui-card-options";
      node = node.parentNode || node.host;
    }
    this.toggleAttribute("data-panel", Boolean(node));
    if (node) {
      const top = Math.max(this.getBoundingClientRect().top, node.getBoundingClientRect().top, 0);
      const viewport = window.visualViewport?.height || window.innerHeight;
      this.style.setProperty("--tv-panel-height", `${Math.max(200, viewport - top - (editing ? 78 : 8))}px`);
    }
  }

  stopSubscription() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.connection?.removeEventListener?.("ready", this.onReconnect);
    this.connection = null;
  }

  async start() {
    const token = this.subscriptionToken = {};
    this.stopSubscription();
    this.connection = this._hass.connection;
    this.connection?.addEventListener?.("ready", this.onReconnect);
    globalThis.HaListManagerFrontendRefresh?.attach(this);
    this.day = this.day || this.today();
    try {
      const unsubscribe = await this.connection?.subscribeMessage?.(event => {
        if (token !== this.subscriptionToken) return;
        if (event?.data?.tv_guide_favorites) this.updateFavoriteRules(event.data.favorite_rules);
        else {
          if (!event?.data?.tv_remote_tuned) void this.load();
          void this.loadRequestedStation();
        }
      }, {
        type: `${API}/subscribe`, event_type: `${API}_tv_guide_changed`,
      });
      if (this.isConnected && token === this.subscriptionToken) {
        this.unsubscribe = unsubscribe;
      } else unsubscribe?.();
    } catch { /* The guide can load even if subscribing fails. */ }
    if (this.isConnected && token === this.subscriptionToken) this.onReconnect();
  }

  async loadRequestedStation() {
    if (!this._hass || !this.config.show_last_requested || this.config.target_mode !== "fixed" || !this.config.default_player) return;
    const request = this.stationRequest = {};
    try {
      const destinations = await this._hass.callWS({ type: `${API}/tv_guide/destinations`, language: this.language });
      if (!this.isConnected || request !== this.stationRequest) return;
      this.stationDestinations = destinations;
      const index = this.requestedStationIndex();
      this.frame?.querySelectorAll(".timeline-row").forEach((row, station) =>
        row.toggleAttribute("data-last-requested", station === index));
    } catch { /* The guide remains available if the marker cannot be refreshed. */ }
  }

  requestedStationIndex() {
    if (!this.config.show_last_requested) return -1;
    const marker = fixedStationTarget(this.config, this.stationDestinations || [])?.last_requested;
    return marker ? this.data?.stations.findIndex(channel => channel.feed === marker.feed && channel.id === marker.station) ?? -1 : -1;
  }

  async load(keepPosition = false) {
    const request = ++this.request;
    const day = this.day;
    const favoriteRules = this.favoriteRules;
    this.error = "";
    try {
      const data = await this._hass.callWS({ type: `${API}/tv_guide/programme`, day,
        language: this._hass.locale?.language || this._hass.language || "en" });
      if (this.isConnected && request === this.request) {
        if (this.favoriteRules === favoriteRules) this.updateFavoriteRules(data.favorite_rules);
        this.data = data;
        this.dataDay = day;
        this.liveDestinations = data.destinations || (data.players || []).map(name => ({ id: name, name }));
        this.dateRange = { first: data.first_day, last: data.last_day };
      }
    } catch (error) {
      if (this.isConnected && request === this.request) this.error = error.message || this.t("load_failed");
    }
    if (this.isConnected && request === this.request) this._render(false, keepPosition);
  }

  tick() {
    if (!this.day || !this._hass) return;
    const now = Date.now() / 1000;
    const minute = Math.floor(now / 60);
    const minuteChanged = this.clockMinute !== minute;
    this.clockMinute = minute;
    if (this.searchDialog?.open && this.guideSearch?.timingUntil <= now) this.updateSearchTiming(now);
    if (this.favoritesDialog?.open && this.guideFavorites?.timingUntil <= now) {
      const state = this.guideFavorites;
      if (this.updateGuideFavoritesTiming(state, now) && !state.request && !state.saving) {
        state.timingUntil = Math.min(state.timingUntil, now + 30);
        void this.loadGuideFavorites(state, false, true);
      }
    }
    if (minuteChanged && this.view !== "day") {
      const today = this.today();
      if (this.day !== today) {
        this.select(this.view, today);
        return;
      }
    }
    this.updateClock(now, minuteChanged);
    this.updateProgrammeTiming(now);
  }

  updateClock(now, updateProgrammes) {
    if (!this.data) return;
    if (this.nowLine) {
      const { start, end } = this.data;
      const inRange = now >= start && now < end;
      this.nowLine.hidden = !inRange;
      if (inRange) {
        const offset = (now - start) * this.hourWidth / 3600;
        this.nowLine.style.setProperty("--now-offset", `${offset}px`);
      }
    }
    if (updateProgrammes) {
      for (const programme of this.frame.querySelectorAll(".programme")) {
        const { start, end } = programme.dataset;
        programme.classList.toggle("live", Number(start) <= now && now < Number(end));
      }
    }
  }

  get timeZone() { return this._hass.config?.time_zone || "UTC"; }
  get language() { return haListManagerTvGuideCardTextLocale(this._hass); }
  get hourWidth() { return HOUR_WIDTHS[this.zoom] * TEXT_SCALES[this.textSize]; }
  getCardSize() { return this.config.collapsible && this.collapsed ? 1 : 7; }
  getGridOptions() { return { columns: 12, rows: "auto", min_columns: 6, min_rows: 1 }; }

  t(key, values = {}) { return haListManagerTvGuideCardText(`tv_guide.${key}`, values, this._hass); }

  today() {
    const parts = new Intl.DateTimeFormat("en", { timeZone: this.timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(Date.now());
    return ["year", "month", "day"].map(type => parts.find(part => part.type === type).value).join("-");
  }

  dateAtOffset(offset, day = this.today()) {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  }

  format(timestamp) {
    const locale = this.language;
    const zone = this.timeZone;
    if (this.timeFormat?.locale !== locale || this.timeFormat.zone !== zone) {
      this.timeFormat = { locale, zone, formatter: new Intl.DateTimeFormat(locale, {
        hour: "2-digit", minute: "2-digit", timeZone: zone,
      }) };
    }
    return this.timeFormat.formatter.format(timestamp * 1000);
  }

  select(view, day, { hit = null, keepTime = false } = {}) {
    this.view = view;
    this.locatedProgramme = hit;
    this.pendingProgrammeJump = !!hit;
    this.pendingJump = !keepTime;
    if (day !== this.day) {
      this.day = day;
      if (hit) this.data = null;
      void this.load(!hit);
    }
    this._render(!!hit, !hit);
  }

  click(event) {
    if (tvCardGroup.handleClick(this, event)) return;
    if (event.target === this.dialog) { this.dialog.close(); return; }
    if (event.target === this.searchDialog) { this.searchDialog.close(); return; }
    if (event.target === this.favoritesDialog) { this.favoritesDialog.close(); return; }
    if (event.target === this.favoriteConfirmDialog) { this.favoriteConfirmDialog.close(); return; }
    const node = event.target.closest("button");
    if (!node) return;
    const { action, view, station, show } = node.dataset;
    if (action === "guide-startup-accept") this.programmeWatchlist?.startup?.accept?.();
    else if (action === "guide-startup-cancel") this.programmeWatchlist?.startup?.cancel?.();
    else if (action === "collapse") {
      this.collapsed = !this.collapsed;
      if (this._hass && !this.hasAttribute("data-edit-preview")) {
        try { localStorage.setItem(this.collapseKey, this.collapsed ? "1" : "0"); }
        catch { /* Browser storage is optional. */ }
      }
      if (this.collapsed) this._render();
      else this.select("now", this.today());
    } else if (action === "fullscreen") {
      if (this.expanded) this.closeFullscreen();
      else void this.openFullscreen();
    } else if (action === "large") {
      const wasLarge = Boolean(this.large);
      if (this.expanded) void this.closeFullscreen().then(() => {
        if (this.isConnected && !this.expanded && Boolean(this.large) === wasLarge) this.setLarge(!wasLarge);
      });
      else this.setLarge(!wasLarge);
    } else if (action === "previous-day" || action === "next-day") {
      this.select("day", this.dateAtOffset(action === "previous-day" ? -1 : 1, this.day), { keepTime: true });
    } else if (action === "zoom-in") this.changeZoom(1);
    else if (action === "zoom-out") this.changeZoom(-1);
    else if (action === "text-smaller") this.changeTextSize(this.textSize - 1);
    else if (action === "text-larger") this.changeTextSize(this.textSize + 1);
    else if (action === "text-reset") this.changeTextSize(DEFAULT_TEXT_SIZE);
    else if (action === "close-details") this.dialog.close();
    else if (action === "guide-live") this.openLiveChooser();
    else if (action === "guide-search") this.openGuideSearch();
    else if (action === "guide-favorites") this.openGuideFavorites();
    else if (action === "guide-favorites-close") this.favoritesDialog.close();
    else if (action === "guide-favorite-view") this.setGuideFavoritesView(node.dataset.favoriteView);
    else if (action === "guide-favorite-more") void this.loadGuideFavorites(this.guideFavorites, true);
    else if (action === "guide-favorite-toggle") {
      const state = this.programmeWatchlist;
      if (state.favoriteOptions.length > 1) {
        state.scrollPositions.favorite = 0;
        this.showWatchlistPage("favorite");
      } else void this.updateGuideFavorite(state, state.favoriteOptions[0], node);
    }
    else if (action === "guide-favorite-choice") {
      const state = this.programmeWatchlist;
      void this.updateGuideFavorite(state, state.favoriteOptions[Number(node.dataset.index)], node);
    }
    else if (action?.startsWith("guide-favorite-")) void this.favoriteAction(action, node);
    else if (action === "guide-search-title") {
      const title = this.programmeWatchlist?.query;
      if (!title) return;
      const origin = { station: this.detailStation, programme: this.detailProgramme,
        trigger: this.guideTrigger, hit: this.programmeSearchHit, top: this.dialog.scrollTop };
      this.guideTrigger = null;
      this.dialog.close();
      this.openGuideSearch(title, origin);
      this.restoreModalScrollPosition();
    }
    else if (action === "guide-search-back") this.returnToProgrammeDetails();
    else if (action === "guide-search-close") this.searchDialog.close();
    else if (action === "guide-search-more") void this.searchProgrammes("later");
    else if (action === "guide-search-older") void this.searchProgrammes("older");
    else if (action === "guide-search-position") {
      const state = this.guideSearch;
      if (!state || state.request) return;
      const first = node.dataset.direction === "earlier";
      if (this.scrollToSearchResult(first ? 0 : state.anchor)) {
        state.atFirst = first;
        this.updateSearchPositionButton();
      } else void this.searchProgrammes(first ? "first" : "current");
    }
    else if (action === "guide-search-details") {
      const hit = this.guideSearch?.results.get(Number(node.dataset.index));
      if (hit) this.showProgramme(hit.station, hit.programme, node, hit);
    } else if (action === "guide-search-jump") {
      const hit = node.hasAttribute("data-from-details") ? this.programmeSearchHit : this.guideSearch?.results.get(Number(node.dataset.index));
      if (hit) this.showInProgramme(hit);
    }
    else if (action?.startsWith("watchlist-")) this.watchlistAction(action, node);
    else if (action === "retry") void this.load(true);
    else if (view) this.select(view, this.today());
    else if (station !== undefined && show !== undefined) this.openProgramme(Number(station), Number(show), node);
  }

  ownsFullscreen() { return document.fullscreenElement === this || this.getRootNode().fullscreenElement === this; }

  dashboardScrollers() {
    // Home Assistant dashboard views can scroll inside shadow roots.
    const page = new Set([document.scrollingElement || document.documentElement]);
    for (let node = this; node; node = node.parentElement || node.getRootNode().host) {
      const style = getComputedStyle(node);
      if (["auto", "scroll", "overlay"].some(value => value === style.overflowX || value === style.overflowY)) page.add(node);
    }
    return [...page];
  }

  openModal(dialog) {
    if (this.modalScrollLocks.length) {
      dialog.showModal();
      return;
    }
    const timeline = this.frame.querySelector(".timeline");
    const timelinePosition = timeline && { day: this.day, left: timeline.scrollLeft, top: timeline.scrollTop };
    const locks = this.dashboardScrollers().map(element => {
      const { style } = element;
      return { element, overflowX: style.overflowX, overflowY: style.overflowY,
        priorityX: style.getPropertyPriority("overflow-x"), priorityY: style.getPropertyPriority("overflow-y"),
        left: element.scrollLeft, top: element.scrollTop };
    });
    dialog.showModal();
    this.modalTimelinePosition = timelinePosition;
    this.modalScrollLocks = locks;
    for (const { element: { style } } of locks) {
      style.setProperty("overflow-x", "hidden");
      style.setProperty("overflow-y", "hidden");
    }
    this.restoreModalScrollPosition();
  }

  restoreModalScrollPosition() {
    for (const { element, left, top } of this.modalScrollLocks) {
      element.scrollLeft = left;
      element.scrollTop = top;
    }
    const saved = this.modalTimelinePosition;
    const timeline = this.frame?.querySelector(".timeline");
    if (timeline && saved && saved.day === this.day) {
      timeline.scrollLeft = saved.left;
      timeline.scrollTop = saved.top;
    }
  }

  unlockModalScroll() {
    if (!this.modalScrollLocks.length || this.dialog?.open || this.searchDialog?.open || this.favoritesDialog?.open
        || this.favoriteConfirmDialog?.open) return;
    for (const { element, overflowX, overflowY, priorityX, priorityY } of this.modalScrollLocks) {
      element.style.setProperty("overflow-x", overflowX, priorityX);
      element.style.setProperty("overflow-y", overflowY, priorityY);
    }
    this.restoreModalScrollPosition();
    this.modalScrollLocks = [];
    this.modalTimelinePosition = null;
  }

  applyGuideLink() {
    if (!this.isConnected || this.guideViewPath !== location.pathname || this.hasAttribute("data-edit-preview")) return;
    const requested = globalThis.HaListManagerWatchlistStreaming.guideMode(this.config.tv_guide_id);
    const next = requested === "normal" && tvCardGroup.hidesInDashboard(this) ? "large" : requested;
    const previous = this.linkedGuideMode;
    if (next === previous) return;
    this.linkedGuideMode = null;
    this.linkedGuideScroll = false;
    if (previous === "large") this.setLarge(false);
    if (previous === "fullscreen") void this.closeFullscreen();
    if (previous === "normal") {
      this.collapsed = this.linkedGuideCollapsed;
      this._render();
    }
    if (!next) return;
    this.linkedGuideMode = next;
    if (next === "fullscreen") {
      if (this.large) this.setLarge(false);
      if (!this.expanded) void this.openFullscreen({ native: false });
    } else {
      if (this.expanded) void this.closeFullscreen();
      if (next === "large") this.setLarge(true);
      else {
        this.setLarge(false);
        this.linkedGuideCollapsed = this.collapsed;
        this.collapsed = false;
        this.linkedGuideScroll = true;
        this._render();
      }
    }
  }

  closeGuideLink(mode) {
    if (this.linkedGuideMode !== mode) return;
    this.linkedGuideMode = null;
    globalThis.HaListManagerWatchlistStreaming.clearGuideLink(this.config.tv_guide_id);
  }

  setLarge(active, render = true) {
    if (Boolean(this.large) === active) return;
    this.preserveTimelinePosition();
    if (!active) this.closeGuideLink("large");
    this.large = active;
    if (active) {
      this.largeScrollPositions = this.dashboardScrollers().map(element =>
        ({ element, left: element.scrollLeft, top: element.scrollTop }));
      for (let node = this.parentNode; node; node = node.parentNode || node.host) {
        if (!this.largeViewport && node.matches?.("hui-view,hui-panel-view,hui-masonry-view,hui-sections-view")) {
          this.largeViewport = node;
        }
        if (node.localName === "hui-root") {
          this.largeHeader = node.shadowRoot?.querySelector(".header");
          break;
        }
      }
      if (this.largeViewport) this.resizeObserver?.observe(this.largeViewport);
      if (this.largeHeader) this.resizeObserver?.observe(this.largeHeader);
      this.previousOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      document.addEventListener("transitionend", this.onResize, true);
    } else {
      if (this.largeViewport) this.resizeObserver?.unobserve(this.largeViewport);
      if (this.largeHeader) this.resizeObserver?.unobserve(this.largeHeader);
      this.largeViewport = null;
      this.largeHeader = null;
      document.body.style.overflow = this.previousOverflow;
      document.removeEventListener("transitionend", this.onResize, true);
    }
    this.toggleAttribute("data-large", active);
    tvCardGroup.syncVisibility(this);
    if (render) this._render();
    if (!active) {
      for (const { element, left, top } of this.largeScrollPositions || []) {
        element.scrollLeft = left;
        element.scrollTop = top;
      }
      this.largeScrollPositions = null;
    }
  }

  async openFullscreen({ grouped = false, native = true } = {}) {
    if (!grouped) {
      const transition = tvCardGroup.fullscreen(this, true, { native });
      if (transition) return transition;
    }
    this.preserveTimelinePosition();
    this.fullscreenScrollPositions = this.dashboardScrollers().map(element =>
      ({ element, left: element.scrollLeft, top: element.scrollTop }));
    this.expanded = true;
    this.toggleAttribute("data-fullscreen", true);
    tvCardGroup.syncVisibility(this);
    this._render();
    if (grouped || !native || !this.requestFullscreen) return;
    try {
      await this.requestFullscreen();
      if (!this.isConnected || !this.expanded) {
        if (this.ownsFullscreen()) await document.exitFullscreen();
      } else this.nativeFullscreen = true;
    } catch { /* The card can still fill the viewport inside Home Assistant. */ }
  }

  async closeFullscreen(render = true, { grouped = false } = {}) {
    if (!grouped) {
      const transition = tvCardGroup.fullscreen(this, false, { render });
      if (transition) return transition;
    }
    if (!this.expanded) return;
    this.preserveTimelinePosition();
    this.closeGuideLink("fullscreen");
    const positions = this.fullscreenScrollPositions;
    const nativeExit = this.ownsFullscreen() ? document.exitFullscreen().catch(() => {}) : null;
    this.expanded = this.nativeFullscreen = false;
    this.removeAttribute("data-fullscreen");
    tvCardGroup.syncVisibility(this);
    if (!render) {
      this.fullscreenScrollPositions = null;
      return;
    }
    this._render();
    const restore = () => {
      if (!this.isConnected || this.fullscreenScrollPositions !== positions) return;
      for (const { element, left, top } of positions) {
        element.scrollLeft = left;
        element.scrollTop = top;
      }
      this.fullscreenScrollPositions = null;
    };
    // Native fullscreen can still be changing the viewport as the card returns to the layout.
    if (nativeExit) await nativeExit;
    restore();
  }

  openProgramme(station, show, trigger) {
    if (!this.data || this.dataDay !== this.day) return;
    const channel = this.data.stations[station];
    this.showProgramme(channel, channel.programmes[show], trigger);
  }

  showProgramme(channel, programme, trigger, searchHit = null) {
    this.programmeWatchlist?.startup?.controller.abort();
    this.detailProgramme = programme;
    this.detailStation = channel;
    this.programmeSearchHit = searchHit;
    const title = programme.title.trim();
    const numbered = /^(.+?)\s+\((\d+)\)$/.exec(title);
    const number = Number(numbered?.[2]);
    const possibleYear = number >= 1888 && number <= 2099;
    // A matching number in the subtitle or XMLTV episode metadata is language-independent.
    const episodeNumber = numbered && !possibleYear && [programme.subtitle, programme.episode].some(value =>
      value?.match(/\d+/g)?.some(digits => Number(digits) === number));
    const favoriteTitle = episodeNumber ? numbered[1] : title;
    const divider = favoriteTitle.search(/[:：]/);
    const seriesTitle = divider > 0 && favoriteTitle.slice(divider + 1).trim() ? favoriteTitle.slice(0, divider).trim() : "";
    const favoriteOptions = [{ title: favoriteTitle, series: false }];
    if (seriesTitle) favoriteOptions.unshift({ title: seriesTitle, series: true });
    const query = favoriteTitle.slice(0, 200);
    const shorter = (numbered && !episodeNumber && !possibleYear ? numbered[1]
      : query.split(/:\s+|\s+[–—-]\s+/, 1)[0]).trim().slice(0, 200);
    this.programmeWatchlist = { query, shorter, favoriteOptions, year: programme.year, episode: Boolean(programme.episode || episodeNumber), saving: false, searching: false,
      page: "programme", scrollPositions: {}, saved: new Map(), results: [], availability: new Map() };
    this.embeddedWatchlist = null;
    this.guideTrigger = trigger;
    const t = key => escape(this.t(key));
    const w = key => escape(this.wt(key));
    const standalone = this.standaloneProgramme;
    const liveAction = channel.feed && (standalone
      ? (standalone.canTune?.(channel) ?? true)
      : this.liveDestinations?.length || this.config.target_mode === "fixed");
    const countries = this.programmeCountries(programme.countries);
    const metadata = [programme.year, programme.genres?.join(", "), countries].filter(Boolean).join(" · ");
    const airDate = this.formatDate(programme.start);
    const showDate = airDate !== this.formatDate(Date.now() / 1000);
    this.dialog.innerHTML = `<header><div class="programme-heading">
      ${channel.logo ? `<img class="programme-logo" src="${escape(channel.logo)}" alt="" referrerpolicy="no-referrer">` : ""}
      <div class="programme-heading-copy"><p class="meta">${escape(channel.name)} ·
        ${showDate ? `<span class="programme-airdate">${escape(airDate)}</span> · ` : ""}<span class="programme-airtime">${escape(this.range(programme))}</span></p>
      <div class="programme-title-row"><h3 id="tv-programme-title">${escape(programme.title)}</h3>
        <div class="programme-title-actions">
          <button type="button" class="square programme-title-search" data-action="guide-search-title"
            title="${t("search_broadcasts")}" aria-label="${t("search_broadcasts")}">${icon("mdi:magnify")}</button>
          <button type="button" class="square programme-title-search" data-action="guide-favorite-toggle" disabled
            title="${t("favorite_add")}" aria-label="${t("favorite_add")}" aria-pressed="false">${icon("mdi:star-outline")}</button>
        </div>
      </div></div></div>
      <button type="button" data-action="watchlist-back" class="square" aria-label="${w("back")}" title="${w("back")}" hidden>${icon("mdi:arrow-left")}</button>
      <h3 id="tv-watchlist-page" tabindex="-1" hidden></h3>
      <div class="programme-actions">${liveAction ? `<button type="button" data-action="guide-live"
        aria-label="${escape(this.t("live_station", { station: channel.name }))}" title="${escape(this.t("live_station", { station: channel.name }))}">
        ${icon("mdi:television-play")}<span>${t("live_open")}</span></button>` : ""}
      <button type="button" data-action="close-details" class="square" aria-label="${t("close")}">${icon("mdi:close")}</button></div></header>
      <div class="programme-content">
        <div class="description">
        <p class="meta guide-favorite-status" role="status"></p>
        <p class="meta guide-live-feedback guide-live-status" role="status" hidden>${LIVE_STATUS_CONTENT}</p>
        ${this.liveStartupActions()}
        <div class="programme-info">
          ${metadata ? `<p class="meta programme-metadata">${escape(metadata)}</p>` : ""}
          <p class="meta programme-timing"></p>
        </div>
        ${programme.image ? `<img class="programme-preview" src="${escape(programme.image)}" alt="" referrerpolicy="no-referrer">` : ""}
        ${programme.subtitle ? `<strong>${escape(programme.subtitle)}</strong>` : ""}
        ${programme.description ? `<p>${escape(programme.description)}</p>` : `<p class="meta">${t("no_description")}</p>`}
        ${searchHit && !standalone ? `<button type="button" data-action="guide-search-jump" data-from-details>${t("show_in_programme")}</button>` : ""}</div>
        <section class="programme-watchlist" aria-label="${w("title")}">
          <h3>${w("title")}</h3>
          <form class="watchlist-search">
            <select name="kind" aria-label="${t("watchlist_media_type")}"><option value="all">${w("all_titles")}</option>
              <option value="movie">${w("films")}</option><option value="tv">${w("series")}</option></select>
            <input type="search" name="query" required maxlength="200" value="${escape(query)}" aria-label="${t("watchlist_search_query")}">
            <button type="submit" aria-label="${t("watchlist_search")}" title="${t("watchlist_search")}" disabled>
              <span>${t("watchlist_search")}</span>${icon("mdi:magnify")}</button>
          </form>
          <p class="meta watchlist-message" role="status" aria-live="polite"></p>
          <div class="watchlist-matches"></div>
        </section>
      </div><section class="watchlist-selection" hidden></section><section class="watchlist-embedded" hidden></section>
      <section class="guide-favorite-choices" hidden></section>
      <section class="guide-live" hidden></section>`;
    this.dialog.setAttribute("aria-labelledby", "tv-programme-title");
    this.openModal(this.dialog);
    this.updateProgrammeTiming();
    void this.updateGuideFavorite(this.programmeWatchlist);
    void this.loadWatchlistCatalog();
  }

  async openLiveChooser() {
    const state = this.programmeWatchlist;
    if (!state || state.page !== "programme" || state.loadingLive || state.tuning) return;
    const status = this.dialog.querySelector(".guide-live-status");
    const button = this.dialog.querySelector("[data-action=guide-live]");
    if (this.standaloneProgramme && !isProgrammeLive(this.detailProgramme)) {
      button.hidden = true;
      return;
    }
    state.loadingLive = true;
    button.setAttribute("aria-busy", "true");
    let destinations = this.liveDestinations || [];
    try {
      destinations = await this._hass.callWS({ type: `${API}/tv_guide/destinations`, language: this.language });
    } catch { /* The tune request still checks permissions and availability on the server. */ }
    finally {
      state.loadingLive = false;
      button.removeAttribute("aria-busy");
    }
    if (!this.activeWatchlist(state) || state.page !== "programme") return;
    state.liveChoices = destinations.filter(item => item.available !== false);
    const standalone = this.standaloneProgramme;
    const configured = liveDestination(standalone?.destination || this.config.default_player, state.liveChoices);
    if (this.config.target_mode === "fixed") {
      if (!configured) {
        this.setLiveStatus(status, this.t("live_target_unavailable"), true);
        return;
      }
      void this.sendLiveTune(configured, status, [button]);
      return;
    }
    const available = state.liveChoices;
    if (!available.length) {
      this.setLiveStatus(status, this.t("live_target_unavailable"), true);
      return;
    }
    let remembered;
    try { remembered = localStorage.getItem(LIVE_PLAYER_KEY); } catch { /* Storage is optional. */ }
    const player = standalone ? configured
      : configured || liveDestination(remembered, available) || (available.length === 1 ? available[0] : null);
    const w = key => escape(this.wt(key));
    const section = this.dialog.querySelector(".guide-live");
    section.innerHTML = `<form class="guide-live-form">
      <label>${w("play_player")}<select name="player" required>
        <option value="" ${player ? "" : "selected"} disabled>${w("play_choose_player")}</option>
        ${available.map(({ id, name, legacy }) => `<option value="${escape(id)}" ${player?.id === id ? "selected" : ""}>${escape(legacy ? `${name} (${this.t("live_legacy_script")})` : name)}</option>`).join("")}
      </select></label>
      <button type="submit" data-guide-tune>${icon("mdi:television-play")}${escape(this.t("live_submit"))}</button>
      <p class="meta guide-live-feedback" role="status" hidden>${LIVE_STATUS_CONTENT}</p>
      ${this.liveStartupActions()}</form>`;
    this.programmeWatchlist.scrollPositions.live = 0;
    this.showWatchlistPage("live");
  }

  liveStartupActions() {
    return `<div class="guide-startup-actions" hidden>
      <button type="button" data-action="guide-startup-accept">${escape(this.t("startup_accept"))}</button>
      <button type="button" data-action="guide-startup-cancel">${escape(this.t("startup_cancel"))}</button>
    </div>`;
  }

  setLiveStatus(status, message = "", failed = false) {
    status.toggleAttribute("data-error", failed);
    status.hidden = !message;
    status.querySelector("span").textContent = message;
  }

  tuneStation(form) {
    if (this.programmeWatchlist?.page !== "live") return;
    const player = this.programmeWatchlist.liveChoices?.find(item => item.id === form.elements.player.value);
    const status = form.querySelector("[role=status]");
    if (this.standaloneProgramme && !isProgrammeLive(this.detailProgramme)) {
      this.setLiveStatus(status, this.t("live_programme_ended"), true);
      return;
    }
    if (!player) {
      this.setLiveStatus(status, this.t("live_target_unavailable"), true);
      return;
    }
    void this.sendLiveTune(player, status, [form.querySelector("button"), form.elements.player,
      this.dialog.querySelector("[data-action=watchlist-back]")]);
  }

  async sendLiveTune(player, status, controls) {
    const state = this.programmeWatchlist;
    const station = this.detailStation;
    const programme = this.detailProgramme;
    if (!state || state.tuning || !station || !programme) return;
    const page = state.page;
    const focused = controls.find(control => control === this.shadowRoot.activeElement);
    const notice = this.dialog.querySelector(".guide-live-status");
    const actions = status.nextElementSibling;
    const controller = new AbortController();
    const startup = state.startup = { controller };
    this.setLiveStatus(notice);
    state.tuning = true;
    for (const control of controls) control.disabled = true;
    this.setLiveStatus(status, this.t("live_pending"));
    try {
      const request = { type: `${API}/tv_guide/tune`, language: this.language,
        ...(player.id === player.name ? { player: player.name } : { destination: player.id }),
        feed_id: station.feed, station_id: station.id, start: programme.start, title: programme.title };
      const result = await globalThis.HaListManagerTvStartup(
        phase => this._hass.callWS({ ...request, startup: phase || "check" }),
        async ({ target_id, job_id }, cancel) => {
          try {
            return await this._hass.callWS({ type: `${API}/tv_guide/startup`, target_id, job_id, cancel, language: this.language });
          } catch (error) {
            if (this._hass.connection?.connected !== false && error?.code !== 3) throw error;
          }
        },
        (phase, { accept, cancel, seconds } = {}) => {
          const wasHidden = actions.hidden;
          startup.accept = accept;
          startup.cancel = accept ? () => controller.abort() : cancel;
          actions.hidden = !startup.cancel;
          actions.querySelector("[data-action=guide-startup-accept]").hidden = !accept;
          this.setLiveStatus(status, phase === "sending" ? this.t("live_pending")
            : this.t(`startup_${phase}`, { target: player.name, seconds }), phase === "ask");
          if (focused && wasHidden && !actions.hidden) actions.querySelector("button:not([hidden])").focus({ preventScroll: true });
        }, controller.signal,
      );
      controller.signal.throwIfAborted();
      state.startup = null;
      if (!this.activeWatchlist(state)) return;
      if (result?.action === "cancelled") {
        this.setLiveStatus(status, this.t("startup_cancelled"));
        return;
      }
      if (!this.standaloneProgramme) {
        try { localStorage.setItem(LIVE_PLAYER_KEY, player.id); } catch { /* Storage is optional. */ }
      }
      this.setLiveStatus(status);
      if (state.page !== page) return;
      const { action, source } = result || {};
      if (this.config.close_details === "success" || (this.config.close_details === "tune" && action === "tune")) {
        this.dialog.close();
        return;
      }
      if (action) {
        const key = action === "open_app" ? "live_app_requested" : action === "script" ? "live_script_requested" : "live_channel_requested";
        this.setLiveStatus(notice, this.t(key, { source, target: player.name }));
      }
      if (page === "live") this.showWatchlistPage("programme");
    } catch (error) {
      if (this.activeWatchlist(state)) {
        const message = this.t("live_request_failed", { target: player.name });
        const detail = typeof error?.message === "string" ? error.message.trim() : "";
        const reason = detail && !/^unknown error[.!]?$/i.test(detail) ? detail : this.t("live_request_no_reason");
        if (controller.signal.aborted) this.setLiveStatus(status, this.t("startup_cancelled"));
        else this.setLiveStatus(status, error?.code === "play_url_open_failed" && detail ? detail : `${message} ${reason}`, true);
      }
    } finally {
      state.tuning = false;
      state.startup = null;
      actions.hidden = true;
      if (this.activeWatchlist(state)) {
        for (const control of controls) control.disabled = false;
        if (page === "programme" && state.page === page) focused?.focus({ preventScroll: true });
      }
    }
  }

  programmeCountries(values = []) {
    if (!values.length) return "";
    const regions = new Intl.DisplayNames(this.language, { type: "region" });
    const names = values.flatMap(value => /^[A-Z]{2}(?:\s*[,/]\s*[A-Z]{2})*$/.test(value)
      ? value.split(/\s*[,/]\s*/).map(code => regions.of(code))
      : value);
    return [...new Set(names)].join(", ");
  }

  updateProgrammeTiming(now = Date.now() / 1000) {
    if (!this.detailProgramme || !this.dialog.open) return;
    const liveButton = this.standaloneProgramme && this.dialog.querySelector("[data-action=guide-live]");
    if (liveButton) {
      liveButton.hidden = this.programmeWatchlist.page !== "programme" || !isProgrammeLive(this.detailProgramme, now);
    }
    const { start, end } = this.detailProgramme;
    const label = this.dialog.querySelector(".programme-timing");
    const key = now < start ? "starts_in" : "time_remaining";
    const minutes = Math.ceil(((now < start ? start : end) - now) / 60);
    const state = `${this.language}:${key}:${Math.max(0, minutes)}`;
    if (label.dataset.timing === state) return;
    label.dataset.timing = state;
    const duration = minutes > 0 ? this.formatProgrammeDuration(minutes) : "";
    const text = duration ? this.t(key, { duration }) : "";
    if (label.textContent !== text) label.textContent = text;
  }

  formatProgrammeDuration(minutes) {
    const parts = [
      [Math.floor(minutes / 1440), "day", "short"],
      [Math.floor(minutes / 60) % 24, "hour", "short"],
      [minutes % 60, "minute", "short"],
    ];
    return parts.filter(([value]) => value > 0).map(([value, unit, unitDisplay]) =>
      new Intl.NumberFormat(this.language, { style: "unit", unit, unitDisplay }).format(value)).join(" ");
  }

  async updateGuideFavorite(state, target = null, trigger = null) {
    if (!state || state.favoritePending) return;
    if (target?.favorite && (!await this.confirmFavoriteRemoval(target.title, trigger) || !this.activeWatchlist(state))) return;
    const button = this.dialog.querySelector("[data-action=guide-favorite-toggle]");
    state.favoritePending = true;
    state.favoriteError = "";
    button.disabled = true;
    if (state.page === "favorite") this.renderGuideFavoriteChoices(state);
    try {
      const options = target ? [target] : state.favoriteOptions;
      await Promise.all(options.map(async option => {
        const { favorite, favorite_rules: rules } = await this._hass.callWS({ type: `${API}/tv_guide/favorite`, language: this.language,
          title: option.title, series: option.series, ...(target ? { favorite: !option.favorite } : {}) });
        option.favorite = favorite;
        if (target && this.activeWatchlist(state)) this.updateFavoriteRules(rules);
      }));
      if (target && this.guideFavorites) this.guideFavorites.dirty = true;
    } catch (error) {
      state.favoriteError = error?.message || this.t("load_failed");
    } finally {
      state.favoritePending = false;
      if (this.activeWatchlist(state)) {
        const favorite = state.favoriteOptions.some(option => option.favorite);
        const label = this.t(state.favoriteOptions.length > 1 ? "favorite_choose" : favorite ? "favorite_remove" : "favorite_add");
        button.setAttribute("aria-label", label);
        button.title = label;
        button.setAttribute("aria-pressed", String(favorite));
        button.querySelector("ha-icon").setAttribute("icon", favorite ? "mdi:star" : "mdi:star-outline");
        button.disabled = false;
        this.dialog.querySelector(".description .guide-favorite-status").textContent = state.favoriteError;
        if (state.page === "favorite") {
          if (target && !state.favoriteError) this.showWatchlistPage("programme");
          else this.renderGuideFavoriteChoices(state);
        }
      }
    }
  }

  renderGuideFavoriteChoices(state) {
    const section = this.dialog.querySelector(".guide-favorite-choices");
    section.hidden = state.page !== "favorite";
    if (section.hidden) return;
    const t = key => escape(this.t(key));
    section.innerHTML = state.favoriteOptions.map((option, index) => `
      <button type="button" data-action="guide-favorite-choice" data-index="${index}"
        aria-pressed="${Boolean(option.favorite)}" ${state.favoritePending ? "disabled" : ""}>
        ${icon(option.favorite ? "mdi:star" : "mdi:star-outline")}
        <span><small>${t(option.series ? "favorite_series_title" : "favorite_full_title")}</small>
        <strong>${escape(option.title)}</strong></span>
      </button>`).join("") + `<p class="meta guide-favorite-status" role="status">${escape(state.favoriteError)}</p>`;
  }

  openGuideFavorites() {
    const t = key => escape(this.t(key));
    const state = this.guideFavorites = { view: "overview", rows: [], next: null, restoreFocus: true };
    this.favoritesDialog.innerHTML = `<header><h3 id="tv-favorites-heading" tabindex="-1">${t("favorites")}</h3>
      <button type="button" class="square" data-action="guide-favorites-close" aria-label="${t("close")}">${icon("mdi:close")}</button></header>
      <div class="guide-favorites-body">
        <div class="guide-favorites-views" role="group" aria-label="${t("favorites")}">
          <button type="button" data-action="guide-favorite-view" data-favorite-view="overview" aria-pressed="true">${t("favorites_overview")}</button>
          <button type="button" data-action="guide-favorite-view" data-favorite-view="timeline" aria-pressed="false">${t("favorites_timeline")}</button>
        </div>
        <p class="meta guide-favorite-status" role="status"></p><div class="guide-favorites-results"></div>
        <button type="button" data-action="guide-favorite-more" hidden>${t("favorites_more_broadcasts")}</button>
      </div>`;
    this.favoritesDialog.setAttribute("aria-labelledby", "tv-favorites-heading");
    this.openModal(this.favoritesDialog);
    void this.loadGuideFavorites(state);
  }

  setGuideFavoritesView(view) {
    const state = this.guideFavorites;
    if (!state || state.saving || state.view === view) return;
    state.view = view;
    state.rows = [];
    state.next = null;
    for (const button of this.favoritesDialog.querySelectorAll("[data-favorite-view]")) {
      button.setAttribute("aria-pressed", String(button.dataset.favoriteView === view));
    }
    this.renderGuideFavorites(state);
    this.favoritesDialog.scrollTop = 0;
    void this.loadGuideFavorites(state);
  }

  async loadGuideFavorites(state, more = false, keepPosition = false) {
    if (!state || (more && (state.request || state.saving || state.next === null))) return;
    const dialog = this.favoritesDialog;
    const status = dialog.querySelector(".guide-favorite-status");
    const moreButton = dialog.querySelector("[data-action=guide-favorite-more]");
    const timeline = state.view === "timeline";
    const request = state.request = {};
    const isCurrent = () => this.guideFavorites === state && dialog.open && state.request === request;
    moreButton.disabled = true;
    if (!keepPosition) status.textContent = this.t("loading");
    try {
      const command = timeline ? "favorites_timeline" : "favorites";
      const page = more ? { offset: state.next, as_of: state.asOf } : {};
      const response = await this._hass.callWS({ type: `${API}/tv_guide/${command}`, language: this.language, ...page });
      if (!isCurrent()) return;
      state.dirty = false;
      state.next = timeline ? response.next_offset : null;
      state.asOf = timeline ? response.as_of : null;
      const offset = more ? state.rows.length : 0;
      const rows = timeline ? response.results : response;
      const top = dialog.scrollTop;
      const focused = keepPosition && dialog.contains(this.shadowRoot.activeElement) ? this.shadowRoot.activeElement : null;
      const focusedTitle = focused?.dataset.index != null ? state.rows[Number(focused.dataset.index)]?.title : null;
      state.rows = more ? state.rows.concat(rows) : rows;
      this.renderGuideFavorites(state, offset);
      if (keepPosition) {
        dialog.scrollTop = top;
        const index = focusedTitle == null ? -1 : state.rows.findIndex(row => row.title === focusedTitle);
        if (index >= 0) dialog.querySelector(`[data-action="${focused.dataset.action}"][data-index="${index}"]`)?.focus({ preventScroll: true });
      }
      if (more && rows.length) {
        dialog.querySelector(`[data-action=guide-favorite-details][data-index="${offset}"]`)?.focus({ preventScroll: true });
      }
    } catch (error) {
      if (isCurrent()) status.textContent = error?.message || this.t("load_failed");
    } finally {
      if (isCurrent()) {
        state.request = null;
        moreButton.disabled = false;
      }
    }
  }

  renderGuideFavorites(state, offset = 0) {
    const t = key => escape(this.t(key));
    const timeline = state.view === "timeline";
    this.favoritesDialog.querySelector(".guide-favorite-status").textContent = state.rows.length ? ""
      : this.t(timeline ? "favorites_timeline_empty" : "favorites_empty");
    this.favoritesDialog.querySelector("[data-action=guide-favorite-more]").hidden = state.next === null;
    const results = this.favoritesDialog.querySelector(".guide-favorites-results");
    if (!offset) results.replaceChildren();
    const today = timeline ? this.today() : null;
    const dayFormat = timeline ? new Intl.DateTimeFormat(this.language, {
      timeZone: this.timeZone, weekday: "long", day: "2-digit", month: "2-digit", year: "numeric",
    }) : null;
    results.insertAdjacentHTML("beforeend", state.rows.slice(offset).map(({ title, next }, position) => {
      const index = offset + position;
      const dayHeading = timeline && next && next.day !== state.rows[index - 1]?.next?.day
        ? `<h4 class="guide-favorite-day" data-favorite-day>${next.day === today ? t("today") : escape(dayFormat.format(next.programme.start * 1000))}</h4>` : "";
      return `${dayHeading}<article class="guide-favorite-card" data-favorite-row="${index}">
        <div class="guide-favorite-station">${next ? this.station(next.station) : ""}</div>
        ${next ? `<button type="button" class="guide-favorite-title" data-action="guide-favorite-details" data-index="${index}">
          <strong>${escape(next.programme.title)}</strong>
          ${timeline && next.programme.subtitle && next.programme.subtitle !== next.programme.title
            ? `<span>${escape(next.programme.subtitle)}</span>` : ""}
          <small>${escape(timeline ? this.range(next.programme) : `${this.formatDate(next.programme.start)} · ${this.range(next.programme)}`)}<span class="guide-favorite-timing"></span></small>
        </button>` : `<div class="guide-favorite-title"><strong>${escape(title)}</strong><small>${t("favorite_no_broadcast")}</small></div>`}
        <div class="guide-favorite-actions">
        <button type="button" class="square" data-action="guide-favorite-search" data-index="${index}"
          aria-label="${t("search_broadcasts")}" title="${t("search_broadcasts")}">${icon("mdi:magnify")}</button>
        ${next ? `<button type="button" class="square" data-action="guide-favorite-jump" data-index="${index}"
          aria-label="${t("show_in_programme")}" title="${t("show_in_programme")}">${icon("mdi:arrow-right")}</button>` : ""}
        <button type="button" class="square" data-action="guide-favorite-remove" data-index="${index}"
          aria-label="${t("favorite_remove")}" title="${t("favorite_remove")}">${icon("mdi:star")}</button>
        </div></article>`;
    }).join(""));
    this.updateGuideFavoritesTiming(state);
  }

  updateGuideFavoritesTiming(state, now = Date.now() / 1000) {
    const timeline = state.view === "timeline";
    const results = this.favoritesDialog.querySelector(".guide-favorites-results");
    let heading, shown = 0, expired = false;
    state.timingUntil = Infinity;
    for (const element of results.children) {
      if (element.hasAttribute("data-favorite-day")) {
        heading = element;
        heading.hidden = true;
        continue;
      }
      const programme = state.rows[Number(element.dataset.favoriteRow)]?.next?.programme;
      const ended = programme && programme.end <= now;
      const live = programme && !ended && programme.start <= now;
      if (programme && !ended) state.timingUntil = Math.min(state.timingUntil, live ? programme.end : programme.start);
      if (ended && !timeline) expired = true;
      element.hidden = Boolean(timeline && ended);
      element.toggleAttribute("data-airing-now", Boolean(live));
      const label = element.querySelector(".guide-favorite-timing");
      if (label) label.textContent = live ? ` · ${this.t("search_live")}` : "";
      if (!element.hidden) {
        shown++;
        if (heading) heading.hidden = false;
      }
    }
    if (expired) state.timingUntil = Math.min(state.timingUntil, now + 1);
    if (timeline && !shown && state.next === null) {
      this.favoritesDialog.querySelector(".guide-favorite-status").textContent = this.t("favorites_timeline_empty");
    }
    return expired;
  }

  confirmFavoriteRemoval(title, trigger) {
    if (this.favoriteConfirmation) return Promise.resolve(false);
    const dialog = this.favoriteConfirmDialog;
    dialog.returnValue = "";
    const content = globalThis.HaListManagerDialogSections.removeConfirmation({
      title: this.t("favorite_remove_confirm"),
      message: this.t("favorite_remove_message", { title }),
      headingId: "tv-favorite-confirm-heading",
      messageId: "tv-favorite-confirm-message",
      icon: "mdi:playlist-remove",
      actions: `<button class="filled" value="remove">${escape(this.wt("confirm_remove"))}</button>
        <button value="cancel" autofocus>${escape(this.wt("cancel"))}</button>`,
    });
    dialog.innerHTML = `<form method="dialog">${content}</form>`;
    return new Promise(resolve => {
      this.favoriteConfirmation = { resolve, trigger };
      this.openModal(dialog);
    });
  }

  async favoriteAction(action, node) {
    const state = this.guideFavorites;
    const row = state?.rows[Number(node.dataset.index)];
    if (!row || state.saving || state.request) return;
    if (action === "guide-favorite-jump" && row.next) this.showInProgramme(row.next);
    else if (action === "guide-favorite-details" && row.next) {
      this.showProgramme(row.next.station, row.next.programme, node, row.next);
    }
    else if (action === "guide-favorite-search") {
      this.openGuideSearch(row.title.slice(0, 200), null, node);
      this.restoreModalScrollPosition();
    } else if (action === "guide-favorite-remove") {
      if (!await this.confirmFavoriteRemoval(row.title, node) || this.guideFavorites !== state || !this.favoritesDialog.open) return;
      const status = this.favoritesDialog.querySelector(".guide-favorite-status");
      state.saving = true;
      node.disabled = true;
      try {
        const { favorite_rules: rules } = await this._hass.callWS({ type: `${API}/tv_guide/favorite`, language: this.language, title: row.title, favorite: false });
        if (this.guideFavorites !== state || !this.favoritesDialog.open) return;
        this.updateFavoriteRules(rules);
        const index = state.rows.indexOf(row);
        if (state.view === "timeline") {
          await this.loadGuideFavorites(state);
          if (this.guideFavorites !== state || !this.favoritesDialog.open) return;
        } else {
          state.rows = state.rows.filter(item => item !== row);
          this.renderGuideFavorites(state);
        }
        const focus = this.favoritesDialog.querySelector(`[data-action=guide-favorite-remove][data-index="${Math.min(index, state.rows.length - 1)}"]`)
          || this.favoritesDialog.querySelector("#tv-favorites-heading");
        focus?.focus({ preventScroll: true });
      } catch (error) {
        if (this.guideFavorites === state && this.favoritesDialog.open) status.textContent = error?.message || this.t("load_failed");
      } finally {
        state.saving = false;
        node.disabled = false;
      }
    }
  }

  openGuideSearch(query = "", origin = null, trigger = origin?.trigger) {
    const t = key => escape(this.t(key));
    const alreadyOpen = this.searchDialog.open;
    this.guideSearch = { results: new Map(), next: null, previous: null, restoreFocus: true, origin,
      trigger: alreadyOpen ? this.guideSearch?.trigger : trigger };
    this.searchDialog.innerHTML = `<header>
      ${origin ? `<button type="button" class="square" data-action="guide-search-back"
        aria-label="${t("search_back_to_details")}" title="${t("search_back_to_details")}">${icon("mdi:arrow-left")}</button>` : ""}
      <h3 id="tv-search-heading">${t("search_programme")}</h3>
      <button type="button" class="square" data-action="guide-search-close" aria-label="${t("close")}" ${query ? "autofocus" : ""}>${icon("mdi:close")}</button></header>
      <div class="guide-search-body">
        <form class="guide-search-form">
          <input type="search" name="query" required maxlength="200" aria-label="${t("search_query")}" value="${escape(query)}" ${query ? "" : "autofocus"}>
          <button type="submit">${t("search_submit")}</button>
          <label><input type="checkbox" name="include_descriptions">${t("search_descriptions")}</label>
        </form>
        <p class="meta guide-search-status" role="status" aria-live="polite"></p>
        <button type="button" data-action="guide-search-position" hidden>
          <ha-icon aria-hidden="true"></ha-icon><span></span>
        </button>
        <div class="guide-search-scroll">
          <button type="button" data-action="guide-search-older" hidden>${t("search_older")}</button>
          <div class="guide-search-results"></div>
          <button type="button" data-action="guide-search-more" hidden>${escape(this.wt("more"))}</button>
        </div>
      </div>`;
    this.searchDialog.setAttribute("aria-labelledby", "tv-search-heading");
    this.searchDialog.querySelector(".guide-search-scroll").addEventListener("scroll", () => this.updateSearchPositionButton());
    if (alreadyOpen) this.searchDialog.querySelector("[autofocus]")?.focus({ preventScroll: true });
    else this.openModal(this.searchDialog);
    if (query) void this.searchProgrammes();
  }

  returnToProgrammeDetails() {
    const search = this.guideSearch;
    const origin = search?.origin;
    if (!origin) return;
    search.restoreFocus = false;
    this.searchDialog.close();
    const trigger = origin.trigger?.isConnected ? origin.trigger : this.frame.querySelector("[data-action=guide-search]");
    this.showProgramme(origin.station, origin.programme, trigger, origin.hit);
    this.dialog.scrollTop = origin.top;
    this.dialog.querySelector("[data-action=guide-search-title]")?.focus({ preventScroll: true });
    this.restoreModalScrollPosition();
  }

  async searchProgrammes(direction = null) {
    const state = this.guideSearch;
    if (!state || (direction && state.request)) return;
    const form = this.searchDialog.querySelector("form");
    const older = direction === "older";
    const later = direction === "later";
    const first = direction === "first";
    const centered = !direction || direction === "current";
    if ((older && state.previous == null) || (later && state.next == null)) return;
    const page = older ? { before: state.previous } : later ? { offset: state.next } : first ? { offset: 0 } : {};
    const fields = direction ? { ...state.fields, ...page } : {
      query: form.elements.query.value.trim(), include_descriptions: form.elements.include_descriptions.checked,
      include_past: true,
    };
    if (direction === "current") delete fields.as_of;
    if (!fields.query) return;

    const status = this.searchDialog.querySelector(".guide-search-status");
    const results = this.searchDialog.querySelector(".guide-search-results");
    const scroll = this.searchDialog.querySelector(".guide-search-scroll");
    const submit = form.querySelector("button");
    const moreButton = this.searchDialog.querySelector("[data-action=guide-search-more]");
    const olderButton = this.searchDialog.querySelector("[data-action=guide-search-older]");
    const focusedPager = (older || later) && this.shadowRoot.activeElement === (older ? olderButton : moreButton);
    if (!direction) {
      state.results.clear();
      state.previous = state.next = null;
      state.anchor = null;
      results.replaceChildren();
      moreButton.hidden = olderButton.hidden = true;
      this.updateSearchPositionButton();
      scroll.scrollTop = 0;
    }
    const request = state.request = {};
    const favoriteRules = this.favoriteRules;
    const isCurrent = () => this.guideSearch === state && state.request === request && this.searchDialog.open;
    submit.disabled = moreButton.disabled = olderButton.disabled = true;
    status.textContent = this.t("search_pending");
    try {
      const response = await this._hass.callWS({ type: `${API}/tv_guide/search`, language: this.language, ...fields });
      if (!isCurrent()) return;
      if (this.favoriteRules === favoriteRules) this.updateFavoriteRules(response.favorite_rules);
      const { as_of: asOf, offset, results: items } = response;
      if (centered) state.fields = { ...fields, as_of: asOf };
      if (first || centered) {
        state.results.clear();
        results.replaceChildren();
        state.atFirst = first;
      }
      if (!later) state.previous = response.previous_before;
      if (!older) state.next = response.next_offset;
      moreButton.hidden = state.next == null;
      olderButton.hidden = state.previous == null;
      status.textContent = items.length || state.results.size ? "" : this.t("search_empty");

      const index = older ? items.length - 1 : 0;
      // Absolute result indexes keep both action buttons bound to the same hit when prepending.
      const markup = items.map((hit, index) => {
        const resultIndex = offset + index;
        state.results.set(resultIndex, hit);
        return this.searchResult(hit, resultIndex);
      }).join("");
      results.insertAdjacentHTML(older ? "afterbegin" : "beforeend", markup);
      this.updateSearchTiming(Date.now() / 1000);
      const target = items.length && this.scrollToSearchResult(centered ? state.anchor : offset + index);
      if (target && focusedPager) target.focus({ preventScroll: true });
      this.updateSearchPositionButton();
    } catch (error) {
      if (isCurrent()) status.textContent = error?.message || this.t("load_failed");
    } finally {
      if (isCurrent()) {
        state.request = null;
        submit.disabled = moreButton.disabled = olderButton.disabled = false;
      }
    }
  }

  scrollToSearchResult(index) {
    if (index == null) return null;
    const scroll = this.searchDialog.querySelector(".guide-search-scroll");
    const target = scroll.querySelector(`.guide-search-details[data-index="${index}"]`);
    if (target) {
      scroll.scrollTop += target.closest(".guide-search-result").getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    }
    return target;
  }

  updateSearchTiming(now) {
    const state = this.guideSearch;
    let first = Infinity;
    let last = null;
    state.timingUntil = Infinity;
    for (const [index, { programme }] of state.results) {
      if (programme.start > now) state.timingUntil = Math.min(state.timingUntil, programme.start);
      if (programme.end > now) {
        state.timingUntil = Math.min(state.timingUntil, programme.end);
        first = Math.min(first, index);
      }
      last = Math.max(last ?? index, index);
    }
    state.anchor = first < Infinity ? first : state.next == null ? last : null;
    const current = state.results.get(first)?.programme;
    state.anchorLabel = current?.start <= now ? "search_jump_live"
      : current || state.next != null ? "search_jump_next" : "search_jump_latest";
    for (const button of this.searchDialog.querySelectorAll(".guide-search-details")) {
      const index = Number(button.dataset.index);
      const { programme } = state.results.get(index);
      const anchor = index === first;
      const live = programme.start <= now && now < programme.end;
      button.closest(".guide-search-result").toggleAttribute("data-search-anchor", anchor);
      if (anchor) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
      const timing = live ? this.t("search_live") : anchor ? this.t("search_next") : "";
      button.querySelector(".guide-search-timing").textContent = timing ? ` · ${timing}` : "";
    }
    this.updateSearchPositionButton();
  }

  updateSearchPositionButton() {
    const state = this.guideSearch;
    if (!state) return;
    const button = this.searchDialog.querySelector("[data-action=guide-search-position]");
    const scroll = this.searchDialog.querySelector(".guide-search-scroll");
    const anchor = state.anchor == null ? null : scroll.querySelector(`.guide-search-details[data-index="${state.anchor}"]`);
    const anchorAbove = anchor && anchor.closest(".guide-search-result").getBoundingClientRect().bottom
      <= scroll.getBoundingClientRect().top + 2;
    button.hidden = !state.results.size;
    if (button.hidden) return;
    const atFirst = state.results.has(0) && (scroll.scrollHeight > scroll.clientHeight + 1
      ? scroll.scrollTop <= 2 : state.atFirst);
    const showEarlier = !anchorAbove && !atFirst;
    const direction = showEarlier ? "earlier" : "current";
    if (button.dataset.direction !== direction) button.dataset.direction = direction;
    const arrow = showEarlier || anchorAbove ? "mdi:arrow-up" : "mdi:arrow-down";
    const glyph = button.querySelector("ha-icon");
    if (glyph.getAttribute("icon") !== arrow) glyph.setAttribute("icon", arrow);
    const label = this.t(showEarlier ? "search_earlier" : state.anchorLabel);
    const text = button.querySelector("span");
    if (text.textContent !== label) text.textContent = label;
  }

  searchResult({ programme, station }, index) {
    const date = this.formatDate(programme.start);
    return `<article class="guide-search-result">
      <button type="button" class="guide-search-details" data-action="guide-search-details" data-index="${index}">
        ${station.logo ? `<img src="${escape(station.logo)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : icon("mdi:television")}
        <span><strong>${escape(programme.title)}${this.favoriteStar(programme)}</strong>
          ${programme.subtitle ? `<span>${escape(programme.subtitle)}</span>` : ""}
          <small>${escape(`${station.name} · ${date} · ${this.range(programme)}`)}<span class="guide-search-timing"></span></small></span>
      </button>
      ${this.standaloneProgramme ? "" : `<button type="button" data-action="guide-search-jump" data-index="${index}">${escape(this.t("show_in_programme"))}</button>`}
    </article>`;
  }

  formatDate(timestamp) {
    const locale = this.language;
    const zone = this.timeZone;
    if (this.dateFormat?.locale !== locale || this.dateFormat.zone !== zone) {
      this.dateFormat = { locale, zone, formatter: new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: "medium" }) };
    }
    return this.dateFormat.formatter.format(timestamp * 1000);
  }

  showInProgramme(hit) {
    if (this.guideSearch) this.guideSearch.restoreFocus = false;
    if (this.guideFavorites) this.guideFavorites.restoreFocus = false;
    this.guideTrigger = null;
    this.dialog.close();
    this.searchDialog.close();
    this.favoritesDialog.close();
    this.unlockModalScroll();
    this.select("day", hit.day, { hit });
  }

  locateProgramme() {
    const hit = this.locatedProgramme;
    if (!hit || !this.data || this.error) return;
    const station = this.data.stations.findIndex(channel => channel.feed === hit.station.feed && channel.id === hit.station.id);
    const shows = this.data.stations[station]?.programmes;
    const index = shows?.findIndex(programme => programme.start === hit.programme.start && programme.title === hit.programme.title);
    const target = this.frame.querySelector(`[data-station="${station}"][data-show="${index}"]`);
    target?.classList.add("located-programme");
    if (!this.pendingProgrammeJump) return;
    if (target && !target.getClientRects().length) return;
    this.pendingProgrammeJump = false;
    if (!target) {
      const status = this.frame.querySelector(".guide-jump-status");
      if (status) status.textContent = this.t("search_result_unavailable");
      this.frame.querySelector("[data-action=guide-search]")?.focus({ preventScroll: true });
      return;
    }
    const timeline = target.closest(".timeline");
    const left = (Math.max(this.data.start, hit.programme.start) - this.data.start) * this.hourWidth / 3600;
    timeline.scrollLeft = left - this.timelineCenterOffset(timeline) / 2;
    const row = target.getBoundingClientRect();
    const bounds = timeline.getBoundingClientRect();
    timeline.scrollTop += row.top + row.height / 2 - bounds.top - timeline.clientHeight / 2;
    timeline.scrollIntoView({ block: "nearest", inline: "nearest" });
    target.focus({ preventScroll: true });
  }

  wt(key, values = {}) { return haListManagerTvGuideCardText(`watchlist.${key}`, values, this._hass); }

  watchlistRequest(action, fields = {}) {
    return this._hass.callWS({ type: `${API}/watchlist/${action}`, language: this.language, ...fields });
  }

  activeWatchlist(state) { return this.dialog.open && this.programmeWatchlist === state; }

  async loadWatchlistCatalog() {
    const state = this.programmeWatchlist;
    state.error = "";
    this.renderWatchlistLookup();
    try {
      const data = await this.watchlistRequest("catalog");
      if (!this.activeWatchlist(state)) return;
      state.configured = data.configured;
      if (state.region !== data.region) state.availability.clear();
      state.region = data.region;
      state.subscriptions = data.subscriptions;
      state.saved = new Map(data.titles.map(title => [titleKey(title), title]));
    } catch (error) {
      if (!this.activeWatchlist(state)) return;
      state.error = error?.message || this.wt("load_failed");
    }
    this.renderWatchlistLookup();
    void this.loadSelectedAvailability(state);
  }

  async searchWatchlist(more = false) {
    const state = this.programmeWatchlist;
    if (!state?.configured || state.searching || state.saving) return;
    const form = this.dialog.querySelector(".watchlist-search");
    const fields = more ? { ...state.lastSearch, page: state.lastSearch.page + 1 }
      : { query: form.elements.query.value.trim(), kind: form.elements.kind.value, page: 1 };
    if (!fields.query) return;
    state.searching = true;
    state.error = "";
    if (!more) {
      state.results = [];
      state.selected = null;
      state.lastSearch = null;
      state.scrollPositions.results = 0;
      if (state.page === "results") this.dialog.scrollTop = 0;
    }
    if (state.page !== "results") this.showWatchlistPage("results");
    else this.renderWatchlistLookup();
    try {
      let result = await this.watchlistRequest("search", fields);
      if (!this.activeWatchlist(state)) return;
      if (!more && !result.results.length && !result.more && fields.query === state.query && state.shorter !== state.query && state.shorter) {
        fields.query = state.shorter;
        result = await this.watchlistRequest("search", fields);
        if (!this.activeWatchlist(state)) return;
        form.elements.query.value = fields.query;
      }
      const query = searchName(fields.query);
      const year = [state.query, state.shorter].some(name => searchName(name) === query) ? state.year : undefined;
      const ranked = row => {
        const exact = searchName(row.title) === query || (Boolean(year) && searchName(row.original_title) === query);
        return 4 * Number(exact) + 2 * Number(state.episode && row.kind === "tv")
          + Number(Boolean(year) && exact && titleYear(row) === year);
      };
      const byRank = (a, b) => ranked(b) - ranked(a);
      const results = year ? result.results : result.results.slice().sort(byRank);
      const merged = new Map([...state.results, ...results].map(title => [titleKey(title), title]));
      state.results = [...merged.values()];
      if (year) state.results.sort(byRank);
      state.lastSearch = fields;
      state.more = result.more;
    } catch (error) {
      if (!this.activeWatchlist(state)) return;
      state.error = error?.message || this.wt("load_failed");
    } finally {
      if (this.activeWatchlist(state)) {
        state.searching = false;
        this.renderWatchlistLookup();
      }
    }
  }

  watchlistAction(action, node) {
    const state = this.programmeWatchlist;
    if (!state || state.saving || state.tuning || (state.page === "favorite" && state.favoritePending)) return;
    if (action === "watchlist-back") {
      if (state.page === "embedded") {
        this.embeddedWatchlist = null;
        this.dialog.querySelector(".watchlist-embedded").replaceChildren();
        this.showWatchlistPage("title");
        void this.loadWatchlistCatalog();
      } else if (state.page === "title") this.showWatchlistPage(state.selectionFrom);
      else if (state.page === "results" || state.page === "live" || state.page === "favorite") {
        state.error = "";
        this.showWatchlistPage("programme");
      }
      return;
    }
    if (state.searching) return;
    if (action === "watchlist-more") void this.searchWatchlist(true);
    else if (action === "watchlist-select") {
      state.selected = state.visibleResults[Number(node.dataset.index)];
      if (!state.selected) return;
      state.selectionFrom = state.page;
      state.scrollPositions.title = 0;
      state.error = "";
      this.showWatchlistPage("title");
      void this.loadSelectedAvailability(state);
    } else if (action === "watchlist-retry-availability") {
      void this.loadSelectedAvailability(state);
    } else if (action === "watchlist-add" && state.selected && !state.saved.has(titleKey(state.selected))) {
      void this.addWatchlistTitle(state);
    } else if (action === "watchlist-open" && state.selected && state.saved.has(titleKey(state.selected))) {
      void this.openSavedWatchlistTitle(state);
    }
  }

  showWatchlistPage(page) {
    const state = this.programmeWatchlist;
    const previous = state.page;
    if (page !== previous) state.startup?.controller.abort();
    state.scrollPositions[previous] = this.dialog.scrollTop;
    state.page = page;
    this.renderWatchlistLookup();
    this.dialog.scrollTop = state.scrollPositions[page] || 0;
    const previousResult = previous === "title" &&
      this.dialog.querySelector('.watchlist-result[aria-pressed="true"]');
    const focus = previousResult || this.dialog.querySelector(page === "programme"
      ? (previous === "live" ? "[data-action=guide-live]"
        : previous === "favorite" ? "[data-action=guide-favorite-toggle]" : ".watchlist-search input") : "#tv-watchlist-page");
    focus?.focus({ preventScroll: true });
  }

  async loadSelectedAvailability(state) {
    const title = state.selected;
    if (!title || !state.configured || !state.region) return;
    const key = titleKey(title);
    const previous = state.availability.get(key);
    if (previous?.pending || (previous?.record && !previous.record.stale && !previous.error)) return;
    const entry = { ...previous, pending: true, error: "" };
    state.availability.set(key, entry);
    const update = () => {
      if (!this.activeWatchlist(state) || state.availability.get(key) !== entry) return false;
      if (state.page === "title" && state.selected && titleKey(state.selected) === key) this.paintSelectedAvailability(state);
      return true;
    };
    update();
    const fields = { kind: title.kind, media_id: title.id };
    try {
      const cached = await this.watchlistRequest("availability", { ...fields, cached_only: true });
      if (cached.region !== state.region) return;
      entry.record = cached.record;
      if (!update() || (entry.record && !entry.record.stale)) return;
      const result = await this.watchlistRequest("availability", fields);
      if (result.region === state.region) entry.record = result.record;
    } catch (error) {
      entry.error = error?.message || this.wt("load_failed");
    } finally {
      entry.pending = false;
      update();
    }
  }

  paintSelectedAvailability(state, expanded = false) {
    const section = this.dialog.querySelector(".watchlist-availability");
    if (!section) return;
    const open = expanded || section.querySelector("details")?.open;
    const entry = state.availability.get(titleKey(state.selected));
    const data = entry?.record?.data;
    const w = (key, values) => escape(this.wt(key, values));
    const country = state.region ? new Intl.DisplayNames([this.language], { type: "region" }).of(state.region) : "";
    const label = `${w("where_to_watch")}${country ? ` · ${escape(country)}` : ""}`;
    if (!state.region) {
      section.innerHTML = `<h5>${label}</h5><p class="meta">${w("choose_streaming_region")}</p>`;
      return;
    }
    const providerGroup = (key, providers) => providers.length ? `<div><dt>${w(key)}</dt><dd>${providers.map(provider =>
      `<span class="watchlist-provider">${/^\/[A-Za-z0-9]+\.(jpg|jpeg|png|webp)$/.test(provider.logo || "")
        ? `<img src="https://image.tmdb.org/t/p/w45${escape(provider.logo)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}
        ${escape(provider.name)}${provider.withAds ? ` <small>· ${w("provider_with_ads")}</small>` : ""}</span>`).join("")}</dd></div>` : "";
    const offers = globalThis.HaListManagerWatchlistProviders.groups(data?.groups || {}, state.subscriptions);
    const main = providerGroup("in_my_subscriptions", offers.mine)
      + providerGroup("in_household_subscriptions", offers.shared)
      + providerGroup("provider_free", offers.free)
      + (offers.hasSubscriptions ? "" : providerGroup("provider_flatrate", offers.flatrate));
    const rest = (offers.hasSubscriptions ? ["flatrate", "rent", "buy"] : ["rent", "buy"])
      .map(type => providerGroup(`provider_${type}`, offers[type])).join("");
    section.innerHTML = `<h5>${label}</h5>
      ${main ? `<dl>${main}</dl>` : ""}
      ${rest ? `<details ${open ? "open" : ""}><summary>${w("other_providers")}</summary><dl>${rest}</dl></details>` : ""}
      ${data && !main && !rest ? `<p class="meta">${w("no_streaming_providers", { country })}</p>` : ""}
      ${entry?.pending ? `<p class="meta" role="status">${w("loading_availability")}</p>` : ""}
      ${entry?.error ? `<p role="status">${escape(entry.error)}</p><button type="button" data-action="watchlist-retry-availability">${w("retry")}</button>` : ""}
      ${data ? `<p class="meta">${state.selected.kind === "tv" ? `${escape(this.t("watchlist_series_availability"))} · ` : ""}JustWatch
        ${/^https:\/\/www\.themoviedb\.org\//.test(data.link || "") ? ` · <a href="${escape(data.link)}" target="_blank" rel="noopener noreferrer">${w("provider_details")}</a>` : ""}</p>` : ""}`;
  }

  async addWatchlistTitle(state) {
    const title = state.selected;
    state.saving = true;
    state.error = "";
    this.renderWatchlistLookup();
    try {
      const data = await this.watchlistRequest("title", { action: "add", kind: title.kind, media_id: title.id });
      if (!this.activeWatchlist(state)) return;
      state.saved = new Map(data.titles.map(item => [titleKey(item), item]));
    } catch (error) {
      if (!this.activeWatchlist(state)) return;
      state.error = error?.message || this.wt("load_failed");
    } finally {
      if (this.activeWatchlist(state)) {
        state.saving = false;
        this.renderWatchlistLookup();
        this.dialog.querySelector(".watchlist-selection button")?.focus({ preventScroll: true });
      }
    }
  }

  async openSavedWatchlistTitle(state) {
    const title = state.selected;
    try {
      await import("./ha-list-manager-watchlist-card.js");
    } catch {
      if (this.activeWatchlist(state)) {
        state.error = this.wt("load_failed");
        this.renderWatchlistLookup();
      }
      return;
    }
    if (!this.activeWatchlist(state) || title !== state.selected || this.embeddedWatchlist) return;
    const card = document.createElement(WATCHLIST_CARD);
    card.setConfig({ type: `custom:${WATCHLIST_CARD}`, remember_position: false, collapsible: false, icon_expand: false, show_expand: false });
    card.initialTitle = title;
    card.hass = this._hass;
    this.embeddedWatchlist = card;
    const embedded = this.dialog.querySelector(".watchlist-embedded");
    embedded.replaceChildren(card);
    state.scrollPositions.embedded = 0;
    this.showWatchlistPage("embedded");
  }

  renderWatchlistLookup() {
    const state = this.programmeWatchlist;
    const { page, selected: title } = state;
    const form = this.dialog.querySelector(".watchlist-search");
    const w = key => escape(this.wt(key));
    const t = key => escape(this.t(key));
    const programme = page === "programme";
    const results = page === "results";
    this.dialog.querySelector(".programme-heading").hidden = !programme;
    this.dialog.querySelector("[data-action=watchlist-back]").hidden = programme;
    this.dialog.querySelector("[data-action=watchlist-back]").disabled = state.saving || Boolean(state.tuning);
    const liveButton = this.dialog.querySelector("[data-action=guide-live]");
    if (liveButton) liveButton.hidden = !programme || Boolean(this.standaloneProgramme && !isProgrammeLive(this.detailProgramme));
    const heading = this.dialog.querySelector("#tv-watchlist-page");
    heading.hidden = programme;
    heading.textContent = programme ? "" : results ? this.wt("title")
      : page === "live" ? this.t("live_station", { station: this.detailStation.name })
      : page === "favorite" ? this.t("favorite_choose") : title?.title || "";
    this.dialog.setAttribute("aria-labelledby", programme ? "tv-programme-title" : heading.id);
    this.dialog.querySelector(".programme-content").hidden = !programme && !results;
    this.dialog.querySelector(".description").hidden = !programme;
    this.dialog.querySelector(".programme-watchlist h3").hidden = !programme;
    this.dialog.querySelector(".watchlist-embedded").hidden = page !== "embedded";
    this.dialog.querySelector(".guide-live").hidden = page !== "live";
    this.renderGuideFavoriteChoices(state);
    form.querySelector("button").disabled = !state.configured || state.searching || state.saving;
    const message = this.dialog.querySelector(".watchlist-message");
    message.textContent = (results || state.configured === undefined ? state.error : "")
      || (results && state.searching ? this.wt("searching")
      : state.configured === false ? this.wt("setup") : results && state.lastSearch ? this.wt(state.results.length ? "online_results" : "no_matches")
      : state.configured === undefined ? this.wt("loading") : "");
    const localMatch = title => [title.title, title.original_title].some(name => {
      const value = searchName(name);
      return value && (value === searchName(state.query) || value === searchName(state.shorter));
    });
    state.visibleResults = results ? state.results : programme ? [...state.saved.values()].filter(localMatch) : [];
    const metadata = title =>
      [title.kind === "tv" ? this.t("watchlist_series") : this.wt("film"), titleYear(title)].filter(Boolean).join(" · ");
    const matches = this.dialog.querySelector(".watchlist-matches");
    matches.innerHTML = `${programme && state.visibleResults.length ? `<p class="meta">${t("watchlist_local_matches")}</p>` : ""}
      ${state.visibleResults.map((title, index) => `<button type="button" class="watchlist-result" data-action="watchlist-select" data-index="${index}"
        aria-pressed="${titleKey(title) === (state.selected && titleKey(state.selected))}" ${state.searching || state.saving ? "disabled" : ""}>
        ${/^\/[A-Za-z0-9]+\.(jpg|jpeg|png|webp)$/.test(title.poster || "") ? `<img src="https://image.tmdb.org/t/p/w92${escape(title.poster)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : icon(title.kind === "tv" ? "mdi:television" : "mdi:movie-outline")}
        <span><strong>${escape(title.title)}</strong><small>${escape(metadata(title))}</small>
        ${state.saved.has(titleKey(title)) ? `<small class="watchlist-saved">${t("watchlist_saved")}</small>` : ""}</span></button>`).join("")}
      ${results && state.lastSearch && state.more ? `<button type="button" data-action="watchlist-more" ${state.searching || state.saving ? "disabled" : ""}>${w("more")}</button>` : ""}`;
    const selection = this.dialog.querySelector(".watchlist-selection");
    selection.hidden = page !== "title";
    if (selection.hidden) return;
    const saved = title && state.saved.has(titleKey(title));
    const expanded = title && selection.dataset.selectedTitle === titleKey(title)
      && selection.querySelector(".watchlist-availability details")?.open;
    selection.dataset.selectedTitle = title ? titleKey(title) : "";
    selection.innerHTML = title ? `<p class="meta">${escape(metadata(title))}</p>
      ${state.configured ? `<section class="watchlist-availability"></section>` : ""}
      ${title.overview ? `<p>${escape(title.overview)}</p>` : ""}
      ${state.saving || state.error ? `<p class="meta" role="status">${state.error ? escape(state.error) : w("saving")}</p>` : ""}
      <button type="button" data-action="watchlist-${saved ? "open" : "add"}" ${state.searching || state.saving || (!saved && !state.configured) ? "disabled" : ""}>${w(saved ? "open_saved" : "add")}</button>` : "";
    if (title) this.paintSelectedAvailability(state, expanded);
  }

  range(programme) { return `${this.format(programme.start)}–${this.format(programme.end)}`; }

  timeOnDay(minutes) {
    const guess = this.data.start + minutes * 60;
    const clock = new Intl.DateTimeFormat("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const displayed = eveningMinutes(clock.format(guess * 1000));
    // Correct for clock changes since midnight. During a skipped hour, use the time after the change.
    const correction = ((minutes - displayed + 2160) % 1440) - 720;
    const adjusted = guess + correction * 60;
    return eveningMinutes(clock.format(adjusted * 1000)) === minutes ? adjusted : guess;
  }

  anchorTime() {
    const { start, end } = this.data;
    if (this.view === "day") return start;
    if (this.view === "now") return Math.max(start, Math.min(end, Date.now() / 1000));
    const primetime = eveningMinutes(this.config.primetime_start);
    const target = primetime === null ? this.timeOnDay(19 * 60) : this.timeOnDay(primetime) - 3600;
    return Math.max(start, Math.min(end, target));
  }

  changeZoom(step) {
    const timeline = this.frame.querySelector(".timeline");
    const next = Math.max(0, Math.min(HOUR_WIDTHS.length - 1, this.zoom + step));
    if (!timeline || next === this.zoom) return;
    const offset = this.timelineCenterOffset(timeline);
    const centeredTime = (timeline.scrollLeft + offset) / this.hourWidth;
    const scrollTop = timeline.scrollTop;
    this.zoom = next;
    this.updateTimelineWidth(timeline);
    timeline.scrollLeft = centeredTime * this.hourWidth - offset;
    timeline.scrollTop = scrollTop;
    const smaller = this.frame.querySelector("[data-action=zoom-out]");
    const larger = this.frame.querySelector("[data-action=zoom-in]");
    const active = this.shadowRoot.activeElement;
    smaller.disabled = next === 0;
    larger.disabled = next === HOUR_WIDTHS.length - 1;
    if (active?.disabled) (larger.disabled ? smaller : larger).focus({ preventScroll: true });
  }

  timelineCenterOffset(timeline) {
    return (timeline.clientWidth - timeline.querySelector(".timeline-head .station").offsetWidth) / 2;
  }

  updateTimelineWidth(timeline) {
    timeline.style.setProperty("--time-width", `${(this.data.end - this.data.start) / 3600 * this.hourWidth}px`);
    timeline.style.setProperty("--half-hour", `${this.hourWidth / 2}px`);
    this.updateClock(Date.now() / 1000, false);
  }

  changeTextSize(size) {
    const next = Math.max(0, Math.min(TEXT_SCALES.length - 1, size));
    if (next === this.textSize) return;
    const timeline = this.frame.querySelector(".timeline");
    const visible = Boolean(timeline?.clientWidth);
    const widthBefore = this.hourWidth;
    const centeredTime = visible ? (timeline.scrollLeft + this.timelineCenterOffset(timeline)) / widthBefore : 0;
    const scrollTop = timeline?.scrollTop || 0;
    const active = this.shadowRoot.activeElement;
    this.textSize = next;
    try {
      if (next === DEFAULT_TEXT_SIZE) localStorage.removeItem(TEXT_SIZE_KEY);
      else localStorage.setItem(TEXT_SIZE_KEY, String(next));
    } catch { /* Changing the size still works without browser storage. */ }
    this.style.setProperty("--tv-text-scale", TEXT_SCALES[next]);
    if (timeline) {
      this.updateTimelineWidth(timeline);
      if (visible) {
        timeline.scrollLeft = centeredTime * this.hourWidth - this.timelineCenterOffset(timeline);
        timeline.scrollTop = scrollTop * this.hourWidth / widthBefore;
      }
    }
    const smaller = this.frame.querySelector("[data-action=text-smaller]");
    const larger = this.frame.querySelector("[data-action=text-larger]");
    smaller.disabled = next === 0;
    larger.disabled = next === TEXT_SCALES.length - 1;
    this.frame.querySelector("[data-action=text-reset]").disabled = next === DEFAULT_TEXT_SIZE;
    if (active?.disabled) (larger.disabled ? smaller : larger).focus({ preventScroll: true });
  }

  station(channel) {
    const mode = this.config.station_display;
    const name = escape(channel.name);
    if (mode === "name" || (mode === "logo" && !channel.logo)) return `<strong>${name}</strong>`;
    const logo = channel.logo
      ? `<img src="${escape(channel.logo)}" alt="${mode === "logo" ? name : ""}" loading="lazy" referrerpolicy="no-referrer">`
      : icon("mdi:television");
    return mode === "logo" ? logo : `${logo}<strong>${name}</strong>`;
  }

  showButton(programme, station, index, geometry) {
    const range = this.range(programme);
    const label = `${range} · ${programme.title}`;
    return `<button type="button" class="programme" data-station="${station}" data-show="${index}"
        ${this.isMarkedFavorite(programme.favorite_key) ? "data-favorite-programme" : ""}
        data-start="${programme.start}" data-end="${programme.end}"
        title="${escape(label)}" ${geometry}>
      <small>${escape(range)}</small><strong>${escape(programme.title)}${this.favoriteStar(programme)}</strong></button>`;
  }

  isMarkedFavorite(key) {
    const rules = this.favoriteRules;
    if (!rules || !key) return false;
    if (Object.hasOwn(rules, key)) return true;
    const divider = key.indexOf(":");
    return divider > 0 && Boolean(key.slice(divider + 1).trim()) && rules[key.slice(0, divider).trim()] === true;
  }

  updateFavoriteRules(rules) {
    if (!rules) return;
    this.favoriteRules = rules;
    for (const star of this.shadowRoot.querySelectorAll("[data-favorite-key]")) {
      const favorite = this.isMarkedFavorite(star.dataset.favoriteKey);
      star.hidden = !favorite;
      star.closest(".programme")?.toggleAttribute("data-favorite-programme", favorite);
    }
  }

  favoriteStar(programme) {
    const key = programme.favorite_key;
    if (!key) return "";
    return `<span class="programme-favorite-star" data-favorite-key="${escape(key)}" role="img"
      aria-label="${escape(this.t("favorite_marker"))}"${this.isMarkedFavorite(key) ? "" : " hidden"}>★</span>`;
  }

  renderProgramme() {
    const t = key => escape(this.t(key));
    const error = this.error ? `<p role="alert">${escape(this.error)}</p><button type="button" data-action="retry">${t("retry")}</button>` : "";
    const loading = `<p role="status">${t("loading")}</p>`;
    const staleDay = this.dataDay !== this.day;
    if (!this.data || (staleDay && !this.data.selected)) return error || loading;
    if (!this.data.selected) return `<p class="meta">${t("setup")}</p>`;
    const { start, end } = this.data;
    const hourWidth = this.hourWidth;
    const width = (end - start) / 3600 * hourWidth;
    const primetimeStart = eveningMinutes(this.config.primetime_start);
    const primetimeEnd = eveningMinutes(this.config.primetime_end);
    let primetimeLine = "", primetimeBars = "", primetimeLabel = "";
    if (primetimeStart !== null) {
      const from = this.timeOnDay(primetimeStart);
      const to = primetimeEnd === null ? from : this.timeOnDay(primetimeEnd);
      const position = time => (time - start) / (end - start) * 100;
      const overnight = primetimeEnd !== null && primetimeEnd < primetimeStart;
      const hasRange = overnight || to > from;
      primetimeLabel = `${t("primetime")} · ${escape(this.format(from))}${hasRange ? `–${escape(this.format(to))}` : ""}`;
      if (hasRange) {
        // An overnight interval occupies the end of this day and the start of the next day's grid.
        const segments = overnight ? [[start, to], [from, end]] : [[from, to]];
        primetimeBars = segments.filter(([left, right]) => right > left).map(([left, right]) =>
          `<div class="primetime-bar" role="img" aria-label="${primetimeLabel}" title="${primetimeLabel}"
            style="inset-inline-start:${position(left)}%;width:${position(right) - position(left)}%"></div>`).join("");
      } else {
        primetimeLine = `<div class="primetime-line" aria-hidden="true" style="--primetime-offset:${position(from)}"></div>`;
        primetimeBars = `<div class="primetime-tick" role="img" aria-label="${primetimeLabel}" title="${primetimeLabel}"
          style="inset-inline-start:${position(from)}%"></div>`;
      }
    }
    const labels = [];
    for (let tick = start; tick < end; tick += 1800) labels.push(
      `<span style="inset-inline-start:${(tick - start) / (end - start) * 100}%">${escape(this.format(tick))}</span>`);
    const data = this.data.stations.map((channel, station) => ({
      channel, station, shows: channel.programmes.map((programme, index) => ({ programme, index }))
        .filter(({ programme }) => programme.start < end && programme.end > start),
    }));
    const empty = data.some(row => row.shows.length) ? "" : `<p class="meta">${t("no_programme")}</p>`;
    const requested = this.requestedStationIndex();
    const status = staleDay ? `<div class="guide-day-status">${error || loading}</div>` : error;
    return `${status}<div class="timeline" tabindex="0" aria-label="${t("timeline")}" ${staleDay ? 'inert aria-hidden="true"' : ""}
      style="--time-width:${width}px;--half-hour:${hourWidth / 2}px">
      <div class="timeline-grid">${primetimeLine}<div class="now-line" aria-hidden="true" hidden></div>
      <div class="timeline-head"><span class="station">${this.config.station_display === "logo"
        ? `<span aria-label="${t("stations")}" title="${t("stations")}">${icon(ICON)}</span>` : t("stations")}</span><div class="axis">
        <div class="axis-highlight" aria-hidden="true" hidden></div>${labels.join("")}${primetimeBars}</div></div>
      ${data.map(({channel, station, shows}) => `<div class="timeline-row" ${station === requested ? "data-last-requested" : ""}><div class="station">${this.station(channel)}</div>
        <div class="track">${shows.map(({programme, index}) => {
          const left = (Math.max(start, programme.start) - start) / (end - start);
          const right = (Math.min(end, programme.end) - start) / (end - start);
          return this.showButton(programme, station, index,
            `style="inset-inline-start:${left * 100}%;width:${(right - left) * 100}%"`);
        }).join("")}</div></div>`).join("")}</div></div>${empty}`;
  }

  preserveTimelinePosition() {
    // A hidden dashboard wrapper can reset the timeline's offsets to zero.
    // Preserve the last visible offsets until a visible timeline restores them.
    if (this.position?.pending) return;
    const timeline = this.frame?.querySelector(".timeline");
    if (timeline?.clientWidth) {
      this.position = { left: timeline.scrollLeft, top: timeline.scrollTop, pending: true };
    }
  }

  _render(reset = false, keepDashboardScroll = false) {
    if (!this.frame || !this._hass || !this.day) return;
    const t = key => escape(this.t(key));
    if (reset) this.position = null;
    else this.preserveTimelinePosition();
    const dashboard = keepDashboardScroll ? this.dashboardScrollers().map(element =>
      ({ element, top: element.scrollTop, left: element.scrollLeft })) : [];
    const active = this.shadowRoot.activeElement;
    const buttonKey = active?.dataset.action || active?.dataset.view;
    const canZoom = this.dataDay === this.day && this.data?.selected;
    const title = escape(this.config.title || this.t("title"));
    const collapsible = this.config.collapsible && !this.large && !this.expanded;
    const collapsed = collapsible && this.collapsed;
    this.toggleAttribute("data-collapsed", Boolean(collapsed));
    const full = this.expanded ? "close_fullscreen" : "fullscreen";
    const fullscreenButton = this.config.show_expand || this.expanded ? `<button type="button" class="square fullscreen-button" data-action="fullscreen"
        title="${t(full)}" aria-label="${t(full)}" aria-pressed="${Boolean(this.expanded)}">${icon(this.expanded ? "mdi:fullscreen-exit" : "mdi:fullscreen")}</button>` : "";
    const large = this.large ? "close_large" : "open_large";
    const switcher = tvCardGroup.controls(this, collapsed);
    const hiddenHeading = !collapsed && this.config.hide_header_in_panel_and_fullscreen
      && (this.expanded || (this.hasAttribute("data-panel") && !this.large));
    const firstDay = this.dateRange?.first || this.dateAtOffset(-2);
    const lastDay = this.dateRange?.last || this.dateAtOffset(7);
    const minDay = this.day < firstDay ? this.day : firstDay;
    const maxDay = this.day > lastDay ? this.day : lastDay;
    for (const [property, rgb] of [["--tv-header-accent", this.config.title_icon_color_rgb],
      ["--tv-primetime-color", this.config.primetime_color_rgb],
      ["--tv-favorite-color", this.config.favorite_color_rgb],
      ["--tv-requested-color", this.config.last_requested_color_rgb]]) {
      if (Array.isArray(rgb) && rgb.length === 3 && rgb.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
        this.frame.style.setProperty(property, `rgb(${rgb.join(", ")})`);
      } else this.frame.style.removeProperty(property);
    }
    const brandIcon = icon(this.config.title_icon || ICON);
    this.toggleAttribute("data-logo-only", this.config.station_display === "logo");
    this.hoveredProgramme = this.focusedProgramme = this.highlightedRow = null;
    const leading = `<div class="brand">${this.config.icon_expand || this.large
        ? `<button type="button" class="brand-icon" data-action="large" title="${t(large)}" aria-label="${t(large)}" aria-pressed="${Boolean(this.large)}">${brandIcon}</button>`
        : `<span class="brand-icon">${brandIcon}</span>`}
        <h2 class="brand-heading">${collapsible ? `<button type="button" class="brand-title" data-action="collapse" aria-expanded="${!collapsed}">${title}</button>` : title}</h2></div>`;
    this.frame.innerHTML = `<header class="card-header${switcher ? " halm-group-header" : ""}" ${hiddenHeading ? "data-halm-group-hide-title" : ""}>
      ${tvCardGroup.header(leading, switcher, fullscreenButton)}
    </header>${collapsed ? "" : `<div class="controls">
      <div class="quick-controls">
        <button type="button" data-view="now" aria-pressed="${this.view === "now"}">${t("now")}</button>
        <button type="button" data-view="evening" aria-pressed="${this.view === "evening"}">${t("evening")}</button>
        <button type="button" class="square" data-action="guide-search" title="${t("search_programme")}" aria-label="${t("search_programme")}">${icon("mdi:magnify")}</button>
        <button type="button" class="square" data-action="guide-favorites" title="${t("favorites")}" aria-label="${t("favorites")}">${icon("mdi:star-outline")}</button>
        <div class="zoom">
          <button type="button" class="square" data-action="zoom-out" title="${t("zoom_out")}" aria-label="${t("zoom_out")}" ${this.zoom === 0 || !canZoom ? "disabled" : ""}>${icon("mdi:magnify-minus-outline")}</button>
          <button type="button" class="square" data-action="zoom-in" title="${t("zoom_in")}" aria-label="${t("zoom_in")}" ${this.zoom === HOUR_WIDTHS.length - 1 || !canZoom ? "disabled" : ""}>${icon("mdi:magnify-plus-outline")}</button>
        </div>
        ${!switcher && fullscreenButton ? `<div class="toolbar-fullscreen">${fullscreenButton}</div>` : ""}
      </div>
      <div class="date-controls">
        <div class="date-nav">
          <button type="button" class="square" data-action="previous-day" title="${t("previous_day")}" aria-label="${t("previous_day")}" ${this.day <= minDay ? "disabled" : ""}>${icon("mdi:chevron-left")}</button>
          <input type="date" data-day aria-label="${t("day")}" value="${escape(this.day)}" min="${minDay}" max="${maxDay}">
          <button type="button" class="square" data-action="next-day" title="${t("next_day")}" aria-label="${t("next_day")}" ${this.day >= maxDay ? "disabled" : ""}>${icon("mdi:chevron-right")}</button>
        </div>
        <div class="text-size" role="group" aria-label="${t("text_size")}">
          <button type="button" class="square" data-action="text-smaller" title="${t("text_smaller")}" aria-label="${t("text_smaller")}" ${this.textSize === 0 ? "disabled" : ""}>A−</button>
          <button type="button" class="square" data-action="text-reset" title="${t("text_reset")}" aria-label="${t("text_reset")}" ${this.textSize === DEFAULT_TEXT_SIZE ? "disabled" : ""}>A</button>
          <button type="button" class="square" data-action="text-larger" title="${t("text_larger")}" aria-label="${t("text_larger")}" ${this.textSize === TEXT_SCALES.length - 1 ? "disabled" : ""}>A+</button>
        </div>
      </div>
    </div><div class="body"><p class="guide-jump-status" role="status"></p>${this.renderProgramme()}</div>`}`;
    this.nowLine = this.frame.querySelector(".now-line");
    this.updateClock(Date.now() / 1000, true);
    const button = buttonKey && [...this.frame.querySelectorAll("button")].find(node =>
      (node.dataset.action === buttonKey || node.dataset.view === buttonKey) && node.getClientRects().length);
    const focus = (active?.matches("[data-day]") || (button?.disabled && button.closest(".date-nav")))
      ? this.frame.querySelector("[data-day]") : button;
    focus?.focus?.({ preventScroll: true });
    for (const { element, top, left } of dashboard) {
      element.scrollTop = top;
      element.scrollLeft = left;
    }
    this.updatePanelHeight();
    this.locateProgramme();
    if (this.linkedGuideScroll) {
      this.linkedGuideScroll = false;
      const previous = this.style.scrollMarginTop;
      const header = globalThis.HaListManagerCardViewport.largeView(this).header;
      this.style.scrollMarginTop = `${Math.max(0, header?.getBoundingClientRect().bottom || 0)}px`;
      this.scrollIntoView({ block: "start" });
      this.style.scrollMarginTop = previous;
    }
  }
}

const STYLE = `
  ${tvCardGroup.styles}
  :host{display:block;--tv-accent:var(--primary-color,#03a9f4);--tv-muted:var(--secondary-text-color);
    --tv-safe-top:max(env(safe-area-inset-top,0px),var(--safe-area-inset-top,0px));
    --tv-safe-right:max(env(safe-area-inset-right,0px),var(--safe-area-inset-right,0px));
    --tv-safe-bottom:max(env(safe-area-inset-bottom,0px),var(--safe-area-inset-bottom,0px));
    --tv-safe-left:max(env(safe-area-inset-left,0px),var(--safe-area-inset-left,0px));
    --tv-border:var(--divider-color);--tv-surface:var(--ha-card-background,var(--card-background-color,#1c1c1c));
    --tv-active:color-mix(in srgb,var(--tv-accent) 16%,var(--tv-surface));
    --tv-favorite-yellow:rgb(${FAVORITE_RGB.join(", ")});
    --tv-highlight:color-mix(in srgb,var(--tv-accent) 23%,var(--tv-surface))}
  :host([data-large]:not([data-fullscreen])){position:fixed!important;
    inset:max(var(--tv-large-top,0px),var(--tv-safe-top)) max(var(--tv-large-right,0px),var(--tv-safe-right))
      var(--tv-safe-bottom) max(var(--tv-large-left,0px),var(--tv-safe-left))!important;
    z-index:9998;padding:16px;max-width:none!important;background:var(--primary-background-color,#111)}
  :host([data-fullscreen]){position:fixed;inset:0;z-index:1000;box-sizing:border-box;background:var(--tv-surface);
    padding:var(--tv-safe-top) var(--tv-safe-right) var(--tv-safe-bottom) var(--tv-safe-left)}
  :host([data-fullscreen]) ha-card{height:100%;border-radius:0}
  :host([data-fullscreen]) ha-card:has(.halm-group-header){border:0}
  :host([data-large]) ha-card,:host([data-large]) .frame,:host([data-fullscreen]) .frame{height:100%}
  /* Firefox can miss a :has() style update when the panel body first renders. */
  :host([data-panel]:not([data-fullscreen],[data-large],[data-collapsed])) .frame{height:var(--tv-panel-height,auto)}
  .frame{display:flex;flex-direction:column;container-type:inline-size}.frame>header,.controls{flex:none}
  *{box-sizing:border-box}
  h2,h3,p{margin:0}h2{font-size:1.3rem;font-weight:500}h3{font-size:1.08rem}
  button,input{font:inherit;color:inherit;background:transparent;border:1px solid var(--tv-border);border-radius:10px}
  button{cursor:pointer;padding:7px 11px;min-height:40px}button[aria-pressed=true]{background:var(--tv-active)}
  @media (hover:hover) and (pointer:fine){button:hover:where(:enabled){background:var(--tv-active)}}
  button:disabled{opacity:.45;cursor:default;background:transparent}
  button:focus-visible,input:focus-visible,.timeline:focus-visible{outline:2px solid var(--tv-accent);outline-offset:2px}
  header,.brand,.controls{display:flex;align-items:center;gap:10px}
  .card-header{justify-content:space-between;min-height:74px;padding:12px 14px;border-bottom:1px solid var(--tv-border)}
  :host([data-collapsed]) .card-header:not(.halm-group-header){height:74px;border-bottom:0}
  .toolbar-fullscreen{display:none}
  :host([data-hide-header]:is([data-fullscreen],[data-panel]:not([data-large])):not([data-collapsed])) .card-header:not(.halm-group-header){display:none}
  :host([data-hide-header]:is([data-fullscreen],[data-panel]:not([data-large])):not([data-collapsed])) .toolbar-fullscreen{display:flex}
  .brand{min-width:0;flex:1;gap:8px}
  .brand>.brand-icon{display:grid;place-items:center;width:35px;height:35px;min-height:0;flex:0 0 35px;
    padding:5px;border:0;border-radius:50%;color:var(--tv-header-accent,var(--tv-accent));background:transparent}
  .brand>button.brand-icon:focus-visible{background:color-mix(in srgb,var(--primary-text-color) 12%,transparent)}
  .brand-icon ha-icon{--mdc-icon-size:25px}
  .brand-heading{flex:1;min-width:0;font-family:var(--paper-font-body1_-_font-family,inherit);
    font-size:24px;font-weight:400;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .brand-title{display:block;width:100%;min-height:42px;padding:0;border:0;border-radius:12px;
    text-align:start;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .fullscreen-button{border-color:transparent;border-radius:12px}.fullscreen-button ha-icon{--mdc-icon-size:20px}
  .toolbar-fullscreen .fullscreen-button{border-color:var(--tv-border);border-radius:10px}
  @media (hover:hover) and (pointer:fine){
    .brand>button.brand-icon:hover{background:color-mix(in srgb,var(--primary-text-color) 12%,transparent)}
    .brand-title:hover,.card-header .fullscreen-button:hover{background:color-mix(in srgb,var(--tv-header-accent,var(--tv-accent)) 12%,transparent)}
  }
  .square{display:grid;place-items:center;width:42px;flex:none;padding:0}
  .controls{padding:12px 16px;flex-wrap:wrap}.date-nav{display:flex;align-items:center;gap:6px;max-width:100%}
  .quick-controls,.date-controls{display:contents}
  .date-nav input{min-height:40px;padding:4px 7px;min-width:0}
  .text-size,.zoom{display:flex;gap:6px}.text-size{margin-inline-start:auto}.text-size .square{width:38px}
  .body{position:relative;padding:0 16px 12px;min-height:0;flex:1;display:flex;flex-direction:column}.meta,small{color:var(--tv-muted)}
  /* Keep the grid's space while fetching a different day so the dashboard does not jump. */
  .timeline[inert],.timeline[inert]+.meta{visibility:hidden}
  .guide-day-status{position:absolute;inset:0 16px auto}
  .timeline{overflow:var(--tv-guide-scroll,auto);max-height:min(66vh,640px);border:1px solid var(--tv-border);border-radius:11px;--station-width:calc(132px * var(--tv-text-scale,1));overscroll-behavior-inline:contain}
  ha-card:has(~ dialog[open]){--tv-guide-scroll:hidden}
  :host([data-logo-only]) .timeline{--station-width:calc(64px * var(--tv-text-scale,1))}
  :host([data-logo-only]) .timeline .station{justify-content:center;text-align:center}
  :host([data-fullscreen]) .timeline,
  :host([data-large]) .timeline,
  :host([data-panel]) .timeline{flex:1;min-height:0;max-height:none}
  .timeline-grid{position:relative;width:max-content}
  :host([data-striped-rows]) .timeline-row:nth-child(even of .timeline-row){
    --tv-row-surface:color-mix(in srgb,var(--primary-text-color,#fff) 6%,var(--tv-surface))}
  .timeline-row,.timeline-head{display:grid;grid-template-columns:var(--station-width) var(--time-width);width:max-content}
  .timeline-head{position:sticky;top:0;z-index:3;background:var(--tv-surface);min-height:calc(36px * var(--tv-text-scale,1));border-bottom:1px solid var(--tv-border)}
  .now-line{position:absolute;z-index:1;inset-block:0;inset-inline-start:calc(var(--station-width) + var(--now-offset));width:1px;background:var(--tv-accent);pointer-events:none}
  .primetime-line,.primetime-tick{border-inline-start:1px dashed var(--tv-primetime-color,var(--warning-color,#f0a634))}
  .primetime-line{position:absolute;z-index:1;inset-block:0;
    inset-inline-start:calc(var(--station-width) + var(--time-width) * var(--primetime-offset) / 100);pointer-events:none}
  .primetime-tick{position:absolute;inset-block:0;width:6px}
  .primetime-bar{position:absolute;inset-block-start:0;height:1.5px;background:var(--tv-primetime-color,var(--warning-color,#f0a634))}
  .station{display:flex;align-items:center;gap:7px;overflow-wrap:anywhere;padding:7px;background:var(--tv-row-surface,var(--tv-surface))}
  .timeline .station{position:sticky;left:0;z-index:2}
  .timeline-row.highlighted>.station{background:var(--tv-highlight)}
  .timeline-row[data-last-requested]{
    --tv-requested-border:var(--tv-requested-color,rgb(${REQUESTED_RGB.join(", ")}));
    --tv-requested-edges:inset 0 1px var(--tv-requested-border),inset 0 -1px var(--tv-requested-border)}
  .timeline-row[data-last-requested]>.station{box-shadow:var(--tv-requested-edges),inset 1px 0 var(--tv-requested-border)}
  .timeline-row[data-last-requested]>.track{box-shadow:var(--tv-requested-edges),inset -1px 0 var(--tv-requested-border)}
  .station img{width:32px;height:28px;object-fit:contain;flex:none}.station strong{font-size:calc(.84rem * var(--tv-text-scale,1))}
  .timeline-head>.station{font-size:calc(1em * var(--tv-text-scale,1))}
  .axis{position:relative;background:repeating-linear-gradient(90deg,transparent 0 calc(var(--half-hour) - 1px),var(--tv-border) calc(var(--half-hour) - 1px) var(--half-hour))}
  .axis-highlight{position:absolute;inset-block:0;background:var(--tv-highlight);pointer-events:none}
  .axis span{position:absolute;top:9px;padding-inline-start:5px;white-space:nowrap;font-size:calc(.78rem * var(--tv-text-scale,1));color:var(--tv-muted)}
  .track{--hour:calc(var(--half-hour) * 2);--hour-line:color-mix(in srgb,var(--tv-border) 50%,transparent);
    position:relative;min-height:calc(64px * var(--tv-text-scale,1));
    background:repeating-linear-gradient(90deg,transparent 0 calc(var(--hour) - 1px),var(--hour-line) calc(var(--hour) - 1px) var(--hour)) var(--tv-row-surface,var(--tv-surface))}
  .programme{min-width:0;display:grid;align-content:center;gap:2px;text-align:start;padding:4px 7px;overflow:hidden;background:var(--tv-row-surface,var(--tv-surface))}
  .track .programme{position:absolute;top:3px;bottom:3px;border:0;border-inline-end:1px solid transparent;border-radius:6px;
    --tv-programme-surface:color-mix(in srgb,var(--primary-text-color,#fff) 5%,var(--tv-row-surface,var(--tv-surface)));
    background-color:var(--tv-programme-surface);background-clip:padding-box}
  .track .programme.live{background-color:var(--tv-active)}
  :host([data-highlight-favorites]) .track .programme[data-favorite-programme]{
    border:1px solid var(--tv-favorite-color,var(--tv-favorite-yellow))}
  :host([data-highlight-favorites]) .track .programme[data-favorite-programme]:not(.live){
    background-color:color-mix(in srgb,var(--tv-favorite-color,var(--tv-favorite-yellow)) 10%,var(--tv-programme-surface))}
  .track .programme:focus-visible{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--tv-accent) 55%,transparent)}
  @media (hover:hover) and (pointer:fine){
    .track .programme:hover{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--tv-accent) 55%,transparent)}
  }
  .programme strong,.programme small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .programme-favorite-star,
  :is([data-action=guide-favorite-toggle],[data-action=guide-favorite-choice],[data-action=guide-favorite-remove]) ha-icon[icon="mdi:star"]{color:var(--tv-favorite-yellow)}
  .programme-favorite-star{margin-inline-start:.15em;font-size:1.6em;line-height:0;pointer-events:none}
  .programme-favorite-star[hidden]{display:none}
  .track .programme strong{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;white-space:normal;line-height:1.15;overflow-wrap:anywhere}
  .programme strong{font-size:calc(.9rem * var(--tv-text-scale,1))}.programme small{font-size:calc(.74rem * var(--tv-text-scale,1))}.programme.live{background:var(--tv-active);border-color:var(--tv-accent)}
  dialog{width:min(560px,calc(100vw - 24px));max-height:80vh;color:inherit;background:var(--tv-surface);border:1px solid var(--tv-border);border-radius:14px;padding:0;font-size:calc(1rem * var(--tv-text-scale,1));overflow:auto;overscroll-behavior:contain}
  dialog::backdrop{background:#0009}dialog header{justify-content:space-between;padding:14px;border-bottom:1px solid var(--tv-border)}
  .programme-heading{display:flex;align-items:center;gap:12px;min-width:0;overflow-wrap:anywhere}.programme-heading h3{font-size:1.08em}
  .programme-heading-copy{min-width:0}
  .programme-airdate,.programme-airtime{white-space:nowrap}
  .programme-title-row{display:flex;align-items:center;gap:6px}
  .programme-title-row h3{min-width:0}
  .programme-title-actions{display:flex;align-items:center;flex:none}
  .programme-title-search{width:34px;height:34px;min-height:34px;border-radius:50%;border-color:transparent}
  .programme-title-search ha-icon{display:grid;place-items:center;width:18px;height:18px;--mdc-icon-size:18px}
  .programme-title-search[data-action=guide-favorite-toggle][aria-pressed=true]{background:transparent}
  @media (hover:hover) and (pointer:fine){
    .programme-title-search[data-action=guide-favorite-toggle]:enabled:hover{background:var(--tv-active)}
  }
  .programme-actions,.programme-actions>[data-action=guide-live]:not([hidden]),.guide-live-form>button{display:flex;align-items:center;gap:8px}
  .programme-actions{flex:none}
  .programme-actions>[data-action=guide-live]{justify-content:center;white-space:nowrap}
  @media (max-width:500px){
    .programme-actions>[data-action=guide-live]{width:42px;padding:0}
    .programme-actions>[data-action=guide-live]>span{display:none}
  }
  dialog:has(#tv-watchlist-page:not([hidden]))>header{position:sticky;top:0;z-index:1;background:var(--tv-surface)}
  #tv-watchlist-page{margin-inline-end:auto;min-width:0;overflow-wrap:anywhere}
  [data-action=watchlist-back]{flex:none}
  .programme-logo{width:48px;height:40px;object-fit:contain;flex:none}
  .programme-preview{display:block;max-width:100%;max-height:220px;object-fit:contain;justify-self:start;border-radius:8px}
  dialog .description{padding:14px;display:grid;gap:7px;line-height:1.5;white-space:pre-line}
  .programme-info{display:grid;gap:4px;white-space:normal;overflow-wrap:anywhere}
  .programme-info:not(:has(.programme-metadata,.programme-timing:not(:empty))),.programme-timing:empty{display:none}
  .guide-jump-status:empty,.guide-search-status:empty,.guide-favorite-status:empty{display:none}
  .guide-jump-status{margin-block-end:8px}
  .programme.located-programme{outline:2px solid var(--tv-accent);outline-offset:-2px}
  .programme-content>[data-from-details]{margin:0 14px 14px}
  .guide-search-dialog{width:min(660px,calc(100vw - 24px))}
  #tv-search-heading{margin-inline-end:auto;min-width:0}
  .guide-search-dialog[open]{display:flex;flex-direction:column;overflow:hidden}
  .guide-search-body{padding:14px;display:flex;flex-direction:column;gap:12px;min-height:0}
  .guide-search-scroll{overflow:auto;min-height:0;overscroll-behavior:contain}
  .guide-search-body>[data-action=guide-search-position]:not([hidden]){align-self:flex-start;display:inline-flex;align-items:center;gap:6px}
  [data-action=guide-search-position] ha-icon{--mdc-icon-size:18px}
  .guide-search-form{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px}
  .guide-search-form input[type=search]{padding:8px}
  .guide-search-form label{grid-column:1/-1;display:flex;align-items:center;gap:6px}
  .guide-search-form input[type=checkbox]{accent-color:var(--tv-accent)}
  .guide-search-results{display:grid;gap:7px}
  .guide-favorites-body,.guide-favorites-results{display:grid;gap:8px}
  .guide-favorites-body{padding:14px}
  .guide-favorites-views{display:flex;gap:8px;position:sticky;top:0;z-index:1;background:var(--tv-surface)}
  .guide-favorites-body>[data-action=guide-favorite-more]{justify-self:start}
  .guide-favorite-day{display:flex;align-items:center;gap:8px;margin:6px 0 0;font-size:.9em}
  .guide-favorite-day::after{content:"";flex:1;border-block-start:1px solid var(--tv-border)}
  .guide-favorite-choices{display:grid;gap:8px;padding:14px}
  .guide-favorite-choices button{display:flex;align-items:center;gap:10px;text-align:start}
  .guide-favorite-choices button>span{display:grid;gap:3px;min-width:0;overflow-wrap:anywhere}
  .guide-favorite-card{display:grid;grid-template-columns:clamp(50px,14%,76px) minmax(0,1fr) auto;
    align-items:center;gap:8px;padding:8px;border:1px solid var(--tv-border);border-radius:10px}
  .guide-favorite-station{display:grid;justify-items:center;gap:4px;min-width:0;text-align:center;overflow-wrap:anywhere}
  .guide-favorite-station img{width:36px;height:25px;object-fit:contain}
  .guide-favorite-station strong{font-size:.75em;line-height:1.2}
  .guide-favorite-title{display:grid;gap:4px;min-width:0;text-align:start;overflow-wrap:anywhere}
  button.guide-favorite-title{padding:4px;border:0}
  .guide-favorite-actions{display:flex;gap:5px}
  .guide-favorite-confirm{overflow-wrap:anywhere}
  .guide-favorite-confirm .confirmation-icon{color:var(--tv-accent);background:var(--tv-active)}
  .guide-favorite-confirm .filled{font-weight:650}
  @media (max-width:500px){
    .guide-favorite-card{gap:5px;padding:6px}
    .guide-favorite-actions{gap:4px}
    .guide-favorite-actions .square{width:34px}
  }
  .guide-search-result{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px;
    border:1px solid var(--tv-border);border-radius:10px;padding:6px}
  .guide-search-result[data-search-anchor],.guide-favorite-card[data-airing-now]{background:var(--tv-active);border-color:color-mix(in srgb,var(--tv-accent) 55%,transparent)}
  .guide-search-details{display:grid;grid-template-columns:32px minmax(0,1fr);align-items:center;gap:8px;text-align:start;border:0}
  .guide-search-details img{width:32px;height:28px;object-fit:contain}
  .guide-search-details>span{display:grid;gap:2px;overflow-wrap:anywhere}
  .guide-search-scroll>[data-action=guide-search-more]{margin-block-start:8px}
  .guide-search-scroll>[data-action=guide-search-older]{margin-block-end:8px}
  @media (max-width:500px){.guide-search-result{grid-template-columns:minmax(0,1fr)}.guide-search-result>[data-action=guide-search-jump]{justify-self:start;margin-inline-start:8px}}
  .programme-watchlist{border-top:1px solid var(--tv-border);padding:14px;display:grid;gap:10px;container-type:inline-size}
  .programme-watchlist:has(>h3[hidden]){border-top:0}
  .watchlist-search{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:6px}
  .watchlist-search button{white-space:nowrap}
  :is(.guide-search-form button,.watchlist-search button,[data-action=watchlist-add],[data-action=guide-live],[data-guide-tune],[data-action=guide-startup-accept]){border-color:var(--tv-accent);
    background:color-mix(in srgb,var(--tv-accent) 32%,var(--tv-surface))}
  @media (hover:hover) and (pointer:fine){
    :is(.guide-search-form button,.watchlist-search button,[data-action=watchlist-add],[data-action=guide-live],[data-guide-tune],[data-action=guide-startup-accept]):enabled:hover{
      background:color-mix(in srgb,var(--tv-accent) 44%,var(--tv-surface))}
  }
  .watchlist-search button ha-icon{display:none}
  .watchlist-search input,.watchlist-search select{min-width:0;padding:6px 8px;min-height:40px}
  .watchlist-search select{max-inline-size:36cqi;font:inherit;color:inherit;background:var(--tv-surface);border:1px solid var(--tv-border);border-radius:10px}
  .guide-live-form{display:grid;gap:12px;padding:14px}
  .guide-live-form label{display:grid;gap:6px}
  .guide-live-form select{font:inherit;color:inherit;background:var(--tv-surface);border:1px solid var(--tv-border);
    border-radius:10px;min-height:40px;padding:6px 8px;width:100%;min-width:0}
  .guide-live-feedback:not([hidden]){display:flex;align-items:flex-start;gap:6px}
  .guide-live-feedback[data-error]{color:var(--error-color,#db4437)}
  .guide-live-feedback ha-icon{--mdc-icon-size:16px;flex:none}
  .guide-live-feedback:not([data-error]) ha-icon{display:none}
  .guide-startup-actions:not([hidden]){display:flex;flex-wrap:wrap;gap:8px;margin-bottom:8px}
  .guide-live-form>button{justify-self:start}
  @container (max-width:430px){
    .watchlist-search button{display:grid;place-items:center;width:42px;padding:0}
    .watchlist-search button span{display:none}
    .watchlist-search button ha-icon{display:block}
  }
  .watchlist-message:empty,.watchlist-selection:empty,.watchlist-matches:empty{display:none}
  .watchlist-selection,.watchlist-matches{display:grid;gap:6px;overflow-wrap:anywhere}
  .watchlist-selection{padding:14px}
  .watchlist-availability{display:grid;gap:5px;padding-block:7px;border-block:1px solid var(--tv-border);font-size:.88em}
  .watchlist-availability h5,.watchlist-availability dl{margin:0;font-size:inherit}
  .watchlist-availability dl{display:grid;gap:5px}
  .watchlist-availability dt{font-weight:600}
  .watchlist-availability dd{display:flex;flex-wrap:wrap;gap:4px;margin:3px 0 0}
  .watchlist-availability details[open] summary{margin-bottom:5px}
  .watchlist-availability summary{cursor:pointer}
  .watchlist-availability a{color:var(--tv-accent)}
  .watchlist-provider{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--tv-border);border-radius:5px;padding:3px 6px}
  .watchlist-provider img{width:20px;height:20px;border-radius:3px;object-fit:contain}
  .watchlist-selection button,.watchlist-matches>[data-action=watchlist-more]{justify-self:start}
  .watchlist-result{display:grid;grid-template-columns:34px minmax(0,1fr);gap:10px;align-items:center;text-align:start}
  .watchlist-result img{width:34px;height:48px;object-fit:cover;border-radius:4px}
  .watchlist-result small{display:block}
  .watchlist-saved{color:var(--tv-accent)}
  dialog:has(.watchlist-embedded:not([hidden])){width:min(950px,calc(100vw - 24px))}
  .watchlist-embedded:not([hidden]){padding:10px;display:grid;gap:8px}
  dialog [hidden]{display:none}
  @container (max-width:600px){.card-header{padding-inline:12px}.brand-heading{font-size:21px}}
  @container (width > 620px){
    .toolbar-fullscreen{order:1}
    :host([data-hide-header]:is([data-fullscreen],[data-panel]:not([data-large])):not([data-collapsed]))
      .controls:has(.toolbar-fullscreen) .date-nav{margin-inline-start:52px}
  }
  @container (max-width:620px){
    .body,.controls{padding-inline:12px}
    .controls{display:grid;grid-template-columns:minmax(0,1fr);gap:8px}
    .quick-controls,.date-controls{display:flex;align-items:center;gap:6px;min-width:0}
    .quick-controls button[data-view]{white-space:nowrap;padding-inline:8px}
    .quick-controls .zoom{margin-inline-start:auto}
    .controls .square{width:38px}
    .date-nav{flex:1;min-width:0}
    .date-nav input{width:100%;max-width:140px}
    .text-size{flex:none;margin-inline-start:0}
    .timeline{--station-width:calc(78px * var(--tv-text-scale,1))}
    :host([data-logo-only]) .timeline{--station-width:calc(56px * var(--tv-text-scale,1))}
    .timeline .station{justify-content:center;text-align:center;padding:4px}
    .timeline-head>.station{font-size:calc(.80rem * var(--tv-text-scale,1))}
    .timeline-row>.station{flex-direction:column;gap:2px}
    .timeline-row>.station img{width:36px;height:25px}
    .timeline-row>.station strong{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;
      overflow:hidden;line-height:1.1;font-size:calc(.72rem * var(--tv-text-scale,1))}
    .track{min-height:calc(68px * var(--tv-text-scale,1))}
    .track .programme{padding-inline:4px}
  }
  @container (max-width:365px){
    .quick-controls,.date-controls,.date-nav,.text-size,.zoom{gap:4px}
    .controls button,.date-nav input{font-size:.875rem}
    .controls .square{width:34px}
    .quick-controls button[data-view]{padding-inline:6px}
  }
  @container (max-width:420px){
    .quick-controls,.quick-controls .zoom{gap:4px}
    .quick-controls .square{width:34px}
    .quick-controls button[data-view]{font-size:.875rem;padding-inline:6px}
  }
  @container (max-width:345px){
    .quick-controls .square{width:30px}
    .quick-controls button[data-view]{padding-inline:4px}
  }
`;

if (!customElements.get(ELEMENT)) customElements.define(ELEMENT, HaListManagerTvGuideCard);
window.customCards ||= [];
if (!window.customCards.some(card => card.type === ELEMENT)) {
  window.customCards.push({ type: ELEMENT, name: "HA List Manager · TV Guide", preview: true });
}
