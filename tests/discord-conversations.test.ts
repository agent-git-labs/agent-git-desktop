import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { DiscordConversations } from '../src/main/discord-conversations';
import type { DiscordConversationContext, DiscordSettings, DiscordTranscriptEntry } from '../src/shared/bridge-types';
import type { ApprovalRequest } from '../src/shared/types';

const context: DiscordConversationContext = { workspacePath: '/work/project/conversation-a', conversationId: 'conversation-a', repositoryPath: '/work/project', projectName: 'Project One', title: '修复登录问题' };
const settings: DiscordSettings = { credentialEnv: 'DISCORD_BOT_TOKEN', guildId: '100', mode: 'channel' };
const message = (id: string, role: DiscordTranscriptEntry['role'], text: string): DiscordTranscriptEntry => ({ id, role, text, createdAt: '2026-12-06T12:00:00.000Z' });
const gateway = () => ({ state: 'connected' as const, usable: true });
const bodyText = (body: Pick<RemoteMessage, 'content' | 'embeds'>): string => body.embeds?.map(embed => embed.description ?? '').join('') || body.content || '';
const buttons = (body: Pick<RemoteMessage, 'components'>): any[] => body.components?.flatMap(row => row.components ?? []) ?? [];
const isConfirmation = (body: Pick<RemoteMessage, 'components'>): boolean => buttons(body).some(button => /^agit:(sync|approval):/.test(button.custom_id ?? ''));
const toolInteraction = (card: RemoteMessage, label: string, patch: Record<string, any> = {}) => {
  const button = buttons(card).find(item => item.label === label);
  assert.ok(button && !button.disabled, `The tool card must have an enabled ${label} button.`);
  return { id: '778', token: 'tool-token', type: 3, guild_id: settings.guildId, channel_id: card.channel_id, message: { id: card.id }, data: { custom_id: button.custom_id }, member: { permissions: '0', user: { id: '700', bot: false } }, ...patch };
};
const httpError = (status: number) => Object.assign(new Error(`Chat service returned HTTP ${status}.`), { status });

type RemoteChannel = { id: string; guild_id: string; name: string; type: number; parent_id?: string; topic?: string; thread_metadata?: { archived: boolean; locked?: boolean } };
type RemoteMessage = { id: string; channel_id: string; content?: string; embeds?: { title: string; color: number; description?: string }[]; components?: any[]; author: { id: string; bot: boolean } };
type Request = { credentialEnv: string; path: string; method: string; body?: any };

class DiscordMock {
  requests: Request[] = [];
  channels = new Map<string, RemoteChannel>();
  messages = new Map<string, RemoteMessage>();
  cardIds = new Set<string>();
  failures = new Map<string, number>();
  beforeRequest?: (request: Request) => Promise<void>;
  private nextId = 1000;

  request = async (credentialEnv: string, path: string, body?: unknown, method?: string): Promise<any> => {
    const request = { credentialEnv, path, body: body as any, method: method ?? (body === undefined ? 'GET' : 'POST') };
    this.requests.push(request);
    await this.beforeRequest?.(request);
    const failure = this.failures.get(`${request.method} ${path}`);
    if (failure) throw httpError(failure);
    let match: RegExpExecArray | null;
    if ((match = /^\/guilds\/(\d+)\/channels$/.exec(path))) {
      if (request.method === 'GET') return [...this.channels.values()].filter(channel => channel.guild_id === match![1] && channel.type === 0);
      if (request.method === 'POST') {
        const channel: RemoteChannel = { ...request.body, id: String(++this.nextId), guild_id: match[1], type: request.body.type ?? 0 };
        this.channels.set(channel.id, channel);
        return structuredClone(channel);
      }
    }
    if ((match = /^\/channels\/(\d+)\/threads$/.exec(path)) && request.method === 'POST') {
      const parent = this.channel(match[1]);
      const channel: RemoteChannel = { ...request.body, id: String(++this.nextId), guild_id: parent.guild_id, parent_id: parent.id, type: request.body.type ?? 11, thread_metadata: { archived: false } };
      this.channels.set(channel.id, channel);
      return structuredClone(channel);
    }
    if (/\/threads\/active$/.test(path)) return { threads: [...this.channels.values()].filter(channel => channel.type === 11), members: [] };
    if (/\/threads\/archived\/public\?/.test(path)) return { threads: [], has_more: false };
    if ((match = /^\/channels\/(\d+)$/.exec(path))) {
      const channel = this.channel(match[1]);
      if (request.method === 'GET') return structuredClone(channel);
      if (request.method === 'PATCH') {
        if ('archived' in request.body) channel.thread_metadata = { ...channel.thread_metadata, archived: request.body.archived };
        else Object.assign(channel, request.body);
        return structuredClone(channel);
      }
    }
    if ((match = /^\/channels\/(\d+)\/messages$/.exec(path)) && request.method === 'POST') {
      this.channel(match[1]);
      const remote: RemoteMessage = { ...request.body, id: String(++this.nextId), channel_id: match[1], author: { id: '900', bot: true } };
      this.messages.set(remote.id, remote);
      if (isConfirmation(request.body)) this.cardIds.add(remote.id);
      return structuredClone(remote);
    }
    if ((match = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(path))) {
      this.channel(match[1]);
      const remote = this.messages.get(match[2]);
      if (!remote || remote.channel_id !== match[1]) throw httpError(404);
      if (request.method === 'PATCH') Object.assign(remote, request.body);
      if (request.method === 'DELETE') { this.messages.delete(remote.id); return {}; }
      return structuredClone(remote);
    }
    if (/^\/interactions\/[^/]+\/[^/]+\/callback$/.test(path)) return {};
    if (/^\/webhooks\//.test(path)) return {};
    throw new Error(`Unexpected Discord request: ${request.method} ${path}`);
  };

  channel(id: string): RemoteChannel {
    const channel = this.channels.get(id);
    if (!channel || (channel.parent_id && !this.channels.has(channel.parent_id))) throw httpError(404);
    return channel;
  }

  cards() { return [...this.messages.values()].filter(item => item.components?.some(row => row.components?.some((button: any) => String(button.custom_id).startsWith('agit:sync:')))); }
  uploads() { return this.requests.filter(request => request.method === 'POST' && /\/messages$/.test(request.path) && !isConfirmation(request.body)); }
  creations(type: 'channel' | 'thread') { return this.requests.filter(request => request.method === 'POST' && (type === 'channel' ? /^\/guilds\/\d+\/channels$/ : /^\/channels\/\d+\/threads$/).test(request.path)); }
}

async function fixture(directory: string, remote = new DiscordMock()) {
  let history = [message('user-1', 'user', 'Please fix the sign-in issue.'), message('assistant-1', 'assistant', 'The sign-in issue is fixed.')];
  let historyCalls = 0;
  const options = { request: remote.request, changed: () => {}, history: async (_context: DiscordConversationContext) => { historyCalls++; return structuredClone(history); } };
  const bridge = new DiscordConversations(directory, options);
  const status = () => bridge.statuses(gateway)[0];
  const click = async (choice: 'upload' | 'decline', patch: Record<string, any> = {}, card = remote.cards().at(-1)!, credentialEnv = settings.credentialEnv) => {
    assert.ok(card, 'A confirmation card must exist.');
    const button = card.components!.flatMap(row => row.components).find((item: any) => item.custom_id.endsWith(`:${choice}`));
    assert.ok(button, `The confirmation card has a ${choice} button.`);
    return bridge.interaction(credentialEnv, { id: '777', token: 'interaction-token', type: 3, guild_id: settings.guildId, channel_id: card.channel_id, message: { id: card.id }, data: { custom_id: button.custom_id }, member: { permissions: '32', user: { id: '700', bot: false, username: 'Server manager' } }, ...patch });
  };
  return { bridge, remote, options, status, click, get historyCalls() { return historyCalls; }, setHistory(next: DiscordTranscriptEntry[]) { history = next; } };
}

async function withDirectory(work: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-git-discord-conversations-'));
  try { await work(directory); } finally { await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); }
}

async function approvalFixture(directory: string, customize: { beforeRequest?: (request: Request) => Promise<void>; now?: () => Date; includeHistory?: boolean; emptyConversation?: boolean } = {}) {
  const remote = new DiscordMock();
  remote.beforeRequest = customize.beforeRequest;
  const entry: DiscordTranscriptEntry = { ...message('request:request:approval-one', 'status', 'Allow the requested tool to run?'), requestId: 'approval-one', style: 'approval', status: 'pending', title: 'Run checks' };
  let history = customize.emptyConversation ? [entry] : [message('user-1', 'user', 'Run checks.'), entry];
  const pending = new Map<string, ApprovalRequest>([[entry.requestId!, { id: entry.requestId!, kind: 'approval', title: 'Run checks', detail: 'Run project checks.', choices: ['accept', 'accept_session', 'decline'] }]]);
  const answers: { context: DiscordConversationContext; requestId: string; choice: 'accept' | 'decline' }[] = [];
  let onAnswer: (() => Promise<void>) | undefined;
  let bridge: DiscordConversations;
  const options = {
    request: remote.request, changed: () => {}, history: async () => structuredClone(history), now: customize.now,
    pendingApproval: (current: DiscordConversationContext, id: string) => current.conversationId === context.conversationId && current.workspacePath === context.workspacePath && current.repositoryPath === context.repositoryPath ? pending.get(id) : undefined,
    answerApproval: async (current: DiscordConversationContext, requestId: string, choice: 'accept' | 'decline') => {
      answers.push({ context: current, requestId, choice }); pending.delete(requestId);
      history = history.map(item => item.requestId === requestId ? { ...item, status: 'resolved' } : item);
      await onAnswer?.();
    },
  };
  bridge = new DiscordConversations(directory, options);
  await bridge.saveSettings({ ...settings, includeHistory: customize.includeHistory });
  await bridge.connect(context);
  const confirmation = remote.cards().at(-1)!;
  await bridge.interaction(settings.credentialEnv, { id: '770', token: 'sync-token', type: 3, guild_id: settings.guildId, channel_id: confirmation.channel_id, message: { id: confirmation.id }, data: { custom_id: confirmation.components![0].components[0].custom_id }, member: { user: { id: '700' }, permissions: '0' } });
  await bridge.sync(context.workspacePath, context.conversationId);
  const cards = () => [...remote.messages.values()].filter(item => item.components?.some(row => row.components?.some((button: any) => String(button.custom_id).startsWith('agit:approval:'))));
  const data = (choice: 'accept' | 'decline', card: RemoteMessage = cards().at(-1)!, patch: Record<string, any> = {}) => ({ id: '771', token: 'approval-token', type: 3, guild_id: settings.guildId, channel_id: card.channel_id, message: { id: card.id }, data: { custom_id: card.components!.flatMap(row => row.components).find((button: any) => button.custom_id.endsWith(`:${choice}`)).custom_id }, member: { user: { id: '701', bot: false }, permissions: '0' }, ...patch });
  return { bridge, remote, options, entry, pending, answers, cards, data, setHistory: (next: DiscordTranscriptEntry[]) => { history = next; }, onAnswer: (handler: () => Promise<void>) => { onAnswer = handler; } };
}

