# Scouter MCP Server

[![npm provenance](https://img.shields.io/badge/npm-provenance-brightgreen?logo=npm)](https://www.npmjs.com/package/scouter-mcp-server)

[한국어](./README.ko.md)

An MCP (Model Context Protocol) server that connects AI agents to [Scouter APM](https://github.com/scouter-project/scouter), enabling natural-language queries against real-time application performance data.

Ask your AI assistant things like *"What's the slowest SQL in the last hour?"* or *"Why is TPS dropping?"* and get answers grounded in live monitoring data.

## Features

- **32 tools** covering the full Scouter API surface
- **Dual protocol** — connects via HTTP (REST API) or TCP (binary protocol)
- **Automatic hash resolution** — SQL queries, service names, and error messages are decoded from Scouter's internal hash IDs to human-readable text
- **Executable SQL** — transaction profiles include SQL with bind parameters substituted, ready for `EXPLAIN ANALYZE`
- **Zero external dependencies** — only `@modelcontextprotocol/sdk` and `zod`

## Quick Start

### Using npx (no install needed)

```bash
npx scouter-mcp-server
```

### Or install from source

```bash
cd scouter.mcp
npm install
npm run build
```

### Configure

Set environment variables to point at your Scouter collector:

| Variable | Description | Default |
|----------|-------------|---------|
| `SCOUTER_API_URL` | Scouter webapp REST API base URL | `http://localhost:6180` |
| `SCOUTER_API_ID` | API login ID | |
| `SCOUTER_API_PASSWORD` | API login password | |
| `SCOUTER_TCP_HOST` | TCP direct connection host | |
| `SCOUTER_TCP_PORT` | TCP direct connection port | `6100` |
| `SCOUTER_SERVERS` | Several named collectors, e.g. `sp=host:6110,data=host:6120` (see [Multiple collectors](#multiple-collectors)). Overrides the single-server variables. | |
| `SCOUTER_ENABLE_WRITE` | Set to `true` to enable write tools | *(disabled)* |
| `SCOUTER_MASK_PII` | Set to `false` to disable PII masking in responses (IP, login, userAgent, SQL params) | `true` |

**HTTP mode** (recommended) — set `SCOUTER_API_URL`. Supports all 32 tools (write tools require `SCOUTER_ENABLE_WRITE=true`).
**TCP mode** — set `SCOUTER_TCP_HOST`. Lightweight, no webapp needed, but some admin tools are unavailable.

> **Note:** By default, only read-only tools (25) are registered. To enable write tools (`set_configure`, `set_alert_scripting`, `manage_kv_store`, `manage_shortener`, `control_thread`, `remove_inactive_objects`), set `SCOUTER_ENABLE_WRITE=true`.

### 3. Add to your MCP client

**Claude Desktop** (`claude_desktop_config.json`):

HTTP mode:

```json
{
  "mcpServers": {
    "scouter": {
      "command": "npx",
      "args": ["-y", "scouter-mcp-server"],
      "env": {
        "SCOUTER_API_URL": "http://your-scouter-server:6180",
        "SCOUTER_API_ID": "admin",
        "SCOUTER_API_PASSWORD": "your-password"
      }
    }
  }
}
```

TCP mode:

```json
{
  "mcpServers": {
    "scouter": {
      "command": "npx",
      "args": ["-y", "scouter-mcp-server"],
      "env": {
        "SCOUTER_TCP_HOST": "your-scouter-server",
        "SCOUTER_TCP_PORT": "6100",
        "SCOUTER_API_ID": "admin",
        "SCOUTER_API_PASSWORD": "your-password"
      }
    }
  }
}
```

**Claude Code** (use `-s user` to register globally across all projects):

```bash
# HTTP mode
claude mcp add scouter -s user \
  -e SCOUTER_API_URL=http://your-scouter-server:6180 \
  -e SCOUTER_API_ID=admin \
  -e SCOUTER_API_PASSWORD=your-password \
  -- npx -y scouter-mcp-server

# TCP mode
claude mcp add scouter -s user \
  -e SCOUTER_TCP_HOST=your-scouter-server \
  -e SCOUTER_TCP_PORT=6100 \
  -e SCOUTER_API_ID=admin \
  -e SCOUTER_API_PASSWORD=your-password \
  -- npx -y scouter-mcp-server
```

To update the configuration later, edit `~/.claude.json` directly or remove and re-add:

```bash
claude mcp remove scouter -s user
claude mcp add scouter -s user \
  -e SCOUTER_TCP_HOST=new-host \
  -e SCOUTER_TCP_PORT=6100 \
  -e SCOUTER_API_ID=admin \
  -e SCOUTER_API_PASSWORD=your-password \
  -- npx -y scouter-mcp-server
```

### Multiple collectors

One server process can query several Scouter collectors. Set `SCOUTER_SERVERS` to a comma-separated list of `<name>=<address>` entries; the address is `host:port` for TCP or an `http(s)://` webapp URL for HTTP, and both can be mixed:

```bash
claude mcp add scouter -s user \
  -e SCOUTER_SERVERS="sp=scouter.example.com:6110,data=scouter.example.com:6120,world=scouter.example.com:6100" \
  -e SCOUTER_API_ID=admin \
  -e SCOUTER_API_PASSWORD=your-password \
  -- npx -y scouter-mcp-server
```

- All servers use `SCOUTER_API_ID` / `SCOUTER_API_PASSWORD`. To override them for one server, set `SCOUTER_API_ID_<NAME>` / `SCOUTER_API_PASSWORD_<NAME>` (name upper-cased, `-` as `_`, e.g. `SCOUTER_API_ID_DATA`).
- When `SCOUTER_SERVERS` is set, `SCOUTER_TCP_HOST`, `SCOUTER_TCP_PORT` and `SCOUTER_API_URL` are ignored. When it is not set, the server behaves exactly as before (one collector, no `server` argument).
- Each server keeps its own connection, login session, text cache and object list cache (30 s).

Every tool then takes an optional `server` argument (one of the configured names). Without it, a call is routed as follows:

| Call | Routing |
|------|---------|
| Names an object (`obj_hash`, `obj_hashes`, or `obj_type`) | Goes to the server whose object list has it. If several servers have it, the one with alive objects wins; if still ambiguous or not found, the call fails with the candidates. |
| Overview / summary tools without an object (`get_system_overview`, `diagnose_performance`, `get_counter_trend`, `list_active_services`, `search_transactions`, `get_*_summary`, `get_sql_analysis`, `get_interaction_counters`, `get_visitor_stats`, `get_alert_scripting`, `get_configure`, `get_server_info`, `get_host_info`, `get_distributed_trace`, `get_raw_xlog` search) | Runs on every server and returns `{ servers, byServer: { <name>: <result> }, warnings }`. A failing server becomes a warning. If the combined output exceeds the response limit, the largest lists are shortened and a `note` says so. |
| txid / hash lookups (`get_transaction_detail`, `get_raw_profile`, `get_raw_xlog` single/gxid, `lookup_text`) | Runs on every server and returns the first result, in configured order, that holds data, tagged with `server`. If none has it, returns the first server's result with `notFoundOnServers`. |
| Realtime polling with non-zero `xlog_loop`/`xlog_index`, and write tools without an object | Requires `server`. Write tools never fan out. |

Single-server results carry a `server` field naming the server that answered.

## Tools

### Performance Investigation

| Tool | Description |
|------|-------------|
| `get_system_overview` | Real-time snapshot — TPS, response time, CPU, heap, active services, alerts |
| `diagnose_performance` | Automated multi-step diagnosis with severity-ranked findings |
| `get_counter_trend` | Historical counter values (TPS, ElapsedTime, CPU, etc.) over time |
| `search_transactions` | Find slow/error transactions by time range, service, IP, login, object type, with a minimum elapsed filter |
| `get_transaction_detail` | Full transaction profile with **executable SQL** and API call traces |
| `list_active_services` | Currently running requests with thread state |

### SQL & Database

| Tool | Description |
|------|-------------|
| `get_sql_analysis` | SQL performance ranking — count, elapsed, errors, % of total |
| `lookup_text` | Resolve hash IDs to SQL/service/error text |

### Error & Alert Analysis

| Tool | Description |
|------|-------------|
| `get_error_summary` | Errors ranked by frequency with per-service error rates |
| `get_alert_summary` | Alert statistics within a time range |
| `get_alert_scripting` | Read alert rule scripts |
| `set_alert_scripting` | Create/update alert rules (HTTP only) |

### Service & Traffic

| Tool | Description |
|------|-------------|
| `get_service_summary` | Service-level stats with external API call breakdown |
| `get_ip_summary` | Request distribution by client IP |
| `get_user_agent_summary` | Request distribution by browser/user-agent |
| `get_visitor_stats` | Unique visitor counts (realtime, daily, hourly) |
| `get_interaction_counters` | Service-to-service call relationships |

### Infrastructure

| Tool | Description |
|------|-------------|
| `get_thread_dump` | Thread dump with stack traces |
| `get_host_info` | Host-level top processes and disk usage |
| `get_agent_info` | Agent runtime info (threads, env, sockets) |
| `get_server_info` | Collector server metadata and counter model |

### Distributed Tracing

| Tool | Description |
|------|-------------|
| `get_distributed_trace` | Trace a transaction across services via GXID |
| `get_realtime_xlogs` | Real-time transaction stream |
| `get_raw_xlog` | Raw XLog data (5 query modes) |
| `get_raw_profile` | Raw profile steps with hash IDs |

### Configuration & Management

| Tool | Description |
|------|-------------|
| `get_configure` | Read server/agent configuration |
| `set_configure` | Modify configuration (HTTP only) |
| `control_thread` | Suspend/resume/interrupt threads |
| `manage_kv_store` | Global, namespaced, and private key-value store |
| `manage_shortener` | URL shortener service |
| `remove_inactive_objects` | Clean up dead agents (HTTP only) |

## Architecture

```
┌─────────────────────────────┐
│  AI Agent (Claude, etc.)    │
│  "Why is the app slow?"     │
└──────────┬──────────────────┘
           │ MCP (stdio)
┌──────────▼──────────────────┐
│  Scouter MCP Server         │
│  ┌────────────────────────┐ │
│  │ Tool Hub (31 tools)    │ │
│  │ Hash Resolution Engine │ │
│  │ SQL Param Binding      │ │
│  └────────────────────────┘ │
└──────────┬──────────────────┘
           │ HTTP REST or TCP Binary
┌──────────▼──────────────────┐
│  Scouter Collector Server   │
│  + Webapp (REST API)        │
└──────────┬──────────────────┘
           │
    ┌──────▼──────┐
    │ Java Agents │
    │ Host Agents │
    └─────────────┘
```

### Project Structure

```
scouter.mcp/
├── index.ts                 # Entry point — stdio transport + SIGINT handler
├── server/
│   ├── index.ts             # createServer() factory → { server, cleanup }
│   └── routing.ts           # Multi-collector routing (`server` argument, fan-out, first hit)
├── tools/
│   ├── index.ts             # registerAllTools() hub — explicit imports of all tools
│   ├── shared-utils.ts      # Hash resolution, SQL param binding
│   └── ... (31 tool files)
├── client/
│   ├── index.ts             # Client facade — exports client, jsonStringify, catchWarn
│   ├── interface.ts         # ScouterClient interface + types
│   ├── servers.ts           # Collector config (SCOUTER_SERVERS) and per-server registry
│   ├── http.ts              # HTTP/REST implementation
│   └── tcp.ts               # TCP binary protocol implementation
├── protocol/
│   ├── tcp-connection.ts    # TCP connection with handshake/auth
│   ├── packs.ts             # Scouter binary pack definitions
│   ├── values.ts            # Value type serialization
│   ├── data-input.ts        # Binary deserialization
│   ├── data-output.ts       # Binary serialization
│   └── constants.ts         # Protocol constants
├── time-utils.ts            # Time parsing utilities
├── __tests__/               # Vitest test suites
├── vitest.config.ts         # Test config (v8 coverage)
├── tsconfig.json            # NodeNext modules
└── package.json
```

## Development

```bash
npm run dev          # Watch mode (tsc --watch)
npm test             # Run tests
npm run test:coverage  # Coverage report
npm run build        # Production build
```

### Adding a New Tool

1. Create `tools/my-tool.ts` exporting `register(server: McpServer)` with `server.registerTool()`
2. Add `import { register as registerMyTool } from "./my-tool.js"` to `tools/index.ts`
3. Call `registerMyTool(server)` inside `registerAllTools()`
4. Use `shared-utils.ts` for hash resolution and SQL binding

## Protocol Details

### HTTP Mode

Connects to Scouter's webapp REST API (`/scouter/v1/*`). Supports all 32 tools including write operations (configuration, alert scripting, thread control).

Authentication: username/password login with bearer token auto-refresh on 401.

### TCP Mode

Connects directly to the Scouter collector using the binary protocol (port 6100). Handshake uses NetCafe magic number (`0xCAFE2001`), login with SHA-256 hashed password.

Supports read-only tools. Write operations (config, alerts, KV store, URL shortener) throw `UnsupportedOperationError`.

Text hash resolution uses `GET_TEXT_100` command with per-date caching.

## Requirements

- Node.js >= 18
- Scouter Collector >= 2.x with webapp enabled (for HTTP mode)

## License

Apache License 2.0 — same as the Scouter project.
