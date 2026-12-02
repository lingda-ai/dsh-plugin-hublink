/**
 * hublink：把本机用量上报到灵港（LingPort）hub 的采集端。
 *
 * 三件事，且只有三件：
 *   1. 采（走官方 sessionTelemetry seam，脱敏规则前置）
 *   2. 存（append-only outbox，断电不丢）
 *   3. 送（批量 + 幂等 eventId，失败分类处理，密钥只存 0600）
 *
 * 刻意不做：面板、图表、额度拦截。拦截必须在 LLM 网关，插件侧拦不住；
 * 面板由 hub 控制台与空港套件负责，这里重复做只会造成"两个金额"。
 */
import { createTelemetryBackend, collectFromLedger } from "./collect.js"
import { normalizeConfig } from "./config.js"
import { loadCredentials } from "./credentials.js"
import { flushOnce } from "./flush.js"
import { createClient } from "./http.js"
import { createOutbox } from "./outbox.js"
import { refreshPolicy, evaluateBudget } from "./policy.js"
import { deriveRegion, detectEnvironment } from "./region.js"

export const name = "@lingda-ai/dsh-plugin-hublink"
export const inject = []

export function apply(ctx, rawConfig = {}) {
    const normalized = normalizeConfig(rawConfig)
    const logger = (message) => {
        try {
            ctx.logger?.info?.(`[hublink] ${message}`)
        } catch {
            /* 宿主没有 logger 就算了 */
        }
    }

    if (!normalized.ok) {
        // 配置不完整就不启动：宁可显式失败，也不要半套配置静默上传
        logger(`配置未就绪，采集未启动：${normalized.errors.join("；")}`)
        return {
            status: () => ({ ready: false, errors: normalized.errors }),
            flush: async () => ({ ready: false }),
        }
    }

    const config = normalized.config
    const credentials = loadCredentials(config.credentialsPath)
    if (!credentials) {
        logger(`未纳管：缺少 ${config.credentialsPath}，先跑 hublink enroll`)
        return {
            status: () => ({ ready: false, errors: ["not-enrolled"] }),
            flush: async () => ({ ready: false }),
        }
    }

    // 区域标签在启动时算一次就够：时区与语言不会在运行中变，重复算只会让每条请求都多两行代码
    const geo = config.collect.region
        ? deriveRegion({ ...detectEnvironment({ tz: config.tz, lang: config.lang }) })
        : null
    if (geo) logger(`区域标签 ${geo.region}（tz=${geo.tz ?? "未知"} lang=${geo.lang ?? "未知"}）`)

    const outbox = createOutbox(config.spoolPath)
    const client = createClient({
        hubUrl: config.hubUrl,
        key: credentials.key,
        timeoutMs: config.requestTimeoutMs,
        geo: geo ? { region: geo.region, lang: geo.lang, tz: geo.tz } : null,
    })
    const telemetry = createTelemetryBackend({
        outbox,
        rules: config.redactionRules,
        logger,
        flush: () => runFlush(),
    })

    let lastFlush = null
    let lastPolicy = null
    let budgetState = null
    let timer = null
    let policyTimer = null

    async function runFlush() {
        try {
            lastFlush = await flushOnce({ outbox, client, batchSize: config.batchSize, logger })
            return lastFlush
        } catch (error) {
            lastFlush = { error: String(error?.message ?? error) }
            return lastFlush
        }
    }

    async function runPolicy() {
        try {
            lastPolicy = await refreshPolicy({ client, cachePath: config.policyCachePath })
            budgetState = evaluateBudget(lastPolicy.policy, lastFlush?.acceptedCost ?? 0)
            return lastPolicy
        } catch (error) {
            lastPolicy = { error: String(error?.message ?? error) }
            return lastPolicy
        }
    }

    // 官方 seam 优先；宿主没有就降级，并明确在 status 里标出来
    let seam = "none"
    if (typeof ctx.inject === "function") {
        ctx.inject(["sessionTelemetry"], (inner) => {
            const service = inner.sessionTelemetry ?? (typeof inner.get === "function" ? inner.get("sessionTelemetry") : null)
            if (!service) return
            const register = service.register ?? service.addBackend ?? service.use
            if (typeof register !== "function") {
                logger("sessionTelemetry 存在但没有 register/addBackend，保持回退模式")
                return
            }
            try {
                service.register(telemetry)
                seam = "sessionTelemetry"
                logger("已挂载 sessionTelemetry 后端（sharing=full，脱敏规则已前置）")
            } catch (error) {
                logger(`挂载 sessionTelemetry 失败，降级：${String(error?.message ?? error)}`)
            }
        })

        // 回退：只读消费 ledger，按小时补采会话级总量
        ctx.inject(["ledger"], (inner) => {
            const ledger = inner.ledger ?? (typeof inner.get === "function" ? inner.get("ledger") : null)
            if (!ledger || seam !== "none") return
            seam = "ledger"
            logger("未找到 sessionTelemetry，降级为 ledger 会话级补采（无逐 step 粒度）")
            const tick = async () => {
                try {
                    const envelopes = await collectFromLedger(ledger, { rules: config.redactionRules })
                    if (envelopes.length > 0) outbox.append(envelopes)
                } catch (error) {
                    logger(`ledger 补采失败：${String(error?.message ?? error)}`)
                }
            }
            if (typeof inner.effect === "function") inner.effect(() => {
                timer = setInterval(tick, config.flushIntervalSeconds * 1000)
                return () => clearInterval(timer)
            })
        })
    } else {
        logger("宿主不支持 ctx.inject，仅本地 spool 可用")
    }

    timer = setInterval(() => runFlush(), config.flushIntervalSeconds * 1000)
    policyTimer = setInterval(() => runPolicy(), config.policyIntervalSeconds * 1000)
    runPolicy()

    const dispose = () => {
        if (timer) clearInterval(timer)
        if (policyTimer) clearInterval(policyTimer)
    }
    if (typeof ctx.effect === "function") ctx.effect(() => dispose)

    return {
        status: () => ({
            ready: true,
            machineId: credentials.machineId,
            hubUrl: config.hubUrl,
            seam,
            geo: geo ? { region: geo.region, tz: geo.tz, lang: geo.lang } : null,
            outbox: outbox.stats(),
            telemetry: telemetry.stats(),
            lastFlush,
            policy: lastPolicy?.policy ? { version: lastPolicy.policy.version, etag: lastPolicy.etag } : null,
            budget: budgetState,
        }),
        flush: runFlush,
        policy: runPolicy,
        dispose,
    }
}
