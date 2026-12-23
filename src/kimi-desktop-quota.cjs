const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DESKTOP_USAGE_URL = 'https://www.kimi.com/apiv2/kimi.gateway.membership.v2.MembershipService/GetSubscriptionStats'
const ACCESS_TOKEN_KEY = '_https://www.kimi.com\x00\x01access_token'

function desktopHome() {
  if (process.env.KIMI_DESKTOP_HOME) return process.env.KIMI_DESKTOP_HOME
  if (process.platform !== 'win32') return null
  return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'kimi-desktop')
}

function readVarint(buffer, offset) {
  let value = 0
  let shift = 0
  while (offset < buffer.length && shift <= 35) {
    const byte = buffer[offset]
    offset += 1
    value |= (byte & 0x7f) << shift
    if (!(byte & 0x80)) return { value, offset }
    shift += 7
  }
  throw new Error('无效的 LevelDB varint')
}

function readBatch(payload, onEntry) {
  if (payload.length < 12) return
  let offset = 12
  while (offset < payload.length) {
    const operation = payload[offset]
    offset += 1
    const keyLength = readVarint(payload, offset)
    offset = keyLength.offset
    if (offset + keyLength.value > payload.length) return
    const key = payload.subarray(offset, offset + keyLength.value).toString('latin1')
    offset += keyLength.value
    let value = null
    if (operation === 1) {
      const valueLength = readVarint(payload, offset)
      offset = valueLength.offset
      if (offset + valueLength.value > payload.length) return
      value = payload.subarray(offset, offset + valueLength.value)
      offset += valueLength.value
    } else if (operation !== 0) {
      return
    }
    onEntry(operation, key, value)
  }
}

function readLog(file, onEntry) {
  const buffer = fs.readFileSync(file)
  let fragments = []
  for (let offset = 0; offset + 7 <= buffer.length;) {
    const length = buffer.readUInt16LE(offset + 4)
    const type = buffer[offset + 6]
    offset += 7
    if (!length || offset + length > buffer.length) break
    const payload = buffer.subarray(offset, offset + length)
    if (type === 1) readBatch(payload, onEntry)
    else if (type === 2) fragments = [payload]
    else if (type === 3 && fragments.length) fragments.push(payload)
    else if (type === 4 && fragments.length) {
      fragments.push(payload)
      readBatch(Buffer.concat(fragments), onEntry)
      fragments = []
    }
    offset += length
  }
}

function readDesktopAccessToken() {
  const home = desktopHome()
  if (!home) return null
  const directory = path.join(home, 'Local Storage', 'leveldb')
  let files
  try {
    files = fs.readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^\d+\.log$/.test(entry.name))
      .map((entry) => {
        const file = path.join(directory, entry.name)
        return { file, mtime: fs.statSync(file).mtimeMs }
      })
      .sort((a, b) => b.mtime - a.mtime)
  } catch {
    return null
  }
  for (const { file } of files) {
    let found = false
    let token = null
    try {
      readLog(file, (operation, key, value) => {
        if (key !== ACCESS_TOKEN_KEY) return
        found = true
        token = null
        if (operation === 1 && value?.length > 11) {
          const candidate = value.subarray(1).toString('latin1')
          if (/^[\x20-\x7e]+$/.test(candidate)) token = candidate
        }
      })
    } catch {
      continue
    }
    if (found) return token
  }
  return null
}

function finiteRatio(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value
  return Number.isFinite(number) ? Math.max(0, Math.min(100, number * 100)) : null
}

function parseReset(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null
  return new Date(value).toISOString()
}

function parseDesktopQuotaPayload(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('Kimi 客户端额度接口返回了无法识别的数据')
  const fiveHourSource = payload.ratelimitCode5h || payload.ratelimit5h
  const monthlySource = payload.subscriptionBalance
  const fiveHourPercent = finiteRatio(fiveHourSource?.ratio)
  const monthlyPercent = finiteRatio(monthlySource?.amountUsedRatio)
  if (fiveHourPercent === null && monthlyPercent === null) throw new Error('Kimi 客户端接口没有返回额度窗口')
  return {
    fiveHour: fiveHourPercent === null
      ? { available: false, reason: 'Kimi 客户端未返回 5 小时窗口' }
      : {
          available: true,
          usedPercent: fiveHourPercent,
          remaining: null,
          limit: null,
          resetAt: parseReset(fiveHourSource.resetTime || fiveHourSource.resetAt),
        },
    monthly: monthlyPercent === null
      ? { available: false, reason: 'Kimi 客户端未返回 30 天窗口' }
      : {
          available: true,
          usedPercent: monthlyPercent,
          remaining: null,
          limit: null,
          resetAt: parseReset(monthlySource.expireTime || monthlySource.resetAt),
        },
    source: 'kimi',
  }
}

async function fetchDesktopQuota() {
  const token = readDesktopAccessToken()
  if (!token) return null
  const response = await fetch(DESKTOP_USAGE_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'x-msh-platform': 'windows',
      'x-language': 'zh-CN',
    },
    body: JSON.stringify({ muteNotice: false }),
    signal: AbortSignal.timeout(12000),
  })
  if (!response.ok) throw new Error(`Kimi 客户端额度服务暂时不可用（HTTP ${response.status}）`)
  return parseDesktopQuotaPayload(await response.json())
}

module.exports = { fetchDesktopQuota, parseDesktopQuotaPayload, readDesktopAccessToken }
