import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { generateTotp } from './helpers/totp.js';

const port = 3942;
const rustBinary = process.env.NIMBUS_TEST_BIN || 'backend/target/debug/nimbus';
const base = `http://localhost:${port}`;
let server;
let dataDir;
let logs = '';
let adminCookie = '';
let adminId = '';
let aliceCookie = '';
let aliceId = '';
let adminFileId = '';
let aliceFileId = '';
let aliceFileUrl = '';
let publicFileUrl = '';
let bobId = '';
let reportId = '';
let totpSecret = '';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function firstCookie(response) {
  const raw = response.headers.getSetCookie?.() || [];
  const header = raw[0] || response.headers.get('set-cookie') || '';
  return header.split(';')[0];
}

async function waitForServer() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch {
      // Booting.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Server did not start. Logs:\n${logs}`);
}

async function api(pathname, init = {}) {
  return fetch(`${base}${pathname}`, init);
}

async function json(pathname, init = {}) {
  const response = await api(pathname, init);
  const body = await response.json().catch(() => null);
  return { response, body };
}

function auth(cookie, extra = {}) {
  return { cookie, ...extra };
}

before(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'nimbus-v2-test-'));
  const executable = path.resolve(rustBinary);
  const args = ['serve'];
  server = spawn(executable, args, {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      PUBLIC_URL: base,
      NIMBUS_PUBLIC_UPLOADS: 'false',
      NIMBUS_MAX_UPLOAD_BYTES: String(2 * 1024 * 1024),
      NIMBUS_STORAGE_QUOTA_BYTES: String(20 * 1024 * 1024),
      NIMBUS_LOG_LEVEL: 'debug',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (chunk) => {
    logs += chunk.toString();
  });
  server.stderr.on('data', (chunk) => {
    logs += chunk.toString();
  });
  await waitForServer();
});

after(async () => {
  if (server && !server.killed) {
    server.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

test('first run requires setup and starts with zero users', async () => {
  const health = await json('/api/health');
  assert.equal(health.response.status, 200);
  assert.equal(health.body.setupRequired, true);
  const bootstrap = await json('/api/bootstrap');
  assert.equal(bootstrap.body.setupRequired, true);
  assert.equal(bootstrap.body.passkeysAvailable, false);
  const me = await api('/api/auth/me');
  assert.equal(me.status, 401);
  const demo = await api('/api/auth/demo', { method: 'POST' });
  assert.equal(demo.status, 404);
});

test('setup creates the owner account and signs it in', async () => {
  const result = await json('/api/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'owner',
      password: 'owner-password-123',
      displayName: 'Owner',
      email: 'owner@example.com',
      siteName: 'Nimbus Test',
      siteUrl: base,
      caddyMode: 'none',
    }),
  });
  assert.equal(result.response.status, 201);
  assert.equal(result.body.user.role, 'admin');
  adminId = result.body.user.id;
  adminCookie = firstCookie(result.response);
  assert.match(adminCookie, /^nimbus_session=/);
  const bootstrap = await json('/api/bootstrap');
  assert.equal(bootstrap.body.setupRequired, false);
  assert.equal(bootstrap.body.name, 'Nimbus Test');
  const me = await json('/api/auth/me', { headers: { cookie: adminCookie } });
  assert.equal(me.body.user.username, 'owner');
});

test('session login works after setup', async () => {
  const result = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'owner-password-123' }),
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.user.id, adminId);
  adminCookie = firstCookie(result.response);
});

test('admin creates a limited member account', async () => {
  const result = await json('/api/admin/users', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      username: 'alice',
      password: 'alice-password-123',
      email: 'alice@example.com',
      role: 'user',
      quotaBytes: 1024 * 1024,
      maxUploadBytes: 512 * 1024,
      fileLimit: 3,
    }),
  });
  assert.equal(result.response.status, 201);
  aliceId = result.body.user.id;
  assert.equal(result.body.user.quotaBytes, 1024 * 1024);
  assert.equal(result.body.user.maxUploadBytes, 512 * 1024);
  const users = await json('/api/admin/users', { headers: { cookie: adminCookie } });
  assert.equal(users.body.total, 2);
});

test('member login and upload limits are enforced', async () => {
  const login = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-password-123' }),
  });
  assert.equal(login.response.status, 200);
  aliceCookie = firstCookie(login.response);

  const form = new FormData();
  form.append('file', new Blob([Buffer.from('alice file')], { type: 'text/plain' }), 'alice.txt');
  const upload = await json('/api/upload', {
    method: 'POST',
    headers: { cookie: aliceCookie },
    body: form,
  });
  assert.equal(upload.response.status, 200);
  aliceFileId = upload.body.files[0].id;
  aliceFileUrl = upload.body.files[0].url;

  const bigForm = new FormData();
  bigForm.append('file', new Blob([Buffer.alloc(600 * 1024, 65)], { type: 'text/plain' }), 'big.txt');
  const tooBig = await json('/api/upload', {
    method: 'POST',
    headers: { cookie: aliceCookie },
    body: bigForm,
  });
  assert.equal(tooBig.response.status, 413);
  assert.match(tooBig.body.error, /too big/);
});

test('admin file visibility is one-way', async () => {
  const ownerForm = new FormData();
  ownerForm.append('file', new Blob([png], { type: 'image/png' }), 'owner.png');
  const ownerUpload = await json('/api/upload', {
    method: 'POST',
    headers: { cookie: adminCookie },
    body: ownerForm,
  });
  assert.equal(ownerUpload.response.status, 200);
  adminFileId = ownerUpload.body.files[0].id;

  const adminList = await json('/api/files', { headers: { cookie: adminCookie } });
  assert.equal(adminList.body.total, 2);
  assert.deepEqual(new Set(adminList.body.files.map((file) => file.ownerName)), new Set(['owner', 'alice']));

  const aliceList = await json('/api/files', { headers: { cookie: aliceCookie } });
  assert.equal(aliceList.body.total, 1);
  assert.equal(aliceList.body.files[0].ownerName, 'alice');

  const denied = await api(`/api/files/${adminFileId}`, { headers: { cookie: aliceCookie } });
  assert.equal(denied.status, 404);
  const adminView = await api(`/api/files/${adminFileId}`, { headers: { cookie: adminCookie } });
  assert.equal(adminView.status, 200);
});

