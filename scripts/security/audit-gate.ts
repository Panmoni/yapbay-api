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
 * Exit codes: 0 pass, 1 blocking advisories or expired entries, 2 the gate
 * could not run (bad allowlist, unparseable audit output).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical'] as const;
type Severity = (typeof SEVERITIES)[number];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: string): boolean {
  if (!ISO_DATE.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const allowlistSchema = z.object({
  entries: z
    .array(
      z.object({
        id: z.string().trim().min(1),
        reason: z.string().trim().min(1),
        expires: z.string().refine(isCalendarDate, 'expires must be a real YYYY-MM-DD date'),
      }),
    )
    .superRefine((entries, ctx) => {
      const seen = new Set<string>();
      for (const entry of entries) {
        if (seen.has(entry.id)) {
          ctx.addIssue({ code: 'custom', message: `duplicate allowlist id ${entry.id}` });
        }
        seen.add(entry.id);
      }
    }),
});

export type AllowlistEntry = z.infer<typeof allowlistSchema>['entries'][number];

export interface AuditAdvisory {
  github_advisory_id?: string;
  id?: number;
  module_name?: string;
  severity?: string;
  title?: string;
}

export interface AuditReport {
  advisories?: Record<string, AuditAdvisory>;
}

export interface Finding {
  id: string;
  module: string;
  severity: string;
  title: string;
}

export interface GateResult {
  /** Advisories at/above the threshold covered by a valid entry. */
  allowed: Array<Finding & { entry: AllowlistEntry }>;
  /** Advisories at/above the threshold with no valid allowlist entry. */
  blocking: Finding[];
  /** Allowlist entries past their expiry date. */
  expired: AllowlistEntry[];
  pass: boolean;
  /** Valid entries that matched no reported advisory (candidates for removal). */
  unused: AllowlistEntry[];
}

export function parseAllowlist(raw: unknown): AllowlistEntry[] {
  return allowlistSchema.parse(raw).entries;
}

/** Unknown severities rank as critical so they can never slip under the bar. */
function rank(severity: string): number {
  const index = SEVERITIES.indexOf(severity as Severity);
  return index === -1 ? SEVERITIES.length : index;
}

export function evaluateAudit(
  report: AuditReport,
  allowlist: AllowlistEntry[],
  options: { threshold: Severity; today: string },
): GateResult {
  const byId = new Map(allowlist.map((entry) => [entry.id, entry]));
  const expired = allowlist.filter((entry) => entry.expires < options.today);
  const expiredIds = new Set(expired.map((entry) => entry.id));
  const matched = new Set<string>();

  const blocking: Finding[] = [];
  const allowed: GateResult['allowed'] = [];
  const seen = new Set<string>();

  for (const [key, advisory] of Object.entries(report.advisories ?? {})) {
    const finding: Finding = {
      id: advisory.github_advisory_id ?? String(advisory.id ?? key),
      severity: advisory.severity ?? 'unknown',
      module: advisory.module_name ?? 'unknown',
      title: advisory.title ?? '',
    };
    if (seen.has(finding.id)) {
      continue;
    }
    seen.add(finding.id);

    const entry = byId.get(finding.id);
    if (entry) {
      matched.add(entry.id);
    }
    if (rank(finding.severity) < rank(options.threshold)) {
      continue;
    }

    if (entry && !expiredIds.has(entry.id)) {
      allowed.push({ ...finding, entry });
    } else {
      blocking.push(finding);
    }
  }

  const unused = allowlist.filter((entry) => !(matched.has(entry.id) || expiredIds.has(entry.id)));

  return {
    pass: blocking.length === 0 && expired.length === 0,
    blocking,
    allowed,
    expired,
    unused,
  };
}

function parseArgs(argv: string[]): { threshold: Severity; allowlistPath: string } {
  let threshold: Severity = 'moderate';
  let allowlistPath = path.join(__dirname, 'audit-allowlist.json');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === '--audit-level' && value !== undefined) {
      if (!SEVERITIES.includes(value as Severity)) {
        throw new Error(`--audit-level must be one of ${SEVERITIES.join(', ')}`);
      }
      threshold = value as Severity;
      i++;
    } else if (arg === '--allowlist' && value !== undefined) {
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

  // npm retired the quick-audit endpoint in 2026 (HTTP 410) and some pnpm
  // releases still call it. That is an outage, not a finding: keep the
  // existing CI policy of warning and passing rather than blocking every PR.
  if (output.includes('ERR_PNPM_AUDIT_BAD_RESPONSE')) {
    console.log('::warning::pnpm audit endpoint unreachable (ERR_PNPM_AUDIT_BAD_RESPONSE).');
    console.log('This is not a vulnerability finding. Skipping until pnpm upgrades.');
    return 0;
  }

  let report: AuditReport;
  try {
    report = JSON.parse(audit.stdout);
  } catch {
    console.error('audit-gate: could not parse `pnpm audit --json` output:');
    console.error(output.slice(0, 4000));
    return 2;
  }

  const today = new Date().toISOString().slice(0, 10);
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
