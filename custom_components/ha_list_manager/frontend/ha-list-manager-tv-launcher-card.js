import "./ha-list-manager-card-viewport.js";
import "./ha-list-manager-tv-card-group.js";
import "./ha-list-manager-frontend-refresh.js";
import "./ha-list-manager-watchlist-streaming.js";

const ELEMENT = "ha-list-manager-tv-launcher-card";
const DEFAULT_MODE = "large";
const MODES = ["normal", "large", "fullscreen"];
const LAYOUTS = ["auto", "row", "stack"];
const LABELS = ["below", "beside", "icons"];
const group = globalThis.HaListManagerTvCardGroup;
const prefix = "component.ha_list_manager.config_panel.";

function haListManagerTvLauncherText(key, values = {}, hass) {
  return hass?.localize?.(`${prefix}${key}`, values) || "";
}

function haListManagerTvLauncherTextLocale(hass) {
  return String(hass?.locale?.language || hass?.language || "en").replace("_", "-");
}

function haListManagerTvLauncherTextLoadTranslations(hass) {
  return Promise.resolve().then(() => hass.loadBackendTranslation?.("config_panel", "ha_list_manager"))
    .catch(() => hass.loadBackendTranslation?.("config_panel"));
}

class HaListManagerTvLauncherCard extends HTMLElement {
  constructor() {
    super();
    this.config = {};
    this.onSizeChange = () => this.updateButtonLayout();
    this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `<style>${group.styles}
      :host{display:block;min-width:0}
      ha-card{padding:10px}
      ha-card[data-single-row]{box-sizing:border-box;height:76px;display:grid}
      ha-card[data-frameless]{background:transparent;border-color:transparent;box-shadow:none}
      ha-card[data-fill-edges]{padding:0;border-width:0}
      .halm-group-tools{display:grid;grid-template-columns:repeat(var(--launcher-columns,3),minmax(0,1fr));
        grid-auto-rows:1fr;align-items:stretch;gap:6px}
      ha-card[data-single-row] .halm-group-tools{grid-area:auto;min-height:0;grid-auto-rows:minmax(0,1fr)}
      .halm-group-tools > button{width:100%;min-width:0;height:auto;padding:6px}
      .halm-group-tools > button span{min-width:0;white-space:normal;overflow-wrap:anywhere;text-align:center}
      .halm-group-tools[data-layout="row"]:not([data-labels="icons"]) > button span{
        display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
      .halm-group-tools > button ha-icon{flex:none}
      .halm-group-tools[data-labels="below"] > button{flex-direction:column;min-height:62px}
      .halm-group-tools[data-labels="icons"] > button span{display:none}
      ha-card[data-single-row] .halm-group-tools > button{min-height:0;padding-block:2px}
      ha-card[data-single-row] .halm-group-tools[data-labels="below"] > button{gap:2px}
      ha-card[data-single-row] .halm-group-tools > button span{line-height:13px}
      .halm-group-tools > button:hover:enabled{border-color:var(--primary-color);color:var(--primary-color)}
      .halm-group-tools > button:focus-visible{outline:2px solid var(--primary-color);outline-offset:2px}
    </style><ha-card><div class="halm-group-tools" role="group"></div></ha-card>`;
    this.card = this.shadowRoot.querySelector("ha-card");
    this.buttons = this.card.querySelector(".halm-group-tools");
    this.shadowRoot.addEventListener("click", event => group.handleClick(this, event, this.config.open_mode));
  }

  static getStubConfig() { return { type: `custom:${ELEMENT}`, open_mode: DEFAULT_MODE }; }

  static getConfigForm(hass) {
    const text = (key, localize) => localize?.(`${prefix}tv_card_group.${key}`)
      || haListManagerTvLauncherText(`tv_card_group.${key}`, {}, hass) || undefined;
    const choices = {
      open_mode: ["launcher_mode", MODES],
      button_layout: ["launcher_layout", LAYOUTS],
      button_labels: ["launcher_labels", LABELS],
    };
    return {
      schema: [
        { name: "tv_group_id", selector: { text: {} } },
        ...Object.entries(choices).map(([name, [key, values]]) => ({
          name, default: name === "open_mode" ? DEFAULT_MODE : values[0], selector: { select: {
            mode: "dropdown", options: values.map(value => ({ value, label: text(`${key}_${value}`) || value })),
          } },
        })),
        { name: "show_media_search", default: false, selector: { boolean: {} } },
        { name: "show_card_frame", default: true, selector: { boolean: {} } },
        { name: "fill_card_edges", default: false, selector: { boolean: {} } },
      ],
      computeLabel: (field, localize) => {
        if (field.name === "tv_group_id") return text("option_tv_group_id", localize);
        if (field.name === "show_media_search") return text("launcher_show_media_search", localize);
        if (field.name === "show_card_frame") return text("launcher_show_card_frame", localize);
        if (field.name === "fill_card_edges") return text("launcher_fill_card_edges", localize);
        const [key] = choices[field.name];
        for (const option of field.selector.select.options) {
          option.label = text(`${key}_${option.value}`, localize) || option.label;
        }
        return text(key, localize);
      },
      computeHelper: (field, localize) => {
        if (field.name === "tv_group_id") return text("launcher_group_help", localize);
        if (field.name === "show_media_search") return text("launcher_media_search_help", localize);
        if (field.name === "show_card_frame") return text("launcher_card_frame_help", localize);
        if (field.name === "fill_card_edges") return text("launcher_fill_card_edges_help", localize);
      },
    };
  }

