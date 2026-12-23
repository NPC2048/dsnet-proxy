# 用 Host 进程级传输接管实现域名/IP 分流

DSH 没有统一的出站 HTTP 服务或可替换的代理策略接口：`dsh-http-proxy` 是启动时安装的库，而 web fetch、web search、模型调用、MCP、账号与插件市场各自走 `fetch`/undici 或 node:http/https，当前 profile 的 `fs-quality-fetch` 甚至直接用 `node:https`。因此 `dsnet-proxy` 作为 Host 插件接管进程级 undici 全局 dispatcher 和 `http.globalAgent`/`https.globalAgent`，而不是只注册某个 Web provider；代价是模型生成的工作流代码、显式指定 agent 的请求以及这些库之外的网络路径不受管理，配置重载和禁用时必须恢复原对象。子进程另由 ADR 0002 的本地过滤代理和环境变量接管。
