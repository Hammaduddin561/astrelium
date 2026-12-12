<h1 align="center">
  <img src="extension/assets/astrelium-extension-mark.png" alt="" width="72" height="72" align="absmiddle" />
  Astrelium
</h1>

<p align="center">
  <strong>Local coding agent for VS Code, Cursor, and compatible editors</strong><br />
  Chat sidebar, Agent and Ask modes, Ollama / OpenAI / Anthropic / custom providers, MCP tools
</p>

<p align="center">
  <a href="https://ollama.com"><img src="https://img.shields.io/badge/LLM-Ollama-111111?style=flat-square" alt="Ollama" /></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-tools-111111?style=flat-square" alt="MCP" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="https://code.visualstudio.com/"><img src="https://img.shields.io/badge/VS%20Code%20API-%3E%3D1.80-007ACC?style=flat-square" alt="VS Code API" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="#overview"><img src="https://img.shields.io/badge/Overview-111111?style=for-the-badge" alt="Overview" /></a>
  <a href="#screenshots"><img src="https://img.shields.io/badge/Screenshots-212121?style=for-the-badge" alt="Screenshots" /></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/Quick%20start-111111?style=for-the-badge" alt="Quick start" /></a>
  <a href="#product-loop"><img src="https://img.shields.io/badge/Product%20loop-212121?style=for-the-badge" alt="Product loop" /></a>
  <a href="#architecture"><img src="https://img.shields.io/badge/Architecture-111111?style=for-the-badge" alt="Architecture" /></a>
  <a href="#providers"><img src="https://img.shields.io/badge/Providers-212121?style=for-the-badge" alt="Providers" /></a>
  <a href="#license"><img src="https://img.shields.io/badge/License-2ea44f?style=for-the-badge" alt="License" /></a>
</p>

<p align="center">
  <img src="extension/assets/astrelium-banner.jpg" alt="Astrelium banner" />
</p>

## Overview

Astrelium is a **local-first** coding agent that lives in the editor sidebar. Pick a model, send a task, and let Agent mode read the workspace, edit files, run commands, and call MCP tools. Ask mode answers without changing the project.

| Capability | What you get |
|---|---|
| **Agent mode** | Reads, edits, commands, and previews, with permission cards unless autonomous mode is on |
| **Ask mode** | Answers only. No tools and no file changes |
| **Providers** | Local Ollama, OpenAI, Anthropic, and any OpenAI-compatible custom provider |
| **MCP** | Add stdio or HTTP MCP servers and let the model call their tools |
| **Memory** | Earlier chats, workspace index, and `SKILL.md` packs injected into the turn |
| **History** | Closed chats are archived and can be opened again |

The extension source lives in `extension/`. The `.vscode` folder is editor launch config used while developing the extension.

### Why a sidebar agent

- The model does not touch the workspace directly. Every read, edit, command, and MCP call goes through the extension host.
- Permission cards stay in the chat. Allow, Always allow in this chat, or Deny.
- API keys stay in editor secret storage. The chat only learns whether a key is saved.

## Screenshots

<p align="center">
  <img src="extension/assets/astrelium-signin.png" alt="Astrelium sign in" width="220" />
  <img src="extension/assets/astrelium-screenshot.png" alt="Astrelium chat sidebar" width="220" />
</p>
<p align="center"><sub>Sign in &nbsp;&nbsp; Chat sidebar</sub></p>

## Quick start

**Requirements**

