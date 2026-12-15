const fs = require('node:fs')
const path = require('node:path')

const marker = '<!-- license-compliance-summary -->'

module.exports = async function updateComment (github, context, dir, compared, customToken = false) {
  const { number, head } = context.payload.pull_request
  const file = path.join(dir, 'comment.md')
  // A blocking policy decision still writes a report. A failed comparison or
  // a classifier that never produced a report must replace any old clean result.
  let report = compared && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  if (!report.startsWith(marker)) {
    report = marker + '\n## License compliance — findings unavailable\n\n' +
      (compared ? 'Classification did not produce a report.' : 'The dependency comparison failed.')
  }
  const notice = path.join(dir, 'notice.md')
  const prefix = marker + '\nPR head: `' + head.sha + '`\n'
  const result = report.slice(marker.length)
  let body = prefix + result + (fs.existsSync(notice) ? '\n' + fs.readFileSync(notice, 'utf8') : '')
  // Keep the verdict and counts even when the findings or NOTICE list would
  // exceed GitHub's comment limit. Never truncate inside a dependency row.
  if (Buffer.byteLength(body) > 60000) {
    const { owner, repo } = context.repo
    const run = context.serverUrl + '/' + owner + '/' + repo + '/actions/runs/' + context.runId
    const summary = result.split('\n|', 1)[0].trim().slice(0, 2000)
    body = prefix + '\n' + summary + '\n\nReport shortened. [View the job summary](' + run + ').'
  }
  const issue = { ...context.repo, issue_number: number }
  const author = customToken
    ? (await github.graphql('query { viewer { login } }')).viewer.login
    : 'github-actions[bot]'
  if (!author) throw new Error('Cannot determine the license comment author')
  const comments = await github.paginate(github.rest.issues.listComments, { ...issue, per_page: 100 })
  const existing = comments.find(c => c.user?.login === author && c.body?.startsWith(marker))
  const { data } = await github.rest.pulls.get({ ...context.repo, pull_number: number })
  if (data.head.sha !== head.sha) return
  if (existing) {
    await github.rest.issues.updateComment({ ...context.repo, comment_id: existing.id, body })
  } else {
    await github.rest.issues.createComment({ ...issue, body })
  }
}
