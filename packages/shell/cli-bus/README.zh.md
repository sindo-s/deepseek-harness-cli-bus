# `@deepseek-ai/dsh-cli-bus`

[English](README.md) | 中文

这是一个供受管 DSH shell 调用的宿主侧 JSON 适配器总线。它保持模型原生 action space 不变：注册表、策略边界、loopback 载体和适配器都不会注册 `ctx.tools` schema，也不会添加 prompt 文本。持久 shell 只通过 `ctx.shellEnv` 收到 `dshx` 命令地址和 agent 作用域凭据，再使用 JSON stdin/stdout 调用适配器。

该包实现随附的 **Minimal + CLI bus** 组合。Minimal 仍只呈现完整的固定 system prompt、持久 `bash` 与 `str_replace_editor`，没有 runtime context，也没有 compaction。总线经由已经可见的 shell action 到达，而不是成为第三个模型原生工具。

## 运行时结构

1. `CliBusService` 拥有 `ctx.cliBus`，提供受 effect 作用域约束的适配器注册表，并持有校验、权限、批准和超时边界。
2. `@deepseek-ai/dsh-cli-bus/server` 只监听 `127.0.0.1`，为每个 agent 创建随机 bearer 凭据，并向该 agent 的受管 shell 环境贡献 `DSH_CLI_BUS_COMMAND`、`DSH_CLI_BUS_URL` 与 `DSH_CLI_BUS_TOKEN`。
3. 单独安装的 `dshx` 可执行程序读取这些变量，发送已认证请求，并向 stdout 精确写入一个 JSON envelope。
4. 直接适配器调用 `ctx.web`、`ctx.skills` 等现有 service seam。可选的通用 tool 适配器只从私有 tool 注册表桥接明确选中的工具；它自身绝不会注册新的原生工具。

所属 agent fiber 释放时，凭据随之撤销。服务器不会绑定非 loopback 地址，也不会把凭据复制进 `process.env`。

## CLI 约定

```sh
dshx list
dshx describe web.search
printf '%s' '{"query":"DeepSeek Harness"}' | dshx invoke web.search
printf '%s' '{}' | dshx invoke skills.list
printf '%s' '{"name":"my-skill"}' | dshx invoke skills.get
```

`list` 与 `describe` 不读取 stdin。`invoke` 从 stdin 读取一个完整 JSON 值。每个命令都向 stdout 写入一个紧凑 JSON envelope，并以换行结束：

```json
{"ok":true,"data":{"sources":[],"truncated":false}}
```

失败保持机器可路由，并以非零状态退出：

```json
{"ok":false,"error":{"code":"PERMISSION_DENIED","message":"..."}}
```

过大的成功值会被整体替换，而不是被切成无效 JSON：

```json
{"ok":true,"truncation":{"truncated":true,"originalBytes":90000,"omittedBytes":25000,"preview":"..."}}
```

`preview` 是序列化值的 UTF-8 安全前缀，不保证自身是完整 JSON。需要完整值时应缩窄请求，或使用能力专属的分页适配器。`dshx --help` 也使用相同 envelope 格式返回用法。退出状态为：成功 `0`，总线错误 `1`，用法或 stdin JSON 无效 `2`，受管总线环境或载体不可用 `3`。

## 版本化适配器 manifest

发现接口返回适配器注册时使用的同一份稳定 manifest：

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

名称是稳定 CLI 地址，可包含字母、数字、`.`、`_` 和 `-`；权限 id 是分层的部署策略键。输入与输出 schema 使用 `@deepseek-ai/dsh-tools` 所拥有的规范 JSON Schema 子集。注册表会在适配器可发现之前拒绝不支持的 schema、重复名称、格式错误的权限与无效超时。

新插件可以直接注册，无需修改总线或 CLI：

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

注册与调用方 Cordis fiber 绑定，因此卸载与 HMR 会自动移除该地址。注册表在调用前校验并快照输入，在调用后校验已经分离的 JSON 结果。

## 随附适配器与渐进迁移

基础组合包挂载两个直接示例：

