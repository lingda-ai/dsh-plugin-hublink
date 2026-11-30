# 运维手册（hublink 0.1.0）

## 1. 数据落在哪

| 路径 | 内容 | 备份策略 |
| --- | --- | --- |
| `~/.dsh/credentials/hublink.json` | 机器密钥（0600） | **不备份、不 rsync、不进 git** |
| `~/.dsh/telemetry/hublink-outbox.jsonl` | 待发送事件（append-only） | 可备份，恢复后会自动补投 |
| `~/.dsh/telemetry/hublink-policy.json` | 上次拉到的策略 + etag | 可丢，下次轮询重建 |

凭证与 spool 同目录时插件拒绝启动——这是为了避免"备份顺手把密钥带走"。

## 2. 日常检查（三条命令）

```bash
hublink status   # pending 是否在增长、策略版本是否更新
hublink doctor   # 五项自检
hublink flush    # 立刻推一次，确认链路通
```

判据：
- `pending` 稳态应小于 1 个 flush 周期的产量（默认 60s）。
- 持续增长但 `doctor` 的 hub 可达是 ✓ → 看 hub 侧是否 429/413。
- `oldestSeconds > 86400` → 说明一天没送出去，先查网络，再看 hub 日志里的 `invalid_key`。

## 3. 吊销与换机

1. 控制台「机器」页吊销 → 该机所有 `/ingest`、`/policy` 立刻 401。
2. 机器侧数据**不会丢**：`flush` 返回 `needsReenroll: true`，事件留在 outbox。
3. 控制台重新签发令牌 → `hublink enroll --token ...` → `hublink flush` 补齐。

不要做的两件事：
- 不要手工删 outbox"清干净"——那等于承认少报。
- 不要把凭证文件复制到另一台机器"图省事"——指纹绑定会失效，且两台机器共用一个 key 会让归因错乱。

## 4. 采集口径

| 字段 | 来源 | 缺失时 |
| --- | --- | --- |
| `tokens.in/out/cacheRead` | 上游记录 | 记 0（token 数是可加量，0 不会污染金额） |
| `cost.amount` | 上游（ledger 算好的） | **不写该字段**，hub 记 `cost_unknown` |
| `attribution.tool/plugin/configVersion` | 上游 | 留空 |

金额只由 hub 算一次，插件不重算价表——两套价表跑一段时间必然对账不一致。

## 5. 升级与回滚

- 升级：`dsh plugin add @lingda-ai/dsh-plugin-hublink@<新版>`，重启后自动加载。
- 回滚：装回旧版本即可；outbox 格式带 `eventId`，跨版本兼容。
- 跨大版本（0.x → 1.x）会改 outbox 结构时，README 会写明迁移命令。

## 6. 已知未验证项

`ctx.sessionTelemetry` 的注册方法名（`register` / `addBackend` / `use`）在宿主 0.1.7-rc.2 上未逐一验证。
插件三个都试，失败会打印一行日志并降级到 `ledger` 会话级补采。真机首次启动后看日志里有没有
`已挂载 sessionTelemetry 后端` 即可确认。
