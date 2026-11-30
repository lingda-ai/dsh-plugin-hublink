/**
 * e2e：真起一个 mock hub（严格按 lingda-ai 扩展里的契约实现），
 * 用真实的 HTTP + 真实文件跑完整链路：纳管 → 采集 → 投递 → 重投 → 策略 304 → 吊销。
 *
 * 这不是"单元测试的包装"：mock hub 自己实现了令牌单次使用、密钥哈希比对、
 * (tenant,machine,session,step) 幂等去重、ETag/304、吊销 401 —— 也就是服务端那几条关键行为。
 */
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"

import { toEnvelope } from "../lib/collect.js"
import { loadCredentials, saveCredentials } from "../lib/credentials.js"
import { flushOnce } from "../lib/flush.js"
import { createClient } from "../lib/http.js"
import { createOutbox } from "../lib/outbox.js"
import { readCache, refreshPolicy } from "../lib/policy.js"

const HASH = (value) => createHash("sha256").update(value).digest("hex")
const PLAN = { maxEvents: 200, maxBytes: 1_048_576, schemaVersion: 1 }

/** 极简 mock hub：只实现 hublink 会打到的三个端点，但行为与真 hub 一致 */
function createMockHub() {
    const state = {
        tokens: new Map(), // tokenHash → { used, expiresAt, hint }
        machines: new Map(), // keyHash → { machineId, status }
        events: new Set(), // tenant|machine|session|step
        policyVersion: 1,
        policyEtag: 'W/"1-bootstrap"',
        lastIngestBody: null,
        ingestCalls: 0,
        notModifiedCalls: 0,
        seenTexts: [],
    }

    const server = createServer(async (req, res) => {
        const json = (status, body, headers = {}) => {
            res.writeHead(status, { "content-type": "application/json", ...headers })
            res.end(body === null ? "" : JSON.stringify(body))
        }
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const raw = Buffer.concat(chunks).toString("utf8")
        const body = raw ? safeJson(raw) : null
        if (raw) state.seenTexts.push(raw)

        const url = new URL(req.url, "http://localhost")

        if (url.pathname === "/enroll" && req.method === "POST") {
            if (!body?.token?.startsWith("lda_enr_")) return json(400, { code: "bad_token" })
            const record = state.tokens.get(HASH(body.token))
            if (!record) return json(404, { code: "not_found" })
            if (record.used) return json(400, { code: "token_used" })
            if (record.expiresAt < Date.now()) return json(400, { code: "token_expired" })
            const key = "lda_mch_" + randomUUID().replace(/-/g, "")
            record.used = true
            state.machines.set(HASH(key), { machineId: body.machineId, status: "active" })
            return json(201, { machineId: body.machineId, key, keyId: key.slice(0, 12) })
        }

        if (url.pathname === "/policy" && req.method === "GET") {
            const key = req.headers["x-api-key"]
            const machine = state.machines.get(HASH(String(key ?? "")))
            if (!machine || machine.status === "revoked") return json(401, { code: "invalid_key" })
            const ifNoneMatch = req.headers["if-none-match"]
            if (ifNoneMatch === state.policyEtag) {
                state.notModifiedCalls += 1
                res.writeHead(304, { etag: state.policyEtag })
                return res.end()
            }
            return json(
                200,
                {
                    policy: {
                        version: state.policyVersion,
                        etag: state.policyEtag,
                        scope: { type: "tenant", id: "" },
                        budget: { period: "month", limit: 100, currency: "CNY", thresholds: [0.8, 1], actions: ["notify"], executor: "agent" },
                        collect: { allow: ["model", "tokens", "cost", "tool"], deny: ["prompt", "response"], sampleRate: 1 },
                    },
                    etag: state.policyEtag,
                },
                { etag: state.policyEtag },
            )
        }

        if (url.pathname === "/ingest" && req.method === "POST") {
            state.ingestCalls += 1
            state.lastIngestBody = body
            const key = req.headers["x-api-key"]
            const machine = state.machines.get(HASH(String(key ?? "")))
            if (!machine || machine.status === "revoked") return json(401, { code: "invalid_key" })
            if (!body || body.schemaVersion !== PLAN.schemaVersion) return json(400, { code: "unsupported_schema" })
            if (!Array.isArray(body.events) || body.events.length === 0) return json(400, { code: "empty_batch" })
            if (body.events.length > PLAN.maxEvents) return json(413, { code: "batch_too_large" })
            if (raw.length > PLAN.maxBytes) return json(413, { code: "batch_too_large" })

            let accepted = 0
            let duplicated = 0
            const rejected = []
            body.events.forEach((event, index) => {
                if (!event?.eventId) {
                    rejected.push({ index, code: "missing_event_id" })
                    return
                }
                const dedupe = `t|${machine.machineId}|${event.sessionId}|${event.stepSeq}`
                if (state.events.has(dedupe)) {
                    duplicated += 1
                    return
                }
                state.events.add(dedupe)
                accepted += 1
            })
            return json(202, { accepted, duplicated, rejected })
        }

        return json(404, { code: "no_route" })
    })

    return { server, state }
}

