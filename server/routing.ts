import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { jsonStringify, withoutTruncation, MAX_RESPONSE_CHARS } from "../client/index.js";
import { runWithServer, type ServerEntry, type ServerRegistry } from "../client/servers.js";
import type { ScouterObject } from "../client/interface.js";

/**
 * What to do when a call names no `server` and no object (obj_type / obj_hash / obj_hashes):
 * - fanout: run on every collector and return results keyed by server name.
 * - first: run on every collector and return the first result (in configured order) that holds data.
 * - require: refuse and ask for `server` (writes, stateful cursors).
 */
export type Fallback = "fanout" | "first" | "require";

export interface ToolRoute {
  fallback: Fallback | ((args: Record<string, unknown>) => Fallback);
  /** For "first": whether a parsed tool output holds data. Defaults to "the call succeeded". */
  hit?: (output: unknown) => boolean;
  /** For "first" when no collector has a full hit: pick the highest score (ties keep configured order). */
  score?: (output: unknown) => number;
}

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj => (v !== null && typeof v === "object" ? v as Obj : {});
const hasData = (v: unknown): boolean =>
  v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0) &&
  !(typeof v === "object" && !Array.isArray(v) && Object.keys(v as Obj).length === 0);

const FANOUT: ToolRoute = { fallback: "fanout" };
const REQUIRE: ToolRoute = { fallback: "require" };
const hasOffsets = (a: Obj) => Boolean(a.xlog_loop) || Boolean(a.xlog_index);

export const TOOL_ROUTES: Record<string, ToolRoute> = {
  // Overview / list / summary tools: all collectors.
  get_system_overview: FANOUT,
  diagnose_performance: FANOUT,
  get_counter_trend: FANOUT,
  list_active_services: FANOUT,
  search_transactions: FANOUT,
  get_service_summary: FANOUT,
  get_sql_analysis: FANOUT,
  get_error_summary: FANOUT,
  get_ip_summary: FANOUT,
  get_user_agent_summary: FANOUT,
  get_interaction_counters: FANOUT,
  get_visitor_stats: FANOUT,
  get_alert_summary: FANOUT,
  get_alert_scripting: FANOUT,
  get_configure: FANOUT,
  get_server_info: FANOUT,
  get_host_info: FANOUT,
  // A GXID can span services reporting to different collectors, so collect every collector's part.
  get_distributed_trace: FANOUT,
  // Realtime cursors (xlog_loop/xlog_index) belong to one collector.
  get_realtime_xlogs: { fallback: a => (hasOffsets(a) ? "require" : "fanout") },

  // Keyed by txid / hash: the first collector that has it.
  get_transaction_detail: {
    fallback: "first",
    hit: o => asObj(o).transaction != null || Number(asObj(asObj(o).profile).totalSteps) > 0,
  },
  get_raw_profile: { fallback: "first", hit: o => hasData(asObj(o).profile) },
  get_raw_xlog: {
    fallback: a => {
      if (a.mode === "single" || a.mode === "gxid" || a.mode === "pageable") return "first";
      if (a.mode === "realtime" && hasOffsets(a)) return "require";
      return "fanout";
    },
    hit: o => hasData(asObj(o).result),
  },
  lookup_text: {
    fallback: "first",
    hit: o => asObj(o).unresolvedHashes === undefined && Number(asObj(o).resolvedCount) > 0,
    score: o => Number(asObj(o).resolvedCount) || 0,
  },

  // Per-agent tools: obj_hash is required, so these always route by it.
  get_agent_info: REQUIRE,
  get_thread_dump: REQUIRE,

  // Write tools: never fan out.
  control_thread: REQUIRE,
  set_configure: REQUIRE,
  set_alert_scripting: REQUIRE,
  manage_kv_store: REQUIRE,
  manage_shortener: REQUIRE,
  remove_inactive_objects: REQUIRE,
};

export class RoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoutingError";
  }
}

