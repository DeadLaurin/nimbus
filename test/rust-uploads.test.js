import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const rust = process.env.NIMBUS_TEST_BIN;

test('Rust handles ShareX, encrypted ranges, folder drops and resumable uploads', {
  skip: !rust && 'set NIMBUS_TEST_BIN to the compiled Rust binary',
  timeout: 35000,
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nimbus-uploads-'));
  let server;
  let base;
  let db;
  async function stop() {
    if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, 'exit', { signal: AbortSignal.timeout(6000) });
    server.kill('SIGTERM');
    await exited;
  }
  t.after(async () => {
    db?.close();
    await stop();
    await rm(root, { force: true, recursive: true });
  });

  async function start() {
    server = spawn(path.resolve(rust), ['serve', '--port', '0', '--data-dir', root], {
      env: {
        ...process.env, HOST: '127.0.0.1', PUBLIC_URL: '', NIMBUS_SECRET: '',
        NIMBUS_SECURE_COOKIES: '0', NIMBUS_MAX_UPLOAD_BYTES: String(4 * 1024 * 1024), NIMBUS_PUBLIC_UPLOADS: 'false',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const lines = createInterface({ input: server.stderr });
    try {
      const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(6000) });
      const address = line.match(/listening on (127\.0\.0\.1:\d+)$/)?.[1];
      assert.ok(address, line);
      base = 'http://' + address;
    } finally {
      lines.close();
      server.stderr.resume();
    }
  }

  await start();
  const request = (route, options = {}) => fetch(base + route, {
    redirect: 'manual', signal: AbortSignal.timeout(12000), ...options,
  });
  const post = (route, body, headers = {}) => request(route, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const upload = (route, bytes, headers = {}, name = 'example.txt', mime = 'text/plain') => {
    const body = new FormData();
    body.append('file', new Blob([bytes], { type: mime }), name);
    return request(route, { method: 'POST', body, headers });
  };

  const setup = await post('/api/setup', { username: 'owner', password: 'uploads-fixture-password' });
  assert.equal(setup.status, 201);
  const cookie = setup.headers.get('set-cookie').split(';')[0];
  const tokenResult = await post('/api/tokens', { name: 'ShareX' }, { cookie });
  assert.equal(tokenResult.status, 201);
  const { token } = await tokenResult.json();
  const auth = { authorization: 'Bearer ' + token.secret };
  assert.equal((await request('/api/config', { headers: auth })).status, 200);
  assert.equal((await upload('/api/upload', 'hello')).status, 401);

  const first = await upload('/api/upload', 'hello', {
    ...auth, 'x-zipline-format': 'name', 'x-zipline-extensionless': 'true',
  });
  assert.equal(first.status, 200, await first.clone().text());
  const firstBody = await first.json();
  const file = firstBody.files[0];
  assert.equal(file.name, 'example.txt');
  assert.equal(file.path, '/u/example');
  assert.equal(await (await request(file.path)).text(), 'hello');

  const plain = await upload('/api/upload', 'preview', {
    ...auth, 'x-zipline-no-json': 'true', 'x-nimbus-share-mode': 'preview', 'x-zipline-filename': 'new.txt',
  });
  assert.equal(plain.status, 200);
  assert.equal(await plain.text(), base + '/p/new.txt');

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgYGAAAAAEAAGjChXjAAAAAElFTkSuQmCC', 'base64');
  const image = await upload('/api/upload', png, auth, 'pixel.png', 'image/png');
  assert.equal(image.status, 200, await image.clone().text());
  const pixel = (await image.json()).files[0];
  assert.equal(pixel.width, 1);
  assert.equal(pixel.height, 1);
  assert.equal((await fetch(pixel.thumbnailUrl)).headers.get('content-type'), 'image/webp');

  const data = Buffer.alloc(1024 * 1024 + 30, 65);
  data.set(Buffer.from('cross-frame'), 1024 * 1024 - 5);
  const encrypted = await upload('/api/upload', data, { ...auth, 'x-nimbus-encrypt': 'true' }, 'secret.bin', 'application/octet-stream');
  assert.equal(encrypted.status, 200, await encrypted.clone().text());
  const protectedFile = (await encrypted.json()).files[0];
  assert.equal(protectedFile.encrypted, true);
  assert.equal((await readFile(path.join(root, 'uploads', protectedFile.name))).subarray(0, 8).toString(), 'SILOENC2');
  const range = await request(protectedFile.path, { headers: { range: 'bytes=1048571-1048581' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'cross-frame');
  const full = Buffer.from(await (await request(protectedFile.path)).arrayBuffer());
  assert.deepEqual(full, data);

  db = new DatabaseSync(path.join(root, 'nimbus.db'));
  const now = new Date().toISOString();
  db.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('blocked_file_types','exe',?)").run(now);
  assert.equal((await upload('/api/upload', 'MZdisguised', auth)).status, 415);
  const begin = await upload('/api/upload/partial', 'abc', {
    ...auth, 'content-range': 'bytes 0-2/9', 'x-zipline-p-filename': 'joined.txt',
  });
  assert.equal(begin.status, 200, await begin.clone().text());
  const initial = await begin.json();
  assert.equal(initial.partialSuccess, true);
  const incomplete = await request('/api/user/files/incomplete', { headers: auth });
  assert.equal((await incomplete.json()).files[0].received, 3);

  // Simulate bytes left on disk by a crash before the offset was committed.
  const pending = db.prepare('SELECT path FROM partial_uploads').get();
  await stop();
  await appendFile(pending.path, 'uncommitted');
  await start();
  const middle = await upload('/api/upload/partial', 'def', {
    ...auth, 'content-range': 'bytes 3-5/9', 'x-zipline-p-token': initial.partialToken,
  });
  assert.equal(middle.status, 200, await middle.clone().text());
  const next = await middle.json();
  assert.notEqual(next.partialToken, initial.partialToken);
  assert.equal((await upload('/api/upload/partial', 'def', {
    ...auth, 'content-range': 'bytes 3-5/9', 'x-zipline-p-token': initial.partialToken,
  })).status, 410);
  const complete = await upload('/api/upload/partial', 'ghi', {
    ...auth, 'content-range': 'bytes 6-8/9', 'x-zipline-p-token': next.partialToken, 'x-zipline-p-lastchunk': 'true',
  });
  assert.equal(complete.status, 200, await complete.clone().text());
  assert.equal(await (await request((await complete.json()).files[0].path)).text(), 'abcdefghi');
  assert.deepEqual(await readdir(path.join(root, 'partials')), []);

  const created = await post('/api/folders', { name: 'Folder drop', color: 'green' }, { cookie });
  assert.equal(created.status, 201);
  const { folder: originalFolder } = await created.json();
  const configure = async (body) => request('/api/folders/' + originalFolder.id, {
    method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const shared = await configure({ isPublic: true, publicUpload: true, uploadMaxFiles: 1 });
  assert.equal(shared.status, 200);
  const { folder: sharedFolder } = await shared.json();
  const dropToken = new URL(sharedFolder.uploadUrl).pathname.split('/').at(-1);
  const dropped = await upload('/api/public/folders/' + dropToken + '/upload', 'guest drop');
  assert.equal(dropped.status, 200, await dropped.clone().text());
  const drop = await dropped.json();
  assert.equal(drop.files[0].folderId, originalFolder.id);
  assert.equal(drop.folder.open, false);
  assert.equal((await upload('/api/public/folders/' + dropToken + '/upload', 'more')).status, 403);
  const rotated = await configure({ rotateUploadToken: true });
  assert.notEqual((await rotated.json()).folder.uploadUrl, sharedFolder.uploadUrl);
  assert.equal((await request('/api/public/folders/' + dropToken)).status, 404);

  const preferences = await request('/api/auth/preferences', {
    method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ encrypt_uploads: true }),
  });
  assert.equal(preferences.status, 200);
  const inherited = await upload('/api/upload', 'encrypted by default', auth);
  assert.equal((await inherited.json()).files[0].encrypted, true);
  const overridden = await upload('/api/upload', 'encrypted opt-out', { ...auth, 'x-nimbus-encrypt': 'false' });
  assert.equal((await overridden.json()).files[0].encrypted, false);

  const tmp = await readdir(path.join(root, 'tmp'));
  assert.deepEqual(tmp, []);
});
