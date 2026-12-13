'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')

const manifestPath = '/download/windows/version.json'
const downloadPath = '/download/windows/overtone-setup.exe'

function verifyRelease(data, publicKey) {
  if (!data || !Number.isSafeInteger(data.versionCode) || data.versionCode < 1 ||
      !/^\d+\.\d+\.\d+$/.test(data.versionName) || !Number.isSafeInteger(data.size) ||
      data.size < 1 || data.size > 1024 ** 3 || !/^[a-f0-9]{64}$/.test(data.sha256) ||
      typeof data.publishedAt !== 'string' || !/^\d{4}-\d\d-\d\dT[0-9:.]+(?:Z|[+-]\d\d:\d\d)$/.test(data.publishedAt) ||
      !Number.isFinite(Date.parse(data.publishedAt)) || typeof data.notes !== 'string' || data.notes.length > 20000 ||
      data.downloadPath !== downloadPath || typeof data.signature !== 'string') throw Error('Windows 更新清单无效')
  const message = ['Overtone Windows x64', data.versionCode, data.versionName, data.size, data.sha256, downloadPath, data.publishedAt,
    crypto.createHash('sha256').update(data.notes).digest('hex'), ''].join('\n')
  if (!crypto.verify(null, Buffer.from(message), publicKey, Buffer.from(data.signature, 'base64'))) {
    throw Error('Windows 更新签名不匹配')
  }
  return { versionName: data.versionName, versionCode: data.versionCode, publishedAt: data.publishedAt,
    size: data.size, sha256: data.sha256, notes: typeof data.notes === 'string' ? data.notes : '' }
}

function createUpdater({ fetchPath, publicKey, versionCode, temporary, quit, assertAccount }) {
  let installing = false
  async function check() {
    assertAccount()
    const response = await fetchPath(manifestPath, { signal: AbortSignal.timeout(20000) })
    if (response.status === 404) return null
    if (!response.ok) throw Error('暂时无法检查 Windows 更新')
    return verifyRelease(await response.json(), publicKey)
  }
  async function install(expected) {
    if (installing) throw Error('更新正在进行')
    installing = true
    let directory
    let started = false
    try {
      const user = assertAccount()
      const release = await check()
      if (!release || release.versionCode !== expected || release.versionCode <= versionCode) throw Error('版本已变化，请重新检查更新')
      const response = await fetchPath(downloadPath, { signal: AbortSignal.timeout(600000) })
      if (!response.ok || !response.body) throw Error('未能下载安装包')
      directory = await fs.mkdtemp(path.join(temporary, 'overtone-update-'))
      const target = path.join(directory, 'overtone-setup.exe')
      const file = await fs.open(target, 'wx', 0o600)
      const hash = crypto.createHash('sha256')
      let size = 0
      try {
        for await (const chunk of response.body) {
          size += chunk.length
          if (size > release.size || assertAccount() !== user) throw Error('下载已失效，请重新检查更新')
          hash.update(chunk)
          await file.writeFile(chunk)
        }
        await file.sync()
      } finally { await file.close() }
      if (size !== release.size || hash.digest('hex') !== release.sha256 || assertAccount() !== user) {
        throw Error('安装包完整性校验失败')
      }
      const child = spawn(target, [], { detached: true, stdio: 'ignore', windowsHide: false })
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
      started = true
      child.unref()
      setTimeout(quit, 250)
    } finally {
      installing = false
      if (directory && !started) await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
    }
  }
  return { check, install }
}
module.exports = { createUpdater, verifyRelease }