test('settings persist server, mode, and credential references without any Discord request', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  const defaults = await f.bridge.settings();
  assert.equal(defaults.credentialEnv, 'DISCORD_BOT_TOKEN');
  assert.equal(defaults.guildId, '');
  assert.equal(defaults.mode, 'channel');
  await f.bridge.saveSettings({ ...settings, mode: 'compact', channelId: '300' });
  const restored = new DiscordConversations(directory, f.options);
  assert.deepEqual(await restored.settings(), await f.bridge.settings());
  assert.equal(f.remote.requests.length, 0);
  await assert.rejects(f.bridge.saveSettings({ ...settings, guildId: 'not-a-guild' }));
  await assert.rejects(f.bridge.saveSettings({ ...settings, credentialEnv: 'actual-secret-value' }));
  await assert.rejects(f.bridge.saveSettings({ ...settings, mode: 'unsupported' as 'channel' }));
}));

test('managed approval buttons resolve allow once or deny through the coordinator without holding the sync queue', { timeout: 5000 }, async () => {
  for (const choice of ['accept', 'decline'] as const) await withDirectory(async directory => {
    const f = await approvalFixture(directory, { emptyConversation: true });
    try {
      const card = structuredClone(f.cards()[0]);
      assert.ok(card, 'An approval before the first chat message is published.');
      assert.deepEqual(card.components![0].components.map((button: any) => button.label), ['Allow once', 'Deny']);
      assert.equal(card.embeds?.[0].color, 0xf39c12);
      const token = card.components![0].components[0].custom_id.split(':')[2];
      assert.match(token, /^[a-f0-9]{32}$/);
      assert.ok(!(await readFile(join(directory, 'discord-conversations.json'), 'utf8')).includes(token), 'Approval capabilities are never persisted.');
      assert.equal(f.bridge.statuses(gateway)[0].pendingApprovals, 1);
      assert.equal(f.bridge.statuses(gateway)[0].approvalRelay, true);
      f.onAnswer(async () => {
        assert.equal(f.remote.requests.filter(item => /\/callback$/.test(item.path)).at(-1)?.body.type, 6, 'Discord is acknowledged before coordinator work.');
        await f.bridge.sync(context.workspacePath, context.conversationId);
      });
      await f.bridge.interaction(settings.credentialEnv, f.data(choice, card));
      assert.deepEqual(f.answers, [{ context, requestId: f.entry.requestId, choice }]);
      assert.equal(f.remote.messages.get(card.id)?.embeds?.[0].color, 0x95a5a6);
      assert.match(f.remote.messages.get(card.id)?.embeds?.[0].title ?? '', /Resolved/);
      assert.deepEqual(f.remote.messages.get(card.id)?.components, []);
      assert.equal(f.bridge.statuses(gateway)[0].pendingApprovals, 0);
      await f.bridge.interaction(settings.credentialEnv, f.data(choice, card));
      assert.equal(f.answers.length, 1, 'A consumed button cannot execute twice.');
      assert.equal(f.remote.requests.at(-1)?.body.data.flags, 64);
    } finally { f.bridge.stop(); }
  });
});

test('managed approval capabilities reject forged destinations, users, credentials, choices, and local requests', async () => withDirectory(async directory => {
  const f = await approvalFixture(directory);
  try {
    const card = structuredClone(f.cards()[0]);
    const invalid = [{ guild_id: '999' }, { channel_id: '999' }, { message: { id: '999' } }, { member: undefined }, { member: { user: { id: '701', bot: true } } }, { member: { user: { id: 'invalid' } } }];
    for (const patch of invalid) await f.bridge.interaction(settings.credentialEnv, f.data('accept', card, patch));
    await f.bridge.interaction('OTHER_DISCORD_TOKEN', f.data('accept', card));
    const genuine = f.pending.get(f.entry.requestId!)!;
    for (const replacement of [{ ...genuine, kind: 'question' as const }, { ...genuine, isSecret: true }, { ...genuine, id: 'wrong-request' }, { ...genuine, choices: ['decline'] }]) {
      f.pending.set(f.entry.requestId!, replacement);
      await f.bridge.interaction(settings.credentialEnv, f.data('accept', card));
    }
    const unsupported = f.data('accept', card); unsupported.data.custom_id = unsupported.data.custom_id.replace(/:accept$/, ':accept_session');
    assert.equal(await f.bridge.interaction(settings.credentialEnv, unsupported), false);
    f.pending.delete(f.entry.requestId!);
    await f.bridge.interaction(settings.credentialEnv, f.data('accept', card));
    assert.equal(f.answers.length, 0);
    f.pending.set(f.entry.requestId!, genuine);
    await f.bridge.interaction(settings.credentialEnv, f.data('decline', card));
    assert.equal(f.answers.length, 1, 'Unrelated rejected interactions do not consume a genuine capability.');
  } finally { f.bridge.stop(); }
}));

test('transcript request metadata cannot create executable questions, secrets, or invented approvals', async () => withDirectory(async directory => {
  const f = await approvalFixture(directory);
  try {
    f.pending.clear();
    f.setHistory([
      { ...f.entry, id: 'forged-approval', requestId: 'forged' },
      { ...f.entry, id: 'secret-approval', requestId: 'secret' },
      { ...f.entry, id: 'question-approval', requestId: 'question', style: 'question' },
    ]);
    f.pending.set('secret', { id: 'secret', kind: 'approval', isSecret: true, title: 'Secret', detail: '', choices: ['accept', 'decline'] });
    f.pending.set('question', { id: 'question', kind: 'question', title: 'Question', detail: '', choices: ['accept', 'decline'] });
    await f.bridge.sync(context.workspacePath, context.conversationId);
    const posted = [...f.remote.messages.values()].filter(item => item.embeds?.[0].description === f.entry.text);
    assert.ok(posted.length >= 3);
    assert.ok(posted.every(item => !item.components?.length));
    assert.equal(f.cards().length, 0, 'A resolved request loses its buttons even after it leaves the transcript window.');
    assert.equal(f.answers.length, 0);
  } finally { f.bridge.stop(); }
}));

test('local resolution updates the original approval card and revokes its buttons', async () => withDirectory(async directory => {
  const f = await approvalFixture(directory);
  try {
    const card = structuredClone(f.cards()[0]);
    f.pending.clear();
    f.setHistory([{ ...f.entry, status: 'resolved' }]);
    await f.bridge.sync(context.workspacePath, context.conversationId);
    assert.deepEqual(f.remote.messages.get(card.id)?.components, []);
    assert.match(f.remote.messages.get(card.id)?.embeds?.[0].title ?? '', /Resolved/);
    await f.bridge.interaction(settings.credentialEnv, f.data('accept', card));
    assert.equal(f.answers.length, 0);
  } finally { f.bridge.stop(); }
}));

test('managed approval buttons expire, rotate on later sync, and cannot survive restart', async () => withDirectory(async directory => {
  let now = Date.parse('2026-12-06T12:00:00.000Z');
  const f = await approvalFixture(directory, { now: () => new Date(now) });
  let restored: DiscordConversations | undefined;
  try {
    const card = structuredClone(f.cards()[0]);
    now += 15 * 60_000;
    await f.bridge.interaction(settings.credentialEnv, f.data('accept', card));
    assert.equal(f.answers.length, 0);
    await f.bridge.sync(context.workspacePath, context.conversationId);
    const refreshed = structuredClone(f.cards()[0]);
    assert.equal(refreshed.id, card.id);
    assert.notEqual(refreshed.components![0].components[0].custom_id, card.components![0].components[0].custom_id);
    f.bridge.stop();
    restored = new DiscordConversations(directory, f.options);
    await restored.load();
    await restored.interaction(settings.credentialEnv, f.data('accept', refreshed));
    assert.equal(f.answers.length, 0);
    await restored.sync(context.workspacePath, context.conversationId);
    const restarted = structuredClone(f.cards()[0]);
    assert.notEqual(restarted.components![0].components[0].custom_id, refreshed.components![0].components[0].custom_id);
    await restored.interaction(settings.credentialEnv, f.data('accept', restarted));
    assert.equal(f.answers.length, 1);
  } finally { f.bridge.stop(); restored?.stop(); }
}));

test('simultaneous approval clicks execute once and recheck local state after acknowledging Discord', { timeout: 5000 }, async () => withDirectory(async directory => {
  const f = await approvalFixture(directory);
  try {
    const card = structuredClone(f.cards()[0]);
    await Promise.all([f.bridge.interaction(settings.credentialEnv, f.data('accept', card)), f.bridge.interaction(settings.credentialEnv, f.data('decline', card))]);
    assert.equal(f.answers.length, 1);
    assert.equal(f.answers[0].choice, 'accept');
    f.setHistory([{ ...f.entry, id: 'second-approval', requestId: 'second' }]);
    f.pending.set('second', { id: 'second', kind: 'approval', title: 'Second', detail: '', choices: ['accept', 'decline'] });
    await f.bridge.sync(context.workspacePath, context.conversationId);
    const second = structuredClone(f.cards()[0]);
    f.remote.beforeRequest = async request => { if (/\/callback$/.test(request.path) && request.body.type === 6) f.pending.delete('second'); };
    await f.bridge.interaction(settings.credentialEnv, f.data('accept', second));
    assert.equal(f.answers.length, 1, 'A request resolved while ACK was in flight is not executed.');
    assert.deepEqual(f.remote.messages.get(second.id)?.components, []);
  } finally { f.bridge.stop(); }
}));

