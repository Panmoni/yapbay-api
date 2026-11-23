// Contract test: every router handler in src/routes/ runs both validate()
// (request params, query and body) and validateResponse() (2xx body).
// validate() defaults undeclared params/query/body to strict-empty, so its
// presence alone means all three inputs are checked.
//
// Pure source scan: no DB, no network.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect } from 'chai';

const ROUTES_DIR = join(__dirname, '..', 'routes');

function walkTs(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkTs(full, acc);
    } else if (entry.endsWith('.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

const ROUTE_START = /router\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/g;

interface RouteBlock {
  label: string;
  source: string;
}

// Each block runs from one route registration to the next (or end of file),
// which covers that route's whole middleware chain.
function routeBlocks(file: string): RouteBlock[] {
  const content = readFileSync(file, 'utf8');
  const starts = [...content.matchAll(ROUTE_START)];
  return starts.map((m, i) => ({
    label: `${m[1]?.toUpperCase()} ${m[2]} (${relative(process.cwd(), file)})`,
    source: content.slice(m.index, starts[i + 1]?.index ?? content.length),
  }));
}

describe('Route validation contract', () => {
  const blocks = walkTs(ROUTES_DIR).flatMap(routeBlocks);

  it('finds the route handlers', () => {
    expect(blocks.length).to.be.greaterThan(20);
  });

  it('uses only registration forms this scan can see', () => {
    // router.route(), router.all() and a non-literal path would slip past
    // ROUTE_START, so a route registered that way fails here instead.
    const unscannable = /router\.(route|all)\(|router\.(get|post|put|patch|delete)\(\s*[^'"`\s]/;
    const offenders = walkTs(ROUTES_DIR)
      .filter((f) => unscannable.test(readFileSync(f, 'utf8')))
      .map((f) => relative(process.cwd(), f));
    expect(offenders, 'route files with unscannable registrations').to.deep.equal([]);
  });

  it('every route validates its request with validate()', () => {
    const missing = blocks.filter((b) => !/\bvalidate\(/.test(b.source)).map((b) => b.label);
    expect(missing, 'routes without validate()').to.deep.equal([]);
  });

  it('every route validates its response with validateResponse()', () => {
    const missing = blocks
      .filter((b) => !/\bvalidateResponse\(/.test(b.source))
      .map((b) => b.label);
    expect(missing, 'routes without validateResponse()').to.deep.equal([]);
  });

  // Every admin write records an admin_audit_log entry in the same
  // transaction (src/services/adminAudit.ts). Admin routes live under
  // src/routes/admin/ (mounted behind requireAdmin) and src/routes/auth/admin.ts.
  describe('admin audit', () => {
    const ADMIN_FILE = /^(GET|POST|PUT|PATCH|DELETE) \S+ \(src\/routes\/(admin\/|auth\/admin\.ts)/;
    // GET routes are taken as read-only and are not checked.
    // Admin writes that change no database row.
    const EXEMPT = new Set([
      'POST /login (src/routes/auth/admin.ts)', // checks credentials, signs a JWT
    ]);
    const adminWrites = blocks.filter(
      (b) => ADMIN_FILE.test(b.label) && !b.label.startsWith('GET '),
    );

    it('every admin write route runs inside runAdminWrite()', () => {
      const missing = adminWrites
        .filter((b) => !(EXEMPT.has(b.label) || /\brunAdminWrite\(/.test(b.source)))
        .map((b) => b.label);
      expect(missing, 'admin write routes without runAdminWrite()').to.deep.equal([]);
    });

    it('scans the admin routers', () => {
      expect(
        blocks.some((b) => b.label.includes('(src/routes/admin/')),
        'no route found under src/routes/admin/',
      ).to.equal(true);
    });

    // All of src/ except the tests and the middleware that defines requireAdmin.
    const SRC_DIR = join(__dirname, '..');
    const appFiles = walkTs(SRC_DIR).filter(
      (f) => !(f.startsWith(join(SRC_DIR, 'tests')) || f.startsWith(join(SRC_DIR, 'middleware'))),
    );

    it('mounts requireAdmin only on /admin, so every admin route is scanned', () => {
      const uses = appFiles.flatMap((f) =>
        readFileSync(f, 'utf8')
          .split('\n')
          .filter((line) => /\brequireAdmin\b/.test(line) && !/^\s*import\b/.test(line))
          .map((line) => `${relative(process.cwd(), f)}: ${line.trim()}`),
      );
      expect(uses).to.deep.equal([
        "src/routes/index.ts: router.use('/admin', requireAdmin, adminRouter);",
      ]);
    });

    it('writes admin_audit_log only from runAdminWrite', () => {
      const writers = appFiles
        .filter((f) => /INSERT\s+INTO\s+admin_audit_log/i.test(readFileSync(f, 'utf8')))
        .map((f) => relative(process.cwd(), f));
      expect(writers).to.deep.equal(['src/services/adminAudit.ts']);
    });

    it('requires an Idempotency-Key on admin writes', () => {
      const index = readFileSync(join(ROUTES_DIR, 'admin', 'index.ts'), 'utf8');
      expect(index).to.match(/router\.use\(idempotency\(\{ required: true \}\)\)/);
    });

    it('every exemption names a route that still exists', () => {
      const labels = new Set(adminWrites.map((b) => b.label));
      expect(
        [...EXEMPT].filter((l) => !labels.has(l)),
        'stale exemptions',
      ).to.deep.equal([]);
    });
  });
});
