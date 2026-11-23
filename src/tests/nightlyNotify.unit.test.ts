import { expect } from 'chai';

interface Issue {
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
  outcome: string;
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

// In-memory stand-in for the slice of Octokit the notifier calls.
function fakeGithub(jobs: Job[]) {
  const issues: Issue[] = [];
  const comments: { body: string; issue_number: number }[] = [];
  const labels = new Set<string>();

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
        create: async (args: { labels: string[]; title: string }) => {
          const issue: Issue = {
            number: issues.length + 1,
            title: args.title,
            labels: args.labels,
            state: 'open',
          };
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
  return { github, issues, comments };
}

const failedJob: Job = {
  name: 'integration',
  conclusion: 'failure',
  html_url: 'https://github.com/Panmoni/yapbay-api/actions/runs/42/job/1',
};
const passedJob: Job = { name: 'full', conclusion: 'success', html_url: 'x' };

describe('nightly-notify', () => {
  it('opens exactly one issue across consecutive failures and comments on the repeats', async () => {
    const fake = fakeGithub([failedJob, passedJob]);

    await nightlyNotify({ github: fake.github, context, core, outcome: 'failure' });
    await nightlyNotify({ github: fake.github, context, core, outcome: 'failure' });
    await nightlyNotify({ github: fake.github, context, core, outcome: 'failure' });

    expect(fake.issues).to.have.length(1);
    expect(fake.issues[0].title).to.equal('[nightly] Full test suites failing on main');
    expect(fake.issues[0].labels).to.deep.equal(['nightly-failure']);
    expect(fake.comments).to.have.length(2);
    expect(fake.comments[0].body).to.contain('/actions/runs/42');
    expect(fake.comments[0].body).to.contain('**integration**');
    expect(fake.comments[0].body).not.to.contain('**full**');
  });

  it('closes the open issue on the next pass, so a new streak opens a new issue', async () => {
    const fake = fakeGithub([failedJob]);

    await nightlyNotify({ github: fake.github, context, core, outcome: 'failure' });
    await nightlyNotify({ github: fake.github, context, core, outcome: 'success' });
    expect(fake.issues[0].state).to.equal('closed');

    await nightlyNotify({ github: fake.github, context, core, outcome: 'failure' });
    expect(fake.issues).to.have.length(2);
    expect(fake.issues[1].state).to.equal('open');
  });

  it('keeps a separate issue per ref', async () => {
    const fake = fakeGithub([failedJob]);

    await nightlyNotify({ github: fake.github, context, core, outcome: 'failure' });
    await nightlyNotify({
      github: fake.github,
      context: { ...context, ref: 'refs/heads/test-nightly' },
      core,
      outcome: 'failure',
    });

    expect(fake.issues.map((i) => i.title)).to.deep.equal([
      '[nightly] Full test suites failing on main',
      '[nightly] Full test suites failing on test-nightly',
    ]);
  });

  it('does nothing on a pass with no open issue, or on a cancelled run', async () => {
    const fake = fakeGithub([failedJob]);

    await nightlyNotify({ github: fake.github, context, core, outcome: 'success' });
    await nightlyNotify({ github: fake.github, context, core, outcome: 'cancelled' });

    expect(fake.issues).to.have.length(0);
    expect(fake.comments).to.have.length(0);
  });
});