| Tool | Notes |
|---|---|
| [Node.js 18+](https://nodejs.org/) | Compile the extension |
| [Ollama](https://ollama.com) or a cloud / custom provider | Local model by default |
| Editor with the VS Code extension API | VS Code, Cursor, VSCodium, or Windsurf |
| Git | Clone the repository |

### Models

Pull any local chat model, then pick it in the Astrelium model menu:

```bash
ollama pull <your-model>
ollama serve
```

The default Ollama URL is `http://localhost:11434`. Change it with `astrelium.ollama.baseUrl`.

### Install from source

```bash
git clone https://github.com/Hammaduddin561/astrelium.git
cd astrelium/extension
npm install
npm run compile
```

Open the `extension` folder and press `F5`, or launch:

```bash
code --extensionDevelopmentPath=. "C:\path\to\your\project" --new-window
```

### First chat

1. Open the Astrelium icon in the Activity Bar.
2. Sign in, or continue offline.
3. Choose **Agent** or **Ask**, then choose a model.
4. Send a request. In Agent mode, approve the plan or each action when asked.
5. Use `+` to attach a file, switch to Ask, start a plan or debug prompt, or manage MCP servers.

Editor selection commands: `Astrelium: Explain This`, `Astrelium: Fix This`, `Astrelium: Generate Tests`, `Astrelium: Add Documentation`.

## Product loop

```text
open chat, choose model, send task, approve actions, review edits
```

```mermaid
flowchart LR
  A[Open Astrelium] --> B[Choose Agent or Ask]
  B --> C[Choose model]
  C --> D[Send task]
  D --> E{Ask mode?}
  E -->|Yes| F[Stream answer]
  E -->|No| G[Plan and tool loop]
  G --> H[Permission card]
  H --> I[Edit, command, or MCP tool]
  I --> G
  G --> J[Final reply]
  F --> J
```

### Modes

| Mode | Behavior |
|---|---|
| **Agent** | Tools are available. Edits and commands ask first unless `astrelium.autonomous` is on |
| **Ask** | The model answers only. No tools |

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
  Calls -->|Yes| Run[Run tool]
  Run --> Loop
  Answer --> Done
```

## Architecture

Astrelium is a TypeScript extension. The sidebar is a webview. The extension host owns auth, settings, secrets, history, and the agent loop.

### High-level system

```mermaid
flowchart TB
  subgraph Editor
    UI[Chat sidebar]
    CMD[Commands and settings]
  end

  subgraph Host
    VIEW[ChatViewProvider]
    AUTH[AuthService]
    SKILL[SkillsHost]
    MCP[McpManager]
    RUN[AgentRuntime]
  end

  subgraph Models
    OLL[Ollama]
    OAI[OpenAI]
    ANT[Anthropic]
    CUS[Custom provider]
  end

  UI --> VIEW
  CMD --> VIEW
  VIEW --> AUTH
  VIEW --> SKILL
  VIEW --> MCP
  VIEW --> RUN
  RUN --> OLL
  RUN --> OAI
  RUN --> ANT
  RUN --> CUS
  RUN --> MCP
```

### One chat turn

```mermaid
sequenceDiagram
  participant User as User
  participant Chat as Chat sidebar
  participant Host as Extension host
  participant Agent as Agent runtime
  participant Model as Selected model

  User->>Chat: send message
  Chat->>Host: mode, model, effort, images
  Host->>Agent: runTurn
  Agent->>Model: stream with tools
  Model-->>Agent: text and tool calls
  Agent-->>Chat: thinking, tokens, tool cards
  Agent-->>Chat: final reply
```

### Layer responsibilities

| Layer | Role |
|---|---|
| **Chat sidebar** | Tabs, composer, model picker, permission cards, history |
| **ChatViewProvider** | Webview messages, settings, history, provider keys |
| **AgentRuntime** | Streaming, tool loop, permissions, undo |
| **McpManager** | Connect MCP servers and expose their tools |
| **SkillsHost** | Bundled, user, and project skills |
| **ConversationMemory** | Earlier chats and workspace evidence |

## Providers

| Mode | When | Config |
|---|---|---|
| **Ollama** | Local / private | `astrelium.ollama.baseUrl` and `astrelium.ollama.model` |
| **OpenAI** | Cloud OpenAI | API key in Settings |
| **Anthropic** | Cloud Anthropic | API key in Settings |
| **Custom** | Any OpenAI-compatible server, including NVIDIA NIM and LM Studio | Name, base URL, model IDs, optional API key |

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

Reasoning effort appears only when the selected model supports it. A stream that sends nothing for 3 minutes stops with an error.

## MCP

```mermaid
flowchart TD
  Plus[Composer plus menu] --> List[MCP list]
  List --> Toggle[Enable or disable]
  List --> Manage[Manage in Settings]
  Manage --> Add[Add stdio or HTTP server]
  Add --> Connect[initialize then tools/list]
  Connect --> Ready{Connected?}
  Ready -->|Yes| Expose[Expose tools to the model]
  Ready -->|No| Retry[Show Error and Retry]
  Expose --> Call[tools/call]
```

Enabled servers reconnect when the extension starts. Tool names are namespaced as `mcp__server__tool`.

## Permissions

```mermaid
flowchart TD
  Call[Tool call] --> Auto{Autonomous or plan already approved?}
  Auto -->|Yes| Run[Run]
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

## Project layout

```text
astrelium/
├── extension/
│   ├── src/
│   │   ├── extension.ts          # Chat sidebar, settings, history
│   │   ├── agentRuntime.ts       # Streaming, tools, permissions
│   │   ├── auth/                 # Sign-in and GitHub repos
│   │   ├── mcp/                  # MCP server manager
│   │   ├── memory/               # Chat memory and workspace index
│   │   ├── skills/               # Skill loader
│   │   └── orchestrator/         # Autonomous mission
│   ├── skills/                   # Bundled SKILL.md packs
│   ├── assets/                   # Icon, banner, screenshot
│   └── package.json
├── LICENSE
└── README.md
```

## Stack

| Layer | Tech |
|---|---|
| Runtime | Node 18+ and TypeScript |
| Host | VS Code extension API and webview |
| Models | Ollama, OpenAI, Anthropic, custom OpenAI-compatible APIs |
| Tools | Workspace files, terminal, preview server, MCP |
| Package | Extension folder `extension/` |

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `astrelium.defaultMode` | `agent` | Agent can use tools. Ask only answers. |
| `astrelium.ollama.baseUrl` | `http://localhost:11434` | Local Ollama URL. |
| `astrelium.ollama.model` | empty | Preferred local model. Empty means auto-pick. |
| `astrelium.includeEditorContext` | `true` | Send the active file and selection. |
| `astrelium.temperature` | `0.2` | Model temperature. |
| `astrelium.contextWindow` | `8192` | Context size requested from Ollama. |
| `astrelium.maxToolSteps` | `6` | Tool rounds per Agent message. |
| `astrelium.commandTimeoutSeconds` | `20` | Timeout for agent commands. |
| `astrelium.autonomous` | `false` | Run tools without permission cards. |

## Troubleshooting

| Symptom | Likely fix |
|---|---|
| Chat stays on Thinking | Wait for the 3-minute timeout, or pick a faster model |
| Ollama errors | Run `ollama serve`, check `ollama list`, confirm `astrelium.ollama.baseUrl` |
| Custom provider fails | Check base URL, model ID, and API key. Local servers can leave the key empty |
| MCP server shows Error | Open `+`, then MCP, and click Retry. Check the command is on `PATH` |
| Extension does not load | Run `npm install` and `npm run compile` in `extension/`, then reload the Extension Development Host |

## Contributing

1. Fork and branch from `main`
2. `cd extension && npm install && npm run compile`
3. Keep extension changes inside `extension/`
4. Open a PR with what changed and how you tested it

See [extension/CONTRIBUTING.md](extension/CONTRIBUTING.md).

## License

This project is licensed under the [MIT License](LICENSE).

```
MIT License

Copyright (c) 2023-2026 Md Hammaduddin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction...

Full terms: see the LICENSE file in this repository.
```
