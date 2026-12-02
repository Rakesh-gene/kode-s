import * as assert from 'node:assert';
import * as path from 'node:path';
import * as vm from 'node:vm';
import * as vscode from 'vscode';
import { getApi, labels, ScriptedAgent, stub, waitFor, type Api, type Script } from './support';

interface Handle {
  html: string;
  id?: string;
  receive(m: unknown): Promise<unknown>;
  dispose(): void;
}
type ChatApi = Api & { panels: { draftChat(): Handle | undefined; chat(id: string): Handle | undefined; draftFeature(): Handle | undefined } };

const answer =
  (text: string, cost = 0.02): Script =>
  async (ctl) => {
    ctl.emit({ type: 'text', text });
    return { finalMessage: text, costUsd: cost };
  };

function messages(api: Api): Record<string, any>[] {
  return api.webviewTraffic.map((t) => JSON.parse(t));
}

/** The latest state the chat page received for this chat. */
function chatState(api: Api, id: string): Record<string, any> | undefined {
  return messages(api).reverse().find((m) => m.type === 'state' && m.chat?.id === id);
}

function compilePageScript(html: string): void {
  const m = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, 'page has a nonce script');
  assert.doesNotThrow(() => new vm.Script(m![1]), 'page script compiles');
  assert.ok(!/ style="/.test(html.replace(/<style[\s\S]*?<\/style>/, '')), 'no inline style attributes (blocked by the CSP)');
}

async function answered(api: Api, id: string, count: number): Promise<void> {
  await waitFor(async () => !api.chats.isRunning(id) && (await api.chats.transcript(id)).filter((e) => e.kind === 'cost').length >= count, 20000, `answer ${count}`);
}

