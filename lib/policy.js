/**
 * 策略：拉取 + 本地缓存 + ETag。
 *
 * 每 5 分钟一次，绝大多数轮询会是 304（几十字节），成本可忽略。
 * 缓存落盘是为了"hub 挂了也能知道上一版策略"，而不是为了省流量。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export function readCache(path) {
    if (!existsSync(path)) return null
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"))
        return parsed?.etag && parsed?.policy ? parsed : null
    } catch {
        return null
    }
}

export function writeCache(path, etag, policy) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify({ etag, policy, fetchedAt: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 })
    renameSync(tmp, path)
}

/**
 * 取一次策略。返回 {policy, etag, notModified}
 * 304 时沿用旧缓存；网络错误时也沿用旧缓存并标记 stale，不让调度因为 hub 抖动而乱跑。
 */
export async function refreshPolicy(context) {
    const { client, cachePath } = context
    const cached = readCache(cachePath)
    let result
    try {
        result = await client.policy(cached?.etag)
    } catch (error) {
        return { policy: cached?.policy ?? null, etag: cached?.etag ?? null, stale: true, error: String(error?.message ?? error) }
    }

    if (result.status === 304) {
        return { policy: cached?.policy ?? null, etag: cached?.etag ?? null, notModified: true }
    }
    const payload = result.json?.data ?? result.json
    if (result.status === 200 && payload?.policy) {
        writeCache(cachePath, payload.etag, payload.policy)
        return { policy: payload.policy, etag: payload.etag, notModified: false }
    }
    return { policy: cached?.policy ?? null, etag: cached?.etag ?? null, stale: true, status: result.status }
}

/**
 * 阈值判定：返回应当在本地做的动作（提示），真正阻断只有 gateway 执行人能做到。
 */
export function evaluateBudget(policy, spend) {
    if (!policy?.budget || policy.budget.limit === null || policy.budget.limit === undefined) {
        return { state: "unlimited", ratio: null, actions: [] }
    }
    const limit = Number(policy.budget.limit)
    if (!Number.isFinite(limit) || limit <= 0) return { state: "unlimited", ratio: null, actions: [] }
    const ratio = Number(spend) / limit
    const thresholds = Array.isArray(policy.budget.thresholds) ? policy.budget.thresholds : [0.8, 1.0]
    const crossed = thresholds.filter((t) => ratio >= t)
    if (crossed.length === 0) return { state: "ok", ratio, actions: [] }
    const highest = Math.max(...crossed)
    const actions = highest >= 1 ? ["warn", ...(policy.budget.actions ?? [])] : ["notice"]
    return {
        state: ratio >= 1 ? "exceeded" : "warning",
        ratio,
        actions,
        executor: policy.budget.executor ?? "agent",
        note: ratio >= 1 && (policy.budget.executor ?? "agent") === "agent" ? "本机只能提示，不会拦请求；要拦需切到网关执行人" : null,
    }
}