test('approval ACK failures leave the local request untouched and coordinator failures cannot replay execution', async () => withDirectory(async directory => {
  const f = await approvalFixture(directory);
  try {
    const card = structuredClone(f.cards()[0]);
    f.remote.beforeRequest = async request => { if (/\/callback$/.test(request.path) && request.body.type === 6) throw httpError(500); };
    await assert.rejects(f.bridge.interaction(settings.credentialEnv, f.data('accept', card)), /500/);
    assert.equal(f.answers.length, 0);
    f.remote.beforeRequest = undefined;
    f.options.answerApproval = async () => { f.answers.push({ context, requestId: f.entry.requestId!, choice: 'accept' }); throw new Error('The local coordinator stopped.'); };
    await assert.rejects(f.bridge.interaction(settings.credentialEnv, f.data('accept', card)), /coordinator stopped/);
    assert.equal(f.answers.length, 1);
    assert.deepEqual(f.remote.messages.get(card.id)?.components, []);
    await f.bridge.interaction(settings.credentialEnv, f.data('accept', card));
    assert.equal(f.answers.length, 1);
  } finally { f.bridge.stop(); }
}));

test('approval controls activate only after their Discord message is confirmed and only expose supported choices', async () => withDirectory(async directory => {
  const f = await approvalFixture(directory);
  try {
    let earlyAttempt = false;
    f.pending.set('later', { id: 'later', kind: 'approval', title: 'Later', detail: '', choices: ['decline', 'accept_session'] });
    f.setHistory([{ ...f.entry, id: 'later-card', requestId: 'later' }]);
    f.remote.beforeRequest = async request => {
      const button = request.body?.components?.[0]?.components?.[0];
      if (request.method !== 'POST' || !button?.custom_id?.startsWith('agit:approval:')) return;
      earlyAttempt = true;
      await f.bridge.interaction(settings.credentialEnv, { id: '772', token: 'early-token', type: 3, guild_id: settings.guildId, channel_id: request.path.split('/')[2], message: { id: '999' }, data: { custom_id: button.custom_id }, member: { user: { id: '701' } } });
    };
    await f.bridge.sync(context.workspacePath, context.conversationId);
    assert.equal(earlyAttempt, true);
    assert.equal(f.answers.length, 0);
    const card = structuredClone(f.cards().at(-1)!);
    assert.deepEqual(card.components![0].components.map((button: any) => button.label), ['Deny']);
    await f.bridge.interaction(settings.credentialEnv, f.data('decline', card));
    assert.equal(f.answers.at(-1)?.requestId, 'later');
  } finally { f.bridge.stop(); }
}));

test('approval capabilities do not cross conversations even when request IDs are equal', async () => withDirectory(async directory => {
  const f = await approvalFixture(directory);
  try {
    const second = { ...context, conversationId: 'conversation-b', workspacePath: '/work/project/conversation-b', title: 'Second conversation' };
    f.options.pendingApproval = (current, id) => [context, second].some(target => target.workspacePath === current.workspacePath && target.conversationId === current.conversationId && target.repositoryPath === current.repositoryPath) ? f.pending.get(id) : undefined;
    await f.bridge.connect(second);
    const confirmation = f.remote.cards().at(-1)!;
    await f.bridge.interaction(settings.credentialEnv, { id: '773', token: 'second-sync', type: 3, guild_id: settings.guildId, channel_id: confirmation.channel_id, message: { id: confirmation.id }, data: { custom_id: confirmation.components![0].components[0].custom_id }, member: { user: { id: '701' } } });
    await f.bridge.sync(second.workspacePath, second.conversationId);
    const [firstCard, secondCard] = f.cards().map(card => structuredClone(card));
    assert.ok(firstCard && secondCard);
    await f.bridge.interaction(settings.credentialEnv, f.data('accept', firstCard, { channel_id: secondCard.channel_id, message: { id: secondCard.id } }));
    assert.equal(f.answers.length, 0);
    await f.bridge.interaction(settings.credentialEnv, f.data('decline', secondCard));
    assert.equal(f.answers[0]?.context.conversationId, second.conversationId);
    assert.equal(f.answers[0]?.context.workspacePath, second.workspacePath);
  } finally { f.bridge.stop(); }
}));

test('pausing or reconnecting revokes approvals before queued uploads finish', { timeout: 5000 }, async () => {
  for (const action of ['pause', 'reconnect', 'resume'] as const) await withDirectory(async directory => {
    const f = await approvalFixture(directory);
    try {
      const card = structuredClone(f.cards()[0]);
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const blocked = new Promise<void>(resolve => { release = resolve; });
      f.remote.beforeRequest = async request => { if (request.method === 'POST' && /\/messages$/.test(request.path) && bodyText(request.body) === 'Later update.') { entered(); await blocked; } };
      f.setHistory([f.entry, message('later', 'assistant', 'Later update.')]);
      const syncing = f.bridge.sync(context.workspacePath, context.conversationId);
      await started;
      const changing = action === 'reconnect' ? f.bridge.connect(context) : f.bridge.setListening(f.bridge.statuses(gateway)[0].id, action === 'resume');
      await f.bridge.interaction(settings.credentialEnv, f.data('accept', card));
      assert.equal(f.answers.length, 0);
      release(); await Promise.all([syncing, changing]);
      assert.deepEqual(f.remote.messages.get(card.id)?.components, []);
    } finally { f.bridge.stop(); }
  });
});

test('plain-text approval fallback preserves first-fragment buttons without duplicating them on later fragments', async () => withDirectory(async directory => {
  const f = await approvalFixture(directory, { beforeRequest: async request => { if (/\/messages(?:\/\d+)?$/.test(request.path) && request.body?.embeds?.length) throw httpError(403); } });
  try {
    f.setHistory([{ ...f.entry, text: 'Approval details.\n'.repeat(350) }]);
    await f.bridge.sync(context.workspacePath, context.conversationId);
    const card = structuredClone(f.cards()[0]);
    assert.equal(f.cards().length, 1);
    assert.deepEqual(card.embeds, []);
    assert.match(card.content ?? '', /Approval/);
    const fragments = [...f.remote.messages.values()].filter(item => item.content?.includes('Approval details.'));
    assert.ok(fragments.length > 1);
    assert.equal(fragments.filter(item => item.components?.length).length, 1);
    await f.bridge.interaction(settings.credentialEnv, f.data('decline', card));
    assert.equal(f.answers[0]?.choice, 'decline');
    assert.deepEqual(f.remote.messages.get(card.id)?.components, []);
  } finally { f.bridge.stop(); }
}));

test('channel mode keeps Unicode titles, serializes connection requests, and isolates conversations with equal titles', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings(settings);
  await Promise.all([f.bridge.connect(context), f.bridge.connect(context)]);
  assert.equal(f.remote.creations('channel').length, 1);
  assert.match(f.remote.creations('channel')[0].body.name, /修复登录问题/);
  assert.equal(f.historyCalls, 0, 'Connecting does not read local history before remote confirmation.');
  assert.equal(f.remote.uploads().length, 0);
  assert.equal(f.status().uploadState, 'pending');
  assert.equal(f.status().autoSync, false, 'The managed connection never enables inbound auto-sync.');
  assert.deepEqual(f.bridge.credentials(), [settings.credentialEnv]);
  await f.bridge.connect({ ...context, title: 'Renamed conversation' });
  assert.equal(f.remote.creations('channel').length, 1, 'Renaming a conversation reuses its stable channel ID.');
  await f.bridge.connect({ ...context, conversationId: 'conversation-b', workspacePath: '/work/project/conversation-b' });
  assert.equal(f.remote.creations('channel').length, 2, 'Equal titles do not cause conversations to share channels.');
  assert.equal(new Set(f.bridge.statuses(gateway).map(item => item.channelUrl)).size, 2);
}));

test('a missing channel is recreated, while denied access and network errors never create duplicates', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings(settings);
  await f.bridge.connect(context);
  const id = f.remote.cards().at(-1)!.channel_id;
  f.remote.failures.set(`GET /channels/${id}`, 403);
  await assert.rejects(f.bridge.connect(context), /403/);
  assert.equal(f.remote.creations('channel').length, 1);
  assert.match(f.status().error ?? '', /403/);
  f.remote.failures.set(`GET /channels/${id}`, 500);
  await assert.rejects(f.bridge.connect(context), /500/);
  assert.equal(f.remote.creations('channel').length, 1);
  f.remote.failures.clear();
  f.remote.channels.delete(id);
  await f.bridge.connect(context);
  assert.equal(f.remote.creations('channel').length, 2);
  assert.notEqual(f.remote.cards().at(-1)!.channel_id, id);
  assert.equal(f.status().uploadState, 'pending');
  assert.equal(f.remote.uploads().length, 0);
}));

test('channel mode adopts a verified legacy destination and recreates it only after a 404', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings(settings);
  f.remote.channels.set('300', { id: '300', guild_id: settings.guildId, name: 'existing-conversation', type: 0 });
  await f.bridge.connect(context, { channelId: '300' });
  assert.equal(f.remote.creations('channel').length, 0);
  assert.equal(f.remote.cards().at(-1)?.channel_id, '300');
  f.remote.failures.set('GET /channels/300', 403);
  await assert.rejects(f.bridge.connect(context), /403/);
  assert.equal(f.remote.creations('channel').length, 0);
  f.remote.failures.clear(); f.remote.channels.delete('300');
  await f.bridge.connect(context);
  assert.equal(f.remote.creations('channel').length, 1);
  assert.notEqual(f.remote.cards().at(-1)?.channel_id, '300');
}));

