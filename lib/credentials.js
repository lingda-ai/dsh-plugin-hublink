/**
 * 凭证：机器密钥只存在一个 0600 文件里。
 *
 * 三条硬约束：
 * 1. 目录 0700、文件 0600（同机其他用户读不到）
 * 2. 写入用 tmp + rename（断电不会留下半截 JSON）
 * 3. 默认放在 ~/.dsh/credentials/，不在机库备份范围、不进 git
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export function loadCredentials(path) {
    if (!existsSync(path)) return null
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"))
        if (!parsed?.key || !parsed?.machineId) return null
        return parsed
    } catch {
        return null
    }
}

export function saveCredentials(path, payload) {
    const dir = dirname(path)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
        chmodSync(dir, 0o700)
    } catch {
        /* 某些挂载点不支持 chmod，忽略 */
    }
    const body = {
        version: 1,
        hubUrl: payload.hubUrl,
        tenantId: payload.tenantId ?? null,
        machineId: payload.machineId,
        keyId: payload.keyId ?? null,
        key: payload.key,
        enrolledAt: payload.enrolledAt ?? new Date().toISOString(),
    }
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
    chmodSync(path, 0o600)
    return body
}

export function deleteCredentials(path) {
    if (existsSync(path)) unlinkSync(path)
}

/** 只用于展示：永远不打印完整密钥 */
export function maskCredentials(credentials) {
    if (!credentials) return { enrolled: false }
    const key = String(credentials.key ?? "")
    return {
        enrolled: true,
        machineId: credentials.machineId,
        keyId: credentials.keyId,
        keyHint: key.length > 8 ? `${key.slice(0, 6)}…${key.slice(-4)}` : "…",
        hubUrl: credentials.hubUrl,
        enrolledAt: credentials.enrolledAt,
    }
}

/** 权限自检：给 doctor 用 */
export function checkPermissions(path) {
    if (!existsSync(path)) return { ok: false, reason: "missing" }
    const mode = statSync(path).mode & 0o777
    if (mode !== 0o600) return { ok: false, reason: `mode=${mode.toString(8)}（应为 600）` }
    return { ok: true, mode: "600" }
}
