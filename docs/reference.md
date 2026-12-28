---
title: Atrium implementation reference
aliases:
  - Atrium reference
  - Implementation reference
tags:
  - reference
  - architecture
  - atrium
---

# Atrium implementation reference

This page states what Atrium does, then where each named part lives in the
code. It describes the system as it is. A change of behaviour starts here: the
description first, then the code that carries its marker.

## Role

Atrium is a web chat that a team hosts itself and places in front of one or
more AI agent gateways.

It serves three kinds of people:

- users, who talk to their agents in a browser, follow the reply as it is
  written, and exchange files with them;
- administrators, who register gateways, decide which user reaches which agent,
  and hold the gateway credentials;
- operators and their own agents, who observe a running deployment through a
  surface that exposes structure and counts, never the content of a chat.

Atrium does not run a model. The gateway does. One deployment serves one
organisation.

## How it works

1. The browser talks to a single backend. It sends the user's message there and
   subscribes to the conversation. It never reads what a gateway emits.
2. The backend owns the conversations, the sign-in, the routing of each user to
   an agent, and the record of what happened. It hands each outgoing turn to a
   bridge.
3. A bridge holds the connection to one gateway. It sends the turn, receives
   the gateway's events, and turns them into a small, stable set of events:
   text as it arrives, the final reply, tool activity, media, run status.
4. The bridge posts those events back to the backend, which stores them. The
   browser sees them through its subscription.
5. Each bridge declares only what it can actually do with its gateway and
   version. The interface shows a control only when that capability is
   declared, so a missing feature is hidden rather than broken.
6. When a gateway starts a fresh session, the backend restores the context of
   the conversation: a summary of the older part, then the most recent turns
   word for word, within a fixed size.

Rules that hold throughout:

- Everything specific to a gateway vendor or version stays inside the bridge.
- Each supported gateway version is checked against a recorded description of
  its messages. A message the bridge does not recognise is counted and
  reported; it never breaks a turn.
- Gateway credentials are encrypted before they are stored. They never reach
  the browser.
- What a newer or older bridge reports about itself is treated as untrusted
  input and validated before use.
- The observation surface carries metadata only. Access to it is granted per
  key and per permission, and each call is recorded.

## Interfaces

How Atrium fits among the other systems its maintainer runs is described in
Lacneu's internal architecture notes (private).

Atrium receives:

- from an agent gateway (OpenClaw, or Hermes over its streaming or request
  transport): the events of each run, the list of agents, generated media;
- from a gateway plugin: a report of the sources that fed a reply, in the
  published provenance format;
- from an installer: the registration of a gateway instance, without an
  administrator in a browser;
- from an identity provider: the sign-in of each user.

Atrium provides:

- to users: the chat application, served as a static bundle;
- to operators and agents: a metadata-only HTTP API, and a server that exposes
  the same API as tools;
- as published artifacts: two container images (the application and the
  bridge) and two npm packages (the application bundle and the tool server).

Atrium runs on a self-hosted Convex backend.

### Independent pull request reviews (planned activation)

An internal pull request to the default branch receives two independent
reviews whenever its head changes. One examines correctness and security;
the other compares material behavior with the functional reference. Planned
features and minor improvements are documented without opening mandatory
conversations. Material findings open actionable review conversations;
publication and resolution are required for merge after qualification. The
functional CI remains independent.

The public review caller runs on standard GitHub-hosted machines selected
by the maintainer's central planning service. It sends only the PR identity
and revision over GitHub OIDC. It does not check out or execute the PR, and
the service independently retrieves the exact public source. The caller
uses its short-lived repository token only to publish the reviews and
publication statuses. External forks are ineligible. The public protocol is a verified projection of the maintainer’s central protocol.
The service address and admission are intentionally unset pending qualification.

## Reference implementation

