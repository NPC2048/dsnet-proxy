# DSNet Proxy

按域名或 IP 规则，决定 DeepSeek Harness 的 Host 进程及其启动的子进程发出的 HTTP(S) 请求是直连还是走某个代理。支持 HTTP/HTTPS 代理和 SOCKS5 代理；默认使用本机的 `socks5-local`，所有走代理的请求在代理端解析目标域名。

## 工作范围

插件启用后接管两类出站传输：

- `globalThis.fetch`、undici 的 `fetch`，以及使用它们的 web search、模型调用、HTTP MCP、账号、插件市场和更新检查等；
- 未显式指定 `agent` 的 `node:http` / `node:https` 请求（包括第三方 `fs-quality-fetch` 这类直接使用 `node:https` 的 provider，启用时）。
- Host 启动的子进程中遵守标准代理环境变量的 HTTP(S) 客户端：bash 里运行的命令、`agy`、`git`/`curl`/`pnpm`、stdio MCP server、CLI 工具等。见下一节。

以下路径**不经过**本插件：

- 不读取 `HTTP_PROXY`/`HTTPS_PROXY` 环境变量的客户端和协议：SSH、原始 TCP/UDP、自带网络栈且无代理选项的工具，以及未适配代理的无头浏览器等；
- 插件启用前已经运行、或插件重载/禁用后仍继续运行的老子进程（环境变量只在进程启动时继承，需重启该子进程）；
- 工作流 / PTC 中由模型生成并运行的代码（独立 worker）；
- 自行创建并显式传入 `dispatcher` 或 `agent` 的请求，包括 node 的 `agent: false`；
- 自己管理连接或使用自带代理逻辑的第三方库（例如当前 profile 的 `dshmarket` 市场请求、pi-ai 的 Bedrock 路径）；
- Web UI / 手机 App 客户端自身的网络请求；
- WebSocket 等非 HTTP 传输。

插件启用期间会临时修改 `process.env` 中的代理变量（见下节），禁用或卸载时恢复原值；Host 自身已接管的请求不受这些环境变量影响，启动时的环境代理也不在启用期间生效。未命中任何规则时一律直连。

## 子进程与本地过滤代理

子进程无法共享 Host 里的进程内拦截，因此插件在 `127.0.0.1` 的随机端口启动一个**仅本机可访问的 HTTP 过滤代理**，并把 Host 进程的以下变量改为指向它，Host 之后启动的子进程会继承：

| 变量 | 启用期间的值 | 说明 |
|---|---|---|
| `HTTP_PROXY`、`http_proxy`、`HTTPS_PROXY`、`https_proxy` | `http://127.0.0.1:<随机端口>` | 标准 HTTP 代理入口 |
| `NO_PROXY`、`no_proxy` | `localhost,127.0.0.1,::1` | 回环目标绕过；过滤代理本身也会强制直连回环 |
| `ALL_PROXY`、`all_proxy` | 删除 | 避免遗留回退代理绕过过滤入口 |
| `NODE_USE_ENV_PROXY` | `1` | 让 Node 22.21+/24+ 子进程按环境变量代理；旧版本忽略 |

- 本地过滤代理处理 `CONNECT host:port` 与绝对 URI 的普通 HTTP 转发请求，对每个目标主机调用与 Host 相同的路由器：命中规则交给选中的上游 HTTP/HTTPS 或 SOCKS5 代理，未命中直连，回环、未指定地址和代理自身地址强制直连。因此同一个域名清单对子进程同样生效，例如 `oauth2.googleapis.com` 命中 `googleapis.com`、`accounts.google.com` 命中 `google.com`。
- 上游代理的地址、用户名和密码只保存在 Host 进程中；子进程环境里只有无凭据的本地回环地址。
- 子进程在连接代理时携带的是目标主机名（标准 `CONNECT` / 绝对 URI）；如果某个工具先在本地解析域名、再按 IP 直连或只传 IP，就只会按字面 IP/CIDR 规则匹配，无法按域名规则匹配。
- 子进程环境变量只在启动时继承：修改管理页或手写修改可编辑的配置内容（volatile 字段）会原地更新路由，过滤代理端口不变，已运行的子进程继续可用；禁用或重载插件后旧本地代理停止接受新连接，已运行的子进程需重启才能使用新端口（已经建立的连接可继续完成）。
- 如果 DSH 启动时本身带有 `HTTP_PROXY` 等环境变量，DSH 的 `scrubbedParentEnv()` 会向经 `ctx.subprocess` 启动的部分子进程重新写入那些启动值，可能覆盖这里的本地过滤设置；Host 自身路由仍以本插件配置为准。当前环境没有设置启动代理变量。

