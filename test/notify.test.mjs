import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  discordMessage,
  isDiscordWebhook,
  notification,
  notifyOutcome,
  postWebhook,
  sendDiscord,
} from '../bin/lib/notify.mjs'

const PREFLIGHT = fileURLToPath(new URL('../bin/preflight.mjs', import.meta.url))
const WHO = { repo: 'foo', agent: 'build' }
const URL_OK = 'https://discord.com/api/webhooks/123456789/abc-DEF_ghi'

const rec = (extra = {}) => ({
  ...WHO,
  outcome: 'finished',
  summary: 'built PR 12 for issue 5',
  reason: null,
  log: 'foo-build-20261028-020000.log',
  ...extra,
})
const failed = (reason = 'exit code 1') => rec({ outcome: 'failed', reason })

test('notification: nothing until the third setback in a row, then "stuck" once', () => {
  assert.equal(notification([failed()], WHO), null)
  assert.equal(notification([failed(), failed()], WHO), null)
  const third = notification([failed(), failed(), failed('timed out')], WHO)
  assert.deepEqual([third.kind, third.count, third.last.reason], ['stuck', 3, 'timed out'])
  // later setbacks at the longest wait stay quiet
  assert.equal(notification([failed(), failed(), failed(), failed()], WHO), null)
  assert.equal(
    notification(
      Array.from({ length: 9 }, () => failed()),
      WHO,
    ),
    null,
  )
})

test('notification: "nothing built" counts toward a streak; questions and merges break it', () => {
  const nothing = rec({ summary: 'nothing built: all candidates stopped' })
  assert.equal(notification([failed(), nothing, failed()], WHO).kind, 'stuck')
  assert.equal(
    notification([failed(), failed(), rec({ summary: 'need answers on issue 5' }), failed()], WHO),
    null,
  )
})

test('notification: a run that did something after a streak that got to the top says "recovered", once', () => {
  const stuck = [failed(), failed(), failed()]
  const recovered = notification([...stuck, rec()], WHO)
  assert.deepEqual([recovered.kind, recovered.count], ['recovered', 3])
  assert.equal(notification([...stuck, failed(), rec()], WHO).count, 4)
  const merged = rec({ summary: 'merged PR 3' })
  assert.equal(notification([...stuck, merged, merged], WHO), null) // the next success is not news
  assert.equal(notification([failed(), failed(), merged], WHO), null) // never got to the top
})

test('notification: a run that opened a PR or left a question says so; other runs say nothing', () => {
  const built = notification([rec()], WHO)
  assert.equal(built.kind, 'built')
  assert.equal(notification([rec({ summary: 'built PR #12 for issue 5' })], WHO).kind, 'built')
  assert.equal(notification([rec({ summary: 'need answers on issue 5' })], WHO).kind, 'asked')
  assert.equal(notification([rec({ summary: 'closed follow-up 7' })], WHO).kind, 'closed')
  assert.equal(
    notification([rec({ summary: 'built PR 12 for issue 5; closed follow-up 7' })], WHO).kind,
    'built',
  )
  for (const summary of ['nothing built: all candidates stopped', 'no PRs due', 'merged PR 3; held PR 4'])
    assert.equal(notification([rec({ summary })], WHO), null, summary)
  assert.equal(notification([failed()], WHO), null) // a failure is a setback, not news yet
  // a run that gets past a stuck streak is "recovered", not "built"
  assert.equal(notification([failed(), failed(), failed(), rec()], WHO).kind, 'recovered')
  assert.equal(notification([{ ...rec(), repo: 'bar' }], WHO), null)
})

test('notification: a review run that merged or held a PR says so; "no PRs due" does not', () => {
  const REVIEW = { repo: 'foo', agent: 'review' }
  const review = (summary) => ({ ...rec({ summary }), agent: 'review' })
  assert.equal(notification([review('merged PR 3; held PR 4 (checks failing)')], REVIEW).kind, 'reviewed')
  assert.equal(notification([review('ready for owner PR 5 (high risk)')], REVIEW).kind, 'reviewed')
  assert.equal(notification([review('no PRs due')], REVIEW), null)
  const merged = discordMessage({ kind: 'reviewed', last: review('merged PR 3') }, REVIEW)
  assert.equal(merged.content, 'nightshift: foo review finished.\nResult: merged PR 3')
  const held = discordMessage(
    { kind: 'reviewed', last: review('merged PR 3; held PR 4 (checks failing)') },
    REVIEW,
  )
  assert.match(
    held.content,
    /^nightshift: foo review finished; a PR waits on you\.\nResult: merged PR 3; held PR 4/,
  )
  assert.deepEqual(held.allowed_mentions, { parse: [] })
})