  setConfig(config) {
    const openMode = MODES.includes(config.open_mode) ? config.open_mode : DEFAULT_MODE;
    const layout = LAYOUTS.includes(config.button_layout) ? config.button_layout : LAYOUTS[0];
    const labels = LABELS.includes(config.button_labels) ? config.button_labels : LABELS[0];
    this.config = { ...config, open_mode: openMode, button_layout: layout, button_labels: labels };
    group.update(this);
    this._render();
  }

  set hass(hass) {
    const previous = this._hass;
    this._hass = hass;
    globalThis.HaListManagerFrontendRefresh.attach(this);
    const reload = !previous || previous.connection !== hass.connection
      || haListManagerTvLauncherTextLocale(previous) !== haListManagerTvLauncherTextLocale(hass);
    if (reload) {
      const languageChanged = previous && haListManagerTvLauncherTextLocale(previous) !== haListManagerTvLauncherTextLocale(hass);
      const state = this.translationState = { staleLocalize: languageChanged ? previous.localize : null };
      void haListManagerTvLauncherTextLoadTranslations(hass).then(() => {
        if (this.translationState === state) this.updateTranslations();
      }).catch(() => {});
    }
    this.updateTranslations();
  }

  updateTranslations() {
    const state = this.translationState;
    const localize = this._hass?.localize;
    if (!localize || localize === state.staleLocalize || localize === state.renderedLocalize
        || !haListManagerTvLauncherText("tv_card_group.launcher", {}, this._hass)) return;
    state.renderedLocalize = localize;
    this._render();
  }

  set preview(value) {
    this.isPreview = Boolean(value);
    group.update(this);
    this._render();
  }

  connectedCallback() {
    this.resizeObserver = new ResizeObserver(this.onSizeChange);
    this.resizeObserver.observe(this.buttons);
    document.fonts?.addEventListener("loadingdone", this.onSizeChange);
    group.update(this);
    globalThis.HaListManagerFrontendRefresh.attach(this);
    this._render();
  }

  disconnectedCallback() {
    this.resizeObserver?.disconnect();
    document.fonts?.removeEventListener("loadingdone", this.onSizeChange);
    for (const dialog of this.shadowRoot.querySelectorAll("dialog[open]")) dialog.close();
    group.disconnect(this);
    globalThis.HaListManagerFrontendRefresh.detach(this);
  }

  getCardSize() { return 1; }
  getGridOptions() { return { columns: 12, rows: "auto", min_columns: 6, min_rows: 1 }; }

  updateButtonLayout() {
    const buttons = [...this.buttons.children];
    if (!buttons.length) return;
    const layout = this.config.button_layout || LAYOUTS[0];
    let columns = layout === "stack" ? 1 : buttons.length;
    if (layout === "auto") {
      const labels = this.buttons.dataset.labels;
      const style = getComputedStyle(buttons[0]);
      const size = value => Number.parseFloat(value) || 0;
      const gap = size(getComputedStyle(this.buttons).columnGap);
      const edges = size(style.paddingLeft) + size(style.paddingRight) + size(style.borderLeftWidth) + size(style.borderRightWidth);
      const iconWidth = size(getComputedStyle(buttons[0].querySelector("ha-icon")).width);
      let labelWidth = 0;
      if (labels !== "icons") {
        this.measureText ||= document.createElement("canvas").getContext("2d");
        this.measureText.font = style.font || `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        labelWidth = Math.ceil(Math.max(...buttons.map(button => this.measureText.measureText(button.querySelector("span").textContent).width)));
      }
      const contentWidth = labels === "beside" ? iconWidth + size(style.columnGap) + labelWidth : Math.max(iconWidth, labelWidth);
      const minWidth = Math.max(42, edges + contentWidth);
      const width = this.buttons.clientWidth;
      const fits = count => width >= minWidth * count + gap * (count - 1);
      if (!fits(columns)) columns = buttons.length === 4 && fits(2) ? 2 : 1;
    }
    this.buttons.style.setProperty("--launcher-columns", columns);
    this.card.toggleAttribute("data-single-row", columns === buttons.length);
  }

  _render() {
    if (!this.buttons || !this._hass) return;
    const name = haListManagerTvLauncherText("tv_card_group.launcher", {}, this._hass);
    if (!name) return;
    this.buttons.setAttribute("aria-label", name);
    const frameless = this.config.show_card_frame === false;
    this.card.toggleAttribute("data-frameless", frameless);
    this.card.toggleAttribute("data-fill-edges", frameless && this.config.fill_card_edges === true);
    this.buttons.dataset.layout = this.config.button_layout || LAYOUTS[0];
    this.buttons.dataset.labels = this.config.button_labels || LABELS[0];
    const search = this.config.show_media_search === true ? group.mediaSearchButton(this, true) : "";
    const markup = group.launcherControls(this) + search;
    if (markup !== this.renderedButtons) {
      this.buttons.innerHTML = markup;
      this.renderedButtons = markup;
    }
    this.updateButtonLayout();
    metadata.name = `HA List Manager · ${name}`;
    metadata.description = haListManagerTvLauncherText("tv_card_group.launcher_description", {}, this._hass);
  }
}

if (!customElements.get(ELEMENT)) customElements.define(ELEMENT, HaListManagerTvLauncherCard);
window.customCards ||= [];
const metadata = window.customCards.find(card => card.type === ELEMENT)
  || { type: ELEMENT, name: "HA List Manager · TV Launcher", preview: true };
if (!window.customCards.includes(metadata)) window.customCards.push(metadata);
