import assert from "node:assert/strict"
import { test } from "node:test"

import { buildBatchBody, makeEventId, planBatches, validateEvent, MAX_EVENTS_PER_BATCH } from "../lib/plan.js"

const NOW = Date.parse("2026-11-30T08:00:00.000Z")
const UUID = "b2d1c0a4-1f3e-4a55-9c1d-2f7e8b6a0c33"

function envelope(overrides = {}) {
    const payload = {
        eventId: overrides.eventId ?? UUID,
        sessionId: "s1",
        stepSeq: overrides.stepSeq ?? 1,
        ts: overrides.ts ?? "2026-11-30T07:59:00.000Z",
        tokens: { in: 100, out: 20 },
        ...(overrides.cost ? { cost: overrides.cost } : {}),
    }
    return { eventId: payload.eventId, at: new Date(NOW).toISOString(), payload }
}

test("eventId 是合法 UUID 且每次不同", () => {
    const a = makeEventId()
    const b = makeEventId()
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.notEqual(a, b)
})

test("单条校验：与服务端拒绝码对齐", () => {
    assert.equal(validateEvent({ eventId: UUID, sessionId: "s", stepSeq: 1, ts: "2026-11-30T07:59:00Z" }, { now: NOW }), null)
    assert.equal(validateEvent({ eventId: "x", sessionId: "s", stepSeq: 1, ts: "2026-11-30T07:59:00Z" }, { now: NOW }), "missing_event_id")
    assert.equal(validateEvent({ eventId: UUID, sessionId: "s", stepSeq: -1, ts: "x" }, { now: NOW }), "invalid_step_seq")
    assert.equal(validateEvent({ eventId: UUID, sessionId: "s", stepSeq: 1, ts: "not-a-date" }, { now: NOW }), "invalid_ts")
    assert.equal(validateEvent({ eventId: UUID, sessionId: "s", stepSeq: 1, ts: "2026-11-30T09:00:00Z" }, { now: NOW }), "future_timestamp")
    assert.equal(validateEvent({ eventId: UUID, sessionId: "s", stepSeq: 1, ts: "2026-11-30T07:59:00Z", tokens: { in: -1 } }, { now: NOW }), "negative_tokens")
})

test("按条数切批：201 条切成 200 + 1", () => {
    const entries = Array.from({ length: 201 }, (_, i) =>
        envelope({ eventId: `${i.toString(16).padStart(8, "0")}-1f3e-4a55-9c1d-2f7e8b6a0c33`, stepSeq: i }),
    )
    const { batches } = planBatches(entries, { now: NOW })
    assert.equal(batches.length, 2)
    assert.equal(batches[0].length, MAX_EVENTS_PER_BATCH)
    assert.equal(batches[1].length, 1)
})

test("按字节切批：上限收紧后每批都不超", () => {
    const big = "x".repeat(400)
    const entries = Array.from({ length: 20 }, (_, i) => {
        const eventId = `${i.toString(16).padStart(8, "0")}-1f3e-4a55-9c1d-2f7e8b6a0c33`
        return {
            eventId,
            at: new Date(NOW).toISOString(),
            payload: {
                eventId,
                sessionId: "s1",
                stepSeq: i,
                ts: "2026-11-30T07:59:00.000Z",
                tokens: { in: 1, out: 1 },
                attribution: { tool: big },
            },
        }
    })
    const { batches } = planBatches(entries, { now: NOW, maxBytes: 4_000 })
    assert.ok(batches.length > 1)
    for (const batch of batches) {
        const bytes = Buffer.byteLength(JSON.stringify(buildBatchBody(batch)))
        assert.ok(bytes <= 4_000, `批次 ${bytes} 字节超限`)
    }
})

test("脏数据被本地剔除并给出拒绝码，不污染批次", () => {
    const entries = [envelope(), envelope({ eventId: "bad", stepSeq: 2 })]
    const { batches, rejected } = planBatches(entries, { now: NOW })
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].code, "missing_event_id")
    assert.equal(batches[0].length, 1)
})

test("buildBatchBody 结构符合 hub 契约", () => {
    const body = buildBatchBody([envelope()], "batch-1")
    assert.equal(body.schemaVersion, 1)
    assert.equal(body.batchId, "batch-1")
    assert.equal(body.events.length, 1)
    assert.equal(body.events[0].sessionId, "s1")
})