## 安装与启用

这是本地私有 bundle，不发布到 npm。在 Web 界面的 **Plugins → Add plugin** 选择本地目录，或由 agent 用 `plugin_manager` 的 `install_bundle` 安装绝对路径 `/root/workspace/dsnet-proxy`。安装后插件行 id 为 `dsnet-proxy`。

插件同时提供 Host 端和两块管理界面（Web 设置页、dsh-go 原生面板），也可以在当前 profile（本机为 `/root/.dsh/profiles/web/cordis.patch.yml`）中手写覆盖 `dsnet-proxy` 行的 `config`。

包声明的 DSH 兼容范围是 `engines.dsh: ^0.3.0-rc.2`；`@deepseek-ai/schemastery` 与 `undici` 由 DSH 安装提供，不随包下载。

## 管理页面与凭据

插件在 Web 和 dsh-go 上各有一块管理界面，共用同一套 Host 侧校验与写入逻辑：

- Web：设置 → **DSNet 代理**；
- dsh-go：**全部功能** → **DSNet 代理** 面板，以及设置里的同名入口。

页面只管理两类内容：

- **默认代理端点**（`defaultProxy` 指向的端点）：URL 字段填 `协议://主机:端口`（支持 `http`、`https`、`socks5`、`socks5h`），另有用户名和密码字段。其他具名端点、规则中显式指定的 `proxy` 和 IP 规则不在页面显示，仍用手写 YAML 配置。
- **代理域名**：展示所有路由规则中 `domains` 的并集（去重）。添加时接受 `example.com`、`*.example.com`、`.example.com`，归一化为裸域名并写入使用默认代理的域名规则（没有则新建一条）；删除会从所有规则中移除该域名，空规则自动删除；IP 规则保持不变。

配置写入走 DSH 的 `configEditor`，保存在当前 profile 的 `cordis.patch.yml`，保留注释与其他行；校验失败不会写入。代理用户名和密码存放在 DSH 凭据库的两个引用 `DSNET_PROXY_USERNAME` 和 `DSNET_PROXY_PASSWORD` 中，代理 URL 不保存凭据；旧配置里代理 URL 带的 `user:pass` 会在页面保存时迁移到凭据库并从 URL 去掉。密码在页面上显示为 `********`，点按字段或“显示密码”会向 Host 读取真实值并允许编辑；未点开直接保存不改动已有密码；点开后清空再保存会清除密码，“清除密码”按钮立即清除。凭据存储只作用于默认代理端点，手写 YAML 里其他端点的 URL 凭据仍按原方式工作。

可编辑配置字段都声明为 `.volatile()`：页面保存或手写修改 `cordis.patch.yml` 后会原地重建路由器，子进程过滤代理端口不变，已经运行的子进程不会失效。校验失败的变更不会替换当前生效的路由，日志会记录原因。只有禁用、重载插件或重启 DSH 才会换新端口。

## 默认配置

不写任何 `config` 时等价于：

```yaml
- id: dsnet-proxy
  name: dsnet-proxy
  config:
    defaultProxy: socks5-local
    proxies:
      socks5-local: socks5://127.0.0.1:10808
      http-local: http://127.0.0.1:10808
    rules:
      - domains:
          - google.com
          - googleapis.com
          - gstatic.com
          - googleusercontent.com
          - deepmind.google
          - google.dev
      - domains:
          - chatgpt.com
          - openai.com
          - oaistatic.com
          - oaiusercontent.com
      - domains:
          - github.com
          - githubusercontent.com
          - githubassets.com
          - github.io
          - github.dev
          - github.blog
          - ghcr.io
          - githubcopilot.com
```

默认 IP 规则为空（只有域名规则）。想整体改用 HTTP 代理，把 `defaultProxy` 改成 `http-local` 即可；默认规则都不写 `proxy`，会跟着 `defaultProxy` 走。

在 `cordis.patch.yml` 里写出的 `proxies` 或 `rules` 会整体替换对应的默认值，不做深合并；省略的字段仍取 schema 默认值。`cordis.patch.yml` 中这一行应保留 `id` 和 `name`，例如：

