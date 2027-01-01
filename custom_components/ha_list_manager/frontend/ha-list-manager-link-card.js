import "./ha-list-manager-card-viewport.js";
import "./ha-list-manager-link-check.js";
import "./ha-list-manager-link-target.js";
import "./ha-list-manager-qr-encoder.js";
import "./ha-list-manager-frontend-refresh.js";
import "./ha-list-manager-filters.js?v=1.2.0b4-links";
import "./ha-list-manager-item-sort.js";
import "./ha-list-manager-dialog-sections.js?v=1.2.0b4-action-menu";

(() => {
  const viewport = globalThis.HaListManagerCardViewport;
  const sections = globalThis.HaListManagerDialogSections;
  const filters = globalThis.HaListManagerFilters;
  const drag = globalThis.HaListManagerItemSort;
  const targets = globalThis.HaListManagerLinkTarget;
  const unlabeled = "__unlabeled__";
  const domain = "ha_list_manager";
  const element = "ha-list-manager-link-card";
  const defaultIcon = "mdi:link-variant";
  const minimumScrollHeight = 360;
  const defaults = {
    title_icon: defaultIcon, collapsible:true, start_collapsed:false, icon_expand:true,
    show_expand:true, hide_header_in_panel_and_fullscreen:false, remember_position:true,
    layout:"list", sort:"manual", show_link_address:true, show_notes:true, show_website_icons:false, show_new_tab_icon:true, check_valid_minutes:5,
    internal_scroll:false, internal_scroll_height:600, show_clipboard_button:false,
  };
  const displayModes = ["list", "tiles", "auto"];
  const sortModes = ["manual", "name", "domain", "newest"];
  const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({
    "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;",
  })[char]);
  const icon = glyph => `<ha-icon icon="${escape(glyph)}" aria-hidden="true"></ha-icon>`;
  const normalize = value => String(value || "").trim().toLocaleLowerCase();
  const color = value => /^#[0-9a-f]{6}$/i.test(value || "") ? value : "";
  const text = (hass, key, values) => hass?.localize?.(`component.${domain}.config_panel.links.${key}`, values) || "";
  const safeUrl = value => {
    try {
      const url = new URL(value);
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url;
    } catch { /* Invalid imported links remain editable. */ }
    return null;
  };
  const queryUrl = query => {
    const value = query.trim();
    if (!value || /[\s\\]/.test(value)) return "";
    if (/^https?:\/\//i.test(value)) return safeUrl(value) ? value : "";
    if (value.includes("://") || /^[/?#]/.test(value)) return "";
    const url = safeUrl(`https://${value}`);
    const host = url?.hostname || "";
    return host === "localhost" || host.includes(".") || host.startsWith("[") ? `https://${value}` : "";
  };

  function hostSortKey(url) {
    const host = (safeUrl(url) || targets.search(url)?.address)?.hostname;
    if (!host) return {kind:3};
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) {
      return {kind:1, blocks:host.split(".").map(Number)};
    }
    if (host.startsWith("[")) {
      const [leading, trailing] = host.slice(1, -1).split("::");
      const blocks = part => part ? part.split(":").map(block => Number.parseInt(block, 16)) : [];
      const start = blocks(leading);
      const end = blocks(trailing);
      // The URL parser canonicalizes IPv6, including IPv4-mapped addresses.
      return {kind:2, blocks:trailing === undefined ? start : [...start, ...Array(8 - start.length - end.length).fill(0), ...end]};
    }
    return {kind:0, host:host.replace(/\.$/, "")};
  }

  function compareHosts(a, b, collator, direction) {
    if (a.kind !== b.kind) return a.kind - b.kind;
    if (a.kind === 0) return direction * collator.compare(a.host, b.host);
    for (let index = 0; index < (a.blocks?.length || 0); index++) {
      if (a.blocks[index] !== b.blocks[index]) return direction * (a.blocks[index] - b.blocks[index]);
    }
    return 0;
  }

  class LinkCard extends viewport.cardShell(HTMLElement) {
    constructor() {
      super();
      this.attachShadow({mode:"open"});
      this.config = {...defaults};
      this.library = {lists:[], entries:[], categories:[], labels:[]};
      this.view = {scroll:0, query:""};
      this.labelIds = new Set();
      this.checkingEntries = new Set();
      this.runningTargets = new Set();
      this.unavailableFavicons = new Set();
      this.closedGroups = new Set();
      this.byLabel = false;
      this.showSortGrips = true;
      this.showEntryMenu = true;
      this.onResize = () => this.queueLayout();
      this.onViewportScroll = () => { if (this.large) this.queueLayout(); };
      this.onFullscreenChange = () => {
        if (this.nativeFullscreen && !this.ownsFullscreen()) void this.setFullscreen(false);
      };
      this.onEscape = event => {
        if (event.key !== "Escape" || this.dialog?.open || this.picker?.open || event.defaultPrevented) return;
        if (this.fullscreen && !this.nativeFullscreen) void this.setFullscreen(false);
        else if (this.large && !this.fullscreen) this.setLarge(false);
      };
      this.onReconnect = () => {
        this.checkBatch = null;
        this.dismissCheckToast();
        this.refreshCheckIcons();
        void this.reload();
      };
      this.onCheckVisibilityChange = () => {
        if (!document.hidden) this.refreshCheckIcons();
      };
    }

    static getStubConfig(hass) {
      if (hass) this.editorHass = hass;
      return {type:`custom:${element}`, ...defaults};
    }

    static async getConfigForm(hass = this.editorHass) {
      let lists;
      try {
        await hass?.loadBackendTranslation?.("config_panel", domain);
      } catch { /* The native editor can supply its localizer. */ }
      try {
        if (hass?.callWS) lists = (await hass.callWS({type:`${domain}/links/library`})).lists;
      } catch { /* An existing list ID can still be edited during a connection error. */ }
      const translate = (key, localize) => {
        const lookup = typeof localize === "function" ? localize : hass?.localize;
        return lookup?.(key) || undefined;
      };
      const label = (key, localize) => translate(`component.${domain}.config_panel.links.${key}`, localize);
      const options = (values, getLabel) => values.map(value => ({value, label:getLabel(value) || value}));
      const sortLabel = (value, localize) => value === "manual"
        ? translate(`component.${domain}.config_panel.ui.manual_drag_drop`, localize)
        : label(`sort_${value}`, localize);
      const boolean = name => ({name, selector:{boolean:{}}, default:defaults[name]});
      return {
        schema: [
          {name:"list_id",required:true,selector:lists ? {select:{mode:"dropdown",
            options:lists.map(({id,name}) => ({value:id,label:name}))}} : {text:{}}},
          {name:"sort",selector:{select:{mode:"dropdown",options:options(sortModes, value => sortLabel(value))}},default:defaults.sort},
          {name:"appearance",type:"expandable",flatten:true,expanded:true,icon:"mdi:palette-outline",schema:[
            {name:"title",selector:{text:{}}},
            {name:"title_icon",selector:{icon:{}},default:defaultIcon},
            {name:"title_icon_color_rgb",selector:{color_rgb:{}}},
            {name:"layout",selector:{select:{mode:"dropdown",options:options(displayModes, value => label(value))}},default:defaults.layout},
            boolean("show_link_address"),
            boolean("show_notes"),
            boolean("show_website_icons"),
            boolean("show_new_tab_icon"),
          ]},
          {name:"card_behavior",type:"expandable",flatten:true,icon:"mdi:card-outline",schema:[
            ...["collapsible","start_collapsed","icon_expand","show_expand","hide_header_in_panel_and_fullscreen","remember_position"].map(boolean),
            boolean("show_clipboard_button"),
            boolean("internal_scroll"),
            {name:"internal_scroll_height",selector:{number:{min:minimumScrollHeight,step:1,mode:"box",unit_of_measurement:"px"}},
              default:defaults.internal_scroll_height,visible:{field:"internal_scroll",value:true}},
            {name:"check_valid_minutes",selector:{number:{min:0,step:1,mode:"box"}},default:defaults.check_valid_minutes},
          ]},
        ],
        computeLabel: (field, localize) => {
          if (field.name === "layout") field.selector.select.options = options(displayModes, value => label(value, localize));
          if (field.name === "sort") field.selector.select.options = options(sortModes, value => sortLabel(value, localize));
          return label(`option_${field.name}`, localize);
        },
        computeHelper: (field, localize) => field.type === "expandable" ? undefined : label(`help_${field.name}`, localize),
      };
    }
    getCardSize() { return this.isCollapsed() ? 1 : 7; }
    getGridOptions() { return {columns:12, rows:"auto", min_columns:6, min_rows:1}; }
    set preview(active) { this.toggleAttribute("data-edit-preview", Boolean(active)); }
    get listId() { return this.config.list_id; }
    get list() { return this.library.lists.find(list => list.id === this.listId); }
    scrollKey() { return "scroll"; }
    t(key, values) { return text(this._hass, key, values); }
    ui(key) { return this._hass.localize?.(`component.${domain}.config_panel.${key}`) || ""; }
    _listId() { return this.listId; }

    _editorSectionSummary(kind) {
      if (kind === "category") return this.pending.categoryName.trim() || this.ui("ui.general");
      return String(this.pending.label_ids.length);
    }

    setConfig(config) {
      const previous = this.config;
      this.config = {...defaults, ...config};
      if (previous.sort !== this.config.sort) {
        this.sort = null;
        this.reverseSort = false;
      }
      this.toggleAttribute("data-hide-header", this.config.hide_header_in_panel_and_fullscreen === true);
      this.toggleAttribute("data-link-internal-scroll", this.config.internal_scroll === true);
      const height = this.config.internal_scroll_height;
      const scrollHeight = Number.isFinite(height) ? Math.max(minimumScrollHeight,height) : defaults.internal_scroll_height;
      this.style.setProperty("--link-scroll-height", `${scrollHeight}px`);
      if (!this.viewReady || previous.start_collapsed !== this.config.start_collapsed) this.restoreView();
      if (this.large && !this.config.icon_expand) this.setLarge(false);
      if (this.fullscreen && !this.config.show_expand) void this.setFullscreen(false);
      if (previous.list_id !== this.config.list_id || previous.show_website_icons !== this.config.show_website_icons) {
        this.unavailableFavicons.clear();
      }
      if (previous.list_id !== this.config.list_id) {
        this.library = {...this.library, entries:[]};
        this.checkBatch = null;
        this.dismissCheckToast();
        this.closeFilterMenu();
        this.picker?.close();
        this.resetFilters();
        this.restoreView();
        this.restoreFilterSettings();
        if (this.connection) void this.reload();
      }
      this.renderAtSavedScrollIfMounted();
    }

    set hass(hass) {
      const previous = this._hass;
      this._hass = hass;
      if (hass) this.constructor.editorHass = hass;
      if (!this.isConnected) return;
      globalThis.HaListManagerFrontendRefresh?.attach(this);
      if (this.connection !== hass.connection || previous?.user?.id !== hass.user?.id) void this.start();
      else if (previous?.language !== hass.language || previous?.locale?.language !== hass.locale?.language) void this.loadTranslations();
      else if (previous?.localize !== hass.localize) this.render();
      else if (previous?.states !== hass.states) {
        this.frame?.querySelectorAll("[data-link-entity-value]").forEach(node => {
          const id = node.dataset.linkEntityValue;
          if (previous?.states?.[id] !== hass.states?.[id]) node.textContent = this.entityValue(id);
        });
      }
    }

    connectedCallback() {
      if (!this.frame) this.mount();
      this.restoreView();
      window.addEventListener("resize", this.onResize);
      window.visualViewport?.addEventListener("resize", this.onResize);
      window.visualViewport?.addEventListener("scroll", this.onViewportScroll);
      document.addEventListener("fullscreenchange", this.onFullscreenChange);
      document.addEventListener("keydown", this.onEscape);
      document.addEventListener("visibilitychange", this.onCheckVisibilityChange);
      if (typeof ResizeObserver !== "undefined") {
        this.resizeObserver = new ResizeObserver(this.onResize);
        this.resizeObserver.observe(this);
        this.resizeObserver.observe(this.controls);
      }
      this.queueLayout();
      if (this._hass) {
        globalThis.HaListManagerFrontendRefresh?.attach(this);
        void this.start();
      }
    }

    disconnectedCallback() {
      this.saveView();
      this.cancelEntryPress();
      this.suppressEntryClick = false;
      drag.detach(this);
      this.generation = (this.generation || 0) + 1;
      this.connection?.removeEventListener?.("ready", this.onReconnect);
      this.connection = null;
      this.unsubscribe?.();
      this.unsubscribe = null;
      globalThis.HaListManagerFrontendRefresh?.detach(this);
      window.removeEventListener("resize", this.onResize);
      window.visualViewport?.removeEventListener("resize", this.onResize);
      window.visualViewport?.removeEventListener("scroll", this.onViewportScroll);
      document.removeEventListener("fullscreenchange", this.onFullscreenChange);
      document.removeEventListener("keydown", this.onEscape);
      document.removeEventListener("visibilitychange", this.onCheckVisibilityChange);
      clearTimeout(this.checkExpiryTimer);
      this.resizeObserver?.disconnect();
      clearTimeout(this.saveTimer);
      this.dismissCheckToast();
      cancelAnimationFrame(this.layoutFrame);
      this.layoutFrame = null;
      this.picker?.close();
      this.dialog?.close();
      this.setLarge(false);
      void this.setFullscreen(false);
    }

    get viewKey() {
      const key = `halm-links:${this._hass?.user?.id || ""}:${this.listId || ""}:${this.config.title || ""}`;
      return this.hasAttribute("data-link-sidebar") ? `${key}:sidebar` : key;
    }

    restoreView() {
      this.collapsed = Boolean(this.config.start_collapsed);
      this.view.scroll = 0;
      if (!this.config.remember_position) return;
      try {
        const saved = JSON.parse(localStorage.getItem(this.viewKey) || "null");
        if (typeof saved?.collapsed === "boolean") this.collapsed = saved.collapsed;
        if (Number.isFinite(saved?.scroll)) this.view.scroll = saved.scroll;
      } catch { /* Storage is optional. */ }
    }

    saveView() {
      if (!this.frame || !this.viewReady || this.isCollapsed() || this.controls.hidden) return;
      if (this.config.internal_scroll === true || this.large || this.fullscreen || this.hasAttribute("data-panel")) {
        this.view.scroll = this.frame.scrollTop;
      }
      this.storeView();
    }

    storeView() {
      if (!this.config.remember_position) return;
      try { localStorage.setItem(this.viewKey, JSON.stringify({collapsed:this.collapsed, scroll:this.view.scroll})); }
      catch { /* Storage is optional. */ }
    }

    async loadTranslations() {
      const hass = this._hass;
      try { await hass.loadBackendTranslation?.("config_panel", domain); }
      catch { try { await hass.loadBackendTranslation?.("config_panel"); } catch { /* Retry on reconnect. */ } }
      if (this.isConnected && this._hass?.connection === hass.connection) this.render();
    }

    async start() {
      const generation = this.generation = (this.generation || 0) + 1;
      this.connection?.removeEventListener?.("ready", this.onReconnect);
      this.unsubscribe?.();
      this.unsubscribe = null;
      this.connection = this._hass.connection;
      this.checkBatch = null;
      this.dismissCheckToast();
      this.connection?.addEventListener?.("ready", this.onReconnect);
      this.viewReady = false;
      this.restoreView();
      this.restoreFilterSettings();
      await this.loadTranslations();
      if (!this.isConnected || generation !== this.generation) return;
      try {
        const subscriptions = await Promise.allSettled(["lists_changed", "items_changed", "link_lists_changed"].map(eventType =>
          this.connection.subscribeMessage((event) => {
            if (generation !== this.generation || (event.data?.list_id && event.data.list_id !== this.listId)) return;
            if (eventType === "link_lists_changed") {
              if (event.data?.check_batch) this.updateCheckBatch(event.data.check_batch, event.data.check_entry);
            } else void this.reload();
          }, {type:`${domain}/subscribe`,event_type:`${domain}_${eventType}`})
        ));
        const unsubscribe = () => subscriptions.forEach(result => {
          if (result.status === "fulfilled") result.value();
        });
        if (!this.isConnected || generation !== this.generation) unsubscribe();
        else this.unsubscribe = unsubscribe;
      } catch { /* The next connection-ready event still refreshes the data. */ }
      if (this.isConnected && generation === this.generation) void this.reload();
    }

    ws(action, data = {}) {
      return this._hass.callWS({type:`${domain}/links/${action}`, language:this._hass.locale?.language || this._hass.language || "en", ...data});
    }

    async reload() {
      const generation = this.generation;
      const run = this.loadRun = (this.loadRun || 0) + 1;
      const selected = this.listId;
      const batch = this.checkBatch;
      const listLoad = globalThis.HaListManagerFrontendRefresh?.beginListLoad?.(this);
      try {
        const data = await this.ws("library", selected ? {list_id:selected} : {});
        if (!this.isConnected || this.generation !== generation || this.loadRun !== run) return;
        if (this.viewReady) this.saveView();
        this.library = data;
        if (this.dialog?.open) this.syncDialogCheckPolicy();
        if (data.check_batch) this.updateCheckBatch(data.check_batch);
        if (batch && !batch.running && batch === this.checkBatch) batch.completedEntries.clear();
        const available = new Set(data.labels.map(label => label.id));
        this.labelIds = new Set([...this.labelIds].filter(id => id === unlabeled || available.has(id)));
        this.loadError = "";
        this.viewReady = true;
        this.renderAtSavedScroll();
      } catch (error) {
        if (this.isConnected && this.generation === generation && this.loadRun === run) {
          this.loadError = error.message || String(error);
          this.render();
        }
      } finally {
        globalThis.HaListManagerFrontendRefresh?.endListLoad?.(this, listLoad);
      }
    }

    renderAtSavedScrollIfMounted() {
      if (this.frame && this._hass) this.renderAtSavedScroll();
    }

    resetFilters() {
      Object.assign(this.view,{query:"",scroll:0});
      this.labelIds.clear();
      this.sort = null;
      this.reverseSort = false;
      this.closedGroups.clear();
    }

    mount() {
      this.shadowRoot.innerHTML = `<style>${viewport.cardStyles}${drag.styles()}${filters.menuStyles()}${filters.choiceStyles()}${styles}${viewport.cardResponsiveStyles}${sections.styles()}${sections.listAppearanceStyles()}${sections.listToolbarStyles()}${sections.pickerGridStyles()}${sections.pickerInputStyles()}${sections.shortcutStyles()}</style>
        <ha-card><section class="frame"><header></header><nav class="detail-navigation" hidden></nav>
          <div class="controls">
            <div class="input-row link-toolbar">
              <div class="link-search"><input type="text" role="searchbox" data-field="query" autocomplete="off">
                <button class="clear-input" type="button" data-action="clear-query" hidden>${icon("mdi:close-circle")}</button>
                <button class="clear-input" type="button" data-action="paste-link" hidden>${icon("mdi:clipboard-arrow-down-outline")}</button>
              </div>
            </div>
            <div class="option-row link-tools">
              <div class="link-tools-start"><div class="filter-menu-host menu-below"></div><div class="group-tools"></div><div class="check-tools"></div></div>
              <div class="link-tools-end"><span class="toolbar-fullscreen"></span><span class="link-actions"></span></div>
            </div>
          </div>
          <div class="notice" role="status"></div><div class="body"></div>
        </section><div class="check-toast" hidden><span class="check-progress" role="status"></span>
          <button type="button" class="check-toast-close">${icon("mdi:close")}</button></div></ha-card><dialog class="dialog link-dialog" aria-labelledby="link-dialog-title"></dialog><dialog class="link-picker-overlay" aria-labelledby="link-selection-title" data-picker-dialog></dialog>`;
      this.frame = this.shadowRoot.querySelector(".frame");
      this.controls = this.frame.querySelector(".controls");
      this.checkToast = this.shadowRoot.querySelector(".check-toast");
      this.checkToast.querySelector("button").addEventListener("click", () => {
        this.dismissCheckToast();
        this.frame.querySelector("[data-action=check-batch]")?.focus({preventScroll:true});
      });
      this.navigation = this.frame.querySelector(".detail-navigation");
      this.body = this.frame.querySelector(".body");
      this.body.addEventListener("load", event => {
        if (event.target.matches("img.entry-favicon")) event.target.dataset.loaded = "";
      }, true);
      this.body.addEventListener("error", event => {
        if (!event.target.matches("img.entry-favicon")) return;
        this.unavailableFavicons.add(event.target.src);
        event.target.remove();
      }, true);
      this.dialog = this.shadowRoot.querySelector(".link-dialog");
      this.picker = this.shadowRoot.querySelector("[data-picker-dialog]");
      this.picker.addEventListener("click", event => this.handlePickerClick(event));
      this.picker.addEventListener("input", () => this.renderPickerOptions());
      this.dialog.addEventListener("mousedown", event => {
        const option = event.target.closest("[data-inline-choice]");
        if (!option) return;
        event.preventDefault();
        this.chooseInline(option.dataset.kind, option.dataset.inlineChoice);
      });
      this.dialog.addEventListener("pointerdown", event => {
        if (event.target.closest("[data-picker-list]")) event.preventDefault();
      });
      this.picker.addEventListener("close", () => (this.pickerState?.trigger?.isConnected ? this.pickerState.trigger : this.frame.querySelector("[data-action=filter-toggle]"))?.focus({preventScroll:true}));
      this.dialog.addEventListener("focusin", event => {
        if (event.target.matches("[data-picker-input]")) this.renderInlineOptions(event.target.dataset.pickerInput);
        else if (!event.target.closest(".picker-options,[data-picker-list]")) this.hideInlineOptions();
      });
      this.dialog.addEventListener("keydown", event => {
        const kind = event.target.dataset.pickerInput;
        if (!kind || event.key !== "Enter") return;
        event.preventDefault();
        const option = this.dialog.querySelector(`[data-options="${kind}"]:not([hidden]) [data-inline-choice]`);
        if (option) this.chooseInline(kind, option.dataset.inlineChoice);
        this.hideInlineOptions();
      });
      this.frame.addEventListener("click", event => void this.click(event));
      this.dialog.addEventListener("click", event => void this.click(event));
      this.shadowRoot.addEventListener("pointerdown", () => { this.suppressEntryClick = false; }, true);
      this.shadowRoot.addEventListener("click", event => {
        if (!this.suppressEntryClick || !event.detail) return;
        this.suppressEntryClick = false;
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
      this.body.addEventListener("pointerdown", event => this.startEntryPress(event));
      this.body.addEventListener("pointermove", event => {
        const press = this.entryPress;
        if (press?.id === event.pointerId &&
            Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) this.cancelEntryPress();
      }, {passive:true});
      this.body.addEventListener("pointerout", event => {
        const press = this.entryPress;
        if (press?.id === event.pointerId && !press.row.contains(event.relatedTarget)) this.cancelEntryPress();
      });
      for (const type of ["pointerup", "pointercancel"]) {
        this.body.addEventListener(type, event => {
          if (this.entryPress?.id === event.pointerId) this.cancelEntryPress();
        });
      }
      this.body.addEventListener("dragstart", () => this.cancelEntryPress());
      this.body.addEventListener("contextmenu", event => {
        if ((this.entryPress || this.suppressEntryClick) && event.target.closest(".link-entry")) event.preventDefault();
      });
      this.dialog.addEventListener("submit", event => { event.preventDefault(); void this.submit(); });
      this.dialog.addEventListener("input", event => {
        const kind = event.target.dataset.pickerInput;
        if (kind) {
          if (kind === "categories") this.setCategoryName(event.target.value);
          this.renderInlineOptions(kind);
        }
        if (event.target.name === "url") {
          const title = this.dialog.querySelector("[name=title]");
          if (title) title.placeholder = safeUrl(event.target.value)?.hostname || this.t("entry_title");
        }
      });
      this.dialog.addEventListener("cancel", event => { if (this.busy) event.preventDefault(); });
      this.dialog.addEventListener("close", () => {
        if (this.dialog.open) return;
        const trigger = this.dialogTrigger;
        this.dialogTrigger = null;
        this.pending = null;
        if (trigger?.isConnected) trigger.focus({preventScroll:true});
      });
      this.frame.querySelector("[data-field=query]").addEventListener("input", event => {
        this.setQuery(event.target.value);
      });
      this.frame.querySelector("[data-field=query]").addEventListener("keydown", event => {
        void sections.handleEnter(this, event, () => {
          if (this.list && !this.busy && !this.dialog.open && !this.picker.open) {
            this.openDialog("entry-create", null, event.target);
          }
        });
      });
      const filterHost = this.frame.querySelector(".filter-menu-host");
      filterHost.addEventListener("pointerdown", event => {
        if (event.button === 0 && event.target.closest("[data-filter-menu] button")) event.preventDefault();
      });
      filterHost.addEventListener("focusout", event => {
        if (!filterHost.contains(event.relatedTarget)) this.closeFilterMenu();
      });
      filterHost.addEventListener("keydown", event => this.handleFilterKeys(event));
      this.frame.addEventListener("pointerdown", event => {
        if (!event.target.closest(".filter-menu-host")) this.closeFilterMenu();
      });
      this.frame.addEventListener("scroll", () => {
        this.cancelEntryPress();
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => this.saveView(), 100);
      }, {passive:true});
    }

    startEntryPress(event) {
      if (!event.isPrimary || event.button !== 0 || this.busy || this.dialog.open || this.picker.open ||
          event.target.closest("button:not(.link-target)")) return;
      const row = event.target.closest(".link-entry");
      if (!row) return;
      this.cancelEntryPress();
      const press = {id:event.pointerId, row, x:event.clientX, y:event.clientY};
      this.entryPress = press;
      press.timer = setTimeout(() => {
        if (this.entryPress !== press) return;
        this.cancelEntryPress();
        if (!row.isConnected || this.dialog.open || this.picker.open || this.busy) return;
        const entry = this.library.entries.find(item => item.id === row.dataset.entryId);
        if (!entry || !targets.canOpen(entry.url, this._hass)) return;
        this.suppressEntryClick = true;
        this.openDialog("entry-options", entry, row.querySelector(".link-target, .entry-more"));
      }, 650);
    }

    cancelEntryPress() {
      if (!this.entryPress) return;
      clearTimeout(this.entryPress.timer);
      this.entryPress = null;
    }

    button(action, label, glyph, attributes = "", style = "") {
      return `<button class="${style}" type="button" data-action="${action}" aria-label="${escape(label)}" ${attributes}>${icon("mdi:"+glyph)}<span>${escape(label)}</span></button>`;
    }

    get filterKey() { return `${this.viewKey}:filters`; }

    restoreFilterSettings() {
      this.labelIds = new Set();
      this.sort = null;
      this.reverseSort = false;
      this.byLabel = false;
      this.showSortGrips = true;
      this.showEntryMenu = true;
      this.closedGroups.clear();
      try {
        const saved = JSON.parse(localStorage.getItem(this.filterKey) || "null");
        if (!saved || saved.listId !== this.listId) return;
        this.labelIds = new Set(Array.isArray(saved.labels) ? saved.labels : []);
        this.byLabel = saved.byLabel === true;
        this.showSortGrips = saved.showSortGrips !== false;
        this.showEntryMenu = saved.showEntryMenu !== false;
        this.closedGroups = new Set(Array.isArray(saved.closedGroups) ? saved.closedGroups : []);
        if (saved.defaultSort === this.config.sort) {
          if (sortModes.includes(saved.sort)) this.sort = saved.sort;
          this.reverseSort = saved.reverseSort === true;
        }
      } catch { /* The controls still work without browser storage. */ }
    }

    saveFilterSettings() {
      try {
        localStorage.setItem(this.filterKey, JSON.stringify({
          listId:this.listId, labels:[...this.labelIds], sort:this.sort, defaultSort:this.config.sort,
          reverseSort:this.reverseSort, byLabel:this.byLabel, closedGroups:[...this.closedGroups],
          showSortGrips:this.showSortGrips, showEntryMenu:this.showEntryMenu,
        }));
      } catch { /* Keep the current selection even if browser storage is unavailable. */ }
    }

    sortLabel(mode) {
      return mode === "manual" ? this.ui("ui.manual_drag_drop") : this.t(`sort_${mode}`);
    }

    entryMenuHint() {
      return this.t(this.showEntryMenu ? "entry_menu_hold_available" : "entry_menu_hold_required");
    }

    renderFilterMenu() {
      const host = this.frame.querySelector(".filter-menu-host");
      const title = this.ui("filters.combined_title");
      host.hidden = !this.list;
      const sort = this.sortMode();
      const reversed = sort !== "manual" && this.reverseSort === true;
      const active = this.labelIds.size || sort !== this.config.sort || reversed;
      host.innerHTML = `${this.button("filter-toggle", title, "filter-variant",
        `aria-haspopup="menu" aria-expanded="false" title="${escape(title)}"`, active ? "active" : "")}
        <div class="filter-menu" data-filter-menu popover="manual" role="menu" aria-label="${escape(title)}" hidden>
          <button type="button" role="menuitem" data-action="filter-labels" aria-haspopup="dialog">
            ${icon("mdi:label-multiple-outline")}<span>${escape(this.ui("filters.label_menu"))}${this.labelIds.size ? ` (${this.labelIds.size})` : ""}</span>
          </button>
          <div class="filter-menu-heading" role="presentation">${escape(this.t("option_sort"))}</div>
          ${sortModes.map(value => `<button type="button" role="menuitemradio" aria-checked="${value === sort}"
            data-action="filter-sort" data-value="${value}">${icon(value === sort ? "mdi:radiobox-marked" : "mdi:radiobox-blank")}<span>${escape(this.sortLabel(value))}</span></button>`).join("")}
          ${sort === "manual" ? "" : `<button type="button" role="menuitemcheckbox" aria-checked="${reversed}" data-action="filter-direction">
            ${icon(reversed ? "mdi:checkbox-marked" : "mdi:checkbox-blank-outline")}<span>${escape(this.t(sort === "newest" ? "sort_oldest" : "sort_descending"))}</span>
          </button>`}
          <div class="filter-menu-heading" role="presentation">${escape(this.t("filter_controls"))}</div>
          ${sort === "manual" && !this.byLabel ? `<button type="button" role="menuitemcheckbox" aria-checked="${this.showSortGrips}" data-action="filter-sort-grips">
            ${icon(this.showSortGrips ? "mdi:checkbox-marked" : "mdi:checkbox-blank-outline")}<span>${escape(this.t("show_sort_grips"))}</span>
          </button>` : ""}
          <button type="button" role="menuitemcheckbox" aria-checked="${this.showEntryMenu}" data-action="filter-entry-menu" aria-describedby="entry-menu-hint">
            ${icon(this.showEntryMenu ? "mdi:checkbox-marked" : "mdi:checkbox-blank-outline")}<span>${escape(this.t("show_entry_menu"))}</span>
          </button>
          <p id="entry-menu-hint" class="filter-setting-note" role="status">${escape(this.entryMenuHint())}</p>
          <div class="filter-menu-divider" role="separator"></div>
          <button type="button" role="menuitem" data-action="filter-reset">${icon("mdi:filter-remove-outline")}<span>${escape(this.ui("filters.clear_all"))}</span></button>
        </div>`;
    }

    openFilterMenu() {
      const trigger = this.frame.querySelector("[data-action=filter-toggle]");
      const menu = this.frame.querySelector("[data-filter-menu]");
      trigger.setAttribute("aria-expanded", "true");
      menu.hidden = false;
      menu.showPopover();
      this.positionFilterMenu(trigger, menu);
      menu.querySelector("button")?.focus({preventScroll:true});
    }

    positionFilterMenu(trigger, menu) {
      const bounds = trigger.getBoundingClientRect();
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft || 0;
      const top = viewport?.offsetTop || 0;
      const right = left + (viewport?.width || innerWidth);
      const bottom = top + (viewport?.height || innerHeight);
      menu.style.left = `${Math.max(left + 8, Math.min(bounds.right - menu.offsetWidth, right - menu.offsetWidth - 8))}px`;
      const below = bounds.bottom + 6;
      const above = bounds.top - 6;
      const spaceBelow = bottom - below - 8;
      const spaceAbove = above - top - 8;
      const menuHeight = menu.scrollHeight + menu.offsetHeight - menu.clientHeight;
      const opensBelow = menuHeight <= spaceBelow || spaceBelow >= spaceAbove;
      menu.style.maxHeight = `${Math.max(0, opensBelow ? spaceBelow : spaceAbove)}px`;
      menu.style.top = `${opensBelow ? below : above - menu.offsetHeight}px`;
    }

    closeFilterMenu(restoreFocus = false) {
      const menu = this.frame?.querySelector("[data-filter-menu]");
      if (!menu || menu.hidden) return;
      menu.hidden = true;
      menu.hidePopover();
      const trigger = this.frame.querySelector("[data-action=filter-toggle]");
      trigger.setAttribute("aria-expanded", "false");
      if (restoreFocus) trigger.focus({preventScroll:true});
    }

    handleFilterKeys(event) {
      const menu = this.frame.querySelector("[data-filter-menu]");
      if (!menu) return;
      if (event.key === "Escape" && !menu.hidden) {
        this.closeFilterMenu(true);
        event.preventDefault();
        event.stopPropagation();
      }
      if (!["ArrowDown","ArrowUp","Home","End"].includes(event.key)) return;
      event.preventDefault();
      if (menu.hidden) { this.openFilterMenu(); return; }
      const buttons = [...menu.querySelectorAll("button")];
      const index = buttons.indexOf(this.shadowRoot.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus({preventScroll:true});
    }

    async moveEntry(from, to, after) {
      if (this.sortPending || this.busy || !this.canReorderLinks()) return;
      const order = [...this.library.entries].sort((a,b) => a.position - b.position).map(entry => entry.id);
      if (!order.includes(from) || !order.includes(to) || from === to) return;
      order.splice(order.indexOf(from), 1);
      const index = order.indexOf(to);
      order.splice(index + Number(after), 0, from);
      const listId = this.listId;
      const generation = this.generation;
      const current = () => this.isConnected && this.listId === listId && this.generation === generation;
      this.sortPending = true;
      this.saveView();
      try {
        await this._hass.callWS({type:`${domain}/items/reorder`, list_id:listId, item_ids:order,
          language:this._hass.locale?.language || this._hass.language || "en"});
        if (current()) {
          this.feedback = "";
          await this.reload();
        }
      } catch (error) {
        if (current()) {
          this.feedback = error.message || String(error);
          await this.reload();
        }
      } finally {
        this.sortPending = false;
        if (current()) this.body.querySelector(`[data-sort-grip="${CSS.escape(from)}"]`)?.focus({preventScroll:true});
      }
    }

    setQuery(value) {
      this.view.query = value;
      const input = this.frame.querySelector("[data-field=query]");
      if (input.value !== value) input.value = value;
      this.frame.querySelector(".clear-input").hidden = !value;
      this.renderEntries();
    }

    sortMode() { return this.sort || (sortModes.includes(this.config.sort) ? this.config.sort : "manual"); }
    canReorderLinks() { return this.showSortGrips && !this.byLabel && this.sortMode() === "manual"; }

    render() {
      if (!this.frame || !this._hass) return;
      const collapsed = Boolean(this.isCollapsed());
      const name = this.config.title || this.list?.name || this.t("title");
      const fullscreen = this.renderCardHeading(name, this.list?.icon || defaultIcon, collapsed, {fullscreenInHeading:true});
      const query = this.frame.querySelector("[data-field=query]");
      query.placeholder = this.t("search");
      query.setAttribute("aria-label",query.placeholder);
      if (query.value !== this.view.query) query.value = this.view.query;
      const clear = this.frame.querySelector(".clear-input");
      clear.title = this.ui("ui.clear_input");
      clear.setAttribute("aria-label", clear.title);
      clear.hidden = !this.view.query;
      const paste = this.frame.querySelector("[data-action=paste-link]");
      paste.hidden = this.config.show_clipboard_button !== true;
      paste.title = this.t("paste_link");
      paste.setAttribute("aria-label", paste.title);
      query.parentElement.hidden = !this.list;
      const filterOpen = this.frame.querySelector("[data-action=filter-toggle]")?.getAttribute("aria-expanded") === "true";
      if (!filterOpen || !this.list || collapsed) {
        this.closeFilterMenu();
        this.renderFilterMenu();
      }
      const addLink = this.frame.querySelector(".link-actions");
      const fullscreenAction = this.frame.querySelector(".toolbar-fullscreen");
      const firstAction = this.fullscreen ? addLink : fullscreenAction;
      if (firstAction !== firstAction.parentElement.firstElementChild) firstAction.parentElement.prepend(firstAction);
      addLink.innerHTML = this.list
        ? sections.groupTool({label:this.t("add_link"), icon:"mdi:plus", attribute:'data-action="entry-create"'}) : "";
      fullscreenAction.innerHTML =
        !collapsed && this.config.hide_header_in_panel_and_fullscreen ? fullscreen : "";
      this.frame.querySelector(".link-tools").hidden = !this.list && !fullscreen;
      this.controls.hidden = this.body.hidden = collapsed;
      this.frame.querySelector(".notice").textContent = this.loadError || this.feedback || "";
      this.renderEntries();
      this.queueLayout();
    }

    renderEntries() {
      this.cancelEntryPress();
      const entries = this.library.entries.filter(entry => targets.canOpen(entry.url, this._hass));
      drag.cancel(this);
      const needle = normalize(this.view.query);
      const shown = entries.filter(entry =>
        (!this.labelIds.size || entry.labels.some(label => this.labelIds.has(label.id))
          || (!entry.labels.length && this.labelIds.has(unlabeled)))
        && (!needle || [entry.title, entry.url, entry.note, entry.category, ...entry.labels.map(label => label.name)].some(value => normalize(value).includes(needle))));
      const sort = this.sortMode();
      const direction = this.reverseSort ? -1 : 1;
      if (sort === "name") shown.sort((a,b) => Number(b.pinned)-Number(a.pinned) || direction * a.title.localeCompare(b.title,undefined,{numeric:true,sensitivity:"base"}));
      if (sort === "domain") {
        const collator = new Intl.Collator(this._hass.locale?.language || this._hass.language, {sensitivity:"base"});
        const keys = new Map(shown.map(entry => [entry, hostSortKey(entry.url)]));
        shown.sort((a,b) => Number(b.pinned) - Number(a.pinned) || compareHosts(keys.get(a), keys.get(b), collator, direction));
      }
      if (sort === "newest") shown.sort((a,b) => Number(b.pinned)-Number(a.pinned) || direction * b.created_at.localeCompare(a.created_at));
      if (!this.viewReady && !this.loadError) this.body.innerHTML = `<p class="empty">${escape(this.t("loading"))}</p>`;
      else if (!this.list || !shown.length) this.body.innerHTML = `<p class="empty">${escape(this.t(!this.list ? "select_list" : entries.length ? "no_matches" : "no_entries"))}</p>`;
      else this.body.innerHTML = this.renderGroups(shown);
      this.renderGroupTools();
      this.renderCheckTools();
      this.refreshCheckIcons();
      if (!this.canReorderLinks()) return;
      const groupKey = entry => JSON.stringify([entry.category_id || normalize(entry.category), entry.pinned]);
      const byId = new Map(shown.map(entry => [entry.id, entry]));
      const siblings = id => shown.filter(entry => groupKey(entry) === groupKey(byId.get(id))).map(entry => entry.id);
      drag.bindGrips(this, this.body, {
        listen: (node, type, listener) => node.addEventListener(type, listener),
        enabled: () => !this.sortPending && !this.busy && this.canReorderLinks(),
        canMove: (from, to) => from !== to && byId.has(from) && byId.has(to) && groupKey(byId.get(from)) === groupKey(byId.get(to)),
        siblings,
        isInline: row => this.hasTileColumns(row.parentElement),
        gapTarget: (hit, source, x, y, canMove) => this.tileInGap(hit, source, x, y, canMove),
        move: (from, to, after) => void this.moveEntry(from, to, after),
      });
    }

    hasTileColumns(grid) {
      return getComputedStyle(grid).gridTemplateColumns.split(" ").length > 1;
    }

    tileInGap(hit, source, x, y, canMove) {
      const grid = source.parentElement;
      if (hit !== grid || !this.hasTileColumns(grid)) return null;
      let nearest = null;
      let shortestDistance = Infinity;
      for (const tile of grid.children) {
        if (!canMove(source.dataset.itemId, tile.dataset.itemId)) continue;
        const box = tile.getBoundingClientRect();
        const dx = Math.max(box.left - x, 0, x - box.right);
        const dy = Math.max(box.top - y, 0, y - box.bottom);
        const distance = dx * dx + dy * dy;
        if (distance < shortestDistance) {
          nearest = tile;
          shortestDistance = distance;
        }
      }
      return nearest;
    }

    searchExpandsGroups() { return Boolean(this.view.query.trim()); }

    categoryGroups(entries) {
      const categories = new Map(this.library.categories.map(category => [category.id, category]));
      const groups = new Map();
      for (const entry of entries) {
        const key = entry.category_id || (entry.category ? `dynamic:${normalize(entry.category)}` : "");
        if (!groups.has(key)) groups.set(key, {
          category: categories.get(key) || {name: entry.category || this.ui("ui.general"), icon:"mdi:shape-outline"},
          items: [],
        });
        groups.get(key).items.push(entry);
      }
      const keys = [...new Set(["", ...categories.keys(), ...groups.keys()])];
      return keys.filter(key => groups.has(key)).map(key => {
        const {category, items} = groups.get(key);
        return {category:{...category, id:key}, items};
      });
    }

    renderGroups(entries) {
      const groups = this.byLabel
        ? sections.groupByLabels(entries, this.ui("ui.without_label"), this._hass.locale?.language || this._hass.language)
        : this.categoryGroups(entries);
      return groups.map(({category, items:grouped}) => {
        const key = category.id;
        const open = this.searchExpandsGroups() || !this.closedGroups.has(key);
        const tint = color(category.color);
        return `<section class="category">
          <button type="button" class="category-header ${tint ? "colored" : ""}" data-action="toggle-group" data-value="${escape(key)}" aria-expanded="${open}" ${this.searchExpandsGroups() ? "disabled" : ""}
            ${tint ? `style="--category-color:${tint};--category-text-color:${sections.categoryTextColor(tint)}"` : ""}>
            ${icon(category.icon || "mdi:shape-outline")}<strong>${escape(category.name)}</strong>
            <span class="count">(${grouped.length})</span><ha-icon class="chevron" icon="mdi:chevron-${open ? "up" : "down"}" aria-hidden="true"></ha-icon>
          </button>
          <div class="link-entries" data-layout="${displayModes.includes(this.config.layout) ? this.config.layout : "list"}" ${open ? "" : "hidden"}>
            ${grouped.map(entry => this.renderEntry(entry)).join("")}
          </div>
        </section>`;
      }).join("");
    }

    groupHeaders() {
      return [...this.body.querySelectorAll("[data-action=toggle-group]")];
    }

    renderGroupTools() {
      const tools = this.frame.querySelector(".group-tools");
      const focus = tools.contains(this.shadowRoot.activeElement) ? this.shadowRoot.activeElement.dataset.action : "";
      const headers = this.groupHeaders();
      const expanded = headers.length > 0 && headers.every(button => button.getAttribute("aria-expanded") === "true");
      const toggleLabel = this.ui(expanded ? "ui.collapse_lowercase" : "ui.expand_lowercase");
      const key = this.byLabel ? "ui.all_labels_count" : "ui.all_categories_count";
      const allLabel = this._hass.localize?.(`component.${domain}.config_panel.${key}`, {p0:toggleLabel}) || "";
      tools.innerHTML = `${sections.groupTool({
        label:allLabel, icon:`mdi:unfold-${expanded ? "less" : "more"}-horizontal`,
        attribute:'data-action="toggle-groups"', expanded, disabled:!headers.length || this.searchExpandsGroups(),
      })}${sections.groupTool({
        label:this.ui(this.byLabel ? "ui.group_by_categories" : "ui.group_by_labels"),
        icon:this.byLabel ? "mdi:label-multiple-outline" : "mdi:shape-outline",
        attribute:'data-action="toggle-grouping"', pressed:this.byLabel, disabled:!this.list,
      })}`;
      if (focus) tools.querySelector(`[data-action="${focus}"]`)?.focus({preventScroll:true});
    }

    setGroupOpen(button, open) {
      if (open) this.closedGroups.delete(button.dataset.value);
      else this.closedGroups.add(button.dataset.value);
      button.setAttribute("aria-expanded", String(open));
      button.querySelector(".chevron").setAttribute("icon", open ? "mdi:chevron-up" : "mdi:chevron-down");
      button.nextElementSibling.hidden = !open;
    }

    definitionColor(record) {
      return color(record.color) ? `style="--link-accent:${record.color}"` : "";
    }

    checkableEntries() {
      const check = globalThis.HaListManagerLinkCheck;
      return this.list ? this.library.entries.filter(entry => check.enabled(entry.check_mode, this.list)) : [];
    }

    renderCheckTools() {
      const host = this.frame.querySelector(".check-tools");
      const batch = this.checkBatch;
      if (!this._hass.user?.is_admin || !this.list || this.list.link_check_disabled === true) {
        host.innerHTML = "";
        this.checkToast.hidden = true;
        return;
      }
      const label = this.t("check_batch");
      let button = host.querySelector("button");
      if (!button || button.querySelector("span").textContent !== label) {
        host.innerHTML = sections.groupTool({label, icon:"mdi:lan-check", attribute:'data-action="check-batch"'});
        button = host.querySelector("button");
      }
      button.disabled = !batch?.running && !this.checkableEntries().length;
      button.toggleAttribute("data-batch-running", Boolean(batch?.running));
      button.setAttribute("aria-label", batch?.running ? this.t("check_batch_show_progress") : label);
      button.title = batch?.running ? this.t("check_batch_progress", batch) : label;
      button.style.setProperty("--check-progress", batch?.running ? `${100 * batch.done / batch.total}%` : "0%");
      this.renderCheckToast();
    }

    updateCheckBatch(batch, entry) {
      const previous = this.checkBatch;
      if (batch.list_id !== this.listId || previous?.run_id > batch.run_id) return;
      const sameRun = previous?.run_id === batch.run_id;
      if (sameRun && !previous.running) return;
      const completedEntries = sameRun ? previous.completedEntries : new Map();
      if (sameRun && previous.done > batch.done) {
        // A newly connected card can see a completion before its initial snapshot arrives.
        if (!previous.pending && batch.pending_ids) {
          previous.pending = new Set(batch.pending_ids.filter(id => !completedEntries.has(id)));
          this.refreshCheckIcons();
        }
        return;
      }
      const pending = !batch.running ? null : batch.pending_ids ? new Set(batch.pending_ids)
        : sameRun ? previous.pending : null;
      if (entry) {
        pending?.delete(entry.id);
        completedEntries.set(entry.id, entry);
      }
      this.checkBatch = {...batch, pending, completedEntries};
      if (previous?.running && !batch.running && this.visibleCheckRun === batch.run_id) this.scheduleCheckToastDismissal();
      this.renderCheckTools();
      this.refreshCheckIcons();
    }

    renderCheckToast() {
      const batch = this.checkBatch;
      const visible = Boolean(this.list?.link_check_disabled !== true && batch && this.visibleCheckRun === batch.run_id);
      this.checkToast.hidden = !visible;
      if (!visible) return;
      const key = batch.running ? "check_batch_progress" : batch.failed ? "check_batch_stopped" : "check_batch_complete";
      const skipped = batch.total - batch.checked;
      const message = this.t(key, {...batch, unreachable:batch.checked - batch.reachable})
        + (!batch.running && !batch.failed && skipped > 0 ? ` · ${this.t("check_batch_skipped",{skipped})}` : "");
      const status = this.checkToast.querySelector("[role=status]");
      if (status.textContent !== message) status.textContent = message;
      this.checkToast.querySelector("button").setAttribute("aria-label",this.ui("ui.close"));
    }

    scheduleCheckToastDismissal() {
      clearTimeout(this.checkToastTimer);
      this.checkToastTimer = setTimeout(() => this.dismissCheckToast(), 8000);
    }

    dismissCheckToast() {
      clearTimeout(this.checkToastTimer);
      this.visibleCheckRun = null;
      if (this.checkToast) this.checkToast.hidden = true;
    }

    showCheckToast() {
      if (!this.checkBatch) return;
      this.visibleCheckRun = this.checkBatch.run_id;
      if (!this.checkBatch.running) this.scheduleCheckToastDismissal();
      this.renderCheckToast();
    }

    openCheckBatch(trigger) {
      if (this.checkBatch?.running) return this.showCheckToast();
      const count = this.checkableEntries().length;
      if (!count || this.dialog.open) return;
      this.dialogTrigger = trigger;
      this.pending = {action:"check-batch", listId:this.listId};
      this.dialog.innerHTML = `<header><h2 id="link-dialog-title">${escape(this.t("check_batch"))}</h2>
        ${this.button("cancel",this.t("cancel"),"close","data-compact","icon-button")}</header>
        <p>${escape(this.t("check_batch_confirm",{count}))}</p><p data-dialog-error role="status"></p>
        <footer><button type="button" class="primary" data-action="confirm-check-batch">${escape(this.t("check_batch_start"))}</button>
        <button type="button" data-action="cancel">${escape(this.t("cancel"))}</button></footer>`;
      this.dialog.showModal();
      this.dialog.querySelector("footer [data-action=cancel]").focus({preventScroll:true});
    }

    async startCheckBatch(button) {
      const pending = this.pending;
      button.disabled = true;
      try {
        const batch = await this.ws("check_batch", {list_id:pending.listId, confirm:true});
        if (!this.isConnected) return;
        this.updateCheckBatch(batch);
        if (this.listId === pending.listId) this.showCheckToast();
        if (this.pending === pending) this.dialog.close();
      } catch (error) {
        if (this.pending === pending) this.dialog.querySelector("[data-dialog-error]").textContent = error.message || String(error);
      } finally {
        if (button.isConnected) button.disabled = false;
      }
    }

    async checkEntryFromDot(entry, review = true) {
      const check = globalThis.HaListManagerLinkCheck;
      if (!entry || !check.enabled(entry.check_mode, this.list) || this.checkingEntries.has(entry.id)) return;
      const listId = this.listId;
      const current = () => this.isConnected && this.listId === listId &&
        this.library.entries.some(item => item.id === entry.id && item.url === entry.url && check.enabled(item.check_mode, this.list));
      try {
        const result = await this.requestLinkCheck({list_id:listId, entry_id:entry.id});
        if (review && result.status === "certificate" && current()) {
          void targets.reviewCertificate(this.frame, {hass:this._hass, t:(key, values) => this.t(key, values),
            url:entry.url, current, retry:() => this.checkEntryFromDot(entry, false)});
        }
      } catch (error) {
        if (this.isConnected && this.listId === listId) {
          this.feedback = error.message || String(error);
          this.frame.querySelector(".notice").textContent = this.feedback;
        }
      }
    }

    async requestLinkCheck(request) {
      const entry = this.library.entries.find(item => item.id === request.entry_id);
      const tracksIcon = entry && (request.url === undefined || request.url === entry.url) && !this.checkingEntries.has(entry.id);
      if (tracksIcon) {
        this.checkingEntries.add(entry.id);
        this.refreshCheckIcons();
      }
      try {
        const result = await this.ws("check", request);
        if (tracksIcon && this.isConnected && this.listId === request.list_id) await this.reload();
        return result;
      } finally {
        if (tracksIcon) {
          this.checkingEntries.delete(entry.id);
          this.refreshCheckIcons();
        }
      }
    }

    checkAppearance(entry, now) {
      if (this.checkingEntries.has(entry.id) || this.checkBatch?.pending?.has(entry.id)) {
        return {state:"checking", label:this.t("check_pending")};
      }
      const update = this.checkBatch?.completedEntries.get(entry.id);
      const saved = entry.check_result;
      const result = update?.result && update.url === entry.url && (!saved || update.result.checked_at > saved.checked_at)
        ? update.result : saved;
      if (!result) return {state:"unchecked", label:this.checkLabel()};
      const configured = this.config.check_valid_minutes;
      const minutes = Number.isFinite(configured) && configured >= 0 ? configured : defaults.check_valid_minutes;
      const expiresAt = minutes > 0 ? Date.parse(result.checked_at) + minutes * 60000 : Infinity;
      const label = this.checkLabel(result);
      if (now >= expiresAt) return {state:"stale", label:this.t("check_stale",{last_result:label})};
      return {state:result.ok ? "ok" : "error", label, expiresAt};
    }

    refreshCheckIcons() {
      clearTimeout(this.checkExpiryTimer);
      if (!this.isConnected || !this.body || this.body.hidden) return;
      const entries = new Map(this.library.entries.map(entry => [entry.id, entry]));
      const now = Date.now();
      let nextExpiry = Infinity;
      for (const iconButton of this.body.querySelectorAll("[data-check-state]")) {
        const entry = entries.get(iconButton.closest("[data-entry-id]").dataset.entryId);
        if (!entry) continue;
        const {state, label, expiresAt = Infinity} = this.checkAppearance(entry, now);
        nextExpiry = Math.min(nextExpiry, expiresAt);
        if (iconButton.dataset.checkState === state && iconButton.title === label) continue;
        const busy = state === "checking";
        const interactive = iconButton.matches("button");
        iconButton.dataset.checkState = state;
        iconButton.title = label;
        iconButton.setAttribute("aria-label", interactive && !busy ? this.t("check_dot",{status:label}) : label);
        if (interactive) {
          iconButton.disabled = busy;
          if (busy) iconButton.setAttribute("aria-busy","true");
          else iconButton.removeAttribute("aria-busy");
        }
      }
      if (Number.isFinite(nextExpiry)) {
        this.checkExpiryTimer = setTimeout(() => this.refreshCheckIcons(),
          Math.min(2147483647, Math.max(0, nextExpiry - Date.now())));
      }
    }

    checkLabel(result) {
      return globalThis.HaListManagerLinkCheck.resultLabel(result, (key, values) => this.t(key, values),
        this._hass.locale?.language || this._hass.language);
    }

    syncDialogCheckPolicy(isWeb = this.pending?.destination?.web) {
      const check = globalThis.HaListManagerLinkCheck;
      const editor = this.dialog.querySelector("[data-link-web-check]");
      const button = this.dialog.querySelector("[data-action=entry-check]");
      if (editor) {
        const mode = editor.querySelector("[name=check_mode]");
        const blocked = this.list?.link_check_disabled === true;
        mode.disabled = blocked;
        editor.hidden = !isWeb || blocked;
        mode.querySelector('option[value="default"]').textContent = this.t(check.defaultKey(this.list));
        if (button) button.hidden = !check.enabled(mode.value, this.list);
      } else if (button) {
        const entry = this.library.entries.find(item => item.id === this.pending?.id);
        button.hidden = !entry || !check.enabled(entry.check_mode, this.list);
      }
      if (button?.hidden) targets.showCertificateReview(this.dialog.querySelector("[data-link-check-certificate]"));
    }

    renderEntryIcon(entry, url) {
      const faviconUrl = this.config.show_website_icons === true && !entry.icon && url
        ? `${url.origin}/favicon.ico` : "";
      const favicon = faviconUrl && !this.unavailableFavicons.has(faviconUrl)
        ? `<img class="entry-favicon" src="${escape(faviconUrl)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" alt="">` : "";
      const glyph = icon(entry.icon || defaultIcon) + favicon;
      const colorStyle = this.definitionColor(entry);
      if (!globalThis.HaListManagerLinkCheck.enabled(entry.check_mode, this.list)) {
        return `<span class="entry-icon" ${colorStyle}>${glyph}</span>`;
      }
      const attributes = `class="entry-icon link-check-dot" ${colorStyle} data-check-state="unchecked"`;
      if (!this._hass.user?.is_admin) return `<span ${attributes} role="img">${glyph}</span>`;
      return `<button ${attributes} type="button" data-action="entry-check-dot">${glyph}</button>`;
    }

    async checkLink(button) {
      if (button.hidden || this.list?.link_check_disabled === true) return;
      const pending = this.pending;
      const urlField = this.dialog.querySelector("[name=url]");
      const url = urlField?.value.trim();
      if (urlField && !urlField.reportValidity()) return;
      const resultBox = this.dialog.querySelector("[data-link-check-result]");
      const certificateBox = this.dialog.querySelector("[data-link-check-certificate]");
      const current = () => button.isConnected && !button.hidden && this.pending === pending &&
        (!urlField || (!urlField.disabled && urlField.value.trim() === url));
      targets.showCertificateReview(certificateBox);
      resultBox.textContent = this.t("check_pending");
      button.disabled = true;
      try {
        const result = await this.requestLinkCheck({list_id:pending.listId,
          ...(pending.id ? {entry_id:pending.id} : {}),
          ...(urlField ? {url, check_mode:this.dialog.querySelector("[name=check_mode]").value} : {}),
        });
        if (current()) {
          resultBox.textContent = this.checkLabel(result);
          if (result.status === "certificate") {
            const target = url ?? this.library.entries.find(item => item.id === pending.id)?.url;
            if (target) targets.showCertificateReview(certificateBox, {
              hass:this._hass, t:(key, values) => this.t(key, values), url:target, current,
              retry:() => {
                void pending.destination?.refreshCertificateTrust();
                return this.checkLink(button);
              },
            });
          }
        }
      } catch (error) {
        if (button.isConnected && this.pending === pending && (!urlField || urlField.value.trim() === url)) {
          resultBox.textContent = error.message || String(error);
        }
      } finally {
        if (button.isConnected) button.disabled = false;
      }
    }

    entityValue(id) {
      const state = this._hass?.states?.[id];
      return state ? this._hass.formatEntityState?.(state) || state.state : "";
    }

    renderEntry(entry) {
      const url = safeUrl(entry.url);
      const path = targets.path(entry.url);
      const entity = targets.entity(entry.url);
      const runnable = targets.runnable(entry.url);
      const search = targets.search(entry.url);
      const newTabIcon = this.config.show_new_tab_icon !== false ? ` ${icon("mdi:open-in-new")}` : "";
      const name = escape(entry.title);
      const linkAttributes = url ? `href="${escape(url.href)}" target="_blank" rel="noopener noreferrer"`
        : path ? `href="${escape(path)}"` : "";
      const title = linkAttributes
        ? `<a class="item-name link-target" ${linkAttributes}>${name}${url ? newTabIcon : ""}</a>`
        : search ? `<button class="item-name link-target link-entity" type="button" data-action="entry-search">${name} ${icon("mdi:magnify")}</button>`
        : runnable ? `<button class="item-name link-target link-entity" type="button" data-action="entry-run" title="${escape(this.t("target_run"))}" aria-label="${escape(this.t("target_run_named",{name:entry.title}))}">${name} ${icon("mdi:play")}</button>`
        : entity ? `<button class="item-name link-target link-entity" type="button" data-action="entry-open-entity">${name}</button>`
        : `<span class="item-name">${name}</span>`;
      const labels = entry.labels.filter(label => !label.hide_in_items);
      const manual = this.canReorderLinks();
      const move = this.ui("ui.sort_item_grip");
      const address = escape(url?.host || search?.address.host || entity || runnable || entry.url);
      const addressMarkup = linkAttributes
        ? `<a class="meta entry-address" ${linkAttributes} title="${escape(entry.url)}">${address}</a>`
        : entity ? `<button class="meta entry-address link-target link-entity" type="button" data-action="entry-open-entity"
            title="${address}">${address}</button>`
        : `<span class="meta entry-address" title="${address}">${address}</span>`;
      return `<article class="item link-entry${manual ? " manual-sort with-image" : ""}" data-item-id="${escape(entry.id)}" data-entry-id="${escape(entry.id)}">
        ${manual ? `<button type="button" class="sort-grip" data-sort-grip="${escape(entry.id)}" aria-label="${escape(move)}" title="${escape(move)}">${icon("mdi:drag-vertical")}</button>` : ""}
        ${this.renderEntryIcon(entry, url)}
        <div class="entry-copy">
          <div class="entry-title">${title}${entry.pinned ? icon("mdi:pin-outline") : ""}</div>
          ${entity && entry.show_entity_value ? `<span class="meta" data-link-entity-value="${escape(entity)}">${escape(this.entityValue(entity))}</span>`
            : this.config.show_link_address !== false ? addressMarkup : ""}
          ${this.config.show_notes !== false && entry.note ? `<p class="entry-note">${escape(entry.note)}</p>` : ""}
          ${labels.length ? `<div class="labels">${labels.map(label => sections.itemLabel(label)).join("")}</div>` : ""}
        </div>
        ${this.showEntryMenu ? this.button("entry-options", this.t("entry_menu"), "dots-vertical", "data-compact", "icon-button entry-more") : ""}
      </article>`;
    }

    async click(event) {
      const control = event.target.closest("[data-open-selection],[data-inline-choice],[data-picker-list],[data-remove-label]");
      if (control) {
        if (control.dataset.openSelection) this.openPicker(control.dataset.openSelection, control);
        else if (control.hasAttribute("data-inline-choice")) this.chooseInline(control.dataset.kind, control.dataset.inlineChoice);
        else if (control.dataset.pickerList) {
          const kind = control.dataset.pickerList;
          const wasOpen = !this.dialog.querySelector(`[data-options="${kind}"]`).hidden;
          const input = this.dialog.querySelector(`[data-picker-input="${kind}"]`);
          input.blur();
          if (wasOpen) this.hideInlineOptions();
          else {
            this.renderInlineOptions(kind, true);
            this.dialog.querySelector(".picker-current")?.scrollIntoView({block:"nearest"});
          }
        } else {
          this.pending.label_ids = this.pending.label_ids.filter(id => id !== control.dataset.removeLabel);
          this.refreshLinkEditor();
        }
        return;
      }
      const button = event.target.closest("button[data-action]");
      if (!button) return;
      const action = button.dataset.action;
      const row = button.closest("[data-entry-id]");
      const entry = this.library.entries.find(item=>item.id===row?.dataset.entryId);
      const trigger = button;
      if (action === "entry-search" && entry && targets.search(entry.url)) return this.openDialog(action, entry, trigger);
      if (action === "entry-run" && entry && targets.canOpen(entry.url, this._hass)) {
        if (this.runningTargets.has(entry.url)) return;
        this.runningTargets.add(entry.url);
        button.disabled = true;
        const {generation, listId} = this;
        try {
          await targets.run(entry.url, this._hass);
        } catch {
          if (this.isConnected && this.generation === generation && this.listId === listId) {
            this.frame.querySelector(".notice").textContent = this.t("target_run_failed", {name:entry.title});
          }
        } finally {
          this.runningTargets.delete(entry.url);
          button.disabled = false;
        }
        return;
      }
      if (action === "entry-open-entity" && entry && targets.canOpen(entry.url, this._hass)) {
        this.dispatchEvent(new CustomEvent("hass-more-info", {
          detail:{entityId:targets.entity(entry.url)}, bubbles:true, composed:true,
        }));
        return;
      }
      if (action === "clear-query") {
        this.setQuery("");
        this.frame.querySelector("[data-field=query]").focus({preventScroll:true});
        return;
      }
      if (action === "paste-link") return this.pasteLink(trigger);
      if (action === "fullscreen") return this.setFullscreen(!this.fullscreen);
      if (action === "large") {
        const wasLarge = Boolean(this.large);
        if (this.fullscreen) await this.setFullscreen(false);
        if (this.isConnected && !this.fullscreen && Boolean(this.large) === wasLarge) this.setLarge(!wasLarge);
        return;
      }
      if (action === "collapse") {
        this.saveView();
        this.collapsed = !this.collapsed;
        this.storeView();
        this.renderAtSavedScroll();
        this.frame.querySelector(".brand-title")?.focus({preventScroll:true});
        return;
      }
      if (action === "toggle-grouping") {
        this.closeFilterMenu();
        drag.cancel(this);
        this.byLabel = !this.byLabel;
        this.saveFilterSettings();
        this.renderFilterMenu();
        this.renderEntries();
        return;
      }
      if (action === "toggle-group" || action === "toggle-groups") {
        if (this.searchExpandsGroups()) return;
        const open = button.getAttribute("aria-expanded") !== "true";
        const buttons = action === "toggle-groups" ? this.groupHeaders() : [button];
        buttons.forEach(header => this.setGroupOpen(header, open));
        this.saveFilterSettings();
        this.renderGroupTools();
        return;
      }
      if (action === "filter-toggle") {
        if (button.getAttribute("aria-expanded") === "true") this.closeFilterMenu(true);
        else this.openFilterMenu();
        return;
      }
      if (action === "filter-labels") {
        this.closeFilterMenu();
        this.openPicker("filter-labels", this.frame.querySelector("[data-action=filter-toggle]"));
        return;
      }
      if (action === "filter-sort-grips" || action === "filter-entry-menu") {
        const preference = action === "filter-sort-grips" ? "showSortGrips" : "showEntryMenu";
        const enabled = this[preference] = !this[preference];
        button.setAttribute("aria-checked", String(enabled));
        button.querySelector("ha-icon").setAttribute("icon", enabled ? "mdi:checkbox-marked" : "mdi:checkbox-blank-outline");
        const menu = button.closest("[data-filter-menu]");
        menu.querySelector("#entry-menu-hint").textContent = this.entryMenuHint();
        this.saveFilterSettings();
        this.saveView();
        this.renderEntries();
        this.positionFilterMenu(this.frame.querySelector("[data-action=filter-toggle]"), menu);
        this.queueLayout();
        return;
      }
      if (action === "filter-sort" || action === "filter-direction" || action === "filter-reset") {
        this.closeFilterMenu();
        if (action === "filter-reset") {
          this.labelIds.clear();
          this.sort = null;
          this.reverseSort = false;
        } else if (action === "filter-direction") {
          this.reverseSort = !this.reverseSort;
        } else {
          this.sort = button.dataset.value;
        }
        this.saveFilterSettings();
        this.saveView();
        this.renderAtSavedScroll();
        this.frame.querySelector("[data-action=filter-toggle]")?.focus({preventScroll:true});
        return;
      }
      if (action === "entry-delete" && this.pending?.action === "entry-edit") {
        const original = this.dialogTrigger;
        this.dialog.close();
        return this.openDialog(action, this.library.entries.find(item => item.id === this.pending.id), original);
      }
      if (action === "entry-copy-draft") return this.copyEntryDraft();
      if (action === "cancel") { if (!this.busy) this.dialog.close(); return; }
      if (action === "reset-color") {
        const color = this.dialog.querySelector("[name=color]");
        color.value = "#000000";
        delete color.dataset.custom;
        button.disabled = true;
        return;
      }
      if (action === "entry-check") return this.checkLink(button);
      if (action === "entry-check-dot") return this.checkEntryFromDot(entry);
      if (action === "check-batch") return this.openCheckBatch(button);
      if (action === "confirm-check-batch") return this.startCheckBatch(button);
      if (action === "save-duplicate") return this.submit(true);
      if (this.pending?.action === "entry-options" && entry) {
        this.dialog.close();
        const original = this.dialogTrigger;
        this.dialogTrigger = null;
        if (action === "entry-copy") return this.copy(this.shareableUrl(entry.url), original);
        if (["entry-edit", "entry-delete", "entry-qr"].includes(action)) return this.openDialog(action, entry, original);
      }
      if (action === "entry-copy" && entry) return this.copy(this.shareableUrl(entry.url), trigger);
      if (entry && ["entry-pin","entry-unpin"].includes(action)) {
        this.saveView();
        try { await this.ws("change_entry",{list_id:this.listId,entry_id:entry.id,operation:action.slice(6)}); await this.reload(); }
        catch (error) { this.feedback = error.message || String(error); this.render(); }
        return;
      }
      if (["entry-create", "entry-edit", "entry-delete", "entry-options"].includes(action)) this.openDialog(action,entry,trigger);
    }

    copyEntryDraft() {
      if (this.busy || this.pending?.action !== "entry-edit" || this.pending.listId !== this.listId) return;
      const {destination} = this.pending;
      this.pending = {...this.pending, action:"entry-create", id:undefined, duplicateUrl:null};
      destination.useForNewEntry();
      this.dialog.querySelector("#link-dialog-title").textContent = this.t("add_link");
      this.dialog.querySelector("[data-copy-draft-notice]").hidden = false;
      this.dialog.querySelector("[data-action=entry-copy-draft]").remove();
      this.dialog.querySelector("footer [data-action=entry-delete]").remove();
      this.dialog.querySelector("[data-dialog-error]").textContent = "";
      const checkResult = this.dialog.querySelector("[data-link-check-result]");
      if (checkResult) checkResult.textContent = this.checkLabel();
      targets.showCertificateReview(this.dialog.querySelector("[data-link-check-certificate]"));
      const addressField = destination.web ? "[name=url]" : destination.search ? "[data-link-search-example]" : "header button";
      this.dialog.querySelector(addressField)?.focus({preventScroll:true});
      this.dialog.scrollTop = 0;
    }

    async pasteLink(trigger) {
      if (this.config.show_clipboard_button !== true || this.dialog.open) return;
      const {listId, generation} = this;
      this.openDialog("entry-create", null, trigger, {fromClipboard:true});
      const field = this.dialog.querySelector("[name=url]");
      const help = this.dialog.querySelector("[data-clipboard-help]");
      let edited = false;
      field.addEventListener("input", () => { edited = true; }, {once:true});
      let url = "";
      try {
        url = queryUrl(await navigator.clipboard?.readText?.() || "");
      } catch { /* The URL field also supports pasting manually. */ }
      if (!field.isConnected || field.disabled || !this.dialog.open || this.listId !== listId || this.generation !== generation || edited
          || this.config.show_clipboard_button !== true) return;
      if (url) {
        field.value = url;
        help.hidden = true;
        const title = this.dialog.querySelector("[name=title]");
        title.placeholder = safeUrl(url).hostname || title.placeholder;
        field.dispatchEvent(new Event("input"));
        field.dispatchEvent(new Event("change"));
      } else if (this.shadowRoot.activeElement === this.dialog.querySelector("header button")) {
        field.focus({preventScroll:true});
      }
    }

    shareableUrl(url) {
      return targets.path(url) ? new URL(url, location.origin).href : safeUrl(url) ? url : "";
    }

    async copy(url, trigger) {
      if (!url) return;
      let copied = false;
      try {
        if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(url); copied = true; }
      } catch { /* HTTP and restricted browsers use the selection fallback. */ }
      if (!copied && this.isConnected) {
        const field = document.createElement("textarea");
        field.value = url;
        field.style.cssText = "position:fixed;inset:0 auto auto 0;opacity:0";
        this.shadowRoot.append(field);
        field.focus({preventScroll:true});
        field.select();
        try { copied = Boolean(document.execCommand?.("copy")); } catch {}
        field.remove();
      }
      if (!this.isConnected) return;
      if (!copied) {
        this.openDialog("copy-fallback",{url},trigger);
        return;
      }
      this.frame.querySelector(".notice").textContent = this.t("copied");
      trigger?.focus({preventScroll:true});
    }

    selectionRecords(kind) {
      if (kind === "labels") return this.library.labels;
      const saved = this.library.categories;
      const names = new Set(saved.map(category => normalize(category.name)));
      const records = [{id:"", name:this.ui("ui.general"), icon:"mdi:shape-outline", general:true}, ...saved];
      for (const entry of this.library.entries) {
        const name = normalize(entry.category);
        if (!entry.category_id && name && !names.has(name)) {
          names.add(name);
          records.push({id:`dynamic:${name}`, name:entry.category, icon:"mdi:shape-outline", dynamic:true});
        }
      }
      return records;
    }

    selectionScope(record) {
      if (record.general) return this.ui("ui.no_category");
      if (record.dynamic) return this.ui("ui.dynamic");
      if (record.scope === "list") return this.ui("ui.this_list");
      if (record.scope === "list_type") return this.t("title");
      return this.ui("ui.global");
    }

    renderEditorSelection(kind) {
      const categories = kind === "categories";
      const field = categories ? "category" : "labels";
      const available = categories || this.library.labels.length > 0;
      const placeholder = this.ui(categories ? "ui.category_search_or_create" : "ui.browse_labels");
      const choose = this.ui(`selection.choose_${kind}`);
      const input = `<input type="text" data-picker-input="${kind}" aria-label="${escape(this.t(field))}"
        maxlength="100" placeholder="${escape(placeholder)}" autocomplete="off" ${available ? "" : "disabled"}
        value="${escape(categories ? this.pending.categoryName : "")}">`;
      const listLabel = this.ui("ui.open_picker_close_keyboard");
      const buttons = `<button type="button" class="picker-list-trigger inline-picker-trigger" data-picker-list="${kind}" aria-label="${escape(listLabel)}"
        title="${escape(listLabel)}" aria-expanded="false" ${available ? "" : "disabled"}>${icon("mdi:gesture-tap-button")}</button>
        ${sections.selectionButton(kind, choose, !available)}`;
      const options = `<div class="picker-options ${categories ? "category" : "label"}-picker-options" data-options="${kind}" hidden></div>`;
      const help = categories ? this.t("category_help") : available ? this.t("label_help") : this.ui("labels.none_created");
      const content = categories
        ? `<div class="dialog-field"><div class="category-combo picker-popup-host">${input}${buttons}${options}</div><p class="field-help">${escape(help)}</p></div>`
        : `<div class="label-selector"><div class="selected-labels" data-selected-labels hidden></div><div class="label-combo">
             <div class="label-search picker-popup-host">${icon("mdi:magnify")}${input}${buttons}</div>${options}</div>
             <p class="field-help">${escape(help)}</p></div>`;
      return sections.render(this, {kind:field, title:this.t(field), summary:this._editorSectionSummary(field), content});
    }

    setCategoryName(name, id = null) {
      const saved = id === null
        ? this.library.categories.find(record => normalize(record.name) === normalize(name))
        : this.library.categories.find(record => record.id === id);
      this.pending.category_id = saved?.id || "";
      this.pending.categoryName = saved?.name || name;
      sections.refresh(this, this.dialog);
    }

    refreshLinkEditor() {
      const selected = this.dialog.querySelector("[data-selected-labels]");
      if (!selected) return;
      selected.innerHTML = this.library.labels.filter(label => this.pending.label_ids.includes(label.id)).map(label => `
        <button type="button" class="selected-label" data-remove-label="${escape(label.id)}"
          aria-label="${escape(this.ui("ui.remove") + " " + label.name)}" ${color(label.color) ? `style="--label-color:${label.color}"` : ""}>
          ${icon(label.icon || "mdi:label-outline")}<span>${escape(label.name)}</span><ha-icon class="remove-label" icon="mdi:close"></ha-icon>
        </button>`).join("");
      selected.hidden = !selected.childElementCount;
      sections.refresh(this, this.dialog);
    }

    hideInlineOptions() {
      this.dialog.querySelectorAll("[data-options]").forEach(node => { node.hidden = true; });
      this.dialog.querySelectorAll("[data-picker-list]").forEach(button => {
        button.classList.remove("active");
        button.setAttribute("aria-expanded", "false");
      });
    }

    renderInlineOptions(kind, all = false) {
      this.hideInlineOptions();
      const input = this.dialog.querySelector(`[data-picker-input="${kind}"]`);
      const menu = this.dialog.querySelector(`[data-options="${kind}"]`);
      const trigger = this.dialog.querySelector(`[data-picker-list="${kind}"]`);
      const categories = kind === "categories";
      const needle = all ? "" : normalize(input.value);
      const records = this.selectionRecords(kind).filter(record => (record.general || normalize(record.name).includes(needle))
        && (categories || !this.pending.label_ids.includes(record.id)));
      menu.innerHTML = records.length ? records.map(record => sections.pickerOption(record, {
        kind: categories ? "category" : "label",
        attributes: `data-kind="${kind}" data-inline-choice="${escape(record.id)}"`,
        scope: this.selectionScope(record),
        current: categories && (record.general ? !this.pending.categoryName.trim()
          : normalize(record.name) === normalize(this.pending.categoryName)),
        filterLabel: categories ? "" : this.ui("labels.filter_label"),
      })).join("") : `<p class="picker-empty">${escape(this.ui("labels.no_matches"))}</p>`;
      menu.hidden = false;
      trigger.classList.add("active");
      trigger.setAttribute("aria-expanded", "true");
    }

    chooseInline(kind, id) {
      const record = this.selectionRecords(kind).find(option => option.id === id);
      if (!record) return;
      const input = this.dialog.querySelector(`[data-picker-input="${kind}"]`);
      if (kind === "categories") {
        this.setCategoryName(record.general ? "" : record.name, record.id);
        input.value = this.pending.categoryName;
      } else {
        this.pending.label_ids = [...new Set([...this.pending.label_ids, id])];
        input.value = "";
        this.refreshLinkEditor();
      }
      this.hideInlineOptions();
    }

    openPicker(kind, trigger) {
      if (this.picker.open || this.busy) return;
      this.hideInlineOptions();
      this.pickerState = {kind, trigger, selected:new Set(kind === "filter-labels" ? this.labelIds : this.pending.label_ids)};
      const labels = kind !== "categories";
      this.picker.innerHTML = `<section class="dialog selection-dialog"><header><h2 id="link-selection-title">${escape(this.ui(kind === "filter-labels" ? "filters.label_menu" : `selection.${kind}`))}</h2>
        ${this.button("picker-cancel", this.ui("ui.close"), "close", "data-compact", "icon-button")}</header>
        <label class="selection-search"><span>${escape(this.ui("selection.search"))}</span><input type="search" autocomplete="off"></label>
        <div class="selection-grid" data-selection-grid></div><footer>
        ${labels ? `<button type="button" class="primary" data-action="picker-apply">${escape(this.ui("selection.apply"))}</button>
          <button type="button" data-action="picker-clear">${escape(this.ui("selection.clear"))}</button>` : ""}
        <button type="button" data-action="picker-cancel">${escape(this.t("cancel"))}</button></footer></section>`;
      this.renderPickerOptions();
      this.picker.showModal();
      this.picker.querySelector("header button").focus({preventScroll:true});
    }

    renderPickerOptions() {
      const {kind, selected} = this.pickerState;
      const needle = normalize(this.picker.querySelector("input").value);
      const fromFilter = kind === "filter-labels";
      const records = fromFilter ? [{id:unlabeled,name:this.ui("filters.unlabeled"),icon:"mdi:label-off-outline"}, ...this.library.labels]
        : this.selectionRecords(kind);
      const options = records.filter(record => normalize(record.name).includes(needle));
      const render = record => {
        const active = kind !== "categories" ? selected.has(record.id)
          : record.general ? !this.pending.categoryName.trim() : normalize(record.name) === normalize(this.pending.categoryName);
        const tint = color(record.color);
        if (fromFilter) return `<button type="button" class="filter-label ${active ? "selected" : ""}"
          data-selection-option="${escape(record.id)}" aria-pressed="${active}" ${tint ? `style="--filter-color:${tint}"` : ""}>
          ${icon(record.icon || "mdi:label-outline")}<span>${escape(record.name)}${sections.labelMarker(record,this.ui("labels.filter_only"))}</span>
          ${icon(active ? "mdi:checkbox-marked" : "mdi:checkbox-blank-outline")}</button>`;
        return `<button type="button" class="selection-chip ${active ? "selected" : ""}" data-selection-option="${escape(record.id)}" aria-pressed="${active}"
          ${tint ? `style="--selection-color:${tint};--selection-ink:${sections.categoryTextColor(tint)}"` : ""}>
          ${icon(record.icon || "mdi:label-outline")}<span><strong>${escape(record.name)}</strong><small>${escape(this.selectionScope(record))}</small></span>
          ${active ? '<ha-icon class="selection-check" icon="mdi:check"></ha-icon>' : ""}</button>`;
      };
      this.picker.querySelector("[data-selection-grid]").innerHTML = !options.length
        ? `<p class="field-help">${escape(this.ui("selection.empty"))}</p>`
        : kind !== "categories"
          ? sections.renderLabelGroups(options, render, this.ui("labels.filter_only"), this.ui("labels.other"))
          : options.map(render).join("");
    }

    handlePickerClick(event) {
      if (event.target === this.picker) {
        this.picker.close();
        return;
      }
      const button = event.target.closest("button");
      if (!button) return;
      const {kind, selected} = this.pickerState;
      const option = button.dataset.selectionOption;
      if (option !== undefined) {
        if (kind === "categories") {
          this.picker.close();
          this.chooseInline(kind, option);
        } else {
          if (!selected.delete(option)) selected.add(option);
          this.renderPickerOptions();
          [...this.picker.querySelectorAll("[data-selection-option]")].find(node => node.dataset.selectionOption === option)?.focus({preventScroll:true});
        }
      } else if (button.dataset.action === "picker-clear") {
        selected.clear();
        this.renderPickerOptions();
      } else if (button.dataset.action === "picker-apply") {
        if (kind === "filter-labels") {
          this.labelIds = new Set(selected);
          this.saveFilterSettings();
          this.saveView();
          this.renderAtSavedScroll();
        } else {
          this.pending.label_ids = [...selected];
          this.refreshLinkEditor();
        }
        this.picker.close();
      } else if (button.dataset.action === "picker-cancel") this.picker.close();
    }

    async drawLinkQr(url) {
      const holder = this.dialog.querySelector(".link-qr-image");
      const status = this.dialog.querySelector("[data-link-qr-status]");
      const pending = this.pending;
      const isCurrent = () => holder.isConnected && this.dialog.open && this.pending === pending;
      try {
        await globalThis.HaListManagerQrEncoder.load();
        if (!isCurrent()) return;
        const QRCode = globalThis.QRCode;
        new QRCode(holder,{text:url,width:256,height:256,colorDark:"#000000",colorLight:"#ffffff",correctLevel:QRCode.CorrectLevel.M});
        holder.hidden = false;
        status.textContent = "";
      } catch {
        if (isCurrent()) status.textContent = this.t("qr_code_failed");
      }
    }

    openDialog(action, entry, trigger, {fromClipboard = false} = {}) {
      if (this.dialog.open) return;
      this.saveView();
      this.dialogTrigger = trigger;
      const listId = this.listId;
      const deleting = action.endsWith("-delete");
      const isOptions = action === "entry-options";
      const isCopy = action === "copy-fallback";
      const isQr = action === "entry-qr";
      const isSearch = action === "entry-search";
      const fromQuery = action === "entry-create" && !fromClipboard ? queryUrl(this.view.query) : "";
      const url = isQr ? this.shareableUrl(entry.url) : entry?.url || fromQuery;
      const menuUrl = isOptions ? this.shareableUrl(url) : "";
      this.pending = {action,listId,id:entry?.id,category_id:entry?.category_id || "",
        categoryName:entry?.category || "", initialCategory:entry?.category || "",
        label_ids:entry?.labels.map(label => label.id) || [], sourceQuery:fromQuery ? this.view.query : null,
        ...(isSearch ? {searchTarget:url} : {})};
      const titles = {"entry-create":"add_link","entry-edit":"edit","entry-delete":"delete","copy-fallback":"copy_url","entry-qr":"qr_code"};
      const label = (key,field) => `<label><span>${escape(this.t(key))}</span>${field}</label>`;
      const field = (name,value,props="")=>`<input name="${name}" value="${escape(value || "")}" ${props}>`;
      const check = globalThis.HaListManagerLinkCheck;
      const mode = entry?.check_mode || "default";
      const canCheck = this._hass.user?.is_admin && check.enabled(mode, this.list);
      const item = (name, key, glyph, detail = "", attributes = "") =>
        `<button type="button" data-action="${name}" ${attributes}>${icon("mdi:"+glyph)}<span><strong>${escape(this.t(key))}</strong>${detail}</span></button>`;
      const help = key => `<small>${escape(this.t(key))}</small>`;
      const checkButton = (hidden = false) => item("entry-check", "check_now", "lan-connect",
        `<small data-link-check-result role="status">${escape(this.checkLabel(entry?.check_result))}</small>`, hidden ? "hidden" : "");
      const certificateBox = `<div data-link-check-certificate class="field-help" hidden></div>`;
      let fields;
      if (isOptions) {
        fields = `<div class="entry-menu-actions" data-entry-id="${escape(entry.id)}">
          ${item("entry-edit","edit","pencil-outline",help("menu_edit_help"))}
          ${menuUrl ? item("entry-copy","copy_url","content-copy",help("menu_copy_help")) : ""}
          ${menuUrl ? item("entry-qr","qr_code","qrcode",help("qr_code_help")) : ""}
          ${entry.pinned ? item("entry-unpin","unpin","pin-off-outline",help("menu_unpin_help"))
            : item("entry-pin","pin","pin-outline",help("menu_pin_help"))}
          ${this._hass.user?.is_admin && safeUrl(url) ? checkButton(!canCheck) + certificateBox : ""}
          ${item("entry-delete","delete","delete-outline",help("menu_delete_help"))}</div>`;
      } else if (isSearch) {
        fields = label("search_term",field("term","","type=search required maxlength=500 autocomplete=off"));
        if (entry.search_suggestions?.length) {
          fields += label("search_suggestions",`<select data-search-suggestion>
            <option value="">${escape(this.t("target_choose"))}</option>
            ${entry.search_suggestions.map(value => `<option value="${escape(value)}">${escape(value)}</option>`).join("")}
          </select>`);
        }
      }
      else if (deleting) fields = `<p>${escape(this.t("confirm_delete_entry",{name:entry.title}))}</p>`;
      else if (isCopy) fields = label("url",field("url",entry.url,"readonly"));
      else if (isQr) fields = `<div class="link-qr">
        <p>${escape(this.t("qr_code_help"))}</p>
        <div class="link-qr-image" role="img" aria-label="${escape(this.t("qr_code"))}" hidden></div>
        <p data-link-qr-status role="status">${escape(this.t("qr_code_loading"))}</p>
        <p class="link-qr-url">${escape(url)}</p>
      </div>`;
      else fields = label("entry_title",field("title",entry?.title,`maxlength=200 placeholder="${escape(safeUrl(url)?.hostname || this.t("entry_title"))}"`))
        + targets.markup(key => this.t(key), url, 'name="url"')
        + `<label class="inline-choice" data-link-entity-option ${targets.entity(url) ? "" : "hidden"}>
          <input type="checkbox" name="show_entity_value" ${entry?.show_entity_value ? "checked" : ""}>${escape(this.t("show_entity_value"))}</label>`
        + (fromClipboard ? `<p class="field-help" data-clipboard-help>${escape(this.t("paste_link_help"))}</p>` : "")
        + `<div data-link-web-check>${label("check_mode",
          `<select name="check_mode">${check.options(mode, key => escape(this.t(key)), this.list)}</select>`)
          + (this._hass.user?.is_admin ? `<div class="link-check-controls">${checkButton(!canCheck)}</div>${certificateBox}` : "")}</div>`
        + label("note",`<textarea name="note" rows="3" maxlength="2000">${escape(entry?.note)}</textarea>`)
        + `<ha-form data-icon-form></ha-form>`
        + `<div class="color-row">${label("icon_color",`<input name="color" type="color" value="${color(entry?.color)||"#000000"}" ${entry?.color?"data-custom":""}>`)}
          <button type="button" data-action="reset-color" ${entry?.color?"":"disabled"}>${escape(this.t("reset_color"))}</button></div>`
        + this.renderEditorSelection("categories") + this.renderEditorSelection("labels");
      const isEditor = action === "entry-create" || action === "entry-edit";
      const copyDraft = this.t("copy_entry");
      const shortcuts = isEditor ? `<div class="edit-shortcuts">
        ${["categories", "labels"].map(kind => `<button type="button" class="edit-shortcut" data-open-selection="${kind}"
          title="${escape(this.ui(`selection.choose_${kind}`))}" aria-label="${escape(this.ui(`selection.choose_${kind}`))}">${icon(kind === "categories" ? "mdi:shape-outline" : "mdi:label-multiple-outline")}</button>`).join("")}
        ${action === "entry-edit" ? `<button type="button" class="edit-shortcut" data-action="entry-copy-draft"
          title="${escape(copyDraft)}" aria-label="${escape(copyDraft)}">${icon("mdi:content-copy")}</button>` : ""}
      </div>` : "";
      this.dialog.innerHTML = `<form><header><h2 id="link-dialog-title">${escape(isOptions || isSearch ? entry.title : this.t(titles[action]))}</h2>${this.button("cancel",this.t("cancel"),"close","data-compact","icon-button")}</header>
        ${menuUrl ? `<p class="entry-menu-address" dir="ltr">${escape(menuUrl)}</p>` : ""}
        ${action === "entry-edit" ? `<div data-copy-draft-notice role="status" hidden>
          ${icon("mdi:information-outline")}<div><strong>${escape(this.t("copy_entry_notice"))}</strong>
          <div>${escape(this.t("copy_entry_notice_help"))}</div></div></div>` : ""}
        ${shortcuts}<div class="dialog-fields">${fields}<p data-dialog-error role="status"></p></div>
        ${isOptions ? "" : `<footer class="actions">${isCopy || isQr ? "" : `<button type="submit" class="${deleting?"danger":"primary"}">${escape(this.t(isSearch?"search_submit":deleting?"delete":"save"))}</button>`}
          <button type="button" data-action="cancel">${escape(isQr ? this.ui("ui.close") : this.t("cancel"))}</button>
          ${action === "entry-edit" ? `<button type="button" class="danger" data-action="entry-delete">${icon("mdi:delete-outline")}${escape(this.ui("ui.delete_from_list"))}</button>` : ""}</footer>`}</form>`;
      if (isEditor) {
        this.pending.destination = targets.bind(this.dialog.querySelector("[data-link-target-editor]"), {
          hass:this._hass, t:(key, values) => this.t(key, values), url, titleField:this.dialog.querySelector("[name=title]"),
          listId:this.pending.listId, entryId:this.pending.id,
          suggestions:entry?.search_suggestions,
          suggestWebTitle:action === "entry-create",
          onChange:(nextUrl, isWeb) => {
            const entityOption = this.dialog.querySelector("[data-link-entity-option]");
            if (entityOption) entityOption.hidden = !targets.entity(nextUrl);
            if (this.pending.duplicateUrl && this.pending.duplicateUrl !== nextUrl.trim()) {
              this.pending.duplicateUrl = null;
              this.dialog.querySelector("[data-dialog-error]").textContent = "";
            }
            this.syncDialogCheckPolicy(isWeb);
            const clipboardHelp = this.dialog.querySelector("[data-clipboard-help]");
            if (clipboardHelp && !isWeb) clipboardHelp.hidden = true;
          },
        });
        this.refreshLinkEditor();
        sections.bind(this, this.dialog);
        const checkSelect = this.dialog.querySelector("[name=check_mode]");
        const checkControl = this.dialog.querySelector("[data-action=entry-check]");
        const output = this.dialog.querySelector("[data-link-check-result]");
        if (checkControl) {
          checkSelect.addEventListener("change", () => {
            this.syncDialogCheckPolicy();
            output.textContent = this.checkLabel();
            targets.showCertificateReview(this.dialog.querySelector("[data-link-check-certificate]"));
          });
          this.dialog.querySelector("[name=url]").addEventListener("input", () => {
            output.textContent = this.checkLabel();
            targets.showCertificateReview(this.dialog.querySelector("[data-link-check-certificate]"));
          });
        }
      }
      const iconForm = this.dialog.querySelector("[data-icon-form]");
      if (iconForm) {
        this.pending.icon = entry?.icon || "";
        iconForm.hass = this._hass;
        iconForm.schema = [{name:"icon", selector:{icon:{}}}];
        iconForm.data = {icon:this.pending.icon};
        iconForm.computeLabel = () => this.t("icon");
        iconForm.addEventListener("value-changed", event => { this.pending.icon = event.detail.value.icon || ""; });
      }
      const colorInput = this.dialog.querySelector("[name=color]");
      colorInput?.addEventListener("input", () => {
        colorInput.dataset.custom = "";
        this.dialog.querySelector("[data-action=reset-color]").disabled = false;
      });
      this.dialog.showModal();
      if (isQr) void this.drawLinkQr(url);
      if (isCopy) this.dialog.querySelector("input").select();
      else if (isSearch) {
        const term = this.dialog.querySelector("[name=term]");
        const suggestions = this.dialog.querySelector("[data-search-suggestion]");
        suggestions?.addEventListener("change", () => {
          if (!suggestions.value) return;
          term.value = suggestions.value;
          suggestions.value = "";
          term.focus({preventScroll:true});
        });
        term.focus({preventScroll:true});
      }
      else this.dialog.querySelector("header button")?.focus({preventScroll:true});
    }

    async submit(allowDuplicate = false) {
      if (this.pending?.action === "entry-search") {
        const term = this.dialog.querySelector("[name=term]").value;
        const url = targets.searchUrl(this.pending.searchTarget, term);
        if (!url) {
          this.dialog.querySelector("[data-dialog-error]").textContent = this.t("search_term_invalid");
          return;
        }
        window.open(url,"_blank","noopener,noreferrer");
        this.dialog.close();
        return;
      }
      if (this.busy || !["entry-create","entry-edit","entry-delete"].includes(this.pending?.action)) return;
      const pending = this.pending;
      const url = pending.destination?.value;
      const form = this.dialog.querySelector("form");
      if (!form.reportValidity()) return;
      const errorBox = this.dialog.querySelector("[data-dialog-error]");
      errorBox.textContent = "";
      const confirmedDuplicate = allowDuplicate && pending.duplicateUrl === url;
      pending.duplicateUrl = null;
      if (pending.destination && !pending.destination.value) {
        errorBox.textContent = this.t(pending.destination.search ? "search_template_required" : "target_required");
        return;
      }
      this.busy = true;
      for (const button of form.querySelectorAll("footer button")) button.disabled = true;
      try {
        const {action,listId,id} = pending;
        if (action === "entry-delete") await this.ws("change_entry",{list_id:listId,entry_id:id,operation:"delete"});
        else {
          await pending.destination.resolveWebTitle();
          if (this.pending !== pending || !form.isConnected || this.listId !== listId ||
              pending.destination.value !== url || !form.reportValidity()) return;
          const fields = new FormData(form);
          await this.ws("save_entry",{list_id:listId,...(id?{entry_id:id}:{}),allow_duplicate:confirmedDuplicate,entry:{
            url, title:String(fields.get("title") || ""),
            note:String(fields.get("note") || ""), category_id:pending.category_id || null,
            ...(pending.categoryName || pending.initialCategory ? {category:pending.categoryName.trim()} : {}),
            label_ids:pending.label_ids || [],
            ...(pending.destination.search ? {search_suggestions:pending.destination.suggestions} : {}),
            ...(fields.has("check_mode") ? {check_mode:fields.get("check_mode")} : {}),
            show_entity_value:Boolean(targets.entity(url) && fields.has("show_entity_value")),
            icon:pending.icon || "", color:form.querySelector("[name=color]").hasAttribute("data-custom")?fields.get("color"):"",
          }});
        }
        if (pending.destination?.web && pending.sourceQuery && this.view.query === pending.sourceQuery && this.listId === listId) this.setQuery("");
        this.dialog.close();
        await this.reload();
      } catch (error) {
        if (!this.isConnected || this.pending !== pending || pending.destination?.value !== url) return;
        if (error.code === "duplicate_link") {
          pending.duplicateUrl = url;
          pending.destination.showDuplicate(error.message);
          const reason = document.createElement("span");
          reason.dataset.duplicateReason = "";
          reason.textContent = error.message;
          errorBox.append(reason);
          errorBox.insertAdjacentHTML("beforeend", this.button("save-duplicate",this.t("save_duplicate"),"content-save-outline"));
        } else {
          errorBox.textContent = error.message || String(error);
        }
      } finally {
        this.busy = false;
        for (const button of form.querySelectorAll("footer button")) button.disabled = false;
      }
    }
  }

  const styles = `
    :host{--ha-list-manager-item-font-size:16px;--ha-list-manager-secondary-font-size:14px;--ha-list-manager-tertiary-font-size:13px;--ha-list-manager-category-font-size:17.6px;--ha-list-manager-category-icon-size:20px;--ha-list-manager-category-secondary-font-size:13px;}
    :host(:not([data-panel],[data-large],[data-fullscreen])) .frame{max-height:none;overflow:visible;scrollbar-gutter:auto}
    :host([data-link-internal-scroll]:not([data-panel],[data-large],[data-fullscreen],[data-collapsed])) ha-card{
      display:flex;flex-direction:column;max-height:var(--link-scroll-height)}
    :host([data-link-internal-scroll]:not([data-panel],[data-large],[data-fullscreen],[data-collapsed])) .frame{
      overflow:auto;scrollbar-gutter:stable}
    :host(:not([data-link-internal-scroll],[data-panel],[data-large],[data-fullscreen])) .check-toast{
      inset:12px 12px auto auto}
    .frame>header{border-bottom:0}
    :host([data-link-sidebar]) .frame>header{display:none}
    .controls{display:grid;gap:8px;padding:8px 19px 0}
    .controls .input-row.link-toolbar{display:grid;grid-template-columns:minmax(0,1fr);margin:0}
    .link-search{min-width:0;position:relative}
    .link-toolbar .link-search input{padding-inline-end:42px}
    .link-toolbar .link-search:has([data-action=paste-link]:not([hidden])):has([data-action=clear-query]:not([hidden])) input{padding-inline-end:78px}
    .link-search button.clear-input{min-height:0;right:auto;inset-inline-end:5px}
    .link-search:has([data-action=paste-link]:not([hidden])) button[data-action=clear-query]{inset-inline-end:41px}
    .link-search button[data-action=paste-link]{color:var(--primary-color)}
    .link-search button.clear-input:hover:not(:disabled){background:color-mix(in srgb,var(--primary-text-color) 10%,transparent)}
    .link-tools-end:not(:has(button)),.link-actions:empty,.toolbar-fullscreen:empty,.notice:empty{display:none}
    .option-row.link-tools{flex-wrap:nowrap}
    .link-tools-start,.link-tools-end{display:flex;align-items:flex-start;gap:inherit}
    .link-tools-start{flex-wrap:wrap;min-width:0}
    .link-tools-end{flex:none;margin-inline-start:auto}
    .link-tools .link-actions button[data-action=entry-create]:not(:disabled){
      color:#fff;border-color:var(--primary-color);background:var(--primary-color)}
    .link-tools .link-actions button[data-action=entry-create]:focus-visible{
      outline:2px solid var(--primary-color);outline-offset:2px}
    .group-tools,.check-tools{display:contents}
    .check-toast{position:absolute;z-index:2;inset:auto 12px 12px auto;max-width:calc(100% - 24px);
      display:flex;align-items:center;gap:8px;padding:8px 8px 8px 14px;border:1px solid var(--divider-color);
      border-radius:12px;background:var(--wl-surface);color:var(--wl-text);box-shadow:0 6px 20px #0005;
      font-size:var(--ha-list-manager-secondary-font-size)}
    .check-toast-close{display:grid;place-items:center;flex:none;width:36px;height:36px;padding:0;border:0;
      border-radius:6px;color:var(--wl-text);background:transparent;cursor:pointer}
    :host([data-collapsed]) .check-toast{display:none}
    [data-batch-running] ha-icon{position:relative}
    [data-batch-running] ha-icon::after{content:"";position:absolute;inset:-5px;border-radius:50%;pointer-events:none;
      background:conic-gradient(var(--wl-accent) var(--check-progress),var(--divider-color) 0);
      mask:radial-gradient(farthest-side,transparent calc(100% - 2px),#000 calc(100% - 2px))}
    .link-tools .toolbar-fullscreen{display:none}
    .link-tools .toolbar-fullscreen button[data-compact]{width:38px;height:38px;padding:0}
    :host([data-hide-header]:is([data-fullscreen],[data-panel]:not([data-large])):not([data-collapsed]))
      .link-tools .toolbar-fullscreen:not(:empty){display:flex}
    .link-tools .filter-menu-host.menu-below .filter-menu{position:fixed;inset:auto;margin:0;overflow:auto}
    .filter-setting-note{margin:0 10px 8px 43px;color:var(--secondary-text-color);font-size:13px;line-height:1.4}
    .link-tools [data-action=filter-toggle]{min-height:38px}
    @container(max-width:600px){
      .link-tools button:is([data-action=filter-toggle],[data-action=toggle-groups],[data-action=toggle-grouping],[data-action=check-batch],[data-action=entry-create]){display:grid;place-items:center;width:38px;height:38px;padding:0}
      .link-tools button:is([data-action=filter-toggle],[data-action=toggle-groups],[data-action=toggle-grouping],[data-action=check-batch],[data-action=entry-create])>span{display:none}
    }
    .body,.notice{padding:10px 19px}
    .body{padding-block-start:0}
    .body>.category:first-child{margin-block-start:0}
    .empty{text-align:center;padding:20px;color:var(--wl-muted)}
    .frame button.category-header:hover:not(:disabled){background:var(--category-color,var(--secondary-background-color))}
    .category-header:focus-visible{outline:2px solid var(--primary-color);outline-offset:2px}
    .category-header strong{overflow-wrap:anywhere}
    .link-entries{display:grid}
    .link-entries[data-layout=tiles]{padding-block:8px;gap:10px;grid-template-columns:repeat(auto-fill,minmax(min(100%,240px),1fr))}
    .link-entry{display:grid;grid-template-columns:40px minmax(0,1fr) auto;align-items:start;gap:10px;padding:10px 0;border-bottom:1px solid var(--wl-line);min-width:0}
    .link-entry.item.with-image.manual-sort{grid-template-columns:30px 40px minmax(0,1fr) auto}
    .link-entry:not(:has(>.entry-more)){grid-template-columns:40px minmax(0,1fr)}
    .link-entry.item.with-image.manual-sort:not(:has(>.entry-more)){grid-template-columns:30px 40px minmax(0,1fr)}
    @media (pointer:coarse){.link-entry{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}}
    .link-entry:last-child{border-bottom:0}
    .link-entries[data-layout=tiles]>.link-entry{border:1px solid var(--wl-line);border-radius:12px;padding:10px}
    @container (min-width:540px){
      .link-entries[data-layout=auto]{padding-block:8px;gap:10px;grid-template-columns:repeat(auto-fill,minmax(240px,1fr))}
      .link-entries[data-layout=auto]>.link-entry{border:1px solid var(--wl-line);border-radius:12px;padding:10px}
    }
    .entry-icon{display:grid;place-items:center;width:40px;height:40px;border-radius:9px;color:var(--link-accent,var(--wl-accent));background:var(--secondary-background-color,var(--wl-tint))}
    .entry-favicon{grid-area:1/1;width:24px;height:24px;object-fit:contain;opacity:0;pointer-events:none}
    .entry-favicon[data-loaded]{opacity:1}
    .entry-icon:has(.entry-favicon)>ha-icon{grid-area:1/1}
    .entry-icon:has(.entry-favicon[data-loaded])>ha-icon{visibility:hidden}
    .entry-copy{display:grid;gap:2px;min-width:0;overflow-wrap:anywhere}
    .entry-address{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    a.entry-address{justify-self:start;max-width:100%;color:var(--wl-muted);text-decoration:none}
    a.entry-address:focus-visible{outline:2px solid var(--wl-accent);outline-offset:3px;border-radius:3px}
    .entry-menu-address{margin:0;color:var(--wl-muted);overflow-wrap:anywhere;user-select:text}
    .entry-title{display:flex;align-items:center;gap:7px;min-width:0;font-weight:400}
    .link-entry .entry-icon.link-check-dot{position:relative;min-height:0;padding:0;border:0;--check-color:var(--warning-color,#d89a19)}
    .link-entry .entry-icon.link-check-dot::after{content:"";position:absolute;inset:auto 3px 3px auto;
      width:9px;height:9px;border:1px solid var(--wl-surface);border-radius:50%;background:var(--check-color)}
    .entry-icon.link-check-dot[data-check-state="ok"]{--check-color:var(--success-color,#43a047)}
    .entry-icon.link-check-dot[data-check-state="error"]{--check-color:var(--error-color,#db4437)}
    .entry-icon.link-check-dot[data-check-state="stale"]{--check-color:var(--disabled-text-color,#808080)}
    .link-entry button.entry-icon.link-check-dot:hover:not(:disabled){background:var(--secondary-background-color,var(--wl-tint))}
    .link-entry button.entry-icon.link-check-dot:focus-visible{outline:2px solid var(--wl-accent);outline-offset:1px}
    ${sections.menuActionStyles(".entry-menu-actions")}
    ${sections.menuActionStyles(".link-check-controls")}
    .link-check-controls{margin-top:8px}
    .link-check-controls button[hidden],.entry-menu-actions button[hidden]{display:none}
    [data-link-check-result]:empty,.link-check-controls:has(button[hidden]){display:none}
    .entry-title ha-icon{--mdc-icon-size:14px;color:var(--wl-accent)}
    .link-target,.link-target:hover,.link-target:focus{text-decoration:none;color:var(--wl-text)}
    .entry-title button.link-entity,button.entry-address.link-entity{display:block;min-width:0;text-align:start;padding:0;min-height:0;border:0;background:transparent}
    button.entry-address.link-entity{cursor:pointer}
    .dialog-fields label.inline-choice{display:flex;flex-direction:row;align-items:center;justify-content:flex-start;gap:8px;color:var(--primary-text-color)}
    .dialog-fields label.inline-choice input[type=checkbox]{flex:0 0 18px;width:18px;height:18px;min-height:18px;margin:0;padding:0;accent-color:var(--wl-accent)}
    .dialog-fields label.inline-choice[hidden]{display:none}
    .link-target:focus-visible{outline:2px solid var(--wl-accent);outline-offset:3px;border-radius:3px}
    .entry-copy small,.dialog-fields small{color:var(--wl-muted)}
    .link-qr{text-align:center;color:var(--secondary-text-color)}
    .link-qr-image{width:min(304px,100%);margin:12px auto;padding:24px;border-radius:10px;background:#fff}
    .link-qr-image :is(canvas,img){width:100%;height:auto;vertical-align:middle}
    .link-qr-url{overflow-wrap:anywhere;user-select:text}
    [data-link-qr-status]:empty{display:none}
    .entry-note{margin:2px 0 0;white-space:pre-wrap;color:var(--wl-muted);font-size:14px}
    .dialog{width:min(660px,calc(100% - 36px));max-height:calc(100dvh - 36px);padding:24px;border:0;border-radius:18px;
      background:var(--card-background-color);color:var(--primary-text-color);box-shadow:0 16px 50px #0007;overscroll-behavior:contain}
    .link-dialog{position:fixed;inset:0;margin:auto}
    .link-dialog:not([open]),.link-picker-overlay:not([open]){display:none}
    .link-dialog::backdrop,.link-picker-overlay::backdrop,.link-certificate-dialog::backdrop{background:#0008}
    .link-certificate-dialog dd{margin:0 0 8px;overflow-wrap:anywhere}
    .link-picker-overlay{position:fixed;inset:0;display:grid;place-items:center;box-sizing:border-box;
      margin:0;padding:max(12px,env(safe-area-inset-top)) max(12px,env(safe-area-inset-right))
        max(12px,env(safe-area-inset-bottom)) max(12px,env(safe-area-inset-left));
      width:100%;height:100%;max-width:none;max-height:none;overflow:hidden;border:0;background:transparent}
    .link-picker-overlay .selection-dialog{min-height:0;max-height:100%;overflow:auto}
    .dialog header{justify-content:space-between;align-items:center;min-height:0;padding:0;border:0;gap:12px}
    .dialog header h2{flex:1;margin:0;font-size:25px;line-height:1.35}
    .dialog header .icon-button{border:0;background:transparent}
    .dialog label,.dialog-field{display:flex;flex-direction:column;gap:6px;margin-top:14px;color:var(--secondary-text-color)}
    .dialog input,.dialog textarea,.dialog select{width:100%;min-height:45px;padding:9px 11px;border:1px solid var(--divider-color);
      border-radius:7px;color:var(--primary-text-color);background:var(--secondary-background-color);font:inherit}
    .dialog textarea{resize:vertical}
    .dialog ha-form{display:block;margin-top:14px}
    .dialog [data-link-target-picker]>ha-selector{display:block;margin-top:14px}
    .dialog footer{display:flex;flex-wrap:wrap;justify-content:start;gap:9px;margin-top:14px}
    .dialog footer button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:42px;padding:0 16px;
      border:1px solid var(--divider-color);border-radius:21px;color:var(--primary-text-color);background:var(--card-background-color);font-weight:400}
    .dialog footer .primary{color:#fff;border-color:var(--primary-color);background:var(--primary-color)}
    .dialog footer .danger{color:var(--error-color);border-color:var(--error-color)}
    .dialog .field-help{margin:12px 0 0;color:var(--secondary-text-color);font-size:13px;line-height:1.6}
    .picker-popup-host{position:relative}
    .dialog [data-picker-input]{padding-inline-end:78px!important}
    .dialog .picker-popup-host>.inline-picker-trigger{position:absolute;z-index:4;right:42px;top:50%;display:grid;place-items:center;
      width:34px;height:34px;min-width:34px;min-height:34px;padding:0;transform:translateY(-50%);border:0;border-radius:50%;
      color:var(--primary-color);background:transparent}
    .label-selector>.selected-labels{margin-bottom:8px}
    .dialog .picker-options button{border-radius:0;font-weight:400}
    .color-row{display:flex;gap:10px;align-items:end;flex-wrap:wrap}
    .dialog input[type=color]{height:42px;min-height:42px;width:64px;padding:5px}
    @media(max-width:600px){.dialog{width:calc(100% - 24px);max-height:calc(100dvh - 24px);padding:18px}}
    [data-dialog-error]{color:var(--error-color)}
    [data-copy-draft-notice]:not([hidden]){display:flex;align-items:flex-start;gap:12px;margin:12px 0;
      padding:12px 14px;border:1px solid var(--primary-color);border-inline-start-width:4px;border-radius:8px;
      background:color-mix(in srgb,var(--primary-color) 12%,var(--card-background-color));line-height:1.45}
    [data-copy-draft-notice]>ha-icon{flex:none;color:var(--primary-color)}
    [data-copy-draft-notice] strong{display:block;margin-bottom:3px}
    [data-dialog-error]:empty{display:none}
    [data-duplicate-reason]{display:block}
    [data-dialog-error] button{margin-top:5px}
  `;

  if (!customElements.get(element)) customElements.define(element, LinkCard);
  window.customCards ||= [];
  if (!window.customCards.some(card=>card.type===element)) {
    window.customCards.push({type:element,name:"HA List Manager · Link Lists",preview:true});
  }
})();