describe('Chats: ask Claude about the folders, outside the feature workflow', () => {
  let api: ChatApi;
  let restore: (() => void)[] = [];
  let calc: string;
  let chatId: string;

  beforeEach(async () => {
    api = (await getApi()) as ChatApi;
    await waitFor(() => api.coordinator.activeFeatureId === undefined && api.chats.runningIds().length === 0, 30000, 'idle');
    calc = api.kodespace.current!.folders.calc.path;
    const info = stub(api, 'info', () => undefined);
    const warn = stub(api, 'warn', () => undefined);
    const error = stub(api, 'error', () => undefined);
    restore = [info.restore, warn.restore, error.restore];
  });
  afterEach(async function () {
    restore.forEach((r) => r());
    if (this.currentTest?.state === 'failed') console.log('--- Kode-S log tail:\n' + api.log.lines.slice(-40).join(''));
  });

  it('Ask Kode-S opens a chat: the first message is answered read-only, a follow-up continues the session, and the chat is listed', async () => {
    // A continued session reports its total cost so far, as the runtime does.
    const agent = new ScriptedAgent([answer('multiply is in run-tests.js:3.', 0.02), answer('There is one test.', 0.04)]);
    api.setAdapter(agent);
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.newChat'), undefined, 'no chat is saved before the first message');
    const chat = api.panels.draftChat()!;
    assert.ok(chat, 'a new chat is open');
    compilePageScript(chat.html);
    await chat.receive({ type: 'ready' });
    const draft = messages(api).reverse().find((m) => m.type === 'state' && m.draft)!;
    assert.deepStrictEqual(draft.folders, ['calc']);
    assert.deepStrictEqual(draft.chat.access, { commands: false, edits: false });

    await chat.receive({ type: 'send', text: 'Where is multiply?' });
    chatId = chat.id!;
    assert.match(chatId, /^chat-/);
    assert.strictEqual(api.panels.chat(chatId)?.html, chat.html, 'the draft is now this chat');
    await answered(api, chatId, 1);
    const first = agent.runs[0];
    assert.strictEqual(first.mode, 'chat');
    assert.deepStrictEqual(first.chatAccess, { commands: false, edits: false });
    assert.strictEqual(first.agent.name, 'assistant');
    assert.match(first.prompt, /### calc \(working folder\)/);
    assert.match(first.prompt, /## The user's message\nWhere is multiply\?$/);
    // The answer reached the page as it was written.
    assert.ok(messages(api).some((m) => m.type === 'activity' && m.entry.kind === 'text' && m.entry.text === 'multiply is in run-tests.js:3.'));

    await chat.receive({ type: 'send', text: 'Any tests?' });
    await answered(api, chatId, 2);
    assert.strictEqual(agent.runs[1].resumeSessionId, 'it-session-0');
    assert.strictEqual(agent.runs[1].prompt, 'Any tests?');
    await waitFor(() => chatState(api, chatId)?.busy === false && chatState(api, chatId)?.chat.title === 'Where is multiply?', 10000, 'chat state');
    assert.match(chatState(api, chatId)!.chat.costUsd.toFixed(2), /0\.04/);
    await waitFor(async () => (await labels(api, 'chats')).some((l) => l.startsWith('Where is multiply? — $0.04')), 10000, 'Chats view');
  });

  it('a file reference in an answer opens the file at its line, only inside the kodespace folders', async () => {
    const chat = api.panels.chat(chatId)!;
    await chat.receive({ type: 'openFile', path: 'run-tests.js', line: 2 });
    await waitFor(() => vscode.window.activeTextEditor?.document.uri.fsPath.toLowerCase() === path.join(calc, 'run-tests.js').toLowerCase(), 10000, 'file open');
    assert.strictEqual(vscode.window.activeTextEditor!.selection.active.line, 1);
    await chat.receive({ type: 'openFile', path: 'calc/package.json' });
    await waitFor(() => vscode.window.activeTextEditor?.document.uri.fsPath.toLowerCase() === path.join(calc, 'package.json').toLowerCase(), 10000, 'alias path open');
    const notice = stub(api, 'info', () => undefined);
    await chat.receive({ type: 'openFile', path: '../../outside.txt' });
    notice.restore();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('with edits allowed, every edit asks in the chat and is decided there; features wait meanwhile', async () => {
    const edit: Script = async (ctl) => {
      const d = await ctl.ask({ kind: 'permission', toolName: 'Edit', input: { file_path: path.join(calc, 'run-tests.js'), old_string: 'a', new_string: 'b' }, reason: 'a chat edit: you approve every edit' });
      return { finalMessage: `Edit ${d.type}.`, costUsd: 0.01 };
    };
    api.setAdapter(new ScriptedAgent([edit]));
    await vscode.commands.executeCommand('kodeS.newChat');
    const chat = api.panels.draftChat()!;
    await chat.receive({ type: 'ready' });
    await chat.receive({ type: 'settings', edits: true });
    await chat.receive({ type: 'send', text: 'Rename a to b' });
    const id = chat.id!;
    await waitFor(() => (chatState(api, id)?.requests ?? []).length === 1, 20000, 'edit request in the chat');
    const req = chatState(api, id)!.requests[0];
    assert.strictEqual(req.toolName, 'Edit');
    assert.strictEqual(req.isEdit, true);
    assert.ok(api.coordinator.pendingRequests().some((r) => r.ownerKind === 'chat' && r.ownerId === id), 'in the shared requests');
    assert.ok((await labels(api, 'requests')).some((l) => l.includes('chat · calc · waiting for you')));
    // A chat that can edit is answering: no feature may start (the user is told why, and nothing is created).
    const errors = stub(api, 'error', () => undefined);
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.newFeature', { description: 'Not now', budgetUsd: 1 }), undefined);
    errors.restore();
    assert.match(String(errors.calls[0]?.[0]), /A chat that can run commands or edit files is answering/);

    await chat.receive({ type: 'decide', requestId: req.id, decision: { type: 'allow-once' } });
    await answered(api, id, 1);
    const t = await api.chats.transcript(id);
    assert.ok(t.some((e) => e.kind === 'request' && e.text.startsWith('Allowed once: Edit')));
    assert.ok(t.some((e) => e.kind === 'text' && e.text === 'Edit allow-once.'));
    chat.dispose();
  });

  it('the Model and Reasoning pickers choose the model and effort for this chat only', async () => {
    const agent = new ScriptedAgent([answer('Answered with Sonnet.')]);
    api.setAdapter(agent);
    const assistant = JSON.parse(JSON.stringify(api.kodespace.current!.agents.assistant));
    await vscode.commands.executeCommand('kodeS.newChat');
    const chat = api.panels.draftChat()!;
    await chat.receive({ type: 'ready' });
    // The page does not wait for the model list: it arrives in a later state (at once when cached).
    await waitFor(() => Array.isArray(messages(api).reverse().find((m) => m.type === 'state' && m.draft)?.models), 10000, 'model list');
    const draft = messages(api).reverse().find((m) => m.type === 'state' && m.draft)!;
    assert.deepStrictEqual(draft.models.map((m: { id: string }) => m.id), ['claude-opus-5-5', 'claude-sonnet-5-5'], 'the models come from the runtime');
    assert.deepStrictEqual(draft.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.strictEqual(draft.efforts.length, 5);
    assert.strictEqual(draft.chat.model, null, "the agent's model by default");
    assert.strictEqual(draft.chat.effort, null, "the agent's effort by default");
    assert.strictEqual(draft.chat.agentModel, assistant.model);
    assert.strictEqual(draft.chat.agentEffort, assistant.effort);
    compilePageScript(chat.html);
    assert.match(chat.html, /<select id="model"><\/select>/);
    assert.match(chat.html, /<select id="effort"><\/select>/);

    await chat.receive({ type: 'settings', model: 'claude-sonnet-5-5', effort: 'high' });
    await chat.receive({ type: 'send', text: 'Which model are you?' });
    const id = chat.id!;
    await answered(api, id, 1);
    assert.strictEqual(agent.runs[0].agent.model, 'claude-sonnet-5-5');
    assert.strictEqual(agent.runs[0].agent.effort, 'high');
    const saved = (await api.chats.get(id)) as unknown as { model?: string; effort?: string };
    assert.deepStrictEqual({ model: saved.model, effort: saved.effort }, { model: 'claude-sonnet-5-5', effort: 'high' });
    assert.deepStrictEqual(api.kodespace.current!.agents.assistant, assistant, "the agent's profile is unchanged");

    // An effort the page can not offer is ignored.
    await chat.receive({ type: 'settings', effort: 'extreme' });
    assert.strictEqual(((await api.chats.get(id)) as unknown as { effort?: string }).effort, 'high');
    await waitFor(() => chatState(api, id)?.chat.effort === 'high' && chatState(api, id)?.chat.model === 'claude-sonnet-5-5', 10000, 'chat state');

    // Editing the agent updates the open chat's "Agent's (…)" choice at once.
    await vscode.commands.executeCommand('kodeS.editAgent', 'assistant', { name: 'assistant', profile: { ...assistant, effort: 'low' } });
    await waitFor(() => chatState(api, id)?.chat.agentEffort === 'low', 10000, 'agent effort in the open chat');
    await vscode.commands.executeCommand('kodeS.editAgent', 'assistant', { name: 'assistant', profile: assistant });
    chat.dispose();
  });

  it('Turn into feature opens New Feature with the chat as its description', async () => {
    await vscode.commands.executeCommand('kodeS.openChat', chatId);
    const chat = api.panels.chat(chatId)!;
    await chat.receive({ type: 'toFeature' });
    const draft = api.panels.draftFeature();
    assert.ok(draft, 'New Feature is open');
    const prefill = messages(api).reverse().find((m) => m.type === 'prefill');
    assert.match(prefill!.text, /^From the chat "Where is multiply\?":\n\nWhat I asked:\n- Where is multiply\?\n- Any tests\?\n\nClaude's last answer:\nThere is one test\./);
    draft!.dispose();
  });

  it('Ask Kode-S About This and About Selection start a chat about the file', async () => {
    await vscode.commands.executeCommand('kodeS.askAbout', { alias: 'calc', rel: 'run-tests.js', fsPath: path.join(calc, 'run-tests.js') });
    assert.ok(api.panels.draftChat());
    assert.strictEqual(messages(api).reverse().find((m) => m.type === 'prefill')!.text, 'About calc/run-tests.js: ');

    const doc = await vscode.workspace.openTextDocument(path.join(calc, 'run-tests.js'));
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(0, 0, 1, 5);
    await vscode.commands.executeCommand('kodeS.askAboutSelection');
    const text = messages(api).reverse().find((m) => m.type === 'prefill')!.text as string;
    assert.match(text, /^About calc\/run-tests\.js, lines 1-2:\n```javascript\n/);
    api.panels.draftChat()!.dispose();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('a chat is renamed and deleted from the Chats view, closing its page', async () => {
    const rename = stub(api, 'inputBox', () => 'Multiply questions');
    await vscode.commands.executeCommand('kodeS.renameChat', chatId);
    rename.restore();
    assert.strictEqual((await api.chats.get(chatId))!.title, 'Multiply questions');
    await vscode.commands.executeCommand('kodeS.openChat', chatId);
    assert.ok(api.panels.chat(chatId));
    assert.strictEqual(await vscode.commands.executeCommand('kodeS.deleteChat', chatId, false), true);
    assert.ok(!(await api.chats.list()).some((c) => c.id === chatId));
    assert.strictEqual(api.panels.chat(chatId), undefined);
  });
});
