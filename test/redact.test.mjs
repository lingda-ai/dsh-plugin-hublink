import assert from "node:assert/strict"
import { test } from "node:test"

import { projectRecord, shouldSend } from "../lib/redact.js"

test("消息类事件一律不发（全文的主要载体）", () => {
    assert.equal(shouldSend({ type: "assistant/message", ts: 1 }).ok, false)
    assert.equal(shouldSend({ type: "user/message" }).ok, false)
    assert.equal(shouldSend({ type: "system/notice" }).ok, false)
})

test("普通 step 事件放行", () => {
    assert.equal(shouldSend({ type: "usage/step", sessionId: "s1", stepSeq: 1 }).ok, true)
})

test("含自由文本的记录不放行", () => {
    const verdict = shouldSend({ type: "usage/step", text: "帮我改一下这个文件" })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /free-text/)
})

test("工具事件里出现绝对路径不放行", () => {
    assert.equal(shouldSend({ type: "usage/step", toolName: "read", command: "cat /home/user/.ssh/id_rsa" }).ok, false)
})

test("投影只输出白名单字段：prompt/response/content 永远不出现", () => {
    const record = {
        type: "usage/step",
        sessionId: "s1",
        stepSeq: 7,
        ts: "2026-11-30T02:00:00.000Z",
        prompt: "机密提问",
        response: "机密回答",
        content: "一整段对话",
        model: "deepseek-chat",
        tokens: { in: 120, out: 30, cacheRead: 90 },
        cost: { amount: 0.0138, currency: "CNY", priceVersion: "rates-2026.11" },
        tool: "read_file",
        configVersion: "cfg-3",
    }
    const out = projectRecord(record)
    const json = JSON.stringify(out)
    for (const forbidden of ["机密提问", "机密回答", "一整段对话", "prompt", "response", "content"]) {
        assert.equal(json.includes(forbidden), false, `不得出现 ${forbidden}`)
    }
    assert.equal(out.model, "deepseek-chat")
    assert.equal(out.tokens.in, 120)
    assert.equal(out.cost.amount, 0.0138)
    assert.equal(out.tool, "read_file")
})

test("未知金额不写 cost（绝不写 0）", () => {
    const out = projectRecord({ type: "usage/step", sessionId: "s1", stepSeq: 1, tokens: { in: 10, out: 1 } })
    assert.equal("cost" in out, false)
})

test("负数/非法 token 归零而不是原样带出", () => {
    const out = projectRecord({ type: "usage/step", tokens: { in: -5, out: 3 } })
    assert.equal(out.tokens.in, 0)
    assert.equal(out.tokens.out, 3)
})

test("deny 列表可以覆盖 allow（纵深防御）", () => {
    const out = projectRecord(
        { type: "usage/step", model: "m", tool: "t" },
        { allow: ["model", "tool", "secretField"], deny: ["model"] },
    )
    assert.equal("model" in out, false)
    assert.equal(out.tool, "t")
})

test("规则抛异常 = fail-closed（不发送，且不冒泡）", () => {
    const expected = projectRecord({ type: "usage/step", sessionId: "s1", stepSeq: 2 })
    assert.ok(expected.sessionId)
    // 用一个会抛的 getter 触发异常路径
    const record = {
        type: "usage/step",
        get text() {
            throw new Error("boom")
        },
    }
    const verdict = shouldSend(record)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /threw/)
})
