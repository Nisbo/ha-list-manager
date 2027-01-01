(() => {
  const kinds = {
    "ha-list-manager-tv-remote-card": ["remote", "mdi:remote"],
    "ha-list-manager-tv-guide-card": ["guide", "mdi:television-guide"],
    "ha-list-manager-watchlist-card": ["watchlist", "mdi:filmstrip-box-multiple"],
  };
  const launcherElement = "ha-list-manager-tv-launcher-card";
  const views = new WeakMap();
  const surfaces = new WeakMap();
  const membership = new WeakMap();
  const hiddenCards = new WeakSet();
  const updates = new Set();
  let updateQueued = false;
  const viewport = () => globalThis.HaListManagerCardViewport;
  const groupId = card => String(card.config?.tv_group_id ?? "").trim();
  const isPreview = card => card.isPreview || card.hasAttribute("data-edit-preview");
  const mode = card => card.fullscreen || card.expanded ? "fullscreen" : card.large ? "large" : "normal";
  const render = card => (card._render || card.render).call(card);
  const hidesInDashboard = card => Object.hasOwn(kinds, card.localName)
    && card.config?.tv_group_hide === true && Boolean(groupId(card));
  const isVisible = card => Boolean(card.getClientRects().length) && getComputedStyle(card).visibility === "visible";

  function syncVisibility(card, reveal = false) {
    const hidden = hidesInDashboard(card) && !isPreview(card) && mode(card) === "normal" && !reveal;
    if (hidden === hiddenCards.has(card)) return;
    if (hidden) hiddenCards.add(card);
    else hiddenCards.delete(card);
    // Keep the child connected and let Home Assistant hide its layout wrapper.
    card.toggleAttribute("hidden", hidden);
    card.dispatchEvent(new Event("card-visibility-changed", { bubbles: true }));
  }

  function prepareTarget(card) {
    if (!hiddenCards.has(card)) return true;
    syncVisibility(card, true);
    // HA updates its card wrapper immediately and reconciles the grid on the next render.
    // Read the wrapper now so a fullscreen request still runs inside the user gesture.
    const wrapper = card.closest?.("hui-card");
    if (wrapper ? !wrapper.hidden : isVisible(card)) return true;
    syncVisibility(card);
    return false;
  }
  const t = (card, key, values) => card._hass?.localize?.(`component.ha_list_manager.config_panel.tv_card_group.${key}`, values) || "";
  const escape = value => String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);

  function notify(cards) {
    for (const card of cards) updates.add(card);
    if (updateQueued) return;
    updateQueued = true;
    queueMicrotask(() => {
      const queued = [...updates];
      updates.clear();
      updateQueued = false;
      for (const card of queued) if (card.isConnected) render(card);
    });
  }

  function disconnect(card) {
    const previous = membership.get(card);
    if (!previous) return;
    const surface = surfaces.get(previous.view);
    if (surface?.card === card) void closeSurface(surface, false);
    membership.delete(card);
    previous.cards.delete(card);
    notify(previous.cards);
    if (!previous.cards.size) previous.groups.delete(previous.id);
    card.shadowRoot?.querySelector("dialog.halm-group-dialog[open]")?.close();
  }

  function update(card) {
    syncVisibility(card);
    const id = groupId(card);
    const view = id && card.isConnected && !isPreview(card) ? viewport().largeView(card).view : null;
    const previous = membership.get(card);
    const menu = (card.config?.tv_group_menu ?? (card.config?.tv_group_switcher === "menu")) === true;
    const iconsOnly = card.config?.tv_group_icons_only === true;
    const hide = hidesInDashboard(card);
    const launcherSearch = card.localName === launcherElement && card.config?.show_media_search === true;
    if (previous?.id === id && previous?.view === view) {
      if (previous.menu !== menu || previous.iconsOnly !== iconsOnly || previous.hide !== hide
          || previous.launcherSearch !== launcherSearch) {
        previous.menu = menu;
        previous.iconsOnly = iconsOnly;
        previous.hide = hide;
        previous.launcherSearch = launcherSearch;
        notify(previous.cards);
      }
      return;
    }
    disconnect(card);
    if (!view) return;
    if (!views.has(view)) views.set(view, new Map());
    const groups = views.get(view);
    if (!groups.has(id)) groups.set(id, new Set());
    const cards = groups.get(id);
    cards.add(card);
    membership.set(card, { id, view, groups, cards, menu, iconsOnly, hide, launcherSearch });
    notify(cards);
  }

  function targets(card, destination = mode(card), fromLauncher = false) {
    const peers = [...(membership.get(card)?.cards || [])].filter(peer => peer.isConnected && !isPreview(peer));
    return Object.entries(kinds).map(([element, [key, icon]]) => {
      const cards = peers.filter(peer => peer.localName === element);
      const target = cards[0];
      const hidden = target && hidesInDashboard(target);
      const blocked = hidden && destination === "normal" ? "hidden_scroll"
        : target && fromLauncher && !hidden && !isVisible(target) ? "missing" : "";
      return { key, icon, element, cards, blocked };
    });
  }

  const icon = name => `<ha-icon icon="${name}" aria-hidden="true"></ha-icon>`;
  function options(card, entries, { showCurrent = true, showWarnings = false } = {}) {
    return entries.map(({ key, icon: glyph, element, cards, blocked }) => {
      const label = escape(t(card, key));
      if (card.localName === element) return !showCurrent ? "" :
        `<span class="halm-group-current" aria-current="true" aria-label="${label}" title="${label}">${icon(glyph)}<span>${label}</span></span>`;
      const reason = cards.length > 1 ? "duplicate" : !cards.length ? "missing" : blocked;
      const unavailable = Boolean(reason);
      const hint = unavailable ? escape(t(card, reason, { card: t(card, key) })) : label;
      return `<button type="button" data-halm-group-target="${key}" aria-label="${label}" title="${hint}" ${unavailable ? `aria-description="${hint}" disabled` : ""}>
        ${icon(glyph)}<span>${label}</span></button>${showWarnings && unavailable ? `<small>${hint}</small>` : ""}`;
    }).join("");
  }

  const showsControls = (card, collapsed) =>
    mode(card) !== "normal" || (!collapsed && card.config?.tv_group_normal === true);

  function showsMediaSearch(card, collapsed) {
    return showsControls(card, collapsed) && [...(membership.get(card)?.cards || [])]
      .some(peer => peer.isConnected && !isPreview(peer) && membership.get(peer)?.launcherSearch);
  }

  function mediaSearchButton(card, showLabel = false) {
    const label = escape(card._hass?.localize?.("component.ha_list_manager.config_panel.streaming.media_search") || "Media search");
    return `<button type="button" data-halm-group-search aria-label="${label}" title="${label}"
      aria-haspopup="dialog" ${isPreview(card) ? "disabled" : ""}>${icon("mdi:magnify")}${showLabel ? `<span>${label}</span>` : ""}</button>`;
  }

  function controls(card, collapsed = false) {
    if (!showsControls(card, collapsed)) return "";
    const normal = mode(card) === "normal";
    const groupEntries = targets(card);
    const entries = groupEntries.filter(entry => entry.cards.length && entry.blocked !== "hidden_scroll");
    const hasTargets = entries.some(entry => entry.element !== card.localName);
    const hasSearch = showsMediaSearch(card, collapsed);
    if (!hasTargets && !hasSearch) return "";
    const label = escape(t(card, "switch"));
    // A menu selected on any member applies throughout the group.
    const preferences = groupEntries.flatMap(entry => entry.cards.map(peer => membership.get(peer)));
    const useMenu = preferences.some(member => member?.menu);
    if (useMenu || !hasTargets) return `<div class="halm-group-tools${normal ? " halm-group-normal" : ""}">${hasTargets ?
      `<button type="button" data-halm-group-menu aria-label="${label}" title="${label}" aria-haspopup="dialog">${icon("mdi:swap-horizontal")}</button>`
      : ""}${hasSearch ? mediaSearchButton(card) : ""}</div>`;
    const iconsOnly = normal || preferences.some(member => member?.iconsOnly);
    return `<div class="halm-group-tools halm-group-direct${iconsOnly ? " halm-group-icons-only" : ""}${normal ? " halm-group-normal" : ""}"
      role="group" aria-label="${label}">${options(card, entries, { showCurrent: !normal })}${hasSearch ? mediaSearchButton(card, true) : ""}</div>`;
  }

  function header(leading, switcher, trailing) {
    return switcher ? `<div class="halm-group-heading">${leading}</div>${switcher}
      <div class="halm-group-end">${trailing}</div>` : leading + trailing;
  }

  function launcherControls(card) {
    return options(card, targets(card, card.config?.open_mode || "large", true));
  }

  function remoteCard(card) {
    const { cards } = targets(card).find(entry => entry.key === "remote");
    return cards.length === 1 ? cards[0] : null;
  }

  function cardShortcut(card, key) {
    const entry = targets(card).find(target => target.key === key);
    if (entry.cards.length !== 1) return null;
    if (!entry.blocked && showsControls(card)) return {};
    return { open: () => switchTo(card, key, entry.blocked ? "large" : undefined) };
  }

  function menu(card, trigger) {
    const label = escape(t(card, "switch"));
    const dialog = document.createElement("dialog");
    dialog.className = "halm-group-dialog";
    dialog.setAttribute("aria-label", t(card, "switch"));
    dialog.innerHTML = `<h3>${label}</h3><div class="halm-group-choices">${options(card, targets(card).filter(entry => entry.cards.length && entry.blocked !== "hidden_scroll"), { showCurrent: false, showWarnings: true })}</div>
      <button type="button" data-halm-group-close>${escape(t(card, "close"))}</button>`;
    dialog.addEventListener("close", () => {
      dialog.remove();
      trigger.focus({ preventScroll: true });
    }, { once: true });
    dialog.addEventListener("click", event => {
      if (handleClick(card, event)) event.stopPropagation();
    });
    card.shadowRoot.append(dialog);
    dialog.showModal();
  }

  function setCardFullscreen(card, active, grouped = false, render = true) {
    if (card.localName === "ha-list-manager-tv-guide-card") {
      return active ? card.openFullscreen({ grouped }) : card.closeFullscreen(render, { grouped });
    }
    return card.localName === "ha-list-manager-watchlist-card"
      ? card.setFullscreen(active, { grouped }) : card.setFullscreen(active, render, { grouped });
  }

  const ownsNativeSurface = view => view.getRootNode()?.fullscreenElement === view;

  async function openSurface(surface, native) {
    const { view } = surface;
    if (native && view.requestFullscreen) {
      try { await view.requestFullscreen(); }
      catch { /* An embedded dashboard may deny browser fullscreen. */ }
      if (ownsNativeSurface(view)) {
        surface.native = true;
        return;
      }
    }
    if (surface.closing || !view.isConnected || !view.showPopover || view.hasAttribute("popover")) return;

    // Keep the entire view in the top layer when browser fullscreen is unavailable.
    // The cards stay in their Home Assistant sections, with one active card above them.
    const style = view.ownerDocument.createElement("style");
    style.textContent = `[data-halm-group-surface]:popover-open {
      position:fixed !important; inset:0 !important; width:100vw !important; height:100dvh !important;
      max-width:none !important; max-height:none !important; margin:0 !important; padding:0 !important;
      border:0 !important; overflow:visible !important; background:var(--primary-background-color);
      color:var(--primary-text-color);
    }`;
    view.parentNode.append(style);
    surface.style = style;
    view.setAttribute("data-halm-group-surface", "");
    view.setAttribute("popover", "manual");
    surface.popover = true;
    try { view.showPopover(); }
    catch { removePopover(surface); }
  }

  function removePopover(surface) {
    if (!surface.popover) return;
    surface.popover = false;
    surface.view.removeAttribute("popover");
    surface.view.removeAttribute("data-halm-group-surface");
    surface.style.remove();
  }

  function closeSurface(surface, render = true) {
    if (surface.closing) return surface.closing;
    const { view, card, scroll } = surface;
    view.ownerDocument.removeEventListener("fullscreenchange", surface.onFullscreenChange);
    view.removeEventListener("toggle", surface.onToggle);
    surface.closing = (async () => {
      await surface.opening;
      const closingCard = setCardFullscreen(card, false, true, render);
      if (ownsNativeSurface(view)) await view.ownerDocument.exitFullscreen().catch(() => {});
      removePopover(surface);
      await closingCard;
      if (surfaces.get(view) === surface) surfaces.delete(view);
      if (render && view.isConnected) viewport().restoreScroll(scroll);
    })();
    return surface.closing;
  }

  function fullscreen(card, active, { native = true, render = true } = {}) {
    const group = membership.get(card);
    if (!group) return;
    const { view } = group;
    const current = surfaces.get(view);
    if (!active) {
      if (current?.card === card) return closeSurface(current, render);
      return;
    }
    if (current) return current.closing || current.opening;
    if (!targets(card).some(entry => entry.element !== card.localName && entry.cards.length === 1)) return;

    const surface = { view, card, scroll: viewport().captureScroll(card) };
    surface.onFullscreenChange = () => {
      if (surface.native && !ownsNativeSurface(view)) void closeSurface(surface);
    };
    surface.onToggle = event => {
      if (event.target === view && surface.popover && event.newState === "closed") void closeSurface(surface);
    };
    surfaces.set(view, surface);
    view.ownerDocument.addEventListener("fullscreenchange", surface.onFullscreenChange);
    view.addEventListener("toggle", surface.onToggle);
    const openingCard = setCardFullscreen(card, true, true, render);
    surface.opening = openSurface(surface, native);
    return Promise.all([openingCard, surface.opening]);
  }

  const handoffs = new WeakSet();

  async function switchTo(card, key, initialMode) {
    const group = membership.get(card);
    const current = mode(card);
    const destination = initialMode || current;
    const findTarget = () => targets(card, destination, Boolean(initialMode)).find(item => item.key === key);
    const entry = findTarget();
    if (!group || !entry || entry.blocked || entry.element === card.localName
        || entry.cards.length !== 1 || handoffs.has(group.cards)) return;
    const target = entry.cards[0];
    const surface = surfaces.get(group.view);
    if (current === "fullscreen" && surface?.card === card) {
      if (surface.closing || !prepareTarget(target)) return;
      surface.card = target;
      // Both card layouts change before the browser paints. The view stays fullscreen.
      const closing = setCardFullscreen(card, false, true);
      if (card.large) card.setLarge(false);
      const opening = setCardFullscreen(target, true, true);
      await Promise.all([closing, opening]);
      return;
    }
    if (!prepareTarget(target)) return;
    handoffs.add(group.cards);
    try {
      if (current === "fullscreen") {
        await setCardFullscreen(card, false);
        if (card.large) card.setLarge(false);
      } else if (current === "large") card.setLarge(false);
      const available = findTarget();
      if (membership.get(card) !== group || membership.get(target)?.cards !== group.cards
          || available?.blocked || available?.cards.length !== 1 || available.cards[0] !== target) return;
      if (destination === "large") target.setLarge(true);
      else if (destination === "fullscreen") await setCardFullscreen(target, true);
      else {
        const { header } = viewport().largeView(target);
        const previous = target.style.scrollMarginTop;
        target.style.scrollMarginTop = `${Math.max(0, header?.getBoundingClientRect().bottom || 0)}px`;
        target.scrollIntoView({ block: "start", inline: "nearest" });
        target.style.scrollMarginTop = previous;
      }
    } finally {
      syncVisibility(target);
      handoffs.delete(group.cards);
    }
  }

  function handleClick(card, event, initialMode) {
    const button = event.target.closest("button[data-halm-group-target],button[data-halm-group-menu],button[data-halm-group-close],button[data-halm-group-search]");
    if (!button) return false;
    if (button.disabled || isPreview(card)) return true;
    const dialog = button.closest("dialog");
    if (button.hasAttribute("data-halm-group-search")) {
      if (!card.shadowRoot.querySelector("dialog.halm-stream[open]")) {
        const remote = remoteCard(card);
        const options = remote === card ? remote.mediaSearchOptions() : remote?.mediaSearchTarget();
        globalThis.HaListManagerWatchlistStreaming.openDialog(card.shadowRoot, card._hass, { mediaSearch: true, ...options });
      }
    } else if (button.hasAttribute("data-halm-group-menu")) menu(card, button);
    else {
      dialog?.close();
      if (button.dataset.halmGroupTarget) void switchTo(card, button.dataset.halmGroupTarget, initialMode);
    }
    return true;
  }

  const fields = (directLinks = []) => ({
    name: "tv_group", type: "expandable", flatten: true, expanded: false, icon: "mdi:television-guide",
    schema: [
      { name: "tv_group_intro", type: "constant" },
      { name: "tv_group_intro_launcher", type: "constant" },
      { name: "tv_group_intro_pair", type: "constant" },
      { name: "tv_group_id", selector: { text: {} } },
      { name: "tv_group_this_card", type: "constant" },
      { name: "tv_group_normal", default: false, selector: { boolean: {} } },
      { name: "tv_group_hide", default: false, selector: { boolean: {} } },
      { name: "tv_group_all_cards", type: "constant" },
      { name: "tv_group_menu", default: false, selector: { boolean: {} } },
      { name: "tv_group_icons_only", default: false, selector: { boolean: {} } },
      ...(directLinks.length ? [{
        name: "tv_group_direct_links", type: "expandable", flatten: true, expanded: false, icon: "mdi:link-variant",
        schema: [{ name: "tv_group_direct_links_intro", type: "constant" }, ...directLinks],
      }] : []),
    ],
  });
  function formText(field, localize, hass, prefix) {
    if (!field.name.startsWith("tv_group")) return;
    const translate = key => (typeof localize === "function" ? localize : hass?.localize)?.(
      `component.ha_list_manager.config_panel.tv_card_group.${key}`,
    );
    return translate(`${prefix}_${field.name}`) || undefined;
  }

  const styles = `
    .frame > header.halm-group-header {
      --halm-group-height:74px;
      display:grid; grid-template-columns:minmax(0,1fr) max-content minmax(0,1fr);
      grid-template-areas:"heading switcher actions"; gap:4px 8px; align-items:center;
      height:var(--halm-group-height); box-sizing:border-box; padding:8px 14px; border-bottom:1px solid var(--divider-color);
    }
    .halm-group-heading { grid-area:heading; display:flex; align-items:center; gap:8px; min-width:0; }
    header.halm-group-header[data-halm-group-hide-title] > .halm-group-heading { visibility:hidden; }
    .halm-group-end { grid-area:actions; display:flex; align-items:center; justify-self:end; gap:6px; }
    .halm-group-tools { grid-area:switcher; display:flex; align-items:center; justify-content:center; gap:4px; }
    header.halm-group-header .fullscreen-button, .halm-group-tools > button, .halm-group-current, .halm-group-choices button {
      display:inline-flex; align-items:center; justify-content:center; gap:5px; box-sizing:border-box;
      width:42px; min-width:42px; height:42px; min-height:42px; padding:0;
      border:1px solid var(--divider-color); border-radius:10px; font:inherit; font-size:13px;
      white-space:nowrap; color:var(--primary-text-color); background:var(--card-background-color);
    }
    .halm-group-direct { display:grid; grid-auto-flow:column; grid-auto-columns:1fr; }
    .halm-group-direct > :is(button,.halm-group-current) { width:auto; padding-inline:var(--halm-group-label-padding,10px); }
    .halm-group-direct > :is(button,.halm-group-current) > span { display:var(--halm-group-label-display,inline); }
    .halm-group-icons-only { --halm-group-label-display:none; --halm-group-label-padding:0px; }
    .halm-group-tools button, .halm-group-dialog button { cursor:pointer; }
    .halm-group-tools button:disabled, .halm-group-choices button:disabled { opacity:.5; cursor:default; }
    header.halm-group-header button:focus-visible { outline:2px solid var(--primary-color); outline-offset:2px; }
    .halm-group-tools ha-icon, .halm-group-choices ha-icon, header.halm-group-header .fullscreen-button ha-icon {
      --mdc-icon-size:20px; width:20px; height:20px;
    }
    .halm-group-current { color:var(--primary-color); border-color:currentColor; }
    @container (max-width:780px) {
      .halm-group-direct { --halm-group-label-display:none; --halm-group-label-padding:0px; }
    }
    @container (max-width:440px) {
      .frame > header.halm-group-header {
        --halm-group-height:112px;
        grid-template-columns:minmax(0,1fr) auto; grid-template-rows:50px 42px;
        grid-template-areas:"heading actions" "switcher switcher";
      }
    }
    .frame > header.halm-group-header:has(> .halm-group-normal) {
      --halm-group-height:74px;
      grid-template-columns:minmax(0,1fr) max-content max-content;
      grid-template-rows:auto;
      grid-template-areas:"heading switcher actions";
    }
    @container (max-width:300px) {
      .frame > header.halm-group-header:has(> .halm-group-normal) {
        --halm-group-height:112px;
        grid-template-rows:50px 42px;
        grid-template-areas:"heading heading actions" "switcher switcher switcher";
      }
      .halm-group-normal { justify-self:end; }
    }
    .halm-group-dialog { width:min(340px,calc(100vw - 48px)); box-sizing:border-box; padding:20px;
      color:var(--primary-text-color); background:var(--card-background-color); border:0;
      border-radius:var(--ha-dialog-border-radius,20px); }
    .halm-group-dialog::backdrop { background:#0008; }
    .halm-group-dialog h3 { margin:0 0 12px; }
    .halm-group-choices { display:grid; gap:6px; margin-bottom:12px; }
    .halm-group-choices button { justify-content:flex-start; width:100%; padding-inline:10px; }
  `;

  globalThis.HaListManagerTvCardGroup = { update, disconnect, controls, launcherControls, header, handleClick, fullscreen, fields, formText, styles,
    hidesInDashboard, syncVisibility, cardShortcut, remoteCard, showsMediaSearch, mediaSearchButton };
})();