test('compact mode creates one parent per project and one persistent thread per conversation', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings({ ...settings, mode: 'compact' });
  await f.bridge.connect(context);
  await f.bridge.connect({ ...context, conversationId: 'conversation-b', workspacePath: '/work/project/conversation-b', title: 'Second conversation' });
  assert.equal(f.remote.creations('channel').length, 1);
  assert.match(f.remote.creations('channel')[0].body.name, /project-one/);
  assert.equal(f.remote.creations('thread').length, 2);
  const firstThread = f.remote.cards()[0].channel_id;
  f.remote.channel(firstThread).thread_metadata = { archived: true, locked: false };
  await f.bridge.connect({ ...context, title: 'New title' });
  assert.equal(f.remote.creations('thread').length, 2);
  assert.equal(f.remote.channel(firstThread).thread_metadata?.archived, false);
  f.remote.channels.delete(firstThread);
  await f.bridge.connect(context);
  assert.equal(f.remote.creations('thread').length, 3);
  assert.equal(f.remote.creations('channel').length, 1);
  await f.bridge.connect({ ...context, repositoryPath: '/work/another-project', workspacePath: '/work/another-project/conversation-a' });
  assert.equal(f.remote.creations('channel').length, 2, 'Projects with equal names keep separate parent channels.');
}));

test('compact mode uses a selected text channel and rejects the wrong server or channel type', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  f.remote.channels.set('300', { id: '300', guild_id: settings.guildId, name: 'shared-projects', type: 0 });
  await f.bridge.saveSettings({ ...settings, mode: 'compact', channelId: '300' });
  await f.bridge.connect(context);
  assert.equal(f.remote.creations('channel').length, 0);
  assert.equal(f.remote.creations('thread')[0].path, '/channels/300/threads');
  f.remote.channels.set('400', { id: '400', guild_id: '999', name: 'wrong-server', type: 0 });
  await f.bridge.saveSettings({ ...settings, mode: 'compact', channelId: '400' });
  await assert.rejects(f.bridge.connect({ ...context, conversationId: 'wrong-server' }));
  f.remote.channels.set('500', { id: '500', guild_id: settings.guildId, name: 'voice-channel', type: 2 });
  await f.bridge.saveSettings({ ...settings, mode: 'compact', channelId: '500' });
  await assert.rejects(f.bridge.connect({ ...context, conversationId: 'wrong-type' }));
  assert.equal(f.remote.creations('thread').length, 1);
}));

test('compact mode recreates a deleted selected parent using the project name and asks again before uploading', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  f.remote.channels.set('300', { id: '300', guild_id: settings.guildId, name: 'selected-channel', type: 0 });
  await f.bridge.saveSettings({ ...settings, mode: 'compact', channelId: '300' });
  await f.bridge.connect(context);
  const previous = f.remote.cards().at(-1)!.channel_id;
  f.remote.channels.delete('300');
  await f.bridge.connect(context);
  assert.equal(f.remote.creations('channel').length, 1);
  assert.match(f.remote.creations('channel')[0].body.name, /project-one/);
  assert.equal(f.remote.creations('thread').length, 2);
  assert.notEqual(f.remote.cards().at(-1)!.channel_id, previous);
  assert.equal(f.status().uploadState, 'pending');
  assert.equal(f.remote.uploads().length, 0);
}));

test('remote upload confirmation requires a human member and the exact guild, channel, message, and credential', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings(settings);
  await f.bridge.connect(context);
  const card = structuredClone(f.remote.cards().at(-1)!);
  const invalid = [
    { guild_id: '999' }, { channel_id: '999' }, { message: { id: '999' } },
    { member: { permissions: '32', user: { id: '700', bot: true } } },
    { member: undefined },
  ];
  for (const patch of invalid) await f.click('upload', patch, card);
  await f.click('upload', {}, card, 'OTHER_BOT_TOKEN');
  assert.equal(f.status().uploadState, 'pending');
  assert.equal(f.historyCalls, 0);
  assert.equal(f.remote.uploads().length, 0);
  await f.click('upload', { member: { permissions: '0', user: { id: '700', bot: false } } }, card);
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.status().uploadState, 'enabled');
  assert.equal(f.remote.uploads().length, 2);
  const acknowledgeIndex = f.remote.requests.findIndex(request => /\/callback$/.test(request.path) && [5, 6].includes(request.body.type));
  const uploadIndex = f.remote.requests.findIndex(request => request === f.remote.uploads()[0]);
  assert.ok(acknowledgeIndex >= 0 && acknowledgeIndex < uploadIndex, 'The interaction is acknowledged before history is uploaded.');
  assert.ok(f.remote.uploads().every(request => request.body.allowed_mentions.parse.length === 0));
  assert.ok(f.remote.uploads().every(request => request.body.embeds.length === 1 && request.body.components.length === 0), 'Transcript cards are visual messages, never executable approval requests.');
  await f.click('upload', {}, card);
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, 2, 'Replayed buttons do not duplicate history.');
}));

test('declining or pausing keeps local history private and invalidates earlier confirmation cards', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings(settings);
  await f.bridge.connect(context);
  const first = structuredClone(f.remote.cards().at(-1)!);
  await f.click('decline', {}, first);
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.status().uploadState, 'declined');
  assert.equal(f.historyCalls, 0);
  await f.bridge.connect(context);
  const second = structuredClone(f.remote.cards().at(-1)!);
  await f.click('upload', {}, first);
  assert.equal(f.status().uploadState, 'pending');
  await f.bridge.setListening(f.status().id, false);
  await f.click('upload', {}, second);
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.status().uploadState, 'paused');
  assert.equal(f.historyCalls, 0);
  assert.equal(f.remote.uploads().length, 0);
}));

test('future-only mode reads its baseline after confirmation and uploads only later local messages', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings({ ...settings, includeHistory: false });
  await f.bridge.connect(context);
  assert.equal(f.historyCalls, 0);
  assert.match(f.remote.cards().at(-1)!.content ?? '', /future/);
  await f.click('upload');
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, 0, 'Messages present at confirmation are excluded.');
  f.setHistory([message('user-1', 'user', 'Earlier input'), message('assistant-1', 'assistant', 'Earlier answer changed'), message('assistant-2', 'assistant', 'New answer')]);
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, 1);
  assert.match(bodyText(f.remote.uploads()[0].body), /New answer/);
  const restored = new DiscordConversations(directory, f.options);
  await restored.load();
  await restored.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, 1, 'The future-only baseline survives a restart.');
}));

test('initial history includes the latest ten chat messages and matching tool calls, then uploads every later message', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  const timestamp = (second: number) => new Date(Date.UTC(2026, 11, 6, 12, 0, second)).toISOString();
  const history: DiscordTranscriptEntry[] = Array.from({ length: 16 }, (_, index) => ({ ...message(`chat-${index}`, index % 2 ? 'assistant' : 'user', `Original chat ${index}`), createdAt: timestamp(index * 2) }));
  history.splice(3, 0, { ...message('old-tool', 'tool', 'Old tool call excluded'), createdAt: timestamp(5) });
  history.splice(12, 0, { ...message('recent-tool', 'tool', 'Recent tool call included'), createdAt: timestamp(21) });
  f.setHistory(history);
  await f.bridge.saveSettings(settings);
  await f.bridge.connect(context);
  await f.click('upload');
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, 11);
  assert.ok(f.remote.uploads().every(request => !bodyText(request.body).includes('Old tool')));
  assert.ok(f.remote.uploads().some(request => bodyText(request.body).includes('Recent tool')));
  for (let index = 0; index < 6; index++) assert.ok(f.remote.uploads().every(request => !bodyText(request.body).endsWith(`Original chat ${index}`)));
  for (let index = 6; index < 16; index++) assert.ok(f.remote.uploads().some(request => bodyText(request.body).endsWith(`Original chat ${index}`)));
  const subsequent = Array.from({ length: 14 }, (_, index) => ({ ...message(`next-${index}`, index % 2 ? 'assistant' : 'user', `Later chat ${index}`), createdAt: timestamp(40 + index) }));
  f.setHistory([...history, ...subsequent]);
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, 25, 'The initial ten-message limit never drops later updates.');
  const restored = new DiscordConversations(directory, f.options);
  await restored.load();
  await restored.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, 25, 'The initial history window and upload progress survive restart.');
}));

test('the history window keeps tool calls for its first assistant answer even when that turn starts before the window', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  const history: DiscordTranscriptEntry[] = Array.from({ length: 11 }, (_, index) => ({ ...message(`chat-${index}`, index % 2 ? 'assistant' : 'user', `Chat ${index}`), createdAt: new Date(Date.UTC(2026, 11, 6, 12, 0, index * 2)).toISOString() }));
  history.splice(1, 0, { ...message('first-answer-tool', 'tool', 'Tool used for the first included answer'), createdAt: '2026-12-06T12:00:01.000Z' });
  f.setHistory(history);
  await f.bridge.saveSettings(settings);
  await f.bridge.connect(context);
  await f.click('upload');
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, 11);
  assert.ok(f.remote.uploads().every(request => !bodyText(request.body).endsWith('Chat 0')));
  assert.ok(f.remote.uploads().some(request => bodyText(request.body).includes('Tool used for the first included answer')));
}));