```yaml
- id: dsnet-proxy
  name: dsnet-proxy
  config:
    defaultProxy: http-local
    proxies:
      http-local: http://127.0.0.1:10808
      socks5-local: socks5://127.0.0.1:10808
    rules:
      - domains:
          - google.com
          - chatgpt.com
          - github.com
      - ips:
          - 203.0.113.10
          - 2001:db8::/32
        proxy: http-local
```

如果替换后的 `proxies` 不再包含 `socks5-local`，记得同时设置 `defaultProxy`（并让没写 `proxy` 的规则引用存在的名称），否则启用校验会报 `defaultProxy` 指向未定义的代理。

## 配置字段

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `defaultProxy` | string | `socks5-local` | 规则没有写 `proxy` 时继承的代理名称；必须存在于 `proxies`。 |
| `proxies` | map<string, string> | 见上 | 具名代理端点，名称不能为空或带首尾空白。 |
| `rules` | array | 见上 | 有序路由规则；每条规则至少要有 `domains` 或 `ips` 之一。 |
| `rules[].domains` | string[] | `[]` | 域名后缀；按标签边界匹配，含所有子域。 |
| `rules[].ips` | string[] | `[]` | 单个 IPv4/IPv6 地址，或 CIDR 网段。 |
| `rules[].proxy` | string（可选） | 继承 `defaultProxy` | 命中本条规则的请求使用的代理名称。 |

### 代理端点

- 支持 `http://`、`https://`、`socks5://`；`socks5h://` 视为 `socks5://` 的同义词。其他协议在启用时拒绝。
- 代理 URL 可写成 `scheme://user:password@host:port`（手写 YAML 时）；管理页面通过单独的凭据引用保存用户名和密码。HTTP/HTTPS 代理在 `CONNECT` 中使用 Basic 认证；SOCKS5 使用 RFC 1929 用户名/密码认证。
- 省略端口时使用协议默认端口：HTTP 80、HTTPS 443、SOCKS5 1080。
- 代理 URL 不得带路径、查询串或片段。代理名和错误信息不会回显密码；配置错误也不打印完整 URL。
- `https://` 代理表示到代理服务器本身使用 TLS，证书按 Node 默认链校验证；可用进程级的 `NODE_EXTRA_CA_CERTS` 信任额外 CA。

### 域名与 IP 匹配

- 域名不区分大小写，忽略末尾的点；非 ASCII 域名按 IDNA 转成 punycode。`google.com` 命中 `google.com` 与 `*.google.com`，不命中 `notgoogle.com`，也不命中 `google.com.evil.example`。域名规则里写 `*.google.com` 或 `.google.com` 等价于写 `google.com`；其他通配符写法会被拒绝。
- IP 规则只与 URL 主机名中**直接写出的** IPv4/IPv6 字面量比较，不把域名先解析成 IP。`ips` 接受单个地址（等同 `/32` 或 `/128`）和 CIDR。
- 不比较端口。不支持正则或任意通配符。

### 最具体优先与直连

- 多条规则同时命中时，域名取标签数更多的后缀，IP 取前缀更长的 CIDR（单个 IP 为最长）；具体程度相同时取配置中靠前的规则。
- 没有任何规则命中时**直连**。
- 以下目标**强制直连**，即使某条规则命中它们：`localhost` 及 `*.localhost`、`127.0.0.0/8`、`::1`、`0.0.0.0`、`::`（含 IPv4 映射形式），以及每个已配置代理端点自身的主机地址。
- 内网地址（如 `10/8`、`172.16/12`、`192.168/16`、`fc00::/7`、link-local）没有任何隐式豁免：默认规则不含它们所以直连；只有被写进 IP 规则（或命中域名规则）时才走代理。回环地址例外，永远强制直连。
- 目标域名由代理端解析：Node 的 http/https 通道对 HTTP 代理发送 `CONNECT 主机名:端口`，undici 对 HTTPS 目标也用 CONNECT（对纯 HTTP 目标可能发绝对 URI），SOCKS5 发送域名字符串；不在本地 DNS 解析被代理的域名。直连请求才使用本机 DNS。

### 失败行为

- 命中规则后代理连接失败、握手失败或认证失败时，请求直接失败并返回错误，**不会**静默改走直连。
- 错误信息包含「目标主机:端口 → 代理名（代理主机:端口）」，不包含完整 URL、查询参数或代理凭据。例如：

  ```text
  dsnet-proxy: www.google.com:443 -> proxy "socks5-local" (127.0.0.1:10808): connect ECONNREFUSED 127.0.0.1:10808
  ```

  `fetch` 会把这条带上下文的错误放在 `cause` 链中（例如 `fetch failed` 的 `cause.message`）。
