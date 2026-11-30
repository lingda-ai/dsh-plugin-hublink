#!/usr/bin/env node
/**
 * mock hub：本地自测用（不是产品的一部分）。
 *
 * 严格实现 hublink 会用到的三个端点，行为与 lingda-ai 扩展 agentops 一致：
 *   令牌单次使用 / 密钥哈希比对 / (tenant,machine,session,step) 幂等 / ETag 304 / 吊销 401
 *
 * 用法：node scripts/mock-hub.mjs [port]
 * 启动后打印一枚一次性令牌，直接喂给 `hublink enroll --token`。
 */
import { createHash, randomUUID } from "node:crypto"
import { createServer } from "node:http"

const HASH = (v) => createHash("sha256").update(v).digest("hex")
const port = Number(process.argv[2] ?? 18080)

const state = {
    tokens: new Map(),
    machines: new Map(),
    events: new Set(),
    policyVersion: 1,
    policyEtag: 'W/"1-bootstrap"',
}

const token = "lda_enr_" + randomUUID().replace(/-/g, "")
state.tokens.set(HASH(token), { used: false, expiresAt: Date.now() + 600_000 })

const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString("utf8")
    let body = null
    try {
        body = raw ? JSON.parse(raw) : null
    } catch {
        body = null
    }
    const json = (status, payload, headers = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers })
        res.end(payload === null ? "" : JSON.stringify(payload))
    }
    const url = new URL(req.url, "http://localhost")

    if (url.pathname === "/enroll" && req.method === "POST") {
        const record = state.tokens.get(HASH(String(body?.token ?? "")))
        if (!record) return json(404, { code: "not_found", message: "令牌不存在" })
        if (record.used) return json(400, { code: "token_used", message: "令牌已使用" })
        if (record.expiresAt < Date.now()) return json(400, { code: "token_expired" })
        const key = "lda_mch_" + randomUUID().replace(/-/g, "")
        record.used = true
        state.machines.set(HASH(key), { machineId: body.machineId, status: "active" })
        console.log(`[mock-hub] enrolled ${body.machineId} keyId=${key.slice(0, 12)}`)
        return json(201, { machineId: body.machineId, key, keyId: key.slice(0, 12) })
    }

    if (url.pathname === "/policy" && req.method === "GET") {
        const machine = state.machines.get(HASH(String(req.headers["x-api-key"] ?? "")))
        if (!machine || machine.status === "revoked") return json(401, { code: "invalid_key" })
        if (req.headers["if-none-match"] === state.policyEtag) {
            res.writeHead(304, { etag: state.policyEtag })
            return res.end()
        }
        return json(
            200,
            {
                policy: {
                    version: state.policyVersion,
                    etag: state.policyEtag,
                    budget: { period: "month", limit: 100, currency: "CNY", thresholds: [0.8, 1], actions: ["notify"], executor: "agent" },
                    collect: { allow: ["model", "tokens", "cost", "tool"], deny: ["prompt", "response"], sampleRate: 1 },
                },
                etag: state.policyEtag,
            },
            { etag: state.policyEtag },
        )
    }

    if (url.pathname === "/ingest" && req.method === "POST") {
        const machine = state.machines.get(HASH(String(req.headers["x-api-key"] ?? "")))
        if (!machine || machine.status === "revoked") return json(401, { code: "invalid_key" })
        if (body?.schemaVersion !== 1) return json(400, { code: "unsupported_schema" })
        let accepted = 0
        let duplicated = 0
        const rejected = []
        for (const [index, event] of (body.events ?? []).entries()) {
            if (!event?.eventId) {
                rejected.push({ index, code: "missing_event_id" })
                continue
            }
            const dedupe = `${machine.machineId}|${event.sessionId}|${event.stepSeq}`
            if (state.events.has(dedupe)) duplicated += 1
            else {
                state.events.add(dedupe)
                accepted += 1
            }
        }
        console.log(`[mock-hub] ingest accepted=${accepted} duplicated=${duplicated} rejected=${rejected.length}`)
        return json(202, { accepted, duplicated, rejected })
    }

    return json(404, { code: "no_route" })
})

server.listen(port, "127.0.0.1", () => {
    console.log(`[mock-hub] listening http://127.0.0.1:${port}`)
    console.log(`[mock-hub] enroll token: ${token}`)
})
