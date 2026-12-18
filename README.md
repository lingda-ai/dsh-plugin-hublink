# 链路 HubLink · 空港套件

> **空港套件 · Skyport Agent Ops**
> 本包是套件里的「链路 HubLink」（审计归集）。套件给 Agent 工位一套治理组件：账本（成本）· 航油（预算）· 黑匣子（回放）· 塔台（值守）· 链路（审计归集）· 机库（回滚）· 空港（总览）；七件共用同一份价格表、同一套审计口径。
> 单机五件一次装齐（空港/账本/航油/黑匣子/机库）：`dsh plugin --profile web add @lingda-ai/dsh-plugin-skyport-kit`；塔台与链路单独装。
> **能力边界**：本身不产出看板，看板在 Hub 控制台；零运行时依赖。
>
> 同套件：[账本](https://github.com/lingda-ai/dsh-plugin-ledger) · [航油](https://github.com/lingda-ai/dsh-plugin-quota) · [黑匣子](https://github.com/lingda-ai/dsh-plugin-replay) · [塔台](https://github.com/lingda-ai/dsh-plugin-tower) · [链路](https://github.com/lingda-ai/dsh-plugin-hublink) · [机库](https://github.com/lingda-ai/dsh-plugin-vault) · [空港](https://github.com/lingda-ai/dsh-plugin-skyport)
>
> *Suite: cost, budget, replay, watch, audit relay, rollback and one overview pane — one price table, one audit trail. Works standalone on one machine; cross-machine aggregation and central policy require the Hub console (via `hublink`).*


> **收录声明 / Listing statement**：本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
> This project authorizes DSH Plugin (https://dsh-plugin.org/) to list this repository and display its plugin information.
> 分类 / Category：集成与连接（`integration`）
>
> 包名：`dsh-plugin-hublink`（2026-12-18 起改为无 scope 包名；旧包 `@lingda-ai/dsh-plugin-hublink` 已弃用，settings 里的旧配置键仍兼容）。

**采集中继**（空港套件 · 链路）：把本机 DeepSeek Harness 的用量、策略与权限门判定上报到 Hub，并把 Hub 规则下发到本地。零运行时依赖。

## 在 DSH Desktop 里长什么样

![空港套件五个面板的位置](https://cdn.jsdelivr.net/gh/lingda-ai/dsh-plugin-hublink@main/docs/assets/panel-map.png)

> 布局示意：链路本身不占面板，它把面板背后的用量、策略与权限判定送往 Hub；在空港驾驶舱里体现为数据来源。真实渲染随版本与窗口宽度调整。

和它常一起装的是：[空港](https://github.com/lingda-ai/dsh-plugin-skyport) 与 [账本](https://github.com/lingda-ai/dsh-plugin-ledger)；单机面板侧可先用元包 [空港套件](https://github.com/lingda-ai/dsh-plugin-skyport-kit)。

## 它做什么

三件事，且只有三件：

1. **采**：挂载官方 `ctx.sessionTelemetry` 后端（`sharing: "full"`），每条 canonical 事件变一条记录；没有该 seam 的宿主降级为读 `ledger` 的会话级快照。
2. **存**：append-only outbox（`~/.dsh/telemetry/hublink-outbox.jsonl`），断电不丢，坏行跳过不拖死队列。
3. **送**：批量（≤200 条 / ≤1MB）、幂等（`eventId` 写盘时固定，重发不变）、失败分类（401 不重试不丢数、413 拆批、400 丢批记账、429 按 Retry-After 退避）。

**它刻意不做**：面板、图表、额度拦截。拦截必须在 LLM 网关，插件侧拦不住；面板由 hub 控制台做，重复做只会出现"两个金额"。

## 三条红线

| 红线 | 实现 |
| --- | --- |
| 不传对话内容 | 白名单投影，只输出 model / tokens / cost / tool / configVersion / plugin；消息类事件直接不采 |
| 金额未知不写 0 | 拿不到金额就不写 `cost` 字段；写 0 会被 hub 算成"已知 0 元"，比缺数据更坏 |
| 密钥不进备份 | 只落 `~/.dsh/credentials/hublink.json`，目录 0700 / 文件 0600；与 spool 同目录直接拒绝启动 |
| 不存 IP | 区域只由时区与语言推出（`cn` / `greater-china` / `overseas-zh` / `overseas`），走 HTTP 头，不落库明文网络地址 |

## 安装

```bash
# 与空港套件其它插件同一方式
dsh plugin --profile web add dsh-plugin-hublink
```

插件入口导出 `apply(ctx)`；装好之后在 DSH 的插件中心就能看到它的面板，卸载不影响宿主里其它插件。

或离线安装（无网络环境）：

```bash
pnpm add dsh-plugin-hublink --offline
```

## 纳管（一次性）

在 hub 控制台「机器」页签发令牌（10 分钟、单次、绑指纹），然后：

```bash
hublink enroll --hub http://10.0.0.8:3000/agentops/api/openapi --token lda_enr_xxx
```

成功后会写入凭证文件并打印 `machineId` / `keyId`。**密钥明文只出现这一次**，hub 侧只存哈希。

## 区域标签（0.2.0）

上报里多一个 `region`，用来回答"这批安装在国内还是国外"。**它由时区与语言推出来，不采 IP**：存 IP 就落入个人信息范围，企业过审批时第一个被问的就是这条，而云主机、VPN 又让 IP 归属地本身不准。

四档口径：

| 值 | 判定 | 用途 |
| --- | --- | --- |
| `cn` | 大陆时区，或 UTC+8 且语言为中文 | 人民币定价、国内文档 |
| `greater-china` | 港/澳/台时区，或 UTC+8 但语言不是中文 | 单列，支付渠道与大陆不同 |
| `overseas-zh` | UTC+8 之外的中文用户 | 海外华人，按中文服务 |
| `overseas` | 其余 | 英文文档与外币定价 |

标签走 `X-Hublink-Region` / `X-Hublink-Lang` / `X-Hublink-Tz` 三个请求头，不进事件体——事件体是严格白名单，多一个键就会整条被拒，而服务端对不认识的请求头是忽略。

关掉：配置里把 `collect.region` 设为 `false`，插件不再发这三个头，其余上报不变。

## 配置（`~/.dsh/settings.json`）

```json
{
  "hublink": {
    "hubUrl": "http://10.0.0.8:3000/agentops/api/openapi",
    "machineId": "build-01-a1b2c3",
    "flushIntervalSeconds": 60,
    "policyIntervalSeconds": 300,
    "batchSize": 100,
    "collect": { "region": true }
  }
}
```

`hubUrl` 填到 `.../api/openapi` 为止，插件自己拼 `/ingest`、`/policy`、`/enroll`。

路径以 hub 实际挂载为准：平台把扩展控制器挂在 `/<identifier>/api/<path>`，agentops 就是 `/agentops/api/openapi`。如果前面有网关或反代统一加了 `/extension` 前缀，再写成 `/extension/agentops/api/openapi`；填错的表现是 `404` 或拿到一段 HTML（SPA fallback）。

生产环境两种写法：

- SaaS：`https://api.lingport.lingda-ai.com/agentops/api/openapi`
- 私有化：`https://hub.<客户内网域名>/agentops/api/openapi`（无反代时 `http://10.0.0.8:3000/agentops/api/openapi`）

`hubUrl` 缺失或非法时插件拒绝启动（宁可起不来，也不要半套配置静默跑，导致 spool 无限增长）。

## 成本护栏（0.3.0）：装上就省

插件现在不只上报，还会在**每次模型调用前**向 hub 问一次路由（`POST /route`）：

- 预算正常：按原模型调用；
- 到达告警线或超限：把本次调用的模型换成 hub 下发的降级目标（如 `deepseek-flash` → `deepseek-v4-mini`）；
- 超限且策略为硬拦：hub 返回 402，插件抛错终止本次调用（`blockOnExhausted: false` 可改为只记录）；
- hub 连不上、超时、返回异常：**按原模型放行**，绝不因为护栏故障打断会话。

实现挂在 `agent/pre-step`（prepend）：DSH 在 pre-step 之前就固定了本次模型，所以必须在这个钩子里改 `modelSelection` 并落一条 `model/selection`，本次请求和后续轮次都用降级模型。改 `agent/request` 已经太晚，宿主会直接报 “proposed … after step preparation fixed”。

```json
{
  "hublink": {
    "guard": {
      "enabled": true,
      "blockOnExhausted": true,
      "prices": {
        "deepseek-v4": { "input": 3, "output": 6 },
        "deepseek-v4-mini": { "input": 1, "output": 2 }
      }
    }
  }
}
```

`prices` 单位是「元 / 百万 tokens」，只用于把**原模型应付金额**算出来附在事件上（`routing.baselineAmount`），hub 用「原模型应付 − 实付」核算实测节省；它不是计费价表，改价不影响账单。价表不认识的模型不会编造金额，事件照常上报，只是不算节省。

决策缓存 15 秒，成功降级会按 session 记一条证据（保留 10 分钟）；采集侧生成事件时若命中，就附上 `routing: { requestedModel, effectiveModel, baselineAmount, priceVersion }`。hub 端只信 `cost.amount` 与这条证据，不自己推算。

## 权限门联动（0.2.2）

hublink 不做第二套拦截，只接 `dsh-perm-gate` 的两端：规则从 hub 策略的 `gate.rules` 写进 perm-gate 的 `rulesFile`，判定从它自己的 `events.jsonl` 按字节增量归集回 hub，在 hub 能查到"谁拦了什么"。

```
hublink gate sync   # 拉策略 → 写 ~/.dsh/perm-gate/rules.yml（内容变了才写，旧文件备份 .bak-<时间>）
hublink gate watch  # 增量上报 events.jsonl（默认每 60s，--once 只跑一轮）
hublink gate status # 规则是否存在 / offset / 近 7 天 auto|ask|deny 分布
```

- 上报失败**不推进 offset**，宁可重发也不丢审计；hub 按 `eventId`（行内容 sha256）幂等。
- 只读 perm-gate 自己写的事件，不 hook 它的判定逻辑；`enabled: false` 可整段关掉。
- 半行 JSON 留在文件里等下一轮，不会把写了一半的事件发出去。

## CLI

```bash
hublink status   # 机器、密钥指纹、待发条数、策略版本
hublink flush    # 立即投一批（键盘前的排障手段）
hublink doctor   # 五项自检：配置 / 凭证权限 / 已纳管 / spool 可写 / hub 可达
hublink logout   # 只删本地凭证，hub 侧记录需在控制台吊销
```

## 故障处理对照

| 现象 | 含义 | 处置 |
| --- | --- | --- |
| `401 invalid_key` | 密钥被吊销或无效 | 数据留在 outbox；控制台重新签发令牌 → `enroll` → 继续投，不丢 |
| `413 batch_too_large` | 批次超限 | 自动拆半重投（本地也会按字节预切） |
| `400 unsupported_schema` | 版本不匹配 | 升级插件或 hub，不要改 body 硬凑 |
| `429` | 上报过频（服务端 60 req/min） | 按 `Retry-After` 退避，不并发堆请求 |
| `pending` 持续增长 | hub 不可达 | 正常：本地继续攒，恢复后一次补齐；超过 7 天看 `doctor` |

## 与 hub 的契约

> 0.1.3 起兼容平台的统一响应包装：hub 可能返回 `{ code, message, data }`，客户端取 `data` 优先，扁平响应照旧可用；`enroll` 同时接受 200 与 201。

- `POST {hubUrl}/ingest` — `X-API-Key`，202 返回 `{accepted, duplicated, rejected}`
- `GET {hubUrl}/policy` — `If-None-Match`，304 复用缓存
- `POST {hubUrl}/enroll` — 一次性令牌换密钥，201 返回 `{machineId, key, keyId}`

幂等键在服务端是 `(tenant, machine, session, step_seq)`；客户端只保证同一批重发时 `eventId` 不变。

## 已知边界

- `sessionTelemetry` 的注册方法名在宿主上是 `register` / `addBackend` / `use` 三者之一，插件三个都试；当前版本是按源码推断，**未在真机 DSH 0.1.7-rc.2 上验证**。降级路径（ledger）已验证。
- 官方 seam 默认是"完整事件镜像"（assistant/message 带全文），所以脱敏规则是前置条件而非可选项；没有规则时本插件不启动采集。
- 未接网关熔断：`executor=gateway` 时插件仍只提示，真正阻断在 LLM 网关（P1）。

## 本地自测

```bash
pnpm test                      # 37 项：脱敏/outbox/批规划/单位/e2e
node scripts/mock-hub.mjs      # 起一个行为一致的 mock hub，打印一次性令牌
```

e2e 用真 HTTP + 真文件跑完整链路：纳管 → 采集 → 投递 → 重投（全 duplicated）→ 策略 304 → 吊销 401 不丢数 → 重新纳管续投。

## 装不上？进群

- 微信搜一搜公众号 **「林正深研」**（ID `linzhengview`），关注后回复 **「群」** 拿入群方式（公众号码是静态码，不会过期）
- 用法问题请开 [Discussions](https://github.com/lingda-ai/dsh-desktop/discussions)，答案能被搜到，不用在群里反复问

## 许可

Apache-2.0。灵搭（LingDa）自有产品，署名与收款主体为灵搭。