type ToolResult = { content: Array<{ type: string; text?: string; [k: string]: unknown }>; isError?: boolean; [k: string]: unknown };
type ToolHandler = (args: Obj) => Promise<ToolResult>;

function parseHashes(args: Obj): number[] {
  const hashes: number[] = [];
  if (typeof args.obj_hash === "number") hashes.push(args.obj_hash);
  if (typeof args.obj_hashes === "string") {
    for (const s of args.obj_hashes.split(",")) {
      const n = Number(s.trim());
      if (s.trim() !== "" && !Number.isNaN(n)) hashes.push(n);
    }
  }
  return hashes;
}

/**
 * Picks the collector that holds the object named by obj_hash / obj_hashes (checked first, as the
 * tools let them override obj_type) or obj_type. Returns undefined when the call names no object.
 */
export async function resolveTargetServer(registry: ServerRegistry, args: Obj): Promise<ServerEntry | undefined> {
  const hashes = parseHashes(args);
  const objType = typeof args.obj_type === "string" && args.obj_type !== "" ? args.obj_type : undefined;
  if (hashes.length === 0 && !objType) return undefined;

  let label: string;
  let match: (o: ScouterObject) => boolean;
  if (hashes.length > 0) {
    const set = new Set(hashes);
    label = hashes.length === 1 ? `obj_hash ${hashes[0]}` : `obj_hashes ${hashes.join(",")}`;
    match = o => set.has(o.objHash);
  } else {
    label = `obj_type '${objType}'`;
    match = o => o.objType === objType;
  }

  const names = registry.names();
  const lists = await Promise.allSettled(names.map(n => registry.get(n).getCachedObjects()));
  const candidates: Array<{ name: string; alive: number; dead: number }> = [];
  const failed: string[] = [];
  lists.forEach((r, i) => {
    if (r.status === "rejected") {
      failed.push(`${names[i]} (${r.reason instanceof Error ? r.reason.message : String(r.reason)})`);
      return;
    }
    const matched = r.value.filter(match);
    if (matched.length > 0) {
      const alive = matched.filter(o => o.alive).length;
      candidates.push({ name: names[i], alive, dead: matched.length - alive });
    }
  });

  const failedNote = failed.length > 0 ? ` Could not list objects on: ${failed.join("; ")}.` : "";
  if (candidates.length === 1) return registry.get(candidates[0].name);
  if (candidates.length === 0) {
    throw new RoutingError(
      `${label} was not found on any Scouter server (checked: ${names.join(", ")}).${failedNote} ` +
      "Check the value with get_system_overview, or pass `server` explicitly.",
    );
  }
  const alive = candidates.filter(c => c.alive > 0);
  if (alive.length === 1) return registry.get(alive[0].name);
  const list = candidates.map(c => `${c.name} (alive ${c.alive}, dead ${c.dead})`).join(", ");
  throw new RoutingError(
    `${label} matches objects on several Scouter servers: ${list}. Pass \`server\` to choose one` +
    (hashes.length > 1 ? ", or split obj_hashes per server." : "."),
  );
}

function parseOutput(result: ToolResult): unknown {
  const first = result.content?.[0];
  if (result.content?.length !== 1 || first?.type !== "text" || typeof first.text !== "string") return result.content;
  try {
    return JSON.parse(first.text);
  } catch {
    return first.text;
  }
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Adds `server: <name>` to a single-collector result. */
export function tagResult(name: string, result: ToolResult): ToolResult {
  const first = result.content?.[0];
  if (result.content?.length !== 1 || first?.type !== "text" || typeof first.text !== "string") return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text);
  } catch {
    return { ...result, content: [{ type: "text", text: `[server: ${name}]\n${first.text}` }] };
  }
  const tagged = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? { server: name, ...(parsed as Obj) }
    : { server: name, result: parsed };
  return { ...result, content: [{ type: "text", text: jsonStringify(tagged) }] };
}

