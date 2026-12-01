import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ChatService, titleFrom, type Chat } from '../../src/core/chat';
import { displayPath, summarizeInput } from '../../src/core/coordinator';
import { addFolder, createKodespace } from '../../src/core/kodespace';
import { Redactor } from '../../src/core/redact';
import { RequestBroker } from '../../src/core/requests';
import { Store } from '../../src/core/store';
import type { Kodespace } from '../../src/core/types';
import { ScriptedAdapter, tempDir, waitFor, type Script } from './helpers';

const node = process.execPath;

async function harness(scripts: Script[], o: { noAssistant?: boolean; featureRunning?: string } = {}) {
  const storage = await tempDir('kodes-chat-st-');
  const app = await tempDir('kodes-chat-app-');
  const web = await tempDir('kodes-chat-web-');
  const store = new Store(storage);
  let ks: Kodespace = createKodespace('shop', [], { model: 'claude-opus-5-5', effort: 'high' });
  ks = addFolder(ks, app, 'app').kodespace;
  ks = addFolder(ks, web, 'web').kodespace;
  if (o.noAssistant) {
    const { assistant: _a, ...rest } = ks.agents;
    ks = { ...ks, agents: rest };
  }
  await store.writeKodespace(ks);
  await store.writeSetup('app', { commands: { test: { run: [node, 'run-tests.js'], report: 'r.json' }, build: { run: [node, '-e', '0'] } }, verify: ['build'] });
  const adapter = new ScriptedAdapter(scripts);
  const broker = new RequestBroker();
  const state = { featureRunning: o.featureRunning };
  const chats = new ChatService({
    store,
    adapter: () => adapter,
    broker,
    redactor: new Redactor({}),
    settings: () => ({ chatBudgetUsd: 2, taskTimeoutMinutes: 60, agentDefaults: { model: 'claude-opus-5-5', effort: 'high' } }),
    featureRunning: () => state.featureRunning,
    contexts: async (aliases) => Object.fromEntries(aliases.map((a) => [a, `MAP OF ${a}`])),
    claudeConfig: async () => undefined,
    saveKodespace: (k) => store.writeKodespace(k),
  });
  return { chats, adapter, broker, store, app, web, state };
}

const answer =
  (text: string, cost = 0.02): Script =>
  async (ctl) => {
    ctl.emit({ type: 'text', text, partial: false });
    return { finalMessage: text, costUsd: cost };
  };

const kinds = async (chats: ChatService, id: string) => (await chats.transcript(id)).map((e) => `${e.kind}:${e.text}`);

