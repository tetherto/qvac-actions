const fs = require('node:fs')

// Follow GitHub's Link header only for this comparison. GitHub can return the
// numeric repository route even when the request used the owner and repo name.
function nextPage (link, context, basehead, seen) {
  if (link === undefined) return
  const invalid = () => { throw new Error('invalid dependency comparison link') }
  if (typeof link !== 'string') invalid()
  let next
  for (const part of link.split(/,\s*(?=<)/)) {
    const match = /^<([^>]+)>;\s*rel="(next|prev|first|last)"$/.exec(part.trim())
    if (!match) invalid()
    if (match[2] !== 'next') continue
    if (next || !URL.canParse(match[1])) invalid()
    const url = new URL(match[1])
    const api = new URL(context.apiUrl)
    const prefix = api.pathname.replace(/\/$/, '')
    const { owner, repo } = context.repo
    const paths = ['/repos/' + owner + '/' + repo, '/repositories/' + context.payload.repository.id]
      .map(path => prefix + path + '/dependency-graph/compare/' + basehead)
    if (url.origin !== api.origin || url.username || url.password || url.hash ||
        !paths.includes(url.pathname) || seen.has(url.href)) invalid()
    next = url.href
    seen.add(next)
  }
  return next
}

// Read raw responses. Octokit's paginate normalizes missing data and some
// conflicts to [], which would make an incomplete comparison look clean.
module.exports = async function writeChanges (github, context, file) {
  const { base, head } = context.payload.pull_request
  const basehead = base.sha + '...' + head.sha
  const changes = []
  const seen = new Set()
  let next
  do {
    const response = next
      ? await github.request('GET ' + next)
      : await github.request('GET /repos/{owner}/{repo}/dependency-graph/compare/{basehead}',
        { ...context.repo, basehead, per_page: 100 })
    const { status, data, headers } = response || {}
    if (status !== 200 || !headers || typeof headers !== 'object' || Array.isArray(headers) ||
        !Array.isArray(data) || data.some(row =>
          !row || !['added', 'removed'].includes(row.change_type) ||
          typeof row.name !== 'string' || !row.name.trim()
        )) throw new Error('invalid dependency comparison page')
    if (headers['x-github-dependency-graph-snapshot-warnings']) {
      console.warn('::warning::GitHub reported snapshot warnings for the dependency comparison.')
    }
    next = nextPage(headers.link, context, basehead, seen)
    for (const row of data) changes.push(row)
  } while (next)

  // Never pass the diff through a step output, command argument or environment.
  fs.writeFileSync(file, JSON.stringify(changes), { flag: 'wx', mode: 0o600 })
}
