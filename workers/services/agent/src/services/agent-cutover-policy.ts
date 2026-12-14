/** Deployment-only control: never derived from a request, user setting or runtime settings D1. */
export type CutoverMode = "live" | "drain" | "frozen" | "invalid";

export function cutoverMode(value: string | undefined): CutoverMode {
  if (value === undefined || value === "live") return "live";
  if (value === "drain" || value === "frozen") return value;
  return "invalid";
}

/** Only previously admitted work may finish during drain. Unknown settings fail closed. */
export function backgroundAllowed(value: string | undefined): boolean {
  const mode = cutoverMode(value);
  return mode === "live" || mode === "drain";
}

// A late alarm invalidates drain evidence. Preserve the wakeup, not a second execution.
export async function deferFrozenAlarm(storage: { setAlarm(time: number): Promise<void> }): Promise<void> {
  console.warn("agent.cutover.alarm-deferred");
  await storage.setAlarm(Date.now() + 5 * 60_000);
}