async function runOn(entry: ServerEntry, handler: ToolHandler, args: Obj): Promise<ToolResult> {
  const result = await runWithServer(entry, () => handler(args));
  if (result?.isError) {
    const text = result.content?.map(c => (typeof c.text === "string" ? c.text : "")).join(" ").trim();
    throw new Error(text || "tool returned an error");
  }
  return result;
}

const bigintReplacer = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
const OMITTED_RE = /^\.\.\. (\d+) more items omitted$/;

/** Serialized (compact JSON) size of a value; also collects arrays that can still be shortened. */
function measure(value: unknown, arrays: Array<{ arr: unknown[]; size: number }>): number {
  if (Array.isArray(value)) {
    let size = 2 + Math.max(0, value.length - 1);
    for (const v of value) size += measure(v, arrays);
    const items = value.length - (typeof value[value.length - 1] === "string" && OMITTED_RE.test(value[value.length - 1] as string) ? 1 : 0);
    if (items > 1) arrays.push({ arr: value, size });
    return size;
  }
  if (value !== null && typeof value === "object") {
    let size = 2;
    let n = 0;
    for (const [k, v] of Object.entries(value as Obj)) {
      if (v === undefined || typeof v === "function") continue;
      size += JSON.stringify(k).length + 1 + measure(v, arrays) + (n++ > 0 ? 1 : 0);
    }
    return size;
  }
  return (JSON.stringify(value, bigintReplacer) ?? "null").length;
}

/**
 * Shortens the largest arrays (halving them, with a "... N more items omitted" marker) until the
 * compact JSON fits maxChars, so every collector keeps a share of a combined response.
 * Mutates value. Returns how many arrays were shortened.
 */
export function shrinkToFit(value: unknown, maxChars: number): number {
  let shortened = 0;
  for (;;) {
    const arrays: Array<{ arr: unknown[]; size: number }> = [];
    if (measure(value, arrays) <= maxChars || arrays.length === 0) return shortened;
    const { arr } = arrays.reduce((a, b) => (b.size > a.size ? b : a));
    const last = arr[arr.length - 1];
    const marker = typeof last === "string" ? OMITTED_RE.exec(last) : null;
    const prevOmitted = marker ? Number(marker[1]) : 0;
    const items = arr.length - (marker ? 1 : 0);
    const keep = Math.max(1, Math.floor(items / 2));
    arr.splice(keep, arr.length - keep, `... ${prevOmitted + items - keep} more items omitted`);
    shortened++;
  }
}

/**
 * Runs the tool on every collector; one collector failing becomes a warning.
 * Each collector's output is kept whole, then the combined output is fitted to the response limit.
 */
export async function fanOut(registry: ServerRegistry, handler: ToolHandler, args: Obj): Promise<ToolResult> {
  const names = registry.names();
  const settled = await Promise.allSettled(
    names.map(n => withoutTruncation(() => runOn(registry.get(n), handler, args))),
  );
  const byServer: Obj = {};
  const warnings: string[] = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") byServer[names[i]] = parseOutput(r.value);
    else warnings.push(`[server ${names[i]}] ${errorMessage(r.reason)}`);
  });
  if (Object.keys(byServer).length === 0) {
    throw new Error(`All Scouter servers failed: ${warnings.join("; ")}`);
  }
  const output: Obj = { servers: names, byServer };
  if (warnings.length > 0) output.warnings = warnings;
  const shortened = shrinkToFit(output, MAX_RESPONSE_CHARS - 300);
  if (shortened > 0) {
    output.note = `Combined output exceeded ${MAX_RESPONSE_CHARS} chars, so ${shortened} large lists were shortened. ` +
      "Pass `server` (or obj_type / obj_hash) to get one server's full result.";
  }
  // Compact JSON: several collectors' results share one response limit.
  const text = JSON.stringify(output, bigintReplacer);
  return { content: [{ type: "text", text: text.length <= MAX_RESPONSE_CHARS ? text : jsonStringify(output) }] };
}

