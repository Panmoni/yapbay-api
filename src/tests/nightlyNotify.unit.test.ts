import { expect } from 'chai';

interface Issue {
  body: string;
  labels: string[];
  number: number;
  state: 'open' | 'closed';
  title: string;
}

interface Job {
  conclusion: string | null;
  html_url: string;
  name: string;
}

type Notify = (args: {
  context: typeof context;
  core: { info: (msg: string) => void };
  github: ReturnType<typeof fakeGithub>['github'];
}) => Promise<void>;

// The notifier is plain CommonJS so actions/github-script can require it.
const nightlyNotify: Notify = require('../../scripts/ci/nightly-notify.js');

const context = {
  eventName: 'schedule',
  ref: 'refs/heads/main',
  repo: { owner: 'Panmoni', repo: 'yapbay-api' },
  runId: 42,
  serverUrl: 'https://github.com',
  sha: 'abc123',
};

const core = { info: () => undefined };

const job = (name: string, conclusion: string | null): Job => ({
  name,
  conclusion,
  html_url: `https://github.com/Panmoni/yapbay-api/actions/runs/42/job/${name}`,
});

// The notify job itself is still running when it lists the run's jobs.
const notifyJob = job('notify', null);

// In-memory stand-in for the slice of Octokit the notifier calls. `setJobs`
// swaps the job list between calls, to simulate consecutive nightly runs.
function fakeGithub(existingLabels: string[] = []) {
  const issues: Issue[] = [];
  const comments: { body: string; issue_number: number }[] = [];
  const labels = new Set<string>(existingLabels);
  let jobs: Job[] = [];

  const listForRepo = (args: { labels: string; state: string }) =>
    issues.filter((i) => i.state === args.state && i.labels.includes(args.labels));
  const listJobsForWorkflowRun = () => jobs;

  const github = {
    paginate: async (fn: (args: never) => unknown, args: unknown) => fn(args as never),
    rest: {
      actions: { listJobsForWorkflowRun },
      issues: {
        listForRepo,
        createLabel: async ({ name }: { name: string }) => {
          if (labels.has(name)) {
            throw Object.assign(new Error('exists'), { status: 422 });
          }
          labels.add(name);
        },
        create: async (args: { body: string; labels: string[]; title: string }) => {
          const issue: Issue = { number: issues.length + 1, state: 'open', ...args };
          issues.push(issue);
          return { data: issue };
        },
        createComment: async (args: { body: string; issue_number: number }) => {
          comments.push(args);
        },
        update: async (args: { issue_number: number; state: 'closed' }) => {
          const issue = issues.find((i) => i.number === args.issue_number);
          if (issue) {
            issue.state = args.state;
          }
        },
      },
    },
  };
  const setJobs = (next: Job[]) => {
    jobs = [...next, notifyJob];
  };
  return { github, issues, comments, setJobs };
}

const run = (fake: ReturnType<typeof fakeGithub>, ctx = context) =>
  nightlyNotify({ github: fake.github, context: ctx, core });

describe('nightly-notify', () => {
  it('opens exactly one issue across consecutive failures and comments on the repeats', async () => {
    const fake = fakeGithub();
    fake.setJobs([job('unit-coverage', 'success'), job('integration', 'failure')]);

    await run(fake);
    await run(fake);
    await run(fake);

    expect(fake.issues).to.have.length(1);
    expect(fake.issues[0]?.title).to.equal('[nightly] integration suite failing on main');
    expect(fake.issues[0]?.labels).to.deep.equal(['nightly-failure']);
    expect(fake.issues[0]?.body).to.contain('/actions/runs/42');
    expect(fake.comments).to.have.length(2);
    expect(fake.comments[0]?.body).to.contain('**integration** (failure)');
  });

  it('keeps one issue per suite, so a flaky suite does not bury another', async () => {
    const fake = fakeGithub();
    fake.setJobs([job('integration', 'failure'), job('full', 'failure')]);
    await run(fake);

    fake.setJobs([job('integration', 'failure'), job('full', 'success')]);
    await run(fake);

    expect(fake.issues.map((i) => [i.title, i.state])).to.deep.equal([
      ['[nightly] integration suite failing on main', 'open'],
      ['[nightly] full suite failing on main', 'closed'],
    ]);
  });

  it('closes the open issue on the next pass, so a new streak opens a new issue', async () => {
    const fake = fakeGithub();
    fake.setJobs([job('integration', 'failure')]);
    await run(fake);

    fake.setJobs([job('integration', 'success')]);
    await run(fake);
    expect(fake.issues[0]?.state).to.equal('closed');

    fake.setJobs([job('integration', 'failure')]);
    await run(fake);
    expect(fake.issues).to.have.length(2);
    expect(fake.issues[1]?.state).to.equal('open');
  });

  it('finds the open issue by its body marker even after a retitle', async () => {
    const fake = fakeGithub();
    fake.setJobs([job('integration', 'failure')]);
    await run(fake);
    const issue = fake.issues[0];
    if (!issue) {
      throw new Error('expected the first run to open an issue');
    }
    issue.title = 'integration nightly broken (devnet RPC)';

    await run(fake);

    expect(fake.issues).to.have.length(1);
    expect(fake.comments).to.have.length(1);
  });

  it('keeps a separate issue per ref', async () => {
    const fake = fakeGithub();
    fake.setJobs([job('integration', 'failure')]);

    await run(fake);
    await run(fake, { ...context, ref: 'refs/heads/test-nightly' });

    expect(fake.issues.map((i) => i.title)).to.deep.equal([
      '[nightly] integration suite failing on main',
      '[nightly] integration suite failing on test-nightly',
    ]);
  });

  it('treats timed-out and cancelled jobs as failures', async () => {
    const fake = fakeGithub();
    fake.setJobs([job('full', 'timed_out'), job('integration', 'cancelled')]);

    await run(fake);

    expect(fake.issues.map((i) => i.title)).to.deep.equal([
      '[nightly] full suite failing on main',
      '[nightly] integration suite failing on main',
    ]);
    expect(fake.issues[0]?.body).to.contain('**full** (timed_out)');
  });

  it('opens the issue when the label already exists (422 from createLabel)', async () => {
    const fake = fakeGithub(['nightly-failure']);
    fake.setJobs([job('integration', 'failure')]);

    await run(fake);

    expect(fake.issues).to.have.length(1);
  });

  it('does nothing when every suite passes or was skipped', async () => {
    const fake = fakeGithub();
    fake.setJobs([job('unit-coverage', 'success'), job('full', 'skipped')]);

    await run(fake);

    expect(fake.issues).to.have.length(0);
    expect(fake.comments).to.have.length(0);
  });
});
