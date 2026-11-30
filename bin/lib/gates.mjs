// Tier 0's decisions, as pure functions over data preflight.mjs fetched from GitHub. No I/O here,
// so every rule is unit-tested (test/gates.test.mjs).

// The share of the owner's plan usage the agents may reach: a run doesn't start once either window
// is at or past its limit, so the rest of the window stays the owner's.
export const USAGE_LIMITS = { five_hour: 0.85, seven_day: 0.9 }

// The plan's usage windows from `claude -p --output-format stream-json --verbose` output: the last
// rate_limit_event's `unifiedWindows` ({ five_hour: { utilization, resetsAt }, ... }), with
// `rejected: true` when that run was refused outright. Null when the output has no such event.
export function usageFromStream(text) {
  let found = null
  for (const line of text.split('\n')) {
    if (!line.includes('"rate_limit_event"')) continue
    try {
      const event = JSON.parse(line)
      if (event.type !== 'rate_limit_event') continue
      const info = event.rate_limit_info ?? {}
      found = { ...(info.unifiedWindows ?? {}), rejected: info.status === 'rejected' }
    } catch {
      // not a JSON line
    }
  }
  return found
}

// Why the usage probe failed, from its output: Claude Code reports a run it couldn't make (not
// logged in, an expired token, an API error) on stdout, in the stream's `result` line or an
// assistant message's `error`, and often prints nothing on stderr. Falls back to the last line of
// stderr, then the exit code. Raw text: the caller cuts it to printable ASCII.
export function probeError({ stdout = '', stderr = '', status = null }) {
  let found = null
  for (const line of stdout.split('\n')) {
    if (!line.includes('"type"')) continue
    try {
      const event = JSON.parse(line)
      if (event.type === 'result' && (event.is_error || event.subtype !== 'success')) {
        const detail = typeof event.result === 'string' && event.result.trim() ? event.result : event.subtype
        const code = event.api_error_status ? ` (API ${event.api_error_status})` : ''
        found = `${detail}${code}`
      } else if (event.type === 'assistant' && event.error && !found) {
        const text = event.message?.content?.find?.((c) => c.type === 'text')?.text
        found = text ? `${event.error}: ${text}` : String(event.error)
      }
    } catch {
      // not a JSON line
    }
  }
  if (found) return found
  const last = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1)
  if (last) return last
  return status === null ? 'no output' : `exit code ${status}, no output`
}

// The windows at or past their limits, as "five_hour 87% (resets <time>)".
export function overUsage(windows, limits = USAGE_LIMITS) {
  return Object.entries(limits)
    .filter(([name, limit]) => windows[name]?.utilization >= limit)
    .map(([name]) => {
      const { utilization, resetsAt } = windows[name]
      const reset = resetsAt ? ` (resets ${new Date(resetsAt * 1000).toISOString()})` : ''
      return `${name} ${Math.round(utilization * 100)}%${reset}`
    })
}

// The usage gate's result from the probe's output. `observed` is true only when a window in
// USAGE_LIMITS had a numeric utilization, so a gate that saw no data says so. That alone doesn't
// stop a run: below the warning level there is nothing to see. A refused run stops either way.
export function usageDecision(text) {
  const windows = usageFromStream(text)
  const observed = Object.keys(USAGE_LIMITS).some((name) => Number.isFinite(windows?.[name]?.utilization))
  // No event: Claude Code had nothing to report. So far it has only been seen once a window passed
  // a warning level (75%), so no event is taken to mean no window is near USAGE_LIMITS.
  if (!windows) return { status: 'work', reason: 'No usage warning.', observed }
  const over = overUsage(windows)
  if (windows.rejected) over.unshift('usage limit reached')
  if (over.length) {
    const reason = `Plan usage near its limit: ${over.join(', ')}.`
    return { status: 'idle', reason, observed, limits: USAGE_LIMITS }
  }
  const reason = observed ? 'Usage below the limits.' : 'Usage event had no readable windows.'
  return { status: 'work', reason, observed, windows }
}

export function semver(title) {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(title)
  return m && m.slice(1).map(Number)
}

const bySemver = (a, b) => a.v[0] - b.v[0] || a.v[1] - b.v[1] || a.v[2] - b.v[2]

// The milestone the builder works in: "semver", the lowest open vX.Y.Z; "any", the oldest open
// milestone; "none", no milestone (issues labeled `nightshift` instead).
export function pickMilestone(milestones, mode) {
  return milestoneQueue(milestones, mode)[0] ?? null
}

// The milestone after that one, where the reviewer files follow-ups, so they never hold up the
// release being built. Null when there's none yet: the reviewer doesn't make one up.
export function nextMilestone(milestones, mode) {
  return milestoneQueue(milestones, mode)[1] ?? null
}

