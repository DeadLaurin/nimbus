import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { devtools, stop, waitForLine } from './helpers/cdp.js';

const rust = process.env.NIMBUS_TEST_BIN;
const chromium = process.env.NIMBUS_CHROMIUM_BIN;


test('Rust WebAuthn enrolls a discoverable credential and signs in without a username', {
  skip: (!rust || !chromium) && 'set NIMBUS_TEST_BIN and NIMBUS_CHROMIUM_BIN',
  timeout: 30000,
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nimbus-passkeys-'));
  const server = spawn(path.resolve(rust), ['serve', '--port', '0', '--data-dir', path.join(root, 'data')], {
    env: { ...process.env, PUBLIC_URL: '', NIMBUS_SECRET: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const browser = spawn(path.resolve(chromium), [
    '--headless', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0',
    '--disable-background-networking', '--user-data-dir=' + path.join(root, 'chrome'), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(async () => {
    await Promise.all([stop(browser), stop(server)]);
    await rm(root, { force: true, recursive: true });
  });
  const [address, debug] = await Promise.all([
    waitForLine(server, /listening on (127\.0\.0\.1:\d+)/),
    waitForLine(browser, /DevTools listening on ws:\/\/([^/]+)/),
  ]);
  const port = address.split(':').at(-1);
  const pages = await (await fetch('http://' + debug + '/json/list')).json();
  const client = await devtools(pages.find((page) => page.type === 'page').webSocketDebuggerUrl);
  try {
    await client.send('WebAuthn.enable');
    await client.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
        hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
      },
    });
    const origin = 'http://localhost:' + port;
    await client.send('Page.navigate', { url: origin + '/api/version' });
    for (let attempt = 0; attempt < 30; attempt++) {
      const result = await client.send('Runtime.evaluate', { expression: 'location.origin' });
      if (result.result.value === origin) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const result = await client.send('Runtime.evaluate', {
      awaitPromise: true, returnByValue: true,
      expression: '(' + (async () => {
        const decode = (value) => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
        const encode = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
        const post = async (route, body, expected = 200) => {
          const res = await fetch('/api/' + route, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
          });
          const text = await res.text();
          if (res.status !== expected) throw new Error(route + ' returned ' + res.status + ': ' + text);
          return JSON.parse(text);
        };
        const credentialJson = (credential) => {
          const response = credential.response;
          const fields = { clientDataJSON: encode(response.clientDataJSON) };
          for (const field of ['attestationObject', 'authenticatorData', 'signature', 'userHandle']) {
            if (response[field]) fields[field] = encode(response[field]);
          }
          if (response.getTransports) fields.transports = response.getTransports();
          return { id: credential.id, rawId: encode(credential.rawId), type: credential.type,
            response: fields, clientExtensionResults: credential.getClientExtensionResults() };
        };

        await post('setup', { username: 'owner', password: 'passkey-test-password', siteUrl: location.origin }, 201);
        const begin = await post('auth/passkeys/options', {});
        const options = begin.options;
        options.challenge = decode(options.challenge);
        options.user.id = decode(options.user.id);
        options.excludeCredentials?.forEach((descriptor) => { descriptor.id = decode(descriptor.id); });
        const credential = await navigator.credentials.create({ publicKey: options });
        const registration = { challengeId: begin.challengeId, response: credentialJson(credential), name: 'Virtual passkey' };
        await post('auth/passkeys/verify', registration, 201);
        await post('auth/passkeys/verify', registration, 400);
        await post('auth/logout', {});
        const login = await post('auth/passkeys/authenticate/options', {});
        login.options.challenge = decode(login.options.challenge);
        const assertion = await navigator.credentials.get({ publicKey: login.options });
        const statement = { challengeId: login.challengeId, response: credentialJson(assertion) };
        const session = await post('auth/passkeys/authenticate/verify', statement);
        await post('auth/passkeys/authenticate/verify', statement, 400);
        return session.user.username;
      }).toString() + ')()',
    });
    assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
    assert.equal(result.result.value, 'owner');
  } finally {
    client.close();
  }
});
