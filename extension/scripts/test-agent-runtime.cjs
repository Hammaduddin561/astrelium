// End-to-end check of AgentRuntime against the real local Ollama model.
// Mocks only the `vscode` module; everything else (fs, exec, fetch) is real.
const Module = require('module');
const fs = require('fs');
const path = require('path');

const WS = path.join(__dirname, '..', '.agent-test-ws');
fs.rmSync(WS, { recursive: true, force: true });
fs.mkdirSync(path.join(WS, 'src'), { recursive: true });
fs.writeFileSync(path.join(WS, 'src', 'greet.js'), 'function greet(name) {\n  return "Hello " + name;\n}\n\nmodule.exports = { greet };\n');
fs.writeFileSync(path.join(WS, 'README.md'), '# Demo project\n');

const fakeVscode = {
    workspace: {
        workspaceFolders: [{ uri: { fsPath: WS }, name: 'agent-test-ws' }],
        openTextDocument: async () => ({}),
        // Default is ask-first now; the harness runs with autonomous on so tools execute.
        getConfiguration: () => ({ get: (key, def) => (key === 'autonomous' ? true : def) })
    },
    window: {
        activeTextEditor: undefined,
        showTextDocument: async () => {},
        // Stand-in for the permission dialog: approve every request.
        showWarningMessage: async () => 'Allow'
    },
    Uri: { file: (p) => ({ fsPath: p }) }
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'vscode') return 'vscode';
    return origResolve.call(this, request, ...rest);
};
require.cache['vscode'] = { id: 'vscode', filename: 'vscode', loaded: true, exports: fakeVscode };

const { AgentRuntime } = require('../out/agentRuntime.js');

const results = [];
function record(name, pass, detail) {
    results.push({ name, pass, detail });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' :: ' + detail : ''}`);
}

async function turn(agent, sessionId, text) {
    const events = [];
    const reply = await agent.runTurn({
        sessionId,
        userText: text,
        onEvent: (e) => {
            events.push(e);
            // Stand-in for the user clicking "Allow" on the inline permission card.
            if (e.type === 'permission_request') agent.resolvePermission(e.id, 'allow');
        }
    });
    return { reply, events, cards: events.filter((e) => e.type === 'tool_card') };
}

(async () => {
    const agent = new AgentRuntime();
    const t0 = Date.now();

    // 1. Conversational turn should NOT need tools
    {
        const r = await turn(agent, 's1', 'Reply with exactly the word PONG and nothing else.');
        record('chat-only turn answers', r.reply.length > 0 && r.cards.length === 0, `reply="${r.reply.slice(0, 60)}" cards=${r.cards.length}`);
    }

    // 2. Codebase question should use list/read tools
    {
        const r = await turn(agent, 's2', 'What files are in this workspace? Use the tools to check.');
        const used = r.cards.map((c) => c.kind);
        record('list/read tool used for workspace question', used.some((k) => k === 'list' || k === 'read' || k === 'search'), `cards=${JSON.stringify(used)} reply="${r.reply.slice(0, 120)}"`);
    }

    // 3. Read a file explicitly
    {
        const r = await turn(agent, 's3', 'Read src/greet.js and tell me what greet() returns.');
        const readCard = r.cards.find((c) => c.kind === 'read');
        record('read_file tool executed', !!readCard, readCard ? `target=${readCard.target}` : 'no read card');
    }

    // 4. Create a new file through write_file
    {
        const r = await turn(agent, 's4', 'Create a file named notes.txt in the workspace root containing exactly the line: agent wrote this');
        const onDisk = path.join(WS, 'notes.txt');
        const exists = fs.existsSync(onDisk);
        const content = exists ? fs.readFileSync(onDisk, 'utf8') : '';
        record('write_file created notes.txt on disk', exists, exists ? `content=${JSON.stringify(content.slice(0, 60))}` : `cards=${JSON.stringify(r.cards.map((c) => c.kind))} reply=${JSON.stringify(r.reply.slice(0, 300))}`);
    }

    // 5. Edit an existing file through edit_file
    {
        const before = fs.readFileSync(path.join(WS, 'src', 'greet.js'), 'utf8');
        const r = await turn(agent, 's5', 'In src/greet.js, change the greeting from "Hello " to "Hi ". Use edit_file.');
        const after = fs.readFileSync(path.join(WS, 'src', 'greet.js'), 'utf8');
        const edited = after !== before && after.includes('"Hi "');
        record('edit_file modified src/greet.js', edited, edited ? 'greeting changed' : `cards=${JSON.stringify(r.cards.map((c) => c.kind))}`);

        // 6. Undo the last edit card, if produced
        const editCard = r.cards.find((c) => c.kind === 'edit' && c.editId);
        if (editCard) {
            const undo = await agent.undoEdit(editCard.editId);
            const restored = fs.readFileSync(path.join(WS, 'src', 'greet.js'), 'utf8') === before;
            record('undoEdit restores original file', undo.ok && restored, undo.message);
        } else {
            record('undoEdit restores original file', false, 'no edit card with editId produced');
        }
    }

    // 7. run_command executes in workspace root
    {
        const r = await turn(agent, 's7', 'Run the shell command "node -v" and tell me the version.');
        const cmd = r.cards.find((c) => c.kind === 'command');
        record('run_command executed', !!cmd, cmd ? `target=${cmd.target} ${cmd.detail}` : 'no command card');
    }

    // 8. Path traversal must be blocked
    {
        const r = await agent._executeTool('read_file', { path: '../../etc/hosts' }, WS);
        record('path traversal blocked', /not found|Invalid path/i.test(r.output), r.output.slice(0, 80));
    }

    const passed = results.filter((r) => r.pass).length;
    console.log(`\n${passed}/${results.length} passed in ${Math.round((Date.now() - t0) / 1000)}s`);
    process.exit(passed === results.length ? 0 : 1);
})().catch((err) => {
    console.error('HARNESS ERROR:', err);
    process.exit(2);
});