- `web.search` 复用已配置的 `ctx.web` 搜索提供方，并以部署配置限制结果数量。
- `skills.list` 与 `skills.get` 复用 agent 和工作区作用域的 skill 注册表，过滤不可由模型调用的 skill。

`@deepseek-ai/dsh-cli-bus/tool-adapter` 是已有或未来 `ctx.tools` 插件的迁移桥，包括动态重连的 MCP 工具。它的配置将源名称映射为明确的 CLI 地址、权限 id 和可选超时覆盖。每项映射必须声明至少一个权限；省略或传入空列表会在组合阶段失败。该桥监听 `tools/change`：源工具出现时注册适配器，定义变化时替换，消失时撤回。

应将源 tool 插件、专用 `@deepseek-ai/dsh-tools` 注册表和通用适配器挂载在不会成为 agent tool realm 的隔离 Cordis realm 中。该隔离是关键约束：如果把源插件挂到 agent realm，即使桥自身不注册工具，源 schema 仍会暴露。例如，私有 MCP 工具 `mcp__github__issues_list` 可以映射成 `github.issues.list`，而总线无需包含任何 GitHub 专属逻辑：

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

能力存在稳定的非 tool seam 时，优先编写直接 service 适配器。重写插件代价过高时，再把通用桥作为渐进兼容层。

## 策略与传输边界

每项已声明权限都必须在 `CliBusService` 上配置为 `allow`、`ask` 或 `deny`；缺失项以 `PERMISSION_UNCONFIGURED` 故障关闭。`ask` 复用现有 agent approval 服务，并把操作标识为 `dshx:<adapter-name>`。没有 agent 批准通道的调用会失败，不会静默放行。`deny`、拒绝批准和批准不可用分别具有不同错误码。

注册表采用适配器超时与部署级 `maxTimeoutMs` 中较小者，将调用方取消与该 deadline 融合，并报告 `TIMEOUT` 或 `ABORTED`。适配器必须遵守收到的 `AbortSignal`。载体只接收 JSON，限制请求字节数，约束每个响应 envelope，禁用缓存，并且只通过随机 bearer 凭据解析 agent。输入／输出 schema 失败与适配器失败使用稳定错误码，不泄露原生 tool result 形状。

## 模型体验

### Shell 侧 CLI 发现与调用

#### 模型看到什么

没有新原生 schema，也没有 prompt 段落。已经拥有 shell 的模型可以像调用普通命令一样发现并调用 `dshx`。因此 Minimal 保留目标运行时所学习的两个顶层 action；CLI 子命令是嵌套在 `bash` 后面的行为，不是模型请求 tool catalog 的新增项。

#### Token 影响

只有模型主动运行 `dshx list`、`describe` 或 `invoke` 时，适配器 manifest 和结果才进入上下文。完整适配器目录不会进入每次模型请求。

#### KV Cache 影响

不影响请求前缀。注册、移除或改变适配器只会改变宿主发现结果，不会改变 system prompt 或原生 tool schema 列表。

## 已知限制与暂缓事项

- **超时是协作式的**——忽略 `AbortSignal` 的适配器可能在调用方收到超时后继续底层工作；硬隔离属于能力提供方职责。
- **v1 载体会缓冲而不支持流式传输**——请求与响应预算必须能放进内存，截断预览也不可续传。能力专属的分页或工件句柄留给未来适配器。
- **bearer token 是本地 capability，不是恶意宿主边界**——能够检查或继承受管 shell 环境的同用户进程，可以在 agent 释放前使用该 agent 的 token。
- **通用 tool 迁移要求私有 tool realm**——把源 tool 挂到 agent realm 会暴露其原生 schema，从而破坏 action-space 保证。
- **发现会公开已认证适配器的元数据**——`list` 与 `describe` 受认证保护，但权限决策在调用时执行，不会隐藏 manifest 名称。
- **`dshx` 必须与 `dsh` 一起安装，并且在子进程 `PATH` 上可达**——`DSH_CLI_BUS_COMMAND` 只命名该命令，不负责安装。
