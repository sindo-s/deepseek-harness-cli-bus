# Agent Note: Minimal 通过 CLI 总线访问插件能力

Status: implemented

[English](2026-08-16-minimal-cli-plugin-bus.md) | 中文

## 问题

随附的 Minimal 运行时刻意匹配一个裸训练约定：完整固定的 system prompt、持久 `bash`、`str_replace_editor`、不注入 runtime context，也不进行 compaction。如果把现有 Web、skill、MCP、GitHub 或未来插件工具直接加入其 agent context，就会改变模型请求的原生 tool schema 与顶层 action space。用 Standard 组合替换 Minimal 还会重新引入 minimal 约定所排除的 prompt 段落、策略说明和运行时服务。

与此同时，宿主已通过 Cordis service seam 和 tool 插件拥有许多有用能力。一个兼容扩展需要发现、类型化调用、部署策略、取消与有界输出，又不能把每个插件复制成新实现，也不能把不断增长的能力目录放入每次模型请求。它还必须保留 Standard、Code 与 Cordis 组合的原生行为。

## 决策

新增宿主侧服务 [`@deepseek-ai/dsh-cli-bus`](../../../../packages/shell/cli-bus/README.md)。`CliBusService` 拥有受 effect 作用域约束的版本化 `dsh.cli-bus/v1` manifest 注册表。每份 manifest 包含稳定地址、描述、规范 JSON 输入／输出 schema、权限 id 与超时。注册表在注册时校验 manifest，在调用时校验并快照 JSON 输入与输出，对未配置权限故障关闭，为 `ask` 复用现有 agent approval 服务，并将调用方取消与部署超时上限融合。

载体采用已认证 loopback HTTP，而不是模型原生工具。它只绑定 `127.0.0.1`，为每个 agent 创建随机 bearer token，并通过 `ctx.shellEnv` 贡献 endpoint、token 与 `dshx` 命令名称。持久 terminal 后端现在会在 PTY spawn 时收集同一个受管环境注册表；一次性 shell 工具则保留原有收集路径。agent 释放会撤销凭据。请求只接受 JSON 并限制字节数；每个响应都是一个结构化 envelope，过大的成功值会被 UTF-8 安全的截断说明整体替换，而不会产生无效的局部 JSON。

`@deepseek-ai/dsh` 包安装单独的 `dshx` 可执行程序，提供 `list`、`describe` 与 `invoke`。`invoke` 从 stdin 精确读取一个 JSON 值，每个命令向 stdout 精确写入一个 JSON envelope。`dshx` 不是 `dsh` launcher 子命令，也没有环境回退：在受管 shell 之外，它报告 `BUS_UNAVAILABLE`。

`setup:minimal-cli-bus` 会安装并构建 checkout，再在 pnpm 脚本 PATH 中为 `dsh` 与 `dshx` 创建可移植的源码 shim。这个显式的构建后步骤避免包管理器在编译入口文件存在之前尝试链接 bin。`dsh:minimal` 应用一个为新 Web 会话选择随附 `minimal` preset 的 overlay，然后使用普通源码 launcher。该 overlay 不修改 preset 组合。

基础组合包挂载注册表、载体和两个直接示例。`web.search` 适配 `ctx.web`；`skills.list` 与 `skills.get` 适配作用域 skill 注册表并过滤模型不可调用的 skill。直接 service 适配器复用稳定 capability seam，也不创建中间模型工具，因此是首选路径。

为了渐进兼容，`@deepseek-ai/dsh-cli-bus/tool-adapter` 把现有 `ctx.tools` 注册表中明确选中的定义映射成 CLI 地址，并跟随动态 `tools/change` 事件，包括 MCP 重连。源 tool 注册表和插件必须处于不会成为 agent tool realm 的私有 Cordis realm。该隔离阻止它们的原生 schema 进入 agent 目录。因此，GitHub MCP 定义可以仅通过配置成为 `github.issues.list`，无需总线包含 GitHub 专属代码，也无需重写源插件。

