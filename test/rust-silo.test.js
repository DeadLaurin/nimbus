import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createCipheriv, createHash, hkdfSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const rustBinary = process.env.NIMBUS_TEST_BIN;

test('Rust verifies Silo ciphertext and stages tracked and S3-only objects', {
  skip: !rustBinary && 'set NIMBUS_TEST_BIN to the compiled Rust binary',
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nimbus-rust-silo-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const dbPath = path.join(root, 'silo.db');
  const exported = path.join(root, 'export');
  await mkdir(exported);
  const rawPath = path.join(root, 'object');
  const inventory = path.join(exported, 'inventory.json');
  const staged = path.join(root, 'staged');
  const entries = [];
  const sha256 = (value) => createHash('sha256').update(value).digest('hex');
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE buckets (name TEXT PRIMARY KEY, owner_id TEXT, created_at TEXT);
    CREATE TABLE bucket_access (bucket TEXT, user_id TEXT, role TEXT, created_at TEXT);
    CREATE TABLE objects (bucket TEXT NOT NULL, key TEXT NOT NULL, size INTEGER, encrypted INTEGER,
      encryption_key TEXT, display_name TEXT, content_type TEXT, share_id TEXT, share_enabled INTEGER DEFAULT 1,
      visibility TEXT DEFAULT 'private', views INTEGER DEFAULT 0, starred INTEGER DEFAULT 0,
      uploaded_by TEXT, created_at TEXT DEFAULT '2025-01-01T00:00:00.000Z', updated_at TEXT DEFAULT '2025-01-01T00:00:00.000Z',
      PRIMARY KEY (bucket,key));
    INSERT INTO buckets VALUES ('fixture','silo-owner','2025-01-01T00:00:00.000Z');
    INSERT INTO bucket_access VALUES ('fixture','silo-reader','viewer','2025-01-01T00:00:00.000Z');
  `);

  const secret = 'fixture-silo-encryption-secret';
  const master = createHash('sha256').update('silo-encryption:' + secret).digest();
  const dataKey = Buffer.alloc(32, 4);
  const salt = Buffer.alloc(16, 5);
  const object = Buffer.from('2026 Silo object');
  const expected = { size: object.length, sha256: createHash('sha256').update(object).digest('hex') };

  const seal = (key, nonce, body, aad = Buffer.alloc(0)) => {
    const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
    return [nonce, cipher.getAuthTag(), ciphertext];
  };
  const makeFrame = (magic, version, index, final, plaintext) => {
    const flags = version === 1 ? Buffer.alloc(0) : Buffer.from([Number(final)]);
    const aad = Buffer.alloc(17);
    magic.copy(aad);
    aad.writeUInt32BE(index, 8);
    aad[12] = Number(final);
    aad.writeUInt32BE(plaintext.length, 13);
    const payload = Buffer.concat([
      flags,
      ...seal(dataKey, Buffer.alloc(12, 10 + index), plaintext, version === 1 ? Buffer.alloc(0) : aad),
    ]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(payload.length);
    return Buffer.concat([length, payload]);
  };

  const verify = (key, keyMaterial = secret) => spawnSync(path.resolve(rustBinary), [
    'verify-silo-object', '--silo-db', dbPath, '--bucket', 'fixture', '--key', key, '--object-file', rawPath,
  ], { env: { ...process.env, SILO_ENCRYPTION_KEY: keyMaterial }, encoding: 'utf8' });

  for (const version of [1, 2]) {
    const magic = Buffer.from('SILOENC' + version);
    const masterKey = version === 1 ? master : hkdfSync('sha256', master, salt, 'silo-data-key-v2', 32);
    const wrapped = [
      'v' + version,
      ...(version === 1 ? [] : [salt]),
      ...seal(masterKey, Buffer.alloc(12, 1 + version), dataKey),
    ].map((part) => typeof part === 'string' ? part : part.toString('base64url')).join('.');
    const key = 'archive/fixture-' + version;
    db.prepare('INSERT INTO objects (bucket,key,size,encrypted,encryption_key) VALUES (?, ?, ?, 1, ?)').run('fixture', key, object.length, wrapped);

    const dataFrame = makeFrame(magic, version, 0, false, object);
    const finalFrame = version === 1 ? Buffer.alloc(0) : makeFrame(magic, version, 1, true, Buffer.alloc(0));
    const ciphertext = Buffer.concat([magic, dataFrame, finalFrame]);
    await writeFile(rawPath, ciphertext);
    const filename = 'blob-' + version;
    await writeFile(path.join(exported, filename), ciphertext);
    entries.push({
      bucket: 'fixture', key, file: filename, size: ciphertext.length, sha256: sha256(ciphertext),
      plaintext_sha256: expected.sha256,
    });
    const good = verify(key);
    assert.equal(good.status, 0, good.stderr);
    assert.deepEqual(JSON.parse(good.stdout), expected);
    assert.match(verify(key, 'wrong-secret').stderr, /authentication failed/);

    const corrupted = Buffer.from(ciphertext);
    corrupted[magic.length + dataFrame.length - 1] ^= 1;
    await writeFile(rawPath, corrupted);
    assert.match(verify(key).stderr, /authentication failed/);

    await writeFile(rawPath, version === 1 ? magic : Buffer.concat([magic, dataFrame]));
    const truncated = verify(key);
    assert.equal(truncated.status, 1, truncated.stderr);
    assert.match(truncated.stderr, version === 1 ? /size differs/ : /missing the final frame/);
  }

  db.prepare("UPDATE objects SET display_name=?, content_type=?, visibility=?, share_id=?, uploaded_by=?, views=7, starred=1 WHERE key=?")
    .run('Original name.txt', 'text/plain', 'public', 'legacy-share', 'silo-owner', 'archive/fixture-2');
  const direct = Buffer.from('written directly to RustFS');
  await writeFile(path.join(exported, 'direct'), direct);
  entries.push({ bucket: 'fixture', key: 'vault/../literal.key', file: 'direct', size: direct.length, sha256: sha256(direct) });
  const stage = (...options) => spawnSync(path.resolve(rustBinary), [
    'import-silo', '--silo-db', dbPath, '--inventory', inventory, '--to', staged, ...options,
  ], { env: { ...process.env, SILO_ENCRYPTION_KEY: secret }, encoding: 'utf8' });
  await writeFile(inventory, JSON.stringify(entries.slice(1)));
  const missing = stage();
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /tracked Silo objects are absent/);
  await assert.rejects(stat(staged), { code: 'ENOENT' });

  await writeFile(inventory, JSON.stringify({ buckets: ['fixture', 'empty-bucket'], objects: entries }));
  const dryRun = stage('--dry-run');
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.deepEqual(JSON.parse(dryRun.stdout), { staged: false, objects: 3, encryptedObjects: 2, s3OnlyObjects: 1 });
  await assert.rejects(stat(staged), { code: 'ENOENT' });
  const result = stage();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(stage().status, 1, 'refuse to overwrite a previously staged export');

  const manifest = (await readFile(path.join(staged, 'objects.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(manifest.map((row) => row.tracked), [true, true, false]);
  assert.deepEqual(manifest.map((row) => row.plaintextSha256), [expected.sha256, expected.sha256, sha256(direct)]);
  assert.equal(manifest[2].key, 'vault/../literal.key');
  assert.deepEqual(await readFile(path.join(staged, manifest[2].blob)), direct);
  assert.equal((await readFile(path.join(staged, manifest[1].blob))).subarray(0, 8).toString(), 'SILOENC2');
  const metadata = new DatabaseSync(path.join(staged, 'silo.db'), { readOnly: true });
  assert.equal(metadata.prepare('SELECT count(*) AS count FROM objects').get().count, 2);
  metadata.close();

  const data = path.join(root, 'nimbus-data');
  const dbFilename = path.join(data, 'nimbus.db');
  await mkdir(data);
  await writeFile(path.join(data, '.nimbus-secret'), 'fixture-nimbus-key', { mode: 0o600 });
  const nimbus = new DatabaseSync(dbFilename);
  t.after(() => nimbus.close());
  nimbus.exec(await readFile(new URL('../backend/src/schema.sql', import.meta.url), 'utf8'));
  for (const [id, role] of [['owner', 'admin'], ['reader', 'user'], ['outsider', 'user']]) {
    const now = new Date().toISOString();
    nimbus.prepare("INSERT INTO users (id,username,password_hash,role,created_at) VALUES (?,?,?, ?,?)")
      .run(id, id, 'unused-session-fixture', role, now);
    nimbus.prepare("INSERT INTO sessions (id,user_id,created_at,expires_at) VALUES (?,?,?,?)")
      .run('session-' + id, id, now, Date.now() + 86400000);
  }
  const mapping = path.join(root, 'mapping.json');
  const accountMapping = {
    source: 'silo-fixture',
    users: { 'silo-owner': 'owner', 'silo-reader': 'reader' },
    bucket_owners: { 'empty-bucket': 'owner' },
  };
  await writeFile(mapping, JSON.stringify({ ...accountMapping, users: { 'silo-owner': 'owner' } }));
  const install = (...options) => spawnSync(path.resolve(rustBinary), [
    'install-silo', '--from', staged, '--data-dir', data, '--mapping', mapping, ...options,
  ], { env: { ...process.env, SILO_ENCRYPTION_KEY: secret, NIMBUS_SECRET: '' }, encoding: 'utf8' });
  assert.match(install('--dry-run').stderr, /missing Nimbus account mapping.*silo-reader/);
  await writeFile(mapping, JSON.stringify(accountMapping));
  const checked = install('--dry-run');
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout), { installed: false, vaults: 2, objects: 3 });
  assert.equal(nimbus.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name='storage_vaults'").get().count, 0);

  const installed = install('--enable-storage');
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(JSON.parse(installed.stdout), { installed: true, vaults: 2, objects: 3, remapped: 1 });
  const repeated = install();
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(JSON.parse(repeated.stdout), { installed: false, alreadyInstalled: true });
  const vault = nimbus.prepare("SELECT id,owner_id,encrypted FROM storage_vaults WHERE name='fixture'").get();
  assert.equal(vault.owner_id, 'owner');
  assert.equal(vault.encrypted, 1);
  assert.equal(nimbus.prepare('SELECT role FROM storage_acl WHERE vault_id=? AND user_id=?').get(vault.id, 'reader').role, 'viewer');
  const preserved = nimbus.prepare(`
    SELECT e.id,e.encrypted,e.blob_rel_path,e.uploaded_by,s.share_id,s.visibility,s.views,s.starred
    FROM storage_entries e JOIN storage_silo_objects s ON s.entry_id=e.id WHERE s.source_key='archive/fixture-2'
  `).get();
  assert.equal(preserved.share_id, 'legacy-share');
  assert.equal(preserved.visibility, 'public');
  assert.equal(preserved.uploaded_by, 'owner');
  assert.equal(preserved.views, 7);
  assert.equal(preserved.starred, 1);
  assert.equal(preserved.encrypted, 1);
  const localCipher = await readFile(path.join(data, preserved.blob_rel_path));
  assert.equal(localCipher.subarray(0, 8).toString(), 'SILOENC2');
  assert.notDeepEqual(localCipher, await readFile(path.join(staged, manifest[1].blob)));

  // Serving the imported data cannot depend on the staging directory or on the Silo key.
  await rm(staged, { recursive: true, force: true });
  const server = spawn(path.resolve(rustBinary), ['serve', '--port', '0', '--data-dir', data], {
    env: { ...process.env, HOST: '127.0.0.1', PUBLIC_URL: '', NIMBUS_SECRET: '', SILO_ENCRYPTION_KEY: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const lines = createInterface({ input: server.stderr });
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(6000) });
    const address = line.match(/listening on (127\.0\.0\.1:\d+)$/)?.[1];
    assert.ok(address, line);
    const get = (route, user, headers = {}) => fetch('http://' + address + '/api/storage/' + route, {
      signal: AbortSignal.timeout(5000), headers: user ? { cookie: 'nimbus_session=session-' + user, ...headers } : headers,
    });
    assert.equal((await get('vaults')).status, 401);
    const reader = await (await get('vaults', 'reader')).json();
    assert.deepEqual(reader.vaults.map((v) => [v.name, v.role]), [['fixture', 'viewer']]);
    assert.deepEqual((await (await get('vaults', 'outsider')).json()).vaults, []);
    const list = await (await get('vaults/' + vault.id + '/entries', 'reader')).json();
    assert.ok(list.entries.some((entry) => entry.sourceKey === 'vault/../literal.key' && entry.path.startsWith('.silo-imported/')));
    const route = 'vaults/' + vault.id + '/entries/' + preserved.id + '/content';
    const downloaded = await get(route, 'reader');
    assert.equal(downloaded.status, 200);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), object);
    const range = await get(route, 'reader', { range: 'bytes=0-3', 'if-range': downloaded.headers.get('etag') });
    assert.equal(range.status, 206);
    assert.equal(await range.text(), '2026');
    assert.equal((await get(route, 'outsider')).status, 404);
    const createdKey = await fetch('http://' + address + '/api/storage/vaults/' + vault.id + '/keys', {
      method: 'POST', headers: { cookie: 'nimbus_session=session-owner', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Silo import verification', pathPrefix: 'archive', read: true }),
    });
    assert.equal(createdKey.status, 201);
    const { key } = await createdKey.json();
    const dav = 'http://' + address + '/dav/' + vault.id + '/archive/';
    const davAuth = { authorization: 'Basic ' + Buffer.from('nimbus:' + key.secret).toString('base64') };
    const catalog = await fetch(dav, { method: 'PROPFIND', headers: { ...davAuth, depth: '1' } });
    assert.equal(catalog.status, 207);
    assert.match(await catalog.text(), /fixture-2/);
    const viaDav = await fetch(dav + 'fixture-2', { headers: { ...davAuth, range: 'bytes=0-3' } });
    assert.equal(viaDav.status, 206);
    assert.equal(await viaDav.text(), '2026');

  } finally {
    lines.close();
    if (server.pid && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit', { signal: AbortSignal.timeout(5000) });
      server.kill('SIGTERM');
      await exited;
    }
  }
});
