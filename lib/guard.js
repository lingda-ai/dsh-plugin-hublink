/**
 * 成本护栏客户端（token-guard）
 *
 * 真正省钱必须发生在请求发出前。两段机制：
 *   1. `session/event` 的 `turn/start`：同步按预算档位调 `agent.model.select()`，
 *      让本轮请求头、会话日志、账单归因一起变成降级模型；
 *   2. `agent/pre-step`：兜底检查 hub 是否 402，明确拒绝才中断本次调用。
 *
 * 为什么不是 `agent/request`：DSH 0.2.2-rc.5 在步前就固定模型，改 agent/request
 * 会直接报 “proposed … after step preparation fixed”。为什么不在 pre-step 改：
 * pre-step 的 selection 在进入 waterfall 前已被读走，改了也只影响下一轮。
 *
 * 三条硬约束：hub 连不上按原模型放行；状态缓存 15 秒；证据只记确实降级的轮次。
 */

export const ROUTE_PATH = "/route"

/** 默认价表：元 / 百万 tokens。只用于算「原模型应付」，不参与计费。 */
export const DEFAULT_PRICES = Object.freeze({
    "deepseek-v4": { input: 3, output: 6 },
    "deepseek-v4-pro": { input: 3, output: 6 },
    "deepseek-v4-mini": { input: 0.6, output: 1.2 },
    "deepseek-v4-flash": { input: 0.6, output: 1.2 },
    "deepseek-flash": { input: 1, output: 2 },
    "deepseek-chat": { input: 1, output: 2 },
    "deepseek-reasoner": { input: 1, output: 2 },
})

const STATUS_TTL_MS = 15_000
const KEEP_MS = 10 * 60_000
const MAX_NOTES = 200