test('reports flow from member to admin with a resolution note', async () => {
  const create = await json('/api/reports', {
    method: 'POST',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      fileId: adminFileId,
      reason: 'privacy',
      details: 'Contains something private.',
    }),
  });
  assert.equal(create.response.status, 201);
  reportId = create.body.report.id;

  const duplicate = await api('/api/reports', {
    method: 'POST',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ fileId: adminFileId, reason: 'privacy' }),
  });
  assert.equal(duplicate.status, 409);

  const queue = await json('/api/admin/reports?status=open', { headers: { cookie: adminCookie } });
  assert.equal(queue.body.total, 1);
  assert.equal(queue.body.reports[0].reporter.username, 'alice');

  const review = await json(`/api/admin/reports/${reportId}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ status: 'resolved', resolutionNote: 'Handled by the owner.' }),
  });
  assert.equal(review.response.status, 200);

  const mine = await json('/api/reports', { headers: { cookie: aliceCookie } });
  assert.equal(mine.body.reports[0].status, 'resolved');
  assert.equal(mine.body.reports[0].resolutionNote, 'Handled by the owner.');
});

test('locked accounts cannot use sessions or sign in', async () => {
  const lock = await json(`/api/admin/users/${aliceId}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ status: 'locked', lockedReason: 'Review needed' }),
  });
  assert.equal(lock.response.status, 200);

  const session = await api('/api/auth/me', { headers: { cookie: aliceCookie } });
  assert.equal(session.status, 401);

  const login = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-password-123' }),
  });
  assert.equal(login.response.status, 423);
  assert.match(login.body.error, /locked/);

  const unlock = await json(`/api/admin/users/${aliceId}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(unlock.response.status, 200);
  const relogin = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-password-123' }),
  });
  assert.equal(relogin.response.status, 200);
  aliceCookie = firstCookie(relogin.response);
});

test('user preferences round-trip and drive config', async () => {
  const patch = await json('/api/auth/preferences', {
    method: 'PATCH',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      declutter: true,
      default_expiry: '7d',
      default_max_views: 12,
      default_folder_id: '',
    }),
  });
  assert.equal(patch.response.status, 200);
  assert.equal(patch.body.preferences.declutter, true);
  const me = await json('/api/auth/me', { headers: { cookie: aliceCookie } });
  assert.equal(me.body.user.preferences.default_expiry, '7d');
  assert.equal(me.body.user.preferences.default_max_views, 12);
});

test('chunked uploads still work for limited accounts', async () => {
  const payload = Buffer.from('chunked content');
  const firstForm = new FormData();
  firstForm.append('file', new Blob([payload.subarray(0, 7)]), 'one');
  const first = await json('/api/upload/partial', {
    method: 'POST',
    headers: {
      cookie: aliceCookie,
      'Content-Range': `bytes 0-6/${payload.length}`,
      'x-zipline-p-filename': 'chunked.txt',
      'x-zipline-p-content-type': 'text/plain',
      'x-zipline-p-lastchunk': 'false',
    },
    body: firstForm,
  });
  assert.equal(first.response.status, 200);
  assert.ok(first.body.partialToken);

  const secondForm = new FormData();
  secondForm.append('file', new Blob([payload.subarray(7)]), 'two');
  const second = await json('/api/upload/partial', {
    method: 'POST',
    headers: {
      cookie: aliceCookie,
      'Content-Range': `bytes 7-${payload.length - 1}/${payload.length}`,
      'x-zipline-p-filename': 'chunked.txt',
      'x-zipline-p-content-type': 'text/plain',
      'x-zipline-p-lastchunk': 'true',
      'x-zipline-p-token': first.body.partialToken,
    },
    body: secondForm,
  });
  assert.equal(second.response.status, 200);
  assert.equal(second.body.files[0].size, payload.length);
});

test('two-factor setup, challenge, verification, recovery, and disable', async () => {
  const setup = await json('/api/auth/2fa/setup', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: '{}',
  });
  assert.equal(setup.response.status, 200);
  totpSecret = setup.body.secret;
  assert.ok(setup.body.qrDataUrl.startsWith('data:image/png;base64,'));
  const enable = await json('/api/auth/2fa/enable', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ code: generateTotp(totpSecret) }),
  });
  assert.equal(enable.response.status, 200);
  assert.equal(enable.body.recoveryCodes.length, 8);

  await api('/api/auth/logout', { method: 'POST', headers: { cookie: adminCookie } });
  const login = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'owner-password-123' }),
  });
  assert.equal(login.body.requires2fa, true);
  assert.ok(login.body.challengeId);

  const verify = await json('/api/auth/2fa/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      challengeId: login.body.challengeId,
      code: generateTotp(totpSecret),
    }),
  });
  assert.equal(verify.response.status, 200);
  adminCookie = firstCookie(verify.response);

  await api('/api/auth/logout', { method: 'POST', headers: { cookie: adminCookie } });
  const recoveryLogin = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'owner-password-123' }),
  });
  const recoveryVerify = await json('/api/auth/2fa/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      challengeId: recoveryLogin.body.challengeId,
      recoveryCode: enable.body.recoveryCodes[0],
    }),
  });
  assert.equal(recoveryVerify.response.status, 200);
  adminCookie = firstCookie(recoveryVerify.response);
  const security = await json('/api/auth/security', { headers: { cookie: adminCookie } });
  assert.equal(security.body.recoveryCodesRemaining, 7);

  const disable = await json('/api/auth/2fa/disable', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      password: 'owner-password-123',
      code: generateTotp(totpSecret),
    }),
  });
  assert.equal(disable.response.status, 200);
});

test('passkey option endpoints are available', async () => {
  const registration = await json('/api/auth/passkeys/options', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: '{}',
  });
  assert.equal(registration.response.status, 200);
  assert.ok(registration.body.options.challenge);
  assert.ok(registration.body.challengeId);

  const authentication = await json('/api/auth/passkeys/authenticate/options', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(authentication.response.status, 200);
  assert.ok(authentication.body.options.challenge);
});

test('api tokens authorize uploads and can be revoked', async () => {
  const create = await json('/api/tokens', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ name: 'test client' }),
  });
  assert.equal(create.response.status, 201);
  const token = create.body.token.secret;
  const form = new FormData();
  form.append('file', new Blob(['token file'], { type: 'text/plain' }), 'token.txt');
  const upload = await api('/api/upload', {
    method: 'POST',
    headers: { authorization: token },
    body: form,
  });
  assert.equal(upload.status, 200);
  const adminDenied = await api('/api/admin/settings', { headers: { authorization: token } });
  assert.equal(adminDenied.status, 403);
  const securityDenied = await api('/api/auth/2fa/setup', {
    method: 'POST',
    headers: { authorization: token, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(securityDenied.status, 403);
  const revoke = await api(`/api/tokens/${create.body.token.id}`, {
    method: 'DELETE',
    headers: { cookie: adminCookie },
  });
  assert.equal(revoke.status, 200);
});

test('short links can be edited, locked, disabled, and deleted', async () => {
  const created = await json('/api/short-links', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      url: 'https://example.com/one',
      title: 'Campaign',
      code: 'campaign1',
      maxClicks: 5,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }),
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.link.code, 'campaign1');
  assert.equal(created.body.link.title, 'Campaign');
  const id = created.body.link.id;
  const locked = await json(`/api/short-links/${id}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ locked: true }),
  });
  assert.equal(locked.response.status, 200);
  assert.equal(locked.body.link.locked, true);
  const blocked = await json(`/api/short-links/${id}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ url: 'https://example.com/two' }),
  });
  assert.equal(blocked.response.status, 423);
  const disabled = await json(`/api/short-links/${id}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ active: false, locked: false }),
  });
  assert.equal(disabled.response.status, 200);
  assert.equal(disabled.body.link.active, false);
  const redirect = await api('/s/campaign1', { redirect: 'manual' });
  assert.equal(redirect.status, 410);
  const deleted = await api(`/api/short-links/${id}`, {
    method: 'DELETE',
    headers: { cookie: adminCookie },
  });
  assert.equal(deleted.status, 200);
});

