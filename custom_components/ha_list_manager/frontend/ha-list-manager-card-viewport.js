// Dashboard scrollers and the HA toolbar can sit in different shadow roots.
(() => {
  function captureScroll(card) {
    const page = document.scrollingElement || document.documentElement;
    const scrollers = new Set(page ? [page] : []);
    for (let node = card; node; node = node.parentElement || node.getRootNode?.()?.host) {
      const style = globalThis.getComputedStyle?.(node);
      if (style && [style.overflowX, style.overflowY].some(value => ["auto", "scroll", "overlay"].includes(value))) {
        scrollers.add(node);
      }
    }
    return [...scrollers].map(element => ({ element, left: element.scrollLeft, top: element.scrollTop }));
  }

  function restoreScroll(positions) {
    for (const { element, left, top } of positions || []) {
      if (element.scrollLeft !== left) element.scrollLeft = left;
      if (element.scrollTop !== top) element.scrollTop = top;
    }
  }

  function largeView(card) {
    let view, header;
    for (let node = card; node; node = node.parentElement || node.getRootNode?.()?.host) {
      if (!view && node.matches?.("hui-view,hui-masonry-view,hui-sections-view,hui-panel-view")) view = node;
      if (node.localName === "hui-root") {
        header = node.shadowRoot?.querySelector(".header");
        break;
      }
    }
    return { view, header };
  }

  function largeBounds({ view, header } = {}) {
    const rect = view?.getBoundingClientRect();
    return {
      top: Math.max(window.visualViewport?.offsetTop || 0, header?.getBoundingClientRect().bottom || 0),
      left: rect?.width > 0 ? Math.max(0, rect.left) : 0,
      right: rect?.width > 0 ? Math.max(0, window.innerWidth - rect.right) : 0,
    };
  }

  const safeAreaPadding = ["top", "right", "bottom", "left"]
    .map(side => `max(env(safe-area-inset-${side}, 0px), var(--safe-area-inset-${side}, 0px))`).join(" ");
  const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);

  // Shared by dashboard cards that use the Watchlist heading and viewport.
  const cardStyles = `
  :host { display: block; --wl-text: var(--primary-text-color); --wl-muted: var(--secondary-text-color);
    --wl-surface: var(--card-background-color, #182027); --wl-line: color-mix(in srgb, var(--wl-text) 15%, transparent);
    --wl-accent: var(--primary-color, #03a9f4); --wl-tint: color-mix(in srgb, var(--wl-accent) 15%, var(--wl-surface)); }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  ha-card { display: block; position: relative; background: var(--wl-surface); color: var(--wl-text); overflow: hidden; }
  .frame { min-height:0; max-height:calc(min(69dvh, 760px) + 74px); overflow:auto; scrollbar-gutter:stable;
    container-type:inline-size; }
  :host([data-panel]) ha-card { height: var(--watchlist-panel-height, calc(100dvh - 80px)); }
  /* Home Assistant places its card actions below the dashboard preview. */
  :host([data-panel][data-edit-preview]:not([data-collapsed], [data-large], [data-fullscreen])) ha-card {
    height: max(76px, calc(var(--watchlist-panel-height, 100dvh - 80px) - 64px)); }
  :host([data-large]) { position: fixed !important; inset: var(--watchlist-top, 56px) var(--watchlist-right, 0) 0 var(--watchlist-left, 0) !important;
    z-index: 9998; padding: 16px; background: var(--primary-background-color, #111); max-width: none !important; }
  :host([data-fullscreen]) { position: fixed !important; inset: 0 !important; z-index: 9999; box-sizing:border-box; width: 100vw; height: 100dvh;
    padding: ${safeAreaPadding}; background: var(--primary-background-color, #111); }
  :host([data-fullscreen]:popover-open) { margin:0; border:0; max-width:none; max-height:none; overflow:visible; color:inherit; }
  :host([data-large]) ha-card, :host([data-fullscreen]) ha-card { height: 100%; }
  :host([data-fullscreen]) ha-card { border: 0; border-radius: 0; }
  :host([data-panel]) .frame, :host([data-large]) .frame, :host([data-fullscreen]) .frame {
    height:100%; max-height:none; overscroll-behavior:contain; }
  :host([data-collapsed]) ha-card:not(:has(.halm-group-header)) { height: 76px; }
  :host([data-collapsed]) .frame { scrollbar-gutter:auto; }
  :host([data-collapsed]) header:not(.halm-group-header) { height: 74px; padding: 12px 14px; border-bottom: 0; }
  :host([data-collapsed]) .notice { display: none; }
  header, .brand, .actions, .section-heading, .search, .filters, nav { display: flex; align-items: center; gap: 10px; }
  header { justify-content: space-between; min-height: 74px; padding: 12px 14px; border-bottom: 1px solid var(--wl-line); }
  :host([data-hide-header][data-panel]:not([data-collapsed], [data-large])) .frame > header:not(.halm-group-header),
  :host([data-hide-header][data-fullscreen]:not([data-collapsed])) .frame > header:not(.halm-group-header) { display:none; }
  .brand { min-width: 0; flex:1; gap:8px; }
  .brand > .brand-icon { display:grid; place-items:center; width:35px; height:35px; min-height:0;
    flex:0 0 35px; padding:5px; border:0; border-radius:50%; color:var(--wl-header-accent, var(--wl-accent)); background:transparent; }
  .brand > button.brand-icon:focus-visible {
    background:color-mix(in srgb, var(--primary-text-color) 12%, transparent); }
  .brand-icon ha-icon { --mdc-icon-size: 25px; }
  .brand-heading { flex:1; min-width:0; font-family:var(--paper-font-body1_-_font-family, inherit);
    font-size:24px; font-weight:400; line-height:1.25; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .brand-heading > .brand-title { display:block; min-height:42px; width:100%; padding:0; border:0; border-radius:12px;
    text-align:left; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .icon-button { width: 42px; padding: 0; }
  .icon-button span { display: none; }
  .frame > header > .icon-button, .detail-navigation .icon-button { flex: none; }
  .frame > header .fullscreen-button { border-color:transparent; border-radius:12px; }
  .frame > header .fullscreen-button ha-icon { --mdc-icon-size:20px; }
  .controls, .detail-navigation { position:sticky; top:0; z-index:2; background:var(--wl-surface); }
  .detail-navigation { flex-wrap:wrap; padding:8px 19px; }
  .detail-navigation button { max-width: 100%; text-align: start; }
  .detail-navigation .fullscreen-button { margin-inline-start:auto; }
  button[data-compact] { display:grid; place-items:center; height:42px; padding:0; }
  button[data-compact] ha-icon { display:block; width:var(--mdc-icon-size); height:var(--mdc-icon-size); line-height:0; }
  h2, h3, p { margin: 0; }
  h2 { font-size: 1.3rem; line-height: 1.2; overflow-wrap: anywhere; }
  h3 { font-size: 1.1rem; }
  button, select, input { font: inherit; color: inherit; }
  button, select { min-height: 42px; border: 1px solid var(--wl-line); border-radius: 11px;
    background: transparent; padding: 7px 11px; cursor: pointer; }
  button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; text-align: center; }
  @media (hover:hover) and (pointer:fine) {
    button:hover:not(:disabled) { background: var(--wl-tint); }
    .brand > button.brand-icon:hover { background:color-mix(in srgb, var(--primary-text-color) 12%, transparent); }
    .brand-heading > .brand-title:hover:not(:disabled), .frame > header .fullscreen-button:hover:not(:disabled) {
      background:color-mix(in srgb, var(--wl-header-accent, var(--wl-accent)) 12%, transparent); }
  }
  button:disabled { cursor: default; opacity: .52; }
  button:focus-visible, select:focus-visible, summary:focus-visible, input:focus-visible { outline: 2px solid var(--wl-accent); outline-offset: 2px; }
  button ha-icon { --mdc-icon-size: 19px; flex: none; }
  .selected, .primary, .online { background: var(--wl-tint); border-color: color-mix(in srgb, var(--wl-accent) 55%, transparent); }
  .selected, .primary { font-weight: 650; }
  .danger { color: var(--error-color, #db4437); }
  `;

  const cardResponsiveStyles = `
  @media (max-width: 600px) {
    :host([data-large]:not([data-fullscreen])) { padding: 6px; }
  }
  @container (max-width: 600px) {
    .frame > header, .detail-navigation, .controls, .body { padding-inline: 12px; }
    .brand-heading { font-size:21px; }
  }
  `;

  const cardShell = Base => class extends Base {
    isCollapsed() { return this.config.collapsible && this.collapsed && !this.large && !this.fullscreen; }

    viewBounds() {
      for (let node = this; node; node = node.parentElement || node.getRootNode()?.host) {
        if (node.matches?.("hui-view,hui-masonry-view,hui-sections-view,hui-panel-view")) return node;
      }
      return null;
    }

    queueLayout() {
      if (!this.isConnected || this.layoutFrame != null) return;
      this.layoutFrame = requestAnimationFrame(() => {
        this.layoutFrame = null;
        const toolbar = this.controls.hidden ? this.navigation : this.controls;
        this.frame.style.scrollPaddingTop = `${toolbar.offsetHeight}px`;
        const top = Math.max(0, this.getBoundingClientRect().top);
        const viewport = window.visualViewport?.height || window.innerHeight;
        const view = this.viewBounds();
        const panel = view?.localName === "hui-panel-view" || view?.querySelector("hui-panel-view");
        this.toggleAttribute("data-panel", Boolean(panel));
        if (panel && !this.large && !this.fullscreen) {
          this.style.setProperty("--watchlist-panel-height", `${Math.max(76, viewport - top - 12)}px`);
        }
        if (this.large) {
          const bounds = largeBounds(this.largeView);
          for (const [side, value] of Object.entries(bounds)) this.style.setProperty(`--watchlist-${side}`, `${value}px`);
        }
      });
    }

    setLarge(active) {
      if (Boolean(this.large) === active) return;
      this.saveView();
      if (active) {
        this.largeScroll = captureScroll(this);
        this.largeView = largeView(this);
        for (const node of Object.values(this.largeView)) if (node) this.resizeObserver?.observe(node);
        this.previousOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        document.addEventListener("transitionend", this.onResize, true);
      } else {
        for (const node of Object.values(this.largeView)) if (node) this.resizeObserver?.unobserve(node);
        this.largeView = null;
        document.body.style.overflow = this.previousOverflow || "";
        document.removeEventListener("transitionend", this.onResize, true);
      }
      this.large = active;
      this.toggleAttribute("data-large", active);
      if (this.isConnected) this.renderAtSavedScroll();
      if (!active) {
        if (this.isConnected) restoreScroll(this.largeScroll);
        this.largeScroll = null;
      }
      this.queueLayout();
    }

    ownsFullscreen() {
      return document.fullscreenElement === this || this.getRootNode()?.fullscreenElement === this;
    }

    showFullscreenPopover() {
      if (!this.isConnected || !this.fullscreen || this.fullscreenPopover || !this.showPopover) return;
      // The top layer cannot be clipped by the dashboard layout.
      this.setAttribute("popover", "manual");
      try {
        this.showPopover();
        this.fullscreenPopover = true;
      } catch {
        this.removeAttribute("popover");
      }
    }

    async setFullscreen(active, { native = true, topLayer = false } = {}) {
      const run = this.fullscreenRun = (this.fullscreenRun || 0) + 1;
      const pageScroll = this.fullscreenScroll;
      this.fullscreenScroll = active ? captureScroll(this) : null;
      this.saveView();
      const scrollKey = this.scrollKey();
      const scrollTop = this.view[scrollKey];
      this.fullscreen = active;
      this.toggleAttribute("data-fullscreen", active);
      if (active && native && document.fullscreenEnabled !== false && this.requestFullscreen) {
        try {
          await this.requestFullscreen();
          if (run !== this.fullscreenRun || !this.isConnected) {
            if (this.ownsFullscreen() && (!this.isConnected || !this.fullscreen)) await document.exitFullscreen?.().catch(() => {});
            return;
          }
          this.nativeFullscreen = this.ownsFullscreen();
        } catch { /* The browser may require a new user gesture after navigation. */ }
      } else if (!active) {
        this.nativeFullscreen = false;
        if (this.fullscreenPopover) {
          this.fullscreenPopover = false;
          this.removeAttribute("popover");
        }
        if (this.ownsFullscreen()) await document.exitFullscreen?.().catch(() => {});
      }
      if (run === this.fullscreenRun && this.isConnected) {
        if (active && topLayer && !this.nativeFullscreen) this.showFullscreenPopover();
        // The native transition can emit a scroll event before its promise
        // settles. Restore the position captured before the viewport changed.
        this.view[scrollKey] = scrollTop;
        this.renderAtSavedScroll();
        if (!active) restoreScroll(pageScroll);
        requestAnimationFrame(() => {
          if (run !== this.fullscreenRun || !this.isConnected || scrollKey !== this.scrollKey()) return;
          this.frame.scrollTop = scrollTop;
          this.view[scrollKey] = this.frame.scrollTop;
        });
      }
      this.queueLayout();
    }

    renderAtSavedScroll() {
      this.render();
      this.frame.scrollTop = this.view[this.scrollKey()];
    }

    renderCardHeading(name, defaultIcon, collapsed, {
      fullscreenInHeading = false, allowLarge = this.config.icon_expand, allowFullscreen = this.config.show_expand,
      renderHeading = (leading, trailing) => leading + trailing,
    } = {}) {
      this.toggleAttribute("data-collapsed", collapsed);
      const enlarge = this.t(this.large ? "reduce" : "expand");
      const fullscreenLabel = this.t(this.fullscreen ? "exit_fullscreen" : "fullscreen");
      const fullscreenButton = allowFullscreen ? this.button("fullscreen", fullscreenLabel,
        this.fullscreen ? "fullscreen-exit" : "fullscreen",
        `aria-pressed="${Boolean(this.fullscreen)}" title="${escape(fullscreenLabel)}" data-compact`, "icon-button fullscreen-button") : "";
      const header = this.frame.querySelector("header");
      const rgb = this.config.title_icon_color_rgb;
      if (Array.isArray(rgb) && rgb.length === 3 && rgb.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
        this.frame.style.setProperty("--wl-header-accent", `rgb(${rgb.join(", ")})`);
      } else this.frame.style.removeProperty("--wl-header-accent");
      const brandIcon = `<ha-icon icon="${escape(this.config.title_icon || defaultIcon)}" aria-hidden="true"></ha-icon>`;
      const leading = `<div class="brand">
        ${allowLarge ? `<button class="brand-icon" type="button" data-action="large" title="${escape(enlarge)}"
          aria-label="${escape(enlarge)}" aria-pressed="${Boolean(this.large)}">${brandIcon}</button>`
          : `<span class="brand-icon">${brandIcon}</span>`}
        <h2 class="brand-heading">${!this.config.collapsible || this.large || this.fullscreen ? escape(name) : `<button type="button" class="brand-title" data-action="collapse"
          aria-expanded="${!collapsed}" title="${escape(this.t(collapsed ? "open_card" : "collapse_card"))}">${escape(name)}</button>`}</h2>
        </div>`;
      header.innerHTML = renderHeading(leading, collapsed || fullscreenInHeading ? fullscreenButton : "");
      return fullscreenButton;
    }
  };

  globalThis.HaListManagerCardViewport = {
    captureScroll, restoreScroll, largeView, largeBounds, safeAreaPadding, cardShell, cardStyles, cardResponsiveStyles,
  };
})();
