# Astrelium

![Astrelium Banner](extension/assets/astrelium-banner.jpg)

Astrelium is a coding-agent extension for editors that support the VS Code extension API, including VS Code, Cursor, VSCodium, and Windsurf. It adds a chat sidebar that talks to a local Ollama model, OpenAI, Anthropic, or any OpenAI-compatible provider you add yourself. In Agent mode the model can read the workspace, edit files, run commands, and call MCP tools. Ask mode answers without tools.

The extension source lives in `extension/`. The `.vscode` folder is only editor launch config for running the extension during development.

![Astrelium chat](extension/assets/astrelium-screenshot.png)

## High-level architecture

```mermaid
flowchart LR
    User[Developer] --> IDE[VS Code, Cursor, or compatible editor]
    IDE --> Sidebar[Astrelium chat sidebar]
    Sidebar --> Runtime[Agent runtime]
    Runtime --> Ollama[Local Ollama]
    Runtime --> Cloud[OpenAI or Anthropic]
    Runtime --> Custom[Custom OpenAI-compatible provider]
    Runtime --> Workspace[Open workspace]
    Runtime --> MCP[MCP servers]
    Runtime --> Memory[Chat memory and workspace index]
```

The sidebar is a webview. The extension host owns auth, settings, secrets, history, and the agent loop. Models never talk to the workspace directly. Every file read, edit, command, and MCP call goes through the runtime.

## Components

```mermaid
flowchart TB
    Activate[activate] --> Auth[AuthService]
    Activate --> GitHub[GitHubReposService]
    Activate --> Skills[SkillsHost]
    Activate --> MCP[McpManager]
    Activate --> View[ChatViewProvider]
    View --> Runtime[AgentRuntime]
    View --> Auth
    View --> Skills
    View --> MCP
    Runtime --> Memory[ConversationMemory]
    Runtime --> Index[Workspace memory index]
    Runtime --> Tools[Built-in tools]
    Runtime --> MCP
```

| Part | File | Role |
| --- | --- | --- |
| Extension entry | `extension/src/extension.ts` | Activation, commands, chat webview, settings, history |
| Agent loop | `extension/src/agentRuntime.ts` | Streaming, tool calls, permissions, undo |
| MCP | `extension/src/mcp/mcpManager.ts` | stdio and HTTP MCP servers |
| Auth | `extension/src/auth/` | GitHub, Google, Microsoft, and local sign-in |
| Memory | `extension/src/memory/` | Cross-chat memory and workspace evidence |
| Skills | `extension/src/skills/` | Bundled, user, and project `SKILL.md` packs |
| Missions | `extension/src/orchestrator/autonomousUi.ts` | Autonomous mission entry |

## Folder layout

```mermaid
flowchart TB
    Repo[astrelium] --> Ext[extension]
    Repo --> License[LICENSE]
    Repo --> Readme[README.md]
    Ext --> Src[src]
    Ext --> Assets[assets]
    Ext --> Skills[skills]
    Ext --> Out[out compiled]
    Src --> Entry[extension.ts]
    Src --> Agent[agentRuntime.ts]
    Src --> AuthDir[auth]
    Src --> McpDir[mcp]
    Src --> MemDir[memory]
    Src --> SkillDir[skills]
    Src --> Orch[orchestrator]
    Src --> Tests[test]
    Assets --> Mark[astrelium-mark.png]
    Assets --> Diamond[marks/new4-diamond.svg]
```

## Startup

```mermaid
sequenceDiagram
    participant Editor as Editor
    participant Ext as Extension
    participant MCP as MCP manager
    participant View as Chat sidebar

    Editor->>Ext: activate on startup
    Ext->>Ext: create auth, skills, memory sync
    Ext->>MCP: connect enabled servers
    Ext->>View: register webview
    View->>View: restore chat history
    View->>Editor: show login or chat
```

The Activity Bar icon is `extension/assets/marks/new4-diamond.svg`. The chat view keeps its state when the sidebar is hidden.

## Sign-in

```mermaid
flowchart TD
    Open[Open Astrelium] --> Signed{Already signed in?}
    Signed -->|Yes| Chat[Show chat]
    Signed -->|No| Login[Login screen]
    Login --> GitHub[Continue with GitHub]
    Login --> Google[Google]
    Login --> Microsoft[Microsoft]
    Login --> Offline[Continue offline]
    GitHub --> Chat
    Google --> Chat
    Microsoft --> Chat
    Offline --> Chat
```

GitHub sign-in uses the editor's built-in GitHub authentication prompt. No GitHub client ID is required. Google and Microsoft need client IDs from `Astrelium: Set OAuth Clients`.

