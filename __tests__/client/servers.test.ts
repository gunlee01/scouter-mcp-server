import { describe, it, expect, vi } from "vitest";
import {
  parseServerConfigs, createClientFor, ServerEntry, ServerRegistry, runWithServer, activeServer, DEFAULT_SERVER_NAME,
} from "../../client/servers.js";
import { TcpClient } from "../../client/tcp.js";
import { HttpClient } from "../../client/http.js";
import { client, discoverObjTypes } from "../../client/index.js";
import type { ScouterClient, ScouterObject } from "../../client/interface.js";

function obj(objHash: number, objType: string, alive = true): ScouterObject {
  return { objHash, objType, objFamily: objType, objName: `/${objType}/${objHash}`, address: "10.0.0.1", alive };
}

function fakeClient(objects: ScouterObject[]): ScouterClient {
  return { getObjects: vi.fn().mockResolvedValue(objects) } as unknown as ScouterClient;
}

describe("parseServerConfigs", () => {
  it("keeps the legacy TCP env as one server named default", () => {
    const parsed = parseServerConfigs({ SCOUTER_TCP_HOST: "scouter.local", SCOUTER_TCP_PORT: "6120", SCOUTER_API_ID: "admin", SCOUTER_API_PASSWORD: "pw" });
    expect(parsed.multi).toBe(false);
    expect(parsed.servers).toEqual([
      { name: DEFAULT_SERVER_NAME, protocol: "tcp", host: "scouter.local", port: 6120, apiId: "admin", apiPassword: "pw" },
    ]);
  });

  it("defaults the legacy TCP port to 6100", () => {
    expect(parseServerConfigs({ SCOUTER_TCP_HOST: "h" }).servers[0].port).toBe(6100);
  });

  it("keeps the legacy HTTP env and its default URL", () => {
    expect(parseServerConfigs({ SCOUTER_API_URL: "http://web:6180" }).servers[0]).toMatchObject({ name: "default", protocol: "http", apiUrl: "http://web:6180" });
    expect(parseServerConfigs({}).servers[0]).toMatchObject({ protocol: "http", apiUrl: "http://localhost:6180" });
    expect(parseServerConfigs({}).multi).toBe(false);
  });

  it("prefers TCP over HTTP in legacy mode, as before", () => {
    expect(parseServerConfigs({ SCOUTER_TCP_HOST: "h", SCOUTER_API_URL: "http://web:6180" }).servers[0].protocol).toBe("tcp");
  });

  it("parses SCOUTER_SERVERS with TCP and HTTP entries in order", () => {
    const parsed = parseServerConfigs({
      SCOUTER_SERVERS: " sp=host:6110, data=host:6120 ,web=https://web.example:6180/ ",
      SCOUTER_API_ID: "admin", SCOUTER_API_PASSWORD: "pw",
    });
    expect(parsed.multi).toBe(true);
    expect(parsed.servers.map(s => s.name)).toEqual(["sp", "data", "web"]);
    expect(parsed.servers[0]).toEqual({ name: "sp", protocol: "tcp", host: "host", port: 6110, apiId: "admin", apiPassword: "pw" });
    expect(parsed.servers[2]).toMatchObject({ protocol: "http", apiUrl: "https://web.example:6180" });
  });

  it("ignores the legacy env when SCOUTER_SERVERS is set", () => {
    const parsed = parseServerConfigs({ SCOUTER_SERVERS: "a=h1:1", SCOUTER_TCP_HOST: "legacy" });
    expect(parsed.servers).toHaveLength(1);
    expect(parsed.servers[0].host).toBe("h1");
    expect(parsed.multi).toBe(true);
  });

  it("defaults the port to 6100 when omitted", () => {
    expect(parseServerConfigs({ SCOUTER_SERVERS: "a=h1" }).servers[0].port).toBe(6100);
  });

  it("applies per-server credential overrides", () => {
    const parsed = parseServerConfigs({
      SCOUTER_SERVERS: "sp=h:1,my-data=h:2",
      SCOUTER_API_ID: "shared", SCOUTER_API_PASSWORD: "shared-pw",
      SCOUTER_API_ID_MY_DATA: "other", SCOUTER_API_PASSWORD_MY_DATA: "other-pw",
    });
    expect(parsed.servers[0]).toMatchObject({ apiId: "shared", apiPassword: "shared-pw" });
    expect(parsed.servers[1]).toMatchObject({ apiId: "other", apiPassword: "other-pw" });
  });

  it.each([
    ["noequals", /invalid entry/],
    ["=h:1", /invalid entry/],
    ["bad name=h:1", /invalid server name/],
    ["a=", /missing address/],
    ["a=h:abc", /invalid address/],
    ["a=h:70000", /invalid address/],
    ["a=h:1,a=h:2", /duplicate server name/],
    [",,", /defines no servers/],
  ])("rejects %s", (value, error) => {
    expect(() => parseServerConfigs({ SCOUTER_SERVERS: value })).toThrow(error);
  });
});

