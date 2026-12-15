const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const writeChanges = require('./license-changes.cjs')
const updateComment = require('./license-comment.cjs')

const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const context = {
  apiUrl: 'https://api.github.com',
  serverUrl: 'https://github.com',
  runId: 42,
  repo: { owner: 'example', repo: 'consumer' },
  payload: { repository: { id: 123 }, pull_request: { number: 7, base: { sha: base }, head: { sha: head } } }
}
const route = 'GET /repos/{owner}/{repo}/dependency-graph/compare/{basehead}'
const comparison = context.apiUrl + '/repositories/123/dependency-graph/compare/' + base + '...' + head
const pageUrl = page => comparison + '?per_page=100&page=' + page
const next = page => '<' + pageUrl(page) + '>; rel="next"'
const ok = (data, link) => ({ status: 200, data, headers: { link } })

function scratch (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-report-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('large paginated diff reaches the classifier intact, including a final denied dependency', async (t) => {
  const dir = scratch(t)
  const changes = Array.from({ length: 1600 }, (_, index) => ({
    change_type: 'added', name: 'lib-' + index, version: '1.0.0',
    license: 'MIT', scope: 'runtime', manifest: 'packages/client/package-lock.json'
  }))
  changes.at(-1).license = 'AGPL-3.0'
  const file = path.join(dir, 'changes.json')
  let page = 0
  const github = {
    async request (endpoint, params) {
      page++
      if (page === 1) {
        assert.equal(endpoint, route)
        assert.deepEqual(params, { ...context.repo, basehead: base + '...' + head, per_page: 100 })
      } else {
        assert.equal(endpoint, 'GET ' + pageUrl(page))
      }
      const prev = '<' + pageUrl(page - 1) + '>; rel="prev"'
      return ok(changes.slice((page - 1) * 100, page * 100),
        page === 16 ? prev : [next(page + 1), '<' + pageUrl(16) + '>; rel="last"'].join(', '))
    }
  }
  await writeChanges(github, context, file)
  assert.equal(page, 16)
  assert.ok(fs.statSync(file).size > 131072)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), changes)
  const result = spawnSync(process.execPath, [
    path.join(__dirname, 'license-policy.mjs'), '--changes', file,
    '--allow', 'MIT', '--deny', 'AGPL-3.0', '--warn-only', 'false'
  ], { encoding: 'utf8', env: { GITHUB_OUTPUT: path.join(dir, 'outputs') } })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /1 blocking license finding/)
  assert.match(fs.readFileSync(path.join(dir, 'outputs'), 'utf8'), /^critical=1$/m)
})

test('only a real empty comparison produces an empty report', async (t) => {
  const file = path.join(scratch(t), 'changes.json')
  await writeChanges({ request: async () => ok([]) }, context, file)
  assert.equal(fs.readFileSync(file, 'utf8'), '[]')
})

test('a missing, invalid or failed first or subsequent page never writes a partial result', async (t) => {
  const file = path.join(scratch(t), 'changes.json')
  const first = ok([{ change_type: 'added', name: 'lib' }], next(2))
  for (const invalid of [
    ok(null), ok(undefined), ok({}), ok([null]), ok([{ change_type: 'other' }]),
    { ...ok([]), status: 409 }, { status: 200, data: [] },
    Object.assign(new Error('comparison conflict'), { status: 409 }),
    new Error('comparison unavailable')
  ]) {
    for (const preceding of [[], [first]]) {
      const pages = [...preceding, invalid]
      const github = { request: async () => {
        const page = pages.shift()
        if (page instanceof Error) throw page
        return page
      } }
      await assert.rejects(writeChanges(github, context, file), /invalid dependency comparison|comparison conflict|comparison unavailable/)
      assert.equal(pages.length, 0)
      assert.equal(fs.existsSync(file), false)
    }
  }
})

