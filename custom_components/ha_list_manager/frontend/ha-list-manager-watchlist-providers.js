(() => {
  function groups(providers, subscriptions = {}) {
    const { own = [], household = [] } = subscriptions;
    const flatrate = providers.flatrate || [];
    const free = providers.free || [];
    const freeIds = new Set(free.map(provider => provider.id ?? provider.name));
    return {
      mine: flatrate.filter(provider => own.includes(provider.id)),
      shared: flatrate.filter(provider => !own.includes(provider.id) && household.includes(provider.id)),
      flatrate: flatrate.filter(provider => !own.includes(provider.id) && !household.includes(provider.id)),
      free: [...free, ...(providers.ads || []).filter(provider => !freeIds.has(provider.id ?? provider.name))
        .map(provider => ({ ...provider, withAds: true }))],
      rent: providers.rent || [],
      buy: providers.buy || [],
      hasSubscriptions: Boolean(own.length || household.length),
    };
  }

  globalThis.HaListManagerWatchlistProviders = { groups };
})();
