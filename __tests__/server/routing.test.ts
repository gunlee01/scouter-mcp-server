import { describe, it, expect, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ServerEntry, ServerRegistry } from "../../client/servers.js";
import { client, discoverObjTypes } from "../../client/index.js";
import type { ScouterClient, ScouterObject } from "../../client/interface.js";
import { routeCall, resolveTargetServer, withRouting, tagResult, RoutingError, TOOL_ROUTES, shrinkToFit } from "../../server/routing.js";
import { jsonStringify, MAX_RESPONSE_CHARS } from "../../client/index.js";
import { registerAllTools } from "../../tools/index.js";

function obj(objHash: number, objType: string, alive = true): ScouterObject {
  return { objHash, objType, objFamily: objType, objName: `/${objType}/${objHash}`, address: "10.0.0.1", alive };
}

function fakeClient(objects: ScouterObject[] | Error, extra: Record<string, unknown> = {}): ScouterClient {
  const getObjects = objects instanceof Error ? vi.fn().mockRejectedValue(objects) : vi.fn().mockResolvedValue(objects);
  return { getObjects, ...extra } as unknown as ScouterClient;
}

/** sp: ZEZAL-API (alive), shared-type (dead); data: ZETTA (alive), shared-type (dead); world: zws, shared-alive */
function makeRegistry(overrides: Partial<Record<"sp" | "data" | "world", ScouterClient>> = {}): ServerRegistry {
  return new ServerRegistry(true, [
    new ServerEntry("sp", overrides.sp ?? fakeClient([obj(11, "ZEZAL-API"), obj(12, "shared-type", false), obj(13, "both-alive")])),
    new ServerEntry("data", overrides.data ?? fakeClient([obj(21, "ZETTA"), obj(22, "shared-type", false), obj(23, "both-alive")])),
    new ServerEntry("world", overrides.world ?? fakeClient([obj(31, "zws"), obj(32, "shared-type")])),
  ]);
}

const text = (o: unknown) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
const parse = (r: { content: Array<{ text?: string }> }) => JSON.parse(r.content[0].text!);

/** A handler that reports which server's client served it, via the shared `client` proxy. */
async function whoAmI(args: Record<string, unknown>) {
  const objects = await client.getObjects();
  return text({ firstHash: objects[0]?.objHash, args });
}

