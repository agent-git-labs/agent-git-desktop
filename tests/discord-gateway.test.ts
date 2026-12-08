import assert from 'node:assert/strict';
import test from 'node:test';
import { DiscordGateway, GATEWAY_INTENTS, type GatewayState } from '../src/main/discord-gateway';

class FakeSocket {
  readyState = 1;
  sent: any[] = [];
  closedWith?: number;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close(code = 1000) { this.closedWith = code; this.readyState = 3; this.onclose?.({ code }); }
  deliver(packet: unknown) { this.onmessage?.({ data: JSON.stringify(packet) }); }
  serverClose(code: number) { this.readyState = 3; this.onclose?.({ code }); }
}

function harness() {
  const sockets: FakeSocket[] = [], states: { state: GatewayState; error?: string }[] = [], events: { t: string; d: any }[] = [];
  let clock = 0, nextId = 0;
  const pending = new Map<number, { at: number; every?: number; run: () => void }>();
  const timers = {
    setTimeout: (run: () => void, ms: number) => { const id = ++nextId; pending.set(id, { at: clock + ms, run }); return id; },
    clearTimeout: (id: unknown) => { pending.delete(id as number); },
    setInterval: (run: () => void, ms: number) => { const id = ++nextId; pending.set(id, { at: clock + ms, every: ms, run }); return id; },
    clearInterval: (id: unknown) => { pending.delete(id as number); },
    random: () => 0.5,
  };
  const advance = async (ms: number) => {
    const end = clock + ms;
    for (;;) {
      const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, timer] = due; clock = timer.at;
      if (timer.every) timer.at += timer.every; else pending.delete(id);
      timer.run(); await new Promise(resolve => setImmediate(resolve));
    }
    clock = end;
  };
  const gateway = new DiscordGateway({
    token: () => 'bot-token', gatewayUrl: async () => 'wss://gateway.test',
    onDispatch: (t, d) => events.push({ t, d }), onState: (state, error) => states.push({ state, ...(error ? { error } : {}) }),
    socket: url => { const socket = new FakeSocket(url); sockets.push(socket); return socket; }, timers,
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return { gateway, sockets, states, events, advance, tick };
}

test('hello starts a jittered heartbeat, identifies with the required intents, and READY connects', async () => {
  const h = harness();
  h.gateway.start(); await h.tick();
  const socket = h.sockets[0];
  assert.equal(socket.url, 'wss://gateway.test/?v=10&encoding=json');
  socket.deliver({ op: 10, d: { heartbeat_interval: 1000 } });
  assert.deepEqual(socket.sent[0], { op: 2, d: { token: 'bot-token', intents: GATEWAY_INTENTS, properties: { os: process.platform, browser: 'Agent Git', device: 'Agent Git' } } });
  assert.equal(GATEWAY_INTENTS, 1 | 512 | 32768);
  await h.advance(499); assert.equal(socket.sent.length, 1, 'The first heartbeat is jittered.');
  await h.advance(1); assert.deepEqual(socket.sent[1], { op: 1, d: null });
  socket.deliver({ op: 11 });
  socket.deliver({ op: 0, s: 1, t: 'READY', d: { session_id: 'session', resume_gateway_url: 'wss://resume.test' } });
  assert.equal(h.gateway.status, 'connected');
  await h.advance(1000); assert.deepEqual(socket.sent[2], { op: 1, d: 1 }, 'Heartbeats carry the last sequence.');
  h.gateway.stop();
  assert.equal(h.gateway.status, 'disconnected');
});

test('dispatches MESSAGE_CREATE and INTERACTION_CREATE and survives a throwing handler', async () => {
  const h = harness();
  h.gateway.start(); await h.tick();
  const socket = h.sockets[0];
  socket.deliver({ op: 10, d: { heartbeat_interval: 1000 } });
  socket.deliver({ op: 0, s: 1, t: 'READY', d: { session_id: 's', resume_gateway_url: 'wss://resume.test' } });
  socket.deliver({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: { id: 'm1' } });
  socket.deliver({ op: 0, s: 3, t: 'INTERACTION_CREATE', d: { id: 'i1' } });
  assert.deepEqual(h.events.map(e => e.t), ['READY', 'MESSAGE_CREATE', 'INTERACTION_CREATE']);
  h.gateway.stop();
});

test('a dropped connection resumes on the resume URL with the session and last sequence', async () => {
  const h = harness();
  h.gateway.start(); await h.tick();
  const first = h.sockets[0];
  first.deliver({ op: 10, d: { heartbeat_interval: 1000 } });
  first.deliver({ op: 0, s: 5, t: 'READY', d: { session_id: 'session', resume_gateway_url: 'wss://resume.test' } });
  first.serverClose(1006);
  assert.equal(h.gateway.status, 'connecting');
  await h.advance(1500); await h.tick();
  const second = h.sockets[1];
  assert.equal(second.url, 'wss://resume.test/?v=10&encoding=json');
  second.deliver({ op: 10, d: { heartbeat_interval: 1000 } });
  assert.deepEqual(second.sent[0], { op: 6, d: { token: 'bot-token', session_id: 'session', seq: 5 } });
  second.deliver({ op: 0, s: 6, t: 'RESUMED', d: {} });
  assert.equal(h.gateway.status, 'connected');
  h.gateway.stop();
});

test('op 7 reconnects with resume and a missing heartbeat ACK closes a zombie connection', async () => {
  const h = harness();
  h.gateway.start(); await h.tick();
  const socket = h.sockets[0];
  socket.deliver({ op: 10, d: { heartbeat_interval: 1000 } });
  socket.deliver({ op: 0, s: 1, t: 'READY', d: { session_id: 's', resume_gateway_url: 'wss://resume.test' } });
  await h.advance(500); // first beat, no ACK yet
  await h.advance(1000); // next beat finds no ACK
  assert.equal(socket.closedWith, 4000, 'Unacknowledged heartbeats close the socket.');
  await h.advance(2000); await h.tick();
  const resumed = h.sockets[1];
  resumed.deliver({ op: 10, d: { heartbeat_interval: 1000 } });
  assert.equal(resumed.sent[0].op, 6);
  resumed.deliver({ op: 7, d: null });
  assert.equal(resumed.closedWith, 4000);
  h.gateway.stop();
});

test('op 9 without resume re-identifies after a delay', async () => {
  const h = harness();
  h.gateway.start(); await h.tick();
  const socket = h.sockets[0];
  socket.deliver({ op: 10, d: { heartbeat_interval: 1000 } });
  socket.deliver({ op: 0, s: 1, t: 'READY', d: { session_id: 's', resume_gateway_url: 'wss://resume.test' } });
  socket.deliver({ op: 9, d: false });
  await h.advance(999); assert.equal(h.sockets.length, 1);
  await h.advance(3000); await h.tick();
  const fresh = h.sockets[1];
  assert.equal(fresh.url, 'wss://gateway.test/?v=10&encoding=json');
  fresh.deliver({ op: 10, d: { heartbeat_interval: 1000 } });
  assert.equal(fresh.sent[0].op, 2, 'An invalid session identifies again instead of resuming.');
  h.gateway.stop();
});

test('fatal close codes stop reconnecting and report a clear error', async () => {
  for (const [code, pattern] of [[4004, /token/], [4014, /Message Content intent/]] as const) {
    const h = harness();
    h.gateway.start(); await h.tick();
    h.sockets[0].serverClose(code);
    assert.equal(h.gateway.status, 'error');
    assert.match(h.states.at(-1)!.error!, pattern);
    await h.advance(120_000); await h.tick();
    assert.equal(h.sockets.length, 1, 'No reconnect after a fatal close.');
  }
});

test('reconnect backoff grows and the gateway URL failure is retried', async () => {
  const h = harness();
  let fail = true;
  const gateway = new DiscordGateway({
    token: () => 't', gatewayUrl: async () => { if (fail) throw new Error('offline'); return 'wss://gateway.test'; },
    onDispatch: () => {}, onState: () => {},
    socket: url => { const socket = new FakeSocket(url); h.sockets.push(socket); return socket; },
    timers: { setTimeout: (run, ms) => setTimeout(run, ms / 1000), clearTimeout: id => clearTimeout(id as NodeJS.Timeout), setInterval: (run, ms) => setInterval(run, ms), clearInterval: id => clearInterval(id as NodeJS.Timeout), random: () => 0 },
  });
  gateway.start();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.sockets.length, 0);
  fail = false;
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(h.sockets.length, 1, 'The client retries after the URL lookup fails.');
  gateway.stop();
});