基础 patch 只明确允许两个随附的读取能力。后续适配器必须得到部署所有者配置的权限决策。总线及其适配器都不会在 agent 的 `ctx.tools` 服务上注册，也不会贡献 system-prompt／runtime-context 文本。该决策扩展但不取代[裸双工具 Minimal 约定](2026-08-11-minimal-profiles-bare-two-tool-runtime.md)。

## 验证

包测试覆盖受 effect 作用域约束的注册与替换、稳定发现顺序、schema 拒绝、缺失／拒绝权限、协作式超时、适配器失败、无效输出、loopback 认证、逐 agent 撤销、请求限制、UTF-8 安全输出截断、直接 Web／skill 示例，以及动态 MCP 风格 tool 桥接。构建后的 `dshx` 验收测试通过实际产出的可执行程序而不是只导入源码，覆盖仓库已安装 bin、list／describe／invoke、JSON stdin/stdout、退出码和总线不可用行为。源码 launcher help smoke 验证 Minimal 默认 overlay 可以通过真实 CLI 路径启动。

Web Minimal 回放会启动完整随附宿主，并断言组装后的模型请求仍包含精确固定 prompt，且工具精确为 `bash` 与 `str_replace_editor`。在支持 PTY 的平台，它随后会通过真实 `bash` 工具验证持久 shell 状态，以及注入的 `dshx`、URL 和 token 事实；它还会执行真实 editor。由于该测试 scaffold 的 terminal-inspection 提供方明确不支持 win32，Windows 保留请求／editor 断言。shell-env 与 terminal 包测试会独立覆盖提供方 seam。

宿主与客户端 TypeScript 构建、生产包构建、Cordis 配置校验、包 invariant、翻译配对、工作区约束和 README 策略检查构成其余组合 gate。没有 Minimal preset 行新增工具、runtime context 或 compactor，也没有改写 Standard、Code 或 Cordis overlay。

## 考虑过的替代方案

**把每个插件注册成 Minimal 原生工具。** 不予采用，因为这会改变该功能原本要保留的请求 schema 列表与 action space。无论任务是否需要，它还会把每份工具描述放进 prompt 前缀。

**增加一个拥有大型 union schema 的原生 `plugin` 网关工具。** 不予采用，因为它仍增加第三个顶层 action，并把不断增长的适配器目录带回模型请求。发现式原生网关可以减少 schema 数量，却不能消除训练约定偏移。

**在永久 system-prompt 段落里教模型使用 shell 插件。** 不予采用，因为 Minimal 的 prompt 是 complete，并按设计抑制 runtime context。发现是显式 shell 命令，因此未使用能力不消耗请求前缀 token。

**让 CLI 直接执行任意插件包名。** 不予采用，因为包解析不是授权边界，而且会让 manifest、权限、schema、deadline 与输出限制变成可选项。只有宿主注册的适配器可以调用。

**桥接宿主 agent 的现有全局 tool 注册表。** 不予采用，因为源定义已经会作为原生 schema 暴露。通用 tool 迁移只有在隔离的私有注册表中才安全；稳定能力应采用直接 service 适配器。

**只使用 stdio 子进程作为适配器协议。** 暂缓但不禁止。逐调用启动子进程会让实时宿主服务、agent 作用域、HMR 与现有凭据的复用更复杂。v1 已认证 loopback 载体位于宿主本地，并让适配器留在进程内；未来载体可以复用同一 manifest 与 envelope 约定。

## 后果

Minimal 模型保留原始请求前缀与两个原生 action，同时获得可选的、嵌套在 shell 后面的宿主能力。只有模型运行 `dshx` 后，适配器目录与输出才进入历史，因此安装或热重载插件不会使模型请求前缀失效。Standard、Code 与 Cordis 保留现有原生工具，并通过共享基础组合额外获得同一个 shell 侧总线地址。

部署必须为每个新适配器做出明确权限决策，并把通用源工具留在私有注册表中。适配器超时是协作式的：忽略 `AbortSignal` 的提供方可能比调用方超时存活更久。v1 传输会缓冲有界 JSON，不支持流式传输；能力专属的分页或工件句柄仍由适配器负责。bearer token 可以防止意外跨 agent 使用和未认证 loopback 调用，但它不是针对能够读取其他进程环境的同用户进程的安全边界。