function safeJson(raw) {
    try {
        return JSON.parse(raw)
    } catch {
        return null
    }
}

let hub
let dir
let config

before(async () => {
    hub = createMockHub()
    await new Promise((resolve) => hub.server.listen(0, "127.0.0.1", resolve))
    const port = hub.server.address().port
    dir = mkdtempSync(join(tmpdir(), "hublink-e2e-"))
    config = {
        hubUrl: `http://127.0.0.1:${port}`,
        machineId: "e2e-machine-01",
        tenantId: "00000000-0000-0000-0000-000000000000",
        credentialsPath: join(dir, "credentials", "hublink.json"),
        spoolPath: join(dir, "telemetry", "outbox.jsonl"),
        policyCachePath: join(dir, "telemetry", "policy.json"),
        requestTimeoutMs: 5000,
        batchSize: 100,
    }
    // 签发一枚一次性令牌（模拟控制台「机器」页）
    const token = "lda_enr_" + randomUUID().replace(/-/g, "")
    hub.state.tokens.set(HASH(token), { used: false, expiresAt: Date.now() + 600_000, hint: token.slice(-6) })
    config._token = token
})

after(() => {
    hub?.server.close()
    rmSync(dir, { recursive: true, force: true })
})

function stepRecord(step, extra = {}) {
    return {
        type: "usage/step",
        sessionId: "session-8f31a2",
        stepSeq: step,
        ts: new Date(Date.now() - 60_000).toISOString(),
        model: "deepseek-chat",
        tokens: { in: 120 + step, out: 30, cacheRead: 90 },
        cost: { amount: 0.0382, currency: "CNY", priceVersion: "rates-2026.11" },
        tool: "read_file",
        ...extra,
    }
}

test("纳管：令牌换密钥，凭证落盘 0600，明文不入 spool", async () => {
    const client = createClient({ hubUrl: config.hubUrl, timeoutMs: 5000 })
    const result = await client.enroll({
        token: config._token,
        machineId: config.machineId,
        fingerprint: HASH("fp"),
        hostname: "e2e-host",
        os: "linux",
        arch: "x64",
    })
    assert.equal(result.status, 201)
    assert.ok(result.json.key.startsWith("lda_mch_"))
    saveCredentials(config.credentialsPath, {
        hubUrl: config.hubUrl,
        machineId: config.machineId,
        keyId: result.json.keyId,
        key: result.json.key,
    })
    assert.equal((statSync(config.credentialsPath).mode & 0o777).toString(8), "600")
    const loaded = loadCredentials(config.credentialsPath)
    assert.equal(loaded.key, result.json.key)
    // 令牌重放必须失败
    const replay = await client.enroll({ token: config._token, machineId: config.machineId, fingerprint: HASH("fp") })
    assert.equal(replay.status, 400)
    assert.equal(replay.json.code, "token_used")
    // 凭证文件不在 spool 目录里
    assert.equal(config.credentialsPath.includes("telemetry/outbox"), false)
})

test("采集 → 投递：3 条 accepted，出机器内容不含 prompt", async () => {
    const outbox = createOutbox(config.spoolPath)
    const envelopes = []
    for (const step of [1, 2, 3]) {
        const envelope = toEnvelope(stepRecord(step, { prompt: "这段对话绝不能外传", response: "也不能" }))
        assert.ok(envelope)
        envelopes.push(envelope)
    }
    outbox.append(envelopes)

    const credentials = loadCredentials(config.credentialsPath)
    const client = createClient({ hubUrl: config.hubUrl, key: credentials.key, timeoutMs: 5000 })
    const result = await flushOnce({ outbox, client, batchSize: 100, sleep: async () => {} })

    assert.equal(result.accepted, 3)
    assert.equal(result.duplicated, 0)
    assert.equal(result.pending, 0)

    const wire = JSON.stringify(hub.state.lastIngestBody)
    assert.equal(wire.includes("这段对话绝不能外传"), false)
    assert.equal(wire.includes("prompt"), false)
    assert.equal(wire.includes("response"), false)
    assert.ok(wire.includes("deepseek-chat"))
})

