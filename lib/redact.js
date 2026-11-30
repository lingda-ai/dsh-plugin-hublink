/**
 * 脱敏：这是整条链路上最关键的模块，因为默认的 DSH 遥测是"完整事件镜像"，
 * assistant/message 带全文。任何一条没被投影掉的消息，都会变成"把整个对话上传"。
 *
 * 做法不是"删敏感字段"，而是**白名单投影**：从原始记录里只挑出允许的字段，
 * 其余一律不进入 payload。这样即使上游以后新增字段，也不会默认泄漏。
 */

/** 内建规则：每条规则拿到记录，返回 {keep:boolean, reason}；抛异常视为不通过 */
const BUILTIN_RULES = [
    {
        name: "message-content-never",
        // 消息类事件一律不采（它们是全文的主要载体）
        test: (record) =>
            /^(assistant|user|system)$/.test(String(record?.type ?? record?.kind ?? "").split("/")[0]),
        reason: "message-events-not-allowed",
    },
    {
        name: "no-free-text",
        test: (record) => typeof record?.text === "string" && record.text.length > 0,
        reason: "free-text-not-allowed",
    },
    {
        name: "no-path-like",
        test: (record) => {
            const hay = `${record?.toolName ?? ""}${record?.command ?? ""}`
            return /(\.\.\/|\/Users\/|\/home\/|[A-Za-z]:\\)/.test(hay)
        },
        reason: "path-like-payload",
    },
]

/**
 * 投影一条 canonical 记录成"可出机器的结构"。
 * 输出字段与 hub 端 `toUsageRow` 对齐，多一个字段都会被 hub 忽略，但这里仍严格限制。
 */
export function projectRecord(record, options = {}) {
    const allow = new Set(options.allow ?? ["model", "tokens", "cost", "tool", "configVersion", "plugin"])
    const deny = new Set(options.deny ?? ["prompt", "response", "content", "filePath", "userName", "env"])

    const out = {}

    // 标识类：必需，不参与 allow/deny 开关
    out.type = typeof record?.type === "string" ? record.type.slice(0, 64) : "usage/step"
    if (typeof record?.ts === "string" || typeof record?.ts === "number") out.ts = record.ts
    if (typeof record?.sessionId === "string") out.sessionId = record.sessionId.slice(0, 64)
    if (Number.isInteger(record?.stepSeq)) out.stepSeq = record.stepSeq

    if (allow.has("model")) {
        const model = record?.model ?? record?.modelName
        if (typeof model === "string" && model.length <= 64) out.model = model
    }

    if (allow.has("tokens")) {
        const inTok = pickInt(record, ["tokens.in", "tokens.input", "inputTokens", "promptTokens"])
        const outTok = pickInt(record, ["tokens.out", "tokens.output", "outputTokens", "completionTokens"])
        const cacheRead = pickInt(record, ["tokens.cacheRead", "cacheReadTokens", "cachedTokens"])
        if (inTok !== null || outTok !== null || cacheRead !== null) {
            out.tokens = { in: inTok ?? 0, out: outTok ?? 0, cacheRead: cacheRead ?? 0 }
        }
    }

    if (allow.has("cost")) {
        const amount = pickNumber(record, ["cost.amount", "costAmount", "amount"])
        const currency = record?.cost?.currency ?? record?.currency
        const priceVersion = record?.cost?.priceVersion ?? record?.priceVersion
        // 金额未知就不写 cost 字段，绝不写 0（hub 会把它算成"已知 0 元"）
        if (amount !== null && amount >= 0) {
            out.cost = {
                amount,
                currency: typeof currency === "string" && currency.length <= 8 ? currency : "CNY",
                ...(typeof priceVersion === "string" ? { priceVersion: priceVersion.slice(0, 32) } : {}),
            }
        }
    }

    if (allow.has("tool") && typeof (record?.tool ?? record?.toolName) === "string") {
        out.tool = String(record?.tool ?? record?.toolName).slice(0, 64)
    }

    if (allow.has("configVersion") && typeof record?.configVersion === "string") {
        out.configVersion = record.configVersion.slice(0, 32)
    }

    if (allow.has("plugin") && record?.plugin && typeof record.plugin === "object") {
        out.plugin = { name: String(record.plugin.name ?? "").slice(0, 64) }
    }

    // deny 优先级最高：即便上游把某字段塞进了 allow，也在这里抹掉
    for (const key of deny) {
        if (key in out) delete out[key]
        // 嵌套也不放过（只处理一层，够用且可预测）
        if (out.plugin && key in out.plugin) delete out.plugin[key]
    }

    return out
}

/**
 * 判定一条记录能否出机器。规则抛异常 = 不通过（fail-closed），
 * 这与 DSH 官方 "抛异常就拦下该条、不改写本地权威日志" 的语义一致。
 */
export function shouldSend(record, options = {}) {
    const rules = options.rules === "none" ? [] : BUILTIN_RULES
    for (const rule of rules) {
        let verdict
        try {
            verdict = rule.test(record)
        } catch (error) {
            return { ok: false, reason: `${rule.name}:threw`, error: String(error?.message ?? error) }
        }
        if (verdict) return { ok: false, reason: `${rule.name}:${rule.reason}` }
    }
    return { ok: true }
}

function pickInt(record, paths) {
    for (const path of paths) {
        const value = readPath(record, path)
        if (Number.isFinite(value)) {
            const n = Math.trunc(value)
            return n >= 0 ? n : null
        }
    }
    return null
}

function pickNumber(record, paths) {
    for (const path of paths) {
        const value = readPath(record, path)
        if (typeof value === "number" && Number.isFinite(value)) return value
        if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value)
    }
    return null
}

function readPath(obj, path) {
    let cur = obj
    for (const key of path.split(".")) {
        if (cur == null) return undefined
        cur = cur[key]
    }
    return cur
}

export { BUILTIN_RULES }
