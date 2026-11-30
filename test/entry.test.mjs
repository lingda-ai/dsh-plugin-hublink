import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { test } from "node:test"

import * as entry from "../lib/index.js"

test("入口导出 name / inject / apply（宿主按此加载）", () => {
    assert.equal(entry.name, "@lingda-ai/dsh-plugin-hublink")
    assert.ok(Array.isArray(entry.inject))
    assert.equal(typeof entry.apply, "function")
})

test("package.json 的 main 与 exports 指向真实存在的文件（防打包后路径错一层）", async () => {
    const pkg = await import("../package.json", { with: { type: "json" } })
    const main = pkg.default.main.replace(/^\.\//, "")
    const apiExport = pkg.default.exports["."].replace(/^\.\//, "")
    assert.ok(existsSync(new URL(`../${main}`, import.meta.url)), `main 不存在：${main}`)
    assert.equal(main, apiExport)
})

test("缺配置时不启动采集，返回明确错误", () => {
    const api = entry.apply({ logger: { info: () => {} } }, {})
    const status = api.status()
    assert.equal(status.ready, false)
    assert.equal(status.errors.length, 2)
})

test("配置齐但未纳管时同样不启动（避免把数据发到没有身份的通道）", () => {
    const api = entry.apply(
        { logger: { info: () => {} } },
        {
            hubUrl: "http://127.0.0.1:1",
            machineId: "entry-test",
            credentialsPath: "/tmp/definitely-missing-hublink-key.json",
            spoolPath: "/tmp/hublink-spool/outbox.jsonl",
            policyCachePath: "/tmp/hublink-spool/policy.json",
        },
    )
    const status = api.status()
    assert.equal(status.ready, false)
    assert.deepEqual(status.errors, ["not-enrolled"])
})
