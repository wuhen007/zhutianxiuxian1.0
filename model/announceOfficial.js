/**
 * 修仙公告的官方群体检与投递辅助。
 *
 * 官方 API 没有「机器人在哪些群」的查询接口：候选池从 qqbot-api 的本地记录合并，
 * 再用 /v2/groups/{openid}/bot_state 逐个核验「是否还在群」与「主动消息权限」。
 * 发送策略：被动（借用 55 分钟内同群消息的 msg_id）优先，被动不够或失败再走主动。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BRIDGE_KEY = Symbol.for('trss.qqbot.bridge')
const OPENID_RE = /^[0-9A-Fa-f]{32}$/
const BORROW_WINDOW_MS = 55 * 60 * 1000
const PASSIVE_MAX_PER_MSG = 5
const PROBE_INTERVAL_MS = 90
const NOT_MEMBER_CODES = new Set(['11255', '11293', '40034101', '40011026'])
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 纯判定：被动够先用被动；被动不够且明确无主动权限 → skip；否则主动 */
export function pickSendMode({ passiveRemaining = 0, allowProactive = null, needSteps = 1 } = {}) {
  if (needSteps > 0 && passiveRemaining >= needSteps) return 'passive'
  if (allowProactive === false) return 'skip'
  return 'active'
}

/** 只保留 32 位群 openid，大写去重 */
export function normalizeOpenids(list) {
  const out = new Set()
  for (const raw of list || []) {
    const id = String(raw ?? '').trim()
    if (OPENID_RE.test(id)) out.add(id.toUpperCase())
  }
  return [...out]
}

export function getBridge() {
  return globalThis[BRIDGE_KEY] || null
}

function getManager(bridge) {
  return bridge?.client?.manager || globalThis.__TRSS_QQBOT__?.manager || null
}

/** 运行时群映射（qqbot.yaml identity.groupMap：openid → 数字群号） */
export function runtimeGroupMap() {
  try {
    return (
      globalThis.__TRSS_QQBOT__?.manager?.config?.data?.identity?.groupMap ||
      globalThis[BRIDGE_KEY]?.client?.manager?.config?.data?.identity?.groupMap ||
      {}
    )
  } catch {
    return {}
  }
}

/** 数字群号 → openid（补齐 official-reply.yaml 里没配、但 qqbot.yaml 配了映射的群） */
export function openidByGroupNumber(raw) {
  const key = String(raw ?? '').trim()
  if (!key) return ''
  for (const [openid, num] of Object.entries(runtimeGroupMap())) {
    if (String(num) === key) return String(openid).toUpperCase()
  }
  return ''
}

async function redisCommand(args) {
  const client = globalThis.redis
  if (!client?.sendCommand) return []
  try {
    const res = await client.sendCommand(args.map(String))
    return Array.isArray(res) ? res.map(String) : []
  } catch {
    return []
  }
}

/**
 * 汇总「机器人在哪些群」的候选 openid：
 * Redis 全量消息群 / 接管群 / 账号归属、qqbot 群映射、修仙绑定表里的群，再加调用方传入的补充名单。
 * 这里只收集候选，是否真在群由后续 bot_state 体检剔除。
 */
export async function collectCandidateGroups({ extra = [], redisCommandImpl = redisCommand } = {}) {
  const lists = [extra]
  lists.push(await redisCommandImpl(['SMEMBERS', 'qqbot:fullvolume:groups']))
  lists.push(await redisCommandImpl(['SMEMBERS', 'qqbot:bridge:groups']))
  lists.push(Object.keys(runtimeGroupMap()))
  try {
    const file = path.join(PLUGIN_ROOT, 'resources/data/identity_map.json')
    const map = JSON.parse(fs.readFileSync(file, 'utf8'))
    lists.push(Object.values(map?.byOpenid || {}).map(item => item?.groupId))
  } catch {}
  return normalizeOpenids(lists.flat())
}

