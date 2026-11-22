# Security Policy

yapbay-api records funds held in on-chain escrow. We take reports seriously and thank anyone
who reports a vulnerability responsibly.

## Supported versions

Only the latest release on the `main` branch receives security fixes.

| Version | Supported |
|---|---|
| `main` (latest 0.2.x) | Yes |
| Anything older | No |

## Reporting a vulnerability

Report it privately through GitHub's private vulnerability reporting:
<https://github.com/Panmoni/yapbay-api/security/advisories/new>

Please do **not** open a public issue, pull request or discussion for a security problem.

Include what you can of:

- the affected endpoint, file or component;
- steps to reproduce, or a proof of concept;
- the impact you expect — for example, funds at risk, data exposure or authentication bypass.

Test only against your own local deployment or Solana devnet. Never test against production,
other users' accounts or mainnet funds.

## What happens next

- We acknowledge the report within 3 business days.
- We send an assessment and an expected fix timeline within 10 business days.
- We tell you when the fix ships, and credit you in the advisory unless you prefer otherwise.
