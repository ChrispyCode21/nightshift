// Headless runs allow commands by their first word, so the skills spell their commands out in full.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { lockedOut, summarizeRun } from '../bin/lib/runs.mjs'

const read = (name) => readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8')
const count = (text, part) => text.split(part).length - 1
const skills = ['build-next-issue', 'review-prs']

// A command is each line inside a fenced block, plus each inline code span outside one.
const commands = (text) => {
  const fence = /^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```/gm
  const fenced = [...text.matchAll(fence)].flatMap((m) => m[1].split('\n'))
  const spans = [...text.replace(fence, '').matchAll(/`([^`\n]+)`/g)].map((m) => m[1])
  return [...fenced, ...spans].map((command) => command.trim())
}

for (const name of skills) {
  test(`${name} has no NS shorthand or assignment`, () => {
    const text = read(name)
    assert.doesNotMatch(text, /\$NS|\$\{NS\}/)
    assert.doesNotMatch(text, /(^|[\s`])NS=/m)
  })

  test(`${name} does not chain or prefix a preflight.mjs or gh.mjs command`, () => {
    const found = commands(read(name)).filter((c) => /bin\/(preflight|gh)\.mjs/.test(c))
    assert.ok(found.length > 0, 'no command found')
    for (const command of found) {
      assert.ok(command.startsWith('node "${CLAUDE_PLUGIN_ROOT}/'), command)
      assert.doesNotMatch(command, /;|&&/)
    }
  })

  test(`${name} runs preflight.mjs and gh.mjs with node and the plugin root inline`, () => {
    const text = read(name)
    for (const script of ['bin/preflight.mjs', 'bin/gh.mjs']) {
      const all = count(text, script)
      assert.ok(all > 0, `no ${script} command`)
      assert.equal(count(text, 'node "${CLAUDE_PLUGIN_ROOT}/' + script), all, script)
    }
  })
}

for (const name of skills) {
  test(`${name} ends a repo refused by a lock with the line the back-off leaves out`, () => {
    const text = read(name)
    const line = 'Result: skipped: another run in progress'
    assert.ok(text.includes('`busy: true`'))
    assert.ok(text.includes(`\`${line}\``))
    assert.equal(lockedOut({ outcome: 'finished', summary: summarizeRun(line).summary }), true)
  })
}

test("build-next-issue never releases a refused repo's lock", () => {
  const text = read('build-next-issue')
  assert.ok(text.includes("Don't release its lock: it isn't this run's."))
  assert.ok(text.includes('each repo this run claimed (never one refused with `busy: true`)'))
})

const baseline = '${CLAUDE_PLUGIN_ROOT}/defaults/baseline.md'

test('build-next-issue names the baseline under the plugin root', () => {
  assert.ok(read('build-next-issue').includes(baseline))
})

test('each skill passes the baseline path to the agents it starts', () => {
  assert.ok(
    read('build-next-issue').includes(
      `plan-reviewer\` subagent with the run folder's path and the baseline's path, \`${baseline}\``,
    ),
  )
  const review = read('review-prs')
  assert.ok(review.includes(`Also give it the baseline's path, \`${baseline}\``))
  assert.ok(
    review.includes(`finding-judge\` with the run folder's path and the baseline's path, \`${baseline}\``),
  )
})

test('the baseline-reading agents expect a path they were given', () => {
  for (const name of ['plan-reviewer', 'code-reviewer', 'finding-judge']) {
    const text = readFileSync(new URL(`../agents/${name}.md`, import.meta.url), 'utf8')
    assert.match(text, /baseline path you were given/, name)
  }
})