test('approved uploads chunk long text, include tool calls, update existing text, and deduplicate after restart', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  f.setHistory([message('user-1', 'user', 'Please inspect this.'), message('tool-1', 'tool', 'Read the requested source file.'), message('assistant-1', 'assistant', '长文本😀'.repeat(1500))]);
  await f.bridge.saveSettings(settings);
  await f.bridge.connect(context);
  await f.click('upload');
  await f.bridge.sync(context.workspacePath, context.conversationId);
  const uploads = f.remote.uploads();
  assert.ok(uploads.length > 3);
  assert.ok(uploads.every(request => request.body.content.length <= 2000));
  assert.ok(uploads.every(request => bodyText(request.body).length <= 4096));
  assert.ok(uploads.every(request => !/[\uD800-\uDBFF]$/.test(bodyText(request.body)) && !/^[\uDC00-\uDFFF]/.test(bodyText(request.body))), 'Chunks never split an emoji surrogate pair.');
  assert.ok(uploads.some(request => request.body.embeds[0].title === 'You'));
  assert.ok(uploads.some(request => request.body.embeds[0].title === 'Reply'));
  assert.ok(uploads.some(request => request.body.embeds[0].title === 'Tool call'));
  const assistantChunks = uploads.filter(request => bodyText(request.body).includes('长文本'));
  const reconstructed = assistantChunks.map(request => bodyText(request.body)).join('');
  assert.equal(reconstructed, '长文本😀'.repeat(1500), 'Chunking preserves every text character.');
  const restored = new DiscordConversations(directory, f.options);
  await restored.load();
  await restored.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, uploads.length);
  f.setHistory([message('user-1', 'user', 'Please inspect this.'), message('assistant-1', 'assistant', 'Short corrected answer.')]);
  await restored.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, uploads.length, 'A changed local message updates its existing remote message.');
  assert.ok(f.remote.requests.some(request => request.method === 'PATCH' && /\/messages\/\d+$/.test(request.path) && bodyText(request.body).includes('Short corrected answer.')));
  const remainingUploads = [...f.remote.messages.values()].filter(item => item.embeds?.[0]?.title === 'Reply');
  assert.equal(remainingUploads.length, 1, 'Obsolete chunks are removed when an answer becomes shorter.');
  assert.ok([...f.remote.messages.values()].every(item => !bodyText(item).includes('长文本')), 'No stale tail chunk remains after shortening an answer.');
}));

test('tool status changes edit the same Discord card even when its output is unchanged', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  const user = message('user-1', 'user', 'Run the checks.');
  const tool: DiscordTranscriptEntry = { ...message('tool-1', 'tool', 'The command output remains unchanged.'), style: 'tool', title: 'npm test', status: 'running' };
  try {
    f.setHistory([user, tool]);
    await f.bridge.saveSettings(settings);
    await f.bridge.connect(context); await f.click('upload');
    await f.bridge.sync(context.workspacePath, context.conversationId);
    const card = [...f.remote.messages.values()].find(item => bodyText(item) === tool.text)!;
    assert.ok(card);
    assert.equal(card.embeds?.[0].title, 'Tool call · npm test · Running');
    assert.equal(card.embeds?.[0].color, 0x95a5a6);
    assert.deepEqual(buttons(card).map(button => button.label), ['Expand details']);
    const sent = f.remote.uploads().length;
    f.setHistory([user, { ...tool, status: 'completed' }]);
    await f.bridge.sync(context.workspacePath, context.conversationId);
    assert.equal(f.remote.messages.get(card.id)?.embeds?.[0].title, 'Tool call · npm test · Completed');
    f.setHistory([user, { ...tool, status: 'failed' }]);
    await f.bridge.sync(context.workspacePath, context.conversationId);
    const failed = f.remote.messages.get(card.id)!;
    assert.equal(failed.embeds?.[0].title, 'Tool call · npm test · Failed');
    assert.equal(failed.embeds?.[0].color, 0xe74c3c);
    assert.equal(bodyText(failed), tool.text);
    assert.equal(f.remote.uploads().length, sent, 'State-only changes do not post duplicate tool messages.');
    assert.equal(f.remote.requests.filter(request => request.method === 'PATCH' && request.path.endsWith(`/messages/${card.id}`)).length, 2);
    const restored = new DiscordConversations(directory, f.options);
    try {
      await restored.load(); await restored.sync(context.workspacePath, context.conversationId);
      assert.equal(f.remote.uploads().length, sent, 'The complete card fingerprint survives restart.');
      assert.equal(f.remote.requests.filter(request => request.method === 'PATCH' && request.path.endsWith(`/messages/${card.id}`)).length, 2);
    } finally { restored.stop(); }
  } finally { f.bridge.stop(); }
}));

test('long tool output starts collapsed and expands, pages, and collapses in one message without approving execution', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  const user = message('user-1', 'user', 'Inspect the output.');
  const source: DiscordTranscriptEntry = { ...message('tool-1', 'tool', `npm test\nStatus: running\n${'A'.repeat(4200)}\n${'B'.repeat(4300)}\nTAIL_DETAIL_SENTINEL`), title: 'npm test', style: 'tool', status: 'running' };
  let approvals = 0;
  const bridge = new DiscordConversations(directory, { ...f.options, pendingApproval: () => ({ id: 'real-approval', kind: 'approval', title: 'Pending tool', detail: '', choices: ['accept', 'decline'] }), answerApproval: async () => { approvals++; } });
  try {
    f.setHistory([user, source]);
    await bridge.saveSettings(settings); await bridge.connect(context);
    const confirmation = f.remote.cards().at(-1)!;
    await bridge.interaction(settings.credentialEnv, { id: '777', token: 'sync-token', type: 3, guild_id: settings.guildId, channel_id: confirmation.channel_id, message: { id: confirmation.id }, data: { custom_id: buttons(confirmation)[0].custom_id }, member: { user: { id: '700' } } });
    await bridge.sync(context.workspacePath, context.conversationId);
    const toolCards = () => [...f.remote.messages.values()].filter(item => buttons(item).some(button => button.custom_id?.startsWith('agit:tool:')));
    assert.equal(toolCards().length, 1, 'A long tool result creates one summary, not a sequence of messages.');
    const collapsed = structuredClone(toolCards()[0]);
    assert.ok(bodyText(collapsed).length <= 240);
    assert.ok(!bodyText(collapsed).includes('TAIL_DETAIL_SENTINEL'));
    assert.deepEqual(buttons(collapsed).map(button => button.label), ['Expand details']);
    assert.match(buttons(collapsed)[0].custom_id, /^agit:tool:[a-f0-9]{32}:expand$/);
    const sent = f.remote.uploads().length;
    await bridge.interaction(settings.credentialEnv, toolInteraction(collapsed, 'Expand details'));
    let expanded = structuredClone(f.remote.messages.get(collapsed.id)!);
    assert.ok(buttons(expanded).some(button => button.label === 'Collapse'));
    const chunks = [bodyText(expanded)];
    let page = 0;
    while (buttons(expanded).some(button => button.label === 'Next' && !button.disabled)) {
      assert.ok(page < 10, 'Tool pagination must terminate.');
      await bridge.interaction(settings.credentialEnv, toolInteraction(expanded, 'Next'));
      page++;
      expanded = structuredClone(f.remote.messages.get(collapsed.id)!);
      chunks.push(bodyText(expanded));
      assert.ok(buttons(expanded).some(button => button.label === 'Previous' && !button.disabled));
    }
    assert.ok(page >= 2);
    assert.equal(chunks.join(''), source.text, 'Paging retains every character of the original output.');
    await bridge.interaction(settings.credentialEnv, toolInteraction(expanded, 'Previous'));
    expanded = structuredClone(f.remote.messages.get(collapsed.id)!);
    assert.equal(bodyText(expanded), chunks[page - 1]);
    f.setHistory([user, { ...source, status: 'completed' }]);
    await bridge.sync(context.workspacePath, context.conversationId);
    const completed = structuredClone(f.remote.messages.get(collapsed.id)!);
    assert.match(completed.embeds?.[0].title ?? '', /Completed/);
    assert.equal(bodyText(completed), bodyText(expanded), 'Live status updates retain the selected expanded page.');
    assert.ok(buttons(completed).some(button => button.label === 'Collapse'));
    const updated = { ...source, status: 'completed' as const, text: source.text.replace(/B/g, 'C') };
    f.setHistory([user, updated]);
    await bridge.sync(context.workspacePath, context.conversationId);
    const streaming = structuredClone(f.remote.messages.get(collapsed.id)!);
    assert.ok(bodyText(streaming).includes('C'));
    assert.ok(!bodyText(streaming).includes('B'));
    assert.ok(buttons(streaming).some(button => button.label === 'Collapse'));
    const liveBinding = JSON.parse(await readFile(join(directory, 'discord-conversations.json'), 'utf8')).bindings[0];
    assert.equal(liveBinding.toolViews[createHash('sha256').update(source.id).digest('hex')].page, page - 1, 'Output updates retain the selected page.');
    await bridge.interaction(settings.credentialEnv, toolInteraction(streaming, 'Collapse'));
    const final = f.remote.messages.get(collapsed.id)!;
    assert.ok(bodyText(final).length <= 240);
    assert.deepEqual(buttons(final).map(button => button.label), ['Expand details']);
    assert.match(buttons(final)[0].custom_id, /:expand$/);
    assert.equal(f.remote.uploads().length, sent, 'Presentation controls edit the original message without posting another tool result.');
    assert.equal(approvals, 0, 'Expand, paging, and collapse never invoke the approval callback.');
    assert.ok(f.remote.requests.filter(request => /\/callback$/.test(request.path)).every(request => request.body.type === 6));
  } finally { bridge.stop(); f.bridge.stop(); }
}));

