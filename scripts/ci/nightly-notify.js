// Failure notifier for .github/workflows/nightly.yml, run through
// actions/github-script. Keeps ONE open tracking issue per ref:
//   - failure, no open issue  -> open one listing the failed suites
//   - failure, issue open     -> comment on it (no duplicate per failure)
//   - success, issue open     -> comment and close it, so the next failure
//                                streak opens a fresh issue
// Anything else (cancelled, skipped) leaves the issue alone.

const LABEL = 'nightly-failure';
const FAILED = new Set(['failure', 'timed_out', 'cancelled']);

async function ensureLabel(github, owner, repo) {
  try {
    await github.rest.issues.createLabel({
      owner,
      repo,
      name: LABEL,
      color: 'b60205',
      description: 'Scheduled full test suite failure',
    });
  } catch (e) {
    if (e.status !== 422) {
      throw e; // 422 = label already exists
    }
  }
}

async function failedSuites(github, owner, repo, runId) {
  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
    owner,
    repo,
    run_id: runId,
    filter: 'latest',
    per_page: 100,
  });
  return jobs.filter((job) => FAILED.has(job.conclusion));
}

module.exports = async function nightlyNotify({ github, context, core, outcome }) {
  if (outcome !== 'success' && outcome !== 'failure') {
    core.info(`Suites result is "${outcome}"; nothing to report.`);
    return;
  }

  const { owner, repo } = context.repo;
  const ref = context.ref.replace(/^refs\/heads\//, '');
  const title = `[nightly] Full test suites failing on ${ref}`;
  const runUrl = `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`;

  const open = await github.paginate(github.rest.issues.listForRepo, {
    owner,
    repo,
    state: 'open',
    labels: LABEL,
    per_page: 100,
  });
  const existing = open.find((issue) => issue.title === title);

  if (outcome === 'success') {
    if (!existing) {
      core.info('Suites passed and no tracking issue is open.');
      return;
    }
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: existing.number,
      body: `Nightly suites passed on ${context.sha}. Closing. ${runUrl}`,
    });
    await github.rest.issues.update({
      owner,
      repo,
      issue_number: existing.number,
      state: 'closed',
      state_reason: 'completed',
    });
    core.info(`Closed recovered issue #${existing.number}`);
    return;
  }

  const failed = await failedSuites(github, owner, repo, context.runId);
  const suiteLines = failed.length
    ? failed.map((job) => `- **${job.name}** (${job.conclusion}): ${job.html_url}`)
    : ['- (no failed job found; see the run)'];

  if (existing) {
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: existing.number,
      body: [`Still failing on ${context.sha}. ${runUrl}`, '', ...suiteLines].join('\n'),
    });
    core.info(`Commented on existing issue #${existing.number}`);
    return;
  }

  await ensureLabel(github, owner, repo);
  const created = await github.rest.issues.create({
    owner,
    repo,
    title,
    labels: [LABEL],
    body: [
      `The scheduled full test suites failed on \`${ref}\`.`,
      '',
      `- **Workflow run**: ${runUrl}`,
      `- **Trigger**: ${context.eventName}`,
      `- **SHA**: ${context.sha}`,
      '',
      '### Failed suites',
      ...suiteLines,
      '',
      'Later failures comment here. The next passing nightly closes this issue.',
    ].join('\n'),
  });
  core.info(`Opened issue #${created.data.number}`);
};
