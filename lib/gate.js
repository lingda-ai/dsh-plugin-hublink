/**
 * 权限门（dsh-perm-gate）联动：规则下发 + 判定归集
 *
 * 我们只做"控制面"，不做第二个 enforcement：规则来自 Hub 策略，写进 perm-gate 的
 * rulesFile；判定来自 perm-gate 自己的 events.jsonl，按行增量上报。
 *
 * 三个签名都保持纯函数（除显式的文件 IO 助手），方便单测：
 *   - extractGateRules(policy)      从 /policy 载荷里挑出 rules
 *   - mapGateEvent(line, fallback)  把 perm-gate 的一行事件映射成 Hub 事件
 *   - readGateEvents(path, offset)  从 offset 读新行（按字节，避免整文件重读）
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, openSync, readSync, closeSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export const DEFAULT_GATE = {
    enabled: true,
    rulesPath: "~/.dsh/perm-gate/rules.yml",
    eventsPath: "~/.dsh/perm-gate/events.jsonl",
    offsetPath: "~/.dsh/telemetry/hublink-gate-offset.json",
    batchSize: 50,
}

/** 从策略载荷里取 gate 规则（没有就返回 null，表示"这一版不下发规则"） */
export function extractGateRules(policy) {
    const rules = policy?.gate?.rules
    return typeof rules === "string" && rules.trim() !== "" ? rules : null
}

/** 一行事件 → Hub 事件体；解析不了返回 null，由调用方计入 skipped */
export function mapGateEvent(line, options = {}) {
    if (typeof line !== "string" || line.trim() === "") return null
    let raw
    try {
        raw = JSON.parse(line)
    } catch {
        return null
    }
    if (!raw || typeof raw !== "object") return null
    const tool = typeof raw.tool === "string" ? raw.tool : ""
    const kind = typeof raw.kind === "string" ? raw.kind : typeof raw.decision === "string" ? raw.decision : ""
    if (!tool || !kind) return null

    const normalizedKind = kind === "allow" ? "auto" : kind
    if (!["auto", "ask", "deny"].includes(normalizedKind)) return null
    const occurredAt = normalizeTime(raw.at ?? raw.ts ?? raw.timestamp ?? raw.time ?? options.fallbackTime)
    const eventId = createHash("sha256").update(line.trim()).digest("hex").slice(0, 32)
    return {
        eventId,
        sessionId: typeof raw.sessionId === "string" ? raw.sessionId : undefined,
        tool,
        decision: normalizedKind,
        reason: typeof raw.reason === "string" ? raw.reason : undefined,
        verdict: typeof raw.verdict === "string" ? raw.verdict : undefined,
        risk: typeof raw.risk === "string" ? raw.risk : undefined,
        occurredAt: occurredAt ?? new Date().toISOString(),
    }
}

function normalizeTime(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
        // perm-gate 用 Date.now() 毫秒；小于 1e12 的当作秒
        const ms = value < 1e12 ? value * 1000 : value
        return new Date(ms).toISOString()
    }
    if (typeof value === "string" && value !== "") {
        const ms = Date.parse(value)
        if (!Number.isNaN(ms)) return new Date(ms).toISOString()
    }
    return null
}

/** 规则写入：内容变了才写，旧文件先备份；返回是否写入与内容 sha */
export function writeGateRules(rulesPath, rules, options = {}) {
    const now = options.now ?? new Date()
    const stamp = now.toISOString().replace(/[:.]/g, "-")
    const sha = createHash("sha256").update(rules).digest("hex").slice(0, 12)
    if (existsSync(rulesPath)) {
        const current = readFileSync(rulesPath, "utf8")
        if (current === rules) return { written: false, sha, backup: null }
        const backup = `${rulesPath}.bak-${stamp}`
        mkdirSync(dirname(rulesPath), { recursive: true, mode: 0o700 })
        renameSync(rulesPath, backup)
        writeFileSync(rulesPath, rules, { mode: 0o600 })
        return { written: true, sha, backup }
    }
    mkdirSync(dirname(rulesPath), { recursive: true, mode: 0o700 })
    writeFileSync(rulesPath, rules, { mode: 0o600 })
    return { written: true, sha, backup: null }
}

/** 读取 offset 之后的完整行（末行不完整时保留给下一轮） */
export function readGateEvents(eventsPath, offset = 0) {
    if (!existsSync(eventsPath)) return { events: [], nextOffset: offset, pending: 0 }
    const size = statSync(eventsPath).size
    if (size < offset) offset = 0 // 文件被轮转/清空，从头读
    if (size === offset) return { events: [], nextOffset: offset, pending: 0 }

    const fd = openSync(eventsPath, "r")
    try {
        const buffer = Buffer.alloc(size - offset)
        readSync(fd, buffer, 0, buffer.length, offset)
        const text = buffer.toString("utf8")
        const lastNewline = text.lastIndexOf("\n")
        if (lastNewline === -1) return { events: [], nextOffset: offset, pending: text.length }
        const complete = text.slice(0, lastNewline + 1)
        const lines = complete.split("\n").filter((line) => line.trim() !== "")
        return { events: lines, nextOffset: offset + Buffer.byteLength(complete, "utf8"), pending: text.length - Buffer.byteLength(complete, "utf8") }
    } finally {
        closeSync(fd)
    }
}

export function readOffset(path) {
    if (!existsSync(path)) return 0
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"))
        return Number.isFinite(parsed?.offset) ? parsed.offset : 0
    } catch {
        return 0
    }
}

export function writeOffset(path, offset, extra = {}) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, JSON.stringify({ offset, ...extra, updatedAt: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 })
}

/**
 * 一轮归集：读新行 → 映射 → 上报 → 只有成功才推进 offset
 *
 * 失败不推进：宁可重发（服务端按 eventId 幂等），也不能丢审计。
 */
export async function shipGateEvents(context) {
    const { client, config } = context
    const gate = { ...DEFAULT_GATE, ...(config.gate ?? {}) }
    const offset = readOffset(gate.offsetPath)
    const { events, nextOffset } = readGateEvents(gate.eventsPath, offset)
    if (events.length === 0) return { sent: 0, accepted: 0, duplicated: 0, skipped: 0, offset }

    const mapped = []
    let skipped = 0
    for (const line of events) {
        const event = mapGateEvent(line)
        if (!event) skipped += 1
        else mapped.push(event)
    }

    let accepted = 0
    let duplicated = 0
    for (let i = 0; i < mapped.length; i += gate.batchSize) {
        const batch = mapped.slice(i, i + gate.batchSize)
        const result = await client.gateEvents(batch)
        if (result.status !== 202) {
            return { sent: 0, accepted, duplicated, skipped, offset, error: `HTTP ${result.status}`, pendingOffset: nextOffset }
        }
        accepted += Number(result.json?.accepted ?? 0)
        duplicated += Number(result.json?.duplicated ?? 0)
    }

    writeOffset(gate.offsetPath, nextOffset, { eventsPath: gate.eventsPath })
    return { sent: mapped.length, accepted, duplicated, skipped, offset: nextOffset }
}