test('sendDiscord: no webhook is done and says nothing; a refusal is not done', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nightshift-'))
  try {
    const path = join(dir, 'discord-webhook')
    assert.deepEqual(await sendDiscord({ content: 'x' }, { path }), { done: true, line: null })
    writeFileSync(path, 'encrypted')
    const ok = await sendDiscord({ content: 'x' }, { path, read: () => URL_OK, post: async () => {} })
    assert.deepEqual(ok, { done: true, line: 'discord: sent' })
    const refused = await sendDiscord(
      { content: 'x' },
      {
        path,
        read: () => URL_OK,
        post: async () => {
          throw new Error('Discord answered 429')
        },
      },
    )
    assert.deepEqual(refused, { done: false, line: 'discord: not sent: Discord answered 429' })
    assert.equal((await sendDiscord({}, { path, read: () => 'https://evil.example/x' })).done, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('notification: another repo or agent never counts', () => {
  const other = [
    { ...failed(), repo: 'bar' },
    { ...failed(), agent: 'review' },
  ]
  assert.equal(notification([failed(), failed(), ...other, failed()], WHO).kind, 'stuck')
  assert.equal(notification([...other, failed(), failed()], WHO), null)
  assert.equal(notification([], WHO), null)
})

test('discordMessage: says who, how long, why and where; no mentions; ASCII and short', () => {
  const [stuck] = [notification([failed(), failed(), failed('exit code 1')], WHO)]
  const body = discordMessage(stuck, WHO)
  assert.deepEqual(body.allowed_mentions, { parse: [] })
  assert.match(body.content, /foo build has come to nothing 3 times in a row and now waits 2 hours/)
  assert.match(body.content, /Last run: exit code 1/)
  assert.match(body.content, /Log: foo-build-20261028-020000\.log \(nightshift\.ps1 logs foo\)/)
  const hostile = rec({ outcome: 'failed', reason: `@everyone ‮ ${'x'.repeat(500)}\x1b[31m` })
  const text = discordMessage({ kind: 'stuck', count: 3, last: hostile }, WHO).content
  assert.match(text, /^[\x20-\x7e\n]+$/)
  assert.ok(text.length < 600)
  const back = discordMessage({ kind: 'recovered', count: 4, last: rec() }, WHO)
  assert.match(back.content, /foo build is working again after 4 runs that came to nothing/)
  const built = discordMessage({ kind: 'built', last: rec() }, WHO)
  assert.equal(built.content, 'nightshift: foo build opened a PR.\nResult: built PR 12 for issue 5')
  const asked = discordMessage({ kind: 'asked', last: rec({ summary: 'need answers on issue 5' }) }, WHO)
  assert.equal(
    asked.content,
    'nightshift: foo build left a question and needs your answer.\nResult: need answers on issue 5',
  )
  assert.deepEqual(built.allowed_mentions, { parse: [] })
})

test('isDiscordWebhook: only Discord webhook URLs', () => {
  assert.equal(isDiscordWebhook(URL_OK), true)
  assert.equal(isDiscordWebhook('https://ptb.discord.com/api/webhooks/1/abc'), true)
  assert.equal(isDiscordWebhook('https://discordapp.com/api/webhooks/1/abc'), true)
  for (const bad of [
    'http://discord.com/api/webhooks/1/abc',
    'https://discord.com.evil.example/api/webhooks/1/abc',
    'https://evil.example/https://discord.com/api/webhooks/1/abc',
    'https://discord.com/api/webhooks/1/abc?x=1',
    'https://discord.com/api/webhooks/abc/def',
    '',
  ])
    assert.equal(isDiscordWebhook(bad), false, bad)
})

test('postWebhook: posts JSON with a timeout and fails on a refusal', async () => {
  let seen
  await postWebhook(
    URL_OK,
    { content: 'hi' },
    {
      fetchImpl: async (url, init) => ((seen = { url, init }), { ok: true, status: 204 }),
    },
  )
  assert.equal(seen.url, URL_OK)
  assert.equal(seen.init.method, 'POST')
  assert.equal(seen.init.body, '{"content":"hi"}')
  assert.ok(seen.init.signal instanceof AbortSignal)
  await assert.rejects(
    postWebhook(URL_OK, {}, { fetchImpl: async () => ({ ok: false, status: 429 }) }),
    /429/,
  )
})

test('notifyOutcome: sends when stuck and a webhook is set; says nothing otherwise; never throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nightshift-'))
  try {
    const path = join(dir, 'discord-webhook')
    const stuck = [failed(), failed(), failed()]
    const sent = []
    const deps = (extra = {}) => ({
      path,
      read: () => URL_OK,
      post: async (url, body) => sent.push([url, body]),
      ...extra,
    })

    assert.equal(await notifyOutcome(stuck, WHO, deps()), null) // no webhook file
    writeFileSync(path, 'encrypted')
    assert.equal(await notifyOutcome(stuck, WHO, deps()), 'discord: sent (stuck)')
    assert.equal(sent.length, 1)
    assert.equal(sent[0][0], URL_OK)
    assert.equal(await notifyOutcome([failed()], WHO, deps()), null) // nothing to say yet
    assert.equal(sent.length, 1)
    assert.equal(await notifyOutcome([rec()], WHO, deps()), 'discord: sent (built)')
    assert.equal(sent.length, 2)
    sent.pop()

    assert.match(
      await notifyOutcome(
        stuck,
        WHO,
        deps({
          post: async () => {
            throw new Error('Discord answered 500')
          },
        }),
      ),
      /^discord: not sent: Discord answered 500$/,
    )
    assert.match(
      await notifyOutcome(
        stuck,
        WHO,
        deps({
          read: () => {
            throw new Error('cannot decrypt')
          },
        }),
      ),
      /^discord: not sent: cannot decrypt$/,
    )
    assert.match(
      await notifyOutcome(stuck, WHO, deps({ read: () => 'https://evil.example/x' })),
      /not a Discord webhook/,
    )
    assert.equal(sent.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('preflight outcome: an unreadable webhook never changes what the run reports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nightshift-'))
  try {
    const log = join(dir, 'foo-build-20261028-020000.log')
    writeFileSync(log, 'Result: nothing built: all candidates stopped\n')
    writeFileSync(join(dir, 'discord-webhook'), 'not a DPAPI blob')
    const runsFile = join(dir, 'runs.jsonl')
    const old = JSON.stringify({
      ...failed(),
      start: '2026-10-28T01:00:00.000Z',
      end: '2026-10-28T01:05:00.000Z',
    })
    writeFileSync(runsFile, `${old}\n${old}\n`) // this run is the third setback
    mkdirSync(join(dir, 'logs'), { recursive: true })
    const outcome = spawnSync(
      process.execPath,
      [
        PREFLIGHT,
        'outcome',
        '--exit',
        '0',
        '--log',
        log,
        '--start',
        '2026-10-28T02:00:00.000Z',
        '--repo',
        'foo',
        '--agent',
        'build',
      ],
      { env: { ...process.env, NIGHTSHIFT_HOME: dir }, encoding: 'utf8' },
    )
    // exit 0: a finished run, whatever happened to the message
    assert.equal(outcome.status, 0)
    const result = JSON.parse(outcome.stdout)
    assert.match(result.summary, /^nothing built/)
    assert.match(result.notice, /^discord: not sent: /)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('notification: a run refused by a lock says nothing and leaves the streak as it was', () => {
  const refused = rec({ summary: 'skipped: another run in progress' })
  const stuck = [failed(), failed(), failed()]
  assert.equal(notification([...stuck, refused], WHO), null) // not "recovered"
  const recovered = notification([...stuck, refused, rec()], WHO)
  assert.deepEqual([recovered.kind, recovered.count], ['recovered', 3])
  assert.equal(notification([failed(), failed(), refused, failed()], WHO).kind, 'stuck')
})

test('notification: a run that closed a follow-up is not one that came to nothing', () => {
  const summary = 'nothing built: others stopped; closed follow-up 7'
  assert.equal(notification([failed(), failed(), failed(), rec({ summary })], WHO).kind, 'recovered')
  assert.equal(notification([rec({ summary })], WHO).kind, 'closed')
})