| Identifier | Element | Locations |
| --- | --- | --- |
| `atrium#ci.independent-reviews` | Public PR review caller and publication contract | `.github/actions/public-review/client.mjs`, `.github/actions/public-review/contract.json`, `.github/actions/public-review/endpoint.json`, `.github/workflows/independent-reviews.yml`, `.github/workflows/public-review.yml` |
| `atrium#bridge.compat-manifest` | Capabilities and supported version range each bridge declares, and their validation on the backend | `bridge/src/compat.ts`, `convex/lib/compat.ts` |
| `atrium#bridge.openclaw-normalizer` | Turning OpenClaw events into the stable event stream, and keeping one user turn coherent across runs | `bridge/src/providers/openclaw/normalizer.ts`, `bridge/src/providers/openclaw/run-manager.ts` |
| `atrium#bridge.protocol-drift` | Observe-only detection of gateway messages that differ from the recorded description | `bridge/src/providers/openclaw/protocol-drift.ts` |
| `atrium#bridge.hermes-provider` | Hermes adapter: request transport, streaming transport, event-stream parsing | `bridge/src/providers/hermes/client.ts`, `bridge/src/providers/hermes/sse.ts`, `bridge/src/providers/hermes/ws-client.ts` |
| `atrium#bridge.provenance` | Validation of the source reports a gateway plugin emits for a reply | `bridge/src/core/provenance.ts` |
| `atrium#convex.bridge-ingest` | Entry point where a bridge posts normalized events to the backend | `convex/bridge_ingest.ts`, `convex/http.ts` |
| `atrium#convex.instance-secrets` | Encrypted storage of the gateway credentials of each instance | `convex/instanceSecrets.ts` |
| `atrium#convex.rehydration` | Restoring context for a fresh gateway session: rolling summary and verbatim tail | `convex/chatSummaries.ts`, `convex/lib/rehydration.ts` |
| `atrium#api.v1-observability` | Key-authenticated, metadata-only observation API and its access record | `convex/http.ts`, `convex/observability.ts` |
| `atrium#mcp.observability-tools` | Tools that expose the observation API to agents and command lines | `mcp/src/tools.ts` |

The last column is written by `python3 tools/docrefs.py sync`; do not edit it by
hand. The bridge sources are linked through anchors in `docrefs.toml` rather
than a comment in the file: the live-bench attestation of the newest validated
gateway version covers every file under `bridge/src` byte for byte.

## Detailed documentation

| Element | Read |
| --- | --- |
| Components, data flow, authentication, routing | [ARCHITECTURE.md](ARCHITECTURE.md) |
| Capabilities and version support | [OPENCLAW_VERSION_COMPAT.md](OPENCLAW_VERSION_COMPAT.md), [PROTOCOL_CONTRACT.md](PROTOCOL_CONTRACT.md) |
| OpenClaw event interpretation | [UPSTREAM_INTERPRETATION.md](UPSTREAM_INTERPRETATION.md) |
| Protocol drift detection | [PROTOCOL_CONTRACT.md](PROTOCOL_CONTRACT.md) |
| Bridge to backend seams, ingest | [BRIDGE_PROTOCOL.md](BRIDGE_PROTOCOL.md) |
| Provenance reports | [provenance/PROVENANCE_CONTRACT.md](provenance/PROVENANCE_CONTRACT.md) |
| Gateway credentials and instance registration | [INSTANCE_PROVISIONING.md](INSTANCE_PROVISIONING.md), [CONFIGURATION.md](CONFIGURATION.md) |
| Rehydration | [HYBRID_REHYDRATION.md](HYBRID_REHYDRATION.md) |
| Observation API controls | [API_CONTROLS.md](../compliance/API_CONTROLS.md) |
| Tool server | [mcp/README.md](../mcp/README.md) |

## Known gaps

Observed on 2026-12-10. These are inconsistencies between existing documents or
between a document and the repository; they are listed, not corrected, here.

- [CONTRIBUTING.md](../CONTRIBUTING.md) and the package description say
  "OpenClaw today, Hermes next", while the [README](../README.md) states that
  both gateways are supported.
- [CONTRIBUTING.md](../CONTRIBUTING.md) says gateway credentials are "never in a
  Convex table", while [AGENTS.md](../AGENTS.md) describes them as stored
  encrypted in the backend.
- [AGENTS.md](../AGENTS.md) lists two workflows under `.github/` and omits the
  release workflow.
- The main CI workflow ignores changes under `deploy/`, although `deploy/gc/`
  holds TypeScript code with its own tests.
- The provenance schema under `docs/provenance/` is imported by backend code
  and checked by a backend test, but the main CI workflow ignores everything
  under `docs/`: a change to the schema alone runs neither. The documentation
  workflow runs the bridge tests that read documentation pages, not this one.
- No detailed page covers the Hermes adapter on its own; it is described within
  [ARCHITECTURE.md](ARCHITECTURE.md).
