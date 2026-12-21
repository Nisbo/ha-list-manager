/* Pointer sorting is owned by one card and only starts on its dedicated grip. */
(() => {
  if (globalThis.HaListManagerItemSort) return;
  const sessions = new WeakMap();
  const lifetimes = new WeakMap();
  const dropMarkers = ["sort-before", "sort-after", "sort-inline-before", "sort-inline-after"];
  const enabled = card => card._config.sort_mode === "manual" && (!card._list?.provider || card._list.provider === "local") && card._groupingMode() !== "labels";
  function cancel(card) {
    const session = sessions.get(card);
    if (!session) return;
    sessions.delete(card);
    cancelAnimationFrame(session.frame);
    session.row.classList.remove("sort-dragging");
    session.target?.classList.remove(...dropMarkers);
    if (session.grip.hasPointerCapture?.(session.pointer)) session.grip.releasePointerCapture(session.pointer);
  }
  function detach(card) {
    cancel(card);
    lifetimes.set(card, (lifetimes.get(card) || 0) + 1);
  }
  function compatible(card, source, target) {
    return source && target && source.id !== target.id
      && card._categoryFor(source).id === card._categoryFor(target).id
      && (card._config.acknowledged !== "end" || source.completed === target.completed);
  }
  async function move(card, sourceId, targetId, after = false) {
    if (card.isConnected === false || card._busy || !enabled(card)) return;
    const source = card._items.find(item => item.id === sourceId), target = card._items.find(item => item.id === targetId);
    if (!compatible(card, source, target)) return;
    // Send all IDs, including filtered/hidden rows. The backend rejects stale sets.
    const ordered = card._items.slice().sort((a,b) => Number(a.position) - Number(b.position)).filter(item => item.id !== sourceId);
    ordered.splice(ordered.findIndex(item => item.id === targetId) + Number(after), 0, source);
    const listId = card._listId(), lifetime = lifetimes.get(card), loadRequestId = card._loadRequestId;
    const connection = card._hass?.connection, userId = card._hass?.user?.id;
    const current = () => card.isConnected !== false && lifetimes.get(card) === lifetime
      && card._listId() === listId && card._hass?.connection === connection && card._hass?.user?.id === userId;
    card._busy = true;
    try {
      const result = await card._saveManualOrder(ordered.map(item => item.id));
      // A newer live refresh may already include other users’ additions.
      if (current() && card._loadRequestId === loadRequestId) card._items = result.items;
    } catch (error) {
      if (current()) {
        await card._load(true);
        if (current()) card._error = error?.message || String(error);
      }
    } finally {
      card._busy = false;
      if (current()) {
        card._render();
        card.shadowRoot.querySelector(`[data-sort-grip="${sourceId}"]`)?.focus({preventScroll:true});
      }
    }
  }

  function scrollParent(row) {
    for (let node = row.parentElement; node; node = node.parentElement || node.getRootNode()?.host) {
      if (node.scrollHeight > node.clientHeight && /auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
    }
    return window;
  }
  function point(card, session) {
    const hit = card.shadowRoot.elementFromPoint(session.x, session.y);
    const row = hit?.closest("[data-item-id]")
      || session.gapTarget?.(hit, session.row, session.x, session.y, session.canMove);
    session.target?.classList.remove(...dropMarkers);
    session.target = row && session.canMove(session.id, row.dataset.itemId) ? row : null;
    if (!session.target) return;
    const box = row.getBoundingClientRect();
    const inline = session.isInline?.(row);
    if (inline) {
      const rightHalf = session.x > box.left + box.width / 2;
      session.after = getComputedStyle(row).direction === "rtl" ? !rightHalf : rightHalf;
    } else {
      session.after = session.y > box.top + box.height / 2;
    }
    const edge = session.after ? "after" : "before";
    row.classList.add(inline ? `sort-inline-${edge}` : `sort-${edge}`);
  }
  function tick(card, session) {
    if (sessions.get(card) !== session || !session.grip.isConnected) { cancel(card); return; }
    if (session.active) {
      const box = session.scroll === window ? {top:0, bottom:window.innerHeight} : session.scroll.getBoundingClientRect();
      const delta = session.y < box.top + 48 ? -12 : session.y > box.bottom - 48 ? 12 : 0;
      if (delta) session.scroll.scrollBy(0, delta);
      point(card, session);
    }
    session.frame = requestAnimationFrame(() => tick(card, session));
  }
  function bind(card, root) {
    bindGrips(card, root, {
      listen: (grip, type, handler) => card._listen(grip, type, handler),
      enabled: () => !card._busy && enabled(card),
      canMove: (sourceId, targetId) => compatible(card, card._items.find(item => item.id === sourceId),
        card._visibleItems().find(item => item.id === targetId)),
      siblings: sourceId => {
        const source = card._items.find(item => item.id === sourceId);
        return card._visibleItems().filter(item => item.id === source?.id || compatible(card, source, item))
          .map(item => item.id);
      },
      move: (source, target, after) => move(card, source, target, after),
    });
  }
  function bindGrips(card, root, actions) {
    const { listen, enabled: canSort, canMove, siblings, move: moveRow, gapTarget, isInline } = actions;
    root.querySelectorAll("[data-sort-grip]").forEach(grip => {
      listen(grip, "click", event => { event.preventDefault(); event.stopPropagation(); });
      listen(grip, "keydown", event => {
        if (event.key === "Escape") { cancel(card); event.preventDefault(); return; }
        if (!["ArrowUp", "ArrowDown"].includes(event.key) || event.repeat || !canSort()) return;
        event.preventDefault(); event.stopPropagation();
        const source = grip.dataset.sortGrip, order = siblings(source);
        const index = order.indexOf(source);
        const target = order[index + (event.key === "ArrowUp" ? -1 : 1)];
        if (index !== -1 && target) moveRow(source, target, event.key === "ArrowDown");
      });
      listen(grip, "pointerdown", event => {
        if (event.button !== 0 || !event.isPrimary || !canSort()) return;
        event.preventDefault(); event.stopPropagation(); cancel(card);
        grip.focus({preventScroll:true});
        const row = grip.closest("[data-item-id]");
        const session = {grip, row, canMove, gapTarget, isInline, id:grip.dataset.sortGrip, pointer:event.pointerId, x:event.clientX, y:event.clientY, startX:event.clientX, startY:event.clientY, scroll:scrollParent(row), active:false};
        sessions.set(card, session); grip.setPointerCapture(event.pointerId);
        session.frame = requestAnimationFrame(() => tick(card, session));
      });
      listen(grip, "pointermove", event => {
        const session = sessions.get(card); if (!session || session.pointer !== event.pointerId) return;
        session.x = event.clientX; session.y = event.clientY;
        if (!session.active && Math.hypot(session.x-session.startX, session.y-session.startY) >= 6) {
          session.active = true; session.row.classList.add("sort-dragging");
        }
        if (session.active) { event.preventDefault(); point(card, session); }
      });
      listen(grip, "pointerup", event => {
        const session = sessions.get(card); if (!session || session.pointer !== event.pointerId) return;
        const targetId = session.active && session.target?.dataset.itemId, after = session.after;
        cancel(card);
        if (targetId && canSort()) moveRow(session.id, targetId, after);
      });
      for (const type of ["pointercancel", "lostpointercapture"]) listen(grip, type, () => cancel(card));
    });
  }
  const styles = () => `.item.manual-sort:not(.with-image):not(.without-image){grid-template-columns:30px auto minmax(0,1fr)}.item.with-image.manual-sort{grid-template-columns:30px 38px 46px minmax(0,1fr) auto}.item.without-image.manual-sort{grid-template-columns:30px 38px minmax(0,1fr) auto}.item>.sort-grip{width:28px;min-height:44px;padding:0;border:0;background:transparent;color:var(--secondary-text-color);cursor:grab;touch-action:none;user-select:none}.sort-grip ha-icon{--mdc-icon-size:22px;pointer-events:none}.item.sort-dragging{opacity:.45}.item.sort-before{box-shadow:inset 0 3px var(--primary-color)}.item.sort-after{box-shadow:inset 0 -3px var(--primary-color)}.item:is(.sort-inline-before,.sort-inline-after){position:relative}.item:is(.sort-inline-before,.sort-inline-after)::before{content:"";position:absolute;inset-block:4px;width:3px;border-radius:2px;background:var(--primary-color);pointer-events:none;z-index:1}.item.sort-inline-before::before{inset-inline-start:0}.item.sort-inline-after::before{inset-inline-end:0}.sort-grip:focus-visible{outline:2px solid var(--primary-color);border-radius:4px}`;
  globalThis.HaListManagerItemSort = {enabled, compatible, move, bind, bindGrips, cancel, detach, styles};
})();