test('public status endpoint reports service health without secrets', async () => {
  const status = await json('/api/status');
  assert.equal(status.response.status, 200);
  assert.equal(status.body.ok, true);
  assert.equal(typeof status.body.version, 'string');
  assert.equal(status.body.database.ok, true);
  assert.equal(typeof status.body.storage.ok, 'boolean');
  assert.equal(status.body.counts.activeUsers >= 1, true);
  assert.equal(status.body.hasOwnProperty('githubToken'), false);
});

test('backups create, list, download, and delete', async () => {
  const create = await json('/api/admin/backups', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ label: 'test' }),
  });
  assert.equal(create.response.status, 201);
  const name = create.body.backup.name;
  const list = await json('/api/admin/backups', { headers: { cookie: adminCookie } });
  assert.ok(list.body.backups.some((backup) => backup.name === name));
  const download = await api(`/api/admin/backups/${encodeURIComponent(name)}/download`, {
    headers: { cookie: adminCookie },
  });
  assert.equal(download.status, 200);
  assert.ok(Number(download.headers.get('content-length') || 0) > 100);
  const del = await api(`/api/admin/backups/${encodeURIComponent(name)}`, {
    method: 'DELETE',
    headers: { cookie: adminCookie },
  });
  assert.equal(del.status, 200);
});

test('per-user backups create, download, and delete', async () => {
  const create = await json(`/api/admin/backups/user/${aliceId}`, {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ label: 'alice' }),
  });
  assert.equal(create.response.status, 201);
  assert.match(create.body.backup.name, /-user-alice/);
  assert.equal(create.body.backup.manifest.kind, 'user');
  assert.equal(create.body.backup.manifest.user.id, aliceId);
  const download = await api(`/api/admin/backups/${encodeURIComponent(create.body.backup.name)}/download`, {
    headers: { cookie: adminCookie },
  });
  assert.equal(download.status, 200);
  assert.ok(Number(download.headers.get('content-length') || 0) > 100);
  const del = await api(`/api/admin/backups/${encodeURIComponent(create.body.backup.name)}`, {
    method: 'DELETE',
    headers: { cookie: adminCookie },
  });
  assert.equal(del.response?.status || del.status, 200);
});

test('server-wide and personal statistics include views and charts', async () => {
  const view = await api(new URL(aliceFileUrl).pathname);
  assert.equal(view.status, 200);
  const stats = await json('/api/admin/stats?range=all', { headers: { cookie: adminCookie } });
  assert.equal(stats.response.status, 200);
  assert.equal(stats.body.totals.range, 'all');
  assert.ok(stats.body.series.length >= 1);
  assert.ok(stats.body.totals.users >= 2);
  assert.ok(stats.body.totals.files >= 1);
  assert.ok(stats.body.series.length >= 1);
  assert.ok(stats.body.series.some((point) => point.views > 0));
  assert.ok(stats.body.users.some((user) => user.username === 'alice'));
  assert.ok(Array.isArray(stats.body.topFiles));
  const personal = await json('/api/stats?scope=mine', { headers: { cookie: aliceCookie } });
  assert.equal(personal.response.status, 200);
  assert.equal(personal.body.series.length, 7);
  assert.equal(personal.body.scope, 'mine');
});

test('folders can be published and unpublished', async () => {
  const created = await json('/api/folders', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ name: 'Public folder', color: 'sky' }),
  });
  assert.equal(created.response.status, 201);
  const id = created.body.folder.id;
  const published = await json(`/api/folders/${id}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ isPublic: true }),
  });
  assert.equal(published.response.status, 200);
  assert.equal(published.body.folder.isPublic, true);
  assert.match(published.body.folder.publicUrl, /\/f\//);
  const page = await api(`/f/${id}`);
  assert.equal(page.status, 200);
  const folderHtml = await page.text();
  assert.match(folderHtml, /Public folder/);
  assert.match(folderHtml, /class="brand" href="\/"/);
  const hidden = await json(`/api/folders/${id}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ isPublic: false }),
  });
  assert.equal(hidden.response.status, 200);
  const missing = await api(`/f/${id}`);
  assert.equal(missing.status, 404);
});

