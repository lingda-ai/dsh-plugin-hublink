import assert from "node:assert/strict"
import { test } from "node:test"

import { deriveRegion, detectEnvironment, geoHeaders, zoneOffsetMinutes } from "../lib/region.js"

test("大陆时区一律归 cn", () => {
    for (const tz of ["Asia/Shanghai", "Asia/Chongqing", "Asia/Urumqi", "PRC"]) {
        assert.equal(deriveRegion({ tz, lang: "en-US" }).region, "cn", tz)
    }
})

test("港台时区单独一桶，不混进 cn", () => {
    for (const tz of ["Asia/Hong_Kong", "Asia/Taipei", "Asia/Macau"]) {
        assert.equal(deriveRegion({ tz, lang: "zh-TW" }).region, "greater-china", tz)
    }
})

test("UTC+8 但语言不是中文，按准中文区处理", () => {
    // 新加坡用英文的机器：时区 +8，商业上按港台/新马同一档处理
    assert.equal(deriveRegion({ tz: "Asia/Singapore", lang: "en-SG" }).region, "greater-china")
})

test("UTC+8 且中文，归 cn（新马中文用户与大陆用户付费渠道一致）", () => {
    assert.equal(deriveRegion({ tz: "Asia/Singapore", lang: "zh-CN" }).region, "cn")
})

test("时区区之外的中文用户落到 overseas-zh，而不是未知", () => {
    assert.equal(deriveRegion({ tz: "America/Los_Angeles", lang: "zh-CN" }).region, "overseas-zh")
    assert.equal(deriveRegion({ tz: null, lang: "zh-Hans" }).region, "overseas-zh")
})

test("其余归 overseas", () => {
    assert.equal(deriveRegion({ tz: "Europe/Berlin", lang: "de-DE" }).region, "overseas")
    assert.equal(deriveRegion({}).region, "overseas")
})

test("非法时区不抛异常，退到语言判断", () => {
    assert.equal(deriveRegion({ tz: "Mars/Olympus", lang: "zh-CN" }).region, "overseas-zh")
    assert.equal(zoneOffsetMinutes("Mars/Olympus"), null)
})

test("偏移计算：+8 为 480 分钟", () => {
    assert.equal(zoneOffsetMinutes("Asia/Shanghai"), 480)
    assert.equal(zoneOffsetMinutes("UTC"), 0)
})

test("LANG=zh_CN.UTF-8 归一成 zh-CN", () => {
    const env = detectEnvironment({ env: { LANG: "zh_CN.UTF-8" }, tz: "Asia/Shanghai" })
    assert.equal(env.lang, "zh-CN")
    assert.equal(env.tz, "Asia/Shanghai")
})

test("请求头只有三个推导值，不含任何标识", () => {
    const headers = geoHeaders({ region: "cn", lang: "zh-CN", tz: "Asia/Shanghai" })
    assert.deepEqual(Object.keys(headers).sort(), ["x-hublink-lang", "x-hublink-region", "x-hublink-tz"])
    assert.deepEqual(geoHeaders(null), {})
})
