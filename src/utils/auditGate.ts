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
        const key = entry.id.toLowerCase();
        if (seen.has(key)) {
          ctx.addIssue({ code: 'custom', message: `duplicate allowlist id ${entry.id}` });
        }
        seen.add(key);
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

/** GHSA ids are case-insensitive; pnpm prints them with lowercase suffixes. */
function normalizeId(id: string): string {
  return id.toLowerCase();
}

/**
 * pnpm reports one advisory per affected package, so a GHSA can appear more
 * than once. Merge copies by id, keep the highest severity and list every
 * affected module, so no copy can hide behind a lower-severity one.
 */
function mergeFindings(report: AuditReport): Finding[] {
  const byId = new Map<string, Finding>();
  for (const [key, advisory] of Object.entries(report.advisories ?? {})) {
    const id = advisory.github_advisory_id ?? String(advisory.id ?? key);
    const severity = advisory.severity ?? 'unknown';
    const module = advisory.module_name ?? 'unknown';
    const existing = byId.get(normalizeId(id));
    if (!existing) {
      byId.set(normalizeId(id), { id, severity, module, title: advisory.title ?? '' });
      continue;
    }
    if (rank(severity) > rank(existing.severity)) {
      existing.severity = severity;
    }
    if (!existing.module.split(', ').includes(module)) {
      existing.module = `${existing.module}, ${module}`;
    }
  }
  return [...byId.values()];
}

/**
 * Validates `pnpm audit --json` output. Fails closed: an error payload, a
 * missing advisories object, or a non-zero exit with no advisories means the
 * audit did not run, which must never read as a clean pass.
 */
export function parseAuditReport(raw: unknown, exitCode: number | null): AuditReport {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('pnpm audit output is not a JSON object');
  }
  const record = raw as Record<string, unknown>;
  if ('error' in record) {
    throw new Error(`pnpm audit returned an error: ${JSON.stringify(record.error)}`);
  }
  const advisories = record.advisories;
  if (typeof advisories !== 'object' || advisories === null || Array.isArray(advisories)) {
    throw new Error('pnpm audit output has no advisories object');
  }
  if (exitCode !== 0 && Object.keys(advisories).length === 0) {
    throw new Error(`pnpm audit exited ${exitCode} but reported no advisories`);
  }
  return { advisories: advisories as Record<string, AuditAdvisory> };
}

/**
 * True only for the retired npm quick-audit endpoint (HTTP 410). Any other
 * bad response (500, 503, auth) is an outage the gate must not pass through.
 */
export function isRetiredAuditEndpoint(output: string): boolean {
  return output.includes('ERR_PNPM_AUDIT_BAD_RESPONSE') && /responded with 410\b/.test(output);
}

export function evaluateAudit(
  report: AuditReport,
  allowlist: AllowlistEntry[],
  options: { threshold: Severity; today: string },
): GateResult {
  const byId = new Map(allowlist.map((entry) => [normalizeId(entry.id), entry]));
  const expired = allowlist.filter((entry) => entry.expires < options.today);
  const expiredIds = new Set(expired.map((entry) => entry.id));
  const matched = new Set<string>();
  const blocking: Finding[] = [];
  const allowed: GateResult['allowed'] = [];

  for (const finding of mergeFindings(report)) {
    const entry = byId.get(normalizeId(finding.id));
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