## One chat turn

```mermaid
sequenceDiagram
    participant User as User
    participant Chat as Chat sidebar
    participant Host as Extension host
    participant Agent as Agent runtime
    participant Model as Selected model

    User->>Chat: send message
    Chat->>Host: message with mode, model, effort, images
    Host->>Agent: runTurn
    Agent->>Model: stream with tools
    Model-->>Agent: text and tool calls
    Agent-->>Chat: thinking, tokens, tool cards
    Agent-->>Chat: final reply
```

Ask mode sends the turn with no tools and stops after the reply. Agent mode can loop through tool calls up to `astrelium.maxToolSteps`.

## Agent loop

```mermaid
flowchart TD
    Start[User message] --> Mode{Ask mode?}
    Mode -->|Yes| Answer[Stream answer only]
    Mode -->|No| Plan{Action request and autonomous off?}
    Plan -->|Yes| Draft[Draft a plan]
    Draft --> Approve{User allows the plan?}
    Approve -->|No| Stop[Stop the turn]
    Approve -->|Yes| Loop
    Plan -->|No| Loop[Stream model]
    Loop --> Calls{Tool calls?}
    Calls -->|No| Done[Show final reply]
    Calls -->|Yes| Permit[Permission check]
    Permit --> Run[Run tool]
    Run --> Loop
    Answer --> Done
```

When `astrelium.autonomous` is off, the first action request shows a plan and waits for one approval. After that, each edit or command still asks unless the user chose Always allow for that chat. When autonomous is on, tools run without those cards.

## Permissions

```mermaid
flowchart TD
    Call[Tool call] --> Auto{Autonomous or plan already approved?}
    Auto -->|Yes, plan path| Run[Run]
    Auto -->|No| Grant{Always allow for this chat?}
    Grant -->|Yes| Run
    Grant -->|No| Card[Permission card]
    Card --> Allow[Allow]
    Card --> Always[Always allow in this chat]
    Card --> Deny[Deny]
    Allow --> Run
    Always --> Run
    Deny --> Explain[Tell the model the action was denied]
```

Stopping a turn treats unanswered permission cards as denied.

## Providers

```mermaid
flowchart LR
    Picker[Model picker] --> Local[Ollama]
    Picker --> OpenAI[OpenAI]
    Picker --> Anthropic[Anthropic]
    Picker --> Custom[Custom provider]
    Local --> OllamaAPI["Ollama /api/chat"]
    OpenAI --> OpenAIAPI["OpenAI /chat/completions"]
    Anthropic --> AnthropicAPI["Anthropic /v1/messages"]
    Custom --> Compat["Custom base URL /chat/completions"]
```

Custom providers are saved in settings. API keys stay in editor secret storage. A custom provider can omit the key for a local server such as LM Studio.

Reasoning effort is shown only when the selected model supports it. The runtime maps that choice to Ollama `think`, OpenAI `reasoning_effort`, or Anthropic thinking budgets.

A stream that sends nothing for 3 minutes is stopped with an error instead of leaving the chat on Thinking.

## Built-in tools

```mermaid
flowchart TB
    Model[Model] --> Runtime[Agent runtime]
    Runtime --> MemorySearch[search_memory]
    Runtime --> List[list_files]
    Runtime --> Read[read_file]
    Runtime --> Search[search_files]
    Runtime --> Write[write_file]
    Runtime --> Edit[edit_file]
    Runtime --> Command[run_command]
    Runtime --> Preview[open_preview]
    Runtime --> McpTools[MCP tools]
```

Edits keep an undo snapshot. The chat can reopen the changed file or undo that edit. Commands run in the Astrelium terminal. `open_preview` serves the workspace and opens an HTML file in the browser.

## MCP

```mermaid
flowchart TD
    Plus[Composer plus menu] --> McpView[MCP list]
    McpView --> Toggle[Enable or disable]
    McpView --> Manage[Manage in Settings]
    Manage --> Add[Add stdio or HTTP server]
    Add --> Connect[initialize then tools/list]
    Connect --> Ready{Connected?}
    Ready -->|Yes| Expose[Expose tools to the model]
    Ready -->|No| Error[Show Error and Retry]
    Expose --> Call[tools/call]
```

Local servers use a command and arguments. Remote servers use a URL and optional headers. Enabled servers reconnect when the extension starts. Tool names are namespaced as `mcp__server__tool`.

## Memory and skills

