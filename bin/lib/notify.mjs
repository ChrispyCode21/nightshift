// Telling the owner what a run did (DESIGN.md, "Telling the owner"): one Discord message when a run
// opens a PR, one when it leaves a question on an issue or closes a follow-up, one when a review
// run merges or holds a PR, one when the back-off first reaches its longest wait, and one when a run gets past it. The
// decision and the message are pure functions, unit-tested (test/notify.test.mjs); the I/O is
// injected. lib/alerts.mjs decides the messages that don't come from a run.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { home } from './config.mjs'
import { BACKOFF_MINUTES, lockedOut, setback, toAscii } from './runs.mjs'
import { readSecret } from './secret.mjs'

export const webhookPath = () => join(home(), 'discord-webhook')

// Only Discord's own webhook URLs: a URL that is anything else (a typo, or a file someone edited)
// is never posted to, whatever it says.
const DISCORD_WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/
export const isDiscordWebhook = (url) => DISCORD_WEBHOOK.test(url)

const REASON_CHARS = 200
const BUILT = /\bbuilt PR #?\d+/i
const ASKED = /\bneed answers on issue\b/i
const CLOSED = /\bclosed follow-?up\b/i
// The review skill's Result: line (review-prs SKILL.md): "merged PR 3; held PR 4 (why); ready for
// owner PR 5 (why)". Held and ready-for-owner PRs wait on the owner.
const REVIEWED = /\b(?:merged|held|ready for owner) PR #?\d+/i
const NEEDS_OWNER = /\b(?:held|ready for owner) PR #?\d+/i

// What the owner should hear about after `records` (runs.jsonl, oldest first, the run that just
// ended last), or null. 'stuck': this run is the one that took its repo and agent to the longest
// wait, once per streak. 'recovered': a run that did something after a streak that got that far.
// A streak counts the setbacks on record; a launcher that died with no record is not one of them.
// Otherwise a run that finished with "built PR <n>" or "need answers on issue <m>" (the build
// skill's Result: line) is 'built' or 'asked' ('closed' when it only closed a follow-up), and a review run that merged or held a PR is
// 'reviewed'; any other run says nothing. A run refused by another's lock says nothing either, and
// is left out of the streaks.
export function notification(records, { repo, agent }) {
  const all = records.filter((r) => r.repo === repo && r.agent === agent)
  const last = all.at(-1)
  if (!last || lockedOut(last)) return null
  const mine = all.filter((r) => !lockedOut(r))
  const streakBefore = (list) => {
    let count = 0
    for (const record of list.toReversed()) {
      if (!setback(record)) break
      count++
    }
    return count
  }
  const top = BACKOFF_MINUTES.length
  if (setback(last)) return streakBefore(mine) === top ? { kind: 'stuck', count: top, last } : null
  const before = streakBefore(mine.slice(0, -1))
  if (before >= top) return { kind: 'recovered', count: before, last }
  const summary = last.summary ?? ''
  if (BUILT.test(summary)) return { kind: 'built', last }
  if (ASKED.test(summary)) return { kind: 'asked', last }
  if (CLOSED.test(summary)) return { kind: 'closed', last }
  if (agent === 'review' && REVIEWED.test(summary)) return { kind: 'reviewed', last }
  return null
}

// The Discord message body. Run text is data from a run that read issues and PRs: reduced to
// printable ASCII, cut short, and posted with every mention disabled.
export function discordMessage({ kind, count, last }, { repo, agent }) {
  const what = `${repo} ${agent}`
  const detail = toAscii(last.reason ?? last.summary ?? '', REASON_CHARS)
  const lines = {
    stuck: [
      `nightshift: ${what} has come to nothing ${count} times in a row and now waits ${BACKOFF_MINUTES.at(-1) / 60} hours between tries.`,
      detail && `Last run: ${detail}`,
      last.log && `Log: ${toAscii(last.log, 120)} (nightshift.ps1 logs ${repo})`,
    ],
    recovered: [
      `nightshift: ${what} is working again after ${count} runs that came to nothing.`,
      detail && `Last run: ${detail}`,
    ],
    built: [`nightshift: ${what} opened a PR.`, detail && `Result: ${detail}`],
    asked: [`nightshift: ${what} left a question and needs your answer.`, detail && `Result: ${detail}`],
    closed: [`nightshift: ${what} closed a follow-up without building it.`, detail && `Result: ${detail}`],
    reviewed: [
      NEEDS_OWNER.test(last.summary ?? '')
        ? `nightshift: ${what} finished; a PR waits on you.`
        : `nightshift: ${what} finished.`,
      detail && `Result: ${detail}`,
    ],
  }[kind]
  return ownerMessage(lines.filter(Boolean).join('\n'))
}

// A webhook body: no mention in it ever pings anyone.
export const ownerMessage = (content) => ({
  username: 'nightshift',
  content,
  allowed_mentions: { parse: [] },
})

export async function postWebhook(url, body, { timeoutMs = 5000, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`Discord answered ${response.status}`)
}

// Sends the message a run's outcome calls for, if there is a webhook. Never throws: a webhook that
// is missing, unreadable, refused or slow must not change what the run reports. Returns one line
// for the log, or null when there was nothing to say or no webhook.
export async function notifyOutcome(records, who, deps = {}) {
  let note
  try {
    note = notification(records, who)
  } catch (error) {
    return `discord: not sent: ${toAscii(error.message ?? error, REASON_CHARS)}`
  }
  if (!note) return null
  const { line } = await sendDiscord(discordMessage(note, who), deps)
  return line === 'discord: sent' ? `discord: sent (${note.kind})` : line
}

// Posts one webhook body. Never throws. `done`: delivered, or there is no webhook, so it never
// will be and isn't worth trying again; `line`: one line for the log, or null with no webhook.
export async function sendDiscord(
  body,
  { path = webhookPath(), read = readSecret, post = postWebhook } = {},
) {
  try {
    if (!existsSync(path)) return { done: true, line: null }
    const url = read(path)
    if (!isDiscordWebhook(url))
      return {
        done: false,
        line: 'discord: not sent; the stored URL is not a Discord webhook (nightshift.ps1 discord)',
      }
    await post(url, body)
    return { done: true, line: 'discord: sent' }
  } catch (error) {
    return { done: false, line: `discord: not sent: ${toAscii(error.message ?? error, REASON_CHARS)}` }
  }
}