test('tool controls reject forged destinations and users, paused bindings, and superseded tokens', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  const tool: DiscordTranscriptEntry = { ...message('tool-1', 'tool', 'Summary\n'.repeat(800)), title: 'Read files', style: 'tool', status: 'completed' };
  try {
    f.setHistory([message('user-1', 'user', 'Read files.'), tool]);
    await f.bridge.saveSettings({ ...settings, mode: 'compact' }); await f.bridge.connect(context); await f.click('upload');
    await f.bridge.sync(context.workspacePath, context.conversationId);
    const card = structuredClone([...f.remote.messages.values()].find(item => buttons(item).some(button => button.custom_id?.startsWith('agit:tool:')))!);
    assert.equal(f.remote.channel(card.channel_id).type, 11, 'Tool controls also work in a compact-mode thread.');
    const original = structuredClone(f.remote.messages.get(card.id)!);
    const invalid = [{ guild_id: '999' }, { channel_id: '999' }, { message: { id: '999' } }, { member: undefined }, { member: { user: { id: '700', bot: true } } }, { member: { user: { id: 'not-an-id' } } }];
    for (const patch of invalid) {
      await f.bridge.interaction(settings.credentialEnv, toolInteraction(card, 'Expand details', patch));
      assert.equal(f.remote.requests.at(-1)?.body.type, 4);
      assert.equal(f.remote.requests.at(-1)?.body.data.flags, 64);
      assert.deepEqual(f.remote.messages.get(card.id), original);
    }
    await f.bridge.interaction('OTHER_BOT_TOKEN', toolInteraction(card, 'Expand details'));
    assert.equal(f.remote.requests.at(-1)?.body.type, 4);
    assert.deepEqual(f.remote.messages.get(card.id), original);
    await f.bridge.setListening(f.status().id, false);
    await f.bridge.interaction(settings.credentialEnv, toolInteraction(card, 'Expand details'));
    assert.equal(f.remote.requests.at(-1)?.body.type, 4);
    await f.bridge.connect(context); await f.click('upload'); await f.bridge.sync(context.workspacePath, context.conversationId);
    const replacement = structuredClone(f.remote.messages.get(card.id)!);
    assert.notEqual(buttons(replacement)[0].custom_id, buttons(card)[0].custom_id);
    await f.bridge.interaction(settings.credentialEnv, toolInteraction(card, 'Expand details'));
    assert.equal(f.remote.requests.at(-1)?.body.type, 4, 'Reconnect revokes the old display token.');
    assert.deepEqual(f.remote.messages.get(card.id), replacement);
    await f.bridge.interaction(settings.credentialEnv, toolInteraction(replacement, 'Expand details'));
    assert.ok(buttons(f.remote.messages.get(card.id)!).some(button => button.label === 'Collapse'));
  } finally { f.bridge.stop(); }
}));

test('tool controls survive restart using saved display state without copying the output body', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  const source: DiscordTranscriptEntry = { ...message('tool-1', 'tool', `STORED_BODY_MUST_NOT_APPEAR\n${'Z'.repeat(8500)}`), title: 'Inspect results', style: 'tool', status: 'completed' };
  let restored: DiscordConversations | undefined;
  try {
    f.setHistory([message('user-1', 'user', 'Inspect results.'), source]);
    await f.bridge.saveSettings(settings); await f.bridge.connect(context); await f.click('upload'); await f.bridge.sync(context.workspacePath, context.conversationId);
    const card = structuredClone([...f.remote.messages.values()].find(item => buttons(item).some(button => button.custom_id?.startsWith('agit:tool:')))!);
    await f.bridge.interaction(settings.credentialEnv, toolInteraction(card, 'Expand details'));
    await f.bridge.interaction(settings.credentialEnv, toolInteraction(f.remote.messages.get(card.id)!, 'Next'));
    const open = structuredClone(f.remote.messages.get(card.id)!);
    const saved = await readFile(join(directory, 'discord-conversations.json'), 'utf8');
    assert.ok(!saved.includes('STORED_BODY_MUST_NOT_APPEAR'));
    const binding = JSON.parse(saved).bindings[0], key = createHash('sha256').update(source.id).digest('hex');
    assert.deepEqual(Object.keys(binding.toolViews[key]).sort(), ['expanded', 'page', 'token']);
    assert.equal(binding.toolViews[key].expanded, true);
    assert.equal(binding.toolViews[key].page, 1);
    assert.match(binding.toolViews[key].token, /^[a-f0-9]{32}$/);
    assert.equal(binding.sent[key].length, 1);
    const sent = f.remote.uploads().length, patches = f.remote.requests.filter(request => request.method === 'PATCH' && request.path.endsWith(`/messages/${card.id}`)).length;
    f.bridge.stop();
    restored = new DiscordConversations(directory, f.options);
    await restored.load(); await restored.sync(context.workspacePath, context.conversationId);
    assert.deepEqual(f.remote.messages.get(card.id), open);
    assert.equal(f.remote.uploads().length, sent);
    assert.equal(f.remote.requests.filter(request => request.method === 'PATCH' && request.path.endsWith(`/messages/${card.id}`)).length, patches, 'Unchanged display state is not resent after restart.');
    await restored.interaction(settings.credentialEnv, toolInteraction(open, 'Collapse'));
    const collapsed = f.remote.messages.get(card.id)!;
    assert.deepEqual(buttons(collapsed).map(button => button.label), ['Expand details']);
    assert.equal(buttons(collapsed)[0].custom_id.split(':')[2], binding.toolViews[key].token, 'A display-only token remains valid across restart.');
  } finally { f.bridge.stop(); restored?.stop(); }
}));

test('plain-text fallback keeps tool summaries and full paginated details in one message', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  const source: DiscordTranscriptEntry = { ...message('tool-plain', 'tool', `Plain output\n${'😀'.repeat(2600)}\nPLAIN_TAIL_SENTINEL`), title: 'Read output', style: 'tool', status: 'failed' };
  try {
    f.setHistory([message('user-1', 'user', 'Read output.'), source]);
    await f.bridge.saveSettings(settings); await f.bridge.connect(context);
    f.remote.beforeRequest = async request => { if (request.body?.embeds?.length) throw httpError(403); };
    await f.click('upload'); await f.bridge.sync(context.workspacePath, context.conversationId);
    const card = structuredClone([...f.remote.messages.values()].find(item => buttons(item).some(button => button.custom_id?.startsWith('agit:tool:')))!);
    assert.deepEqual(card.embeds, []);
    assert.match(card.content ?? '', /Failed/);
    assert.ok(!bodyText(card).includes('PLAIN_TAIL_SENTINEL'));
    const sent = f.remote.uploads().length;
    await f.bridge.interaction(settings.credentialEnv, toolInteraction(card, 'Expand details'));
    let expanded = f.remote.messages.get(card.id)!;
    const contents: string[] = [];
    for (let index = 0; index < 10; index++) {
      assert.deepEqual(expanded.embeds, []);
      assert.ok((expanded.content?.length ?? 0) <= 2000);
      const text = (expanded.content ?? '').replace(/^\*\*[^\n]*\*\*\n?/, '');
      assert.ok(!/[\uD800-\uDBFF]$/.test(text));
      contents.push(text);
      if (!buttons(expanded).some(button => button.label === 'Next' && !button.disabled)) break;
      await f.bridge.interaction(settings.credentialEnv, toolInteraction(expanded, 'Next'));
      expanded = f.remote.messages.get(card.id)!;
    }
    assert.equal(contents.join(''), source.text);
    await f.bridge.interaction(settings.credentialEnv, toolInteraction(expanded, 'Collapse'));
    assert.deepEqual(buttons(f.remote.messages.get(card.id)!).map(button => button.label), ['Expand details']);
    assert.equal(f.remote.uploads().length, sent);
  } finally { f.bridge.stop(); }
}));

test('successful tool expansion reconciles an old display error without hiding other upload failures', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  const tool: DiscordTranscriptEntry = { ...message('tool-retry', 'tool', 'Tool output\n'.repeat(500)), title: 'Read output', style: 'tool', status: 'completed' };
  try {
    f.setHistory([message('user-1', 'user', 'Read output.'), tool]);
    await f.bridge.saveSettings(settings); await f.bridge.connect(context); await f.click('upload'); await f.bridge.sync(context.workspacePath, context.conversationId);
    const card = structuredClone([...f.remote.messages.values()].find(item => buttons(item).some(button => button.custom_id?.startsWith('agit:tool:')))!);
    const path = `/channels/${card.channel_id}/messages/${card.id}`;
    f.remote.failures.set(`PATCH ${path}`, 403);
    await assert.rejects(f.bridge.interaction(settings.credentialEnv, toolInteraction(card, 'Expand details')), /403/);
    assert.match(f.status().error ?? '', /403/);
    f.remote.failures.delete(`PATCH ${path}`);
    await f.bridge.interaction(settings.credentialEnv, toolInteraction(card, 'Expand details'));
    assert.equal(f.status().error, undefined);
    const expanded = structuredClone(f.remote.messages.get(card.id)!);
    f.setHistory([message('user-1', 'user', 'Read output.'), tool, message('later', 'assistant', 'Another result')]);
    f.remote.failures.set(`POST /channels/${card.channel_id}/messages`, 403);
    await assert.rejects(f.bridge.sync(context.workspacePath, context.conversationId), /403/);
    await assert.rejects(f.bridge.interaction(settings.credentialEnv, toolInteraction(expanded, 'Collapse')), /403/);
    assert.match(f.status().error ?? '', /403/, 'A successful card edit does not clear another message’s upload failure.');
    assert.deepEqual(buttons(f.remote.messages.get(card.id)!).map(button => button.label), ['Expand details']);
  } finally { f.bridge.stop(); }
}));

test('approval and question cards follow the history window and resolve in place without executable buttons', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  const at = (second: number) => new Date(Date.UTC(2026, 11, 6, 12, 0, second)).toISOString();
  const user = { ...message('user-1', 'user', 'Review the requested operation.'), createdAt: at(5) };
  const old: DiscordTranscriptEntry = { ...message('request-old', 'status', 'Old approval outside this history window.'), style: 'approval', status: 'resolved', createdAt: at(1) };
  const approval: DiscordTranscriptEntry = { ...message('request-current', 'status', 'Approve the tool in Agent Git.'), style: 'approval', title: 'Run tests', status: 'pending', createdAt: at(6) };
  const question: DiscordTranscriptEntry = { ...message('question-current', 'status', 'Which test suite should run?'), style: 'question', status: 'pending', createdAt: at(7) };
  try {
    f.setHistory([old, user, approval, question]);
    await f.bridge.saveSettings(settings);
    await f.bridge.connect(context); await f.click('upload');
    await f.bridge.sync(context.workspacePath, context.conversationId);
    assert.equal(f.remote.uploads().length, 3);
    assert.ok(f.remote.uploads().every(request => !bodyText(request.body).includes('Old approval')));
    const cards = [approval, question].map(entry => {
      const card = [...f.remote.messages.values()].find(item => bodyText(item) === entry.text)!;
      assert.ok(card);
      assert.equal(card.embeds?.[0].color, 0xf39c12);
      assert.match(card.embeds?.[0].title ?? '', /Waiting for you/);
      assert.deepEqual(card.components, []);
      return card;
    });
    f.setHistory([old, user, { ...approval, status: 'resolved' }, { ...question, status: 'resolved' }]);
    await f.bridge.sync(context.workspacePath, context.conversationId);
    assert.equal(f.remote.uploads().length, 3, 'Resolving requests edits their existing messages.');
    for (const card of cards) {
      assert.match(f.remote.messages.get(card.id)?.embeds?.[0].title ?? '', /Resolved/);
      assert.deepEqual(f.remote.messages.get(card.id)?.components, []);
      assert.equal(f.remote.requests.filter(request => request.method === 'PATCH' && request.path.endsWith(`/messages/${card.id}`)).length, 1);
    }
  } finally { f.bridge.stop(); }
}));

