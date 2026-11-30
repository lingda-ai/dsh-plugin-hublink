/**
 * outbox：追加写 JSONL，ack 后重写剩余行。
 *
 * 为什么不用内存队列：插件会被重启、机器会断电。内存队列一定会丢数据，
 * 而"少报几步"在 FinOps 里是最难发现、最难解释的错。
 *
 * 格式：一行一个信封 { eventId, at, payload }，eventId 是发送前生成一次并固定下来的 UUID，
 * 重发时不变 —— 服务端幂等键 (tenant, machine, session, step_seq) 因此能真正生效。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export function createOutbox(path, options = {}) {
    const now = options.now ?? (() => Date.now())
    let dirReady = false

    const ensureDir = () => {
        if (dirReady) return
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        dirReady = true
    }

    return {
        path,

        /** 追加一批信封；返回写入条数 */
        append(entries) {
            if (!Array.isArray(entries) || entries.length === 0) return 0
            ensureDir()
            const lines = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n"
            appendFileSync(path, lines, { mode: 0o600 })
            if (typeof options.onWrite === "function") options.onWrite(entries.length)
            return entries.length
        },

        /** 读出全部信封（容错：末行被截断时丢弃该行并告警） */
        read() {
            if (!existsSync(path)) return { entries: [], damaged: 0 }
            const raw = readFileSync(path, "utf8")
            const lines = raw.split("\n").filter((line) => line.trim() !== "")
            const entries = []
            let damaged = 0
            for (const line of lines) {
                try {
                    entries.push(JSON.parse(line))
                } catch {
                    damaged += 1
                }
            }
            return { entries, damaged }
        },

        /** 取前 n 条发送；剩余继续留在盘上 */
        claim(limit) {
            const { entries, damaged } = this.read()
            const batch = entries.slice(0, Math.max(1, limit))
            return { batch, remaining: entries.length - batch.length, damaged }
        },

        /** 确认已送达：把剩余行重写回盘（原子替换） */
        ack(count) {
            const { entries } = this.read()
            return this.replace(entries.slice(Math.max(0, count)))
        },

        /** 整文件替换（用于剔除本地校验失败的条目） */
        replace(entries) {
            ensureDir()
            const tmp = `${path}.tmp`
            writeFileSync(tmp, entries.map((entry) => JSON.stringify(entry)).join("\n") + (entries.length ? "\n" : ""), { mode: 0o600 })
            renameSync(tmp, path)
            return entries.length
        },

        /** 丢弃最前面的 n 条（服务端明确拒绝且无法修复时用） */
        drop(count) {
            return this.ack(count)
        },

        stats() {
            const { entries, damaged } = this.read()
            const bytes = existsSync(path) ? statSync(path).size : 0
            const oldest = entries[0]?.at ?? null
            let oldestSeconds = null
            if (oldest) oldestSeconds = Math.max(0, Math.round((now() - Date.parse(oldest)) / 1000))
            return { pending: entries.length, bytes, damaged, oldestSeconds }
        },
    }
}
