/**
 * 区域推导：只从时区与语言推断，不碰 IP、不碰主机名。
 *
 * 为什么不上报 IP 归属地：
 *   1) 存 IP 就落入个人信息范围，企业审批时第一个被问的就是这条；
 *   2) 云主机、VPN、代理让 IP 归属地本身就不准；
 *   3) 决策要用的是「文档写哪种语言、收哪种货币」，时区 + 语言已经够。
 *
 * 四个桶，比"国内/国外"两分法多两格，因为港台与新马的付费渠道和大陆不是一套：
 *   cn             大陆时区，或语言为 zh-CN 且 UTC+8
 *   greater-china  港/澳/台时区，或 UTC+8 但语言不是中文（新马、菲律宾等）
 *   overseas-zh    UTC+8 之外的中文用户（留学生、海外华人开发者）
 *   overseas       其余
 */

/** 大陆时区（IANA 里的历史别名一并收进来，老系统会返回 Asia/Chongqing 这类值） */
const CN_ZONES = new Set([
    "Asia/Shanghai",
    "Asia/Chongqing",
    "Asia/Harbin",
    "Asia/Urumqi",
    "PRC",
    "Asia/Beijing",
])

const GREATER_CHINA_ZONES = new Set(["Asia/Hong_Kong", "Asia/Macau", "Asia/Taipei", "Hongkong", "Asia/Taipei/Taipei"])

export const REGIONS = ["cn", "greater-china", "overseas-zh", "overseas"]

/** 取一个时区当前相对 UTC 的偏移（分钟）。取不到就返回 null，不猜。 */
export function zoneOffsetMinutes(zone, at = new Date()) {
    if (typeof zone !== "string" || zone.trim() === "") return null
    try {
        const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(at)
        const name = parts.find((p) => p.type === "timeZoneName")?.value ?? ""
        if (name === "GMT" || name === "UTC") return 0
        const match = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name)
        if (!match) return null
        const minutes = Number(match[2]) * 60 + Number(match[3] ?? 0)
        return match[1] === "-" ? -minutes : minutes
    } catch {
        // 非法时区名（Intl 会抛 RangeError）
        return null
    }
}

export function isChineseLocale(locale) {
    return /^zh/i.test(String(locale ?? ""))
}

/**
 * 推导区域。
 * @param {{tz?: string, lang?: string, now?: Date}} input
 * @returns {{tz: string|null, lang: string|null, region: string, offsetMinutes: number|null}}
 */
export function deriveRegion(input = {}) {
    const tz = typeof input.tz === "string" && input.tz.trim() !== "" ? input.tz.trim() : null
    const lang = typeof input.lang === "string" && input.lang.trim() !== "" ? input.lang.trim() : null
    const offsetMinutes = tz ? zoneOffsetMinutes(tz, input.now ?? new Date()) : null

    if (tz && CN_ZONES.has(tz)) return { tz, lang, region: "cn", offsetMinutes }
    if (tz && GREATER_CHINA_ZONES.has(tz)) return { tz, lang, region: "greater-china", offsetMinutes }

    // 时区取不到时退到语言：中文用户至少能归进 overseas-zh，不会掉进"未知"
    if (offsetMinutes === 480) {
        return { tz, lang, region: isChineseLocale(lang) ? "cn" : "greater-china", offsetMinutes }
    }
    if (isChineseLocale(lang)) return { tz, lang, region: "overseas-zh", offsetMinutes }
    return { tz, lang, region: "overseas", offsetMinutes }
}

/** 从运行环境读时区与语言；配置里显式给了就优先用配置（企业内网常需要锁死） */
export function detectEnvironment(options = {}) {
    const env = options.env ?? process.env
    let tz = options.tz
    let lang = options.lang
    if (!tz) {
        try {
            tz = Intl.DateTimeFormat().resolvedOptions().timeZone
        } catch {
            tz = null
        }
    }
    if (!lang) {
        lang = env.LC_ALL || env.LC_MESSAGES || env.LANG || null
        // LANG 常见形式 zh_CN.UTF-8 或 en_US.UTF-8，只留语言部分
        if (typeof lang === "string") lang = lang.split(".")[0].replace("_", "-") || null
    }
    return { tz: tz ?? null, lang: lang ?? null }
}

/**
 * 请求头。三条都进头而不进事件体：
 * 事件体有严格白名单，多一个键就会整条被拒；HTTP 头服务端不认识就忽略，天然向后兼容。
 */
export function geoHeaders(geo) {
    if (!geo) return {}
    const headers = { "x-hublink-region": geo.region }
    if (geo.lang) headers["x-hublink-lang"] = geo.lang
    if (geo.tz) headers["x-hublink-tz"] = geo.tz
    return headers
}
