import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { devtools, stop, waitForLine } from './helpers/cdp.js';

const rust = process.env.NIMBUS_TEST_BIN;
const chromium = process.env.NIMBUS_CHROMIUM_BIN;

test('Nimbus Storage UI enables Vaults and manages files and WebDAV keys', {
  skip: (!rust || !chromium) && 'set NIMBUS_TEST_BIN and NIMBUS_CHROMIUM_BIN',
  timeout: 35000,
}, async (t) => {
  await access('dist/index.html');
  const root = await mkdtemp(path.join(os.tmpdir(), 'nimbus-storage-ui-'));
  const server = spawn(path.resolve(rust), ['serve', '--port', '0', '--data-dir', path.join(root, 'data')], {
    env: { ...process.env, HOST: '127.0.0.1', PUBLIC_URL: '', NIMBUS_SECRET: '', NIMBUS_SECURE_COOKIES: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const browser = spawn(path.resolve(chromium), [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--remote-debugging-port=0',
    '--window-size=1280,900', '--user-data-dir=' + path.join(root, 'chromium'), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(async () => {
    await Promise.all([stop(browser), stop(server)]);
    await rm(root, { force: true, recursive: true });
  });
  const [address, debug] = await Promise.all([
    waitForLine(server, /listening on (127\.0\.0\.1:\d+)/),
    waitForLine(browser, /DevTools listening on ws:\/\/([^/]+)/),
  ]);
  const origin = 'http://' + address;
  const setup = await fetch(origin + '/api/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'fixture-storage-ui-password' }),
  });
  assert.equal(setup.status, 201);
  const session = setup.headers.get('set-cookie').split(';')[0].split('=')[1];
  const pages = await (await fetch('http://' + debug + '/json/list')).json();
  const client = await devtools(pages.find((page) => page.type === 'page').webSocketDebuggerUrl);
  try {
    await client.send('Network.setCookie', { name: 'nimbus_session', value: session, url: origin, httpOnly: true });
    await client.send('Page.navigate', { url: origin + '/#settings' });
    for (let attempt = 0; attempt < 30; attempt++) {
      const result = await client.send('Runtime.evaluate', { expression: 'location.origin' });
      if (result.result.value === origin) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const result = await client.send('Runtime.evaluate', {
      awaitPromise: true, returnByValue: true,
      expression: '(' + (async () => {
        const wait = async (label, find) => {
          for (let i = 0; i < 80; i++) {
            const item = find();
            if (item) return item;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error('Timed out waiting for ' + label + ': ' + (document.body.innerText || '').slice(0, 1000));
        };
        const button = (label) => Array.from(document.querySelectorAll('button')).find((item) =>
          !item.disabled && (item.getAttribute('aria-label') === label || item.textContent.trim() === label));
        const click = async (label) => (await wait(label, () => button(label))).click();
        const field = async (id, value) => {
          const element = await wait(id, () => document.getElementById(id));
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value);
          element.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const submit = async (id) => (await wait(id + ' form', () => document.getElementById(id))).requestSubmit();

        await wait('account settings', () => button('Enable Vault storage'));
        if (document.querySelector('[aria-label="Primary navigation"] button[aria-label="Storage"]')) {
          throw new Error('Storage navigation was visible before enabling it');
        }
        await click('Enable Vault storage');
        await click('Storage');
        await click('New Vault');
        await field('vault-entry-name', 'Browser Archive');
        await click('Encrypt new Vault files');
        await submit('vault-entry-editor');
        await click('New folder');
        await field('vault-entry-name', 'Photos');
        await submit('vault-entry-editor');
        const folder = await wait('Photos folder', () =>
          Array.from(document.querySelectorAll('[aria-label="Vault files"] button')).find((item) => item.textContent.trim() === 'Photos'));
        folder.click();
        await wait('Photos breadcrumb', () => document.querySelector('[aria-label="Vault path"] [aria-current="location"]')?.textContent === 'Photos');
        const fileInput = await wait('file upload input', () => document.querySelector('main input[type=file]'));
        const incoming = new DataTransfer();
        incoming.items.add(new File(['browser Vault bytes'], 'test.txt', { type: 'text/plain' }));
        fileInput.files = incoming.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        await click('Move or rename test.txt');
        await field('vault-entry-name', 'Photos/renamed.txt');
        await submit('vault-entry-editor');
        await click('Preview renamed.txt');
        const preview = await wait('preview frame', () => document.querySelector('iframe[title="renamed.txt"]'));
        if (!new URL(preview.src).searchParams.has('inline')) throw new Error('Preview did not use the safe inline endpoint');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await click('Vault members');
        await wait('Vault owner', () => document.body.innerText.includes('Primary owner'));
        await click('Done');
        await click('Connections');
        await field('connection-name', 'Browser client');
        await click('Create key');
        const key = await wait('one-time connection key', () =>
          Array.from(document.querySelectorAll('input[readonly]')).find((item) => item.value.startsWith('nmb_st_')));
        if (key.value.length < 20) throw new Error('Invalid connection key');
        await click('Done');
        await click('Connections');
        await wait('listed connection', () => button('Revoke'));
        if (Array.from(document.querySelectorAll('input[readonly]')).some((item) => item.value.startsWith('nmb_st_'))) {
          throw new Error('The one-time key reappeared after reopening Connections');
        }
        return true;
      }).toString() + ')()',
    });
    assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
    assert.equal(result.result.value, true);
  } finally {
    client.close();
  }
});
