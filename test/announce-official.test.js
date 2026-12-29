import assert from 'node:assert/strict'
import test from 'node:test'
import {
  pickSendMode,
  normalizeOpenids,
  collectCandidateGroups,
  inspectOfficialGroups,
  passiveQuota,
  sendToGroup,
} from '../model/announceOfficial.js'

const BRIDGE_KEY = Symbol.for('trss.qqbot.bridge')
const G1 = '11111111111111111111111111111111'
const G2 = '22222222222222222222222222222222'
const G3 = '33333333333333333333333333333333'

function installBridgeMock({ messages = [], used = {}, sendResults = [], states = {} } = {}) {
  const calls = []
  const bridge = {
    listMessages: () => messages,
    sendGroup: async (openid, payload, opts) => {
      calls.push({ openid, opts })
      const next = sendResults.shift() ?? { ok: true, sent: 1 }
      if (next instanceof Error) throw next
      return next
    },
    client: {
      manager: {
        clientFor: () => ({
          seq: { used: msgId => used[msgId] || 0 },
          api: {
            getGroupBotState: async openid => {
              const state = states[openid]
              if (state instanceof Error) throw state
              return state
            },
          },
        }),
      },
    },
  }
  globalThis[BRIDGE_KEY] = bridge
  return { bridge, calls }
}

function clearBridgeMock() {
  delete globalThis[BRIDGE_KEY]
}

test('发送方式：被动够先用被动，不够且无主动权限则跳过，否则主动', () => {
  assert.equal(pickSendMode({ passiveRemaining: 2, allowProactive: null, needSteps: 2 }), 'passive')
  assert.equal(pickSendMode({ passiveRemaining: 1, allowProactive: false, needSteps: 2 }), 'skip')
  assert.equal(pickSendMode({ passiveRemaining: 1, allowProactive: true, needSteps: 2 }), 'active')
  assert.equal(pickSendMode({ passiveRemaining: 0, allowProactive: null, needSteps: 1 }), 'active')
  assert.equal(pickSendMode({ passiveRemaining: 0, allowProactive: false, needSteps: 1 }), 'skip')
})

test('候选 openid 只保留 32 位十六进制并大写去重', () => {
  const list = normalizeOpenids([
    G1.toLowerCase(),
    G1,
    '123456789',
    '',
    null,
    G2,
    G2,
    'xyz',
  ])
  assert.deepEqual(list, [G1, G2])
})

test('候选群合并：Redis 群集合与额外名单一起去重', async () => {
  const queries = []
  const result = await collectCandidateGroups({
    extra: [G3, G3, '123456'],
    redisCommandImpl: async args => {
      queries.push(args.join(' '))
      if (args[1] === 'qqbot:fullvolume:groups') return [G1.toLowerCase()]
      if (args[1] === 'qqbot:bridge:groups') return [G2, G1]
      return []
    },
  })
  assert.ok(queries.includes('SMEMBERS qqbot:fullvolume:groups'))
  assert.ok(queries.includes('SMEMBERS qqbot:bridge:groups'))
  assert.ok(result.includes(G1))
  assert.ok(result.includes(G2))
  assert.ok(result.includes(G3))
  assert.equal(new Set(result).size, result.length)
})

test('被动额度：窗口内消息按每条 msg_id 剩余次数合计', () => {
  installBridgeMock({
    messages: [{ msgId: 'm1' }, { msgId: 'm2' }],
    used: { m1: 4, m2: 5 },
  })
  try {
    const quota = passiveQuota(G1, 2)
    assert.equal(quota.messages, 2)
    assert.equal(quota.remaining, 1)
    assert.equal(quota.enough, false)
  } finally {
    clearBridgeMock()
  }
})

test('发送：被动额度够 → 只发一次被动消息', async () => {
  const { calls } = installBridgeMock({ messages: [{ msgId: 'm1' }], used: { m1: 0 } })
  try {
    const res = await sendToGroup(G1, 'payload', { allowProactive: true, needSteps: 2 })
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'passive')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].opts.passive, true)
  } finally {
    clearBridgeMock()
  }
})

test('发送：无被动额度且明确无主动权限 → skip，不调用发送', async () => {
  const { calls } = installBridgeMock({ messages: [] })
  try {
    const res = await sendToGroup(G1, 'payload', { allowProactive: false, needSteps: 1 })
    assert.equal(res.ok, false)
    assert.equal(res.mode, 'skip')
    assert.equal(calls.length, 0)
  } finally {
    clearBridgeMock()
  }
})

test('发送：无被动额度但允许主动 → 走主动', async () => {
  const { calls } = installBridgeMock({ messages: [] })
  try {
    const res = await sendToGroup(G1, 'payload', { allowProactive: true, needSteps: 1 })
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'active')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].opts.passive, false)
  } finally {
    clearBridgeMock()
  }
})

test('发送：被动失败未发出任何段且主动权限未知 → 回退主动', async () => {
  const { calls } = installBridgeMock({
    messages: [{ msgId: 'm1' }],
    used: { m1: 0 },
    sendResults: [{ ok: false, sent: 0, error: new Error('msg expired') }, { ok: true, sent: 1 }],
  })
  try {
    const res = await sendToGroup(G1, 'payload', { allowProactive: null, needSteps: 1 })
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'active-fallback')
    assert.equal(calls.length, 2)
    assert.equal(calls[0].opts.passive, true)
    assert.equal(calls[1].opts.passive, false)
  } finally {
    clearBridgeMock()
  }
})

test('发送：被动已发出部分段后失败 → 不重发，避免群里重复', async () => {
  const { calls } = installBridgeMock({
    messages: [{ msgId: 'm1' }],
    used: { m1: 0 },
    sendResults: [{ ok: false, sent: 2, error: new Error('partial') }],
  })
  try {
    const res = await sendToGroup(G1, 'payload', { allowProactive: true, needSteps: 3 })
    assert.equal(res.ok, false)
    assert.equal(res.mode, 'passive')
    assert.equal(calls.length, 1)
  } finally {
    clearBridgeMock()
  }
})

test('体检：已退群群剔除，普通群带主动权限，普通错误按未知保留', async () => {
  const gone = Object.assign(new Error('not member'), { code: '11255' })
  const unknown = Object.assign(new Error('gateway'), { code: '500' })
  globalThis.redis = { sendCommand: async () => [] }
  installBridgeMock({
    states: {
      [G1]: { allow_proactive_msg: true },
      [G2]: gone,
      [G3]: unknown,
    },
  })
  try {
    const { active, excluded } = await inspectOfficialGroups({
      extra: [G1, G2, G3],
      probeIntervalMs: 0,
    })
    const activeById = new Map(active.map(item => [item.openid, item]))
    assert.equal(activeById.get(G1)?.allowProactive, true)
    assert.equal(activeById.get(G3)?.allowProactive, null)
    assert.ok(excluded.some(item => item.openid === G2 && item.code === '11255'))
    assert.equal(activeById.has(G2), false)
  } finally {
    clearBridgeMock()
    delete globalThis.redis
  }
})
