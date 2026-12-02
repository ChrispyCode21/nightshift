import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { claim, claimOrBusy, LOCK_HOURS, lockPath } from '../bin/lib/locks.mjs'

const PREFLIGHT = fileURLToPath(new URL('../bin/preflight.mjs', import.meta.url))
const DEAD_PID = 2 ** 22 + 12345

// Each test gets its own nightshift home, so none touches the real one or another's lock.
function withHome(body) {
  const before = process.env.NIGHTSHIFT_HOME
  const dir = mkdtempSync(join(tmpdir(), 'nightshift-'))
  process.env.NIGHTSHIFT_HOME = dir
  try {
    body(dir, lockPath('foo', 'build'))
  } finally {
    if (before === undefined) delete process.env.NIGHTSHIFT_HOME
    else process.env.NIGHTSHIFT_HOME = before
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeLock(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

const read = (path) => readFileSync(path, 'utf8')
const ownLock = new RegExp(`^pid ${process.pid}, since \\S+$`)

test('claim: takes a free lock, creating the locks folder', () => {
  withHome((dir, path) => {
    assert.equal(claim(path), null)
    assert.match(read(path), ownLock)
  })
})

test('claim: a second claim on a fresh lock fails and leaves it', () => {
  withHome((dir, path) => {
    assert.equal(claim(path, { runner: process.pid }), null)
    const first = read(path)
    assert.equal(claim(path), first)
    assert.equal(read(path), first)
  })
})

test('claim: a fresh lock without a runner is refused too', () => {
  withHome((dir, path) => {
    const text = 'pid 1836, since 2026-10-21T18:05:50.110Z'
    writeLock(path, text)
    assert.equal(claim(path), text)
    assert.equal(read(path), text)
  })
})

test('claim: replaces a lock whose runner has gone', () => {
  withHome((dir, path) => {
    writeLock(path, `pid ${DEAD_PID} (runner), since 2026-10-21T18:05:50.110Z`)
    assert.equal(claim(path), null)
    assert.match(read(path), ownLock)
  })
})

test('claim: replaces a lock older than LOCK_HOURS', () => {
  withHome((dir, path) => {
    writeLock(path, 'pid 1836, since 2026-10-21T18:05:50.110Z')
    const old = new Date(Date.now() - (LOCK_HOURS + 1) * 3_600_000)
    utimesSync(path, old, old)
    assert.equal(claim(path), null)
    assert.match(read(path), ownLock)
  })
})

test('claim: records the runner pid when given one', () => {
  withHome((dir, path) => {
    assert.equal(claim(path, { runner: 4242 }), null)
    assert.match(read(path), /^pid 4242 \(runner\), since \S+$/)
  })
})

test('claimOrBusy: a fresh foreign lock gives the holder and is left alone', () => {
  withHome((dir, path) => {
    const text = 'pid 1836, since 2026-10-21T18:05:50.110Z'
    writeLock(path, text)
    assert.equal(claimOrBusy(path, { claim: true }), text)
    assert.equal(read(path), text)
  })
})

test('claimOrBusy: takes a free lock for the runner and gives null', () => {
  withHome((dir, path) => {
    assert.equal(claimOrBusy(path, { claim: true, runner: 4242 }), null)
    assert.match(read(path), /^pid 4242 \(runner\), since \S+$/)
  })
})

test('claimOrBusy: without claim, writes nothing', () => {
  withHome((dir, path) => {
    assert.equal(claimOrBusy(path, { claim: false }), null)
    assert.equal(existsSync(path), false)
  })
})

test('release: removes the lock', () => {
  withHome((dir, path) => {
    claim(path)
    const run = spawnSync(process.execPath, [PREFLIGHT, 'release', 'build', '--repo', 'foo'], {
      env: { ...process.env, NIGHTSHIFT_HOME: dir },
      encoding: 'utf8',
    })
    assert.equal(run.status, 0)
    assert.equal(existsSync(path), false)
  })
})
