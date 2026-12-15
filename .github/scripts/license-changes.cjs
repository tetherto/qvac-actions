const fs = require('node:fs')

// Keep the comparison inside this process. Even a single environment variable
// can exceed Linux's exec limit before the next step's shell starts.
module.exports = async function writeChanges (github, context, file) {
  const { base, head } = context.payload.pull_request
  const changes = await github.paginate(
    'GET /repos/{owner}/{repo}/dependency-graph/compare/{basehead}',
    { ...context.repo, basehead: base.sha + '...' + head.sha, per_page: 100 },
    ({ data, headers }) => {
      if (headers['x-github-dependency-graph-snapshot-warnings']) {
        console.warn('::warning::GitHub reported snapshot warnings for the dependency comparison.')
      }
      if (!Array.isArray(data) || data.some(row =>
        !row || !['added', 'removed'].includes(row.change_type) || typeof row.name !== 'string'
      )) throw new Error('invalid dependency comparison page')
      return data
    }
  )
  fs.writeFileSync(file, JSON.stringify(changes), { flag: 'wx', mode: 0o600 })
}
