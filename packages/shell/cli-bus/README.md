# `@deepseek-ai/dsh-cli-bus`

English | [中文](README.zh.md)

Host-side JSON adapter bus for capabilities invoked from a managed DSH shell. It keeps the model-native action space unchanged: the registry, policy boundary, loopback carrier, and adapters do not register `ctx.tools` schemas or prompt text. A persistent shell receives only the `dshx` command address and an agent-scoped credential through `ctx.shellEnv`, then calls adapters with JSON stdin/stdout.

This package is the implementation behind the shipped **Minimal + CLI bus** composition. Minimal still presents its complete fixed system prompt, persistent `bash`, and `str_replace_editor`, with no runtime context and no compaction. The bus is reachable through the already-visible shell action rather than a third model-native tool.

## Runtime shape

1. `CliBusService` owns `ctx.cliBus`, an effect-scoped adapter registry and the validation, permission, approval, and timeout boundary.
2. `@deepseek-ai/dsh-cli-bus/server` listens only on `127.0.0.1`, creates a random bearer credential per agent, and contributes `DSH_CLI_BUS_COMMAND`, `DSH_CLI_BUS_URL`, and `DSH_CLI_BUS_TOKEN` to that agent's managed shell environment.
3. The separately installed `dshx` executable reads those variables, sends an authenticated request, and writes exactly one JSON envelope to stdout.
4. Direct adapters call an existing service seam such as `ctx.web` or `ctx.skills`. The optional generic tool adapter bridges explicitly selected tools from a private tool registry; it never registers a new native tool itself.

Credentials are removed when the owning agent fiber is disposed. The server does not bind a non-loopback address and does not copy credentials into `process.env`.

## CLI contract

```sh
dshx list
dshx describe web.search
printf '%s' '{"query":"DeepSeek Harness"}' | dshx invoke web.search
printf '%s' '{}' | dshx invoke skills.list
printf '%s' '{"name":"my-skill"}' | dshx invoke skills.get
```

`list` and `describe` take no stdin. `invoke` reads exactly one complete JSON value from stdin. Every command writes one compact JSON envelope followed by a newline:

```json
{"ok":true,"data":{"sources":[],"truncated":false}}
```

Failures remain machine-routable and exit nonzero:

```json
{"ok":false,"error":{"code":"PERMISSION_DENIED","message":"..."}}
```

An oversized successful value is replaced, not sliced into invalid JSON:

```json
{"ok":true,"truncation":{"truncated":true,"originalBytes":90000,"omittedBytes":25000,"preview":"..."}}
```

The preview is a UTF-8-safe prefix of the serialized value and is not guaranteed to be complete JSON. Narrow the request or use a capability-specific pagination adapter when a complete value is required. `dshx --help` returns its usage in the same envelope format. Exit status is `0` for success, `1` for a bus error, `2` for usage or invalid stdin JSON, and `3` when the managed bus environment or carrier is unavailable.

## Versioned adapter manifest

Discovery returns the same stable manifest an adapter registers:

```json
{
  "apiVersion": "dsh.cli-bus/v1",
  "name": "example.lookup",
  "description": "Look up one example by id.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": { "id": { "type": "string" } },
    "required": ["id"]
  },
  "outputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": { "value": { "type": "string" } },
    "required": ["value"]
  },
  "permissions": ["examples.read"],
  "timeoutMs": 15000
}
```

Names are stable CLI addresses containing letters, digits, `.`, `_`, and `-`; permission ids are hierarchical deployment-policy keys. Input and output schemas use the canonical JSON Schema subset owned by `@deepseek-ai/dsh-tools`. Registration rejects unsupported schemas, duplicate names, malformed permissions, and invalid timeouts before the adapter becomes discoverable.

A new plugin can register directly without changing the bus or CLI:

```ts
import type { Context } from '@deepseek-ai/cordis'
import { CLI_BUS_API_VERSION } from '@deepseek-ai/dsh-cli-bus'

interface ExampleService {
  lookup(id: string, signal: AbortSignal): Promise<{ value: string }>
}

declare module '@deepseek-ai/cordis' {
  interface Context { examples: ExampleService }
}

export const inject = ['cliBus', 'examples']

export function apply(ctx: Context): void {
  ctx.cliBus.register({
    manifest: {
      apiVersion: CLI_BUS_API_VERSION,
      name: 'example.lookup',
      description: 'Look up one example by id.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: { id: { type: 'string' } }, required: ['id'],
      },
      outputSchema: {
        type: 'object', additionalProperties: false,
        properties: { value: { type: 'string' } }, required: ['value'],
      },
      permissions: ['examples.read'],
      timeoutMs: 15_000,
    },
    async invoke({ input, signal }) {
      return ctx.examples.lookup((input as { id: string }).id, signal)
    },
  })
}
```

