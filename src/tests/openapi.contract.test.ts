// Contract tests: every router handler in src/routes/ must have a matching
// path registration in the OpenAPI spec, and every OpenAPI operation must be
// listed in docs/api-ref.md. Keeps Swagger UI and the written reference
// honest without waiting for a QA sweep.
//
// Run via `pnpm test:contract` — no DB needed, no network calls, pure
// source scan. Runs in ~300 ms.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'chai';
import { generateOpenApiDocument } from '../openapi';
import { ERROR_CODES } from '../utils/appError';

const ROUTES_DIR = join(__dirname, '..', 'routes');
const SRC_DIR = join(__dirname, '..');

// Every non-test .ts file under src/ (unlike walkTs, nothing is skipped).
function walkSrc(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== 'tests') {
        walkSrc(full, acc);
      }
    } else if (entry.endsWith('.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

// Route files we don't expect to see in OpenAPI: middleware.ts /
// businessValidation.ts aren't handlers. index.ts files are scanned: most
// only mount sub-routers and yield no routes, but health/index.ts defines
// handlers.
const SKIP_FILENAMES = new Set(['middleware.ts', 'businessValidation.ts']);

// Paths handled by the existing authRouter `/admin/*` prefix but declared
// as bare `/login` inside the router (mounted at `/admin` in auth/index).
// The registrar uses the effective path; the source grep sees the raw.
const SOURCE_TO_SPEC_REWRITES: [RegExp, string][] = [[/^\/login$/, '/admin/login']];

function walkTs(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const s = statSync(full);
    if (s.isDirectory()) {
      walkTs(full, acc);
    } else if (entry.endsWith('.ts') && !SKIP_FILENAMES.has(entry)) {
      acc.push(full);
    }
  }
  return acc;
}

interface SourceRoute {
  file: string;
  method: string;
  path: string;
}

function extractRoutes(file: string): SourceRoute[] {
  const content = readFileSync(file, 'utf8');
  const re = /router\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/g;
  const found: SourceRoute[] = [];
  let match = re.exec(content);
  while (match !== null) {
    const [, method, path] = match;
    if (!(method && path)) {
      throw new Error(`route regex matched without capture groups in ${file}: ${match[0]}`);
    }
    found.push({ method: method.toLowerCase(), path, file });
    match = re.exec(content);
  }
  return found;
}

// Convert an Express-style path ("/admin/deadline-stats/:id") to an OpenAPI
// path ("/admin/deadline-stats/{id}") so we can match across the two.
function normalize(expressPath: string): string {
  return expressPath.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
}

// Router files are mounted with a prefix; we can't know the full URL from
// the leaf file alone. The map below mirrors src/routes/index.ts so the
// contract test compares the right path. Keep in sync when routes move.
const ROUTER_PREFIX: Record<string, string> = {
  'src/routes/public.ts': '',
  'src/routes/health/index.ts': '/health',
  'src/routes/auth/admin.ts': '/admin',
  'src/routes/admin/trades.ts': '/admin/trades',
  'src/routes/admin/escrows.ts': '/admin/escrows',
  'src/routes/admin/deadlines.ts': '/admin/deadline-stats',
  'src/routes/accounts/crud.ts': '/accounts',
  'src/routes/offers/public.ts': '/offers',
  'src/routes/offers/crud.ts': '/offers',
  'src/routes/trades/crud.ts': '/trades',
  'src/routes/escrows/operations.ts': '/escrows',
  'src/routes/escrows/blockchain.ts': '/escrows',
  'src/routes/transactions/record.ts': '/transactions',
  'src/routes/transactions/lookup.ts': '/transactions',
};

// Route files deliberately excluded from OpenAPI coverage (e.g. internal
// scaffolding, not user-facing). Add here with a comment explaining why.
const UNMAPPED_ALLOWED = new Set<string>([
  // (none currently)
]);

function effectivePath(file: string, rawPath: string): string | null {
  const rel = file.split(`${process.cwd()}/`).pop() ?? file;
  if (UNMAPPED_ALLOWED.has(rel)) {
    return null;
  }
  const prefix = ROUTER_PREFIX[rel];
  if (prefix === undefined) {
    // A new route file landed without being added to ROUTER_PREFIX. The
    // contract test is meaningless if we silently skip — every route must
    // either be mapped (so its OpenAPI registration is verified) or
    // explicitly allow-listed above with a justification.
    throw new Error(
      `unmapped route file: ${rel}. Add it to ROUTER_PREFIX in this test, or to UNMAPPED_ALLOWED with a comment.`,
    );
  }
  let combined = `${prefix}${rawPath === '/' ? '' : rawPath}`.replace(/\/+/g, '/');
  if (combined === '') {
    combined = '/';
  }
  combined = normalize(combined);
  for (const [pattern, replacement] of SOURCE_TO_SPEC_REWRITES) {
    if (pattern.test(combined)) {
      combined = combined.replace(pattern, replacement);
    }
  }
  return combined;
}

describe('OpenAPI contract', () => {
  const doc = generateOpenApiDocument();
  const registeredPaths = new Set<string>();
  for (const [path, methods] of Object.entries(doc.paths ?? {})) {
    for (const method of Object.keys(methods as object)) {
      registeredPaths.add(`${method.toLowerCase()} ${path}`);
    }
  }

  const files = walkTs(ROUTES_DIR);
  const sourceRoutes: SourceRoute[] = [];
  for (const f of files) {
    sourceRoutes.push(...extractRoutes(f));
  }

  it('every router handler in src/routes has a registered OpenAPI path', () => {
    const missing: string[] = [];
    for (const r of sourceRoutes) {
      const eff = effectivePath(r.file, r.path);
      if (eff === null) {
        continue;
      }
      const key = `${r.method} ${eff}`;
      if (!registeredPaths.has(key)) {
        missing.push(`${key}   (from ${r.file})`);
      }
    }
    if (missing.length > 0) {
      expect.fail(
        `Missing OpenAPI registrations (${missing.length}):\n  - ${missing.join('\n  - ')}`,
      );
    }
  });

  it('scans the handlers in src/routes/health/index.ts', () => {
    const health = sourceRoutes
      .filter((r) => r.file.endsWith(join('routes', 'health', 'index.ts')))
      .map((r) => `${r.method} ${effectivePath(r.file, r.path)}`)
      .sort();
    expect(health).to.deep.equal(['get /health', 'get /health/live', 'get /health/ready']);
  });

  it('documents each health route with its runtime response schema', () => {
    const paths = doc.paths as Record<
      string,
      { get: { responses: Record<string, { content: Record<string, { schema: unknown }> }> } }
    >;
    const schemaRef = (path: string, status: string) =>
      paths[path]?.get.responses[status]?.content['application/json']?.schema;
    expect(schemaRef('/health', '200')).to.deep.equal({
      $ref: '#/components/schemas/HealthResponse',
    });
    expect(schemaRef('/health/ready', '200')).to.deep.equal({
      $ref: '#/components/schemas/HealthReadyResponse',
    });
    const schemas = doc.components?.schemas as Record<string, { required?: string[] }>;
    expect(schemas.HealthResponse?.required).to.include.members(['database', 'networks']);
    expect(schemas.HealthReadyResponse?.required).to.include.members(['checks', 'status']);
  });

  it('documents both escrow record bodies the server validates', () => {
    const schemas = doc.components?.schemas as Record<
      string,
      { anyOf?: unknown[]; required?: string[] }
    >;
    expect(schemas.EscrowRecordRequest?.anyOf).to.deep.equal([
      { $ref: '#/components/schemas/EvmEscrowRecordRequest' },
      { $ref: '#/components/schemas/SolanaEscrowRecordRequest' },
    ]);
    expect(schemas.EvmEscrowRecordRequest?.required).to.include.members([
      'trade_id',
      'escrow_id',
      'transaction_hash',
    ]);
    expect(schemas.SolanaEscrowRecordRequest?.required).to.include.members([
      'trade_id',
      'escrow_id',
      'signature',
      'program_id',
      'escrow_pda',
      'escrow_token_account',
      'trade_onchain_id',
    ]);
    const body = (
      doc.paths as Record<
        string,
        { post: { requestBody: { content: Record<string, { schema: unknown }> } } }
      >
    )['/escrows/record']?.post.requestBody.content['application/json']?.schema;
    expect(body).to.deep.equal({ $ref: '#/components/schemas/EscrowRecordRequest' });
  });

  it('the ErrorResponse schema enumerates every ErrorCode', () => {
    const schemas = doc.components?.schemas as Record<string, Record<string, unknown>>;
    expect(schemas.ErrorCode?.enum).to.deep.equal([...ERROR_CODES]);
    const errorProps = (
      schemas.ErrorResponse?.properties as Record<string, { properties: Record<string, unknown> }>
    ).error?.properties;
    expect(errorProps?.code).to.deep.equal({ $ref: '#/components/schemas/ErrorCode' });
  });

  it('no source file sends a legacy `{ error: <string> }` body', () => {
    // Every error goes through AppError / sendAppError so it carries a code.
    // Matches `error: 'text'`, `error: someVar`, and the `{ error }` shorthand.
    const legacy = /\.json\(\s*\{\s*(success:\s*false,\s*)?error(:\s*[^{\s]|\s*[,}])/;
    // express-rate-limit `message: { error: ... }` bodies bypass `.json(`.
    const limiterBody = /message:\s*\{\s*error\b/;
    const offenders = walkSrc(SRC_DIR).filter((f) => {
      const src = readFileSync(f, 'utf8');
      return legacy.test(src) || limiterBody.test(src);
    });
    expect(offenders, 'files with legacy error bodies').to.deep.equal([]);
  });

  // docs/api-ref.md is the human-readable reference. Its endpoint index lists
  // each operation as "| METHOD | `/path` |" with Express-style `:param`s, so a
  // registered operation missing from the doc fails here.
  it('every OpenAPI operation is listed in docs/api-ref.md', () => {
    const apiRef = readFileSync(join(__dirname, '..', '..', 'docs', 'api-ref.md'), 'utf8');
    const missing: string[] = [];
    for (const [path, methods] of Object.entries(doc.paths ?? {})) {
      const expressPath = path.replace(/\{([a-zA-Z0-9_]+)\}/g, ':$1');
      for (const method of Object.keys(methods as object)) {
        const row = `| ${method.toUpperCase()} | \`${expressPath}\` |`;
        if (!apiRef.includes(row)) {
          missing.push(`${method.toUpperCase()} ${expressPath}`);
        }
      }
    }
    if (missing.length > 0) {
      expect.fail(
        `Operations missing from the docs/api-ref.md endpoint index (${missing.length}):\n  - ${missing.join('\n  - ')}`,
      );
    }
  });
});