```mermaid
flowchart LR
    Turn[New turn] --> Prompt[System prompt]
    Memory[Earlier chats] --> Prompt
    Index[Workspace index] --> Prompt
    Skills[Matching skills] --> Prompt
    Editor[Active file and selection] --> Prompt
    Prompt --> Model[Selected model]
```

- Chat memory is shared across chats and stored under the extension global storage.
- The workspace index lives in `.astrelium-memory/` and refreshes when files change.
- Skills load from `extension/skills/`, the user skills folder, and `.astrelium/skills/`.
- Editor context is included when `astrelium.includeEditorContext` is on.

Bundled skills: `code-review`, `debug`, `git-pr`, `memory-grounded`.

## History

```mermaid
flowchart TD
    Chat[Open chat tab] --> Messages[Messages in the tab]
    Messages --> Close[Close the tab]
    Close --> Archive[Save the thread to history]
    Archive --> Panel[History panel]
    Panel --> Restore[Open the saved thread again]
    Panel --> Clear[Clear history]
```

History and saved sessions are kept in extension global state. Closing a tab archives that chat. The history panel lists one row per chat, not the full transcript.

## Storage

```mermaid
flowchart TB
    Settings[Editor settings] --> Runtime[Runtime]
    Global[globalState] --> History[Chat history]
    Global --> Providers[Custom providers]
    Global --> McpCfg[MCP server configs]
    Secrets[Secret storage] --> Keys[API keys]
    GlobalStorage[globalStorage] --> MemFile[Conversation memory]
    GlobalStorage --> UserSkills[User skills]
    Workspace[Workspace] --> Index[.astrelium-memory]
    Workspace --> ProjectSkills[.astrelium/skills]
```

API keys are never written into the webview settings payload. The chat only learns whether a key is saved.

## Setup

1. Install [Ollama](https://ollama.com) and pull a model, for example `ollama pull gpt-oss:20b`.
2. Start Ollama. The default URL is `http://localhost:11434`.
3. Clone the repo and compile the extension:

```bash
git clone https://github.com/Hammaduddin561/astrelium.git
cd astrelium/extension
npm install
npm run compile
```

4. Open the `extension` folder in the editor and press `F5`, or launch:

```bash
code --extensionDevelopmentPath=. "C:\path\to\your\project" --new-window
```

Cloud or custom providers are added from the chat Settings panel. Ollama is enough for local use.

## Usage

1. Open the Astrelium icon in the Activity Bar.
2. Sign in, or continue offline.
3. Pick Agent or Ask, then pick a model.
4. Send a request. In Agent mode, approve the plan or each action when asked.
5. Use `+` to attach a file, switch to Ask, start a plan or debug prompt, or manage MCP servers.

Editor selection commands:

- `Astrelium: Explain This`
- `Astrelium: Fix This`
- `Astrelium: Generate Tests`
- `Astrelium: Add Documentation`

Other commands: Sign In, Sign Out, Set OAuth Clients, GitHub Repositories, Memory Layer, Skills, Autonomous Mission.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `astrelium.defaultMode` | `agent` | Agent can use tools. Ask only answers. |
| `astrelium.ollama.baseUrl` | `http://localhost:11434` | Local Ollama URL. |
| `astrelium.ollama.model` | empty | Preferred local model. Empty means auto-pick. |
| `astrelium.includeEditorContext` | `true` | Send the active file and selection. |
| `astrelium.temperature` | `0.2` | Model temperature. |
| `astrelium.contextWindow` | `8192` | Context size requested from Ollama. |
| `astrelium.maxToolSteps` | `6` | Tool rounds per Agent message. |
| `astrelium.commandTimeoutSeconds` | `20` | Timeout for agent commands. |
| `astrelium.autonomous` | `false` | Run tools without permission cards. |

## Development

```bash
cd extension
npm run compile
npm run watch
npm test
```

`npm test` launches the extension tests. Source maps are written next to the compiled files in `extension/out/`.

## Troubleshooting

**Chat stays on Thinking.** The selected model did not respond. Wait for the 3-minute timeout, or pick a faster model.

**Ollama errors.** Confirm `ollama serve` is running and the model appears in `ollama list`. Check `astrelium.ollama.baseUrl`.

**Custom provider fails.** Confirm the base URL, model ID, and API key. Local servers can leave the key empty.

**MCP server shows Error.** Open `+`, then MCP, and click Retry. For a local server, check the command, arguments, and that the command is on `PATH`.

**Extension does not load.** Run `npm install` and `npm run compile` in `extension/`, then reload the Extension Development Host.

## License

MIT License. See [LICENSE](LICENSE).
Copyright (c) 2023-2026 Md Hammaduddin.
