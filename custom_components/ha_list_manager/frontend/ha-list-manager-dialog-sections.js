// Shared editor presentation and keyboard handling; cards own drafts, pickers and saves.
(() => {
  if (globalThis.HaListManagerDialogSections?.menuActionStyles) return;
  const choices = new WeakMap();
  const enterPending = new WeakSet();
  const actionPending = new WeakSet();
  const focusedDrafts = new WeakMap();
  const focusedActions = new WeakSet();
  const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[char]));

  function stateKey(card, context, kind) {
    const identity = card._config?.card_id || card._config?.entity || card._config?.list_id
      || card._listId?.() || card._inventoryListId?.() || card._list?.id || "default";
    return ["ha-list-manager:editor-section", card._hass?.user?.id || "", card.localName || card.constructor.name,
      identity, context, kind].map((value) => encodeURIComponent(value)).join(":");
  }

  function isOpen(card, kind, context = "item") {
    const key = stateKey(card, context, kind);
    if (choices.get(card)?.has(key)) return choices.get(card).get(key);
    try { return localStorage.getItem(key) !== "0"; }
    catch (_error) { return true; }
  }

  function render(card, { kind, title, summary, content, notice = "", context = "item" }) {
    const summaryMarkup = summary == null ? "" : `<span class="editor-section-separator">·</span><span class="editor-section-summary" data-editor-summary>${escapeHtml(summary)}</span>`;
    return `<div class="editor-section-wrap"><details class="editor-section" data-editor-section="${escapeHtml(kind)}" data-editor-context="${escapeHtml(context)}" ${isOpen(card, kind, context) ? "open" : ""}><summary><span class="editor-section-title">${escapeHtml(title)}</span>${summaryMarkup}<ha-icon icon="mdi:chevron-down" aria-hidden="true"></ha-icon></summary><div class="editor-section-body">${content}</div></details>${notice}</div>`;
  }

  function refresh(card, root = card.shadowRoot) {
    root?.querySelectorAll("[data-editor-section]").forEach((section) => {
      const value = card._editorSectionSummary?.(section.dataset.editorSection, section.dataset.editorContext);
      const summary = section.querySelector("[data-editor-summary]");
      if (summary && value != null) summary.textContent = value;
    });
  }

  function bind(card, root = card.shadowRoot) {
    root?.querySelectorAll("[data-editor-section]").forEach((section) => {
      if (section._haLmSectionBound) { section._haLmSectionBound.previous = section.open; return; }
      section._haLmSectionBound = { previous: section.open };
      section.addEventListener("toggle", () => {
        // Parsing an initially open details also queues a toggle event.
        if (section.open === section._haLmSectionBound.previous) return;
        section._haLmSectionBound.previous = section.open;
        const key = stateKey(card, section.dataset.editorContext, section.dataset.editorSection);
        if (!choices.has(card)) choices.set(card, new Map());
        choices.get(card).set(key, section.open);
        try { localStorage.setItem(key, section.open ? "1" : "0"); }
        catch (_error) { /* Keep the current choice while browser storage is unavailable. */ }
      });
    });
    refresh(card, root);
    bindSaveEnter(card, root);
    bindAdditionalEnter(card, root);
  }

  async function handleEnter(card, event, action) {
    if (event.key !== "Enter" || event.defaultPrevented || event.isComposing || event.keyCode === 229
        || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || card._busy || card._dialogSavePending || enterPending.has(card) || actionPending.has(card)) return;
    enterPending.add(card);
    try { await action(); }
    finally { enterPending.delete(card); }
  }

  function bindSaveEnter(card, root) {
    const save = root?.querySelector("[data-save-dialog],[data-save],[data-save-product-transfer]");
    const dialog = save?.closest?.(".dialog");
    if (!dialog) return;
    dialog.setAttribute?.("tabindex", "-1");
    if (focusedDrafts.get(card) !== card._dialog) {
      const draft = card._dialog;
      focusedDrafts.set(card, draft);
      // Run after the card restores its previous focus during DOM patching.
      // Focusing the dialog accepts hardware Enter without a soft keyboard.
      Promise.resolve().then(() => {
        if (card._dialog !== draft || !dialog.isConnected) return;
        const active = root.activeElement;
        if (active && active !== dialog && dialog.contains(active)) return;
        const name = dialog.querySelector('[data-d-name],[data-field="name"],[data-product-field="name"]');
        if (card._config?.focus_dialog_input === true && name) name.focus?.({ preventScroll: true });
        else dialog.focus?.({ preventScroll: true });
      });
    }
    bindActionEnter(card, root, {
      button: "[data-save-dialog],[data-save],[data-save-product-transfer]",
      lookup: target => target?.matches?.('[data-field="ean"],[data-product-field="ean"]')
        ? "[data-lookup-ean],[data-lookup-product-ean]" : null,
      allowed: () => card._dialog && ![card._confirmation, card._selectionPopup, card._imageDialog,
        card._itemAction, card._memberPicker, card._groupPicker, card._templateDialog,
        card._actionDialog, card._chipDialog, card._filterDialog, card._restockDialog, card._pendingScanPicker].some(Boolean),
      action: (_target, lookup) => lookup
        ? (card._lookupDialogEan ? card._lookupDialogEan() : card._lookupProductTransferEan())
        : (card._saveEditor ? card._saveEditor() : card._saveDialog()),
    });
  }

  async function runAction(card, action) {
    if (card._busy || card._dialogSavePending || actionPending.has(card)) return;
    actionPending.add(card);
    try { return await action(); }
    finally { actionPending.delete(card); }
  }

  function bindActionEnter(card, root, options) {
    const button = root?.querySelector(options.button), dialog = button?.closest?.(".dialog");
    if (!dialog) return;
    // Patched dialogs retain the listener but always resolve their current action.
    dialog._haLmEnterAction = options;
    if (options.focus && !focusedActions.has(options.focus)) {
      dialog.setAttribute?.("tabindex", "-1");
      Promise.resolve().then(() => {
        if (!dialog.isConnected || dialog._haLmEnterAction.focus !== options.focus || focusedActions.has(options.focus)) return;
        focusedActions.add(options.focus);
        const input = options.focusInput && dialog.querySelector(options.focusInput);
        if (card._config?.focus_dialog_input === true && input) input.focus?.({preventScroll:true});
        else if (!dialog.contains?.(root.activeElement)) dialog.focus?.({preventScroll:true});
      });
    }
    if (dialog._haLmSaveEnterBound) return;
    dialog._haLmSaveEnterBound = true;
    dialog.addEventListener("keydown", event => {
      const action = dialog._haLmEnterAction;
      if (card._config?.save_dialog_on_enter !== true || !dialog.isConnected || action.allowed && !action.allowed()) return;
      const target = event.composedPath?.()[0] || event.target;
      if (target?.getRootNode && target.getRootNode() !== dialog.getRootNode()) return;
      if (target?.closest?.(".dialog") && target.closest(".dialog") !== dialog) return;
      if (target?.closest?.('textarea,select,button,a,summary,[contenteditable="true"],[data-d-category],[data-category-input],[data-label-input],[role="combobox"],.picker-trigger-host input')
          || target?.disabled || target?.readOnly) return;
      const types = ["text", "search", "number", "email", "url", "tel", ...(action.checks ? ["radio", "checkbox"] : [])];
      if (target?.tagName === "INPUT" && !types.includes(target.type)) return;
      const lookup = action.lookup?.(target), control = dialog.querySelector(lookup || action.button);
      if (!control || control.disabled) return;
      return handleEnter(card, event, () => runAction(card, () => action.action(target, Boolean(lookup))));
    }, true);
  }

  function bindAdditionalEnter(card, root) {
    bindActionEnter(card, root, {button:"[data-save-template]", focus:card._templateDialog, focusInput:"[data-template-name]", allowed:()=>Boolean(card._templateDialog),
      action:()=>card._saveTemplateFromItem()});
    bindActionEnter(card, root, {button:"[data-confirm-item-action]", focus:card._itemAction, allowed:()=>Boolean(card._itemAction),
      action:()=>card._confirmItemAction()});
    bindActionEnter(card, root, {button:"[data-run-action]", checks:true, focus:card._actionDialog,
      allowed:()=>Boolean(card._actionDialog) && root.querySelector('input[name="todo-action"]:checked')?.value !== "delete",
      action:()=>card._runTaskAction()});
    bindActionEnter(card, root, {button:"[data-save-label-filter]", focus:card._labelFilterDialog, allowed:()=>Boolean(card._labelFilterDialog),
      action:()=>card._saveLabelFilter()});
    if (card._labelFilterDialog?.view === "selection") {
      bindActionEnter(card, root, {button:"[data-close-label-filter]", checks:true, focus:card._labelFilterDialog,
        allowed:()=>Boolean(card._labelFilterDialog) && !card._labelFilterDialog.busy,
        action:()=>card._closeLabelFilter()});
    }
  }

  function labelMarker(label, title = "") {
    if (!label?.hide_in_items) return "";
    return `<ha-icon class="filter-label-marker" icon="mdi:eye-off-outline" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}" style="--mdc-icon-size:15px;flex-shrink:0;margin-inline-start:.3em;color:inherit!important;vertical-align:middle;position:relative;top:-.12em"></ha-icon>`;
  }

  function renderLabelGroups(entries, renderEntry, filterTitle, otherTitle) {
    if (!entries.some(entry => entry.hide_in_items)) return entries.map(renderEntry).join("");
    const indexed = entries.map((entry, index) => ({ entry, index }));
    return [
      { title: filterTitle, items: indexed.filter(({ entry }) => entry.hide_in_items) },
      { title: otherTitle, items: indexed.filter(({ entry }) => !entry.hide_in_items) },
    ].filter(group => group.items.length).map((group, index) =>
      `<div class="label-group-heading" style="flex-basis:100%;grid-column:1/-1;width:100%;box-sizing:border-box;font-size:14px;font-weight:400;color:var(--secondary-text-color);padding:12px 0 4px;${index ? "border-top:1px solid var(--divider-color);margin-top:8px;" : ""}">${escapeHtml(group.title)}</div>${group.items.map(({ entry, index }) => renderEntry(entry, index)).join("")}`
    ).join("");
  }

  function bindQuick(card, root = card.shadowRoot) {
    const scope = "aside.quick-chips, aside.quick-chips-panel, aside.todo-chips, .chip-dialog";
    root?.querySelectorAll(`${scope.split(", ").map(selector => selector + " h3").join(",")}`).forEach(heading => {
      const parent = heading.parentElement;
      const kind = parent.classList.contains("quick-filter-section") ? "filters"
        : parent.classList.contains("dish-chips") || parent.classList.contains("dialog-dishes") ? "dishes" : "chips";
      let button = heading.querySelector("[data-quick-section-toggle]");
      if (!button) {
        const title = [...heading.childNodes].filter(node => node.nodeType === 3).map(node => node.textContent).join("").trim();
        if (!title) return;
        button = document.createElement("button");
        button.type = "button"; button.dataset.quickSectionToggle = kind;
        button.className = "quick-section-toggle";
        button.innerHTML = `${escapeHtml(title)}<ha-icon icon="mdi:chevron-down" aria-hidden="true"></ha-icon>`;
        [...heading.childNodes].filter(node => node.nodeType === 3).forEach(node => node.remove());
        heading.prepend(button);
      }
      const bodies = []; let sibling = heading.nextElementSibling;
      while (sibling) { bodies.push(sibling); sibling.dataset.quickSectionBody = kind; sibling = sibling.nextElementSibling; }
      const query = (card._inputValue ?? card._input ?? "").trim();
      const searchOpen = Boolean(query && bodies.some(body => body.querySelector("button")));
      const apply = () => {
        const open = searchOpen || isOpen(card, kind, "quick");
        button.setAttribute("aria-expanded", String(open));
        button.querySelector("ha-icon").style.transform = open ? "rotate(180deg)" : "";
        bodies.forEach(body => { body.hidden = !open; });
      };
      button._haLmQuickState = {bodies, kind};
      if (!button._haLmQuickBound) {
        button._haLmQuickBound = true;
        button.addEventListener("click", () => {
          const anchor = card._capturePageScrollAnchor?.(button);
          const key = stateKey(card, "quick", kind);
          if (!choices.has(card)) choices.set(card, new Map());
          const open = button.getAttribute("aria-expanded") !== "true";
          choices.get(card).set(key, open);
          try { localStorage.setItem(key, open ? "1" : "0"); } catch (_error) {}
          button.setAttribute("aria-expanded", String(open));
          button.querySelector("ha-icon").style.transform = open ? "rotate(180deg)" : "";
          button._haLmQuickState.bodies.forEach(body => { body.hidden = !open; });
          if (anchor) card._restorePageScrollAnchor?.(anchor);
        });
      }
      apply();
    });
  }

  function removeConfirmation({ title, message, actions, headingId, messageId, status = "", icon = "mdi:delete-outline" }) {
    const id = value => value ? ` id="${escapeHtml(value)}"` : "";
    return `<span class="confirmation-icon"><ha-icon icon="${escapeHtml(icon)}" aria-hidden="true"></ha-icon></span>
      <h2${id(headingId)}>${escapeHtml(title)}</h2><p${id(messageId)}>${escapeHtml(message)}</p>
      ${status}<footer>${actions}</footer>`;
  }

  function confirmationIconStyles() {
    return `.confirmation-icon{display:grid;place-items:center;width:54px;height:54px;margin:0 auto 12px;border-radius:50%;
      color:var(--error-color,#db4437);background:color-mix(in srgb,var(--error-color,#db4437) 14%,transparent)}
      .confirmation-icon ha-icon{--mdc-icon-size:31px}`;
  }

  function confirmationDialogStyles(selector) {
    return `${selector}{width:min(460px,calc(100% - 30px));padding:24px;border:0;border-radius:18px;
      text-align:center;box-shadow:0 16px 50px #0007}
      ${selector} h2{font-size:1.5rem}
      ${selector} p{margin:16px 0 0;color:var(--secondary-text-color);line-height:1.5}
      ${selector} footer{display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin-top:20px}
      ${selector} footer button{border-radius:999px;padding-inline:17px}
      ${selector} footer .filled{color:#fff;background:var(--error-color,#db4437);border-color:transparent}
      ${selector} footer .filled:hover:not(:disabled){background:color-mix(in srgb,var(--error-color,#db4437) 87%,black)}`;
  }

  // Backend category and label colors are normalized to opaque #RRGGBB.
  const categoryTextColor = (color) => {
    const hex = /^#([0-9a-f]{6})$/i.exec(String(color || ""));
    if (!hex) return "#fff";
    const channels = [0, 2, 4].map((offset) => {
      const channel = parseInt(hex[1].slice(offset, offset + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    const luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? "#000" : "#fff";
  };

  function selectionButton(kind, label, disabled = false, context = "", itemId = "") {
    return `<button type="button" class="selection-open" data-open-selection="${escapeHtml(kind)}"${context ? ` data-selection-context="${escapeHtml(context)}" data-selection-item="${escapeHtml(itemId)}"` : ""} aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}" ${disabled ? "disabled" : ""}><ha-icon icon="mdi:view-grid-outline"></ha-icon></button>`;
  }

  function pickerOption(entry, { kind, attributes, scope, current = false, filterLabel = "" }) {
    const tint = /^#[0-9a-f]{6}$/i.test(entry.color || "") ? entry.color : "";
    const fallbackIcon = kind === "label" ? "mdi:label-outline"
      : entry.scope === "global" ? "mdi:earth" : "mdi:format-list-bulleted";
    const filterHint = entry.hide_in_items && filterLabel ? ` – ${filterLabel}` : "";
    return `<button type="button" ${attributes}${current ? ' class="picker-current" aria-current="true"' : ""}>
      <span class="${kind}-option-icon"${tint ? ` style="--${kind}-color:${tint}"` : ""}><ha-icon icon="${escapeHtml(entry.icon || fallbackIcon)}"></ha-icon></span>
      <span><strong>${escapeHtml(entry.name)}${kind === "label" ? labelMarker(entry, filterLabel) : ""}</strong><small>${escapeHtml(scope + filterHint)}</small></span>
    </button>`;
  }

  function itemLabel(label, filterLabel = "") {
    const tint = /^#[0-9a-f]{6}$/i.test(label.color || "") ? label.color : "";
    return `<span class="label"${tint ? ` style="--label-color:${tint}"` : ""}><ha-icon icon="${escapeHtml(label.icon || "mdi:label-outline")}"></ha-icon>${escapeHtml(label.name)}${labelMarker(label, filterLabel)}</span>`;
  }

  function listAppearanceStyles() {
    return `
      .input-row input{width:100%;height:44px;padding:0 11px;border:1px solid var(--divider-color);border-radius:6px;color:var(--primary-text-color);background:var(--secondary-background-color)}
      .submit-button{font:inherit;min-height:44px;padding:0 16px;border:0;border-radius:6px;color:#fff;background:var(--primary-color);cursor:pointer}
      .category{margin-top:8px}
      .category-header{font-family:inherit;display:flex;align-items:center;gap:6px;width:100%;min-height:37px;padding:5px 8px;border:0;border-radius:4px;color:var(--primary-text-color);background:var(--category-color,var(--secondary-background-color));text-align:left;cursor:pointer}
      .category-header.colored{color:var(--category-text-color,#fff)}
      .category-header strong{font-size:var(--ha-list-manager-category-font-size)}
      .category-header>ha-icon{--mdc-icon-size:var(--ha-list-manager-category-icon-size)}
      .category-header .count{margin-left:2px;font-size:var(--ha-list-manager-category-secondary-font-size);font-weight:400}
      .category-header .chevron{margin-left:auto}
      .item-name{font-size:var(--ha-list-manager-item-font-size);line-height:1}
      .meta{color:var(--secondary-text-color);font-size:var(--ha-list-manager-secondary-font-size);line-height:1}
      .labels{display:flex;flex-wrap:wrap;gap:4px;margin-top:2px}
      .label{display:inline-flex;align-items:center;gap:3px;padding:2px 6px;line-height:1;border:1px solid color-mix(in srgb,var(--label-color,var(--primary-color)) 55%,var(--divider-color));border-radius:14px;color:var(--primary-text-color);background:color-mix(in srgb,var(--label-color,var(--primary-color)) 20%,transparent);font-size:var(--ha-list-manager-tertiary-font-size)}
      .label ha-icon{--mdc-icon-size:13px;color:var(--label-color,var(--primary-color))}
    `;
  }

  function groupByLabels(items, withoutLabel, locale) {
    const groups = new Map();
    for (const item of items) {
      const labels = [...new Map((item.labels || []).filter(label => label?.id).map(label => [label.id, label])).values()];
      const categories = labels.length ? labels.map(label => ({...label, id:`__label__:${label.id}`, label:true}))
        : [{id:"__unlabeled__", name:withoutLabel, icon:"mdi:label-off-outline", unlabeled:true}];
      for (const category of categories) {
        if (!groups.has(category.id)) groups.set(category.id, {category, items:[]});
        groups.get(category.id).items.push(item);
      }
    }
    return [...groups.values()].sort((a,b) => Number(Boolean(b.category.unlabeled)) - Number(Boolean(a.category.unlabeled))
      || a.category.name.localeCompare(b.category.name, locale, {sensitivity:"base", numeric:true})
      || a.category.id.localeCompare(b.category.id));
  }

  function groupTool({ label, icon, attribute, pressed, expanded, disabled = false }) {
    const state = [
      pressed == null ? "" : `aria-pressed="${pressed}"`,
      expanded == null ? "" : `aria-expanded="${expanded}"`,
      disabled ? "disabled" : "",
    ].filter(Boolean).join(" ");
    return `<button type="button" class="${pressed ? "active" : ""}" ${attribute} ${state}
      aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}"><ha-icon icon="${escapeHtml(icon)}"></ha-icon><span>${escapeHtml(label)}</span></button>`;
  }

  function listToolbarStyles() {
    return `
      .clear-input,.chip-popup-trigger{position:absolute;z-index:3;top:5px;display:grid;place-items:center;width:34px;height:34px;padding:0;border:0;border-radius:50%;background:transparent;cursor:pointer}
      .clear-input{right:5px;color:var(--secondary-text-color)}
      .clear-input:hover,.chip-popup-trigger:hover{color:var(--primary-text-color);background:color-mix(in srgb,var(--primary-text-color) 10%,transparent)}
      .clear-input ha-icon{--mdc-icon-size:20px}
      .option-row{display:flex;flex-wrap:wrap;gap:6px;margin:7px 0 10px;padding:6px;border-radius:8px;background:var(--secondary-background-color)}
      .option-row button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:38px;padding:0 10px;border:1px solid var(--divider-color);border-radius:9px;color:var(--secondary-text-color);background:var(--card-background-color);cursor:pointer}
      .option-row button:not(:disabled):hover,.option-row button:not(:disabled):focus-visible{color:var(--primary-color);border-color:var(--primary-color);outline:0;background:color-mix(in srgb,var(--primary-color) 10%,var(--card-background-color))}
      .option-row button:disabled{opacity:.45;cursor:default}
      .option-row button.active{color:var(--primary-color);border-color:var(--primary-color);background:color-mix(in srgb,var(--primary-color) 14%,var(--card-background-color))}
      .option-row ha-icon{--mdc-icon-size:19px}
    `;
  }

  function pickerGridStyles() {
    return `
.selection-field-heading{display:block;min-height:30px}
      .picker-popup-host{position:relative}
      .picker-trigger-host.picker-popup-host input{padding-right:86px!important}
      .picker-popup-host>.picker-list-trigger{right:44px}
      .picker-popup-host>.selection-open{position:absolute;z-index:4;right:4px;top:50%;display:grid;place-items:center;width:34px;height:34px;min-width:34px;min-height:34px;padding:0;transform:translateY(-50%);border:0;border-radius:50%;color:var(--primary-color);background:transparent;cursor:pointer}
      .selection-open:hover,.selection-open:focus-visible{background:color-mix(in srgb,var(--primary-color) 16%,transparent)}
      .selection-open:disabled,.picker-list-trigger:disabled{opacity:.4;cursor:default}
      .selection-open ha-icon{--mdc-icon-size:21px}
      .selection-backdrop{z-index:1250}
      .dialog.selection-dialog{width:min(640px,100%);display:flex;flex-direction:column;max-height:calc(100dvh - 36px)}
      .selection-dialog header{flex:0 0 auto}
      .selection-dialog header h2{min-width:0;overflow-wrap:anywhere}
      .selection-search{flex:0 0 auto;margin-top:14px}
      .selection-grid{display:flex;flex-wrap:wrap;align-content:flex-start;gap:9px;overflow:auto;overscroll-behavior:contain;min-height:0;margin-top:16px;padding:3px;max-height:55dvh}
      .selection-chip{display:flex;align-items:center;gap:8px;min-height:46px;max-width:100%;padding:7px 11px;border:1px solid color-mix(in srgb,var(--selection-color,var(--primary-color)) 60%,var(--divider-color));border-radius:22px;color:var(--primary-text-color);background:color-mix(in srgb,var(--selection-color,var(--primary-color)) 16%,var(--card-background-color));text-align:left;cursor:pointer}
      .selection-chip.selected{outline:2px solid var(--primary-color);outline-offset:1px}
      .selection-chip>span{display:flex;flex-direction:column;min-width:0;gap:2px}
      .selection-chip strong{font-size:14px;overflow-wrap:anywhere}
      .selection-chip small{font-size:11px;color:var(--secondary-text-color)}
      .selection-chip>ha-icon:not(.selection-check){--mdc-icon-size:20px;box-sizing:content-box;padding:4px;border-radius:50%;color:var(--selection-ink,#fff);background:var(--selection-color,var(--primary-color));flex:0 0 auto}
      .selection-chip .selection-check{--mdc-icon-size:18px;color:var(--primary-text-color)}
      .selection-dialog footer{flex:0 0 auto;margin-top:18px}
      .selection-dialog input[type=search]{width:100%}
      @media(max-width:600px){.selection-grid{gap:8px}.selection-chip{padding:7px 9px}.dialog.selection-dialog{max-height:calc(100dvh - 24px)}}`;
  }

  function categoryPickerStyles(menu = ".category-picker-options") {
    return `
      ${menu}{position:absolute;z-index:22;top:calc(100% + 4px);left:0;right:0;max-height:260px;overflow:auto;border:1px solid var(--divider-color);border-radius:8px;background:var(--card-background-color);box-shadow:0 8px 25px rgba(0,0,0,.35);overscroll-behavior:contain}
      ${menu} button{display:grid;grid-template-columns:30px minmax(0,1fr);align-items:center;gap:8px;width:100%;padding:9px 11px;border:0;border-bottom:1px solid var(--divider-color);color:var(--primary-text-color);background:transparent;text-align:left;cursor:pointer}
      ${menu} button:hover{background:var(--secondary-background-color)}
      ${menu} button>span:not(.category-option-icon){display:flex;flex-direction:column;min-width:0}
      ${menu} small{color:var(--secondary-text-color)}
      .category-option-icon{display:grid;place-items:center;width:27px;height:27px;border-radius:50%;color:var(--category-color,var(--primary-color));background:color-mix(in srgb,var(--category-color,var(--primary-color)) 20%,transparent)}
    `;
  }

  function pickerInputStyles() {
    return `
      .picker-current{box-shadow:inset 3px 0 0 var(--primary-color);background:color-mix(in srgb,var(--primary-color) 12%,var(--card-background-color))!important}
      .picker-list-trigger:hover,.picker-list-trigger:focus-visible,.picker-list-trigger.active{outline:0;background:color-mix(in srgb,var(--primary-color) 16%,transparent)!important}
      .category-combo,.label-combo{position:relative}
      ${categoryPickerStyles()}
      .label-picker-options{position:absolute;z-index:22;top:calc(100% + 4px);left:0;right:0;max-height:260px;overflow:auto;border:1px solid var(--divider-color);border-radius:8px;background:var(--card-background-color);box-shadow:0 8px 25px rgba(0,0,0,.35);overscroll-behavior:contain}
      .label-picker-options button{display:grid;grid-template-columns:30px minmax(0,1fr);align-items:center;gap:8px;width:100%;padding:9px 11px;border:0;border-bottom:1px solid var(--divider-color);color:var(--primary-text-color);background:transparent;text-align:left;cursor:pointer}
      .label-picker-options button:hover{background:var(--secondary-background-color)}
      .label-picker-options button>span:last-child{display:flex;min-width:0;flex-direction:column;gap:2px}
      .label-picker-options button small{display:block;color:var(--secondary-text-color)}
      .picker-empty{margin:0;padding:12px;color:var(--secondary-text-color)}
      .label-selector{display:grid;gap:8px;margin-top:16px;padding:0;border:0;border-radius:0;color:var(--secondary-text-color)}
      .selected-labels{display:flex;flex-wrap:wrap;gap:7px}
      .selected-label{display:inline-flex;align-items:center;gap:5px;min-height:32px;padding:3px 8px;border:1px solid color-mix(in srgb,var(--label-color,var(--primary-color)) 58%,var(--divider-color));border-radius:18px;color:var(--primary-text-color);background:color-mix(in srgb,var(--label-color,var(--primary-color)) 24%,var(--card-background-color));cursor:pointer}
      .selected-label ha-icon{--mdc-icon-size:17px;color:var(--label-color,var(--primary-color))}
      .selected-label .remove-label{color:var(--secondary-text-color)}
      .label-search{display:grid;grid-template-columns:25px minmax(0,1fr);align-items:center;min-height:43px;padding:0 9px;border:1px solid var(--divider-color);border-radius:7px;background:var(--secondary-background-color)}
      .label-search input{min-height:40px!important;padding:0!important;border:0!important;outline:0;background:transparent!important}
      .label-option-icon{display:grid;place-items:center;width:27px;height:27px;border-radius:50%;color:var(--label-color,var(--primary-color));background:color-mix(in srgb,var(--label-color,var(--primary-color)) 20%,transparent)}
`;
  }

  function shortcutStyles() {
    return `.edit-shortcuts{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0 6px;position:static}.edit-shortcut{display:grid;place-items:center;flex:0 0 44px;width:44px;height:44px;padding:0;border:1px solid var(--divider-color);border-radius:10px;color:var(--primary-color);background:var(--secondary-background-color);cursor:pointer;touch-action:manipulation}.edit-shortcut ha-icon{--mdc-icon-size:24px}.edit-shortcut:hover{background:color-mix(in srgb,var(--primary-color) 12%,var(--card-background-color))}.edit-shortcut:focus-visible{outline:2px solid var(--primary-color);outline-offset:2px}.edit-shortcut:disabled{opacity:.4;cursor:default}`;
  }

  function styles() {
    return `[data-quick-section-body][hidden]{display:none!important}ha-card h3>button.quick-section-toggle{display:inline-flex;align-items:center;gap:5px;min-height:32px;padding:0;border:0;border-radius:0;background:transparent;color:inherit;font:inherit;cursor:pointer}ha-card h3>button.quick-section-toggle:focus-visible{outline:2px solid var(--primary-color)}.quick-section-toggle ha-icon{--mdc-icon-size:17px}.editor-section-wrap{margin-top:14px;min-width:0;border:1px solid var(--divider-color);border-radius:9px}.editor-section{min-width:0}.editor-section-wrap>[data-editor-notice]:not(:empty){padding:0 11px 11px}.editor-section-wrap>[data-editor-notice]>.field-help:first-child{margin-top:0}.editor-section>summary{display:flex;align-items:center;gap:7px;min-height:44px;padding:9px 11px;list-style:none;cursor:pointer;color:var(--primary-text-color);font-size:14px;font-weight:400}.editor-section>summary::-webkit-details-marker{display:none}.editor-section>summary:focus-visible{outline:2px solid var(--primary-color);outline-offset:2px;border-radius:9px}.editor-section-summary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--secondary-text-color)}.editor-section>summary>ha-icon{flex:0 0 auto;margin-left:auto;--mdc-icon-size:20px;color:var(--secondary-text-color)}.editor-section[open]>summary>ha-icon{transform:rotate(180deg)}.editor-section-body{min-width:0;padding:0 11px 11px}.editor-section-body>.dialog-field,.editor-section-body>.label-selector{margin-top:0}.editor-section-body .selection-field-heading{display:none}`;
  }

  function prepareAddFocus(card, selector) {
    if (card._config.refocus_after_add !== true) return;
    const config = card._config;
    const listId = card._listId();
    const connection = card._hass?.connection;
    const userId = card._hass?.user?.id;
    return () => {
      if (!card.isConnected || card._config !== config || card._listId() !== listId
          || card._hass?.connection !== connection || card._hass?.user?.id !== userId) return;
      if (card._dialog || card.shadowRoot.querySelector('[aria-modal="true"]')) return;
      const input = card.shadowRoot.querySelector(selector);
      if (input?.getClientRects().length && !input.disabled && !input.readOnly) {
        input.focus({ preventScroll: true });
      }
    };
  }

  function menuActionStyles(selector) {
    return `${selector}{display:grid;gap:8px;margin-top:18px}${selector}>button{display:grid;grid-template-columns:32px minmax(0,1fr);align-items:center;gap:10px;width:100%;padding:11px 13px;border:1px solid var(--divider-color);border-radius:10px;color:var(--primary-text-color);background:var(--secondary-background-color);text-align:left;cursor:pointer}${selector}>button:hover{border-color:var(--primary-color);background:color-mix(in srgb,var(--primary-color) 10%,var(--card-background-color))}${selector} ha-icon{color:var(--primary-color)}${selector} span{display:flex;min-width:0;flex-direction:column;gap:2px}${selector} small{color:var(--secondary-text-color)}`;
  }

  globalThis.HaListManagerDialogSections = { menuActionStyles, stateKey, isOpen, render, bind, refresh, styles, removeConfirmation, confirmationIconStyles, confirmationDialogStyles, bindQuick, labelMarker, renderLabelGroups, categoryTextColor, selectionButton, pickerOption, categoryPickerStyles, itemLabel, listAppearanceStyles, listToolbarStyles, groupByLabels, groupTool, pickerGridStyles, pickerInputStyles, shortcutStyles, handleEnter, bindActionEnter, runAction, prepareAddFocus };
})();
