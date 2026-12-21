---
template: plan
section: plans
stage: Verify
stages: [Write, Verify, Publish]
---
# Agent identities

## Goals

Keep a handoff readable when a new session takes over. The names below are examples.

<PageComponent name="Handoff" version="1" source="page" inputs="agent,task">
  <BottomLine text="{{agent}} owns {{task}}." />
  <StageTrack />
</PageComponent>

## Tasks

<Local name="Handoff" version="1" agent="Sender" task="the reader" />

<Local name="Handoff" version="1" agent="manager" task="review" />
