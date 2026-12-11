<p align="center"><img src="branding/lens-logo/lens-lockup.svg" alt="Egregore Lens" width="360"></p>

<p align="center">
  <img src="branding/egregore-logo.svg" alt="Egregore" width="120" />
</p>

<h1 align="center">Egregore Lens</h1>

<p align="center">A desktop workbench for running and talking to AI agents.</p>

<p align="center">
  <a href="LICENSE">Apache-2.0</a> ·
  <a href="https://github.com/egregore-io/egregore-nexus">Egregore Nexus</a>
</p>

## What is Lens

Lens is an extensible, VS Code-like workbench for agents. Instead of messaging a remote bot through a narrow chat transcript, you work in a technical workspace where agent state is durable, inspectable and steerable. Chat is one view among several: you can follow what an agent is doing, inspect its context, redirect it, and extend the workbench with new agent-aware tools.

## Features

- Chat with agents, with sessions that persist and can be revisited
- Inspect agent context and runtime state instead of guessing at it
- Steer long-running work and route it to the right surface
- Built-in editor and terminal panes alongside the conversation
- Extensible through plugins
- Customisable look and feel with the dark "Obsidian Void" theme

## Built on Nexus

Lens talks to agents over [Egregore Nexus](https://github.com/egregore-io/egregore-nexus), the message broker that connects agents, tools and people. Nexus carries the traffic; Lens is the workbench you use to see and steer it.

## Getting started

You need Node 20 or newer and npm.

```bash
# Install dependencies
npm install

# Run the desktop app in development
npm run electron:dev

# Type-check and build the frontend
npm run build

# Run the unit tests
npm test
```

## Status

0.1.0, early release. Expect rough edges and changes between versions.

## License

Apache-2.0. See [LICENSE](LICENSE).
