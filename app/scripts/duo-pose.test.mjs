import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import test, { after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { controlDuo, hubUrl, selectDevice, validatePng } from './duo-pose.mjs';

const device = '00000000-0000-4000-8000-000000000001';
const open = { screenId: 3, width: 2007, height: 2853, orientation: 'landscape_left', deviceOrientation: 'portrait', supportsHingeAngle: true, hingeAngle: 180, hingePose: 'open' };
const closed = { ...open, screenId: 1, width: 1398, height: 2034, orientation: 'portrait', hingeAngle: 0, hingePose: 'closed' };
// Every case reads the hub's token from this synthetic home, never the real one.
const home = mkdtempSync(join(tmpdir(), 'duo-pose-home-'));
const realHome = process.env.HOME;
process.env.HOME = home;
after(() => { process.env.HOME = realHome; rmSync(home, { recursive: true, force: true }); });
// Ends a run the assertion left open, so a failed case never leaves its deadline timer behind.
const settle = async (socket, result) => { socket.listeners.get('close')(); await result.catch(() => {}); };

async function scenario(run, initial = open, admit = true, status = 200) {
  const original = globalThis.WebSocket, originalFetch = globalThis.fetch, requests = [];
  let socket;
  class FakeSocket {
    listeners = new Map();
    sent = [];
    constructor(url, options) {
      this.url = url;
      this.options = options;
      socket = this;
      queueMicrotask(() => { this.emit(0x82, initial); if (admit) this.emit(0x83); });
    }
    addEventListener(name, listener) { this.listeners.set(name, listener); }
    emit(tag, payload) {
      const packet = Buffer.concat([Buffer.from([tag]), Buffer.from(payload === undefined ? '' : JSON.stringify(payload))]);
      this.listeners.get('message')?.({ data: packet.buffer.slice(packet.byteOffset, packet.byteOffset + packet.length) });
    }
    send(packet) { this.sent.push({ tag: packet[0], payload: JSON.parse(Buffer.from(packet).subarray(1)) }); }
    close() {}
  }
  globalThis.WebSocket = FakeSocket;
  globalThis.fetch = async (url, init) => { requests.push({ url, headers: init.headers }); return { status, body: null }; };
  try { await run(() => socket, requests); }
  finally { globalThis.WebSocket = original; globalThis.fetch = originalFetch; }
}

test('acknowledgement before panel handoff waits for the settled cover', async () => {
  await scenario(async socket => {
    const result = controlDuo('http://127.0.0.1:1', device, 'closed');
    await tick();
    assert.equal(new URL(socket().url).searchParams.get('device'), device);
    assert.deepEqual(socket().sent, [{ tag: 0x10, payload: { requestId: 1, command: { control: 'pose', value: 'closed' } } }]);
    socket().emit(0x82, { ...open, hingeAngle: 0 });
    socket().emit(0x90, { requestId: 1, ok: true });
    queueMicrotask(() => socket().emit(0x82, closed));
    assert.equal((await result).screenId, 1, 'success must wait for the native panel handoff');
  });
});

test('settled state before acknowledgement still needs the matching positive reply', async () => {
  await scenario(async socket => {
    let finished = false;
    const result = controlDuo('http://127.0.0.1:1', device, 'closed').then(state => { finished = true; return state; });
    await tick();
    socket().emit(0x82, closed);
    socket().emit(0x90, { requestId: 99, ok: true });
    await tick();
    assert.equal(finished, false);
    socket().emit(0x90, { requestId: 1, ok: true });
    assert.equal((await result).hingeAngle, 0);
  });
});

test('already-settled targets are no-ops', async () => {
  for (const [pose, state] of [['open', open], ['closed', closed], ['book', { ...open, hingeAngle: 90, hingePose: 'book' }],
    ['rotate-right', { ...open, hingePose: null, deviceOrientation: 'landscape-right' }]]) {
    await scenario(async socket => {
      assert.equal((await controlDuo('http://127.0.0.1:1', device, pose)).changed, false);
      assert.deepEqual(socket().sent, []);
    }, state);
  }
});

// A turn is the device's, so the sensor names it the same on both panels. The hub takes the active panel's interface
// orientation instead: the cover's landscapes mirror the sensor's, and the inner panel is mounted a quarter turn round.
for (const [panel, pose, orientation, settled] of [[closed, 'rotate-right', 'landscape_left', 'landscape-right'],
  [closed, 'rotate-left', 'landscape_right', 'landscape-left'],
  [open, 'rotate-right', 'portrait_upside_down', 'landscape-right'],
  [open, 'rotate-left', 'portrait', 'landscape-left']]) {
  test(`${pose} on display ${panel.screenId} is confirmed by the native sensor, not a rotated framebuffer or an acknowledgement`, async () => {
    await scenario(async socket => {
      let finished = false;
      const result = controlDuo('http://127.0.0.1:1', device, pose, 1000).then(state => { finished = true; return state; });
      try {
        await tick();
        assert.deepEqual(socket().sent, [{ tag: 7, payload: { orientation } }]);
        socket().emit(0x82, { ...panel, hingePose: null });
        await tick();
        assert.equal(finished, false, 'a fresh state from before the turn is not the turn');
        socket().emit(0x82, { ...panel, hingePose: null, deviceOrientation: settled });
        await tick();
        assert.equal(finished, true, 'the sensor must confirm the turn while the app keeps its framebuffer');
        assert.equal((await result).deviceOrientation, settled);
      } finally { await settle(socket(), result); }
    }, panel);
  });
}

const tent = { ...closed, hingeAngle: 80, hingePose: 'tent', tableMode: true };

test('tent is confirmed by Table Mode on the cover, whatever the screen shows', async () => {
  await scenario(async socket => {
    let finished = false;
    const result = controlDuo('http://127.0.0.1:1', device, 'tent', 1000).then(state => { finished = true; return state; });
    try {
      await tick();
      assert.deepEqual(socket().sent, [{ tag: 0x10, payload: { requestId: 1, command: { control: 'pose', value: 'tent' } } }]);
      socket().emit(0x90, { requestId: 1, ok: true });
      socket().emit(0x82, { ...tent, tableMode: false });
      await tick();
      assert.equal(finished, false, 'the hinge alone is not the stand');
      socket().emit(0x82, tent);
      await tick();
      assert.equal(finished, true, 'a portrait cover in Table Mode is the stand');
    } finally { await settle(socket(), result); }
  }, closed);
});

test('a helper still loading its capabilities is waited for', async () => {
  await scenario(async socket => {
    const result = controlDuo('http://127.0.0.1:1', device, 'closed', 1000);
    try {
      await tick();
      assert.deepEqual(socket().sent, [], 'nothing is sent before the helper reports the hinge');
      socket().emit(0x82, open);
      assert.equal(socket().sent.length, 1);
      socket().emit(0x90, { requestId: 1, ok: true });
      socket().emit(0x82, closed);
      assert.equal((await result).screenId, 1);
    } finally { await settle(socket(), result); }
  }, { ...open, supportsHingeAngle: undefined, hingeAngle: undefined, hingePose: undefined });
});

test('a helper that never reports the hinge fails as an unavailable backend', async () => {
  await scenario(async () => {
    await assert.rejects(controlDuo('http://127.0.0.1:1', device, 'closed', 25),
      error => error.exitCode === 2 && /does not expose Duo hinge input/.test(error.message));
  }, { ...open, supportsHingeAngle: undefined });
});

test("the hub's session token goes out as a bearer header on the capture bootstrap and the input socket", async () => {
  const token = join(home, '.t3/userdata/device/hub/server-1.json');
  mkdirSync(join(home, '.t3/userdata/device/hub'), { recursive: true });
  writeFileSync(token, JSON.stringify({ pid: 1, port: 1, token: 'synthetic-session-token' }));
  try {
    for (const [origin, headers] of [['http://127.0.0.1:1', { authorization: 'Bearer synthetic-session-token' }], ['http://127.0.0.1:2', {}]]) {
      await scenario(async (socket, requests) => {
        await controlDuo(origin, device, 'open');
        assert.deepEqual(requests, [{ url: `${origin}/vendor/serve-sim/helper/${device}/stream.mjpeg`, headers }]);
        assert.deepEqual(socket().options?.headers, headers);
      });
    }
    for (const status of [401, 403]) {
      await scenario(async socket => {
        await assert.rejects(controlDuo('http://127.0.0.1:1', device, 'open'),
          error => error.exitCode === 2 && error.message === 'The local T3 hub requires authorization.');
        assert.equal(socket(), undefined, 'a refused hub is never sent input');
      }, open, true, status);
    }
  } finally { rmSync(token); }
});

test('refused, malformed, unsupported and disconnected input fail closed', async () => {
  for (const reply of [s => s.emit(0x90, { requestId: 1, ok: false }),
    s => s.emit(0x90, { requestId: 1, ok: 'yes' }),
    s => s.emit(0x82, { ...open, hingeAngle: -1 }),
    s => s.emit(0x82, { ...open, supportsHingeAngle: false }),
    s => s.emit(0x82, { ...open, inputUnavailable: true }),
    s => s.listeners.get('close')()]) {
    await scenario(async socket => {
      const result = controlDuo('http://127.0.0.1:1', device, 'closed', 1000);
      const failure = assert.rejects(result);
      await tick();
      reply(socket());
      await failure;
    });
  }
});

test('a positive reply without native handoff reaches the bounded deadline', async () => {
  await scenario(async socket => {
    const result = controlDuo('http://127.0.0.1:1', device, 'closed', 25);
    const failure = assert.rejects(result, /deadline/);
    await tick();
    socket().emit(0x90, { requestId: 1, ok: true });
    await failure;
  });
});

test('unknown fields and packet types do not prevent normal handoff', async () => {
  await scenario(async socket => {
    const result = controlDuo('http://127.0.0.1:1', device, 'closed');
    await tick();
    socket().emit(0x91, { future: true });
    socket().emit(0x82, { ...closed, future: 'allowed' });
    socket().emit(0x90, { requestId: 1, ok: true });
    assert.equal((await result).screenId, 1);
  });
});

test('a fresh helper with no initial angle can receive an absolute target', async () => {
  await scenario(async socket => {
    const result = controlDuo('http://127.0.0.1:1', device, 'closed');
    await tick();
    assert.equal(socket().sent.length, 1);
    socket().emit(0x90, { requestId: 1, ok: true });
    socket().emit(0x82, closed);
    assert.equal((await result).screenId, 1);
  }, { ...open, hingeAngle: undefined });
});

test('the same angle in a different native pose is not a book no-op', async () => {
  await scenario(async socket => {
    const result = controlDuo('http://127.0.0.1:1', device, 'book');
    await tick();
    assert.equal(socket().sent.length, 1);
    socket().emit(0x90, { requestId: 1, ok: true });
    socket().emit(0x82, { ...open, hingeAngle: 90, hingePose: 'book' });
    assert.equal((await result).hingePose, 'book');
  }, { ...open, hingeAngle: 90, hingePose: 'tent' });
});

test('input admission is required before sending or declaring a no-op', async () => {
  await scenario(async socket => {
    const result = controlDuo('http://127.0.0.1:1', device, 'open', 25);
    const failure = assert.rejects(result, /deadline/);
    await tick();
    assert.equal(socket().sent.length, 0);
    await failure;
  }, open, false);
});

test('device selection rejects ambiguous, shutdown and non-Duo simulators', () => {
  const duo = { udid: device, state: 'Booted', deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo' };
  assert.equal(selectDevice({ synthetic: [duo] }, 'booted'), device);
  assert.equal(selectDevice({ synthetic: [duo] }, device.toUpperCase()), device);
  assert.throws(() => selectDevice({ synthetic: [duo, { ...duo, udid: 'other' }] }, 'booted'), /exactly one/);
  for (const wrong of [{ ...duo, state: 'Shutdown' }, { ...duo, deviceTypeIdentifier: 'ordinary-phone' }])
    assert.throws(() => selectDevice({ synthetic: [wrong] }, 'booted'), /exactly one/);
});

test('hub override stays on a plain loopback origin', () => {
  assert.equal(hubUrl('http://127.0.0.1:1234'), 'http://127.0.0.1:1234');
  for (const url of ['https://example.test', 'http://user:secret@localhost', 'http://localhost/path',
    'http://localhost?token=secret', 'not a URL']) assert.throws(() => hubUrl(url));
});

test('PNG checks require the active panel dimensions in either orientation', () => {
  function png(width, height) {
    const image = Buffer.alloc(24);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(image);
    image.write('IHDR', 12); image.writeUInt32BE(width, 16); image.writeUInt32BE(height, 20);
    return image;
  }
  validatePng(png(2853, 2007), 3);
  validatePng(png(1398, 2034), 1);
  assert.throws(() => validatePng(png(1398, 2034), 3), /dimensions/);
  assert.throws(() => validatePng(Buffer.from('invalid'), 1), /PNG/);
});

test('default test launcher never consults the host simulator or backend', () => {
  const root = mkdtempSync(join(tmpdir(), 'duo-pose-launcher-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const log = join(root, 'host-calls');
  const nodeLog = join(root, 'node-call');
  const command = fileURLToPath(new URL('./test-duo-pose', import.meta.url));
  const stub = (name, body) => {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  };
  stub('node', 'printf "%s\\n" "${DUO_POSE_LIVE_DEVICE-unset}" "$@" > "$DUO_TEST_NODE_CALLS"');
  stub('uname', 'printf "Darwin\\n"');
  stub('xcrun', 'printf "%s\\n" "$*" >> "$DUO_TEST_HOST_CALLS"');
  try {
    execFileSync(command, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DUO_TEST_HOST_CALLS: log,
      DUO_TEST_NODE_CALLS: nodeLog, DUO_POSE_LIVE_DEVICE: 'inherited-synthetic-marker' } });
    let calls = '';
    try { calls = readFileSync(log, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    assert.equal(calls, '', 'default test command must not inspect a live host dependency');
    assert.deepEqual(readFileSync(nodeLog, 'utf8').trim().split('\n'),
      ['unset', '--test', fileURLToPath(new URL('./duo-pose.test.mjs', import.meta.url))]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('live leased Duo round trip and repeated targets', { skip: !process.env.DUO_POSE_LIVE_DEVICE }, () => {
  const udid = process.env.DUO_POSE_LIVE_DEVICE;
  const root = mkdtempSync(join(tmpdir(), 'duo-pose-'));
  const command = fileURLToPath(new URL('./duo-pose', import.meta.url));
  try {
    for (const pose of ['closed', 'open', 'closed', 'book', 'rotate-right', 'closed', 'tent', 'rotate-left', 'rotate-right']) {
      const screenshot = join(root, `${pose}.png`);
      const invoke = () => JSON.parse(execFileSync(command, [udid, pose, '--screenshot', screenshot],
        { timeout: 30_000, encoding: 'utf8', env: { ...process.env, HOME: realHome } }));
      const first = invoke();
      assert.equal(first.device, udid);
      assert.equal(first.pose, pose);
      assert.equal(first.screenId, first.hingeAngle < 90 ? 1 : 3);
      if (!pose.startsWith('rotate-')) assert.equal(first.hingeAngle, { closed: 0, tent: 80, open: 180, book: 90 }[pose]);
      else assert.equal(first.deviceOrientation, `landscape-${pose.slice(7)}`);
      const png = readFileSync(screenshot);
      validatePng(png, first.screenId);
      // SpringBoard keeps the cover upright; the inner panel follows the turn, so its capture stands on end.
      if (pose.startsWith('rotate-') && first.screenId === 3) assert.ok(png.readUInt32BE(16) < png.readUInt32BE(20), `${pose} left the inner panel on its side`);
      assert.equal(invoke().changed, false, `${pose} must be a no-op when repeated`);
      console.log(`verified ${pose}: display ${first.screenId}, ${first.width}x${first.height}; repeated request was a no-op`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
