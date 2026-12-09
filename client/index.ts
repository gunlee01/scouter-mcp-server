import { AsyncLocalStorage } from "node:async_hooks";
import { type ServerEntry, getRegistry, activeServer } from "./servers.js";
import { UnsupportedOperationError } from "./interface.js";
import type { ScouterClient, ScouterObject } from "./interface.js";

export type { ScouterClient, ScouterObject };
export { UnsupportedOperationError };

export const MAX_RESPONSE_CHARS = 80_000;

const untruncated = new AsyncLocalStorage<boolean>();

/**
 * Runs fn with jsonStringify truncation turned off. Used when several collectors' results are
 * combined: the combined output is size-limited instead of each part.
 */
export function withoutTruncation<T>(fn: () => T): T {
  return untruncated.run(true, fn);
}

function currentServer(): ServerEntry {
  return activeServer() ?? getRegistry().first();
}

/**
 * Client of the active collector. Inside runWithServer() calls go to that collector;
 * outside (single-server mode) they go to the only configured collector.
 */
export const client: ScouterClient = new Proxy({} as ScouterClient, {
  get(_target, prop) {
    const target = currentServer().client as unknown as Record<PropertyKey, unknown>;
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  },
});

export function jsonStringify(obj: unknown): string {
  const json = JSON.stringify(obj, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value
  , 2);
  if (json.length <= MAX_RESPONSE_CHARS || untruncated.getStore()) return json;
  return json.slice(0, MAX_RESPONSE_CHARS) + "\n... (truncated, total " + json.length + " chars)";
}

export async function catchWarn<T>(promise: Promise<T>, fallback: T, warnings: string[], context: string): Promise<T> {
  try {
    return await promise;
  } catch (e) {
    if (e instanceof UnsupportedOperationError) throw e;
    warnings.push(`[${context}] ${e instanceof Error ? e.message : String(e)}`);
    return fallback;
  }
}

export async function discoverObjTypes(): Promise<string[]> {
  const objects = await currentServer().getCachedObjects();
  return [...new Set(objects.filter(o => o.alive).map(o => o.objType))];
}

export async function resolveObjType(objType: string | undefined): Promise<string[]> {
  if (objType) return [objType];
  return discoverObjTypes();
}
