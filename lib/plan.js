/**
 * 批次规划：与服务端 `planBatch` 用同一套规则，本地先过一遍。
 *
 * 为什么本地也要校验：服务端整批拒绝（400/413）时，机器只会看到"没送达"，
 * 排查成本极高。本地先剔掉脏条目、按字节切批，能保证绝大多数投递一次成功。
 */
import { randomUUID } from "node:crypto"

export const MAX_EVENTS_PER_BATCH = 200
export const MAX_BATCH_BYTES = 1_048_576
export const MAX_CLOCK_SKEW_SECONDS = 300
export const SCHEMA_VERSION = 1

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 生成稳定事件 id：只在这里生成一次，写进 outbox 后永不改变 */
export function makeEventId() {
    return randomUUID()
}

/**
 * 单条校验（与 hub 端 RejectCode 对齐）
 * @returns {null | string} 通过返回 null，否则返回拒绝码
 */
export function validateEvent(event, options = {}) {
    const now = options.now ?? Date.now()
    if (!event || typeof event !== "object") return "invalid_schema"
    if (!event.eventId || !UUID_RE.test(event.eventId)) return "missing_event_id"
    if (!event.sessionId) return "missing_session_id"
    if (!Number.isInteger(event.stepSeq) || event.stepSeq < 0) return "invalid_step_seq"
    const ts = Date.parse(event.ts)
    if (Number.isNaN(ts)) return "invalid_ts"
    if (ts - now > MAX_CLOCK_SKEW_SECONDS * 1000) return "future_timestamp"
    const inTok = event.tokens?.in ?? 0
    const outTok = event.tokens?.out ?? 0
    if (inTok < 0 || outTok < 0) return "negative_tokens"
    return null
}

/** 按条数与字节切批：返回若干个可直接投递的批次 */
export function planBatches(entries, options = {}) {
    const now = options.now ?? Date.now()
    const maxEvents = Math.min(options.maxEvents ?? 200, MAX_EVENTS_PER_BATCH)
    const maxBytes = options.maxBytes ?? MAX_BATCH_BYTES

    const good = []
    const rejected = []
    for (const entry of entries) {
        const code = validateEvent(entry.payload, { now })
        if (code) rejected.push({ eventId: entry.eventId, code })
        else good.push(entry)
    }

    const batches = []
    let current = []
    let currentBytes = 0

    const envelopeBytes = (items) =>
        Buffer.byteLength(JSON.stringify({ schemaVersion: SCHEMA_VERSION, batchId: "x".repeat(36), events: items.map((i) => i.payload) }))

    for (const entry of good) {
        const one = envelopeBytes([entry])
        // 单条就超限：无法投递，记为放弃（不可能出现，除非服务端上限被改小）
        if (one > maxBytes) {
            rejected.push({ eventId: entry.eventId, code: "batch_too_large" })
            continue
        }
        const candidate = current.length === 0 ? one : envelopeBytes([...current, entry])
        if (current.length + 1 > maxEvents || candidate > maxBytes) {
            batches.push(current)
            current = [entry]
            currentBytes = one
        } else {
            current.push(entry)
            currentBytes = candidate
        }
    }
    if (current.length > 0) batches.push(current)

    return { batches, rejected, bytes: currentBytes }
}

/** 组一个可投递的 body */
export function buildBatchBody(entries, batchId = randomUUID()) {
    return {
        schemaVersion: SCHEMA_VERSION,
        batchId,
        events: entries.map((entry) => entry.payload),
    }
}
