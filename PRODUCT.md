# Product

## Register

product

## Users

Egregore Lens is for a broader technical audience: developers, researchers,
operators, analysts, designers, and agent builders who want AI agents to work
inside a real, inspectable workspace instead of a narrow chat transcript.
They are often steering complex work across files, shells, notes, tasks,
runtime traces, branches, extensions, and long-lived sessions.

Users come to Lens when they need to understand what an agent is doing,
redirect it, inspect its context, route work to the right runtime surface, or
extend the workbench with new agent-aware tools.

## Product Purpose

Lens is a VS Code-like extensible workbench for agents. It gives humans and
agents a shared operating environment where runtime state is durable,
inspectable, steerable, and extensible.

The product exists to make agent work feel less like messaging a remote bot
and more like occupying a technical workspace with live surfaces. Chat is one
projection, but the power comes from scaffolds, sessions, profiles, context
exploration, extensions, and future runtime-native surfaces such as routed
todo boards, notebook-style analytics, research tools, and AI-assisted design
studios.

Success means a technical user can trust Lens as the place where agent work
happens: the runtime remains authoritative, context is visible, extensions add
real capability, and human steering feels precise rather than ceremonial.

## Brand Personality

Strong, robust, empowering.

Lens should feel capable, grounded, and technically serious. It should give
users a sense of command over agentic systems without hiding complexity behind
generic assistant gloss. The interface can be dense and powerful, but it must
remain legible, direct, and composed.

## Anti-references

Lens should not look or behave like:

- A chat wrapper with side panels.
- A fake IDE shell where panels do not represent real runtime substrate.
- A generic SaaS dashboard with decorative cards and abstract metrics.
- Linear cosplay, issue-tracker cosplay, or project-management theater.
- A mock extension marketplace with affordances that do not connect to
  persisted state or runtime capability.
- Agent UI that treats execution authority as whichever tab is currently
  selected.

## Design Principles

1. Make runtime state visible.
   Surfaces should project real sessions, scaffolds, events, context, files,
   profiles, or extension state. UI caches and rows are projections, not
   truth.

2. Preserve execution authority.
   Session runners and Egregore runtime primitives own agent execution. Lens
   exposes and controls them without inventing a parallel runtime.

3. Build extensibility as substrate.
   Extensions should add meaningful surfaces over real state: routed task
   boards, notebooks, research workspaces, design studios, workflow views, and
   other agent-aware tools belong in the same workbench architecture.

4. Reward technical scrutiny.
   Dense interfaces are acceptable when they help users inspect, compare,
   debug, and steer. Visual polish should support confidence and clarity, not
   conceal the machinery.

5. Keep chat in proportion.
   Conversation is useful, but it is only one view over PACT, sessions,
   scaffolds, provider threads, events, and artifacts.

## Accessibility & Inclusion

Target WCAG AA contrast for product surfaces, including muted text,
placeholders, focus states, and dense panel labels. Preserve keyboard access
for core workbench navigation, extension panes, scaffold actions, and modal or
popover flows. Respect reduced-motion preferences; motion should communicate
state changes and never block task flow.