/** Runs the tool on every collector and returns the first result (configured order) that holds data. */
export async function firstHit(registry: ServerRegistry, route: ToolRoute, handler: ToolHandler, args: Obj): Promise<ToolResult> {
  const names = registry.names();
  const settled = await Promise.allSettled(names.map(n => runOn(registry.get(n), handler, args)));
  const ok: Array<{ name: string; result: ToolResult; output: unknown }> = [];
  const warnings: string[] = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") ok.push({ name: names[i], result: r.value, output: parseOutput(r.value) });
    else warnings.push(`[server ${names[i]}] ${errorMessage(r.reason)}`);
  });
  if (ok.length === 0) throw new Error(`All Scouter servers failed: ${warnings.join("; ")}`);

  const hit = route.hit ?? (() => true);
  const found = ok.find(o => hit(o.output));
  if (found) return tagResult(found.name, found.result);

  let best = ok[0];
  if (route.score) {
    for (const o of ok) if (route.score(o.output) > route.score(best.output)) best = o;
  }
  const tagged = tagResult(best.name, best.result);
  const text = tagged.content[0]?.text;
  if (typeof text === "string") {
    try {
      const parsed = JSON.parse(text) as Obj;
      parsed.notFoundOnServers = ok.map(o => o.name);
      if (warnings.length > 0) parsed.serverWarnings = warnings;
      return { ...tagged, content: [{ type: "text", text: jsonStringify(parsed) }] };
    } catch {
      // Non-JSON output: return as is.
    }
  }
  return tagged;
}

/** Routes one tool call to one or more collectors. */
export async function routeCall(
  registry: ServerRegistry, toolName: string, rawArgs: Obj, handler: ToolHandler,
): Promise<ToolResult> {
  const { server, ...args } = rawArgs;

  if (typeof server === "string" && server !== "") {
    return tagResult(server, await runOn(registry.get(server), handler, args));
  }

  const target = await resolveTargetServer(registry, args);
  if (target) return tagResult(target.name, await runOn(target, handler, args));

  const names = registry.names();
  if (names.length === 1) return tagResult(names[0], await runOn(registry.first(), handler, args));

  const route = TOOL_ROUTES[toolName] ?? REQUIRE;
  const fallback = typeof route.fallback === "function" ? route.fallback(args) : route.fallback;
  if (fallback === "fanout") return fanOut(registry, handler, args);
  if (fallback === "first") return firstHit(registry, route, handler, args);
  throw new RoutingError(
    `${toolName} needs a target collector: pass \`server\` (one of: ${names.join(", ")})` +
    " or an obj_hash / obj_type that identifies it.",
  );
}

function serverParam(registry: ServerRegistry) {
  const names = registry.names() as [string, ...string[]];
  return z.enum(names).optional().describe(
    `Scouter server (collector) to query: ${names.join(", ")}. ` +
    "If omitted, the server is chosen from obj_hash/obj_hashes/obj_type; otherwise overview tools query all servers " +
    "and txid/hash lookups return the first server that has the data.",
  );
}

/**
 * Wraps an McpServer so every tool registered through it gets an optional `server` argument
 * and routes its calls across the configured collectors.
 */
export function withRouting(server: McpServer, registry: ServerRegistry): McpServer {
  const param = serverParam(registry);
  const registerTool = (name: string, config: Obj, handler: (args: Obj, extra: unknown) => Promise<ToolResult>) => {
    const inputSchema = { ...asObj(config.inputSchema), server: param };
    const routed = (args: Obj, extra: unknown) => routeCall(registry, name, args, a => handler(a, extra));
    return (server.registerTool as unknown as (...a: unknown[]) => unknown).call(server, name, { ...config, inputSchema }, routed);
  };
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "registerTool") return registerTool;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
