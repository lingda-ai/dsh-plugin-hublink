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
import { readFileSync } from "node:fs"
import { createTelemetryBackend, collectFromLedger, toEnvelope } from "./collect.js"
import { createGuard } from "./guard.js"
import { normalizeConfig, expandHome } from "./config.js"
import { loadCredentials } from "./credentials.js"
import { flushOnce } from "./flush.js"
import { createClient } from "./http.js"
import { createOutbox } from "./outbox.js"
import { refreshPolicy, evaluateBudget } from "./policy.js"
import { deriveRegion, detectEnvironment } from "./region.js"

export const name = "@lingda-ai/dsh-plugin-hublink"
export const inject = []

export function apply(ctx, rawConfig = {}) {
    // 0.3 起 loader 不再把 settings.json 的段自动塞进插件 config；为了兼容老配置，
    // 显式配置缺失时从 ~/.dsh/settings.json 的 "hublink" 段补齐。
    let input = rawConfig && typeof rawConfig === "object" ? rawConfig : {}
    if (!input.hubUrl || !input.machineId) {
        try {
            const document = JSON.parse(readFileSync(expandHome("~/.dsh/settings.json"), "utf8"))
            const section = document?.hublink
            if (section && typeof section === "object") input = { ...section, ...input }
        } catch {
            /* 没有 settings 文件就按原配置校验，下面会给出明确错误 */
        }
    }
    const normalized = normalizeConfig(input)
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
    // 成本护栏：先建 guard，采集侧才能把降级证据挂到事件上
    const guard = createGuard({ client, config, logger })
    const telemetry = createTelemetryBackend({
        outbox,
        rules: config.redactionRules,
        logger,
        flush: () => runFlush(),
        routingOf: (sessionId, ts, tokens) => guard.routingOf(sessionId, ts, tokens),
    })

    let lastFlush = null
    let lastPolicy = null
    let budgetState = null
    let timer = null
    let policyTimer = null
    let guardTimer = null
    let agentsRegistry = null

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
    let directCapture = true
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
                directCapture = false
                logger("已挂载 sessionTelemetry 后端（sharing=full，脱敏规则已前置）")
            } catch (error) {
                logger(`挂载 sessionTelemetry 失败，降级：${String(error?.message ?? error)}`)
            }
        })

        // 回退：只读消费 ledger，按小时补采会话级总量
        ctx.inject(["ledger"], (inner) => {
            const ledger = inner.ledger ?? (typeof inner.get === "function" ? inner.get("ledger") : null)
            if (directCapture || !ledger || seam !== "none") return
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
        if (guardTimer) clearInterval(guardTimer)
    }
    if (typeof ctx.effect === "function") ctx.effect(() => dispose)

    // ---- 成本护栏：turn 前选模型 + pre-step 兜底拦截 -------------------------
    // DSH 在 turn/start 发布的同一栈里就会读 model.current()，护栏在事件里
    // 直接 append 会撞 "cannot reenter"；所以真正生效的是「空闲时预选」：
    // 预算状态刷新完、以及 turn/start 之后一个微任务，把模型改好，下一轮
    // request/header 与 assistant/message.source.model 就会记降级模型。
    let guardSeam = "none"
    const agentMap = new Map()
    const selectFor = (agent, reason) => {
        if (!agent?.model?.select) return false
        const current = agent.model.current?.()
        if (!current?.model) return false
        const target = guard.onTurnStart(agent.session?.id ?? "", current)
        if (!target || target === current.model) return false
        try {
            agent.model.select({
                provider: current.provider,
                model: target,
                ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
            })
            return true
        } catch (error) {
            return false
        }
    }
    const applyAll = (reason) => {
        for (const agent of agentMap.values()) {
            if (!selectFor(agent, reason)) {
                queueMicrotask(() => selectFor(agent, `${reason}:retry`))
            }
        }
    }
    if (typeof ctx.inject === "function") {
        ctx.inject(["agents"], (inner) => {
            agentsRegistry = inner.agents ?? (typeof inner.get === "function" ? inner.get("agents") : null)
        })
    }
    if (typeof ctx.on === "function") {
        ctx.on("agent/created", ({ agent }) => {
            try {
                if (agent?.session?.id) {
                    agentMap.set(agent.session.id, agent)
                    selectFor(agent, "agent/created")
                }
            } catch (error) {
                logger(`agent/created 处理失败：${String(error?.message ?? error)}`)
            }
        })
        ctx.on("session/event", (session, event) => {
            try {
                const type = event?.type
                if (type === "assistant/message" && directCapture) {
                    const usage = event?.data?.usage
                    if (usage) {
                        const model = event?.data?.message?.source?.model ?? "unknown"
                        const tokens = {
                            in: Number(usage.inputTokens ?? 0),
                            out: Number(usage.outputTokens ?? 0),
                            cacheRead: Number(usage.cacheReadTokens ?? 0),
                        }
                        const cost = guard.costOf(model, tokens)
                        const envelope = toEnvelope({
                            sessionId: session?.id,
                            stepSeq: event.seq,
                            ts: event.time ?? Date.now(),
                            tokens,
                            model,
                            ...(cost ? { cost } : {}),
                            plugin: { name: "@lingda-ai/dsh-plugin-hublink" },
                        }, { rules: config.redactionRules, routingOf: guard.routingOf })
                        if (envelope) {
                            outbox.append([envelope])
                            void runFlush()
                        }
                    }
                }
                if (type === "turn/end") void guard.refreshStatus().then(() => applyAll("turn/end"))
                if (type === "request/header") {
                    const model = event?.data?.header?.config?.model
                    guard.onHeader(session?.id, model)
                    return
                }
                if (type !== "turn/start") return
                const agent = agentsRegistry?.get?.(session?.id) ?? agentMap.get(session?.id)
                if (!agent) return
                agentMap.set(session.id, agent)
                selectFor(agent, "turn/start")
                // 同一栈里 append 会撞发布锁，推迟一个微任务给后续 step / 下一轮
                queueMicrotask(() => selectFor(agent, "turn/start:retry"))
            } catch (error) {
            }
        })
        ctx.on("agent/pre-step", (payload, next) => guard.preStep(payload, next), { prepend: true })
        guardSeam = "prefetch-select+pre-step"
        if (directCapture) seam = "session-events"
        guard.refreshStatus().then(() => applyAll("refresh"))
        guardTimer = setInterval(() => {
            guard.sweep()
            void guard.refreshStatus().then(() => applyAll("timer"))
        }, 20_000)
        guardTimer.unref?.()
    }

    return {
        status: () => ({
            ready: true,
            machineId: credentials.machineId,
            hubUrl: config.hubUrl,
            seam,
            guard: { seam: guardSeam, enabled: guard.enabled, agents: Boolean(agentsRegistry), ...guard.stats() },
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