// The open milestones in the order the builder takes them.
function milestoneQueue(milestones, mode) {
  if (mode === 'none') return []
  if (mode === 'any') return [...milestones].sort((a, b) => a.number - b.number)
  return milestones
    .map((m) => ({ ...m, v: semver(m.title) }))
    .filter((m) => m.v)
    .sort(bySemver)
}

// Splits the open issues into what can be built now and what's waiting, and why. `openSubIssues`
// and `openBlockers` look an issue up (they cost an API call, so only issues that pass the cheap
// checks are looked up).
export function buildCandidates({
  issues,
  me,
  skipLabels,
  closing,
  branches,
  branchPrefix,
  openSubIssues,
  openBlockers,
}) {
  const skip = new Set(skipLabels)
  const waiting = []
  const candidates = []
  for (const issue of [...issues].sort((a, b) => a.number - b.number)) {
    if (issue.pull_request || issue.user.login !== me) continue
    const label = issue.labels.map((l) => l.name).find((l) => skip.has(l))
    const left = branches.find((b) => b.startsWith(`${branchPrefix}${issue.number}-`))
    if (label) waiting.push(`#${issue.number} ${label}`)
    else if (closing.has(issue.number)) waiting.push(`#${issue.number} has an open PR`)
    else if (left) waiting.push(`#${issue.number} left-over branch ${left}`)
    else if (openSubIssues(issue.number))
      continue // a parent waits for its sub-issues
    else {
      const blockers = openBlockers(issue.number)
      if (blockers.length)
        waiting.push(`#${issue.number} blocked by ${blockers.map((n) => `#${n}`).join(', ')}`)
      else candidates.push({ number: issue.number, title: issue.title })
    }
  }
  return { candidates, waiting }
}

// When the builder's own list has nothing to build, it takes the follow-ups that have no milestone
// (filed when there was no later one), so none waits forever. `picked` is buildCandidates' result
// for them; `idle` is what the gate would have said. A run gets only the oldest few, since each one
// it closes costs a planning pass; the next run takes the rest.
export const FOLLOW_UPS_PER_RUN = 5
export function withFollowUps(idle, picked) {
  const waiting = [...new Set([...(idle.waiting ?? []), ...picked.waiting])]
  if (picked.candidates.length === 0) return waiting.length ? { ...idle, waiting } : idle
  const candidates = picked.candidates.slice(0, FOLLOW_UPS_PER_RUN)
  return { status: 'work', milestone: null, release: false, candidates, waiting }
}

// "Blocked by" counts until the blocker is closed as completed (not as "not planned").
export const isOpenBlocker = (b) => !(b.state === 'closed' && b.state_reason === 'completed')

// A PR the reviewer may touch: from this repo (a fork can copy any branch name), not a draft, and
// either on the builder's branches opened by the owner ("agent" in `authors`) or by a listed app.
export function isReviewable(pr, { me, branchPrefix, authors }) {
  if (pr.isDraft || pr.isCrossRepository) return false
  if (authors.includes('agent') && pr.headRefName.startsWith(branchPrefix) && pr.author.login === me)
    return true
  return authors.filter((a) => a !== 'agent').includes(pr.author.login)
}

// Why the reviewer leaves an open PR alone, as a waiting line for the owner: one isReviewable
// turns down will never be reviewed unless the owner acts.
export function whyNotReviewed(pr) {
  if (pr.isDraft) return `#${pr.number} is a draft`
  if (pr.isCrossRepository) return `#${pr.number} is from a fork`
  return `#${pr.number} (${pr.headRefName}) is not an agent or Dependabot PR, so nightshift won't review it`
}

// Due: never reviewed, or someone other than the owner committed since the `reviewed` label went on.
export function isDue({ labels, labeledAt, commits, me }) {
  if (!labels.includes('reviewed')) return true
  if (!labeledAt) return true
  return commits.some((c) => c.committedDate > labeledAt && !c.authors.some((a) => a.login === me))
}

// A Dependabot major bump changes the leading number in any "from X to Y".
export const isMajorBump = (text) =>
  [...text.matchAll(/from v?(\d+)\S* to v?(\d+)/g)].some((m) => m[1] !== m[2])

export function riskOf({ author, title, body, labels, paths }, highRisk) {
  const dependabot = author === 'app/dependabot'
  const major = dependabot && isMajorBump(`${title}\n${body}`)
  return {
    kind: dependabot ? (major ? 'dependabot-major' : 'dependabot') : 'agent',
    highRisk:
      major ||
      labels.some((l) => highRisk.labels.includes(l)) ||
      paths.some((p) => highRisk.paths.some((prefix) => p.startsWith(prefix))),
    touchesWorkflows: paths.some((p) => p.startsWith('.github/workflows/')),
  }
}
