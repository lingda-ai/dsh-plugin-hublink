#!/usr/bin/env node
/**
 * 用已有 tarball 发布一个版本（不改代码，只补 manifest 元数据）。
 *
 * 为什么需要它：本仓库源码不是最新（npm 上 0.1.17 比仓库里的 lib 新），
 * 从仓库重新构建会把功能退回旧版；而插件市场收录只要求 manifest 里有
 * repository 等字段，属纯元数据改动，所以拿线上 tarball 换头重发最安全。
 *
 * 用法：
 *   NPM_TOKEN=npm_xxx node scripts/publish-tarball.mjs <tarball> [--version 0.1.18] [--dry-run]
 *
 * 前置：token 为 Granular Access Token，权限 Read+Write、勾选 Bypass 2FA。
 * （Bypass token 不能 unpublish，只能发布 / 改 latest / 弃用版本。）
 */
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'

const REGISTRY = 'https://registry.npmjs.org'
const args = process.argv.slice(2)
const tgzPath = args[0]
if (!tgzPath) {
  console.error('用法：NPM_TOKEN=npm_xxx node scripts/publish-tarball.mjs <tarball> [--version x.y.z] [--dry-run]')
  process.exit(1)
}
const flag = (n) => args.includes(`--${n}`)
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : d
}
const dryRun = flag('dry-run')
const token = process.env.NPM_TOKEN
if (!token && !dryRun) {
  console.error('✗ 缺少 NPM_TOKEN')
  process.exit(1)
}

// ---- 解包 → 改 manifest → 重打包 ----
const work = await mkdtemp(join(tmpdir(), 'pkg-'))
try {
  const tar = (a, cwd, check = true) => spawnSync('tar', a, { cwd, stdio: check ? 'inherit' : 'pipe' })
  tar(['-xzf', tgzPath], work)
  const manifestPath = join(work, 'package/package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const version = opt('version', manifest.version)
  manifest.version = version
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')

  // 收录前置条件自检：缺任何一项，插件市场都会拒收录（见其 report.md）
  const checks = [
    ['有 dsh.bundle', !!manifest.dsh?.bundle?.patch],
    ['有 repository', !!manifest.repository?.url],
    ['有 license', !!manifest.license],
    ['有 keywords: dsh-plugin', (manifest.keywords ?? []).includes('dsh-plugin')],
    ['有 description', !!manifest.description],
    ['catalog 中英双语齐全', !!manifest.dsh?.catalog?.summary?.en && !!manifest.dsh?.catalog?.summary?.zh],
  ]
  let bad = 0
  for (const [label, pass] of checks) {
    console.log(`${pass ? '✓' : '✗'} ${label}`)
    if (!pass) bad++
  }
  if (bad) {
    console.error(`\n✗ ${bad} 项不满足，会被插件市场拒收录`)
    process.exit(1)
  }

  const out = join(tmpdir(), `publish-${Date.now()}.tgz`)
  const repack = spawnSync('tar', ['-czf', out, '--owner=0', '--group=0', '-C', work, 'package'], { stdio: 'inherit' })
  if (repack.status !== 0) {
    console.error('✗ 重打包失败')
    process.exit(1)
  }
  const tarball = await readFile(out)
  await rm(out, { force: true })

  const name = manifest.name
  const encoded = name.replace('/', '%2F')
  const shasum = createHash('sha1').update(tarball).digest('hex')
  const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64')
  console.log(`\n准备发布 ${name}@${version}  ${tarball.length} 字节  sha1=${shasum.slice(0, 12)}`)

  // ---- 合并 packument：必须带 _rev，否则 202 但不落库；scoped 包必须 access=public ----
  const existing = await (await fetch(`${REGISTRY}/${encoded}`)).json().catch(() => null)
  const dist = { tarball: `${REGISTRY}/${encoded}/-/${name.split('/').pop()}-${version}.tgz`, shasum, integrity }
  const body = {
    _id: name,
    name,
    description: manifest.description,
    ...(existing?._rev ? { _rev: existing._rev } : {}),
    access: 'public',
    'dist-tags': { ...(existing?.['dist-tags'] ?? {}), latest: version },
    versions: { ...(existing?.versions ?? {}), [version]: { ...manifest, dist } },
    _attachments: {
      [`${name.split('/').pop()}-${version}.tgz`]: {
        content_type: 'application/octet-stream',
        data: tarball.toString('base64'),
        length: tarball.length,
      },
    },
  }

  if (dryRun) {
    console.log('· dry-run：自检通过，未发送请求')
    process.exit(0)
  }

  const res = await fetch(`${REGISTRY}/${encoded}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  console.log(`PUT ${res.status} ${(await res.text()).slice(0, 120)}`)
  if (res.status !== 202 && res.status !== 200) process.exit(1)

  // ---- 回读：tarball 真能下载才算发上去了（✅ 不算判据）----
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 15000))
    try {
      const meta = await (await fetch(`${REGISTRY}/${encoded}`)).json()
      if (!meta.versions?.[version]) {
        console.log(`· ${15 * (i + 1)}s 尚未落库`)
        continue
      }
      const got = await fetch(meta.versions[version].dist.tarball)
      const bytes = Buffer.from(await got.arrayBuffer())
      const ok = got.ok && bytes.length === tarball.length
      console.log(`${ok ? '✓' : '✗'} 落库：latest=${meta['dist-tags'].latest}，tarball ${got.status}，${bytes.length} 字节`)
      process.exit(ok ? 0 : 1)
    } catch (e) {
      console.log(`· ${15 * (i + 1)}s 回读失败 ${e.code ?? e.message}`)
    }
  }
  console.error('✗ 超时未落库')
  process.exit(1)
} finally {
  await rm(work, { recursive: true, force: true })
}