test('a bot without embed permission falls back to complete labeled text and remembers the result', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  const source = message('assistant-1', 'assistant', '😀'.repeat(3000));
  let deniedEmbeds = 0;
  try {
    f.setHistory([source]);
    await f.bridge.saveSettings(settings);
    await f.bridge.connect(context);
    f.remote.beforeRequest = async request => {
      if (request.method === 'POST' && /\/messages$/.test(request.path) && request.body?.embeds?.length) { deniedEmbeds++; throw httpError(403); }
    };
    await f.click('upload');
    await f.bridge.sync(context.workspacePath, context.conversationId);
    assert.equal(deniedEmbeds, 1);
    const sent = [...f.remote.messages.values()].filter(item => !f.remote.cardIds.has(item.id));
    assert.ok(sent.length > 1);
    assert.equal(sent.map(item => item.content?.replace(/^\*\*Reply\*\*\n/, '')).join(''), source.text);
    for (const item of sent) {
      assert.ok((item.content?.length ?? 0) <= 2000);
      assert.deepEqual(item.embeds, []);
      assert.deepEqual(item.components, []);
      assert.ok(!/[\uD800-\uDBFF]$/.test(item.content ?? ''));
    }
    const count = f.remote.uploads().length;
    const restored = new DiscordConversations(directory, f.options);
    try {
      await restored.load(); await restored.sync(context.workspacePath, context.conversationId);
      assert.equal(f.remote.uploads().length, count, 'Restart neither retries embeds nor reposts plain chunks.');
      f.setHistory([source, message('assistant-2', 'assistant', 'New public answer')]);
      await restored.sync(context.workspacePath, context.conversationId);
      assert.equal(deniedEmbeds, 1);
      assert.deepEqual(f.remote.uploads().at(-1)!.body.embeds, []);
      assert.match(f.remote.uploads().at(-1)!.body.content, /New public answer/);
    } finally { restored.stop(); }
  } finally { f.bridge.stop(); }
}));

test('a failed confirmation post preserves the remote channel so retry does not create another one', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings(settings);
  let failOnce = true;
  f.remote.beforeRequest = async request => {
    if (failOnce && request.method === 'POST' && /\/messages$/.test(request.path)) { failOnce = false; throw httpError(500); }
  };
  await assert.rejects(f.bridge.connect(context), /500/);
  assert.equal(f.remote.creations('channel').length, 1);
  const restored = new DiscordConversations(directory, f.options);
  await restored.connect(context);
  assert.equal(f.remote.creations('channel').length, 1);
  assert.equal(f.remote.cards().length, 1);
  assert.equal(f.historyCalls, 0);
}));

test('a failed upload persists successful chunks and retries only the remaining text', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  f.setHistory([message('assistant-1', 'assistant', 'A'.repeat(3900) + 'B'.repeat(3900) + 'C'.repeat(1000))]);
  await f.bridge.saveSettings(settings);
  await f.bridge.connect(context);
  let attempts = 0;
  f.remote.beforeRequest = async request => {
    if (request.method === 'POST' && /\/messages$/.test(request.path) && !isConfirmation(request.body) && ++attempts > 1) throw httpError(403);
  };
  await f.click('upload');
  await f.bridge.sync(context.workspacePath, context.conversationId).catch(() => {});
  const first = [...f.remote.messages.values()].find(item => !f.remote.cardIds.has(item.id))!;
  assert.ok(first);
  assert.match(f.status().error ?? '', /403/);
  f.remote.beforeRequest = undefined;
  const restored = new DiscordConversations(directory, f.options);
  await restored.load();
  await restored.sync(context.workspacePath, context.conversationId);
  const remoteParts = [...f.remote.messages.values()].filter(item => !f.remote.cardIds.has(item.id));
  assert.equal(remoteParts.length, 3);
  assert.equal(remoteParts.filter(item => item.id === first.id).length, 1);
  assert.equal(f.remote.uploads().filter(item => bodyText(item.body) === bodyText(first)).length, 1, 'The successfully persisted first chunk is never sent again.');
}));

test('a stopped connection cannot continue uploading after its current network request finishes', { timeout: 5000 }, async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings(settings);
  await f.bridge.connect(context);
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let firstUpload = true;
  f.remote.beforeRequest = async request => {
    if (firstUpload && request.method === 'POST' && /\/messages$/.test(request.path) && !isConfirmation(request.body)) {
      firstUpload = false; entered(); await blocked;
    }
  };
  const confirmation = f.click('upload');
  await started;
  const paused = f.bridge.setListening(f.status().id, false);
  release();
  await Promise.all([confirmation, paused]);
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.status().uploadState, 'paused');
  assert.equal(f.remote.uploads().length, 1, 'Pausing allows only the already-running request to finish.');
}));

test('a burst of local updates coalesces while an upload is running without losing the final message', { timeout: 5000 }, async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings({ ...settings, includeHistory: false });
  await f.bridge.connect(context);
  await f.click('upload');
  await f.bridge.sync(context.workspacePath, context.conversationId);
  const baseline = f.historyCalls;
  f.setHistory([message('user-2', 'user', 'First update')]);
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let firstUpload = true;
  f.remote.beforeRequest = async request => {
    if (firstUpload && request.method === 'POST' && /\/messages$/.test(request.path) && !isConfirmation(request.body)) { firstUpload = false; entered(); await blocked; }
  };
  const first = f.bridge.sync(context.workspacePath, context.conversationId);
  await started;
  f.setHistory([message('user-2', 'user', 'First update'), message('assistant-2', 'assistant', 'Final update')]);
  const burst = Array.from({ length: 40 }, () => f.bridge.sync(context.workspacePath, context.conversationId));
  release();
  await Promise.all([first, ...burst]);
  assert.equal(f.remote.uploads().length, 2);
  assert.match(bodyText(f.remote.uploads()[1].body), /Final update/);
  assert.ok(f.historyCalls - baseline <= 2, 'Concurrent local events require at most the active and one follow-up history read.');
}));

test('new chat messages overtake an in-flight tool backlog without losing the remaining cards', { timeout: 5000 }, async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings({ ...settings, includeHistory: false });
  await f.bridge.connect(context); await f.click('upload');
  await f.bridge.sync(context.workspacePath, context.conversationId);
  const tools = Array.from({ length: 12 }, (_, index) => ({ ...message(`tool-${index}`, 'tool', `Tool ${index}`), status: 'completed' as const }));
  f.setHistory(tools);
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let first = true;
  f.remote.beforeRequest = async request => {
    if (first && request.method === 'POST' && /\/messages$/.test(request.path)) { first = false; entered(); await blocked; }
  };
  const sending = f.bridge.sync(context.workspacePath, context.conversationId);
  await started;
  f.setHistory([...tools, message('local-user', 'user', 'Send this now'), message('local-reply', 'assistant', 'The answer is ready')]);
  const changed = f.bridge.sync(context.workspacePath, context.conversationId);
  release(); await Promise.all([sending, changed]);
  const uploaded = f.remote.uploads().map(request => bodyText(request.body));
  assert.deepEqual(uploaded.slice(0, 3), ['Tool 0', 'Send this now', 'The answer is ready']);
  assert.equal(uploaded.length, 14);
  assert.equal(uploaded.filter(text => text === 'Tool 0').length, 1);
  f.bridge.stop();
}));

test('streamed tool updates use a fixed publication window and retain only the latest content', async t => withDirectory(async directory => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-06T12:00:00.000Z') });
  const f = await fixture(directory);
  try {
    await f.bridge.saveSettings({ ...settings, includeHistory: false });
    await f.bridge.connect(context); await f.click('upload');
    await f.bridge.sync(context.workspacePath, context.conversationId);
    const update = (text: string) => {
      f.setHistory([{ ...message('tool-stream', 'tool', text), status: 'running' }]);
      f.bridge.scheduleSync(context.workspacePath, context.conversationId);
    };
    update('First output'); t.mock.timers.tick(600);
    for (let index = 0; index < 100; index++) update(`Output ${index}`);
    t.mock.timers.tick(599); await f.bridge.saveSettings(settings);
    assert.equal(f.remote.uploads().length, 0);
    t.mock.timers.tick(1); await f.bridge.saveSettings(settings);
    assert.equal(f.remote.uploads().length, 1, 'New output does not postpone the original publication deadline.');
    assert.equal(bodyText(f.remote.uploads()[0].body), 'Output 99');
    update('Updated output');
    f.setHistory([{ ...message('tool-stream', 'tool', 'Updated output'), status: 'running' }, message('urgent', 'user', 'Immediate local message')]);
    f.bridge.scheduleSync(context.workspacePath, context.conversationId, true);
    await f.bridge.saveSettings(settings);
    assert.equal(bodyText(f.remote.uploads()[1].body), 'Immediate local message');
    const count = f.remote.requests.length;
    t.mock.timers.tick(1_200); await f.bridge.saveSettings(settings);
    assert.equal(f.remote.requests.length, count, 'An immediate publication cancels its pending activity timer.');
  } finally { f.bridge.stop(); t.mock.timers.reset(); }
}));

