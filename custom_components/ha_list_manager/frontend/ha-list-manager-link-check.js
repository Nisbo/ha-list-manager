(() => {
  function enabled(mode, list) {
    return list?.link_check_disabled !== true && (mode === "yes" || (mode !== "no" && list?.link_check_enabled !== false));
  }

  function resultLabel(result, text, locale) {
    if (!result) return text("check_unchecked");
    let message;
    if (result.status === "http") {
      const key = result.code === 401 || result.code === 403 ? "check_auth"
        : result.code === 404 ? "check_missing" : result.ok ? "check_reachable" : "check_http_error";
      message = text(key, {code:result.code});
    } else {
      message = text(result.status === "timeout" ? "check_timeout"
        : result.status === "certificate" ? "check_certificate" : "check_connection");
    }
    const time = new Intl.DateTimeFormat(locale, {dateStyle:"short", timeStyle:"medium"})
      .format(new Date(result.checked_at));
    return `${message} · ${time}`;
  }

  function defaultKey(list) {
    return list?.link_check_enabled === false ? "check_mode_default_no" : "check_mode_default_yes";
  }

  function options(mode, text, list) {
    return ["default","yes","no"].map(value =>
      `<option value="${value}" ${value === mode ? "selected" : ""}>${text(value === "default" ? defaultKey(list) : `check_mode_${value}`)}</option>`
    ).join("");
  }

  globalThis.HaListManagerLinkCheck = Object.freeze({enabled, resultLabel, options, defaultKey});
})();