test("重投同一批：全部记 duplicated，accepted 为 0（幂等真的生效）", async () => {
    const outbox = createOutbox(config.spoolPath)
    const before = { ingest: hub.state.ingestCalls }
    const envelopes = [1, 2, 3].map((step) => toEnvelope(stepRecord(step)))
    outbox.append(envelopes)
    const credentials = loadCredentials(config.credentialsPath)
    const client = createClient({ hubUrl: config.hubUrl, key: credentials.key, timeoutMs: 5000 })
    const result = await flushOnce({ outbox, client, batchSize: 100, sleep: async () => {} })

    assert.equal(result.accepted, 0)
    assert.equal(result.duplicated, 3)
    assert.equal(hub.state.ingestCalls, before.ingest + 1)
    assert.equal(result.pending, 0)
})

test("策略：首次 200 落缓存，第二次 ETag → 304", async () => {
    const credentials = loadCredentials(config.credentialsPath)
    const client = createClient({ hubUrl: config.hubUrl, key: credentials.key, timeoutMs: 5000 })
    const first = await refreshPolicy({ client, cachePath: config.policyCachePath })
    assert.equal(first.notModified, false)
    assert.equal(first.policy.budget.limit, 100)

    const cache = readCache(config.policyCachePath)
    assert.equal(cache.etag, first.etag)

    const second = await refreshPolicy({ client, cachePath: config.policyCachePath })
    assert.equal(second.notModified, true)
    assert.equal(hub.state.notModifiedCalls, 1)
    assert.equal(second.policy.budget.executor, "agent")
})

test("吊销：401 → 不重试、不丢数据，明确要求重新纳管", async () => {
    const outbox = createOutbox(config.spoolPath)
    const envelope = toEnvelope(stepRecord(9))
    outbox.append([envelope])

    const machine = [...hub.state.machines.values()][0]
    machine.status = "revoked"

    const credentials = loadCredentials(config.credentialsPath)
    const client = createClient({ hubUrl: config.hubUrl, key: credentials.key, timeoutMs: 1000 })
    const result = await flushOnce({ outbox, client, batchSize: 100, sleep: async () => {} })

    assert.equal(result.needsReenroll, true)
    assert.equal(result.pending, 1, "吊销后数据必须留在 outbox")
    assert.equal(outbox.read().entries.length, 1)
})

test("重新纳管后，积压的那条能正常投出去", async () => {
    const token = "lda_enr_" + randomUUID().replace(/-/g, "")
    hub.state.tokens.set(HASH(token), { used: false, expiresAt: Date.now() + 600_000, hint: token.slice(-6) })
    const client = createClient({ hubUrl: config.hubUrl, timeoutMs: 5000 })
    const enrolled = await client.enroll({ token, machineId: config.machineId, fingerprint: HASH("fp") })
    assert.equal(enrolled.status, 201)
    saveCredentials(config.credentialsPath, {
        hubUrl: config.hubUrl,
        machineId: config.machineId,
        keyId: enrolled.json.keyId,
        key: enrolled.json.key,
    })

    const outbox = createOutbox(config.spoolPath)
    const credentials = loadCredentials(config.credentialsPath)
    const authed = createClient({ hubUrl: config.hubUrl, key: credentials.key, timeoutMs: 5000 })
    const result = await flushOnce({ outbox, client: authed, batchSize: 100, sleep: async () => {} })
    assert.equal(result.accepted, 1)
    assert.equal(result.pending, 0)
    assert.equal(outbox.read().entries.length, 0)
})

test("凭证文件权限在整轮流程后仍是 0600", () => {
    const mode = statSync(config.credentialsPath).mode & 0o777
    assert.equal(mode.toString(8), "600")
    const raw = readFileSync(config.credentialsPath, "utf8")
    assert.ok(raw.includes("lda_mch_"))
})
