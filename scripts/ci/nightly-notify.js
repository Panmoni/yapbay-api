// Failure notifier for .github/workflows/nightly.yml, run through
// actions/github-script. Reads this run's suite jobs and keeps ONE open
// tracking issue per suite and ref, so a flaky suite never buries another:
//   - suite failed, no open issue -> open one
//   - suite failed, issue open    -> comment on it (no duplicate per failure)
//   - suite passed, issue open    -> comment and close it, so the next
//                                    failure streak opens a fresh issue
// A job that timed out or was cancelled counts as failed. Skipped jobs and
// this notify job (still running, so no conclusion yet) are ignored.
// Issues are matched on a hidden body marker, so retitling one is safe.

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

async function reportSuite({ github, context, core, job, open, ref, runUrl, labelReady }) {
  const { owner, repo } = context.repo;
  const marker = `<!-- nightly-suite:${job.name}@${ref} -->`;
  const existing = open.find((issue) => (issue.body || '').includes(marker));

  if (job.conclusion === 'success') {
    if (!existing) {
      return labelReady;
    }
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: existing.number,
      body: `\`${job.name}\` passed on ${context.sha}. Closing. ${runUrl}`,
    });
    await github.rest.issues.update({
      owner,
      repo,
      issue_number: existing.number,
      state: 'closed',
      state_reason: 'completed',
    });
    core.info(`Closed recovered issue #${existing.number} (${job.name})`);
    return labelReady;
  }

  const failLine = `- **${job.name}** (${job.conclusion}): ${job.html_url}`;
  if (existing) {
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: existing.number,
      body: `Still failing on ${context.sha}. ${runUrl}\n\n${failLine}`,
    });
    core.info(`Commented on existing issue #${existing.number} (${job.name})`);
    return labelReady;
  }

  if (!labelReady) {
    await ensureLabel(github, owner, repo);
  }
  const created = await github.rest.issues.create({
    owner,
    repo,
    title: `[nightly] ${job.name} suite failing on ${ref}`,
    labels: [LABEL],
    body: [
      marker,
      `The scheduled \`${job.name}\` test suite failed on \`${ref}\`.`,
      '',
      `- **Workflow run**: ${runUrl}`,
      `- **Trigger**: ${context.eventName}`,
      `- **SHA**: ${context.sha}`,
      failLine,
      '',
      `Later failures comment here. The next passing \`${job.name}\` run on \`${ref}\` closes this issue.`,
    ].join('\n'),
  });
  core.info(`Opened issue #${created.data.number} (${job.name})`);
  return true;
}

module.exports = async function nightlyNotify({ github, context, core }) {
  const { owner, repo } = context.repo;
  const ref = context.ref.replace(/^refs\/(heads|tags)\//, '');
  const runUrl = `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`;

  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
    owner,
    repo,
    run_id: context.runId,
    filter: 'latest',
    per_page: 100,
  });
  const suites = jobs.filter((job) => job.conclusion === 'success' || FAILED.has(job.conclusion));
  if (suites.length === 0) {
    core.info('No finished suite jobs in this run; nothing to report.');
    return;
  }

  const open = await github.paginate(github.rest.issues.listForRepo, {
    owner,
    repo,
    state: 'open',
    labels: LABEL,
    per_page: 100,
  });

  let labelReady = false;
  for (const job of suites) {
    labelReady = await reportSuite({ github, context, core, job, open, ref, runUrl, labelReady });
  }
};
