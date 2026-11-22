/**
 * Pure logic for the dependency audit gate (scripts/security/audit-gate.ts):
 * the accepted-risk allowlist schema and the pass/fail evaluation of a
 * `pnpm audit --json` report. No I/O here, so it is unit-tested directly
 * (src/tests/auditGate.unit.test.ts).
 */
import { z } from 'zod';

export const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];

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
