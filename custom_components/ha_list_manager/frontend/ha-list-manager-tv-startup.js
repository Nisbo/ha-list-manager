globalThis.HaListManagerTvStartup = async function (send, status, show, signal) {
  function wait(register) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      let cleanup;
      const abort = () => {
        cleanup?.();
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      cleanup = register(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      });
    });
  }

  let result = await send();
  signal.throwIfAborted();
  if (result?.action === "power_required") {
    if (result.mode === "ask") await wait(accept => { show("ask", { accept }); });
    signal.throwIfAborted();
    show("power_on");
    result = await send("schedule");
  }
  signal.throwIfAborted();
  if (result?.action !== "queued") return result;

  const job = result;
  let cancellation;
  let cancelRequested = false;
  const cancel = () => {
    cancelRequested = true;
    cancellation ??= status(job, true).then(
      response => ({ response }),
      error => ({ error }),
    );
  };
  while (true) {
    if (cancelRequested && !cancellation) cancel();
    result = await status(job, false);
    signal.throwIfAborted();
    if (cancellation) {
      const { error, response } = await cancellation;
      signal.throwIfAborted();
      if (error) throw error;
      if (response?.action === "cancelled") return response;
      if (!response) cancellation = null;
      else cancelRequested = false;
    }
    // A disconnected dashboard can resume observing the same server job.
    if (result?.action === "starting") show("power_on", { cancel });
    else if (result?.action === "waiting") show("waiting", { cancel, seconds: Math.ceil(result.remaining) });
    else if (result?.action === "sending") show("sending");
    else if (result) return result;
    await wait(done => {
      const timer = setTimeout(done, 1000);
      return () => clearTimeout(timer);
    });
  }
};
