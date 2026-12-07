/**
 * HTTP：三个端点 + 明确的失败分类。
 *
 * 分类比"重试几次"更重要：
 *   - 401/403：密钥失效或被吊销 → 不能重试，必须重新纳管（数据留在 outbox 不能丢）
 *   - 413：批次太大 → 拆半重投
 *   - 400：整批被拒 → 丢掉这一批并记账，不能让 spool 卡死
 *   - 429：按 Retry-After 退避
 *   - 5xx / 网络错误：指数退避重试
 */
import { geoHeaders } from "./region.js"

export const PATHS = {
    route: "/route",
    budget: "/budget",
    ingest: "/ingest",
    enroll: "/enroll",
    policy: "/policy",
    gateEvents: "/gate/events",
    gateSummary: "/gate/summary",
}

export function createClient(options) {
    const { hubUrl, key, timeoutMs = 10_000, fetchImpl = globalThis.fetch, geo = null } = options

    async function request(path, init = {}) {
        const url = `${hubUrl}${path}`
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        try {
            const response = await fetchImpl(url, {
                ...init,
                signal: controller.signal,
                headers: {
                    ...geoHeaders(geo),
                    ...(init.headers ?? {}),
                    ...(key ? { "x-api-key": key } : {}),
                },
            })
            const text = await response.text()
            let json = null
            if (text) {
                try {
                    json = JSON.parse(text)
                } catch {
                    json = { raw: text.slice(0, 200) }
                }
            }
            return { status: response.status, headers: response.headers, json }
        } finally {
            clearTimeout(timer)
        }
    }

    return {
        hubUrl,

        /** 成本护栏预检：返回 hub 对本次模型调用的路由决定（200 / 402 都要带回） */
        async route(body) {
            return request(PATHS.route, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
            })
        },

        /** 机器面预算状态（不带模型）：turn 开始前同步用 */
        async budget() {
            return request(PATHS.budget, { method: "GET" })
        },

        async ingest(body) {
            return request(PATHS.ingest, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
            })
        },

        async policy(ifNoneMatch) {
            return request(PATHS.policy, {
                method: "GET",
                headers: ifNoneMatch ? { "if-none-match": ifNoneMatch } : {},
            })
        },

        async gateEvents(events) {
            return request(PATHS.gateEvents, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ events }),
            })
        },

        async gateSummary(days = 7) {
            return request(`${PATHS.gateSummary}?days=${days}`, { method: "GET" })
        },

        async enroll(payload) {
            return request(PATHS.enroll, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(payload),
            })
        },
    }
}

/** 把一次 HTTP 结果归成动作 */
export function classify(result) {
    const status = result.status
    const code = result.json?.code ?? result.json?.data?.code ?? null
    const body = result.json?.data ?? result.json
    if (status === 202) return { action: "ok", duplicated: body?.duplicated ?? 0, accepted: body?.accepted ?? 0 }
    if (status === 200) return { action: "ok" }
    if (status === 304) return { action: "not-modified" }
    if (status === 413) return { action: "split" }
    if (status === 401 || status === 403) return { action: "reauth", code }
    if (status === 429) {
        const retryAfter = Number(result.headers?.get?.("retry-after") ?? 0)
        return { action: "backoff", retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 5 }
    }
    if (status === 400) return { action: "drop", code, message: result.json?.message }
    if (status >= 500) return { action: "retry", status }
    return { action: "retry", status }
}

/** 指数退避序列（秒） */
export function backoffSeconds(attempt, base = 2, cap = 300) {
    return Math.min(cap, base ** Math.max(0, attempt - 1))
}