test('public folder uploads respect folder and admin limits', async () => {
  const settings = await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      folder_public_uploads: true,
      folder_public_upload_max_bytes: 1024 * 1024,
      folder_public_upload_max_files: 5,
      folder_public_upload_max_days: 30,
    }),
  });
  assert.equal(settings.response.status, 200);

  const relaxed = await json(`/api/admin/users/${aliceId}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ quotaBytes: 10 * 1024 * 1024, maxUploadBytes: 1024 * 1024, fileLimit: 20 }),
  });
  assert.equal(relaxed.response.status, 200);

  const created = await json('/api/folders', {
    method: 'POST',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ name: 'Drop folder', color: 'green' }),
  });
  assert.equal(created.response.status, 201);
  const folderId = created.body.folder.id;

  const closesAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const enabled = await json(`/api/folders/${folderId}`, {
    method: 'PATCH',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ publicUpload: true, uploadMaxFiles: 2, uploadClosesAt: closesAt }),
  });
  assert.equal(enabled.response.status, 200);
  assert.equal(enabled.body.folder.publicUpload, true);
  assert.equal(enabled.body.folder.uploadOpen, true);
  assert.equal(enabled.body.folder.uploadMaxFiles, 2);
  assert.match(enabled.body.folder.uploadUrl, /\/d\//);
  const token = enabled.body.folder.uploadUrl.split('/d/')[1];

  const status = await json(`/api/public/folders/${token}`);
  assert.equal(status.response.status, 200);
  assert.equal(status.body.folder.open, true);
  assert.equal(status.body.folder.maxFiles, 2);

  async function drop(name, bytes = png, type = 'image/png') {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type }), name);
    return json(`/api/public/folders/${token}/upload`, { method: 'POST', body: form });
  }

  const first = await drop('drop-one.png');
  assert.equal(first.response.status, 200);
  assert.equal(first.body.folder.uploadedFiles, 1);
  assert.equal(first.body.files[0].folderId, folderId);
  assert.equal(first.body.files[0].ownerName, 'alice');
  const second = await drop('drop-two.png');
  assert.equal(second.response.status, 200);
  assert.equal(second.body.folder.uploadedFiles, 2);

  const full = await drop('drop-three.png');
  assert.equal(full.response.status, 403);
  assert.equal(full.body.reason, 'full');

  const past = await json(`/api/folders/${folderId}`, {
    method: 'PATCH',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ uploadMaxFiles: 0, uploadClosesAt: new Date(Date.now() - 1000).toISOString() }),
  });
  assert.equal(past.response.status, 200);
  assert.equal(past.body.folder.uploadOpen, false);
  assert.equal((await drop('drop-closed.png')).response.status, 403);

  const tooLong = await json(`/api/folders/${folderId}`, {
    method: 'PATCH',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ uploadClosesAt: new Date(Date.now() + 60 * 86_400_000).toISOString() }),
  });
  assert.equal(tooLong.response.status, 400);

  const rotated = await json(`/api/folders/${folderId}`, {
    method: 'PATCH',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      uploadClosesAt: new Date(Date.now() + 86_400_000).toISOString(),
      rotateUploadToken: true,
    }),
  });
  assert.equal(rotated.response.status, 200);
  assert.notEqual(rotated.body.folder.uploadUrl, enabled.body.folder.uploadUrl);
  assert.equal((await api(`/api/public/folders/${token}`)).status, 404);

  const disabled = await json(`/api/folders/${folderId}`, {
    method: 'PATCH',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ publicUpload: false }),
  });
  assert.equal(disabled.response.status, 200);
  assert.equal(disabled.body.folder.publicUpload, false);
  assert.equal(disabled.body.folder.uploadUrl, null);

  await json(`/api/folders/${folderId}`, {
    method: 'PATCH',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ publicUpload: true }),
  });
  const folderRow = await json('/api/folders', { headers: { cookie: aliceCookie } });
  const current = folderRow.body.folders.find((folder) => folder.id === folderId);
  const currentToken = current.uploadUrl.split('/d/')[1];

  const globalOff = await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ folder_public_uploads: false }),
  });
  assert.equal(globalOff.response.status, 200);
  const closedStatus = await json(`/api/public/folders/${currentToken}`);
  assert.equal(closedStatus.body.folder.open, false);
  assert.equal(closedStatus.body.folder.reason, 'disabled');
  const closedForm = new FormData();
  closedForm.append('file', new Blob([png], { type: 'image/png' }), 'closed.png');
  const closedUpload = await json(`/api/public/folders/${currentToken}/upload`, {
    method: 'POST',
    body: closedForm,
  });
  assert.equal(closedUpload.response.status, 403);
  assert.equal(closedUpload.body.reason, 'disabled');

  await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      folder_public_uploads: true,
      folder_public_upload_max_bytes: 0,
      folder_public_upload_max_files: 0,
      folder_public_upload_max_days: 0,
    }),
  });

  const aliceList = await json('/api/files', { headers: { cookie: aliceCookie } });
  assert.ok(aliceList.body.files.some((file) => file.folderId === folderId));
});

test('blocked upload types are rejected until cleared', async () => {
  const blocked = await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ blocked_file_types: 'exe, application/x-msdownload' }),
  });
  assert.equal(blocked.response.status, 200);
  const form = new FormData();
  form.append('file', new Blob([Buffer.from('not really an exe')], { type: 'application/x-msdownload' }), 'evil.exe');
  const upload = await json('/api/upload', {
    method: 'POST',
    headers: { cookie: adminCookie },
    body: form,
  });
  assert.equal(upload.response.status, 415);
  assert.match(upload.body.error, /blocked/);
  const disguised = new FormData();
  disguised.append('file', new Blob([Buffer.from('renamed')], { type: 'text/plain' }), 'notes.txt');
  const disguisedUpload = await json('/api/upload', {
    method: 'POST',
    headers: { cookie: adminCookie, 'x-zipline-file-extension': 'exe' },
    body: disguised,
  });
  assert.equal(disguisedUpload.response.status, 415);
  const allowed = new FormData();
  allowed.append('file', new Blob([Buffer.from('rename me')], { type: 'text/plain' }), 'rename-me.txt');
  const allowedUpload = await json('/api/upload', {
    method: 'POST',
    headers: { cookie: adminCookie },
    body: allowed,
  });
  assert.equal(allowedUpload.response.status, 200);
  const renameBlocked = await json(`/api/files/${allowedUpload.body.files[0].id}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ originalName: 'renamed.exe' }),
  });
  assert.equal(renameBlocked.response.status, 415);
  await api(`/api/files/${allowedUpload.body.files[0].id}`, { method: 'DELETE', headers: { cookie: adminCookie } });
  const clear = await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ blocked_file_types: '' }),
  });
  assert.equal(clear.response.status, 200);
});

test('site settings, logs, caddy status, and update guard are admin-only', async () => {
  const denied = await api('/api/admin/settings', { headers: { cookie: aliceCookie } });
  assert.equal(denied.status, 403);

  const patch = await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ site_name: 'Nimbus Updated', max_users: 50, chunk_size_bytes: 2 * 1024 * 1024 }),
  });
  assert.equal(patch.response.status, 200);
  assert.equal(patch.body.settings.site_name, 'Nimbus Updated');
  assert.equal(patch.body.settings.chunk_size_bytes, String(2 * 1024 * 1024));
  const badUpdate = await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ update_remote: '--upload-pack=/bin/sh' }),
  });
  assert.equal(badUpdate.response.status, 400);
  const bootstrap = await json('/api/bootstrap');
  assert.equal(bootstrap.body.chunkSize, 2 * 1024 * 1024);

  const logsResponse = await json('/api/admin/logs?limit=20', { headers: { cookie: adminCookie } });
  assert.equal(logsResponse.response.status, 200);
  assert.ok(Array.isArray(logsResponse.body.entries));
  assert.ok(logsResponse.body.entries.length > 0);
  const logDownload = await api('/api/admin/logs/download', { headers: { cookie: adminCookie } });
  assert.equal(logDownload.status, 200);
  assert.ok(Number(logDownload.headers.get('content-length') || 0) > 0);

  const caddy = await json('/api/admin/caddy', { headers: { cookie: adminCookie } });
  assert.equal(caddy.response.status, 200);
  assert.equal(caddy.body.caddy.mode, 'none');

  const update = await json('/api/admin/update', { headers: { cookie: adminCookie } });
  assert.equal(update.response.status, 200);
  assert.equal(update.body.enabled, false);
  const apply = await api('/api/admin/update/apply', {
    method: 'POST',
    headers: { cookie: adminCookie },
  });
  assert.equal(apply.status, 403);
});

test('admin can reset a member password and security factors', async () => {
  const reset = await json(`/api/admin/users/${aliceId}/password`, {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ password: 'alice-new-password-123' }),
  });
  assert.equal(reset.response.status, 200);
  const login = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-new-password-123' }),
  });
  assert.equal(login.response.status, 200);
  assert.equal(login.body.user.mustChangePassword, true);
  const security = await json(`/api/admin/users/${aliceId}/security/reset`, {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: '{}',
  });
  assert.equal(security.response.status, 200);
});