- 配置整份校验：非法代理 URL、未知协议、不存在的代理引用、坏域名/CIDR、未知字段或空规则都会拒绝整份配置并指出位置，不会带着部分规则运行；运行中的修改若校验失败会保留原来生效的路由。
- 修改 profile 的 `cordis.patch.yml` 后由 HMR 原地提交可编辑的 volatile 字段，新请求使用新路由，进行中的请求沿用旧路由完成；禁用或重载插件会恢复原来的全局 dispatcher、`http.globalAgent`/`https.globalAgent`、全部子进程代理环境变量和之前的行为。
- 首次真正使用 SOCKS5 时，undici 可能打印一次 `ExperimentalWarning: SOCKS5 proxy support is experimental...`；这是 undici 8 的提示，不影响路由结果。

## 开发与测试

插件的 Host 入口是 `index.js`，逻辑在 `src/`：

- `src/config.js`：配置校验与规范化；
- `src/router.js`：最具体优先的路由判定；
- `src/tunnel.js`：HTTP CONNECT / SOCKS5 隧道握手；
- `src/agents.js`：`http.globalAgent` / `https.globalAgent` 接管；
- `src/dispatcher.js`：undici 全局 dispatcher 接管与错误上下文；
- `src/filter-proxy.js`：子进程使用的回环过滤 HTTP 代理；
- `src/subprocess-env.js`：子进程代理环境变量的设置与精确恢复；
- `src/management.js`、`src/management-service.js`：管理页的配置转换、校验和凭据读写；
- `src/host-routes.js`：Web 设置页使用的 HTTP 路由；
- `src/dsh-go-panel.js`：dsh-go 原生面板的视图、数据与动作；
- `client.js`：Web 客户端设置页（由模块加载器加载，无需构建）。

测试通过 `test/register-hooks.mjs` 在 DSH 进程外解析安装自带的 `undici` 与 `@deepseek-ai/schemastery`：

```sh
node --import ./test/register-hooks.mjs --test test/*.test.js
```

dsh-go 原生面板可以用自带检查器验证（工作区开发时需让 `undici` 与 schemastery 从 DSH 安装解析）：

```sh
NODE_OPTIONS="--import=./test/register-hooks.mjs" DSH_DIR=/opt/dsh/node_modules/@deepseek-ai/dsh \
  node /root/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load --app 2.3.2
```

## English quick reference

DSNet Proxy is a DSH plugin (compatible with `engines.dsh: ^0.3.0-rc.2`) that routes Host-process and spawned subprocess outbound HTTP(S) traffic by domain suffix or literal IP/CIDR. Defaults: `socks5-local` (`socks5://127.0.0.1:10808`) as `defaultProxy`, `http-local` (`http://127.0.0.1:10808`) as the alternative, and rules for Google/Gemini, ChatGPT/OpenAI, and GitHub-related domains. Unmatched targets go direct; loopback, unspecified, and proxy-endpoint addresses always go direct; the most specific domain suffix or CIDR wins and ties keep rule order. Host transports use undici's global dispatcher and the default `node:http`/`node:https` agents; subprocesses receive standard proxy environment variables pointing at a loopback filtering proxy that applies the same rules, and the variables are restored when the plugin stops. HTTP proxies tunnel HTTPS and Node-module requests with `CONNECT` carrying the target hostname (undici may send absolute-form for plain HTTP targets); SOCKS5 sends the domain to the proxy; local DNS is not used for proxied targets. A failed proxy connection fails the request without falling back to direct. Configuration is validated as a whole in the `dsnet-proxy` row of the profile's `cordis.patch.yml`. A Web settings section and a dsh-go native panel let you view and edit the default proxy endpoint (URL plus username/password stored in the DSH credential store) and the proxied domain list; editable fields are volatile and commit in place without changing the subprocess filter proxy port. Already-running child processes, clients that ignore proxy environment variables, raw TCP/UDP, SSH, WebSockets, workflow/PTC code, explicit custom dispatchers/agents (including `agent: false`), and third-party code that ignores the global dispatcher/agents are outside its scope. See the Chinese sections above for the complete config and limitations.
