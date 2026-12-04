globalThis.HaListManagerTvStartup = async function (send, show, signal) {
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

  const result = await send();
  signal.throwIfAborted();
  if (result?.action !== "power_required") return result;
  if (result.mode === "ask") await wait(accept => { show("ask", { accept }); });
  signal.throwIfAborted();

  show("power_on");
  const started = await send("power_on");
  signal.throwIfAborted();
  const end = performance.now() + started.delay * 1000;
  let remaining;
  while ((remaining = end - performance.now()) > 0) {
    show("waiting", { seconds: Math.ceil(remaining / 1000) });
    await wait(done => {
      const timer = setTimeout(done, Math.min(remaining, 1000));
      return () => clearTimeout(timer);
    });
  }
  signal.throwIfAborted();
  show("sending");
  return send("continue");
};
