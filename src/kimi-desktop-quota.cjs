const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DESKTOP_USAGE_URL = 'https://www.kimi.com/apiv2/kimi.gateway.membership.v2.MembershipService/GetSubscriptionStats'
const DESKTOP_REFRESH_URL = 'https://auth.kimi.com/api/account.gateway.v1.AuthService/RefreshToken'
const ACCESS_TOKEN_KEY = '_https://www.kimi.com\x00\x01access_token'
const REFRESH_TOKEN_KEY = '_https://www.kimi.com\x00\x01refresh_token'
const session = { accessToken: null, refreshToken: null }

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

function tokenValue(operation, value) {
  if (operation !== 1 || value?.length <= 11) return null
  const candidate = value.subarray(1).toString('latin1')
  return /^[\x20-\x7e]+$/.test(candidate) ? candidate : null
}

function readDesktopCredentials() {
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
    const credentials = { accessToken: null, refreshToken: null }
    try {
      readLog(file, (operation, key, value) => {
        if (key === ACCESS_TOKEN_KEY) {
          found = true
          credentials.accessToken = tokenValue(operation, value)
        } else if (key === REFRESH_TOKEN_KEY) {
          found = true
          credentials.refreshToken = tokenValue(operation, value)
        }
      })
    } catch {
      continue
    }
    if (found) return credentials
  }
  return null
}

function readDesktopAccessToken() {
  return readDesktopCredentials()?.accessToken || null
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

function httpError(message, status) {
  const error = new Error(`${message}（HTTP ${status}）`)
  error.status = status
  return error
}

function isAuthError(error) {
  return error?.status === 401 || error?.status === 403
}

async function requestDesktopQuota(token) {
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
  if (!response.ok) throw httpError('Kimi 客户端额度服务暂时不可用', response.status)
  return parseDesktopQuotaPayload(await response.json())
}

async function refreshDesktopToken(refreshToken) {
  const response = await fetch(DESKTOP_REFRESH_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'x-msh-platform': 'windows',
      'x-language': 'zh-CN',
    },
    body: JSON.stringify({ refreshToken }),
    signal: AbortSignal.timeout(12000),
  })
  if (!response.ok) throw httpError('Kimi 客户端登录状态刷新失败', response.status)
  const payload = await response.json()
  if (typeof payload.accessToken !== 'string' || !payload.accessToken) throw new Error('Kimi 客户端刷新接口没有返回访问令牌')
  return { accessToken: payload.accessToken, refreshToken: payload.refreshToken || refreshToken }
}

async function fetchDesktopQuota() {
  let rejectedAccessToken = null
  if (session.accessToken) {
    try {
      return await requestDesktopQuota(session.accessToken)
    } catch (error) {
      if (!isAuthError(error)) throw error
      rejectedAccessToken = session.accessToken
      session.accessToken = null
    }
  }

  const local = readDesktopCredentials()
  if (local?.accessToken && local.accessToken !== rejectedAccessToken) {
    try {
      const quotas = await requestDesktopQuota(local.accessToken)
      session.accessToken = local.accessToken
      session.refreshToken = local.refreshToken || session.refreshToken
      return quotas
    } catch (error) {
      if (!isAuthError(error)) throw error
    }
  }

  const refreshToken = session.refreshToken || local?.refreshToken
  if (!refreshToken) return null
  try {
    const refreshed = await refreshDesktopToken(refreshToken)
    const quotas = await requestDesktopQuota(refreshed.accessToken)
    session.accessToken = refreshed.accessToken
    session.refreshToken = refreshed.refreshToken
    return quotas
  } catch (error) {
    session.accessToken = null
    if (isAuthError(error)) session.refreshToken = null
    throw error
  }
}

module.exports = { fetchDesktopQuota, parseDesktopQuotaPayload, readDesktopAccessToken }
