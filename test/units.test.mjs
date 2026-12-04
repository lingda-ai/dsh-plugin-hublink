import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { normalizeConfig } from "../lib/config.js"
import { checkPermissions, deleteCredentials, loadCredentials, maskCredentials, saveCredentials } from "../lib/credentials.js"
import { backoffSeconds, classify } from "../lib/http.js"
import { evaluateBudget } from "../lib/policy.js"
import { toEnvelope } from "../lib/collect.js"

test("配置：缺 hubUrl / machineId 直接判不通过", () => {
    const result = normalizeConfig({})
    assert.equal(result.ok, false)
    assert.equal(result.errors.length, 2)
})

test("配置：hubUrl 去尾斜杠，路径展开 ~", () => {
    const result = normalizeConfig(
        { hubUrl: "http://10.0.0.8:3000/extension/agentops/api/openapi/", machineId: "build-01-a1b2c3" },
        { home: "/h" },
    )
    assert.equal(result.ok, true)
    assert.equal(result.config.hubUrl, "http://10.0.0.8:3000/extension/agentops/api/openapi")
    assert.equal(result.config.credentialsPath, "/h/.dsh/credentials/hublink.json")
    // gate watch/status 直接 open 这三个路径，必须在这里就展开 ~
    assert.equal(result.config.gate.eventsPath, "/h/.dsh/perm-gate/events.jsonl")
    assert.equal(result.config.gate.rulesPath, "/h/.dsh/perm-gate/rules.yml")
    assert.equal(result.config.gate.offsetPath, "/h/.dsh/telemetry/hublink-gate-offset.json")
})

test("配置：凭证与 spool 同目录时拒绝启动（防被备份带走）", () => {
    const result = normalizeConfig(
        {
            hubUrl: "http://h/api",
            machineId: "m1",
            credentialsPath: "/home/u/.dsh/telemetry/key.json",
            spoolPath: "/home/u/.dsh/telemetry/out.jsonl",
        },
        { home: "/home/u" },
    )
    assert.equal(result.ok, false)
    assert.match(result.errors.join(), /备份/)
})

test("配置：batchSize 超 200 被拒（服务端硬上限）", () => {
    assert.equal(normalizeConfig({ hubUrl: "http://h/api", machineId: "m1", batchSize: 500 }).ok, false)
})

test("凭证：落盘后是 0600，且能读回同一条密钥", () => {
    const dir = mkdtempSync(join(tmpdir(), "hublink-cred-"))
    const path = join(dir, "hublink.json")
    const key = "lda_mch_" + "a".repeat(40)
    saveCredentials(path, { hubUrl: "http://h/api", machineId: "m1", keyId: "lda_mch_aaaa", key })
    const mode = statSync(path).mode & 0o777
    assert.equal(mode.toString(8), "600")
    const loaded = loadCredentials(path)
    assert.equal(loaded.key, key)
    assert.equal(checkPermissions(path).ok, true)
    deleteCredentials(path)
    assert.equal(loadCredentials(path), null)
    rmSync(dir, { recursive: true, force: true })
})

test("凭证：展示永远不打印完整密钥", () => {
    const masked = maskCredentials({ machineId: "m1", keyId: "kid", key: "lda_mch_abcdefghijklmnop" })
    assert.equal(JSON.stringify(masked).includes("abcdefghijklmnop"), false)
    assert.equal(maskCredentials(null).enrolled, false)
})

test("HTTP 分类：401 → 重新纳管，413 → 拆批，400 → 丢弃，429 → 退避", () => {
    assert.equal(classify({ status: 401 }).action, "reauth")
    assert.equal(classify({ status: 413 }).action, "split")
    assert.equal(classify({ status: 400, json: { code: "invalid_schema" } }).action, "drop")
    const backoff = classify({ status: 429, headers: new Map([["retry-after", "9"]]) })
    assert.equal(backoff.action, "backoff")
    assert.equal(backoff.retryAfter, 9)
    assert.equal(classify({ status: 202, json: { accepted: 3, duplicated: 1 } }).accepted, 3)
    assert.equal(classify({ status: 304 }).action, "not-modified")
})

test("退避序列有上界，不会无限放大", () => {
    assert.equal(backoffSeconds(1), 1)
    assert.equal(backoffSeconds(3), 4)
    assert.ok(backoffSeconds(20) <= 300)
})

test("预算判定：80% 告警、超额提示但明确说明「拦不住」", () => {
    const policy = { budget: { limit: 100, thresholds: [0.8, 1], actions: ["notify"], executor: "agent" } }
    assert.equal(evaluateBudget(policy, 50).state, "ok")
    assert.equal(evaluateBudget(policy, 85).state, "warning")
    const exceeded = evaluateBudget(policy, 120)
    assert.equal(exceeded.state, "exceeded")
    assert.match(exceeded.note, /不会拦请求/)
    assert.equal(evaluateBudget({ budget: { limit: null } }, 10).state, "unlimited")
})

test("采集：完整 step 变信封，eventId 稳定落在 payload 内", () => {
    const envelope = toEnvelope({
        type: "usage/step",
        sessionId: "session-8f31a2",
        stepSeq: 41,
        ts: "2026-11-30T07:59:00.000Z",
        tokens: { in: 120, out: 30, cacheRead: 90 },
        cost: { amount: 0.0382, currency: "CNY", priceVersion: "rates-2026.11" },
        tool: "read_file",
        prompt: "不能出现的提问",
    }, { now: Date.parse("2026-11-30T08:00:00.000Z") })
    assert.ok(envelope)
    assert.equal(envelope.payload.cost.amount, 0.0382)
    assert.equal(envelope.payload.attribution.tool, "read_file")
    assert.equal(JSON.stringify(envelope).includes("不能出现的提问"), false)
})