test('file sharing settings can be changed and passwords removed', async () => {
  const login = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-new-password-123' }),
  });
  assert.equal(login.response.status, 200);
  aliceCookie = firstCookie(login.response);
  const forced = await api('/api/files', { headers: { cookie: aliceCookie } });
  assert.equal(forced.status, 428);
  const changed = await json('/api/auth/password', {
    method: 'POST',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ currentPassword: 'alice-new-password-123', newPassword: 'alice-final-password-123' }),
  });
  assert.equal(changed.response.status, 200);
  const relogin = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-final-password-123' }),
  });
  assert.equal(relogin.response.status, 200);
  aliceCookie = firstCookie(relogin.response);
  const set = await json(`/api/files/${aliceFileId}`, {
    method: 'PATCH',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      originalName: 'renamed-alice.txt',
      password: 'file-password-123',
      maxViews: 4,
      deletesAt: '1d',
      folderId: '',
    }),
  });
  assert.equal(set.response.status, 200);
  assert.equal(set.body.file.originalName, 'renamed-alice.txt');
  assert.equal(set.body.file.protected, true);
  assert.equal(set.body.file.maxViews, 4);
  assert.ok(set.body.file.expiresAt);
  const clear = await json(`/api/files/${aliceFileId}`, {
    method: 'PATCH',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ password: '', maxViews: 0, expiresAt: null }),
  });
  assert.equal(clear.response.status, 200);
  assert.equal(clear.body.file.protected, false);
  assert.equal(clear.body.file.maxViews, 0);
  assert.equal(clear.body.file.expiresAt, null);
});

test('upload IP is attached and exposed only to admins', async () => {
  const adminList = await json('/api/files', { headers: { cookie: adminCookie } });
  const adminEntry = adminList.body.files.find((file) => file.id === aliceFileId);
  assert.ok(adminEntry.uploadIp);
  const aliceList = await json('/api/files', { headers: { cookie: aliceCookie } });
  const aliceEntry = aliceList.body.files.find((file) => file.id === aliceFileId);
  assert.equal(aliceEntry.uploadIp, undefined);
});

test('admin can quarantine and release a sketchy file', async () => {
  const target = await json('/api/admin/files/' + aliceFileId + '/quarantine', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ reason: 'unsolicited executable' }),
  });
  assert.equal(target.response.status, 200);
  assert.equal(target.body.file.quarantined, true);
  assert.equal(target.body.file.quarantineReason, 'unsolicited executable');

  const aliceList = await json('/api/files', { headers: { cookie: aliceCookie } });
  assert.equal(aliceList.body.files.some((file) => file.id === aliceFileId), false);
  const ownerView = await api(`/api/files/${aliceFileId}`, { headers: { cookie: aliceCookie } });
  assert.equal(ownerView.status, 404);
  const publicRaw = await api(new URL(aliceFileUrl).pathname);
  assert.equal(publicRaw.status, 404);

  const adminList = await json('/api/files?quarantine=only', { headers: { cookie: adminCookie } });
  assert.ok(adminList.body.files.some((file) => file.id === aliceFileId));
  const queue = await json('/api/admin/quarantine', { headers: { cookie: adminCookie } });
  assert.ok(queue.body.files.some((file) => file.id === aliceFileId));

  const memberDenied = await api(`/api/admin/files/${aliceFileId}/quarantine`, {
    method: 'POST',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ reason: 'nope' }),
  });
  assert.equal(memberDenied.status, 403);

  const released = await json(`/api/admin/files/${aliceFileId}/quarantine`, {
    method: 'DELETE',
    headers: { cookie: adminCookie },
  });
  assert.equal(released.response.status, 200);
  assert.equal(released.body.file.quarantined, false);
  const aliceAgain = await json('/api/files', { headers: { cookie: aliceCookie } });
  assert.ok(aliceAgain.body.files.some((file) => file.id === aliceFileId));
});

test('invite links allow self registration once', async () => {
  const created = await json('/api/admin/invites', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ maxUses: 1, expiresInHours: 24, note: 'bob' }),
  });
  assert.equal(created.response.status, 201);
  assert.match(created.body.invite.link, /\/register\//);
  const code = created.body.invite.code;
  const valid = await json(`/api/invites/${code}`);
  assert.equal(valid.response.status, 200);
  assert.equal(valid.body.valid, true);
  const registered = await json(`/api/invites/${code}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'bob',
      password: 'bob-password-123',
      displayName: 'Bob',
      email: 'bob@example.com',
    }),
  });
  assert.equal(registered.response.status, 201);
  bobId = registered.body.user.id;
  assert.equal(registered.body.user.role, 'user');
  const reused = await json(`/api/invites/${code}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'bob2', password: 'bob2-password-123' }),
  });
  assert.equal(reused.response.status, 403);
});

test('public uploads use configured limits and log actions', async () => {
  const enabled = await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      public_uploads: true,
      public_max_upload_bytes: 1024,
      public_quota_bytes: 4096,
      public_file_limit: 4,
    }),
  });
  assert.equal(enabled.response.status, 200);
  const bootstrap = await json('/api/bootstrap');
  assert.equal(bootstrap.body.publicUploads, true);
  assert.equal(bootstrap.body.publicUploadLimits.maxUploadBytes, 1024);

  const form = new FormData();
  form.append('file', new Blob([Buffer.from('public upload')], { type: 'text/plain' }), 'public.txt');
  const upload = await json('/api/upload', { method: 'POST', body: form });
  assert.equal(upload.response.status, 200);
  publicFileUrl = upload.body.files[0].url;

  const big = new FormData();
  big.append('file', new Blob([Buffer.alloc(2048, 65)], { type: 'text/plain' }), 'public-big.txt');
  const tooBig = await json('/api/upload', { method: 'POST', body: big });
  assert.equal(tooBig.response.status, 413);

  const folder = await json('/api/folders', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ name: 'Public target', color: 'amber' }),
  });
  const injected = new FormData();
  injected.append('file', new Blob([Buffer.from('folder injection')], { type: 'text/plain' }), 'injected.txt');
  const injectedUpload = await json('/api/upload', {
    method: 'POST',
    headers: { 'x-zipline-folder': folder.body.folder.id },
    body: injected,
  });
  assert.equal(injectedUpload.response.status, 200);
  assert.equal(injectedUpload.body.files[0].folderId, null);
  const adminList = await json('/api/files', { headers: { cookie: adminCookie } });
  const publicFile = adminList.body.files.find((file) => file.url === publicFileUrl);
  assert.equal(publicFile.viaPublic, true);
  assert.ok(publicFile.uploadIp);

  const audit = await json('/api/admin/audit?limit=100', { headers: { cookie: adminCookie } });
  assert.equal(audit.response.status, 200);
  assert.ok(audit.body.entries.some((entry) => entry.action === 'POST /api/upload'));
});

