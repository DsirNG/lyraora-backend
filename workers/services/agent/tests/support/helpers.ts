import test from "node:test";

/** STRICT_KNOWN_BUGS=1 turns every known-bug test into a hard failure (use in CI once you start fixing). */
export const STRICT = process.env.STRICT_KNOWN_BUGS === "1";

/**
 * A test that encodes the DESIRED behaviour for a defect found in the review.
 * It fails today. By default it is reported as TODO (suite stays green);
 * when you fix the defect, replace `knownBug(` with `test(` so it becomes a regression guard.
 */
export function knownBug(id: string, name: string, fn: () => unknown | Promise<unknown>): void {
  test(`[KNOWN-BUG ${id}] ${name}`, STRICT ? {} : { todo: `${id} - not fixed yet` }, fn);
}

/** Pins CURRENT behaviour that is risky or surprising, so a change is noticed deliberately. */
export function characterization(id: string, name: string, fn: () => unknown | Promise<unknown>): void {
  test(`[CHARACTERIZATION ${id}] ${name}`, fn);
}

export const msgTag = (n: number): string => `[[MSG-${String(n).padStart(3, "0")}]]`;
