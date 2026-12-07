// The builder's and reviewer's lock files in the nightshift home, taken and read through this
// module (preflight.mjs and tidy.mjs). Whether a lock still counts is lockHeld in runs.mjs.
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { home } from './config.mjs'
import { formatLock, lockHeld, processAlive } from './runs.mjs'

export const LOCK_HOURS = 4
// The holder given for a lock that has no text yet.
const JUST_TAKEN = 'just taken'

export const lockPath = (name, agent) => join(home(), 'locks', `${name}-${agent}.lock`)

// Who holds the lock, or null. A held lock always gives a non-empty string, since callers test it
// for truth. One file handle for the age and the text, so they agree.
export function lockHolder(path) {
  let fd
  try {
    fd = openSync(path, 'r')
  } catch {
    return null
  }
  try {
    const ageHours = (Date.now() - fstatSync(fd).mtimeMs) / 3_600_000
    const text = readFileSync(fd, 'utf8').trim()
    const held = lockHeld(text, { ageHours, maxHours: LOCK_HOURS, isAlive: processAlive })
    return held ? text || JUST_TAKEN : null
  } finally {
    closeSync(fd)
  }
}

// Preflight's last step once there's work: takes the lock only when asked to. Null means go ahead,
// otherwise who holds it (another run can have taken it while the gate was reading GitHub).
export function claimOrBusy(path, { claim: wanted = false, runner = null } = {}) {
  return wanted ? claim(path, { runner }) : null
}

// Takes the lock: null when taken, otherwise who holds it. `runner` is the launcher's pid, when
// there is one: this process ends with the command, the launcher outlives the run.
export function claim(path, { runner = null } = {}) {
  mkdirSync(dirname(path), { recursive: true })
  // Checked again here: another run may have taken it since the caller looked.
  const holder = lockHolder(path)
  if (holder) return holder
  // Only a lock that no longer counts is removed. --ignore-lock only skips preflight's earlier
  // holder check, and the builder's rerun that uses it doesn't claim.
  rmSync(path, { force: true })
  const text = formatLock({
    pid: runner ?? process.pid,
    runner: Boolean(runner),
    since: new Date().toISOString(),
  })
  try {
    writeFileSync(path, text, { flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    return lockHolder(path) || JUST_TAKEN // another run created it first
  }
  return null
}
