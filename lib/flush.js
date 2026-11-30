/**
 * 一次投递：从 outbox 取批 → 投 → 按结果落账。
 *
 * 幂等键在服务端，这里的责任只有一条：**同一批重发时 eventId 不变**。
 * eventId 在写入 outbox 时生成并固定，所以"重发"天然幂等。
 */
import { buildBatchBody, planBatches } from "./plan.js"
import { backoffSeconds, classify } from "./http.js"

export async function flushOnce(context) {
    const { outbox, client, batchSize = 100, maxAttempts = 3, sleep, logger = () => {} } = context
    const { entries } = outbox.read()
    if (entries.length === 0) return { sent: 0, accepted: 0, duplicated: 0, dropped: 0, pending: 0 }

    const { batches, rejected } = planBatches(entries, { maxEvents: batchSize })
    let accepted = 0
    let duplicated = 0
    let dropped = rejected.length
    let sent = 0

    // 本地校验失败的直接扣掉（它们永远无法送达，留着只会堵住队列）
    if (rejected.length > 0) {
        const dropIds = new Set(rejected.map((item) => item.eventId))
        outbox.replace(entries.filter((entry) => !dropIds.has(entry.eventId)))
        logger(`本地校验丢弃 ${rejected.length} 条：${rejected.map((r) => r.code).join(",")}`)
    }

    for (const batch of batches) {
        sent += batch.length
        const body = buildBatchBody(batch)
        let attempt = 1
        let done = false
        while (!done) {
            const result = await client.ingest(body)
            const verdict = classify(result)
            if (verdict.action === "ok") {
                accepted += verdict.accepted ?? batch.length
                duplicated += verdict.duplicated ?? 0
                outbox.drop(batch.length)
                done = true
                break
            }
            if (verdict.action === "reauth") {
                // 不丢数据：留着等重新纳管后继续投
                return { sent, accepted, duplicated, dropped, pending: outbox.stats().pending, needsReenroll: true }
            }
            if (verdict.action === "drop") {
                logger(`整批被拒（${verdict.code ?? "400"}），丢弃 ${batch.length} 条`)
                outbox.drop(batch.length)
                dropped += batch.length
                done = true
                break
            }
            if (verdict.action === "split" && batch.length > 1) {
                // 拆半重投：前半批继续走外层逻辑
                const half = Math.ceil(batch.length / 2)
                const front = batch.slice(0, half)
                const back = batch.slice(half)
                const frontResult = await client.ingest(buildBatchBody(front))
                if (classify(frontResult).action === "ok") {
                    accepted += frontResult.json?.accepted ?? front.length
                    duplicated += frontResult.json?.duplicated ?? 0
                    outbox.drop(front.length)
                }
                // back 留给下一轮
                return { sent, accepted, duplicated, dropped, pending: outbox.stats().pending, split: true }
            }
            if (attempt >= maxAttempts) {
                return { sent, accepted, duplicated, dropped, pending: outbox.stats().pending, failed: true }
            }
            const wait = verdict.action === "backoff" ? verdict.retryAfter : backoffSeconds(attempt)
            logger(`投递失败（status=${result.status}），${wait}s 后重试（第 ${attempt} 次）`)
            if (typeof sleep === "function") await sleep(wait * 1000)
            attempt += 1
        }
    }

    return { sent, accepted, duplicated, dropped, pending: outbox.stats().pending }
}