test('lockdown blocks non-admin access and public files', async () => {
  const locked = await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ lockdown: true }),
  });
  assert.equal(locked.response.status, 200);
  const bootstrap = await json('/api/bootstrap');
  assert.equal(bootstrap.body.lockdown, true);
  assert.equal(bootstrap.body.publicUploads, false);
  const aliceMe = await api('/api/auth/me', { headers: { cookie: aliceCookie } });
  assert.equal(aliceMe.status, 401);
  const aliceLogin = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-final-password-123' }),
  });
  assert.equal(aliceLogin.response.status, 423);
  const adminMe = await api('/api/auth/me', { headers: { cookie: adminCookie } });
  assert.equal(adminMe.status, 200);
  const blockedFile = await api(new URL(publicFileUrl).pathname);
  assert.equal(blockedFile.status, 503);
  const publicUpload = new FormData();
  publicUpload.append('file', new Blob([Buffer.from('blocked')]), 'blocked.txt');
  const blockedUpload = await json('/api/upload', { method: 'POST', body: publicUpload });
  assert.equal(blockedUpload.response.status, 401);

  const unlocked = await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ lockdown: false, public_uploads: false }),
  });
  assert.equal(unlocked.response.status, 200);
  const after = await json('/api/bootstrap');
  assert.equal(after.body.lockdown, false);
});


test('profile pictures upload and serve', async () => {
  const form = new FormData();
  form.append('avatar', new Blob([png], { type: 'image/png' }), 'avatar.png');
  const uploaded = await json('/api/profile/avatar', {
    method: 'POST',
    headers: { cookie: adminCookie },
    body: form,
  });
  assert.equal(uploaded.response.status, 200);
  assert.match(uploaded.body.user.avatarUrl, /^\/api\/avatars\//);
  const image = await api(uploaded.body.user.avatarUrl);
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type') || '', /image\/webp/);
  const removed = await json('/api/profile/avatar', {
    method: 'DELETE',
    headers: { cookie: adminCookie },
  });
  assert.equal(removed.response.status, 200);
  assert.equal(removed.body.user.avatarUrl, null);
});

test('eight-character passwords are accepted', async () => {
  const created = await json('/api/admin/users', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ username: 'eightchar', password: '12345678', role: 'user' }),
  });
  assert.equal(created.response.status, 201);
  const login = await json('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'eightchar', password: '12345678' }),
  });
  assert.equal(login.response.status, 200);
  const removed = await json(`/api/admin/users/${created.body.user.id}`, {
    method: 'DELETE',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ confirmUsername: 'eightchar' }),
  });
  assert.equal(removed.response.status, 200);
});


test('original filenames and preview links work, and preview pages can be disabled', async () => {
  const preference = await json('/api/auth/preferences', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ default_link_mode: 'preview' }),
  });
  assert.equal(preference.response.status, 200);
  const form = new FormData();
  form.append('file', new Blob([png], { type: 'image/png' }), 'named-upload.png');
  const uploaded = await json('/api/upload', {
    method: 'POST',
    headers: {
      cookie: adminCookie,
      'x-zipline-format': 'name',
      'x-nimbus-strip-metadata': 'false',
    },
    body: form,
  });
  assert.equal(uploaded.response.status, 200);
  const file = uploaded.body.files[0];
  assert.match(file.name, /^named-upload/);
  assert.ok(file.previewUrl);
  assert.equal(file.rawUrl, file.url);
  assert.equal(file.shareUrl, file.previewUrl);
  const preview = await api(new URL(file.previewUrl).pathname);
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get('content-type') || '', /text\/html/);
  const previewHtml = await preview.text();
  assert.match(previewHtml, /<img src="\/u\//);
  assert.match(previewHtml, /class="brand" href="\/"/);
  assert.doesNotMatch(previewHtml, /class="pdf"/);
  assert.doesNotMatch(previewHtml, /nimbus-snow/);
  const setSnow = (cookie, snowfall, intensity) => json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(cookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ snowfall, snowfall_intensity: intensity }),
  });
  assert.equal((await setSnow(aliceCookie, true)).response.status, 403);
  assert.equal((await json('/api/bootstrap')).body.snowfall, false);
  assert.equal((await json('/api/bootstrap')).body.snowfallIntensity, 100);
  assert.equal((await setSnow(adminCookie, true, 801)).response.status, 400);
  assert.equal((await setSnow(adminCookie, true, 800)).body.settings.snowfall, '1');
  assert.equal((await json('/api/bootstrap')).body.snowfallIntensity, 800);
  assert.equal((await json('/api/bootstrap')).body.snowfall, true);
  const winter = await api(new URL(file.previewUrl).pathname);
  const winterHtml = await winter.text();
  assert.match(winterHtml, /<nimbus-snow data-intensity="800">/);
  const nonce = winterHtml.match(/<script nonce="([^"]+)" src="\/snow\.js\?v=2"/)?.[1];
  assert.ok(nonce);
  assert.ok(winter.headers.get('content-security-policy').includes(`script-src 'nonce-${nonce}'`));
  assert.equal((await setSnow(adminCookie, false, 100)).body.settings.snowfall, '0');
  assert.equal((await json('/api/bootstrap')).body.snowfall, false);

  const setFireworks = (cookie, fireworks) => json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(cookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ fireworks }),
  });
  assert.equal((await setFireworks(aliceCookie, true)).response.status, 403);
  assert.equal((await json('/api/bootstrap')).body.fireworks, false);
  assert.equal((await setFireworks(adminCookie, true)).body.settings.fireworks, '1');
  assert.equal((await json('/api/bootstrap')).body.fireworks, true);
  const newYear = await api(new URL(file.previewUrl).pathname);
  const newYearHtml = await newYear.text();
  assert.match(newYearHtml, /<nimbus-fireworks><\/nimbus-fireworks>/);
  const fireworksNonce = newYearHtml.match(/<script nonce="([^"]+)" src="\/fireworks\.js\?v=1"/)?.[1];
  assert.ok(fireworksNonce);
  assert.ok(newYear.headers.get('content-security-policy').includes(`script-src 'nonce-${fireworksNonce}'`));
  assert.equal((await setFireworks(adminCookie, false)).body.settings.fireworks, '0');
  assert.equal((await json('/api/bootstrap')).body.fireworks, false);

  const setDune = (cookie, dune, intensity) => json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(cookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ dune, dune_intensity: intensity }),
  });
  assert.equal((await setDune(aliceCookie, true)).response.status, 403);
  assert.equal((await json('/api/bootstrap')).body.dune, false);
  assert.equal((await json('/api/bootstrap')).body.duneIntensity, 100);
  assert.equal((await setDune(adminCookie, true, 801)).response.status, 400);
  assert.equal((await setDune(adminCookie, true, 4)).response.status, 400);
  assert.equal((await setDune(adminCookie, true, 800)).body.settings.dune, '1');
  assert.equal((await json('/api/bootstrap')).body.duneIntensity, 800);
  assert.equal((await json('/api/bootstrap')).body.dune, true);
  const desert = await api(new URL(file.previewUrl).pathname);
  const desertHtml = await desert.text();
  assert.match(desertHtml, /<nimbus-dune data-intensity="800"><\/nimbus-dune>/);
  const duneNonce = desertHtml.match(/<script nonce="([^"]+)" src="\/dune\.js\?v=1"/)?.[1];
  assert.ok(duneNonce);
  assert.ok(desert.headers.get('content-security-policy').includes(`script-src 'nonce-${duneNonce}'`));
  assert.equal((await setDune(adminCookie, false, 100)).body.settings.dune, '0');
  assert.equal((await json('/api/bootstrap')).body.dune, false);


  const pdfForm = new FormData();
  pdfForm.append(
    'file',
    new Blob([Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF')], {
      type: 'application/pdf',
    }),
    'sample-document.pdf',
  );
  const pdfUpload = await json('/api/upload', {
    method: 'POST',
    headers: { cookie: adminCookie, 'x-zipline-format': 'name' },
    body: pdfForm,
  });
  assert.equal(pdfUpload.response.status, 200);
  const pdfPreview = await api(new URL(pdfUpload.body.files[0].previewUrl).pathname);
  assert.equal(pdfPreview.status, 200);
  const pdfHtml = await pdfPreview.text();
  assert.match(pdfHtml, /class="pdf"/);
  assert.match(pdfHtml, /<iframe/);
  assert.match(pdfPreview.headers.get('content-security-policy') || '', /frame-src 'self'/);

  const disabled = await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ preview_pages: false }),
  });
  assert.equal(disabled.response.status, 200);
  const bootstrap = await json('/api/bootstrap');
  assert.equal(bootstrap.body.previewPages, false);
  const disabledPreview = await api(new URL(file.previewUrl).pathname, { redirect: 'manual' });
  assert.equal(disabledPreview.status, 302);
  assert.match(disabledPreview.headers.get('location') || '', /^\/u\//);
  const listed = await json(`/api/files/${file.id}`, { headers: { cookie: adminCookie } });
  assert.equal(listed.body.file.previewUrl, null);
  assert.equal(listed.body.file.shareUrl, listed.body.file.url);

  await json('/api/admin/settings', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ preview_pages: true }),
  });
  await json('/api/auth/preferences', {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ default_link_mode: 'raw' }),
  });
  await api(`/api/files/${file.id}`, {
    method: 'DELETE',
    headers: { cookie: adminCookie },
  });
});