export function createGuard({ client, config, logger = () => {} }) {
    const guard = config?.guard ?? {}
    const enabled = guard.enabled !== false
    const blockOnExhausted = guard.blockOnExhausted !== false
    const prices = { ...DEFAULT_PRICES, ...(guard.prices ?? {}) }

    /** 全局预算状态（不带模型），turn/start 要同步读 */
    let status = null
    let statusAt = 0
    /** sessionId → { baseModel, guardModel }，用于预算恢复后还原用户原模型 */
    const sessions = new Map()
    /** sessionId → 最近降级记录 */
    const notes = new Map()

    async function refreshStatus() {
        try {
            const response = await client.budget()
            if (response.status !== 200) throw new Error(`budget ${response.status}`)
            const body = response.json?.data ?? response.json ?? {}
            status = {
                state: body.state ?? "ok",
                percent: body.percent ?? 0,
                action: body.action ?? "warn",
                downgradeModel: body.downgradeModel ?? null,
                currency: body.currency ?? "CNY",
            }
            statusAt = Date.now()
            return status
        } catch (error) {
            logger(`预算状态不可用，按原模型放行：${String(error?.message ?? error)}`)
            return null
        }
    }

    function statusFresh() {
        return status && Date.now() - statusAt <= STATUS_TTL_MS * 2 ? status : null
    }

    /**
     * turn 开始前同步决定本轮模型；同时把证据记下来。
     * @returns {string|null} 需要切换到的模型；null 表示不动
     */
    function onTurnStart(sessionId, current) {
        if (!enabled || !current?.model) return null
        const record = sessions.get(sessionId) ?? { baseModel: current.model, guardModel: null }
        // 用户自己换过模型：不是护栏选的，就把它当新的原模型
        if (record.guardModel && current.model !== record.guardModel) record.baseModel = current.model
        sessions.set(sessionId, record)

        const live = statusFresh()
        if (!live) return null
        const target = live.downgradeModel

        if (live.state !== "ok" && target && target !== current.model) {
            record.guardModel = target
            logger(`预算到线（${live.percent}%）：${record.baseModel} → ${target}`)
            return target
        }
        if (live.state === "ok" && record.guardModel && current.model === record.guardModel) {
            const restore = record.baseModel
            record.guardModel = null
            if (restore && restore !== current.model) {
                logger(`预算恢复：${current.model} → ${restore}`)
                return restore
            }
        }
        return null
    }

    function remember(sessionId, requestedModel, effectiveModel, at = Date.now()) {
        if (typeof sessionId !== "string" || sessionId.length === 0) return
        const list = notes.get(sessionId) ?? []
        list.push({ at, requestedModel, effectiveModel })
        while (list.length > 20) list.shift()
        notes.set(sessionId, list)
    }

    /** 按价表算这次调用的应付金额；价表不认识就返回 null，不编造 */
    function costOf(model, tokens) {
        const price = prices[model]
        if (!price) return null
        const input = Number(tokens?.in ?? 0)
        const output = Number(tokens?.out ?? 0)
        const cache = Number(tokens?.cacheRead ?? 0)
        const cachePrice = Number.isFinite(price.cache) ? price.cache : price.input * 0.1
        const amount = (input * price.input + output * price.output + cache * cachePrice) / 1_000_000
        if (!(amount > 0)) return null
        return { amount: Number(amount.toFixed(8)), currency: "CNY", priceVersion: `token-guard-${price.input}/${price.output}` }
    }

    /** request/header 真正记下降级模型时才落证据，避免把没降的轮次算成省了钱 */
    function onHeader(sessionId, headerModel, at = Date.now()) {
        const record = sessions.get(sessionId)
        if (!record?.guardModel || !headerModel) return false
        if (headerModel !== record.guardModel || record.baseModel === headerModel) return false
        const list = notes.get(sessionId) ?? []
        const last = list[list.length - 1]
        if (last && last.effectiveModel === headerModel && at - last.at < 5_000) return false
        remember(sessionId, record.baseModel, headerModel, at)
        return true
    }

    /** 采集侧：给事件找最近的降级记录，算原模型应付 */
    function routingOf(sessionId, ts, tokens) {
        if (typeof sessionId !== "string") return null
        const list = notes.get(sessionId)
        if (!list?.length) return null
        const at = Number.isFinite(Date.parse(ts)) ? Date.parse(ts) : Date.now()
        let best = null
        for (const note of list) {
            if (Math.abs(note.at - at) <= KEEP_MS && (!best || Math.abs(note.at - at) < Math.abs(best.at - at))) best = note
        }
        if (!best || best.requestedModel === best.effectiveModel) return null
        const price = prices[best.requestedModel]
        if (!price) return null
        const input = Number(tokens?.in ?? 0)
        const output = Number(tokens?.out ?? 0)
        if (!(input > 0 || output > 0)) return null
        const baseline = (input * price.input + output * price.output) / 1_000_000
        return {
            requestedModel: best.requestedModel,
            effectiveModel: best.effectiveModel,
            baselineAmount: Number(baseline.toFixed(8)),
            priceVersion: `token-guard-${price.input}/${price.output}`,
        }
    }

    /** pre-step 兜底：hub 明确 402 才中断 */
    async function preStep(payload, next) {
        if (!enabled) return next()
        const model = payload?.modelSelection?.model
        if (typeof model !== "string" || model.length === 0) return next()
        try {
            const response = await client.route({ model })
            const body = response.json?.data ?? response.json ?? {}
            if (response.status === 402 || body?.allowed === false) {
                if (blockOnExhausted) throw new Error(`预算已用尽，本次模型调用被灵港拒绝（${body?.reason ?? "budget_exhausted"}）`)
                logger("预算已用尽，但 blockOnExhausted=false，继续调用")
            }
        } catch (error) {
            if (String(error?.message ?? "").includes("预算已用尽")) throw error
            logger(`护栏判定失败，按原模型放行：${String(error?.message ?? error)}`)
        }
        return next()
    }

    function sweep() {
        for (const [sessionId, list] of notes) {
            const fresh = list.filter((note) => Date.now() - note.at <= KEEP_MS)
            if (fresh.length) notes.set(sessionId, fresh)
            else notes.delete(sessionId)
        }
        while (notes.size > MAX_NOTES) notes.delete(notes.keys().next().value)
        if (sessions.size > 1000) {
            for (const key of [...sessions.keys()].slice(0, sessions.size - 1000)) sessions.delete(key)
        }
    }

    return {
        refreshStatus,
        onTurnStart,
        onHeader,
        costOf,
        preStep,
        routingOf,
        sweep,
        enabled,
        stats: () => ({ status: statusFresh(), sessions: sessions.size, notes: notes.size }),
    }
}
