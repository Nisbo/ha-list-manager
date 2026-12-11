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
  globalThis.HaListManagerCardViewport = { captureScroll, restoreScroll, largeView, largeBounds, safeAreaPadding };
})();