describe('chats', () => {
  it('the first message gives Claude the folders and their maps; the chat reads only and continues its session', async () => {
    const h = await harness([answer('multiply returns a*b (app/src/calc.ts:3).'), answer('divide is not implemented.')]);
    const chat = await h.chats.create();
    await h.chats.send(chat.id, 'How does multiply work?');
    const first = h.adapter.runs[0];
    expect(first).toMatchObject({ mode: 'chat', chatAccess: { commands: false, edits: false }, allowedCommands: [], folder: h.app, otherFolders: [h.web], agent: { name: 'assistant', effort: 'medium' } });
    expect(first.role).toMatch(/Edits are not allowed in this chat/);
    expect(first.role).toMatch(/Commands are not allowed in this chat/);
    expect(first.agent.instructions).toMatch(/^You are the assistant\./);
    expect(first.prompt).toMatch(/### app \(working folder\): .*\n- declared commands: "test"/);
    expect(first.prompt).toMatch(/MAP OF app[\s\S]*### web: [\s\S]*MAP OF web/);
    expect(first.prompt).toMatch(/## The user's message\nHow does multiply work\?$/);

    let c = (await h.chats.get(chat.id))!;
    expect(c.title).toBe('How does multiply work?');
    expect(c.sessionId).toBe('session-0');
    expect(c.costUsd).toBeCloseTo(0.02);
    // The answer is shown once (as written), then its cost.
    const t = await kinds(h.chats, chat.id);
    expect(t.filter((x) => x.startsWith('text:'))).toEqual(['text:multiply returns a*b (app/src/calc.ts:3).']);
    expect(t[0]).toBe('user:How does multiply work?');
    expect(t[t.length - 1]).toMatch(/^cost:\$0\.0200/);

    // A follow-up continues the same session with just the message.
    await h.chats.send(chat.id, 'And divide?');
    expect(h.adapter.runs[1]).toMatchObject({ resumeSessionId: 'session-0', prompt: 'And divide?' });
    c = (await h.chats.get(chat.id))!;
    expect(c.runs.map((r) => `${r.kind}:${r.status}`)).toEqual(['chat:completed', 'chat:completed']);
  });

  it('a kodespace made before chats gets the assistant agent on its first chat', async () => {
    const h = await harness([answer('ok')], { noAssistant: true });
    const chat = await h.chats.create();
    await h.chats.send(chat.id, 'hi');
    const ks = (await h.store.readKodespace())!;
    expect(ks.agents.assistant).toMatchObject({ model: 'claude-opus-5-5', effort: 'medium' });
    expect(h.adapter.runs[0].agent.name).toBe('assistant');
  });

  it("commands pre-approve the working folder's declared commands; a change of access is told to the session", async () => {
    const h = await harness([answer('a'), answer('b')]);
    const chat = await h.chats.create({ access: { commands: true } });
    await h.chats.send(chat.id, 'Run the tests');
    expect(h.adapter.runs[0].chatAccess).toEqual({ commands: true, edits: false });
    expect(h.adapter.runs[0].allowedCommands).toEqual([[node, 'run-tests.js'], [node, '-e', '0']]);
    expect(h.adapter.runs[0].role).toMatch(/Commands are allowed in this chat/);

    await h.chats.update(chat.id, { access: { edits: true } });
    await h.chats.send(chat.id, 'Now fix it');
    expect(h.adapter.runs[1].prompt).toBe("(Kode-S: the user changed this chat's settings. From now on you may read, run commands and edit files (you approve every edit and every undeclared command).)\n\nNow fix it");
    expect(h.adapter.runs[1].role).toMatch(/Edits are allowed in this chat/);
    expect(await kinds(h.chats, chat.id)).toContain('status:This chat may now read, run commands and edit files (you approve every edit and every undeclared command).');
  });

  it('an edit waits for the user in the shared requests, is logged in the chat, and "allow for this chat" is remembered', async () => {
    const edit = { kind: 'permission' as const, toolName: 'Edit', input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }, reason: 'a chat edit: you approve every edit' };
    const editing: Script = async (ctl) => {
      const d = await ctl.ask(edit);
      return { finalMessage: `decision ${d.type}`, costUsd: 0.01 };
    };
    const h = await harness([editing, editing]);
    const chat = await h.chats.create({ access: { edits: true } });
    const sent = h.chats.send(chat.id, 'Rename a to b');
    await waitFor(() => h.broker.pending().length === 1);
    const pr = h.broker.pending()[0];
    expect(pr).toMatchObject({ ownerKind: 'chat', ownerId: chat.id, folderAlias: 'app', agent: 'assistant' });
    expect(h.chats.blocksFeatures()).toMatch(/A chat that can run commands or edit files is answering/);
    expect(h.broker.decide(pr.request.id, { type: 'allow-task' })).toBe(true);
    await sent;
    expect(h.chats.blocksFeatures()).toBeUndefined();
    const t = await kinds(h.chats, chat.id);
    expect(t).toContain('request:Waiting for you: Edit src/a.ts');
    expect(t).toContain('request:Allowed for this chat: Edit src/a.ts');

    // The same edit later in the chat is allowed without asking.
    await h.chats.send(chat.id, 'Again');
    expect(h.broker.pending()).toEqual([]);
    expect(h.broker.all().some((r) => r.state === 'remembered' && r.ownerId === chat.id)).toBe(true);
  });

  it('while a feature runs a chat may only read, and only one chat at a time may act', async () => {
    const h = await harness([answer('read-only answer')], { featureRunning: 'f1' });
    const acting = await h.chats.create({ access: { edits: true } });
    await expect(h.chats.send(acting.id, 'Change it')).rejects.toThrow(/A feature is running/);
    const reading = await h.chats.create();
    await h.chats.send(reading.id, 'Explain it');
    expect(h.adapter.runs).toHaveLength(1);
  });

  it("the budget limits each answer, and a spent budget stops the chat until it is raised", async () => {
    const h = await harness([answer('expensive', 0.06), answer('after raise')]);
    const chat = await h.chats.create({ budgetUsd: 0.05 });
    await h.chats.send(chat.id, 'Explain everything');
    expect(h.adapter.runs[0].maxBudgetUsd).toBeCloseTo(0.05);
    await expect(h.chats.send(chat.id, 'More')).rejects.toThrow(/This chat's budget of \$0\.05 is spent/);
    await h.chats.update(chat.id, { budgetUsd: 1 });
    await h.chats.send(chat.id, 'More');
    expect(h.adapter.runs[1].maxBudgetUsd).toBeCloseTo(1 - 0.06 + 0.06); // what is left, plus the session's earlier cost
  });

  it('a session that can no longer be continued starts again with the conversation so far', async () => {
    const gone: Script = async () => ({ status: 'failed', finalMessage: '', error: 'No conversation found', costUsd: 0 });
    const h = await harness([answer('It is in calc.ts.'), gone, answer('Here it is again.')]);
    const chat = await h.chats.create();
    await h.chats.send(chat.id, 'Where is multiply?');
    await h.chats.send(chat.id, 'Show me its test');
    const [, resumed, fresh] = h.adapter.runs;
    expect(resumed.resumeSessionId).toBe('session-0');
    expect(fresh.resumeSessionId).toBeUndefined();
    expect(fresh.prompt).toMatch(/## The conversation so far\n[^\n]*\nUser: Where is multiply\?\n\nYou: It is in calc\.ts\.\n/);
    expect(fresh.prompt).toMatch(/## The user's message\nShow me its test$/);
    const t = await kinds(h.chats, chat.id);
    expect(t).toContain('status:The earlier session could not be continued; starting a new one with the conversation so far.');
    expect(t.filter((x) => x.startsWith('error:'))).toEqual([]);
    expect((await h.chats.get(chat.id))!.sessionId).toBe('session-2');
  });

  it('Stop ends the answer and the chat can be used again; a chat can not be changed or deleted while answering', async () => {
    const slow: Script = (ctl) => new Promise((resolve) => ctl.signal.addEventListener('abort', () => resolve({ finalMessage: '' })));
    const h = await harness([slow, answer('fine')]);
    const chat = await h.chats.create();
    const sent = h.chats.send(chat.id, 'Take your time');
    await waitFor(() => h.adapter.runs.length === 1);
    expect(h.chats.isRunning(chat.id)).toBe(true);
    await expect(h.chats.send(chat.id, 'again')).rejects.toThrow(/still answering/);
    await expect(h.chats.update(chat.id, { access: { edits: true } })).rejects.toThrow(/answering in this chat/);
    await expect(h.chats.delete(chat.id)).rejects.toThrow(/Stop it first/);
    await h.chats.cancel(chat.id);
    await sent;
    expect(h.chats.isRunning(chat.id)).toBe(false);
    expect(await kinds(h.chats, chat.id)).toContain('status:Stopped.');
    await h.chats.send(chat.id, 'Quick one');
    expect((await kinds(h.chats, chat.id)).filter((x) => x.startsWith('text:'))).toEqual(['text:fine']);
  });

  it('chats are saved with their transcript; another window lists them; delete removes them', async () => {
    const h = await harness([answer('saved')]);
    const chat = await h.chats.create({ focus: 'web' });
    await h.chats.send(chat.id, 'Remember me');
    expect(h.adapter.runs[0].folder).toBe(h.web);
    const again = new ChatService({
      store: h.store,
      adapter: () => h.adapter,
      broker: new RequestBroker(),
      redactor: new Redactor({}),
      settings: () => ({ chatBudgetUsd: 2, taskTimeoutMinutes: 60, agentDefaults: { model: 'm', effort: 'high' } }),
      featureRunning: () => undefined,
      contexts: async () => ({}),
      claudeConfig: async () => undefined,
      saveKodespace: async () => undefined,
    });
    const listed = await again.list();
    expect(listed.map((c: Chat) => c.title)).toEqual(['Remember me']);
    expect((await again.transcript(chat.id)).map((e) => e.kind)).toEqual(['user', 'text', 'cost']);
    await again.delete(chat.id);
    expect(await again.list()).toEqual([]);
  });

  it('changing the working folder starts a new session there', async () => {
    const h = await harness([answer('one'), answer('two')]);
    const chat = await h.chats.create();
    await h.chats.send(chat.id, 'About app');
    await h.chats.update(chat.id, { focus: 'web' });
    await h.chats.send(chat.id, 'About web');
    expect(h.adapter.runs[1]).toMatchObject({ folder: h.web, resumeSessionId: undefined });
    expect(h.adapter.runs[1].prompt).toMatch(/### web \(working folder\)/);
  });

  it('requests and tool steps show paths in the folders as alias/path', async () => {
    let page = '';
    const editing: Script = async (ctl) => {
      ctl.emit({ type: 'tool', id: 't', name: 'Read', input: { file_path: page } });
      await ctl.ask({ kind: 'permission', toolName: 'Edit', input: { file_path: page, old_string: 'a', new_string: 'b' }, reason: 'r' });
      return { finalMessage: 'done', costUsd: 0.01 };
    };
    const h = await harness([editing]);
    page = path.join(h.web, 'src', 'page.ts');
    const chat = await h.chats.create({ access: { edits: true } });
    const sent = h.chats.send(chat.id, 'Edit the page');
    await waitFor(() => h.broker.pending().length === 1);
    expect(h.broker.pending()[0].roots).toEqual({ app: h.app, web: h.web });
    h.broker.decide(h.broker.pending()[0].request.id, { type: 'deny' });
    await sent;
    const t = await kinds(h.chats, chat.id);
    expect(t).toContain('tool:Read web/src/page.ts');
    expect(t).toContain('request:Waiting for you: Edit web/src/page.ts');
    expect(t).toContain('request:Denied: Edit web/src/page.ts');
    // Outside the folders a path stays as it is.
    expect(displayPath(page, { app: h.app })).toBe(page);
    expect(summarizeInput({ file_path: page }, { web: h.web })).toBe('web/src/page.ts');
  });

  it('titles come from the first line of the first message', () => {
    expect(titleFrom('  Where is X?\nmore')).toBe('Where is X?');
    expect(titleFrom('a'.repeat(80))).toBe(`${'a'.repeat(57)}…`);
    expect(path.basename('x')).toBe('x');
  });
});
