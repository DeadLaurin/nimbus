import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const rust = process.env.NIMBUS_TEST_BIN;

test('Vault browser endpoints and WebDAV share local files, scope, quota and encryption', {
  skip: !rust && 'set NIMBUS_TEST_BIN to the compiled Rust binary',
  timeout: 45000,
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nimbus-vault-protocols-'));
  const server = spawn(path.resolve(rust), ['serve', '--port', '0', '--data-dir', root], {
    env: { ...process.env, HOST: '127.0.0.1', PUBLIC_URL: '', NIMBUS_SECRET: '', NIMBUS_SECURE_COOKIES: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(async () => {
    if (server.pid && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit', { signal: AbortSignal.timeout(6000) });
      server.kill('SIGTERM');
      await exited;
    }
    await rm(root, { force: true, recursive: true });
  });

  const lines = createInterface({ input: server.stderr });
  const errors = [];
  let address;
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(6000) });
    address = line.match(/listening on (127\.0\.0\.1:\d+)$/)?.[1];
    assert.ok(address, line);
  } finally {
    lines.close();
    server.stderr.on('data', (chunk) => errors.push(chunk.toString()));
  }
  const base = 'http://' + address;
  const request = (url, method = 'GET', headers = {}, body) => fetch(url.startsWith('http') ? url : base + url, {
    method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(8000),
  });
  async function check(response, status) {
    assert.equal(response.status, status, await response.clone().text() + '\n' + errors.join(''));
    return response;
  }
  const json = (route, method, body, auth = {}) => request(route, method, { 'content-type': 'application/json', ...auth }, JSON.stringify(body));
  const setup = await check(await json('/api/setup', 'POST', { username: 'owner', password: 'vault-fixture-password' }), 201);
  const cookie = setup.headers.get('set-cookie').split(';')[0];
  const browser = { cookie };
  assert.equal((await (await request('/api/bootstrap')).json()).storageEnabled, false);
  await check(await request('/api/storage/vaults', 'GET', browser), 404);
  await check(await json('/api/storage/settings', 'PUT', { enabled: true }, browser), 200);
  assert.equal((await (await request('/api/bootstrap')).json()).storageEnabled, true);

  const created = await check(await json('/api/storage/vaults', 'POST', {
    name: 'Archive & Photos', encrypted: true, quotaBytes: 512,
  }, browser), 201);
  const { vault } = await created.json();
  const api = '/api/storage/vaults/' + vault.id;
  const dav = '/dav/' + vault.id + '/';
  await check(await json(api + '/entries', 'POST', { path: 'Projects' }, browser), 201);
  await check(await json(api + '/entries', 'POST', { path: 'Private' }, browser), 201);
  const restPath = (file) => api + '/files?' + new URLSearchParams({ path: file });
  const saved = await check(await request(restPath('Projects/Nimbus & friends.txt'), 'PUT', {
    ...browser, 'content-type': 'text/plain', 'if-none-match': '*',
  }, 'vault bytes'), 201);
  const { entry } = await saved.json();
  assert.equal(entry.encrypted, true);
  await check(await request(restPath('Projects/Nimbus & friends.txt'), 'PUT', {
    ...browser, 'if-none-match': '*',
  }, 'must not replace'), 412);
  await check(await request(restPath('Private/data.txt'), 'PUT', browser, 'private'), 201);

  const restList = async (prefix, search = '') => (await (await check(await request(api + '/entries?' +
    new URLSearchParams({ prefix, recursive: 'false', search }), 'GET', browser), 200)).json()).entries;
  assert.deepEqual((await restList('')).map((file) => file.path), ['Private', 'Projects']);
  assert.deepEqual((await restList('Projects', 'FRIENDS')).map((file) => file.id), [entry.id]);
  assert.deepEqual(await restList('Projects', 'unrelated'), []);

  const anonymous = await check(await request(dav, 'PROPFIND', { depth: '1' }), 401);
  assert.match(anonymous.headers.get('www-authenticate'), /^Basic /);
  assert.equal((await check(await request(dav, 'OPTIONS'), 200)).headers.get('dav'), '1');

  async function createKey(values) {
    const response = await check(await json(api + '/keys', 'POST', values, browser), 201);
    return (await response.json()).key;
  }
  const key = await createKey({ name: 'Project client', pathPrefix: 'Projects', read: true, write: true, delete: true });
  const reader = await createKey({ name: 'Read only', pathPrefix: 'Projects', read: true });
  const auth = (secret) => ({ authorization: 'Basic ' + Buffer.from('nimbus:' + secret).toString('base64') });
  const davAuth = auth(key.secret);
  const payload = await check(await request(dav, 'PROPFIND', { ...davAuth, depth: '1' }), 207);
  const xml = await payload.text();
  assert.match(xml, /<D:href>\/dav\/[^/]+\/Projects\/<\/D:href>/);
  assert.doesNotMatch(xml, /Private/);
  const propBody = '<D:propfind xmlns:D="DAV:" xmlns:X="urn:test"><D:prop><D:getetag/><X:missing/></D:prop></D:propfind>';
  const projectPath = dav + 'Projects/';
  const initialFile = projectPath + encodeURIComponent('Nimbus & friends.txt');
  const properties = await check(await request(initialFile, 'PROPFIND', { ...davAuth, depth: '0' }, propBody), 207);
  const propXml = await properties.text();
  assert.match(propXml, /<D:getetag>/);
  assert.match(propXml, /404 Not Found/);
  await check(await request(dav + 'Private/data.txt', 'GET', davAuth), 403);
  await check(await request(dav + 'Projects%2FPrivate/data.txt', 'GET', davAuth), 400);
  const range = await check(await request(initialFile, 'GET', { ...davAuth, range: 'bytes=6-10' }), 206);
  assert.equal(await range.text(), 'bytes');
  assert.equal((await check(await request(initialFile, 'HEAD', davAuth), 200)).headers.get('content-length'), '11');
  await check(await request(initialFile, 'PUT', auth(reader.secret), 'no writes'), 403);
  await check(await request(api + '/entries/' + entry.id + '/content', 'GET', { 'x-api-key': reader.secret }), 200);

  await check(await request(projectPath + 'nested/', 'MKCOL', davAuth), 201);
  const echo = projectPath + 'nested/from-client.txt';
  await check(await request(echo, 'PUT', { ...davAuth, 'content-type': 'text/plain' }, 'from WebDAV'), 201);
  await check(await request(projectPath + 'nested/too-large.txt', 'PUT', davAuth, 'z'.repeat(513)), 507);
  const copy = projectPath + 'nested/copied.txt';
  await check(await request(echo, 'COPY', { ...davAuth, destination: base + copy, overwrite: 'F' }), 201);
  await check(await request(echo, 'COPY', { ...davAuth, destination: base + copy, overwrite: 'F' }), 412);
  await check(await request(echo, 'MOVE', { ...davAuth, destination: base + dav + 'Private/stolen.txt' }), 403);
  await check(await request(echo, 'MOVE', { ...davAuth, destination: 'https://other.invalid' + echo }), 502);
  const moved = projectPath + 'renamed.txt';
  await check(await request(echo, 'MOVE', { ...davAuth, destination: base + moved }), 201);
  assert.equal(await (await check(await request(moved, 'GET', davAuth), 200)).text(), 'from WebDAV');
  await check(await request(projectPath + 'nested/', 'DELETE', auth(reader.secret)), 403);
  await check(await request(projectPath + 'nested/', 'DELETE', davAuth), 204);
  await check(await request(copy, 'GET', davAuth), 404);

  const signed = await check(await json(api + '/entries/' + entry.id + '/share', 'POST', { expiresInSeconds: 900 }, browser), 200);
  const { url } = await signed.json();
  assert.equal(await (await check(await request(url), 200)).text(), 'vault bytes');
  await check(await request(url + 'corrupted'), 404);
  await check(await request(initialFile, 'PUT', davAuth, 'replaced'), 204);
  await check(await request(url), 404);
  const db = new DatabaseSync(path.join(root, 'nimbus.db'), { readOnly: true });
  try {
    const blob = db.prepare('SELECT blob_rel_path FROM storage_entries WHERE id=?').get(entry.id).blob_rel_path;
    assert.equal((await readFile(path.join(root, blob))).subarray(0, 8).toString(), 'SILOENC2');
    assert.equal(db.prepare('SELECT count(*) AS count FROM storage_keys WHERE key_hash=?').get(key.secret).count, 0);
    assert.ok(db.prepare('SELECT last_used_at FROM storage_keys WHERE id=?').get(key.id).last_used_at);
  } finally {
    db.close();
  }

  if (process.env.NIMBUS_RCLONE_BIN) {
    const executable = process.env.NIMBUS_RCLONE_BIN;
    const obscured = spawnSync(executable, ['obscure', '-'], { input: key.secret + '\n', encoding: 'utf8' });
    assert.equal(obscured.status, 0, obscured.stderr);
    const env = {
      ...process.env,
      RCLONE_CONFIG_NIMBUSTEST_TYPE: 'webdav',
      RCLONE_CONFIG_NIMBUSTEST_URL: base + projectPath,
      RCLONE_CONFIG_NIMBUSTEST_VENDOR: 'other',
      RCLONE_CONFIG_NIMBUSTEST_USER: 'nimbus',
      RCLONE_CONFIG_NIMBUSTEST_PASS: obscured.stdout.trim(),
    };
    const call = (...args) => {
      const result = spawnSync(executable, args, { env, encoding: 'utf8', timeout: 8000 });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const local = path.join(root, 'rclone-probe.txt');
    await writeFile(local, 'rclone round trip');
    call('copyto', local, 'nimbustest:probe.txt');
    assert.match(call('lsf', 'nimbustest:'), /probe\.txt/);
    call('moveto', 'nimbustest:probe.txt', 'nimbustest:renamed-probe.txt');
    assert.equal(call('cat', 'nimbustest:renamed-probe.txt'), 'rclone round trip');
    call('deletefile', 'nimbustest:renamed-probe.txt');
    t.diagnostic('rclone completed upload, list, rename, read and delete');
  }

  const invitation = await check(await json('/api/admin/invites', 'POST', { maxUses: 1 }, browser), 201);
  const { invite } = await invitation.json();
  const invited = await check(await json('/api/invites/' + invite.code + '/register', 'POST', {
    username: 'archive-member', password: 'vault-member-fixture-password',
  }), 201);
  const memberBrowser = { cookie: invited.headers.get('set-cookie').split(';')[0] };
  const { user: member } = await invited.json();
  await check(await request(api + '/entries', 'GET', memberBrowser), 404);
  await check(await json(api + '/members', 'POST', { username: member.username, role: 'viewer' }, browser), 200);
  await check(await request(api + '/entries', 'GET', memberBrowser), 200);
  await check(await request(restPath('Projects/member.txt'), 'PUT', memberBrowser, 'viewer cannot write'), 403);
  await check(await json(api + '/members', 'POST', { username: member.username, role: 'owner' }, browser), 200);
  const delegated = await check(await json(api + '/keys', 'POST', { name: 'Member connection', read: true }, memberBrowser), 201);
  const { key: delegatedKey } = await delegated.json();
  await check(await request(moved, 'GET', auth(delegatedKey.secret)), 200);
  await check(await request(api + '/members/' + member.id, 'DELETE', browser), 204);
  await check(await json(api + '/members', 'POST', { username: member.username, role: 'owner' }, browser), 200);
  await check(await request(moved, 'GET', auth(delegatedKey.secret)), 401);

  await check(await request(api + '/keys/' + key.id, 'DELETE', browser), 204);
  await check(await request(projectPath, 'PROPFIND', { ...davAuth, depth: '0' }), 401);
  const remaining = await (await check(await request(api + '/keys', 'GET', browser), 200)).json();
  assert.deepEqual(remaining.keys.map((item) => item.id), [reader.id]);
  assert.equal(remaining.keys[0].secret, undefined);
});
