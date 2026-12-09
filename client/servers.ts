import { AsyncLocalStorage } from "node:async_hooks";
import { HttpClient } from "./http.js";
import { TcpClient } from "./tcp.js";
import type { ScouterClient, ScouterObject } from "./interface.js";

/** Name used for the single collector configured by the legacy env vars. */
export const DEFAULT_SERVER_NAME = "default";

const OBJECT_CACHE_TTL = 30_000;
const SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;

export interface ServerConfig {
  name: string;
  protocol: "tcp" | "http";
  host?: string;
  port?: number;
  apiUrl?: string;
  apiId: string;
  apiPassword: string;
}

export interface ParsedServers {
  servers: ServerConfig[];
  /** True when SCOUTER_SERVERS is set; enables the `server` tool argument and routing. */
  multi: boolean;
}

type Env = Record<string, string | undefined>;

function envSuffix(name: string): string {
  return name.toUpperCase().replace(/-/g, "_");
}

function parseServerEntry(entry: string, env: Env): ServerConfig {
  const eq = entry.indexOf("=");
  if (eq <= 0) throw new Error(`SCOUTER_SERVERS: invalid entry '${entry}', expected <name>=<host:port|http(s)://url>`);
  const name = entry.slice(0, eq).trim();
  const target = entry.slice(eq + 1).trim();
  if (!SERVER_NAME_RE.test(name)) throw new Error(`SCOUTER_SERVERS: invalid server name '${name}' (use letters, digits, '_' or '-')`);
  if (!target) throw new Error(`SCOUTER_SERVERS: missing address for server '${name}'`);

  // Per-server credentials: SCOUTER_API_ID_<NAME> / SCOUTER_API_PASSWORD_<NAME> override the shared ones.
  const suffix = envSuffix(name);
  const apiId = env[`SCOUTER_API_ID_${suffix}`] ?? env.SCOUTER_API_ID ?? "";
  const apiPassword = env[`SCOUTER_API_PASSWORD_${suffix}`] ?? env.SCOUTER_API_PASSWORD ?? "";

  if (/^https?:\/\//i.test(target)) {
    return { name, protocol: "http", apiUrl: target.replace(/\/+$/, ""), apiId, apiPassword };
  }
  const colon = target.lastIndexOf(":");
  const host = colon > 0 ? target.slice(0, colon) : target;
  const port = colon > 0 ? Number(target.slice(colon + 1)) : 6100;
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`SCOUTER_SERVERS: invalid address '${target}' for server '${name}'`);
  }
  return { name, protocol: "tcp", host, port, apiId, apiPassword };
}

/**
 * Reads collector settings from the environment.
 * - SCOUTER_SERVERS="sp=host:6110,data=host:6120,web=http://host:6180" defines several named collectors.
 * - Otherwise the legacy single-server env (SCOUTER_TCP_HOST/PORT or SCOUTER_API_URL) defines one
 *   collector named "default", exactly as before.
 */
export function parseServerConfigs(env: Env = process.env): ParsedServers {
  const raw = env.SCOUTER_SERVERS?.trim();
  if (raw) {
    const servers = raw.split(",").map(s => s.trim()).filter(Boolean).map(s => parseServerEntry(s, env));
    const seen = new Set<string>();
    for (const s of servers) {
      if (seen.has(s.name)) throw new Error(`SCOUTER_SERVERS: duplicate server name '${s.name}'`);
      seen.add(s.name);
    }
    if (servers.length === 0) throw new Error("SCOUTER_SERVERS is set but defines no servers");
    return { servers, multi: true };
  }

  const apiId = env.SCOUTER_API_ID || "";
  const apiPassword = env.SCOUTER_API_PASSWORD || "";
  if (env.SCOUTER_TCP_HOST) {
    return {
      servers: [{
        name: DEFAULT_SERVER_NAME, protocol: "tcp",
        host: env.SCOUTER_TCP_HOST, port: Number(env.SCOUTER_TCP_PORT || "6100"),
        apiId, apiPassword,
      }],
      multi: false,
    };
  }
  return {
    servers: [{
      name: DEFAULT_SERVER_NAME, protocol: "http",
      apiUrl: env.SCOUTER_API_URL || "http://localhost:6180",
      apiId, apiPassword,
    }],
    multi: false,
  };
}

export function createClientFor(config: ServerConfig): ScouterClient {
  if (config.protocol === "tcp") {
    return new TcpClient(config.host!, config.port!, config.apiId, config.apiPassword);
  }
  return new HttpClient(`${config.apiUrl}/scouter/v1`, config.apiId, config.apiPassword);
}

/** One collector: its client (connection and login session) and its cached object list. */
export class ServerEntry {
  private cachedObjects: ScouterObject[] | null = null;
  private cacheTimestamp = 0;

  constructor(readonly name: string, readonly client: ScouterClient) {}

  /** Object list cached for 30 seconds per collector. */
  async getCachedObjects(): Promise<ScouterObject[]> {
    if (this.cachedObjects && Date.now() - this.cacheTimestamp < OBJECT_CACHE_TTL) return this.cachedObjects;
    const objects = await this.client.getObjects();
    this.cachedObjects = objects;
    this.cacheTimestamp = Date.now();
    return objects;
  }
}

export class ServerRegistry {
  private readonly entries = new Map<string, ServerEntry>();

  constructor(
    readonly multi: boolean,
    entries: ServerEntry[],
  ) {
    if (entries.length === 0) throw new Error("At least one Scouter server is required");
    for (const e of entries) this.entries.set(e.name, e);
  }

  static fromConfigs(parsed: ParsedServers, factory: (c: ServerConfig) => ScouterClient = createClientFor): ServerRegistry {
    return new ServerRegistry(parsed.multi, parsed.servers.map(c => new ServerEntry(c.name, factory(c))));
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  get(name: string): ServerEntry {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`Unknown Scouter server '${name}'. Configured servers: ${this.names().join(", ")}`);
    return entry;
  }

  /** The first configured server; used when no server context is active. */
  first(): ServerEntry {
    return this.entries.values().next().value!;
  }
}

let defaultRegistry: ServerRegistry | null = null;

/** The registry built from the process environment (created on first use). */
export function getRegistry(): ServerRegistry {
  if (!defaultRegistry) defaultRegistry = ServerRegistry.fromConfigs(parseServerConfigs());
  return defaultRegistry;
}

const serverContext = new AsyncLocalStorage<ServerEntry>();

/** Runs fn with `entry` as the active collector: `client` and the objType cache resolve to it. */
export function runWithServer<T>(entry: ServerEntry, fn: () => T): T {
  return serverContext.run(entry, fn);
}

export function activeServer(): ServerEntry | undefined {
  return serverContext.getStore();
}
