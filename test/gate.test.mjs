import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { extractGateRules, mapGateEvent, readGateEvents, writeGateRules, shipGateEvents } from "../lib/gate.js"

function temp() {
    return mkdtempSync(join(tmpdir(), "hublink-gate-"))
}

test("extractGateRules：只有非空字符串才算规则", () => {
    assert.equal(extractGateRules({ gate: { rules: "permissions: {}" } }), "permissions: {}")
    assert.equal(extractGateRules({ gate: { rules: "   " } }), null)
    assert.equal(extractGateRules({ gate: { rules: null } }), null)
    assert.equal(extractGateRules({}), null)
})

test("mapGateEvent：perm-gate 的 kind 映射成 Hub decision", () => {
    const auto = mapGateEvent(JSON.stringify({ sessionId: "s1", tool: "bash", kind: "auto", reason: "pnpm test", at: 1796260000000 }))
    assert.equal(auto.decision, "auto")
    assert.equal(auto.tool, "bash")
    assert.equal(auto.sessionId, "s1")
    assert.ok(auto.eventId.length >= 16)

    assert.equal(mapGateEvent(JSON.stringify({ tool: "bash", kind: "allow" })).decision, "auto")
    assert.equal(mapGateEvent(JSON.stringify({ tool: "bash", kind: "deny", verdict: "deny-rule:rm" })).decision, "deny")
    assert.equal(mapGateEvent(JSON.stringify({ tool: "bash", kind: "ask" })).decision, "ask")
    assert.equal(mapGateEvent(JSON.stringify({ tool: "bash", kind: "agent" })), null)
})

test("mapGateEvent：坏行/缺字段返回 null", () => {
    assert.equal(mapGateEvent("not json"), null)
    assert.equal(mapGateEvent(""), null)
    assert.equal(mapGateEvent(JSON.stringify({ kind: "deny" })), null)
    assert.equal(mapGateEvent(JSON.stringify({ tool: "bash" })), null)
})

test("mapGateEvent：时间戳兼容毫秒/秒/ISO，缺省用 fallback", () => {
    const ms = mapGateEvent(JSON.stringify({ tool: "bash", kind: "deny", at: 1796260000000 }))
    assert.equal(ms.occurredAt, new Date(1796260000000).toISOString())
    const sec = mapGateEvent(JSON.stringify({ tool: "bash", kind: "deny", at: 1796260000 }))
    assert.equal(sec.occurredAt, new Date(1796260000 * 1000).toISOString())
    const iso = mapGateEvent(JSON.stringify({ tool: "bash", kind: "deny", ts: "2026-12-03T10:00:00Z" }))
    assert.equal(iso.occurredAt, "2026-12-03T10:00:00.000Z")
    const fallback = mapGateEvent(JSON.stringify({ tool: "bash", kind: "deny" }), { fallbackTime: "2026-12-03T00:00:00Z" })
    assert.equal(fallback.occurredAt, "2026-12-03T00:00:00.000Z")
})

test("writeGateRules：内容相同不重写，内容变化先备份", () => {
    const dir = temp()
    const path = join(dir, "rules.yml")
    const first = writeGateRules(path, "permissions:\n  defaultAction: ask\n")
    assert.equal(first.written, true)
    assert.equal(readFileSync(path, "utf8"), "permissions:\n  defaultAction: ask\n")

    const second = writeGateRules(path, "permissions:\n  defaultAction: ask\n")
    assert.equal(second.written, false)

    const third = writeGateRules(path, "permissions:\n  defaultAction: deny\n")
    assert.equal(third.written, true)
    assert.ok(third.backup)
    assert.equal(readFileSync(third.backup, "utf8"), "permissions:\n  defaultAction: ask\n")
})

test("readGateEvents：只读完整行，末行半截留给下一轮", () => {
    const dir = temp()
    const path = join(dir, "events.jsonl")
    writeFileSync(path, '{"a":1}\n{"b":2}\n{"c":')
    const first = readGateEvents(path, 0)
    assert.equal(first.events.length, 2)
    assert.ok(first.nextOffset > 0)

    appendFileSync(path, '3}\n')
    const second = readGateEvents(path, first.nextOffset)
    assert.equal(second.events.length, 1)
    assert.equal(second.events[0], '{"c":3}')
})

test("readGateEvents：文件被清空/轮转时从头读", () => {
    const dir = temp()
    const path = join(dir, "events.jsonl")
    writeFileSync(path, '{"x":1}\n')
    const result = readGateEvents(path, 999)
    assert.equal(result.events.length, 1)
})

test("shipGateEvents：成功后推进 offset，失败不推进", async () => {
    const dir = temp()
    const config = {
        gate: { rulesPath: join(dir, "r.yml"), eventsPath: join(dir, "e.jsonl"), offsetPath: join(dir, "off.json"), batchSize: 50 },
    }
    writeFileSync(config.gate.eventsPath, '{"tool":"bash","kind":"deny","reason":"rm -rf"}\n{"tool":"bash","kind":"auto","reason":"ls"}\nbad-line\n')

    let captured = null
    const okClient = {
        gateEvents: async (events) => {
            captured = events
            return { status: 202, json: { ok: true, accepted: events.length, duplicated: 0, rejected: [] } }
        },
    }
    const result = await shipGateEvents({ client: okClient, config })
    assert.equal(result.sent, 2)
    assert.equal(result.skipped, 1)
    assert.equal(captured.length, 2)
    assert.equal(captured[0].decision, "deny")
    assert.ok(result.offset > 0)
    assert.ok(JSON.parse(readFileSync(config.gate.offsetPath, "utf8")).offset > 0)

    appendFileSync(config.gate.eventsPath, '{"tool":"bash","kind":"ask"}\n')
    const failClient = { gateEvents: async () => ({ status: 500, json: {} }) }
    const before = JSON.parse(readFileSync(config.gate.offsetPath, "utf8")).offset
    const failed = await shipGateEvents({ client: failClient, config })
    assert.equal(failed.sent, 0)
    assert.ok(failed.error)
    const after = JSON.parse(readFileSync(config.gate.offsetPath, "utf8")).offset
    assert.equal(after, before, "失败时 offset 必须停在原地，宁可重发也不能丢审计")
})

test("shipGateEvents：没有新行时零请求", async () => {
    const dir = temp()
    const config = { gate: { eventsPath: join(dir, "none.jsonl"), offsetPath: join(dir, "off.json") } }
    let called = 0
    const client = { gateEvents: async () => { called += 1; return { status: 202, json: {} } } }
    const result = await shipGateEvents({ client, config })
    assert.equal(result.sent, 0)
    assert.equal(called, 0)
})
