#!/usr/bin/env node
/**
 * hublink CLI
 *
 * 为什么要有 CLI：纳管、自检、排障都在"还没有面板"的时候发生。
 * 一旦 hub 连不上，用户第一反应是开终端，而不是看 UI。
 */
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { arch, hostname, platform } from "node:os"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"

import { expandHome, normalizeConfig } from "../lib/config.js"
import { checkPermissions, deleteCredentials, loadCredentials, maskCredentials, saveCredentials } from "../lib/credentials.js"
import { flushOnce } from "../lib/flush.js"
import { createClient } from "../lib/http.js"
import { createOutbox } from "../lib/outbox.js"
import { extractGateRules, readOffset, shipGateEvents, writeGateRules } from "../lib/gate.js"
import { readCache, refreshPolicy } from "../lib/policy.js"

const USAGE = `hublink 0.1.1 — 灵港（LingPort）采集端

  hublink enroll --hub <url> --token <令牌> [--machine-id <id>] [--config <path>]
  hublink status [--config <path>]
  hublink flush  [--config <path>] [--verbose]
  hublink doctor [--config <path>]
  hublink gate sync   [--config <path>]      # 拉策略里的 perm-gate 规则并写入 rulesFile
  hublink gate watch  [--config <path>] [--once] [--interval 60]   # 归集 events.jsonl 到 hub
  hublink gate status [--config <path>]      # 规则/offset/近 7 天判定分布

配置文件：默认 ~/.dsh/settings.json 里的 "hublink" 段；也可 --config 直接指一个 JSON。
`

function resolveSettingsPath(configPath) {
    return configPath ? expandHome(configPath, homedir()) : join(homedir(), ".dsh", "settings.json")
}

function loadSettings(configPath) {
    const path = resolveSettingsPath(configPath)
    if (!existsSync(path)) return { path, config: {} }
    const raw = JSON.parse(readFileSync(path, "utf8"))
    return { path, config: raw.hublink ?? raw["dsh-plugin-hublink"] ?? raw["@lingda-ai/dsh-plugin-hublink"] ?? {} }
}

function requireConfig(configPath, extra = {}) {
    const { config } = loadSettings(configPath)
    const normalized = normalizeConfig({ ...config, ...extra })
    if (!normalized.ok) {
        console.error(`配置不完整：\n  - ${normalized.errors.join("\n  - ")}`)
        process.exit(2)
    }
    return normalized.config
}

/** 稳定的机器标识：主机名 + 主机名短哈希（换主机名才会变，换网卡不会） */
function defaultMachineId() {
    const base = hostname().toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40) || "machine"
    const suffix = createHash("sha256").update(hostname()).digest("hex").slice(0, 6)
    return `${base}-${suffix}`
}

function fingerprint(machineId) {
    return createHash("sha256").update(`${machineId}|${platform()}|${arch()}`).digest("hex")
}

async function cmdEnroll(args) {
    const { values } = parseArgs({
        args,
        options: {
            hub: { type: "string" },
            token: { type: "string" },
            "machine-id": { type: "string" },
            config: { type: "string" },
        },
    })
    const machineId = values["machine-id"] ?? defaultMachineId()
    const { config: fileConfig } = loadSettings(values.config)
    // --hub 优先；没给就用设置文件里的 hubUrl（避免重复配置同一个值）
    const hubUrl = values.hub ?? fileConfig.hubUrl
    if (!hubUrl) {
        console.error("需要 --hub（或先在设置文件里写 hublink.hubUrl）")
        process.exit(2)
    }
    if (!values.token) {
        console.error("需要 --token：令牌在 hub 控制台「机器」页签发，10 分钟有效、单次使用")
        process.exit(2)
    }
    const normalized = normalizeConfig({ ...fileConfig, hubUrl, machineId })
    if (!normalized.ok) {
        console.error(`配置不完整：\n  - ${normalized.errors.join("\n  - ")}`)
        process.exit(2)
    }
    const config = normalized.config

    const client = createClient({ hubUrl: config.hubUrl, timeoutMs: config.requestTimeoutMs })
    const result = await client.enroll({
        token: values.token,
        machineId,
        fingerprint: fingerprint(machineId),
        hostname: hostname(),
        os: platform(),
        arch: arch(),
    })
    const payload = result.json?.data ?? result.json
    if ((result.status !== 201 && result.status !== 200) || !payload?.key) {
        console.error(`纳管失败：HTTP ${result.status} ${result.json?.message ?? result.json?.code ?? ""}`)
        process.exit(1)
    }

    saveCredentials(config.credentialsPath, {
        hubUrl: config.hubUrl,
        tenantId: payload.tenantId ?? config.tenantId ?? null,
        machineId,
        keyId: payload.keyId,
        key: payload.key,
    })

    console.log("纳管成功。")
    console.log(`  machineId : ${machineId}`)
    console.log(`  keyId     : ${result.json.keyId}`)
    console.log(`  凭证文件  : ${config.credentialsPath}（0600）`)
    console.log("密钥明文只出现这一次；hub 侧只存哈希。丢了就重新签发令牌，不换密钥不重启。")
}

