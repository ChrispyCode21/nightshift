// Headless runs allow commands by their first word, so the skills spell their commands out in full.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (name) => readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8')
const count = (text, part) => text.split(part).length - 1
const skills = ['build-next-issue', 'review-prs']

for (const name of skills) {
  test(`${name} has no $NS shorthand`, () => {
    assert.ok(!read(name).includes('$NS'))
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

test('build-next-issue names the baseline under the plugin root', () => {
  assert.ok(read('build-next-issue').includes('${CLAUDE_PLUGIN_ROOT}/defaults/baseline.md'))
})
