# Agent Note: Minimal reaches plugin capabilities through a CLI bus

Status: implemented

English | [中文](2026-08-16-minimal-cli-plugin-bus.zh.md)

## Problem

The shipped Minimal runtime deliberately matches a bare training contract: a complete fixed system prompt, persistent `bash`, `str_replace_editor`, no runtime-context injection, and no compaction. Adding existing Web, skill, MCP, GitHub, or future plugin tools directly to its agent context would change the model request's native tool schemas and top-level action space. Replacing Minimal with the Standard composition would also reintroduce prompt sections, policy narration, and runtime services that the minimal contract excludes.

The host nevertheless already owns useful capabilities behind Cordis service seams and tool plugins. A compatible extension needs discovery, typed invocation, deployment policy, cancellation, and bounded output without copying every plugin into a new implementation or placing a growing capability catalog in every model request. It must also preserve the native behavior of Standard, Code, and Cordis compositions.

## Decision

Add [`@deepseek-ai/dsh-cli-bus`](../../../../packages/shell/cli-bus/README.md) as a host-side service. `CliBusService` owns an effect-scoped registry of versioned `dsh.cli-bus/v1` manifests. Each manifest has a stable address, description, canonical JSON input and output schemas, permission ids, and a timeout. The registry validates manifests at registration, validates and snapshots JSON input and output at invocation, fails closed on unconfigured permissions, reuses the existing agent approval service for `ask`, and fuses caller cancellation with the deployment timeout ceiling.

The carrier is authenticated loopback HTTP rather than a model-native tool. It binds only `127.0.0.1`, creates a random bearer token for each agent, and contributes the endpoint, token, and `dshx` command name through `ctx.shellEnv`. The persistent terminal backend now collects that same managed environment registry at PTY spawn, while one-shot shell tools retain their existing collection path. Agent disposal revokes the credential. Requests are JSON-only and byte-bounded; every response is one structured envelope, with oversized success values replaced by a UTF-8-safe truncation description instead of invalid partial JSON.

The `@deepseek-ai/dsh` package installs a separate `dshx` executable with `list`, `describe`, and `invoke` commands. `invoke` reads exactly one JSON value from stdin, and every command writes exactly one JSON envelope to stdout. `dshx` is not a `dsh` launcher subcommand and has no ambient fallback: outside a managed shell it reports `BUS_UNAVAILABLE`.

`setup:minimal-cli-bus` installs and builds the checkout, then creates portable source shims for `dsh` and `dshx` in the pnpm script PATH. This explicit post-build step avoids package-manager bin linking before the compiled entry files exist. `dsh:minimal` applies an overlay that selects the shipped `minimal` preset for new Web sessions and then uses the ordinary source launcher. The overlay does not modify the preset composition.

The base bundle mounts the registry, carrier, and two direct examples. `web.search` adapts `ctx.web`; `skills.list` and `skills.get` adapt the scoped skill registry and filter non-model-invocable skills. Direct service adapters are preferred because they reuse stable capability seams without creating an intermediate model tool.

For gradual compatibility, `@deepseek-ai/dsh-cli-bus/tool-adapter` maps explicitly selected definitions from an existing `ctx.tools` registry to CLI addresses and follows dynamic `tools/change` events, including MCP reconnects. The source tool registry and plugins must live in a private Cordis realm that is not an agent tool realm. This isolation prevents their native schemas from entering the agent catalog. A GitHub MCP definition can therefore become `github.issues.list` through configuration without GitHub-specific bus code or a rewrite of the source plugin.

The base patch contains explicit allows only for the two shipped read capabilities. Later adapters must receive deployment-owned permission decisions. Neither the bus nor its adapters register on the agent's `ctx.tools` service or contribute system-prompt/runtime-context text. This decision extends rather than supersedes [the bare two-tool Minimal contract](2026-08-11-minimal-profiles-bare-two-tool-runtime.md).

## Verification

Package tests cover effect-scoped registration and replacement, stable discovery order, schema rejection, missing/denied permissions, cooperative timeout, adapter failures, invalid output, loopback authentication, per-agent revocation, request limits, UTF-8-safe output truncation, the direct Web/skill examples, and dynamic MCP-style tool bridging. The built `dshx` acceptance test exercises the repository-installed bin, list/describe/invoke, JSON stdin/stdout, exit codes, and unavailable-bus behavior through the emitted executable rather than a source-only import. The source launcher help smoke verifies the Minimal-default overlay can boot through the real CLI path.

The Web Minimal replay boots the complete shipped host and asserts the assembled model request still contains the exact fixed prompt and exactly `bash` plus `str_replace_editor`. On PTY-capable platforms it then verifies persistent shell state and the injected `dshx`, URL, and token facts through the real `bash` tool; it also executes the real editor. Windows retains the request/editor assertions because that test scaffold's terminal-inspection provider explicitly does not support win32. Shell-environment and terminal package tests cover the provider seam independently.

Host and client TypeScript builds, production package builds, Cordis configuration validation, package invariants, translation pairing, workspace constraints, and README policy checks form the remaining composition gates. No Minimal preset row adds a tool, runtime context, or compactor, and no Standard, Code, or Cordis overlay is rewritten.

## Alternatives considered

**Register every plugin as a native Minimal tool.** Rejected because it changes the request schema list and action space the feature exists to preserve. It also places every tool description in the prompt prefix whether or not the task needs it.

**Add one native `plugin` gateway tool with a large union schema.** Rejected because it still adds a third top-level action and moves the growing adapter catalog back into the model request. A discovery-style native gateway reduces schema count but not the training-contract mismatch.

**Teach the model a new permanent system-prompt section describing shell plugins.** Rejected because Minimal's prompt is complete and suppresses runtime context by design. Discovery is an explicit shell command, so unused capabilities cost no request-prefix tokens.

**Execute arbitrary plugin package names directly from the CLI.** Rejected because package resolution is not an authorization boundary and would make manifests, permissions, schemas, deadlines, and output limits optional. Only host-registered adapters are invocable.

**Bridge the host agent's existing global tool registry.** Rejected because the source definitions would already be visible as native schemas. Generic tool migration is safe only in an isolated private registry; stable capabilities should use direct service adapters.

**Use stdio child processes as the only adapter protocol.** Deferred rather than forbidden. Per-call child startup complicates reuse of live host services, agent scope, HMR, and existing credentials. The v1 authenticated loopback carrier is local to the host and keeps adapters in-process; a future carrier can reuse the same manifest and envelope contract.

## Consequences

Minimal models keep the original request prefix and two native actions while gaining optional nested shell access to host capabilities. Adapter catalogs and outputs enter history only after the model runs `dshx`, so installing or hot-reloading a plugin does not invalidate the model request prefix. Standard, Code, and Cordis keep their existing native tools and additionally receive the same shell-side bus address through the shared base composition.

Deployments must make explicit permission decisions for every new adapter and must keep generic source tools in private registries. Adapter timeouts are cooperative: a provider that ignores its `AbortSignal` may outlive the caller's timeout. The v1 transport buffers bounded JSON and does not stream; capability-specific pagination or artifact handles remain adapter responsibilities. The bearer token protects accidental cross-agent use and unauthenticated loopback calls, but it is not a security boundary against a same-user process capable of reading another process's environment.