async function cmdStatus(args) {
    const { values } = parseArgs({ args, options: { config: { type: "string" }, json: { type: "boolean" } } })
    const config = requireConfig(values.config)
    const credentials = loadCredentials(config.credentialsPath)
    const outbox = createOutbox(config.spoolPath)
    const cache = readCache(config.policyCachePath)
    const report = {
        config: {
            hubUrl: config.hubUrl,
            batchSize: config.batchSize,
            flushIntervalSeconds: config.flushIntervalSeconds,
            spoolPath: config.spoolPath,
        },
        credentials: maskCredentials(credentials),
        outbox: outbox.stats(),
        policy: cache ? { version: cache.policy?.version, etag: cache.etag, fetchedAt: cache.fetchedAt } : null,
    }
    if (values.json) {
        console.log(JSON.stringify(report, null, 2))
        return
    }
    console.log(`hub        : ${config.hubUrl}`)
    console.log(`机器       : ${report.credentials.machineId ?? "未纳管"}`)
    console.log(`密钥       : ${report.credentials.keyHint ?? "—"}（keyId ${report.credentials.keyId ?? "—"}）`)
    console.log(`待发送     : ${report.outbox.pending} 条 / ${report.outbox.bytes} 字节`)
    if (report.outbox.oldestSeconds !== null) console.log(`最老一条   : ${report.outbox.oldestSeconds}s 前`)
    if (report.outbox.damaged > 0) console.log(`损坏行     : ${report.outbox.damaged}（已跳过，不影响其余投递）`)
    console.log(`策略       : ${report.policy ? `v${report.policy.version}（${report.policy.etag}）` : "尚未拉取"}`)
    if (!credentials) console.log("\n未纳管：先跑 hublink enroll --hub <url> --token <令牌>")
}

async function cmdFlush(args) {
    const { values } = parseArgs({ args, options: { config: { type: "string" }, verbose: { type: "boolean" } } })
    const config = requireConfig(values.config)
    const credentials = loadCredentials(config.credentialsPath)
    if (!credentials) {
        console.error("未纳管，无法投递。先跑 hublink enroll")
        process.exit(1)
    }
    const outbox = createOutbox(config.spoolPath)
    const client = createClient({ hubUrl: config.hubUrl, key: credentials.key, timeoutMs: config.requestTimeoutMs })
    const log = values.verbose ? (m) => console.log(`  · ${m}`) : () => {}
    const result = await flushOnce({ outbox, client, batchSize: config.batchSize, logger: log, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) })
    console.log(JSON.stringify(result, null, 2))
    if (result.needsReenroll) {
        console.error("密钥已被吊销/失效：数据仍在 outbox，重新纳管后继续投递，不会丢。")
        process.exit(1)
    }
}

