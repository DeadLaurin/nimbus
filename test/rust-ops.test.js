import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { generateTotp } from './helpers/totp.js';

const rust = process.env.NIMBUS_TEST_BIN;
const binary = rust && path.resolve(rust);

test('Rust backups stream, verify, restore TOTP and encrypted files; ops routes match', {
  skip: !binary && 'set NIMBUS_TEST_BIN to the compiled Rust binary',
  timeout: 60000,
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nimbus-ops-'));
  const source = path.join(root, 'source');
  const restored = path.join(root, 'restored');
  const backupKey = crypto.randomBytes(32).toString('hex');
  let server;
  let base;
  let cookie = '';
  let ownerId = '';
  let totpSecret = '';
  let fileUrl = '';
  let expectedBytes = '';

  async function stop() {
    if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, 'exit', { signal: AbortSignal.timeout(6000) });
    server.kill('SIGTERM');
    await exited;
  }

  t.after(async () => {
    await stop();
    await rm(root, { force: true, recursive: true });
  });

  async function start(dataDir) {
    server = spawn(binary, ['serve', '--port', '0', '--data-dir', dataDir], {
      env: {
        ...process.env, HOST: '127.0.0.1', PUBLIC_URL: '', NIMBUS_SECRET: '',
        NIMBUS_SECURE_COOKIES: '0', NIMBUS_PUBLIC_UPLOADS: 'false',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const lines = createInterface({ input: server.stderr });
    try {
      const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) });
      const address = line.match(/listening on (127\.0\.0\.1:\d+)$/)?.[1];
      assert.ok(address, line);
      base = 'http://' + address;
    } finally {
      lines.close();
      server.stderr.resume();
    }
  }

  const request = (route, options = {}) => fetch(base + route, {
    redirect: 'manual', signal: AbortSignal.timeout(15000), ...options,
  });
  const json = async (route, options = {}) => {
    const response = await request(route, options);
    return { response, body: await response.json().catch(() => null) };
  };
  const post = (route, body, headers = {}) => request(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  function cli(args) {
    const result = spawnSync(binary, args, {
      env: { ...process.env, NIMBUS_BACKUP_KEY: backupKey },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    return JSON.parse(result.stdout);
  }

  await start(source);
  const setup = await post('/api/setup', {
    username: 'owner', password: 'owner-password-123', siteName: 'Ops Fixture',
  });
  assert.equal(setup.status, 201);
  ownerId = (await setup.json()).user.id;
  cookie = setup.headers.get('set-cookie').split(';')[0];

  const enroll = await post('/api/auth/2fa/setup', {}, { cookie });
  assert.equal(enroll.status, 200);
  totpSecret = (await enroll.json()).secret;
  const enabled = await post('/api/auth/2fa/enable', { code: generateTotp(totpSecret) }, { cookie });
  assert.equal(enabled.status, 200);

  expectedBytes = crypto.randomBytes(4096).toString('base64');
  const form = new FormData();
  form.append('file', new Blob([expectedBytes], { type: 'application/octet-stream' }), 'encrypted.bin');
  const upload = await request('/api/upload', {
    method: 'POST', headers: { cookie, 'x-nimbus-encrypt': 'true' }, body: form,
  });
  assert.equal(upload.status, 200, await upload.clone().text());
  const uploadedFile = (await upload.json()).files[0];
  fileUrl = uploadedFile.url;
  assert.ok(fileUrl);

  const created = cli(['backup', 'create', '--data-dir', source, '--scope', 'full', '--encrypt']);
  assert.match(created.name, /\.tar\.zst\.enc$/);
  assert.ok(created.manifest.entries.some((entry) => entry.path === '.nimbus-secret'));
  assert.ok(created.manifest.entries.some((entry) => entry.path === 'nimbus.db'));
  assert.ok(created.manifest.entries.some((entry) => entry.path.startsWith('uploads/') && entry.path.endsWith('.bin')));

  const plain = cli(['backup', 'create', '--data-dir', source, '--scope', 'core']);
  assert.match(plain.name, /\.tar\.zst$/);
  assert.equal(cli(['backup', 'verify', plain.path]).valid, true);

  const verified = cli(['backup', 'verify', created.path]);
  assert.equal(verified.valid, true);
  assert.equal(verified.encrypted, true);
  assert.equal(verified.manifest.scope, 'full');
  assert.ok(verified.manifest.users >= 1);

  const dry = cli(['backup', 'restore', created.path, '--data-dir', restored, '--dry-run']);
  assert.equal(dry.restored, false);
  assert.ok(dry.restoredFiles > 0);

  await stop();
  const result = cli(['backup', 'restore', created.path, '--data-dir', restored, '--include-storage']);
  assert.equal(result.restored, true);
  assert.ok(result.restoredFiles > 0);

  await start(restored);
  const login = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'owner-password-123' }),
  });
  assert.equal(login.response.status, 200);
  assert.equal(login.body.requires2fa, true, 'TOTP state survives restore');
  const factor = await post('/api/auth/2fa/verify', {
    challengeId: login.body.challengeId,
    code: generateTotp(totpSecret),
  });
  assert.equal(factor.status, 200, await factor.clone().text());
  cookie = factor.headers.get('set-cookie').split(';')[0];
  const download = await request(new URL(fileUrl).pathname, { headers: { cookie } });
  assert.equal(download.status, 200, await download.clone().text());
  assert.equal(await download.text(), expectedBytes, 'encrypted file survives restore');

  const caddy = await json('/api/admin/caddy', { headers: { cookie } });
  assert.equal(caddy.response.status, 200);
  assert.equal(caddy.body.caddy.mode, 'none');
  const update = await json('/api/admin/update', { headers: { cookie } });
  assert.equal(update.response.status, 200);
  assert.equal(update.body.enabled, false);
  assert.equal(update.body.container, false);
  const apply = await request('/api/admin/update/apply', { method: 'POST', headers: { cookie } });
  assert.equal(apply.status, 403);
  const updateJob = await json('/api/admin/update/job', { headers: { cookie } });
  assert.equal(updateJob.response.status, 200);
  assert.ok('job' in updateJob.body && 'log' in updateJob.body);

  const backup = await json('/api/admin/backups', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'test' }),
  });
  assert.equal(backup.response.status, 201, JSON.stringify(backup.body));
  const name = backup.body.backup.name;
  assert.match(name, /-test\.tar\.gz$/);
  const list = await json('/api/admin/backups', { headers: { cookie } });
  assert.ok(list.body.backups.some((item) => item.name === name));
  assert.equal(list.body.settings.enabled, true);
  const downloaded = await request(`/api/admin/backups/${encodeURIComponent(name)}/download`, {
    headers: { cookie },
  });
  assert.equal(downloaded.status, 200);
  assert.ok(Number(downloaded.headers.get('content-length') || 0) > 100);
  await downloaded.arrayBuffer();
  const verifyRoute = await json(`/api/admin/backups/${encodeURIComponent(name)}/verify`, {
    method: 'POST', headers: { cookie },
  });
  assert.equal(verifyRoute.response.status, 200);
  assert.equal(verifyRoute.body.valid, true);

  const live = new DatabaseSync(path.join(restored, 'nimbus.db'));
  const marker = crypto.randomUUID();
  try {
    live.prepare("INSERT INTO storage_vaults(id,name,owner_id,created_at) VALUES(?,?,?,datetime('now'))")
      .run('private-vault', marker, ownerId);
    live.prepare("INSERT INTO settings(key,value,updated_at) VALUES('private_setting',?,datetime('now'))").run(marker);
    live.exec("INSERT INTO users(id,username,password_hash,created_at) VALUES('other','other','unrelated',datetime('now'))");
  } finally {
    live.close();
  }
  const userBackup = await json(`/api/admin/backups/user/${ownerId}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'alice' }),
  });
  assert.equal(userBackup.response.status, 201);
  assert.match(userBackup.body.backup.name, /-user-alice/);
  assert.equal(userBackup.body.backup.manifest.kind, 'user');
  assert.equal(userBackup.body.backup.manifest.user.id, ownerId);
  const userDownload = await request(
    `/api/admin/backups/${encodeURIComponent(userBackup.body.backup.name)}/download`,
    { headers: { cookie } },
  );
  assert.equal(userDownload.status, 200);
  const userArchive = Buffer.from(await userDownload.arrayBuffer());
  const members = spawnSync('tar', ['-tzf', '-'], { input: userArchive, encoding: 'utf8' });
  assert.equal(members.status, 0, members.stderr);
  assert.doesNotMatch(members.stdout, /nimbus-secret|storage\/|caddy\//);
  assert.ok(!userBackup.body.backup.manifest.includes.includes('.nimbus-secret'));
  const extracted = spawnSync('tar', ['-xOzf', '-', 'nimbus.db'], { input: userArchive, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(extracted.status, 0, extracted.stderr.toString());
  assert.equal(extracted.stdout.includes(marker), false, 'deleted records survived in SQLite pages');
  const snapshot = path.join(root, 'user.db');
  await writeFile(snapshot, extracted.stdout);
  const scoped = new DatabaseSync(snapshot, { readOnly: true });
  try {
    assert.deepEqual(scoped.prepare('SELECT id FROM users').all().map(row => row.id), [ownerId]);
    for (const { name } of scoped.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'storage_*' AND type='table'").all()) {
      assert.equal(scoped.prepare('SELECT COUNT(*) AS n FROM ' + name).get().n, 0, name);
    }
    assert.equal(scoped.prepare('SELECT COUNT(*) AS n FROM settings').get().n, 0);
    assert.ok(scoped.prepare('SELECT COUNT(*) AS n FROM files').get().n > 0);
  } finally {
    scoped.close();
  }
  const userDelete = await request(
    `/api/admin/backups/${encodeURIComponent(userBackup.body.backup.name)}`,
    { method: 'DELETE', headers: { cookie } },
  );
  assert.equal(userDelete.status, 200);

  const prune = await json('/api/admin/backups/prune', { method: 'POST', headers: { cookie } });
  assert.equal(prune.response.status, 200);
  assert.equal(typeof prune.body.removed, 'number');
  const remove = await request(`/api/admin/backups/${encodeURIComponent(name)}`, {
    method: 'DELETE', headers: { cookie },
  });
  assert.equal(remove.status, 200);
  const missing = await request(`/api/admin/backups/${encodeURIComponent(name)}/download`, {
    headers: { cookie },
  });
  assert.equal(missing.status, 404);

  const secret = await readFile(path.join(restored, '.nimbus-secret'), 'utf8');
  assert.ok(secret.trim().length > 0);
});