test('admins can ban and revoke IP addresses', async () => {
  const memberDenied = await json('/api/admin/ip-bans', {
    method: 'POST',
    headers: auth(aliceCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ target: '203.0.113.9' }),
  });
  assert.equal(memberDenied.response.status, 403);

  const invalid = await json('/api/admin/ip-bans', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ target: 'not-an-ip' }),
  });
  assert.equal(invalid.response.status, 400);

  const loopback = await json('/api/admin/ip-bans', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ target: '127.0.0.1' }),
  });
  assert.equal(loopback.response.status, 400);

  const selfBan = await json('/api/admin/ip-bans', {
    method: 'POST',
    headers: auth(adminCookie, {
      'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.200',
    }),
    body: JSON.stringify({ target: '203.0.113.200', reason: 'self' }),
  });
  assert.equal(selfBan.response.status, 400);

  const created = await json('/api/admin/ip-bans', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ target: '203.0.113.9', reason: 'abuse', expiresInHours: 1 }),
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.ban.target, '203.0.113.9');
  assert.equal(created.body.ban.active, true);

  const cidr = await json('/api/admin/ip-bans', {
    method: 'POST',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ target: '198.51.100.0/24', reason: 'range' }),
  });
  assert.equal(cidr.response.status, 201);

  const list = await json('/api/admin/ip-bans', { headers: { cookie: adminCookie } });
  assert.equal(list.response.status, 200);
  assert.ok(list.body.bans.some((ban) => ban.target === '203.0.113.9'));
  assert.ok(list.body.bans.some((ban) => ban.target === '198.51.100.0/24'));

  const blocked = await api('/api/health', { headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(blocked.status, 403);
  const blockedRange = await api('/api/health', { headers: { 'x-forwarded-for': '198.51.100.77' } });
  assert.equal(blockedRange.status, 403);
  const blockedPage = await api('/', { headers: { 'x-forwarded-for': '198.51.100.77' } });
  assert.equal(blockedPage.status, 403);
  const normal = await api('/api/health');
  assert.equal(normal.status, 200);
  const adminBlocked = await api('/api/auth/me', {
    headers: { cookie: adminCookie, 'x-forwarded-for': '203.0.113.9' },
  });
  assert.equal(adminBlocked.status, 403);

  const revokeOne = await json(`/api/admin/ip-bans/${created.body.ban.id}`, {
    method: 'DELETE',
    headers: { cookie: adminCookie },
  });
  assert.equal(revokeOne.response.status, 200);
  const revokeRange = await json(`/api/admin/ip-bans/${cidr.body.ban.id}`, {
    method: 'DELETE',
    headers: { cookie: adminCookie },
  });
  assert.equal(revokeRange.response.status, 200);

  const unbanned = await api('/api/health', { headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(unbanned.status, 200);
  const after = await json('/api/admin/ip-bans', { headers: { cookie: adminCookie } });
  assert.equal(after.body.bans.some((ban) => ban.target === '203.0.113.9'), false);
  assert.equal(after.body.bans.some((ban) => ban.target === '198.51.100.0/24'), false);
});


function commandAvailable(binary, args = ['-version']) {
  try {
    return spawnSync(binary, args, { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

const samplePdf = Buffer.from(`%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 78>>stream
BT /F1 28 Tf 72 700 Td (Nimbus PDF preview) Tj ET
0.2 0.4 0.8 rg 72 600 468 60 re f
endstream
endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
`);

test('videos get a generated poster frame', { skip: !commandAvailable('ffmpeg') }, async () => {
  const clipPath = path.join(dataDir, 'clip.mp4');
  const created = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x3366cc:s=320x240:d=2', '-pix_fmt', 'yuv420p', '-y', clipPath],
    { stdio: 'ignore' },
  );
  assert.equal(created.status, 0);

  const form = new FormData();
  form.append('file', new Blob([await readFile(clipPath)], { type: 'video/mp4' }), 'clip.mp4');
  const uploaded = await json('/api/upload', {
    method: 'POST',
    headers: { cookie: adminCookie },
    body: form,
  });
  assert.equal(uploaded.response.status, 200);
  const file = uploaded.body.files[0];
  assert.equal(file.kind, 'video');
  assert.equal(file.width, 320);
  assert.equal(file.height, 240);
  assert.ok(file.thumbnailUrl, 'expected a generated thumbnail URL');

  const thumb = await api(new URL(file.thumbnailUrl).pathname);
  assert.equal(thumb.status, 200);
  assert.match(thumb.headers.get('content-type') || '', /image\/webp/);
});

test('pdfs get a first-page preview thumbnail', { skip: !commandAvailable('gs') }, async () => {
  const form = new FormData();
  form.append('file', new Blob([samplePdf], { type: 'application/pdf' }), 'preview.pdf');
  const uploaded = await json('/api/upload', {
    method: 'POST',
    headers: { cookie: adminCookie },
    body: form,
  });
  assert.equal(uploaded.response.status, 200);
  const file = uploaded.body.files[0];
  assert.equal(file.kind, 'document');
  assert.ok(file.thumbnailUrl, 'expected a generated thumbnail URL');

  const thumb = await api(new URL(file.thumbnailUrl).pathname);
  assert.equal(thumb.status, 200);
  assert.match(thumb.headers.get('content-type') || '', /image\/webp/);
});

test('forwarded client addresses resolve through trusted proxies', async () => {
  const form = new FormData();
  form.append('file', new Blob([png], { type: 'image/png' }), 'forwarded.png');
  const uploaded = await json('/api/upload', {
    method: 'POST',
    headers: {
      cookie: adminCookie,
      // Cloudflare edge hop in front of the real client.
      'x-forwarded-for': '198.18.7.9, 172.71.10.10',
    },
    body: form,
  });
  assert.equal(uploaded.response.status, 200);
  assert.equal(uploaded.body.files[0].uploadIp, '198.18.7.9');
});

test('preview frames are optional and editable per file', async () => {
  const form = new FormData();
  form.append('file', new Blob([png], { type: 'image/png' }), 'framed.png');
  const uploaded = await json('/api/upload', {
    method: 'POST',
    headers: { cookie: adminCookie },
    body: form,
  });
  assert.equal(uploaded.response.status, 200);
  const file = uploaded.body.files[0];
  assert.equal(file.frame, null, 'frames are off by default');
  const previewPath = new URL(file.previewUrl).pathname;
  const plain = await (await api(previewPath)).text();
  assert.doesNotMatch(plain, /class="framed"/);

  const cssFrame = await json(`/api/files/${file.id}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      frame: {
        mode: 'css',
        css: 'border: 4px solid #e9a24b; border-radius: 12px;',
        slice: 22,
        width: 18,
      },
    }),
  });
  assert.equal(cssFrame.response.status, 200);
  assert.equal(cssFrame.body.file.frame.mode, 'css');
  assert.match(cssFrame.body.file.previewUrl, /\?f=[0-9a-f]{8}$/);
  const framed = await (await api(previewPath)).text();
  assert.match(framed, /class="framed"/);
  assert.match(framed, /border: 4px solid #e9a24b/);

  const rejected = await json(`/api/files/${file.id}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ frame: { mode: 'css', css: '} body { display: none } {' } }),
  });
  assert.equal(rejected.response.status, 400);
  assert.match(rejected.body.error, /declarations only/);

  const pageFrame = await json(`/api/files/${file.id}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      frame: {
        mode: 'css',
        css: 'border: 2px solid #fff;',
        pageCss: '--bg:#f2eee5;background:var(--bg);color:#1b1916;',
        caption: 'Shot from the roof <script>alert(1)</script> file@2x.png',
      },
    }),
  });
  assert.equal(pageFrame.response.status, 200);
  const pageHtml = await (await api(previewPath)).text();
  assert.match(pageHtml, /body\{--bg:#f2eee5;background:var\(--bg\);color:#1b1916;\}/);
  assert.match(pageHtml, /class="note"/);
  assert.match(pageHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(pageHtml, /file&#64;2x\.png/);
  assert.match(pageHtml, /<!--email_off-->/);
  assert.doesNotMatch(pageHtml, /<script>alert/);

  const frameForm = new FormData();
  frameForm.append('file', new Blob([png], { type: 'image/png' }), 'border.png');
  const imaged = await json(`/api/files/${file.id}/frame`, {
    method: 'POST',
    headers: { cookie: adminCookie },
    body: frameForm,
  });
  assert.equal(imaged.response.status, 200);
  assert.equal(imaged.body.file.frame.mode, 'image');
  const borderImage = await api(new URL(imaged.body.file.frame.imageUrl, base).pathname);
  assert.equal(borderImage.status, 200);
  assert.match(borderImage.headers.get('content-type') || '', /image\/webp/);
  const withImage = await (await api(previewPath)).text();
  assert.match(withImage, /border-image:url\("\/fr\//);

  const cleared = await json(`/api/files/${file.id}/frame`, {
    method: 'DELETE',
    headers: { cookie: adminCookie },
  });
  assert.equal(cleared.response.status, 200);
  assert.equal(cleared.body.file.frame.mode, null);
  assert.equal(cleared.body.file.frame.caption, 'Shot from the roof <script>alert(1)</script> file@2x.png');
  const afterClear = await (await api(previewPath)).text();
  assert.doesNotMatch(afterClear, /class="framed"/);

  const reset = await json(`/api/files/${file.id}`, {
    method: 'PATCH',
    headers: auth(adminCookie, { 'content-type': 'application/json' }),
    body: JSON.stringify({ frame: { mode: 'none', pageCss: '', caption: '' } }),
  });
  assert.equal(reset.response.status, 200);
  assert.equal(reset.body.file.frame, null);
  assert.doesNotMatch(reset.body.file.previewUrl, /\?f=/);
});

test('plain-text uploads can return preview links', async () => {
  async function upload(headers) {
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), 'plain-mode.png');
    const response = await api('/api/upload', {
      method: 'POST',
      headers: { cookie: adminCookie, 'x-zipline-no-json': 'true', ...headers },
      body: form,
    });
    return { status: response.status, text: await response.text() };
  }

  const preview = await upload({ 'x-nimbus-share-mode': 'preview' });
  assert.equal(preview.status, 200);
  assert.match(preview.text, /^https?:\/\/[^\s]+\/p\/[^\s]+$/);

  const raw = await upload({ 'x-nimbus-share-mode': 'raw' });
  assert.equal(raw.status, 200);
  assert.match(raw.text, /^https?:\/\/[^\s]+\/u\/[^\s]+$/);
});

test('search engines and AI agents are told not to crawl', async () => {
  for (const pathname of ['/robots.txt', '/ai.txt', '/agents.txt']) {
    const response = await api(pathname);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/plain/);
    assert.match(response.headers.get('x-robots-tag') || '', /noindex/);
    assert.match(await response.text(), /Disallow: \//);
  }
  const home = await api('/');
  assert.match(home.headers.get('x-robots-tag') || '', /noindex/);
});