Registration is tied to the calling Cordis fiber, so unload and HMR remove the address automatically. The registry validates and snapshots input before invocation and validates the detached JSON result afterward.

## Shipped adapters and gradual migration

The base bundle mounts two direct examples:

- `web.search` reuses the configured `ctx.web` search provider with a deployment-bounded result count.
- `skills.list` and `skills.get` reuse the agent- and workspace-scoped skill registry, filtering out skills that are not model-invocable.

`@deepseek-ai/dsh-cli-bus/tool-adapter` is the migration bridge for existing or future plugins that already contribute `ctx.tools` definitions, including dynamically reconnecting MCP tools. Its configuration maps source names to explicit CLI addresses, permission ids, and optional timeout overrides. Every mapping must declare at least one permission; omission or an empty list fails during composition. The bridge follows `tools/change`, registers an adapter when the source appears, replaces it when the definition changes, and retracts it when the source disappears.

Mount the source tool plugins, a dedicated `@deepseek-ai/dsh-tools` registry, and the generic adapter in an isolated Cordis realm that is not the agent's tool realm. This isolation is load-bearing: mounting a source plugin in the agent realm would expose its native schema even though the bridge itself does not. For example, a private MCP tool named `mcp__github__issues_list` can be mapped to `github.issues.list` without teaching the bus anything GitHub-specific:

```ts
import type { Context } from '@deepseek-ai/cordis'
import * as CliBusToolAdapter from '@deepseek-ai/dsh-cli-bus/tool-adapter'

export async function mountPrivateBridge(privateCtx: Context): Promise<void> {
  await privateCtx.plugin(CliBusToolAdapter, {
    tools: [{
      tool: 'mcp__github__issues_list',
      name: 'github.issues.list',
      permissions: ['github.read'],
      timeoutMs: 30_000,
    }],
  })
}
```

Prefer a direct service adapter when the capability has a stable non-tool seam. Use the generic bridge as an incremental compatibility layer when rewriting a plugin would be disproportionate.

## Policy and transport bounds

Every declared permission must be configured as `allow`, `ask`, or `deny` on `CliBusService`; missing entries fail closed with `PERMISSION_UNCONFIGURED`. `ask` uses the existing agent approval service and identifies the operation as `dshx:<adapter-name>`. Calls without an agent approval channel fail rather than silently allow. `deny`, rejected approval, and unavailable approval have distinct error codes.

The registry applies the lower of the adapter timeout and deployment `maxTimeoutMs`, fuses caller cancellation with that deadline, and reports `TIMEOUT` or `ABORTED`. Adapters must honor the supplied `AbortSignal`. The carrier accepts JSON only, caps request bytes, bounds every response envelope, disables caching, and resolves an agent only from its random bearer credential. Input/output schema failures and adapter failures use stable error codes without exposing a native tool result shape.

## Model Experience

### Shell-side CLI discovery and invocation

#### What the model sees

No new native schema and no prompt section. A model that already has a shell can discover and call `dshx` as an ordinary command. Minimal therefore retains the same two top-level actions learned by its target runtime; CLI subcommands are nested behavior behind `bash`, not additions to the model request's tool catalog.

#### Token effect

Adapter manifests and results enter context only when the model chooses to run `dshx list`, `describe`, or `invoke`. The complete adapter catalog is not placed in every model request.

#### KV Cache effect

None on the request prefix. Registering, removing, or changing adapters alters host discovery results but does not change the system prompt or native tool schema list.

## Known Limitations and Deferred Work

- **Timeout is cooperative** — an adapter that ignores its `AbortSignal` can keep underlying work alive after the caller receives a timeout; hard isolation belongs to the capability provider.
- **The v1 carrier is buffered, not streaming** — request and response budgets must fit in memory, and a truncated preview is not resumable. Capability-specific pagination or artifact handles are future adapter concerns.
- **The bearer token is a local capability, not a hostile-host boundary** — another same-user process able to inspect or inherit a managed shell's environment can use that agent's token until the agent is disposed.
- **Generic tool migration requires a private tool realm** — mounting the source tool in an agent realm defeats the action-space guarantee by exposing its native schema.
- **Discovery exposes authorized adapter metadata** — authentication gates `list` and `describe`, but permission decisions are enforced at invocation rather than hiding manifest names.
- **`dshx` must be installed beside `dsh` and reachable on the child `PATH`** — `DSH_CLI_BUS_COMMAND` names the command but does not install it.
