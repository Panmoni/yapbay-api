import { expect } from 'chai';
import {
  type AuditReport,
  evaluateAudit,
  isRetiredAuditEndpoint,
  parseAllowlist,
  parseAuditReport,
} from '../utils/auditGate';

const TODAY = '2026-11-22';

function report(
  ...advisories: Array<{ ghsa: string; severity: string; module?: string }>
): AuditReport {
  return {
    advisories: Object.fromEntries(
      advisories.map((a, i) => [
        String(1000 + i),
        {
          github_advisory_id: a.ghsa,
          severity: a.severity,
          module_name: a.module ?? 'pkg',
          title: `advisory ${a.ghsa}`,
        },
      ]),
    ),
  };
}

describe('audit-gate', () => {
  describe('evaluateAudit', () => {
    it('fails on an unlisted advisory at the threshold', () => {
      const result = evaluateAudit(
        report({ ghsa: 'GHSA-aaaa-bbbb-cccc', severity: 'moderate' }),
        [],
        { threshold: 'moderate', today: TODAY },
      );
      expect(result.pass).to.equal(false);
      expect(result.blocking.map((b) => b.id)).to.deep.equal(['GHSA-aaaa-bbbb-cccc']);
    });

    it('ignores an unlisted advisory below the threshold', () => {
      const result = evaluateAudit(report({ ghsa: 'GHSA-aaaa-bbbb-cccc', severity: 'low' }), [], {
        threshold: 'moderate',
        today: TODAY,
      });
      expect(result.pass).to.equal(true);
      expect(result.blocking).to.deep.equal([]);
    });

    it('passes when the advisory is on the allowlist and not expired', () => {
      const result = evaluateAudit(
        report({ ghsa: 'GHSA-aaaa-bbbb-cccc', severity: 'high' }),
        [{ id: 'GHSA-aaaa-bbbb-cccc', reason: 'no fix upstream', expires: '2026-12-31' }],
        { threshold: 'moderate', today: TODAY },
      );
      expect(result.pass).to.equal(true);
      expect(result.allowed.map((a) => a.id)).to.deep.equal(['GHSA-aaaa-bbbb-cccc']);
    });

    it('fails when an allowlist entry has expired, even if it still matches', () => {
      const result = evaluateAudit(
        report({ ghsa: 'GHSA-aaaa-bbbb-cccc', severity: 'high' }),
        [{ id: 'GHSA-aaaa-bbbb-cccc', reason: 'no fix upstream', expires: '2026-11-21' }],
        { threshold: 'moderate', today: TODAY },
      );
      expect(result.pass).to.equal(false);
      expect(result.expired.map((e) => e.id)).to.deep.equal(['GHSA-aaaa-bbbb-cccc']);
      expect(result.blocking.map((b) => b.id)).to.deep.equal(['GHSA-aaaa-bbbb-cccc']);
    });

    it('fails on an expired entry whose advisory is no longer reported', () => {
      const result = evaluateAudit(
        report(),
        [{ id: 'GHSA-aaaa-bbbb-cccc', reason: 'old', expires: '2026-01-01' }],
        { threshold: 'moderate', today: TODAY },
      );
      expect(result.pass).to.equal(false);
      expect(result.expired.map((e) => e.id)).to.deep.equal(['GHSA-aaaa-bbbb-cccc']);
    });

    it('treats the expiry date as the last valid day', () => {
      const result = evaluateAudit(
        report({ ghsa: 'GHSA-aaaa-bbbb-cccc', severity: 'critical' }),
        [{ id: 'GHSA-aaaa-bbbb-cccc', reason: 'no fix upstream', expires: TODAY }],
        { threshold: 'moderate', today: TODAY },
      );
      expect(result.pass).to.equal(true);
    });

    it('reports unused allowlist entries without failing', () => {
      const result = evaluateAudit(
        report(),
        [{ id: 'GHSA-aaaa-bbbb-cccc', reason: 'fixed now', expires: '2026-12-31' }],
        { threshold: 'moderate', today: TODAY },
      );
      expect(result.pass).to.equal(true);
      expect(result.unused.map((u) => u.id)).to.deep.equal(['GHSA-aaaa-bbbb-cccc']);
    });

    it('fails closed on an unknown severity', () => {
      const result = evaluateAudit(
        report({ ghsa: 'GHSA-aaaa-bbbb-cccc', severity: 'severe' }),
        [],
        { threshold: 'critical', today: TODAY },
      );
      expect(result.pass).to.equal(false);
    });
  });

  describe('parseAllowlist', () => {
    it('accepts a well-formed allowlist', () => {
      const entries = parseAllowlist({
        entries: [{ id: 'GHSA-aaaa-bbbb-cccc', reason: 'no fix upstream', expires: '2026-12-31' }],
      });
      expect(entries).to.have.length(1);
    });

    it('rejects an entry with no reason', () => {
      expect(() =>
        parseAllowlist({
          entries: [{ id: 'GHSA-aaaa-bbbb-cccc', reason: '', expires: '2026-12-31' }],
        }),
      ).to.throw();
    });

    it('rejects an entry with a malformed expiry date', () => {
      expect(() =>
        parseAllowlist({
          entries: [{ id: 'GHSA-aaaa-bbbb-cccc', reason: 'x', expires: '31/12/2026' }],
        }),
      ).to.throw();
    });

    it('rejects an impossible calendar date', () => {
      expect(() =>
        parseAllowlist({
          entries: [{ id: 'GHSA-aaaa-bbbb-cccc', reason: 'x', expires: '2026-02-30' }],
        }),
      ).to.throw();
    });

    it('rejects a duplicate advisory id', () => {
      const entry = { id: 'GHSA-aaaa-bbbb-cccc', reason: 'x', expires: '2026-12-31' };
      expect(() => parseAllowlist({ entries: [entry, entry] })).to.throw();
    });
  });

  describe('evaluateAudit, duplicates and ids', () => {
    it('keeps the highest severity when a GHSA is reported for several modules', () => {
      const result = evaluateAudit(
        report(
          { ghsa: 'GHSA-aaaa-bbbb-cccc', severity: 'low', module: 'a' },
          { ghsa: 'GHSA-aaaa-bbbb-cccc', severity: 'high', module: 'b' },
        ),
        [],
        { threshold: 'moderate', today: TODAY },
      );
      expect(result.pass).to.equal(false);
      expect(result.blocking).to.have.length(1);
      expect(result.blocking[0]?.severity).to.equal('high');
      expect(result.blocking[0]?.module).to.equal('a, b');
    });

    it('matches allowlist ids case-insensitively', () => {
      const result = evaluateAudit(
        report({ ghsa: 'GHSA-aaaa-bbbb-cccc', severity: 'high' }),
        [{ id: 'GHSA-AAAA-BBBB-CCCC', reason: 'no fix upstream', expires: '2026-12-31' }],
        { threshold: 'moderate', today: TODAY },
      );
      expect(result.pass).to.equal(true);
      expect(result.unused).to.deep.equal([]);
    });
  });

  describe('parseAuditReport', () => {
    it('accepts a report with advisories', () => {
      const parsed = parseAuditReport(report({ ghsa: 'GHSA-aaaa-bbbb-cccc', severity: 'low' }), 1);
      expect(Object.keys(parsed.advisories ?? {})).to.have.length(1);
    });

    it('accepts a clean report with exit 0', () => {
      expect(parseAuditReport({ advisories: {} }, 0).advisories).to.deep.equal({});
    });

    it('rejects an error payload', () => {
      expect(() => parseAuditReport({ error: { code: 'ERR_PNPM_FETCH_500' } }, 1)).to.throw();
    });

    it('rejects a report with no advisories object', () => {
      expect(() => parseAuditReport({ metadata: {} }, 0)).to.throw();
    });

    it('rejects a non-zero exit with no advisories', () => {
      expect(() => parseAuditReport({ advisories: {} }, 1)).to.throw();
    });
  });

  describe('isRetiredAuditEndpoint', () => {
    const prefix =
      'ERR_PNPM_AUDIT_BAD_RESPONSE The audit endpoint (at https://registry.npmjs.org/-/npm/v1/security/audits/quick) responded with';

    it('recognises the retired endpoint (HTTP 410)', () => {
      expect(isRetiredAuditEndpoint(`${prefix} 410: Gone`)).to.equal(true);
    });

    it('does not excuse other bad responses', () => {
      expect(isRetiredAuditEndpoint(`${prefix} 503: Service Unavailable`)).to.equal(false);
      expect(isRetiredAuditEndpoint('responded with 410')).to.equal(false);
    });
  });
});
