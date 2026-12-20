import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSecretAsync, signV4, clearSecretCache } from './secrets';

test('SigV4 matches the AWS published test vector', () => {
  const h = signV4({
    method: 'GET',
    url: new URL('https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08'),
    headers: { host: 'iam.amazonaws.com', 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body: '',
    region: 'us-east-1',
    service: 'iam',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    date: new Date('2015-08-30T12:36:00Z'),
  });
  assert.equal(
    h.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
  );
});

function server(handler: http.RequestListener): Promise<{ url: string; close: () => void }> {
  const s = http.createServer(handler);
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${(s.address() as any).port}`, close: () => s.close() })));
}

test('env: and file: references, with JSON field selection', async () => {
  clearSecretCache();
  assert.equal(await resolveSecretAsync('env:X', { X: 'abc' }), 'abc');
  assert.equal(await resolveSecretAsync('env:J#k', { J: '{"k":"v"}' }), 'v');
  const dir = mkdtempSync(join(tmpdir(), 'gcms-secret-'));
  writeFileSync(join(dir, 's'), 'from-file\n');
  assert.equal(await resolveSecretAsync(`file:${join(dir, 's')}`, {}), 'from-file');
  await assert.rejects(resolveSecretAsync('nope:x', {}), /Unsupported secret reference scheme/);
});

test('vault: reads KV v2 with the token and namespace headers', async () => {
  clearSecretCache();
  let seen: http.IncomingHttpHeaders = {};
  const v = await server((req, res) => {
    seen = req.headers;
    if (req.url !== '/v1/secret/data/sites/clinic') return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { data: { signing: 's3cr3t' }, metadata: {} } }));
  });
  try {
    const env = { VAULT_ADDR: v.url, VAULT_TOKEN: 'tok', VAULT_NAMESPACE: 'team' };
    assert.equal(await resolveSecretAsync('vault:secret/data/sites/clinic#signing', env), 's3cr3t');
    assert.equal(seen['x-vault-token'], 'tok');
    assert.equal(seen['x-vault-namespace'], 'team');
    await assert.rejects(resolveSecretAsync('vault:secret/data/missing#x', env), /HTTP 404/);
  } finally {
    v.close();
  }
});

test('aws-sm: calls GetSecretValue with a valid SigV4 signature', async () => {
  clearSecretCache();
  const env = { AWS_REGION: 'eu-west-1', AWS_ACCESS_KEY_ID: 'AKIDTEST', AWS_SECRET_ACCESS_KEY: 'secretkey', AWS_SESSION_TOKEN: 'sess' } as any;
  const aws = await server(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString();
    const d = String(req.headers['x-amz-date']);
    const date = new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(9, 11)}:${d.slice(11, 13)}:${d.slice(13, 15)}Z`);
    const expected = signV4({
      method: 'POST',
      url: new URL('/', `http://${req.headers.host}`),
      headers: { 'content-type': String(req.headers['content-type']), 'x-amz-target': String(req.headers['x-amz-target']), host: String(req.headers.host), 'x-amz-security-token': String(req.headers['x-amz-security-token']) },
      body,
      region: 'eu-west-1',
      service: 'secretsmanager',
      accessKeyId: 'AKIDTEST',
      secretAccessKey: 'secretkey',
      date,
    });
    if (req.headers.authorization !== expected.authorization || req.headers['x-amz-target'] !== 'secretsmanager.GetSecretValue') return void res.writeHead(403).end('{}');
    res.writeHead(200).end(JSON.stringify({ SecretString: JSON.stringify({ url: `db-for-${JSON.parse(body).SecretId}` }) }));
  });
  try {
    env.AWS_ENDPOINT_URL_SECRETS_MANAGER = aws.url;
    assert.equal(await resolveSecretAsync('aws-sm:prod/catalogue#url', env), 'db-for-prod/catalogue');
    await assert.rejects(resolveSecretAsync('aws-sm:other', { ...env, AWS_SECRET_ACCESS_KEY: 'wrong' }), /HTTP 403/);
  } finally {
    aws.close();
  }
});
