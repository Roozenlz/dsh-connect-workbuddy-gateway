# dsh-connect-workbuddy-gateway

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-plugin-2f6df6)](https://github.com/deepseek-ai/deepseek-harness)
[![Requires dsh-connect-workbuddy](https://img.shields.io/badge/requires-dsh--connect--workbuddy-25c6a4)](https://github.com/dingminhua/dsh-connect-workbuddy)

把 [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy) 提供的
WorkBuddy 模型（国内版 + 国际版）开放成一个 **HTTP API**，四种最常用的协议共用一个
base URL，本机可用，也可以按需分享给同网段的其他设备。

**每把 API key 勾选自己要对外提供的模型**，重名自动加账号后缀；推理档位由客户端自己
选。全部在 DSH 的 **设置 → WorkBuddy 模型网关** 里点选管理。

几个关键性质：

- **地址固定。** 网关自己监听一个端口（默认 `8790`），不跟着 DSH 的端口漂移 ——
  下游应用配置一次就够了
- **清单跟着上游走。** 候选条目就是你在 `dsh-connect-workbuddy` 卡片里勾上的模型；
  上游取消勾选或下架，这里同步退场
- **鉴权只有 API key。** 没有「关闭鉴权」开关；设置页接口另有 loopback 闸门
- **零依赖零构建。** 源码就是发布物，不需要打包步骤

```
你的应用（Codex / Claude Code / Cline / 任意 SDK，本机或局域网）
        │  OpenAI Chat · OpenAI Responses · Anthropic Messages · Gemini
        ▼
  dsh-connect-workbuddy-gateway        ← 本插件：协议转换 + 按 key 的模型清单
        │
        ▼
  dsh-connect-workbuddy        ← 负责登录、凭据、换号、渠道指纹、积分
        │
        ▼
  WorkBuddy 上游网关
```

---

## 两种角色

装好之后在 **设置 → WorkBuddy 模型网关 → 运行模式** 里二选一。两种角色做的事完全
不同，配置项也完全不重叠 —— 选了一种，另一种的配置会被整块隐藏。

| | **从上游插件获取**（默认） | **接入其他设备** |
|---|---|---|
| 角色 | 发送方 / 生产者 | 接收方 / 消费者 |
| 模型来自 | 本机的 `dsh-connect-workbuddy` | 另一台电脑上的本插件 |
| 对外提供 API | ✅ 是（自己监听端口） | ❌ 不监听 |
| 局域网发现应答 | ✅ 是 | ❌ 不应答 |
| 需要装上游插件 | **需要** | **不需要** |
| 需要 WorkBuddy 账号 | 需要 | **不需要** |
| 设置页显示 | 端口、局域网、配对、来源校验 | 只有「接入其他设备」 |

**接入方不需要装 `dsh-connect-workbuddy`。** 上游能力全在发送方那台机器上，接收方
只是通过 HTTP 用它的模型。

---

## 快速开始

### 发送方：先装模型来源

> 走「接入其他设备」的话**跳过这一步**，那台机器不需要上游插件。

本插件**不登录 WorkBuddy**，全部上游能力来自
[`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy)：

```bash
dsh plugin install dsh-connect-workbuddy
```

装好后在 **设置 → dsh-connect-workbuddy** 里确认已登录至少一个账号。

### 两种角色都装本插件

在 DSH 的 **Plugins → Add plugin** 输入框里填以下任一形式即可安装
（插件管理器的 `inspect` 支持注册表包名、Git 地址、tarball 与本地目录）：

**A. 从 Git 仓库（当前可用，推荐）**

```
https://github.com/Roozenlz/dsh-connect-workbuddy-gateway
```

**B. 从本地目录**

```bash
git clone https://github.com/Roozenlz/dsh-connect-workbuddy-gateway
# 然后在 Add plugin 里填这个目录的绝对路径
```

**C. 从 npm**

```
dsh-connect-workbuddy-gateway
```

> 已发布：`1.0.1`（`latest`）。`1.0.0` 也在，两者的差别只是发布渠道，功能相同。

**D. 从插件市场**

DSH 的 **Plugins → Discover** 只显示已配置索引源里的条目。本插件尚未出现在任何
公共索引中；要让它出现在「Discover」里，需要有人维护索引并把本插件列进去。

### 发送方：拿到地址与 key

> 「接入其他设备」不需要这一步 —— 地址和 key 由对方在你批准后自动给到。

1. 打开 **设置 → WorkBuddy 模型网关**
2. 页面顶部按协议分行给出 **Base URL**，点复制
3. 在 **API keys** 里选一把（首次启动已自动建好 `default` 并勾上全部模型），
   点 **显示明文** 拿到 secret

```bash
curl http://127.0.0.1:8790/v1/chat/completions \
  -H "Authorization: Bearer wbg-..." \
  -H "Content-Type: application/json" \
  -d '{"model":"<从 /v1/models 里选>","messages":[{"role":"user","content":"你好"}]}'
```

---

## Base URL

网关**自己监听一个固定端口**，默认 `8790`。

| 协议 | Base URL | 客户端示例 |
|---|---|---|
| OpenAI Chat Completions | `http://127.0.0.1:8790/v1` | Codex、Cline、任意 OpenAI SDK |
| OpenAI Responses | `http://127.0.0.1:8790/v1` | Codex（`wire_api = "responses"`） |
| Anthropic Messages | `http://127.0.0.1:8790` | Claude Code（`ANTHROPIC_BASE_URL`） |
| Gemini | `http://127.0.0.1:8790` | Google GenAI SDK |

为什么 Anthropic 和 Gemini 给根而不给 `/v1`：它们的 SDK 会自己拼
`/v1/messages`、`/v1beta/models/...`，给了 `/v1` 就拼成 `/v1/v1/messages`。

### 为什么不是 DSH 的端口

早期版本把 API 挂在 DSH 的 webServer 上，于是 base URL 跟着 DSH 的端口跑：换个启动
参数、或端口被占用后宿主自己往后挪一位，用户就得挨个改下游应用的配置。

现在网关**自己 listen**，与宿主端口解耦。端口一变，所有下游配置都得跟着改——所以它
是固定的。

### 端口被占用时

**不会自动换端口**（换了 base URL 又变了，正是要避免的事）。设置页会显示：

```
监听端口  8791  未在监听
端口被占用
端口 8791 已被其他程序占用。请在本页把端口改成另一个值（例如 8792）后保存。
```

换一个端口、保存，插件重启后在新端口上监听。改端口后下游应用的 base URL 也要跟着改
一次。

也可以直接改 profile 的那一行：

```yaml
- id: workbuddy-gateway
  name: dsh-connect-workbuddy-gateway
  config:
    port: 8790        # 1–65535
```

> **注意**：设置页接口仍挂在 DSH 的 webServer 上（浏览器要同源），所以那个界面跟着
> DSH 的地址走；**只有对外 API 在固定端口上**。

---

## 局域网访问

默认只监听 `127.0.0.1`。在设置页把 **局域网访问** 打开后，网关改绑 `0.0.0.0`，
同一网段的其他设备（手机、平板、另一台电脑）就能用这台机器的局域网 IP 调用：

```
http://192.168.31.107:8790/v1        ← OpenAI Chat / Responses
http://192.168.31.107:8790           ← Anthropic / Gemini
```

设置页会把本机局域网地址算出来，并按「用户大概想要哪个」排序（家用 `192.168.*`
在前，其次 `10.*`、`172.16-31.*`）。有多个时选**其他设备能 ping 通**的那个。

也可以直接改 profile：

```yaml
config:
  port: 8790
  allowLan: true
```

### 打开这个开关意味着什么

| | 本机（默认） | 局域网 |
|---|---|---|
| 调 API | 需要 key | **需要 key** |
| 读/改配置、看 key 明文 | 可以 | **不行**（loopback 闸门） |

具体说：

- **仍然只认 API key。** 打开局域网不会变成免鉴权。
- **设置页接口不接受非本机请求。** 局域网设备即使知道地址也调不了管理接口，
  改不了配置、看不到 key 明文。这道闸门在插件里（`loopbackOnly`）与 DSH 宿主
  各有一层。
- **端口对整个网段开放。** 同一网络里知道地址的人都能来敲门（会被 key 挡）。
  可信任的网络里再开。

> 想临时分享给别人的话，建议**新建一把只勾必要模型的 key** 再发出去 ——
> 把一把 key 发出去等于把对应额度分给他用。

---

## 接入其他设备（接收方）

两台机器上都装本插件，**发送方**开「局域网访问」，**接收方**选「接入其他设备」。

### 流程

```
接收方 [查找网关]  →  UDP 广播找到发送方（显示名字或 IP）
接收方 [申请接入]  →  发送方设置页出现一条待批准请求
发送方 [批准并分享] →  选一把 key、勾要分享的模型
接收方 [我已获得批准] →  拿到 baseUrl + key + 模型清单，接入完成
```

申请有效期 **5 分钟**，过期要重新申请。同一个申请只能被领取一次。

### 发送方批准时会发生什么

批准不是「把现有 key 发出去」，而是：

1. **新建一把专用 key** —— 独立、可单独撤销，撤销它不影响你自己的 key
2. **只包含你勾的模型** —— 且必须落在源 key 的勾选之内（界面被绕过也超不出）
3. **附带局域网地址** —— 接收方据此连过来

发送方设置页的「共享给其他设备」卡片会列出待批准请求（谁、什么时候过期）。**没有
人批准，接收方什么都拿不到** —— 请求本身不含任何凭据。

### 找不到网关时

- 确认发送方开了**局域网访问**（没开的话配对接口整体不存在，返回 404）
- 确认两台机器在**同一个网段**（`192.168.x.x` / `10.x.x.x`）
- Windows 首次启用可能需要在防火墙里放行 UDP `8791` 与 TCP `8790`
- 有多个网卡时，列表里可能同时出现真实网卡与虚拟网卡（Hyper-V、WSL、Docker）。
  插件会把虚拟网卡的地址排在后面，**优先选前一个**

### 接收方的限制

接收方**不对外分享**：它不监听、不发现、不接受配对请求，那些配置项整体消失。
一个接收方再往外分享等于把上游的额度二次转手，而且转手链条上没人能撤销中间那一跳。

---

## 路径前缀

协议端点直接挂在根路径（`/v1/chat/completions` 这种），没有自定义前缀。

> 旧版本用的 `/workbuddy-gateway` 前缀**仍然可用**（作为别名保留），已经填过的客户端
> 不会失效。

---

## 四种协议

| 协议 | 路径 | 流式 |
|---|---|---|
| OpenAI Chat Completions | `POST /v1/chat/completions` | SSE，`data: [DONE]` 结尾 |
| OpenAI Responses | `POST /v1/responses` | 命名事件（`response.*`，带 `sequence_number`） |
| Anthropic Messages | `POST /v1/messages` | SSE（`message_start` … `message_stop`） |
| Gemini | `POST /v1beta/models/{model}:generateContent`<br>`:streamGenerateContent` | SSE，每事件一整条响应 |

配套只读路由：

| 路由 | 说明 |
|---|---|
| `GET /v1/models` | **这把 key 勾选的**模型（OpenAI 形状） |
| `GET /v1beta/models` | 同上（Gemini 形状） |
| `GET /v1/accounts` | 本机 WorkBuddy 账号（只有 id 与名称，无 token） |
| `GET /healthz` | 存活信息与这把 key 当前提供的模型名 |

`/v1/models` 带上 `anthropic-version` 请求头时返回 Anthropic 形状
（`{data:[{type,id,display_name}]}`），因为 Anthropic SDK 读那一种。

---

## 鉴权

四个位置都接受（各 SDK 各用一种）：

```
Authorization: Bearer wbg-...
x-api-key: wbg-...
x-goog-api-key: wbg-...
?key=wbg-...
```

**没有「关闭鉴权」开关。** 网关监听 DSH 的 loopback 端口，而 DSH 可以
`--trusted-host` 暴露到局域网；少一个开关就少一个「忘了开」的洞。不想要某把 key
了就停用或删除它。

---

## API key 与模型清单

**没有「路由策略模式」。** 每把 key 做的就是一份勾选清单：哪些 `(账号, 模型)` 组合
要对外提供。`/v1/models` 原样返回这份清单，请求里的 `model` 按名字查表得到「用哪个
账号跑哪个模型」。

选哪个模型是**调用方**的事，插件只负责照单发货。

### 勾选界面

在 **设置 → WorkBuddy 模型网关** 里点开某把 key 的「对外提供的模型」，按账号分组勾选：

- **默认账号**按区域分成两组（国内版 / 国际版），跟随插件自己的账号选择与账号池
- **具体账号**各自一组，适合「这个模型只用那个号的额度」这类需求

### 重名怎么办

两个账号下都有 `deepseek-v4.1-flash` 时，两行同名客户端无法区分。重名的项会在名字
末尾挂后缀：

```
hy4flash-free@cn        ← 默认账号（国内版）
hy4flash-free@intl     ← 默认账号（国际版）
hy4flash-free@pony     ← 具体账号，昵称是纯 ASCII 就用昵称
hy4flash-free@#9       ← 昵称含中文/emoji，退化成序号
```

- **默认账号**没有昵称，用区域区分（`cn` / `intl`）
- **具名账号**优先用昵称，但要求纯 `[A-Za-z0-9._-]` 且不超过 24 字符
- 单条不重名时保持裸名，不加多余尾巴

**后缀必须是 ASCII**：模型名会被塞进请求体、配置文件、甚至 shell 命令行，把
`ฅ՞•ﻌ•՞ฅ` 这种字符放进去，总有一环会炸。

名字是稳定的：同样的勾选永远得到同样的名字，客户端缓存不会因刷新而失效。

### 候选条目的来源

勾选列表的候选**只来自上游插件自己的两个 provider**（`workbuddy` 国内版 /
`workbuddy-global` 国际版），并且**按上游当前目录走**——也就是用户在
`dsh-connect-workbuddy` 卡片里勾上的那些模型。

两者不是各管一段：上游取消勾选的模型不会出现在这里，上游新开的会自动出现。

> 早先这里用「provider id 以 `workbuddy` 开头」来认上游通道，把另一个插件的
> `workbuddy-remote` 也算进来了。它的模型 id 带 `cn:` 前缀，于是候选里混进六条
> 形如 `cn:deepseek-v4.1-flash` 的假条目，和真的 `deepseek-v4.1-flash` 并列——
> 界面上分不出来，勾了还会调用失败。现已改为精确匹配那两个路由。

### 勾选会跟着上游退场

勾选是**落盘**的，上游模型目录是**活的**。所以每次读到上游目录时，会做一次对账：

| 情况 | 处理 |
|---|---|
| 上游取消勾选 / 模型下架 | 这条勾选**剪掉**，不再对外提供 |
| 上游重新开启 | 重新出现在候选里，等你勾 |
| 上游这次没读成功 | **保持原样**，不清空 |

对账按 `(区域, 模型)` 而不是按名字：`deepseek-v4.1-flash` 可能两个区都有，
只消失其中一个区时，另一个区的勾选要留着。

两处都会生效：`/v1/models` 不再宣称提供已消失的模型，打开设置页时配置文件也会被
就地清理——否则勾选界面会一直列着那些其实已经没有的条目。

### 账号不可用会同步

**勾选列表与上游同步。** 上游插件把「这个账号现在能不能用」记在
`$DSH_HOME/.workbuddy-pool.<region>.json` 里。每次打开设置页（以及之后每 30 秒）都会
重读这份状态：

| 情况 | 处理 |
|---|---|
| 限流中、账号被限制 | **从可勾选列表移除** |
| 冷却已过（`retryAtMs` 已过期） | 视为可用，**自动回到列表** |
| 上游又写回失败 | 立刻再变不可用 |

不可用的账号仍列在账号表里（带原因与恢复时间），不会凭空消失。已经勾了它的 key
会得到一条提示「请求会失败，账号恢复后自动生效」——不替你删勾选，因为那可能只是
暂时不可用。

### 推理档由客户端决定

插件**不替客户端选档位**。`/v1/models` 只声明「这个模型支持哪几档」：

```json
{ "id": "deepseek-v4.1-flash", "reasoning": true,
  "reasoning_efforts": ["low", "high", "max"] }
```

客户端发来的 `reasoning_effort` 原样透传给上游。上游没声明档位时给空数组，
客户端就不会显示一个假的选择器。

### 请求里的 model

必填（清单多于一项时）。它必须是 `/v1/models` 返回的 `id` 之一 —— 也就是可能带
`@pony` 这类后缀的那个名字。插件也宽松接受裸模型 id，但仅当清单里恰好只有一项用
这个 id（否则无法判断用户指的是哪个账号）。

写了清单外的名字会返回 404，并在错误信息里列出这把 key 能选什么。

---

## 模型条目的字段

客户端「获取模型列表」不只是拿 id：它要上下文窗口、输出上限、模态来填自己的表单。
所以每条都**永远给出数值**（上游没报就用保守默认值并标记）：

| 字段 | 说明 |
|---|---|
| `id` | 客户端填进请求 `model` 的那个名字（含重名后缀） |
| `display_name` / `name` | 菜单显示名 |
| `model` | 上游真实模型 id（重名时与 `id` 不同） |
| `context_window` 等 | 上下文上限，同时给出 `contextWindow` / `context_length` / `context_tokens` / `max_context_tokens` / `max_input_tokens` / `limit.context` |
| `max_output_tokens` 等 | 输出上限，同时给出 `maxTokens` / `max_completion_tokens` / `limit.output` |
| `input_modalities` | `["text"]` 或 `["text","image"]` |
| `supports_vision` | 是否接受图片 |
| `reasoning_efforts` | 可用推理档列表 |

缺失时用 `128000`（上下文）/ `8192`（输出），并带 `*_defaulted: true` 说明是估的。
与 [cc-switch](https://github.com/farion1231/cc-switch) 的「模型映射」表字段对齐，
所以它的「获取模型列表」能直接读到这些值。

---

## 设置页能做什么

**设置 → WorkBuddy 模型网关**：

顶部先选**运行模式**，下面按模式显示对应的配置。

发送方（从上游插件获取）：

- 四种协议各自的 **Base URL**（一键复制）
- **新建 / 显示明文 / 重置 / 删除** key
- 每把 key：名称、启停，以及**按账号分组的模型勾选**（带搜索、全选、清空）
- 直接列出「客户端会看到的名字」，重名后缀一目了然
- 账号不可用时给出警告条与恢复时间
- **监听端口**：查看当前端口与监听状态，端口被占用时在此改
- **局域网访问**：一键开关，并列出其他设备该填的地址
- **共享给其他设备**：批准配对请求、设置本机名称
- **网页来源校验**：三档策略
- 底部一条 `curl` 示例

接收方（接入其他设备）：

- **查找网关 / 申请接入 / 我已获得批准**
- 已接入网关的列表（地址、模型、刷新、断开）

两种模式都有：

- **存储位置**：查看并修改配置目录

### 存储位置

配置目录**可以自定义**，在设置页底部的「存储位置」里改：

| 填什么 | 解析成 |
|---|---|
| 留空 | `$DSH_HOME/dsh-connect-workbuddy-gateway/`（默认，目录名与包名一致） |
| 相对路径（`my-keys`） | `$DSH_HOME/my-keys/` |
| 绝对路径（`D:\keys`） | 原样使用 |

`keys.json` 落在这个目录里，权限 600，只存本插件自己的 key 与勾选清单，
**不含任何 WorkBuddy 凭据**。

两项注意：

- **换目录不会搬数据。** 原目录里的 key 仍在原目录，新的空目录里没有它们。设置页
  保存时会明确提示这一点。
- 改这一项写进的是**插件配置**（profile 的 `cordis.patch.yml`），不是 `keys.json`
  —— 让 `keys.json` 描述「`keys.json` 自己在哪」是自相矛盾的。插件会重启一次来
  应用新值。

也可以直接改 profile 里的那一行：

```yaml
- id: workbuddy-gateway
  name: dsh-connect-workbuddy-gateway
  config:
    dataDir: D:\keys          # 留空或删掉这一行 = 用默认
```

---

## 与 dsh-connect-workbuddy 的关系

> **本插件不登录 WorkBuddy，也不持有任何 WorkBuddy 凭据。**

它是 [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy)
（作者 [@dingminhua](https://github.com/dingminhua)，MIT）的**协议转换层**：

| 能力 | 由谁负责 |
|---|---|
| WorkBuddy 登录、OAuth、加密凭据解密 | `dsh-connect-workbuddy` |
| 账号池、自动换号、冷却与可用性探测 | `dsh-connect-workbuddy` |
| 上游渠道指纹、`11128` 救助、错误分类 | `dsh-connect-workbuddy` |
| 模型目录与积分倍率、每日签到 | `dsh-connect-workbuddy` |
| 四种对外协议的请求/响应转换 | **本插件** |
| 按 API key 的模型勾选与多 key 管理 | **本插件** |
| 设置界面、key 生成与轮换 | **本插件** |

没有 `dsh-connect-workbuddy` 时本插件装得上但**发不出请求**：它会明确报
`no workbuddy provider is registered`。

### 两条通道

**宿主通道（勾选里账号为空的那条）**：请求翻译成 DSH 的 `GenerateOptions`，交给
`dsh-connect-workbuddy` 注册的 adapter。换号、渠道指纹救助、context rescue、积分统计
全部免费继承。

**直连通道（勾选了具体账号的那条）**：复用插件导出的 `WorkBuddyCredentialStore` /
`WorkBuddyUpstreamClient` / `createWorkBuddyShim` 组装一套只属于网关的 loopback shim，
再点名账号。上游协议一行没重写，只由网关决定「谁付这次请求」。

---

## 友链

- **[dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)** —
  WorkBuddy 接入 DeepSeek Harness 的完整方案。本插件全部上游能力都来自它。
- **[cc-switch](https://github.com/farion1231/cc-switch)** — 跨平台 AI CLI 配置管理器。
  本插件的模型列表字段与它的「模型映射」表对齐。
- **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** — 本插件运行其上的宿主。
- 上游协议文档：[OpenAI Chat](https://platform.openai.com/docs/api-reference/chat) ·
  [OpenAI Responses](https://platform.openai.com/docs/api-reference/responses) ·
  [Anthropic Messages](https://docs.anthropic.com/en/api/messages) ·
  [Gemini generateContent](https://ai.google.dev/api/generate-content)

---

## 已知边界

- `count_tokens` 返回 `0`：WorkBuddy 上游没有该端点，本地估算没有意义。
- **模型名不承载配置。** 名字里唯一可能出现的附加信息是重名后缀（`@pony`），它纯粹
  是给客户端区分用的显示名，解析时会被剥掉。
- 图片只接受 data URL / base64。网关在 loopback 上，代抓远端 URL 等于开一个无鉴权的
  SSRF 出口。
- Responses 的 `previous_response_id` / `store` 未实现：网关无状态，历史由调用方每次带全。
- Gemini 流式的思考增量与正文合并输出：Gemini 的流式思考协议不是一个事件一个 `thought` 标记。
- 账号可用性来自上游的池状态文件。「冷却已过」只说明冷却期结束，不代表上游一定接受
  这个账号；真实可用性由下一次请求决定。
- **勾选清单只在读到上游目录时对账。** 上游不可达的那一次会沿用上一次的目录，
  所以上游刚下架某个模型后，这边可能要等下一次成功读取才会剪掉。
- **局域网模式是明文 HTTP。** 没有 TLS：同一网段的人能抓包看到请求内容与 API key。
  只在可信任的网络里开；需要跨不可信网络时，前面自己套一层反向代理与 TLS。
- 设置页接口只接受 loopback。所以从另一台设备打开 DSH 页面时，**看不到网关的设置
  卡片** —— 这是有意的，那些接口能读 key 明文、能改配置。

---

## 开发

```bash
# 离线自测：假 ctx（假 webServer / llm / attachments），不花钱、不需要真实凭据
node tests/harness.mjs
```

覆盖 327 项：首次建 key 与惰性补选、鉴权、模型勾选与清单投影、重名后缀（区域 / 昵称 /
非 ASCII 序号）、跨区同名、按名字路由、推理档透传、**固定监听端口与占用提示**、**局域网分享与接入**、**两种角色模式**、
并行工具调用按 index 分组、
Responses 流的规范校验（`sequence_number`、part 一致性、terminal 的 output 顺序）、
上游失败与断流的诚实报告、账号可用性与恢复、四种协议的流式与非流式、工具调用三方言、
图片输入。

`tests/responses-spec.mjs` 是独立写的 OpenAI Responses 流校验器，对着故意做坏的流
验证过它确实会报错。

---

## 发布

本包**零依赖、零构建**：源码就是发布物，不需要打包步骤。发布分两种方式。

### 方式一：GitHub Actions 自动发布（推荐，无 token）

推一个与 `package.json` 版本号一致的 tag：

```bash
# package.json 里是 1.0.1 就推 v1.0.1
git tag v1.0.1
git push origin v1.0.1
```

`.github/workflows/publish.yml` 会校验 tag 与版本一致、跑一遍自测，然后发布。

**凭据走 OIDC，仓库里不存任何 npm token。** 已验证可用：`1.0.1` 由 CI 发布，npm 记录的
发布者是 `GitHub Actions` 而不是某个账号。配置方式：

> `https://www.npmjs.com/package/dsh-connect-workbuddy-gateway/access`
> → Trusted Publisher → GitHub Actions
>
> | 字段 | 值 |
> |---|---|
> | Organization | `Roozenlz` |
> | Repository | `dsh-connect-workbuddy-gateway` |
> | Workflow name | `publish.yml` |
> | Environment | 留空 |
>
> 勾选 `npm publish` 权限。配好后状态是 **Pending validation**，成功发布一次才会变成已验证。

**关于日志里的 `NODE_AUTH_TOKEN`**：GitHub 会为 `actions/setup-node` 注入一个脱敏占位值，
日志显示为 `XXXXX-XXXXX-XXXXX-XXXXX`。那不代表仓库里存了 token —— `gh secret list` 为空
即可确认。真正生效的凭据是 OIDC 当场换取的。

为什么不用 token：npm 已宣布「绕过 2FA 的 token」将在 2027 年 1 月起不能用于发布，
而且长期 token 一旦泄漏就等于交出发布权。

### 方式二：本地手动发布

```bash
npm publish --registry=https://registry.npmjs.org/ --access public
```

需要先 `npm login`，或在本机准备好带 publish 权限的凭据。`package.json` 里的
`publishConfig.registry` 已指向官方源——本机默认源常被设成镜像（如 npmmirror），
镜像只读、不接受 publish。

### 发布前检查

```bash
node tests/harness.mjs      # 全绿再发
npm pack --dry-run          # 看清会打包哪些文件
```

### npm 的两条硬限制

这两条都实际踩过，发布流程设计时绕不开：

1. **新包首次发布要过审核。** npm 会先放一个 `0.0.0-stage` 占位版本，真实版本
   「awaiting a staged release」。审核通过前 `npm i <包名>` 装到的是占位符。
2. **整包删除后有 24 小时冷却。** 删掉整个包之后，同名包 24 小时内不能重新发布：

   ```
   403 dsh-connect-workbuddy-gateway cannot be republished until 24 hours have passed
   ```

   只删单个版本时，该版本号也会在 24 小时内不可重用。

另外，**绕过 2FA 的 granular token 只能发布**，不能 unpublish、改包权限或配置
trusted publisher——这类「账号变更」操作必须在 npm 网页上完成并验证安全密钥。


## License

[MIT](LICENSE)