test('reconnecting applies the newly confirmed history scope', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  await f.bridge.saveSettings({ ...settings, includeHistory: false });
  await f.bridge.connect(context); await f.click('upload');
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, 0);
  await f.bridge.saveSettings({ ...settings, includeHistory: true });
  await f.bridge.connect(context); await f.click('upload');
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, 2, 'The new confirmation includes the recent history.');
  await f.bridge.setListening(f.status().id, false);
  f.setHistory([message('paused-1', 'user', 'Created while paused')]);
  await f.bridge.saveSettings({ ...settings, includeHistory: false });
  await f.bridge.connect(context); await f.click('upload');
  await f.bridge.sync(context.workspacePath, context.conversationId);
  assert.equal(f.remote.uploads().length, 2, 'Future-only confirmation does not publish messages created while paused.');
  f.bridge.stop();
}));

test('compact mode recovers a thread when Discord created it but its response was lost', async () => withDirectory(async directory => {
  const f = await fixture(directory);
  let lose = true;
  const bridge = new DiscordConversations(directory, { ...f.options, request: async (...args) => {
    const value = await f.remote.request(...args);
    if (lose && /\/threads$/.test(args[1])) { lose = false; throw new Error('Chat request timed out.'); }
    return value;
  } });
  await bridge.saveSettings({ ...settings, mode: 'compact' });
  await assert.rejects(bridge.connect(context), /timed out/);
  await bridge.connect(context);
  assert.equal(f.remote.creations('thread').length, 1);
  assert.equal(bridge.statuses(gateway)[0].uploadState, 'pending');
  bridge.stop();
}));

test('transient upload failures retry without another local message and pausing cancels retries', async t => withDirectory(async directory => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-06T12:00:00.000Z') });
  const f = await fixture(directory);
  try {
    await f.bridge.saveSettings({ ...settings, includeHistory: false });
    await f.bridge.connect(context); await f.click('upload');
    await f.bridge.sync(context.workspacePath, context.conversationId);
    f.setHistory([message('new-1', 'user', 'Retry this message')]);
    const path = `/channels/${f.status().channelUrl!.split('/').at(-1)}/messages`;
    f.remote.failures.set(`POST ${path}`, 429);
    await assert.rejects(f.bridge.sync(context.workspacePath, context.conversationId), /429/);
    assert.equal(f.status().rateLimited, true);
    assert.equal(f.status().retryAt, '2026-12-06T12:00:30.000Z');
    const failed = f.remote.uploads().length;
    await Promise.all(Array.from({ length: 5 }, () => f.bridge.sync(context.workspacePath, context.conversationId)));
    assert.equal(f.remote.uploads().length, failed, 'Local updates cannot bypass the rate-limit backoff.');
    f.remote.failures.delete(`POST ${path}`);
    t.mock.timers.tick(30_000);
    await f.bridge.saveSettings(settings);
    assert.equal(f.remote.uploads().length, failed + 1);
    assert.equal(f.status().error, undefined);
    assert.equal(f.status().retryAt, undefined);
    assert.equal(f.status().rateLimited, undefined);
    f.setHistory([message('new-2', 'user', 'Pause this message')]);
    f.remote.failures.set(`POST ${path}`, 503);
    await assert.rejects(f.bridge.sync(context.workspacePath, context.conversationId), /503/);
    assert.equal(f.status().rateLimited, false);
    assert.ok(f.status().retryAt);
    assert.match(f.status().error ?? '', /503/);
    const paused = f.remote.uploads().length;
    await f.bridge.setListening(f.status().id, false);
    assert.equal(f.status().retryAt, undefined);
    assert.equal(f.status().rateLimited, undefined);
    assert.equal(f.status().error, undefined);
    t.mock.timers.tick(300_000);
    await f.bridge.saveSettings(settings);
    assert.equal(f.remote.uploads().length, paused);
  } finally { f.bridge.stop(); t.mock.timers.reset(); }
}));

test('Discord retry_after controls upload retries and streamed updates cannot shorten it', async t => withDirectory(async directory => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-06T12:00:00.000Z') });
  const f = await fixture(directory);
  try {
    await f.bridge.saveSettings({ ...settings, includeHistory: false });
    await f.bridge.connect(context); await f.click('upload');
    await f.bridge.sync(context.workspacePath, context.conversationId);
    f.setHistory([message('new-1', 'assistant', 'A'.repeat(5000))]);
    let uploads = 0;
    f.remote.beforeRequest = async request => {
      if (request.method === 'POST' && /\/messages$/.test(request.path) && !isConfirmation(request.body) && ++uploads === 2) {
        throw Object.assign(httpError(429), { retryAfterMs: 75_000 });
      }
    };
    await assert.rejects(f.bridge.sync(context.workspacePath, context.conversationId), /429/);
    const firstPart = [...f.remote.messages.values()].find(item => !f.remote.cardIds.has(item.id))!;
    assert.ok(firstPart);
    assert.equal(f.status().retryAt, '2026-12-06T12:01:15.000Z');
    assert.equal(f.status().rateLimited, true);
    const stored = JSON.parse(await readFile(join(directory, 'discord-conversations.json'), 'utf8')).bindings[0];
    assert.equal(stored.retryAt, f.status().retryAt);
    assert.equal(stored.rateLimited, true);
    t.mock.timers.tick(30_000);
    await f.bridge.sync(context.workspacePath, context.conversationId);
    t.mock.timers.tick(44_999);
    f.setHistory([message('new-1', 'assistant', 'A'.repeat(5000)), message('new-2', 'user', 'Arrived during cooldown')]);
    await Promise.all(Array.from({ length: 5 }, () => f.bridge.sync(context.workspacePath, context.conversationId)));
    assert.equal(uploads, 2, 'Neither the default retry interval nor streamed messages bypass the server deadline.');
    t.mock.timers.tick(1);
    await f.bridge.saveSettings(settings);
    assert.equal(uploads, 4);
    assert.equal(f.remote.uploads().filter(item => bodyText(item.body) === bodyText(firstPart)).length, 1, 'Retry preserves chunks that were already sent.');
    assert.equal(f.status().error, undefined);
    assert.equal(f.status().retryAt, undefined);
    assert.equal(f.status().rateLimited, undefined);
  } finally { f.bridge.stop(); t.mock.timers.reset(); }
}));

test('restarting restores a persisted Discord cooldown and resumes automatically at its deadline', async t => withDirectory(async directory => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-06T12:00:00.000Z') });
  const f = await fixture(directory);
  let restored: DiscordConversations | undefined;
  try {
    await f.bridge.saveSettings({ ...settings, includeHistory: false });
    await f.bridge.connect(context); await f.click('upload');
    await f.bridge.sync(context.workspacePath, context.conversationId);
    f.setHistory([message('new-1', 'user', 'Resume after restart')]);
    f.remote.beforeRequest = async request => {
      if (request.method === 'POST' && /\/messages$/.test(request.path) && !isConfirmation(request.body)) throw Object.assign(httpError(429), { retryAfterMs: 90_000 });
    };
    await assert.rejects(f.bridge.sync(context.workspacePath, context.conversationId), /429/);
    const failed = f.remote.uploads().length;
    f.bridge.stop();
    t.mock.timers.tick(30_000);
    f.remote.beforeRequest = undefined;
    restored = new DiscordConversations(directory, f.options);
    await restored.load();
    assert.equal(restored.statuses(gateway)[0].retryAt, '2026-12-06T12:01:30.000Z');
    assert.equal(restored.statuses(gateway)[0].rateLimited, true);
    await restored.sync(context.workspacePath, context.conversationId);
    t.mock.timers.tick(59_999);
    await restored.sync(context.workspacePath, context.conversationId);
    assert.equal(f.remote.uploads().length, failed, 'A restarted process cannot send before the saved deadline.');
    t.mock.timers.tick(1);
    await restored.saveSettings(settings);
    assert.equal(f.remote.uploads().length, failed + 1, 'The restored timer retries without another local event.');
    assert.equal(restored.statuses(gateway)[0].error, undefined);
    assert.equal(restored.statuses(gateway)[0].retryAt, undefined);
    assert.equal(restored.statuses(gateway)[0].rateLimited, undefined);
  } finally { f.bridge.stop(); restored?.stop(); t.mock.timers.reset(); }
}));

test('pausing a rate-limited upload clears its retry state and reconnect waits for a new confirmation', async t => withDirectory(async directory => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-06T12:00:00.000Z') });
  const f = await fixture(directory);
  try {
    await f.bridge.saveSettings({ ...settings, includeHistory: false });
    await f.bridge.connect(context); await f.click('upload');
    await f.bridge.sync(context.workspacePath, context.conversationId);
    f.setHistory([message('new-1', 'user', 'Do not upload after pause')]);
    f.remote.beforeRequest = async request => {
      if (request.method === 'POST' && /\/messages$/.test(request.path) && !isConfirmation(request.body)) throw Object.assign(httpError(429), { retryAfterMs: 80_000 });
    };
    await assert.rejects(f.bridge.sync(context.workspacePath, context.conversationId), /429/);
    const failed = f.remote.uploads().length;
    await f.bridge.setListening(f.status().id, false);
    assert.equal(f.status().uploadState, 'paused');
    assert.equal(f.status().rateLimited, undefined);
    assert.equal(f.status().retryAt, undefined);
    assert.equal(f.status().error, undefined);
    const stored = JSON.parse(await readFile(join(directory, 'discord-conversations.json'), 'utf8')).bindings[0];
    assert.equal(stored.retryAt, undefined);
    f.remote.beforeRequest = undefined;
    t.mock.timers.tick(90_000);
    await f.bridge.saveSettings(settings);
    assert.equal(f.remote.uploads().length, failed);
    await f.bridge.connect(context);
    assert.equal(f.status().uploadState, 'pending');
    assert.equal(f.status().rateLimited, undefined);
    assert.equal(f.status().retryAt, undefined);
    await f.bridge.sync(context.workspacePath, context.conversationId);
    assert.equal(f.remote.uploads().length, failed, 'A reconnect does not inherit the previous upload authorization.');
  } finally { f.bridge.stop(); t.mock.timers.reset(); }
}));
