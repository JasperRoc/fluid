# Claude connections / Claude 接入

The Claude row manages **Claude Code CLI**, **the Code area in Claude Desktop**, and **Desktop chat** through Fluid Gateway. Subscription chat uses the official Claude Code client because Desktop’s native chat authentication is a separate product path. / Claude 栏通过 Fluid Gateway 管理 CLI、Desktop 的 Code 区域和普通聊天。订阅聊天通过官方 Claude Code 桥接，因为 Desktop 原生聊天的认证属于另一条产品链路。

Claude Desktop chat, its Code area and the CLI use Fluid Gateway. Subscription requests run through an isolated official Claude Code client with the supplied conversation history; they do not depend on Desktop’s signed-in account. Fluid selects the newest bundled client from Desktop or an editor rather than a stale shell link. Client tool schemas are exposed through a local schema-only MCP endpoint; calls return to the requesting client for execution, and results remain paired in the next request. Unsupported server tools or sampling parameters require a compatible API provider. / Claude Desktop 普通聊天、Code 和 CLI 均通过 Fluid Gateway。订阅请求由隔离的官方 Claude Code 进程读取完整对话历史后生成回复，不依赖 Desktop 自己的登录；Fluid 优先使用 Desktop 或编辑器内置的新客户端，避免误用过时的命令行链接。客户端工具通过本地仅提供定义的 MCP 端点供模型选择，工具调用交回原客户端执行，结果在下一次请求中保持配对。暂不支持的服务端工具或采样参数需要兼容的 API 服务商。

Subscription rows show the five-hour and weekly limits returned by Claude, with automatic and manual refresh. Refresh reads usage; it does not reset quota. Claude does not share Codex’s reset-card mechanism. Anthropic’s model catalog lists models, not the subscription’s included access; some models, including Fable, require usage credits depending on the plan. / 订阅行显示 Claude 返回的 5 小时和周额度，支持自动及手动刷新。“刷新”是查询用量，不是重置额度；Claude 不共用 Codex 的重置卡机制。Anthropic 模型目录不代表套餐内权限，Fable 等模型是否需要额外 usage credits 由套餐决定。

Add a Claude subscription through official login, or add an Anthropic Messages-compatible API. Importing a current setup uses only the available local credentials. / 可通过官方认证添加订阅，或添加兼容 Anthropic Messages 的 API；导入当前配置只使用本地可读凭据。

## Third-party models / 第三方模型

A model listing does not guarantee tool use or subagent compatibility. If the client exposes Claude families but the API provides another model, open **Edit provider → Model mapping** and choose the upstream ID for each family. Main and subagent mappings are independent. / 模型目录不代表工具调用与子代理一定兼容；若客户端显示 Claude 系列而上游提供其他模型，在服务商编辑中设置系列映射，主模型与子代理可分别指定。

Mappings preserve tools and message history; the provider still needs to implement the request protocol. Reload Claude after initial setup or model-menu changes. / 映射保留工具与历史，但上游仍需正确实现协议；首次配置或修改模型菜单后重新加载 Claude。