/**
 * 逐个调 bot_state 体检候选群：
 * - 已退群/被移出（11255/11293/40034101/40011026）→ 放进 excluded 剔除
 * - 正常返回 → active 里带上 allowProactive（主动消息权限 true/false）
 * - 其它查询错误（如 11253 无接口权限/网络异常）→ 按「主动权限未知」保留，发送时尝试
 */
export async function inspectOfficialGroups({ extra = [], probeIntervalMs = PROBE_INTERVAL_MS } = {}) {
  const candidates = await collectCandidateGroups({ extra })
  const bridge = getBridge()
  const manager = getManager(bridge)
  const active = []
  const excluded = []
  for (const openid of candidates) {
    const client = manager?.clientFor?.(openid) || bridge?.client || null
    const api = client?.api || globalThis.__TRSS_QQBOT__?.client?.api || null
    let allowProactive = null
    if (api?.getGroupBotState) {
      try {
        const state = await api.getGroupBotState(openid)
        if (typeof state?.allow_proactive_msg === 'boolean') allowProactive = state.allow_proactive_msg
      } catch (err) {
        const code = String(err?.code ?? err?.body?.err_code ?? '')
        if (NOT_MEMBER_CODES.has(code)) {
          excluded.push({ openid, code })
          continue
        }
      }
      if (probeIntervalMs > 0) await sleep(probeIntervalMs)
    }
    active.push({ openid, allowProactive })
  }
  return { candidates, active, excluded }
}

/** 该群当前还能借几次被动消息（55 分钟窗口内各 msg_id 的剩余次数合计） */
export function passiveQuota(openid, needSteps = 1) {
  const bridge = getBridge()
  const manager = getManager(bridge)
  const client = manager?.clientFor?.(openid) || bridge?.client || null
  let messages = []
  try {
    messages = bridge?.listMessages?.(openid, Date.now() - BORROW_WINDOW_MS) || []
  } catch {
    messages = []
  }
  let remaining = 0
  for (const item of messages) {
    const msgId = item?.msgId
    if (!msgId) continue
    const used = Number(client?.seq?.used?.(msgId) || 0)
    remaining += Math.max(0, PASSIVE_MAX_PER_MSG - used)
  }
  return { messages: messages.length, remaining, enough: remaining >= needSteps }
}

/**
 * 按「被动优先，借不到再主动」往一个官方群发公告。
 * 返回 { ok, mode, error? }；mode：passive / active / active-fallback / skip
 */
export async function sendToGroup(openid, payload, { allowProactive = null, needSteps = 1 } = {}) {
  const bridge = getBridge()
  if (!bridge?.sendGroup) {
    return { ok: false, mode: 'fail', error: '官方机器人发送通道未就绪（qqbot-api 未启用或未连接）' }
  }
  const quota = passiveQuota(openid, needSteps)
  const mode = pickSendMode({ passiveRemaining: quota.remaining, allowProactive, needSteps })
  if (mode === 'skip') return { ok: false, mode, error: '无主动消息权限且 55 分钟内无可用被动消息' }

  const attempt = async passive => {
    try {
      return await bridge.sendGroup(openid, payload, { passive })
    } catch (err) {
      return { ok: false, sent: 0, error: err }
    }
  }

  if (mode === 'passive') {
    const res = await attempt(true)
    if (res?.ok) return { ok: true, mode }
    // 已经发出一部分时不能换通道重发，否则群里会重复收到内容
    if ((res?.sent || 0) > 0) {
      return { ok: false, mode, error: res?.error?.message || '被动发送中断', sent: res.sent }
    }
    if (allowProactive !== false) {
      const fallback = await attempt(false)
      if (fallback?.ok) return { ok: true, mode: 'active-fallback' }
      return { ok: false, mode: 'active-fallback', error: fallback?.error?.message || '主动发送失败' }
    }
    return { ok: false, mode, error: res?.error?.message || '被动发送失败' }
  }

  const res = await attempt(false)
  if (res?.ok) return { ok: true, mode }
  return { ok: false, mode, error: res?.error?.message || '主动发送失败' }
}
