import "./ha-list-manager-link-card.js";

(() => {
  const domain = "ha_list_manager";
  const element = "ha-list-manager-links-panel";
  const cardElement = "ha-list-manager-link-card";
  const icon = value => `<ha-icon icon="${escape(value)}" aria-hidden="true"></ha-icon>`;
  const escape = value => String(value ?? "").replace(/[&<>"']/g, char =>
    ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"}[char]));
  const listPath = id => `/list/${encodeURIComponent(id)}`;

  class LinkListsPanel extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({mode:"open"});
      this.onReady = () => void this.loadLists();
      this.run = 0;
      this.generation = 0;
      this.shadowRoot.innerHTML = `<style>${styles}</style><header></header><main><div class="overview"></div></main>`;
      this.header = this.shadowRoot.querySelector("header");
      this.main = this.shadowRoot.querySelector("main");
      this.overview = this.shadowRoot.querySelector(".overview");
      this.shadowRoot.addEventListener("click", event => {
        const button = event.target.closest("button");
        if (button?.hasAttribute("data-menu")) {
          this.dispatchEvent(new CustomEvent("hass-toggle-menu", {bubbles:true, composed:true}));
        } else if (button?.hasAttribute("data-overview")) {
          this.navigate("/overview");
        } else if (button?.dataset.list) {
          this.navigate(listPath(button.dataset.list));
        } else if (button?.hasAttribute("data-retry")) {
          void this.loadLists();
        }
      });
      this.header.addEventListener("change", event => {
        if (event.target.matches("select")) this.navigate(listPath(event.target.value));
      });
    }

    set hass(hass) {
      const previous = this._hass;
      this._hass = hass;
      if (this.card) this.card.hass = hass;
      if (!this.isConnected || !hass) return;
      if (this.connection !== hass.connection || previous?.user?.id !== hass.user?.id) void this.connect();
      else if (previous?.locale?.language !== hass.locale?.language || previous?.language !== hass.language) {
        void this.loadTranslations();
      }
    }

    set panel(panel) {
      this.settings = panel.config?.link_sidebar || {};
      this.render();
    }

    set route(route) {
      this._route = route;
      this.render();
    }

    connectedCallback() {
      if (this._hass) void this.connect();
    }

    disconnectedCallback() {
      this.disconnect();
    }

    disconnect() {
      this.generation += 1;
      this.connection?.removeEventListener?.("ready", this.onReady);
      this.unsubscribe?.();
      this.unsubscribe = null;
      this.connection = null;
    }

    async connect() {
      this.disconnect();
      const generation = this.generation;
      this.connection = this._hass.connection;
      this.connection.addEventListener?.("ready", this.onReady);
      this.lists = null;
      this.error = "";
      this.render();
      void this.loadTranslations();
      try {
        const unsubscribe = await this.connection.subscribeMessage(() => void this.loadLists(), {
          type:`${domain}/subscribe`, event_type:`${domain}_lists_changed`,
        });
        if (generation !== this.generation) unsubscribe();
        else this.unsubscribe = unsubscribe;
      } catch { /* Connection-ready will also refresh the available lists. */ }
      if (generation === this.generation) await this.loadLists();
    }

    async loadTranslations() {
      const hass = this._hass;
      try { await hass.loadBackendTranslation?.("config_panel", domain); }
      catch { /* A later update can retry translation loading. */ }
      if (this.isConnected && this._hass?.connection === hass.connection) this.render();
    }

    async loadLists() {
      const run = ++this.run;
      const generation = this.generation;
      const current = () => this.isConnected && generation === this.generation && run === this.run;
      try {
        const data = await this._hass.callWS({type:`${domain}/links/library`, sidebar:true});
        if (!current()) return;
        this.lists = data.lists;
        this.error = "";
      } catch (error) {
        if (!current()) return;
        this.error = error.message || this.t("ui.request_failed");
      }
      this.render();
    }

    t(key) {
      return this._hass?.localize?.(`component.${domain}.config_panel.${key}`) || "";
    }

    navigate(path) {
      if (!this._route?.prefix) return;
      const url = this._route.prefix + path;
      if (location.pathname === url) return;
      history.pushState(null, "", url);
      window.dispatchEvent(new CustomEvent("location-changed", {detail:{replace:false}}));
    }

    selectedList() {
      const lists = this.lists || [];
      if (lists.length < 2) return lists[0];
      const path = this._route?.path;
      if (path === "/overview") return undefined;
      if (path && path !== "/") return lists.find(({id}) => path === listPath(id));
      if (this.settings?.start_mode === "list") {
        return lists.find(({id}) => id === this.settings.start_list_id);
      }
      return undefined;
    }

    render() {
      if (!this.isConnected || !this._hass) return;
      const {lists} = this;
      const selected = this.selectedList();
      const hasChoice = Boolean(selected && lists.length > 1);
      const heading = selected?.name || this.t("links.sidebar_title");
      const header = `<button class="menu" type="button" data-menu aria-label="${escape(this.t("ui.open_sidebar"))}">${icon("mdi:menu")}</button>
        <h1>${escape(heading)}</h1>${hasChoice ? `<div class="navigation">
          <button type="button" data-overview>${icon("mdi:format-list-bulleted")}${escape(this.t("links.sidebar_all"))}</button>
          <select aria-label="${escape(this.t("links.option_list_id"))}">${lists.map(({id,name}) =>
            `<option value="${escape(id)}" ${id === selected.id ? "selected" : ""}>${escape(name)}</option>`).join("")}</select>
        </div>` : ""}`;
      if (this.headerMarkup !== header) {
        const keepListFocus = this.shadowRoot.activeElement?.matches("select");
        this.headerMarkup = header;
        this.header.innerHTML = header;
        if (keepListFocus) this.header.querySelector("select")?.focus({preventScroll:true});
      }
      if (selected) {
        this.overview.hidden = true;
        if (this.card?.config.list_id !== selected.id) {
          this.card?.remove();
          this.card = document.createElement(cardElement);
          this.card.setAttribute("data-link-sidebar", "");
          this.cardConfigKey = "";
        }
        const config = {
          list_id:selected.id, layout:this.settings?.layout ?? "list",
          show_notes:this.settings?.show_notes ?? true, show_link_address:this.settings?.show_link_address ?? true,
          collapsible:false, icon_expand:false, show_expand:false,
        };
        const key = JSON.stringify(config);
        if (key !== this.cardConfigKey) {
          this.cardConfigKey = key;
          this.card.setConfig(config);
        }
        if (!this.card.isConnected) {
          this.card.hass = this._hass;
          this.main.append(this.card);
          this.scrollTop = 0;
        }
        return;
      }
      this.card?.remove();
      this.card = null;
      this.overview.hidden = false;
      const overview = !lists && this.error
        ? `<p role="alert">${escape(this.error)}</p><button type="button" data-retry>${escape(this.t("ui.retry"))}</button>`
        : !lists ? `<p role="status">${escape(this.t("links.loading"))}</p>`
        : !lists.length ? `<p>${escape(this.t("links.sidebar_empty"))}</p>`
        : `<ha-card>${lists.map(({id,name,icon: glyph}) =>
          `<button class="list-row" type="button" data-list="${escape(id)}">${icon(glyph || "mdi:link-variant")}
            <span>${escape(name)}</span>${icon("mdi:chevron-right")}</button>`).join("")}</ha-card>`;
      if (this.overviewMarkup !== overview) {
        this.overviewMarkup = overview;
        this.overview.innerHTML = overview;
      }
    }
  }

  const styles = `
    :host{display:block;height:100%;overflow:auto;color:var(--primary-text-color);background:var(--primary-background-color)}
    header{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:12px;flex-wrap:wrap;min-height:56px;
      padding:6px 16px;box-sizing:border-box;background:var(--app-header-background-color,var(--card-background-color));
      color:var(--app-header-text-color,var(--primary-text-color))}
    h1{font-size:20px;font-weight:500;flex:1;min-width:0;margin:0;overflow-wrap:anywhere}
    button,select{font:inherit;color:inherit;background:var(--secondary-background-color,var(--card-background-color));
      border:1px solid var(--divider-color);border-radius:8px;min-height:40px;padding:8px 12px}
    button{display:inline-flex;align-items:center;justify-content:center;gap:8px;cursor:pointer}
    .menu{width:44px;height:44px;padding:0;border:0;background:transparent}
    .navigation{display:flex;gap:8px;align-items:center;flex-wrap:wrap;color:var(--primary-text-color)}
    select{max-width:min(220px,100%);min-width:0}
    main{padding:12px}
    .overview{max-width:760px;margin:0 auto}
    .list-row{display:flex;justify-content:flex-start;gap:12px;width:100%;min-height:54px;padding:12px 16px;
      background:transparent;border:0;border-radius:0;text-align:start}
    .list-row + .list-row{border-top:1px solid var(--divider-color)}
    .list-row span{flex:1;overflow-wrap:anywhere}
    .list-row ha-icon:first-child{color:var(--primary-color)}
    button:focus-visible,select:focus-visible{outline:2px solid var(--primary-color);outline-offset:-2px}
    @media(max-width:600px){header{gap:6px;padding:4px 8px}main{padding:8px}.navigation{width:100%;padding-bottom:4px}}
  `;
  if (!customElements.get(element)) customElements.define(element, LinkListsPanel);
})();