describe("createClientFor", () => {
  it("creates a TcpClient or HttpClient per protocol", () => {
    expect(createClientFor({ name: "a", protocol: "tcp", host: "h", port: 1, apiId: "", apiPassword: "" })).toBeInstanceOf(TcpClient);
    expect(createClientFor({ name: "b", protocol: "http", apiUrl: "http://h", apiId: "", apiPassword: "" })).toBeInstanceOf(HttpClient);
  });
});

describe("ServerRegistry", () => {
  it("creates one client per server and keeps order", () => {
    const factory = vi.fn((c) => fakeClient([obj(1, c.name)]));
    const reg = ServerRegistry.fromConfigs(parseServerConfigs({ SCOUTER_SERVERS: "a=h:1,b=h:2" }), factory);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(reg.names()).toEqual(["a", "b"]);
    expect(reg.first().name).toBe("a");
    expect(reg.has("b")).toBe(true);
    expect(reg.multi).toBe(true);
    expect(reg.get("a").client).not.toBe(reg.get("b").client);
  });

  it("throws a clear error for an unknown server", () => {
    const reg = new ServerRegistry(true, [new ServerEntry("a", fakeClient([]))]);
    expect(() => reg.get("zz")).toThrow(/Unknown Scouter server 'zz'.*a/);
  });

  it("requires at least one server", () => {
    expect(() => new ServerRegistry(true, [])).toThrow();
  });
});

describe("ServerEntry object cache", () => {
  it("caches the object list per server for 30 seconds", async () => {
    vi.useFakeTimers();
    try {
      const c = fakeClient([obj(1, "tomcat")]);
      const entry = new ServerEntry("a", c);
      await entry.getCachedObjects();
      await entry.getCachedObjects();
      expect(c.getObjects).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(30_001);
      await entry.getCachedObjects();
      expect(c.getObjects).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not share the cache between servers", async () => {
    const a = new ServerEntry("a", fakeClient([obj(1, "tomcat")]));
    const b = new ServerEntry("b", fakeClient([obj(2, "batch")]));
    expect((await a.getCachedObjects())[0].objType).toBe("tomcat");
    expect((await b.getCachedObjects())[0].objType).toBe("batch");
  });
});

describe("server context", () => {
  it("routes the shared client and objType discovery to the active server", async () => {
    const a = new ServerEntry("a", fakeClient([obj(1, "tomcat"), obj(2, "dead", false)]));
    const b = new ServerEntry("b", fakeClient([obj(3, "batch")]));
    expect(activeServer()).toBeUndefined();

    const [typesA, typesB, objsB] = await Promise.all([
      runWithServer(a, () => discoverObjTypes()),
      runWithServer(b, () => discoverObjTypes()),
      runWithServer(b, async () => { await Promise.resolve(); return client.getObjects(); }),
    ]);
    expect(typesA).toEqual(["tomcat"]);
    expect(typesB).toEqual(["batch"]);
    expect(objsB.map(o => o.objHash)).toEqual([3]);
  });
});