async function cmdGate(args) {
    const sub = args[0]
    const rest = args.slice(1)
    if (!["sync", "watch", "status"].includes(sub)) {
        console.error("用法：hublink gate sync|watch|status [--config <path>]")
        process.exit(2)
    }
    const { values } = parseArgs({
        args: rest,
        options: { config: { type: "string" }, once: { type: "boolean" }, interval: { type: "string" }, json: { type: "boolean" } },
        allowPositionals: true,
    })
    const config = requireConfig(values.config)
    const credentials = loadCredentials(config.credentialsPath)
    if (!credentials) {
        console.error("未纳管，无法联动。先跑 hublink enroll")
        process.exit(1)
    }
    const client = createClient({ hubUrl: config.hubUrl, key: credentials.key, timeoutMs: config.requestTimeoutMs })
    const gate = config.gate

    if (sub === "sync") {
        const result = await refreshPolicy({ client, cachePath: config.policyCachePath, geo: config.geo })
        const rules = extractGateRules(result.policy)
        if (!rules) {
            console.log(result.policy ? "当前策略不含 gate.rules，未改动本地规则文件。" : "尚未拉到策略（hub 不可达或机器未发布策略）。")
            return
        }
        const written = writeGateRules(expandHome(gate.rulesPath, homedir()), rules)
        console.log(`规则已${written.written ? "写入" : "保持"}：${gate.rulesPath}（sha ${written.sha}）`)
        if (written.backup) console.log(`  旧文件已备份：${written.backup}`)
        return
    }

    if (sub === "watch") {
        const once = Boolean(values.once)
        const interval = Math.max(10, Number(values.interval ?? 60))
        const tick = async () => {
            const result = await shipGateEvents({ client, config })
            if (values.json || once) console.log(JSON.stringify(result))
            else console.log(`归集 ${result.sent} 条：新增 ${result.accepted}、重复 ${result.duplicated}、跳过 ${result.skipped}`)
            return result
        }
        if (once) return tick()
        await tick()
        setInterval(() => { tick().catch((error) => console.error(String(error?.message ?? error))) }, interval * 1000)
        return
    }

    const cache = readCache(config.policyCachePath)
    const offset = readOffset(expandHome(gate.offsetPath, homedir()))
    const summary = await client.gateSummary(7)
    const body = summary.json?.data ?? summary.json
    const report = {
        policy: cache ? { version: cache.policy?.version, etag: cache.etag, hasGateRules: Boolean(extractGateRules(cache.policy)) } : null,
        rulesPath: gate.rulesPath,
        offset,
        summary: body,
    }
    if (values.json) {
        console.log(JSON.stringify(report, null, 2))
        return
    }
    console.log(`规则文件   : ${gate.rulesPath}`)
    console.log(`策略       : ${report.policy ? `v${report.policy.version}（gate ${report.policy.hasGateRules ? "有" : "无"}）` : "尚未拉取"}`)
    console.log(`offset     : ${offset} 字节`)
    console.log(`近 7 天    : ${JSON.stringify(body?.decisions ?? [])}`)
}

async function cmdDoctor(args) {
    const { values } = parseArgs({ args, options: { config: { type: "string" } } })
    const checks = []
    let config
    try {
        config = requireConfig(values.config)
        checks.push(["配置", true, `hub=${config.hubUrl} batch=${config.batchSize}`])
    } catch {
        checks.push(["配置", false, "见上方错误"])
        printChecks(checks)
        process.exit(1)
    }

    const perms = checkPermissions(config.credentialsPath)
    checks.push(["凭证权限", perms.ok, perms.ok ? "0600" : perms.reason])

    const credentials = loadCredentials(config.credentialsPath)
    checks.push(["已纳管", Boolean(credentials), credentials ? `keyId=${credentials.keyId}` : "需要 enroll"])

    try {
        const outbox = createOutbox(config.spoolPath)
        outbox.append([])
        checks.push(["spool 可写", true, config.spoolPath])
    } catch (error) {
        checks.push(["spool 可写", false, String(error?.message ?? error)])
    }

    if (credentials) {
        try {
            const client = createClient({ hubUrl: config.hubUrl, key: credentials.key, timeoutMs: 5000 })
            const result = await client.policy(null)
            checks.push(["hub 可达", result.status === 200 || result.status === 304, `HTTP ${result.status}`])
        } catch (error) {
            checks.push(["hub 可达", false, String(error?.message ?? error)])
        }
    }

    printChecks(checks)
    if (checks.some(([, ok]) => !ok)) process.exit(1)
}

function printChecks(checks) {
    for (const [label, ok, detail] of checks) {
        console.log(`${ok ? "✓" : "✗"} ${label.padEnd(10, " ")} ${detail}`)
    }
}

const [, , command, ...rest] = process.argv
const commands = { enroll: cmdEnroll, status: cmdStatus, flush: cmdFlush, doctor: cmdDoctor, gate: cmdGate, "logout": cmdLogout }

async function cmdLogout(args) {
    const { values } = parseArgs({ args, options: { config: { type: "string" } } })
    const config = requireConfig(values.config)
    deleteCredentials(config.credentialsPath)
    console.log("本地凭证已删除；hub 侧记录仍在，需要时在控制台吊销。")
}

if (!command || command === "--help" || command === "-h") {
    console.log(USAGE)
    process.exit(0)
}
if (!commands[command]) {
    console.error(`未知命令：${command}\n\n${USAGE}`)
    process.exit(2)
}
commands[command](rest).catch((error) => {
    console.error(`执行失败：${String(error?.message ?? error)}`)
    process.exit(1)
})