describe("resolveTargetServer", () => {
  it("returns undefined when the call names no object", async () => {
    expect(await resolveTargetServer(makeRegistry(), { counter: "TPS" })).toBeUndefined();
  });

  it("finds the single server that has the obj_type", async () => {
    expect((await resolveTargetServer(makeRegistry(), { obj_type: "ZEZAL-API" }))!.name).toBe("sp");
    expect((await resolveTargetServer(makeRegistry(), { obj_type: "ZETTA" }))!.name).toBe("data");
  });

  it("finds the server by obj_hash and obj_hashes, ahead of obj_type", async () => {
    expect((await resolveTargetServer(makeRegistry(), { obj_hash: 31 }))!.name).toBe("world");
    expect((await resolveTargetServer(makeRegistry(), { obj_hashes: "21, 22" }))!.name).toBe("data");
    expect((await resolveTargetServer(makeRegistry(), { obj_hashes: "21", obj_type: "ZEZAL-API" }))!.name).toBe("data");
  });

  it("prefers the server with alive objects when several match", async () => {
    expect((await resolveTargetServer(makeRegistry(), { obj_type: "shared-type" }))!.name).toBe("world");
  });

  it("reports ambiguity with the candidates", async () => {
    await expect(resolveTargetServer(makeRegistry(), { obj_type: "both-alive" }))
      .rejects.toThrow(/several Scouter servers: sp \(alive 1, dead 0\), data \(alive 1, dead 0\)/);
    await expect(resolveTargetServer(makeRegistry(), { obj_hashes: "11,21" }))
      .rejects.toThrow(/split obj_hashes per server/);
  });

  it("reports a missing object with the servers checked and the ones that failed", async () => {
    const reg = makeRegistry({ world: fakeClient(new Error("connect ECONNREFUSED")) });
    const err = await resolveTargetServer(reg, { obj_type: "nope" }).catch(e => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(err.message).toMatch(/obj_type 'nope' was not found on any Scouter server \(checked: sp, data, world\)/);
    expect(err.message).toMatch(/Could not list objects on: world \(connect ECONNREFUSED\)/);
  });

  it("still routes when an unrelated server is down", async () => {
    const reg = makeRegistry({ world: fakeClient(new Error("down")) });
    expect((await resolveTargetServer(reg, { obj_type: "ZETTA" }))!.name).toBe("data");
  });
});

describe("routeCall", () => {
  it("honours an explicit server and strips the argument", async () => {
    const out = parse(await routeCall(makeRegistry(), "get_counter_trend", { server: "world", obj_type: "ZEZAL-API" }, whoAmI));
    expect(out.server).toBe("world");
    expect(out.firstHash).toBe(31);
    expect(out.args).toEqual({ obj_type: "ZEZAL-API" });
  });

  it("rejects an unknown explicit server", async () => {
    await expect(routeCall(makeRegistry(), "get_counter_trend", { server: "nope" }, whoAmI)).rejects.toThrow(/Unknown Scouter server 'nope'/);
  });

  it("routes by obj_type and tags the result", async () => {
    const out = parse(await routeCall(makeRegistry(), "get_counter_trend", { counter: "TPS", obj_type: "ZEZAL-API" }, whoAmI));
    expect(out).toMatchObject({ server: "sp", firstHash: 11 });
  });

  it("runs objType discovery against the routed server only", async () => {
    const handler = async () => text({ types: await discoverObjTypes() });
    const out = parse(await routeCall(makeRegistry(), "get_system_overview", { obj_hash: 21 }, handler));
    expect(out).toEqual({ server: "data", types: ["ZETTA", "both-alive"] });
  });

  it("fans out overview tools and tags each result by server", async () => {
    const out = parse(await routeCall(makeRegistry(), "get_system_overview", {}, whoAmI));
    expect(out.servers).toEqual(["sp", "data", "world"]);
    expect(out.byServer.sp.firstHash).toBe(11);
    expect(out.byServer.data.firstHash).toBe(21);
    expect(out.byServer.world.firstHash).toBe(31);
    expect(out.warnings).toBeUndefined();
  });

  it("turns one failing server into a warning during fan-out", async () => {
    const reg = makeRegistry({ data: fakeClient(new Error("connect timeout")) });
    const out = parse(await routeCall(reg, "get_alert_summary", {}, whoAmI));
    expect(Object.keys(out.byServer)).toEqual(["sp", "world"]);
    expect(out.warnings).toEqual(["[server data] connect timeout"]);
  });

  it("treats an isError result as a failed server during fan-out", async () => {
    const handler = async () => {
      const objects = await client.getObjects();
      if (objects[0].objHash === 11) return { content: [{ type: "text", text: "boom" }], isError: true };
      return text({ ok: true });
    };
    const out = parse(await routeCall(makeRegistry(), "get_server_info", {}, handler));
    expect(out.warnings).toEqual(["[server sp] boom"]);
    expect(Object.keys(out.byServer)).toEqual(["data", "world"]);
  });

  it("fails when every server fails", async () => {
    const down = () => fakeClient(new Error("down"));
    const reg = makeRegistry({ sp: down(), data: down(), world: down() });
    await expect(routeCall(reg, "get_system_overview", {}, whoAmI)).rejects.toThrow(/All Scouter servers failed/);
  });

  it("returns the first server that has the transaction", async () => {
    const handler = async () => {
      const objects = await client.getObjects();
      return text({ transaction: objects[0].objHash === 21 ? { txid: "t1" } : null, profile: { totalSteps: 0 } });
    };
    const out = parse(await routeCall(makeRegistry(), "get_transaction_detail", { txid: "t1" }, handler));
    expect(out.server).toBe("data");
    expect(out.transaction).toEqual({ txid: "t1" });
  });

  it("returns the first server's result with a note when nobody has the transaction", async () => {
    const handler = async () => text({ transaction: null, profile: { totalSteps: 0 } });
    const out = parse(await routeCall(makeRegistry(), "get_transaction_detail", { txid: "t1" }, handler));
    expect(out.server).toBe("sp");
    expect(out.notFoundOnServers).toEqual(["sp", "data", "world"]);
  });

  it("picks the best partial lookup_text result when no server resolves everything", async () => {
    const handler = async () => {
      const objects = await client.getObjects();
      const resolvedCount = objects[0].objHash === 31 ? 2 : objects[0].objHash === 21 ? 1 : 0;
      return text({ resolvedCount, unresolvedHashes: [9] });
    };
    const out = parse(await routeCall(makeRegistry(), "lookup_text", { type: "service", hashes: "1,2,9" }, handler));
    expect(out.server).toBe("world");
    expect(out.resolvedCount).toBe(2);
  });

  it("requires a server for write tools and realtime cursors", async () => {
    await expect(routeCall(makeRegistry(), "manage_kv_store", { action: "get" }, whoAmI))
      .rejects.toThrow(/manage_kv_store needs a target collector: pass `server` \(one of: sp, data, world\)/);
    await expect(routeCall(makeRegistry(), "get_realtime_xlogs", { xlog_loop: 3, xlog_index: 10 }, whoAmI))
      .rejects.toThrow(RoutingError);
    const first = parse(await routeCall(makeRegistry(), "get_realtime_xlogs", { xlog_loop: 0, xlog_index: 0 }, whoAmI));
    expect(first.servers).toEqual(["sp", "data", "world"]);
  });

  it("routes write tools by obj_hash", async () => {
    const out = parse(await routeCall(makeRegistry(), "control_thread", { obj_hash: 11, thread_id: 1 }, whoAmI));
    expect(out.server).toBe("sp");
  });

  it("uses the only server when just one is configured", async () => {
    const reg = new ServerRegistry(true, [new ServerEntry("only", fakeClient([obj(1, "t")]))]);
    const out = parse(await routeCall(reg, "manage_kv_store", {}, whoAmI));
    expect(out.server).toBe("only");
  });

  it("selects the fallback for get_raw_xlog by mode", () => {
    const fb = TOOL_ROUTES.get_raw_xlog.fallback as (a: Record<string, unknown>) => string;
    expect(fb({ mode: "single" })).toBe("first");
    expect(fb({ mode: "gxid" })).toBe("first");
    expect(fb({ mode: "search" })).toBe("fanout");
    expect(fb({ mode: "realtime", xlog_loop: 0, xlog_index: 0 })).toBe("fanout");
    expect(fb({ mode: "realtime", xlog_loop: 1 })).toBe("require");
  });
});

describe("shrinkToFit", () => {
  it("leaves small values untouched", () => {
    const v = { a: [1, 2, 3] };
    expect(shrinkToFit(v, 1000)).toBe(0);
    expect(v).toEqual({ a: [1, 2, 3] });
  });

  it("halves the largest array first and keeps a cumulative omitted marker", () => {
    const v = { small: [1, 2], big: Array.from({ length: 100 }, (_, i) => `item-${i}`) };
    const n = shrinkToFit(v, 300);
    expect(n).toBeGreaterThan(1);
    expect(JSON.stringify(v).length).toBeLessThanOrEqual(300);
    expect(v.small).toEqual([1, 2]);
    const last = v.big[v.big.length - 1];
    expect(last).toMatch(/^\.\.\. \d+ more items omitted$/);
    expect(Number(/(\d+)/.exec(last)![1]) + v.big.length - 1).toBe(100);
  });

  it("stops when nothing can be shortened", () => {
    const v = { s: "x".repeat(500) };
    expect(shrinkToFit(v, 100)).toBe(0);
  });
});

describe("fan-out size limit", () => {
  it("keeps every server in a combined output that would exceed the limit", async () => {
    // Each server returns ~60k chars, so three together exceed the 80k limit.
    const handler = async () => {
      const objects = await client.getObjects();
      const rows = Array.from({ length: 1500 }, (_, i) => ({ objName: `/pod-${i}`, objHash: objects[0].objHash }));
      return { content: [{ type: "text", text: jsonStringify({ aliveCount: rows.length, alive: rows }) }] };
    };
    const result = await routeCall(makeRegistry(), "get_system_overview", {}, handler);
    const textOut = result.content[0].text!;
    expect(textOut.length).toBeLessThanOrEqual(MAX_RESPONSE_CHARS);
    const out = JSON.parse(textOut);
    for (const s of ["sp", "data", "world"]) {
      expect(out.byServer[s].aliveCount).toBe(1500);
      expect(out.byServer[s].alive.length).toBeGreaterThan(10);
    }
    expect(out.note).toMatch(/large lists were shortened/);
  });
});

describe("tagResult", () => {
  it("prefixes non-JSON text and wraps non-object JSON", () => {
    expect(tagResult("sp", { content: [{ type: "text", text: "Error: x" }] }).content[0].text).toBe("[server: sp]\nError: x");
    expect(JSON.parse(tagResult("sp", text([1, 2])).content[0].text!)).toEqual({ server: "sp", result: [1, 2] });
  });
});

describe("registration", () => {
  type Reg = { name: string; config: { inputSchema?: Record<string, unknown> }; cb: Function };
  function mockServer() {
    const regs: Reg[] = [];
    const server = {
      registerTool: vi.fn((name: string, config: Reg["config"], cb: Function) => { regs.push({ name, config, cb }); return {}; }),
      other: () => "passthrough",
    } as unknown as McpServer;
    return { server, regs };
  }

  it("leaves tool schemas unchanged in single-server mode", () => {
    const { server, regs } = mockServer();
    registerAllTools(server, new ServerRegistry(false, [new ServerEntry("default", fakeClient([]))]));
    expect(regs).toHaveLength(25);
    for (const r of regs) expect(r.config.inputSchema).not.toHaveProperty("server");
  });

  it("adds an optional enum `server` argument to every tool in multi-server mode", () => {
    const { server, regs } = mockServer();
    registerAllTools(server, makeRegistry());
    expect(regs).toHaveLength(25);
    for (const r of regs) {
      expect(r.config.inputSchema, r.name).toHaveProperty("server");
      expect(TOOL_ROUTES[r.name], `${r.name} has a route`).toBeDefined();
    }
    const schema = regs[0].config.inputSchema!.server as { safeParse: (v: unknown) => { success: boolean } };
    expect(schema.safeParse("sp").success).toBe(true);
    expect(schema.safeParse(undefined).success).toBe(true);
    expect(schema.safeParse("nope").success).toBe(false);
  });

  it("gives every write tool a route that never fans out", () => {
    for (const name of ["set_configure", "set_alert_scripting", "manage_kv_store", "manage_shortener", "control_thread", "remove_inactive_objects"]) {
      expect(TOOL_ROUTES[name].fallback).toBe("require");
    }
  });

  it("passes other McpServer members through and routes wrapped handlers", async () => {
    const { server, regs } = mockServer();
    const wrapped = withRouting(server, makeRegistry()) as unknown as { other: () => string; registerTool: Function };
    expect(wrapped.other()).toBe("passthrough");
    const original = vi.fn(async (_args: Record<string, unknown>, extra: unknown) => text({ extra }));
    wrapped.registerTool("get_counter_trend", { inputSchema: {} }, original);
    const out = parse(await regs[0].cb({ obj_type: "ZETTA", server: undefined }, "EXTRA"));
    expect(out).toEqual({ server: "data", extra: "EXTRA" });
    expect(original.mock.calls[0][0]).toEqual({ obj_type: "ZETTA" });
  });
});
