import { resolveSecretAsync } from '@gcms/connectors';
import { CmsClient } from './cms-client';

/**
 * Executes one controlled write-back: a single UPDATE of the owned columns of
 * one existing row, inside a transaction, guarded by compare-and-set on the
 * values both sides last agreed on. Never inserts or deletes.
 */
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const norm = (v: any): string | null => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v));

interface Target {
  engine: 'postgres' | 'mysql';
  secretRef: string;
  schemaName: string | null;
  relationName: string;
  idColumn: string;
  id: string;
}

type Outcome = { outcome: 'applied' } | { outcome: 'conflict'; current: Record<string, string | null> };

function permanentError(message: string) {
  return Object.assign(new Error(message), { permanent: true });
}

export async function applyWrite(target: Target, values: Record<string, string | null>, expected: Record<string, string | null>, env: NodeJS.ProcessEnv): Promise<Outcome> {
  const cols = Object.keys(values);
  const idents = [target.relationName, target.idColumn, ...cols];
  if (target.schemaName) idents.push(target.schemaName);
  for (const c of idents) {
    if (!IDENT.test(c)) throw permanentError(`Invalid identifier "${c}"`);
  }
  if (cols.includes(target.idColumn)) throw permanentError('The id column is never written');
  const url = await resolveSecretAsync(target.secretRef, env);
  if (!url) throw permanentError(`Write-back secret ${target.secretRef} is not set`);
  const differs = (current: Record<string, string | null>) => cols.some((c) => c in expected && current[c] !== expected[c]);

  if (target.engine === 'mysql') {
    const mysql = await import('mysql2/promise');
    const u = new URL(url);
    const conn = await mysql.createConnection({
      host: u.hostname,
      port: Number(u.port || 3306),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: u.pathname.slice(1),
      allowPublicKeyRetrieval: u.searchParams.get('allowPublicKeyRetrieval') === 'true',
      supportBigNumbers: true,
      bigNumberStrings: true,
    } as any);
    const q = (i: string) => '`' + i + '`';
    const rel = `${q(target.schemaName ?? u.pathname.slice(1))}.${q(target.relationName)}`;
    try {
      await conn.beginTransaction();
      const [rows]: any = await conn.query(`SELECT ${cols.map(q).join(', ')} FROM ${rel} WHERE ${q(target.idColumn)} = ? FOR UPDATE`, [target.id]);
      if (rows.length !== 1) {
        await conn.rollback();
        return { outcome: 'conflict', current: { _row: 'missing' } };
      }
      const current = Object.fromEntries(cols.map((c) => [c, norm(rows[0][c])]));
      if (differs(current)) {
        await conn.rollback();
        return { outcome: 'conflict', current };
      }
      const [res]: any = await conn.query(`UPDATE ${rel} SET ${cols.map((c) => `${q(c)} = ?`).join(', ')} WHERE ${q(target.idColumn)} = ?`, [...cols.map((c) => values[c]), target.id]);
      if (res.affectedRows !== 1) {
        await conn.rollback();
        return { outcome: 'conflict', current };
      }
      await conn.commit();
      return { outcome: 'applied' };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      await conn.end();
    }
  }

  const { Client } = await import('pg');
  const client = new Client({ connectionString: url, application_name: 'gcms-writeback', statement_timeout: 30_000 } as any);
  await client.connect();
  const q = (i: string) => `"${i}"`;
  const rel = `${q(target.schemaName ?? 'public')}.${q(target.relationName)}`;
  try {
    await client.query('BEGIN');
    const r = await client.query(`SELECT ${cols.map(q).join(', ')} FROM ${rel} WHERE ${q(target.idColumn)} = $1 FOR UPDATE`, [target.id]);
    if (r.rows.length !== 1) {
      await client.query('ROLLBACK');
      return { outcome: 'conflict', current: { _row: 'missing' } };
    }
    const current = Object.fromEntries(cols.map((c) => [c, norm(r.rows[0][c])]));
    if (differs(current)) {
      await client.query('ROLLBACK');
      return { outcome: 'conflict', current };
    }
    const sets = cols.map((c, i) => `${q(c)} = $${i + 1}`).join(', ');
    const u = await client.query(`UPDATE ${rel} SET ${sets} WHERE ${q(target.idColumn)} = $${cols.length + 1}`, [...cols.map((c) => values[c]), target.id]);
    if (u.rowCount !== 1) {
      await client.query('ROLLBACK');
      return { outcome: 'conflict', current };
    }
    await client.query('COMMIT');
    return { outcome: 'applied' };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

const PERMANENT_CODES = ['42501', '42703', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR', 'ER_BAD_FIELD_ERROR'];

export async function runWriteback(id: string, deps: { cms: CmsClient; env: NodeJS.ProcessEnv; log?: (m: string, meta?: Record<string, unknown>) => void }) {
  const log = deps.log ?? (() => {});
  const claim = await deps.cms.writebackClaim(id);
  if (claim.action !== 'run') return 'skip';
  try {
    const result = await applyWrite(claim.target, claim.values, claim.expected, deps.env);
    await deps.cms.writebackReport(id, claim.leaseToken, result);
    log('write-back finished', { id, outcome: result.outcome });
    return result.outcome;
  } catch (err: any) {
    // Permission and schema errors are permanent; connection problems are retried.
    const permanent = !!err?.permanent || PERMANENT_CODES.includes(err?.code);
    await deps.cms.writebackReport(id, claim.leaseToken, { outcome: 'failed', error: err?.message ?? String(err), transient: !permanent }).catch(() => {});
    log('write-back failed', { id, error: err?.message });
    return 'failed';
  }
}
