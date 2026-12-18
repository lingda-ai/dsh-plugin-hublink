/**
 * 配置：读 settings 里的一段，做严格校验与默认值填充。
 *
 * 原则：宁可启动失败，也不要"带着半套配置静默跑"——半套配置最常见的后果是
 * 凭证路径写错导致密钥落进机库备份，或者 hubUrl 写错导致 spool 无限增长。
 */

export const DEFAULT_CONFIG = {
    hubUrl: null,
    tenantId: null,
    machineId: null,
    credentialsPath: "~/.dsh/credentials/hublink.json",
    spoolPath: "~/.dsh/telemetry/hublink-outbox.jsonl",
    policyCachePath: "~/.dsh/telemetry/hublink-policy.json",
    flushIntervalSeconds: 60,
    policyIntervalSeconds: 300,
    batchSize: 100,
    requestTimeoutMs: 10_000,
    maxRetries: 5,
    collect: {
        allow: ["model", "tokens", "cost", "tool", "configVersion", "plugin"],
        deny: ["prompt", "response", "content", "filePath", "userName", "env"],
        sampleRate: 1,
        // 只上报由时区/语言推出的区域标签，不采 IP；企业内网可以在 profile 里关掉
        region: true,
    },
    redactionRules: "builtin",
    // 成本护栏：hub 下发预算，客户端在调用前换模型；hub 明确拒绝才中断
    guard: {
        enabled: true,
        blockOnExhausted: true,
        prices: {},
    },
    // 权限门联动：规则写到 perm-gate 的 rulesFile，判定从它自己的 events.jsonl 归集
    gate: {
        enabled: true,
        rulesPath: "~/.dsh/perm-gate/rules.yml",
        eventsPath: "~/.dsh/perm-gate/events.jsonl",
        offsetPath: "~/.dsh/telemetry/hublink-gate-offset.json",
        batchSize: 50,
    },
}

const REQUIRED = ["hubUrl", "machineId"]
void REQUIRED

/** 把 `~/x` 展开成绝对路径；不依赖 process.env.HOME 以外的变量 */
export function expandHome(p, home = process.env.HOME ?? "") {
    if (typeof p !== "string" || p.length === 0) return p
    if (p === "~") return home
    if (p.startsWith("~/")) return `${home}${p.slice(1)}`
    return p
}

/**
 * 校验并归一化配置。
 * @returns {{ok: true, config: object} | {ok: false, errors: string[]}}
 */
export function normalizeConfig(input = {}, options = {}) {
    const home = options.home ?? process.env.HOME ?? ""
    const errors = []
    const config = {
        ...DEFAULT_CONFIG,
        ...input,
        collect: { ...DEFAULT_CONFIG.collect, ...(input.collect ?? {}) },
        gate: { ...DEFAULT_CONFIG.gate, ...(input.gate ?? {}) },
        guard: { ...DEFAULT_CONFIG.guard, ...(input.guard ?? {}), prices: { ...(input.guard?.prices ?? {}) } },
    }

    if (typeof config.hubUrl !== "string" || config.hubUrl.trim() === "") {
        errors.push("hubUrl 必填，例如 http://10.0.0.8:3000/extension/agentops/api/openapi")
    } else {
        try {
            const url = new URL(config.hubUrl)
            if (!/^https?:$/.test(url.protocol)) errors.push("hubUrl 只支持 http/https")
            // 去掉尾斜杠，后面统一拼 /ingest /policy /enroll
            config.hubUrl = config.hubUrl.replace(/\/+$/, "")
        } catch {
            errors.push(`hubUrl 不是合法 URL：${config.hubUrl}`)
        }
    }

    if (typeof config.machineId !== "string" || config.machineId.trim() === "") {
        errors.push("machineId 必填（建议用主机名+短哈希，稳定不变）")
    } else if (!/^[A-Za-z0-9._-]{3,64}$/.test(config.machineId)) {
        errors.push("machineId 只允许字母数字 . _ -，长度 3–64")
    }

    if (config.batchSize < 1 || config.batchSize > 200) {
        errors.push("batchSize 必须在 1–200 之间（服务端硬上限 200 条/批）")
    }
    if (!(config.collect.sampleRate >= 0 && config.collect.sampleRate <= 1)) {
        errors.push("collect.sampleRate 必须在 0–1 之间")
    }
    if (!Array.isArray(config.collect.allow) || !Array.isArray(config.collect.deny)) {
        errors.push("collect.allow / collect.deny 必须是数组")
    }
    if (typeof config.collect.region !== "boolean") {
        errors.push("collect.region 必须是布尔值（true = 上报区域标签）")
    }
    if (typeof config.guard.enabled !== "boolean") {
        errors.push("guard.enabled 必须是布尔值")
    }
    if (typeof config.guard.blockOnExhausted !== "boolean") {
        errors.push("guard.blockOnExhausted 必须是布尔值")
    }
    if (config.guard.prices !== null && typeof config.guard.prices !== "object") {
        errors.push("guard.prices 必须是 { 模型: {input, output} } 的对象")
    }
    if (config.tz !== null && config.tz !== undefined && (typeof config.tz !== "string" || config.tz.length > 48)) {
        errors.push("tz 必须是 48 字符以内的 IANA 时区名，例如 Asia/Shanghai")
    }
    if (config.lang !== null && config.lang !== undefined && (typeof config.lang !== "string" || config.lang.length > 24)) {
        errors.push("lang 必须是 24 字符以内的语言标签，例如 zh-CN")
    }

    config.credentialsPath = expandHome(config.credentialsPath, home)
    config.spoolPath = expandHome(config.spoolPath, home)
    config.policyCachePath = expandHome(config.policyCachePath, home)
    // 权限门三个路径也必须展开：gate watch/status 直接用它们 open/stat，
    // 留着 "~/" 会在 Node 里变成一个不存在的相对目录，表现为"0 条、offset 0"的静默空转。
    config.gate = {
        ...config.gate,
        rulesPath: expandHome(config.gate.rulesPath, home),
        eventsPath: expandHome(config.gate.eventsPath, home),
        offsetPath: expandHome(config.gate.offsetPath, home),
    }

    // 凭证与 spool 同目录，就必然被同一份备份/rsync 带走，直接拒绝启动
    const dirname = (p) => p.replace(/[^/]+$/, "")
    if (dirname(config.credentialsPath) === dirname(config.spoolPath)) {
        errors.push("credentialsPath 不能与 spoolPath 同目录（凭证会被备份带走）")
    }

    if (errors.length > 0) return { ok: false, errors }
    return { ok: true, config }
}

/** 从 dsh settings 结构里取本插件那段（兼容 `hublink`、新包名与旧 scoped 包名三种写法） */
export function pickConfig(settings = {}) {
    return settings.hublink ?? settings["dsh-plugin-hublink"] ?? settings["@lingda-ai/dsh-plugin-hublink"] ?? {}
}
