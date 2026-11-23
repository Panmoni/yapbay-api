/**
 * audit-gate — `pnpm audit` with an accepted-risk allowlist.
 *
 * Runs `pnpm audit --json` and fails when any advisory at or above the
 * threshold is not on the allowlist (scripts/security/audit-allowlist.json).
 * Every allowlist entry needs an advisory id, a reason and an expiry date;
 * an expired entry fails the gate whether or not its advisory still appears,
 * so accepted risk is re-examined instead of living forever.
 *
 * Usage: pnpm run audit:gate [--audit-level moderate] [--allowlist <path>]
 *
 * Logic lives in src/utils/auditGate.ts; this file is the CLI wrapper.
 *
 * Exit codes: 0 pass, 1 blocking advisories or expired entries, 2 the gate
 * could not run (bad allowlist, unparseable audit output).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  type AuditReport,
  evaluateAudit,
  isRetiredAuditEndpoint,
  parseAllowlist,
  parseAuditReport,
  SEVERITIES,
  type Severity,
} from '../../src/utils/auditGate';

function parseArgs(argv: string[]): { threshold: Severity; allowlistPath: string } {
  let threshold: Severity = 'moderate';
  let allowlistPath = path.join(__dirname, 'audit-allowlist.json');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if ((arg === '--audit-level' || arg === '--allowlist') && value === undefined) {
      throw new Error(`missing value for ${arg}`);
    }
    if (arg === '--audit-level') {
      if (!SEVERITIES.includes(value as Severity)) {
        throw new Error(`--audit-level must be one of ${SEVERITIES.join(', ')}`);
      }
      threshold = value as Severity;
      i++;
    } else if (arg === '--allowlist') {
      allowlistPath = path.resolve(value);
      i++;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { threshold, allowlistPath };
}

function main(): number {
  const { threshold, allowlistPath } = parseArgs(process.argv.slice(2));
  const allowlist = parseAllowlist(JSON.parse(readFileSync(allowlistPath, 'utf8')));

  const audit = spawnSync('pnpm', ['audit', '--json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${audit.stdout ?? ''}${audit.stderr ?? ''}`;

  const today = new Date().toISOString().slice(0, 10);

  // npm retired the quick-audit endpoint in 2026 (HTTP 410) and some pnpm
  // releases still call it. That one response is upstream rot, not a finding,
  // so it warns instead of blocking every PR. Expired allowlist entries still
  // fail. Any other bad response falls through and fails closed below.
  if (isRetiredAuditEndpoint(output)) {
    console.log('::warning::pnpm audit endpoint retired (HTTP 410); no advisories were checked.');
    const expiredOnly = evaluateAudit({ advisories: {} }, allowlist, { threshold, today });
    for (const e of expiredOnly.expired) {
      console.log(`EXPIRED  allowlist entry ${e.id} expired ${e.expires}: re-assess or remove it.`);
    }
    return expiredOnly.expired.length === 0 ? 0 : 1;
  }

  let report: AuditReport;
  try {
    // Tolerate any notice pnpm prints before the JSON body.
    const jsonStart = audit.stdout.indexOf('{');
    report = parseAuditReport(JSON.parse(audit.stdout.slice(jsonStart)), audit.status);
  } catch (error) {
    console.error(
      `audit-gate: pnpm audit did not produce a usable report (${error instanceof Error ? error.message : String(error)}):`,
    );
    console.error(output.slice(0, 4000));
    return 2;
  }

  const result = evaluateAudit(report, allowlist, { threshold, today });

  for (const a of result.allowed) {
    console.log(
      `ALLOWED  ${a.id} ${a.severity} ${a.module} (until ${a.entry.expires}): ${a.entry.reason}`,
    );
  }
  for (const u of result.unused) {
    console.log(`::warning::allowlist entry ${u.id} matches no current advisory; remove it.`);
  }
  for (const e of result.expired) {
    console.log(`EXPIRED  allowlist entry ${e.id} expired ${e.expires}: re-assess or remove it.`);
  }
  for (const b of result.blocking) {
    console.log(`BLOCKING ${b.id} ${b.severity} ${b.module}: ${b.title}`);
  }

  if (result.pass) {
    console.log(`audit-gate: pass (threshold ${threshold}, ${result.allowed.length} allowlisted).`);
    return 0;
  }
  console.log(
    `audit-gate: FAIL — ${result.blocking.length} blocking advisory(ies), ${result.expired.length} expired entry(ies).`,
  );
  console.log(
    'Fix by upgrading the parent package, pinning a patched transitive via pnpm.overrides, ' +
      'or, for an advisory with no fix, adding an entry to scripts/security/audit-allowlist.json.',
  );
  return 1;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`audit-gate: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
