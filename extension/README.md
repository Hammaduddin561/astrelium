<h1 align="center">
  <img src="assets/astrelium-extension-mark.png" alt="" width="72" height="72" align="absmiddle" />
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
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="#overview">Overview</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#license">License</a>
</p>

<p align="center">
  <img src="assets/astrelium-banner.jpg" alt="Astrelium banner" />
</p>

## Overview

Astrelium is a **local-first** coding agent in the editor sidebar. Agent mode can read the workspace, edit files, run commands, and call MCP tools. Ask mode answers without tools.

| Capability | What you get |
|---|---|
| **Agent mode** | Reads, edits, commands, and previews, with permission cards unless autonomous mode is on |
| **Ask mode** | Answers only |
| **Providers** | Ollama, OpenAI, Anthropic, and custom OpenAI-compatible servers |
| **MCP** | stdio and HTTP MCP servers |
| **Memory** | Earlier chats, workspace index, and skills |

This folder contains only the extension. The public README is the repository [README](../README.md).

## Screenshots

<p align="center">
  <img src="assets/astrelium-signin.png" alt="Astrelium sign in" width="220" />
  <img src="assets/astrelium-screenshot.png" alt="Astrelium chat sidebar" width="220" />
</p>
<p align="center"><sub>Sign in &nbsp;&nbsp; Chat sidebar</sub></p>

## Quick start

```bash
npm install
npm run compile
```

Open this folder and press `F5`.

Requirements: Node 18+, Ollama or another configured provider, and an editor with the VS Code extension API.

## Architecture

```mermaid
flowchart LR
  User[Developer] --> Editor[Compatible editor]
  Editor --> Sidebar[Chat sidebar]
  Sidebar --> Runtime[Agent runtime]
  Runtime --> Models[Ollama, OpenAI, Anthropic, custom]
  Runtime --> Workspace[Workspace]
  Runtime --> MCP[MCP servers]
  Runtime --> Memory[Memory and skills]
```

```mermaid
sequenceDiagram
  participant User as User
  participant Chat as Chat sidebar
  participant Host as Extension host
  participant Agent as Agent runtime
  participant Model as Selected model
  User->>Chat: send message
  Chat->>Host: mode, model, effort
  Host->>Agent: runTurn
  Agent->>Model: stream with tools
  Model-->>Agent: text and tool calls
  Agent-->>Chat: tokens and tool cards
  Agent-->>Chat: final reply
```

## License

This project is licensed under the [MIT License](../LICENSE).
Copyright (c) 2023-2026 Md Hammaduddin.
