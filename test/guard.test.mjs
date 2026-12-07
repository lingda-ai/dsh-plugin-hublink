import assert from "node:assert/strict"
import { test } from "node:test"

import { createGuard } from "../lib/guard.js"

const config = {
    guard: { enabled: true, blockOnExhausted: true, prices: { "deepseek-v4": { input: 3, output: 6 }, "deepseek-v4-mini": { input: 1, output: 2 } } },
}

function fakeClient({ budget, route } = {}) {
    const calls = []
    return {
        calls,
        async budget() {
            return budget ?? { status: 200, json: { state: "ok", downgradeModel: "deepseek-v4-mini" } }
        },
        async route(body) {
            calls.push(body)
            return route ?? { status: 200, json: { allowed: true, downgraded: false, effectiveModel: body.model } }
        },
    }
}

test("turn 开始：告警档把本轮模型换成降级目标，并记下证据", async () => {
    const client = fakeClient({ budget: { status: 200, json: { state: "warn", percent: 90, downgradeModel: "deepseek-v4-mini" } } })
    const guard = createGuard({ client, config, logger: () => {} })
    await guard.refreshStatus()
    const target = guard.onTurnStart("s-1", { provider: "deepseek-official", model: "deepseek-v4" })
    assert.equal(target, "deepseek-v4-mini")
    assert.equal(guard.onHeader("s-1", target), true)

    const routing = guard.routingOf("s-1", new Date().toISOString(), { in: 1000, out: 500 })
    assert.equal(routing.requestedModel, "deepseek-v4")
    assert.equal(routing.baselineAmount, Number((1000 * 3 / 1e6 + 500 * 6 / 1e6).toFixed(8)))
})

test("预算恢复：把护栏换掉的模型还原成用户原模型", async () => {
    let state = "warn"
    const client = fakeClient()
    client.budget = async () => ({ status: 200, json: { state, downgradeModel: "deepseek-v4-mini" } })
    const guard = createGuard({ client, config, logger: () => {} })
    await guard.refreshStatus()
    assert.equal(guard.onTurnStart("s-2", { provider: "p", model: "deepseek-v4" }), "deepseek-v4-mini")
    state = "ok"
    await guard.refreshStatus()
    assert.equal(guard.onTurnStart("s-2", { provider: "p", model: "deepseek-v4-mini" }), "deepseek-v4")
})

test("pre-step：hub 连不上不打断会话", async () => {
    const client = fakeClient({ route: { status: 500, json: null } })
    const guard = createGuard({ client, config, logger: () => {} })
    const out = await guard.preStep({ modelSelection: { model: "deepseek-v4" } }, async () => ({ kind: "enter" }))
    assert.equal(out.kind, "enter")
})

test("pre-step：hub 明确 402 才拒绝调用", async () => {
    const client = fakeClient({ route: { status: 402, json: { allowed: false, reason: "budget_exhausted" } } })
    const guard = createGuard({ client, config, logger: () => {} })
    await assert.rejects(
        () => guard.preStep({ modelSelection: { model: "deepseek-v4" } }, async () => ({ kind: "enter" })),
        /预算已用尽/,
    )
})

test("价表不认识原模型时不编造 baseline", async () => {
    const client = fakeClient({ budget: { status: 200, json: { state: "warn", downgradeModel: "deepseek-v4-mini" } } })
    const guard = createGuard({ client, config, logger: () => {} })
    await guard.refreshStatus()
    assert.equal(guard.onTurnStart("s-3", { provider: "p", model: "mystery-model" }), "deepseek-v4-mini")
    assert.equal(guard.routingOf("s-3", new Date().toISOString(), { in: 1000, out: 500 }), null)
})
