/** Persist estimated progress sparingly. Actual stage changes bypass this timer. */
export function imageProgressTimer(
  emit: (percent: number) => Promise<void>,
  batch?: { index: number; count: number },
): ReturnType<typeof setInterval> {
  const started = Date.now();
  const base = batch ? batch.index * 100 : 5;
  const count = batch?.count ?? 1;
  let previous = Math.floor(base / count);
  const timer = setInterval(() => {
    // The provider exposes no percentage. Never report completion without a receipt.
    const estimate = 85 * (1 - Math.exp(-(Date.now() - started) / 35_000));
    const percent = Math.floor((base + estimate) / count);
    if (percent <= previous) return;
    previous = percent;
    void emit(percent).catch(() => clearInterval(timer));
  }, 6_000);
  return timer;
}
