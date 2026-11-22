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
    label: `${m[1].toUpperCase()} ${m[2]} (${relative(process.cwd(), file)})`,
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
});
