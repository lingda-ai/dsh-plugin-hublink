/**
 * 采集：把上游记录变成 outbox 信封。
 *
 * 两条路径：
 *   A. 官方 `ctx.sessionTelemetry` 后端（推荐）——emit 进来的每条 canonical 事件就是一信封。
 *   B. 回退：读 ledger 的只读服务（listSessions/summarize），按小时对齐后补采。
 *
 * 两条路径都走同一个 `toEnvelope`：脱敏 → 投影 → 校验 → 生成稳定 eventId。
 * 这样"有没有官方 seam"不影响数据口径，只影响颗粒度。
 */
import { makeEventId, validateEvent } from "./plan.js"
import { projectRecord, shouldSend } from "./redact.js"

/**
 * 记录 → 信封。返回 null 表示不该发（被规则拦下或校验不过）。
 */
export function toEnvelope(record, options = {}) {
    const verdict = shouldSend(record, { rules: options.rules })
    if (!verdict.ok) {
        if (typeof options.onReject === "function") options.onReject(verdict.reason, record)
        return null
    }

    const projected = projectRecord(record, options)
    const payload = {
        eventId: makeEventId(),
        sessionId: projected.sessionId ?? "unknown-session",
        stepSeq: Number.isInteger(projected.stepSeq) ? projected.stepSeq : nextSeq(projected.sessionId),
        ts: normalizeTs(projected.ts ?? record?.ts, options.now ?? Date.now()),
        tokens: projected.tokens ?? { in: 0, out: 0, cacheRead: 0 },
        ...(projected.cost ? { cost: projected.cost } : {}),
        ...(projected.model ? { model: projected.model } : {}),
        attribution: buildAttribution(projected),
    }

    // 成本护栏证据：只在确实降过级、且价表认识原模型时才附带；
    // 客户端不编造金额，hub 侧按 baselineAmount − cost.amount 算实测节省。
    if (typeof options.routingOf === "function") {
        try {
            const routing = options.routingOf(payload.sessionId, payload.ts, payload.tokens)
            if (routing) payload.routing = routing
        } catch {
            /* 附不上就不附，不能让一条事件因为对账字段被丢弃 */
        }
    }

    const code = validateEvent(payload, { now: options.now ?? Date.now() })
    if (code) {
        if (typeof options.onReject === "function") options.onReject(code, record)
        return null
    }

    return { eventId: payload.eventId, at: new Date(options.now ?? Date.now()).toISOString(), payload }
}

/** 归因只保留六个允许键，避免上游塞进任意结构 */
function buildAttribution(projected) {
    const attribution = {}
    if (projected.tool) attribution.tool = projected.tool
    if (projected.plugin?.name) attribution.plugin = projected.plugin.name
    if (projected.configVersion) attribution.configVersion = projected.configVersion
    return attribution
}

/** 时间戳非法时用当前时间兜底，避免整条被拒（数据还可以用，只是时间精度差） */
function normalizeTs(ts, now) {
    const parsed = typeof ts === "number" ? ts : Date.parse(String(ts ?? ""))
    if (Number.isFinite(parsed)) {
        // 未来时间（时钟漂移）压回当前时间，避免被服务端按 future_timestamp 拒掉
        const skewOk = parsed <= now + 60_000
        return new Date(skewOk ? parsed : now).toISOString()
    }
    return new Date(now).toISOString()
}

/** 同一进程内按 session 递增加 seq（换来的是"至少能排序"，不是严格真实步数） */
const seqCounters = new Map()
function nextSeq(sessionId) {
    const key = String(sessionId ?? "unknown-session")
    const current = seqCounters.get(key) ?? 0
    seqCounters.set(key, current + 1)
    return current
}

export function resetSeqCounters() {
    seqCounters.clear()
}

/**
 * 官方 sessionTelemetry 后端。
 *
 * 契约三成员 emit / flush / shutdown，与 DSH 侧一致：
 *   emit(record)   非阻塞入队（这里同步写盘，保证断电不丢）
 *   flush()        立即推一批
 *   shutdown()     flush 后返回
 *
 * `sharing: "full"` 是必须的——feedback-only 只覆盖反馈面板，拿不到 step 粒度用量。
 * 但 full 意味着"默认镜像全部事件"，所以脱敏规则在这里是**前置条件**，不是可选项。
 */
export function createTelemetryBackend(context) {
    const { outbox, rules = "builtin", now = () => Date.now(), logger = () => {}, routingOf = null } = context
    const rejected = { count: 0, lastReason: null }

    return {
        name: "lingport-hublink",
        sharing: "full",

        emit(record) {
            try {
                const envelope = toEnvelope(record, {
                    rules,
                    now: now(),
                    routingOf,
                    onReject: (reason) => {
                        rejected.count += 1
                        rejected.lastReason = reason
                    },
                })
                if (!envelope) return false
                outbox.append([envelope])
                return true
            } catch (error) {
                // 绝不让采集异常冒泡到宿主（会打断会话）
                logger(`采集异常已吞掉：${String(error?.message ?? error)}`)
                return false
            }
        },

        flush() {
            return typeof context.flush === "function" ? context.flush() : undefined
        },

        shutdown() {
            return this.flush()
        },

        stats() {
            return { rejected: rejected.count, lastReason: rejected.lastReason }
        },
    }
}

/**
 * 回退采集：从 ledger 的会话快照补一步（只在没有官方 seam 的宿主用）。
 * 明确标注质量：这类数据只有会话级总量，没有逐 step，所以 stepSeq 用 0，attribution 留空。
 */
export async function collectFromLedger(ledgerService, options = {}) {
    if (!ledgerService) return []
    const since = options.since ?? new Date(Date.now() - 3600_000).toISOString()
    const sessions = await ledgerService.listSessions?.({ since })
    if (!Array.isArray(sessions)) return []
    const envelopes = []
    for (const session of sessions) {
        const envelope = toEnvelope(
            {
                type: "usage/session",
                sessionId: session.id ?? session.sessionId,
                stepSeq: 0,
                ts: session.lastAt ?? session.updatedAt ?? new Date().toISOString(),
                tokens: { in: session.tokensIn, out: session.tokensOut, cacheRead: session.tokensCacheRead },
                cost: session.cost,
                model: session.model,
            },
            options,
        )
        if (envelope) envelopes.push(envelope)
    }
    return envelopes
}
