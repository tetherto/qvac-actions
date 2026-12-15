const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const writeChanges = require('./license-changes.cjs')

const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const context = {
  repo: { owner: 'example', repo: 'consumer' },
  payload: { pull_request: { base: { sha: base }, head: { sha: head } } }
}

test('large paginated diff reaches the classifier intact, including a final denied dependency', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-report-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const changes = Array.from({ length: 1600 }, (_, index) => ({
    change_type: 'added', name: 'lib-' + index, version: '1.0.0',
    license: 'MIT', scope: 'runtime', manifest: 'packages/client/package-lock.json'
  }))
  changes.at(-1).license = 'AGPL-3.0'
  const file = path.join(dir, 'changes.json')
  const github = {
    async paginate (route, params, map) {
      assert.equal(route, 'GET /repos/{owner}/{repo}/dependency-graph/compare/{basehead}')
      assert.deepEqual(params, { ...context.repo, basehead: base + '...' + head, per_page: 100 })
      const rows = []
      for (let i = 0; i < changes.length; i += 100) {
        rows.push(...map({ data: changes.slice(i, i + 100), headers: {} }))
      }
      return rows
    }
  }
  await writeChanges(github, context, file)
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

test('an invalid or failed page cannot produce a partial or empty success report', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-report-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'changes.json')
  for (const data of [null, {}, [null], [{ change_type: 'other' }]]) {
    const github = { paginate: (_, params, map) => map({ data, headers: {} }) }
    await assert.rejects(writeChanges(github, context, file), /invalid dependency comparison/)
    assert.equal(fs.existsSync(file), false)
  }
  const github = { paginate: async () => { throw new Error('second page unavailable') } }
  await assert.rejects(writeChanges(github, context, file), /second page unavailable/)
  assert.equal(fs.existsSync(file), false)
})