test('rejects invalid, off-site, changed or repeated next links', async (t) => {
  const file = path.join(scratch(t), 'changes.json')
  for (const link of ['bad; rel="next"', next(2).replace('api.github.com', 'example.org'),
    next(2).replace(head, base), next(2), next(2) + ', ' + next(3)]) {
    let calls = 0
    const github = { request: async () => {
      calls++
      assert.ok(calls <= 2)
      return ok([{ change_type: 'added', name: 'lib' }], link)
    } }
    await assert.rejects(writeChanges(github, context, file), /invalid dependency comparison link/)
    assert.equal(calls, link === next(2) ? 2 : 1)
    assert.equal(fs.existsSync(file), false)
  }
})

test('same-repository summary replaces a stale clean report and never overwrites a newer head', async (t) => {
  const dir = scratch(t)
  const marker = '<!-- license-compliance-summary -->'
  const clean = marker + '\n## License compliance — clean'
  const previous = { id: 31, user: { login: 'github-actions[bot]' }, body: clean }
  let current = head
  const writes = []
  const github = {
    paginate: async (method, args) => {
      assert.equal(method, github.rest.issues.listComments)
      assert.equal(args.issue_number, 7)
      return [{ ...previous, id: 10, user: { login: 'someone' } }, previous]
    },
    rest: {
      pulls: { get: async () => ({ data: { head: { sha: current } } }) },
      issues: { listComments: () => {}, updateComment: async args => writes.push(args) }
    }
  }
  const report = path.join(dir, 'comment.md')
  fs.writeFileSync(report, clean)
  await updateComment(github, context, dir, false)
  assert.equal(writes[0].comment_id, 31)
  assert.ok(writes[0].body.startsWith(marker))
  assert.match(writes[0].body, /unavailable/)
  assert.doesNotMatch(writes[0].body, /clean/)
  await updateComment(github, context, dir, true)
  assert.match(writes[1].body, /clean/)
  fs.writeFileSync(report, marker + '\n## License compliance — blocking findings')
  await updateComment(github, context, dir, true)
  assert.match(writes[2].body, /blocking findings/)
  fs.unlinkSync(report)
  await updateComment(github, context, dir, true)
  assert.match(writes[3].body, /unavailable/)
  for (const { body } of writes) assert.ok(body.includes(head))
  current = 'c'.repeat(40)
  await updateComment(github, context, dir, false)
  assert.equal(writes.length, 4)
})

test('large reports keep the verdict and update only the configured token owner’s comment', async (t) => {
  const dir = scratch(t)
  const marker = '<!-- license-compliance-summary -->'
  const author = 'license-review[bot]'
  const writes = []
  const github = {
    graphql: async () => ({ viewer: { login: author } }),
    paginate: async () => [
      { id: 1, user: { login: 'someone' }, body: marker },
      { id: 2, user: { login: author }, body: marker }
    ],
    rest: {
      pulls: { get: async () => ({ data: { head: { sha: head } } }) },
      issues: { listComments: () => {}, updateComment: async args => writes.push(args) }
    }
  }
  const title = '## License compliance — blocking findings'
  const rows = '| example | AGPL | runtime | Critical | **blocks** |\n'.repeat(1600)
  fs.writeFileSync(path.join(dir, 'comment.md'), marker + '\n' + title + '\n\nCritical: **1600**\n\n' + rows)
  fs.writeFileSync(path.join(dir, 'notice.md'), '📦'.repeat(20000))
  await updateComment(github, context, dir, true, true)
  await updateComment(github, context, dir, false, true)
  assert.ok(writes[0].body.includes(title))
  assert.ok(writes[0].body.includes('Critical: **1600**'))
  assert.match(writes[1].body, /unavailable/)
  for (const { body, comment_id: id } of writes) {
    assert.equal(id, 2)
    assert.ok(Buffer.byteLength(body) < 65536)
    const summaryLink = body.match(/\[View the job summary\]\(([^)]+)\)\.$/)
    assert.equal(summaryLink?.[1], 'https://github.com/example/consumer/actions/runs/42')
    assert.ok(body.includes(head))
  }
})
