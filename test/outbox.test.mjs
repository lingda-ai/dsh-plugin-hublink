import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { createOutbox } from "../lib/outbox.js"

function tempPath(tag) {
    const dir = mkdtempSync(join(tmpdir(), `hublink-${tag}-`))
    return { dir, path: join(dir, "outbox.jsonl") }
}

function entry(id, step = 1) {
    return {
        eventId: id,
        at: new Date().toISOString(),
        payload: { eventId: id, sessionId: "s1", stepSeq: step, ts: new Date().toISOString(), tokens: { in: 1, out: 1 } },
    }
}

test("append 追加写，read 能全读回", () => {
    const { dir, path } = tempPath("append")
    const outbox = createOutbox(path)
    outbox.append([entry("a", 1), entry("b", 2)])
    outbox.append([entry("c", 3)])
    const { entries, damaged } = outbox.read()
    assert.equal(entries.length, 3)
    assert.equal(damaged, 0)
    assert.deepEqual(entries.map((e) => e.eventId), ["a", "b", "c"])
    rmSync(dir, { recursive: true, force: true })
})

test("claim 只取前 n 条，剩余留在盘上", () => {
    const { dir, path } = tempPath("claim")
    const outbox = createOutbox(path)
    outbox.append([entry("a"), entry("b"), entry("c")])
    const { batch, remaining } = outbox.claim(2)
    assert.equal(batch.length, 2)
    assert.equal(remaining, 1)
    rmSync(dir, { recursive: true, force: true })
})

test("ack 之后文件里只剩剩余行（原子替换）", () => {
    const { dir, path } = tempPath("ack")
    const outbox = createOutbox(path)
    outbox.append([entry("a"), entry("b"), entry("c")])
    outbox.ack(2)
    const { entries } = outbox.read()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].eventId, "c")
    rmSync(dir, { recursive: true, force: true })
})

test("末行被截断（掉电）时跳过损坏行，不拖死队列", () => {
    const { dir, path } = tempPath("damaged")
    const outbox = createOutbox(path)
    outbox.append([entry("a"), entry("b")])
    const raw = readFileSync(path, "utf8") + '{"eventId":"partial","at":"2026-11'
    writeFileSync(path, raw)
    const { entries, damaged } = outbox.read()
    assert.equal(entries.length, 2)
    assert.equal(damaged, 1)
    rmSync(dir, { recursive: true, force: true })
})

test("stats 给出待发条数、字节、最老一条的年龄", () => {
    const { dir, path } = tempPath("stats")
    const outbox = createOutbox(path, { now: () => Date.parse("2026-11-30T03:00:00.000Z") })
    outbox.append([
        { eventId: "a", at: "2026-11-30T02:00:00.000Z", payload: { eventId: "a", sessionId: "s", stepSeq: 1, ts: "2026-11-30T02:00:00.000Z" } },
        { eventId: "b", at: "2026-11-30T02:59:00.000Z", payload: { eventId: "b", sessionId: "s", stepSeq: 2, ts: "2026-11-30T02:59:00.000Z" } },
    ])
    const stats = outbox.stats()
    assert.equal(stats.pending, 2)
    assert.equal(stats.oldestSeconds, 3600)
    assert.ok(stats.bytes > 0)
    rmSync(dir, { recursive: true, force: true })
})
