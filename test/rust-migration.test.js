import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const rustBinary = process.env.NIMBUS_TEST_BIN;

test('Rust serves migrated Node credentials and public URLs with the source unavailable', {
  skip: !rustBinary && 'set NIMBUS_TEST_BIN to the compiled Rust binary',
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nimbus-rust-migration-'));
  t.after(() => rm(root, { force: true, recursive: true }));

  const original = path.join(root, 'original');
  const source = path.join(root, 'offline-copy');
  const destination = path.join(root, 'destination');
  const nodeSeed = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import crypto from 'node:crypto';
    import fs from 'node:fs';
    import path from 'node:path';
    import { DatabaseSync } from 'node:sqlite';

    const dataDir = process.env.DATA_DIR;
    for (const dir of ['uploads', 'thumbnails', 'frames', 'avatars', 'partials', 'backups', 'tmp', 'caddy', 'logs']) {
      fs.mkdirSync(path.join(dataDir, dir), { recursive: true });
    }
    const secret = crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(path.join(dataDir, '.nimbus-secret'), secret, { mode: 0o600 });

    const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
    const hashPassword = (pw) => {
      const salt = crypto.randomBytes(16).toString('hex');
      const derived = crypto.scryptSync(pw, salt, 64).toString('hex');
      return 'scrypt$' + salt + '$' + derived;
    };
    const encryptSecret = (plain, sec) => {
      const key = crypto.createHash('sha256').update(sec).digest();
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return 'enc:v1:' + iv.toString('base64url') + ':' + tag.toString('base64url') + ':' + enc.toString('base64url');
    };

    const db = new DatabaseSync(path.join(dataDir, 'nimbus.db'));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    db.exec(fs.readFileSync('backend/src/schema.sql', 'utf8'));
    const now = new Date().toISOString();
    const totp = encryptSecret('JBSWY3DPEHPK3PXP', secret);
    db.prepare("INSERT INTO users (id, username, password_hash, role, created_at, avatar, two_factor_enabled, two_factor_secret) VALUES ('owner', 'owner', ?, 'admin', ?, 'avatar.webp', 1, ?)")
      .run(hashPassword('fixture-password'), now, totp);
    db.prepare("INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, created_at) VALUES ('token', 'owner', 'fixture', ?, 'nmb_test', ?)")
      .run(sha256('nmb_test_fixture'), now);
    db.prepare("INSERT INTO files (id, user_id, name, mime, size, path, thumbnail, frame_image, created_at) VALUES ('file', 'owner', 'example.txt', 'text/plain', 6, ?, ?, ?, ?)")
      .run(path.join(dataDir, 'uploads', 'example.txt'), path.join(dataDir, 'thumbnails', 'thumb.webp'), path.join(dataDir, 'frames', 'frame.webp'), now);
    db.prepare("INSERT INTO partial_uploads (id, user_id, token_hash, filename, mime, total, received, path, headers, created_at, expires_at) VALUES ('partial', 'owner', ?, 'next.txt', 'text/plain', 12, 6, ?, '{}', ?, ?)")
      .run(sha256('pc_fixture'), path.join(dataDir, 'partials', 'pending.part'), now, Date.now() + 1800000);
    db.prepare("INSERT INTO recovery_codes (id,user_id,code_hash,created_at) VALUES ('recovery','owner',?,?)")
      .run(sha256('1234567890ABCDEF'), now);
    db.prepare("INSERT INTO folders (id,user_id,name,is_public,public_upload_enabled,public_upload_token,created_at) VALUES ('gallery','owner','Fixture gallery',1,1,'fixture-drop',?)")
      .run(now);
    db.prepare("UPDATE files SET folder_id='gallery' WHERE id='file'").run();
    db.prepare("INSERT INTO files (id,user_id,name,mime,size,path,created_at,protected,password_hash,max_views) VALUES ('protected','owner','private.txt','text/plain',7,?,?,1,?,1)")
      .run(path.join(dataDir, 'uploads', 'private.txt'), now, hashPassword('link-password'));
    db.prepare("INSERT INTO short_links (id,code,url,user_id,created_at,max_clicks) VALUES ('short','fixture','https://example.test/keep','owner',?,1)").run(now);
    db.close();
  `], { env: { ...process.env, DATA_DIR: original, NIMBUS_SECRET: '' }, encoding: 'utf8' });
  assert.equal(nodeSeed.status, 0, nodeSeed.stderr);

  const files = {
    'uploads/example.txt': 'upload',
    'uploads/private.txt': 'private',
    'thumbnails/thumb.webp': 'thumbnail',
    'frames/frame.webp': 'frame',
    'avatars/avatar.webp': 'avatar',
    'partials/pending.part': 'chunk!',
    'backups/old.tar.gz': 'existing backup',
  };
  await mkdir(path.join(original, 'avatars'), { recursive: true });
  for (const [file, contents] of Object.entries(files)) {
    await writeFile(path.join(original, file), contents);
  }
  await chmod(path.join(original, '.nimbus-secret'), 0o644);
  await rename(original, source);

  const migrate = (secret, ...extra) => spawnSync(path.resolve(rustBinary), [
    'migrate', '--from', source, '--to', destination, '--original-data-dir', original, ...extra,
  ], { encoding: 'utf8', env: { ...process.env, NIMBUS_SECRET: secret } });
  const wrongSecret = migrate('wrong-fixture-secret', '--dry-run');
  assert.equal(wrongSecret.status, 1);
  assert.match(wrongSecret.stderr, /could not authenticate encrypted Nimbus secret/);
  const dryRun = migrate('', '--dry-run');
  assert.equal(dryRun.status, 0, dryRun.stderr);
  await assert.rejects(stat(destination), { code: 'ENOENT' });

  const partial = path.join(source, 'partials/pending.part');
  await rm(partial);
  const missingAsset = migrate('');
  assert.equal(missingAsset.status, 1, missingAsset.stderr);
  assert.match(missingAsset.stderr, /partial_uploads\.path/);
  await assert.rejects(stat(destination), { code: 'ENOENT' });
  await writeFile(partial, files['partials/pending.part']);

  const result = migrate('');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(migrate('').status, 1, 'refuse to overwrite a previously verified destination');

  const sourceSecret = await readFile(path.join(source, '.nimbus-secret'));
  const src = new DatabaseSync(path.join(source, 'nimbus.db'), { readOnly: true });
  const credentials = src.prepare('SELECT password_hash, two_factor_secret FROM users').get();
  const token = src.prepare('SELECT token_hash FROM api_tokens').get();
  src.close();
  await rm(source, { recursive: true });

  const relocated = new DatabaseSync(path.join(destination, 'nimbus.db'), { readOnly: true });
  try {
    assert.deepEqual(relocated.prepare('SELECT password_hash, two_factor_secret FROM users').get(), credentials);
    assert.deepEqual(relocated.prepare('SELECT token_hash FROM api_tokens').get(), token);
    const file = relocated.prepare('SELECT path, thumbnail, frame_image FROM files').get();
    assert.equal(file.path, path.join(destination, 'uploads/example.txt'));
    assert.equal(file.thumbnail, path.join(destination, 'thumbnails/thumb.webp'));
    assert.equal(file.frame_image, path.join(destination, 'frames/frame.webp'));
    assert.equal(relocated.prepare('SELECT path FROM partial_uploads').get().path, path.join(destination, 'partials/pending.part'));
    assert.equal(relocated.prepare('SELECT avatar FROM users').get().avatar, 'avatar.webp');
  } finally {
    relocated.close();
  }
  for (const [file, contents] of Object.entries(files)) {
    assert.equal(await readFile(path.join(destination, file), 'utf8'), contents);
  }
  assert.deepEqual(await readFile(path.join(destination, '.nimbus-secret')), sourceSecret);
  assert.equal((await stat(path.join(destination, '.nimbus-secret'))).mode & 0o777, 0o600);

  const server = spawn(path.resolve(rustBinary), ['serve', '--data-dir', destination, '--port', '0'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const lines = createInterface({ input: server.stderr });
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(5000) });
    const address = line.match(/listening on (127\.0\.0\.1:\d+)$/)?.[1];
    assert.ok(address, line);
    const health = await fetch('http://' + address + '/api/health', { signal: AbortSignal.timeout(5000) });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, setupRequired: false, version: '2.0.0' });
    const request = (pathname, options = {}) => fetch('http://' + address + pathname, {
      redirect: 'manual', signal: AbortSignal.timeout(10000), ...options,
    });
    const post = (pathname, body, headers = {}) => request(pathname, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });

    assert.equal((await request('/api/auth/me')).status, 401);
    const tokenSession = await request('/api/auth/me', { headers: { Authorization: 'Bearer nmb_test_fixture' } });
    assert.equal((await tokenSession.json()).authType, 'token');
    assert.equal((await post('/api/auth/login', { username: 'owner', password: 'wrong-password' })).status, 401);
    const begin = await post('/api/auth/login', { username: 'OWNER', password: 'fixture-password' });
    assert.equal(begin.status, 200);
    const { challengeId, requires2fa } = await begin.json();
    assert.equal(requires2fa, true);
    assert.equal((await post('/api/auth/2fa/verify', { challengeId, code: 'not-a-code' })).status, 401);
    const signedIn = await post('/api/auth/2fa/verify', { challengeId, recoveryCode: '1234-5678-90ab-cdef' });
    assert.equal(signedIn.status, 200);
    assert.match(signedIn.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
    const cookie = signedIn.headers.get('set-cookie').split(';')[0];
    assert.equal((await request('/api/auth/me', { headers: { cookie } })).status, 200);
    assert.equal((await post('/api/auth/2fa/verify', { challengeId, recoveryCode: '1234-5678-90ab-cdef' })).status, 401);
    const newTokenResponse = await post('/api/tokens', { name: 'migration test' }, { cookie });
    assert.equal(newTokenResponse.status, 201);
    const { token: newToken } = await newTokenResponse.json();
    assert.equal((await request('/api/auth/me', { headers: { authorization: newToken.secret } })).status, 200);
    assert.equal((await request('/api/tokens/' + newToken.id, { method: 'DELETE', headers: { cookie } })).status, 200);
    assert.equal((await request('/api/auth/me', { headers: { authorization: newToken.secret } })).status, 401);
    assert.equal((await post('/api/auth/logout', {}, { cookie, origin: 'https://other.example' })).status, 403);
    assert.equal((await post('/api/auth/logout', {}, { cookie })).status, 200);
    assert.equal((await request('/api/auth/me', { headers: { cookie } })).status, 401);

    const full = await request('/u/example');
    assert.equal(await full.text(), 'upload');
    assert.match(full.headers.get('content-disposition'), /attachment;.*example\.txt/);
    const range = await request('/u/example.txt', { headers: { Range: 'bytes=1-3' } });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), 'bytes 1-3/6');
    assert.equal(await range.text(), 'plo');
    const conditional = await request('/u/example.txt', { headers: { 'If-None-Match': full.headers.get('etag') } });
    assert.equal(conditional.status, 304);
    assert.equal((await request('/u/example.txt', { method: 'HEAD' })).headers.get('content-length'), '6');

    for (const [url, contents] of [['/t/example','thumbnail'], ['/fr/example.txt','frame'], ['/api/avatars/owner','avatar']]) {
      assert.equal(await (await request(url)).text(), contents);
    }
    assert.match(await (await request('/p/example.txt')).text(), /property="og:title"/);
    assert.match(await (await request('/f/gallery')).text(), /Fixture gallery/);
    assert.equal((await (await request('/api/public/folders/fixture-drop')).json()).folder.open, true);
    const link = await request('/s/fixture');
    assert.equal(link.status, 302);
    assert.equal(link.headers.get('location'), 'https://example.test/keep');
    assert.equal((await request('/s/fixture')).status, 410);

    assert.equal((await request('/u/private.txt')).status, 401);
    assert.equal((await request('/p/private.txt')).headers.get('location'), '/u/private.txt');
    const unlock = await request('/u/private.txt/unlock', {
      method: 'POST', body: new URLSearchParams({ password: 'link-password' }),
    });
    assert.equal(unlock.status, 303);
    const linkCookie = unlock.headers.get('set-cookie').split(';')[0];
    assert.equal(await (await request('/u/private.txt', { headers: { cookie: linkCookie } })).text(), 'private');
    assert.equal((await request('/u/private.txt', { headers: { cookie: linkCookie } })).status, 410);

    const rules = new DatabaseSync(path.join(destination, 'nimbus.db'));
    try {
      rules.prepare("UPDATE files SET quarantined=1 WHERE id='file'").run();
      assert.equal((await request('/u/example.txt')).status, 404);
      const adminAsset = await request('/u/example.txt', { headers: { authorization: 'nmb_test_fixture' } });
      assert.equal(adminAsset.status, 200);
      assert.equal(adminAsset.headers.get('cache-control'), 'private, no-store');
      rules.prepare("UPDATE files SET quarantined=0 WHERE id='file'").run();
      rules.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('lockdown','1',?)").run(new Date().toISOString());
      assert.equal((await request('/u/example.txt')).status, 503);
      assert.equal((await request('/f/gallery')).status, 503);
      assert.equal((await (await request('/api/public/folders/fixture-drop')).json()).folder.open, false);
      rules.prepare("DELETE FROM settings WHERE key='lockdown'").run();
      rules.prepare("INSERT INTO ip_bans (id,target,reason,created_at) VALUES ('band','203.0.113.0/24','fixture',?)").run(new Date().toISOString());
      const banned = await request('/u/example.txt', { headers: { 'x-forwarded-for': '203.0.113.7, 173.245.48.3' } });
      assert.equal(banned.status, 403);
    } finally {
      rules.close();
    }

  } finally {
    lines.close();
    if (server.exitCode === null && server.signalCode === null && server.pid) {
      const exited = once(server, 'exit', { signal: AbortSignal.timeout(5000) });
      server.kill('SIGTERM');
      await exited;
    }
  }
});
