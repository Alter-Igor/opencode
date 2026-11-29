# CAS Feature Request: Synapse Consult — Cloud Reasoning Escalation for Small/On-Prem Models

**Filed:** 2026-11-28 by IJ
**Source:** PR #299 merged to Alter-Igor/opencode (fork of opencode)
**Category:** AI capability — controlled cloud escalation for local agents

## Problem statement

Small or on-prem AI coding models (e.g. local models on RTX 5090, small quantized models) get blocked on hard conceptual reasoning — concurrency patterns, unfamiliar architectures, algorithmic design — where their context window or parameter count is insufficient for the inference required. The standard workaround is "copy the context into a web search or a larger model's chat," which leaks the full session, files, code, client names, and credentials.

## Proposed feature: `synapse_consult`

A small/on-prem agent escalates **one abstract, de-identified reasoning question** to a stronger Synapse cloud model for advice — with strict confidentiality guarantees.

### What it does

1. The small model writes an abstract question (no code, no file contents, no paths, no client names, no URLs, no emails, no identifiers).
2. A deterministic scrubber rejects anything that looks like it could carry sensitive data (credentials, emails, URLs, paths, base64 blobs, repo identifiers from git remote + folder name).
3. The human sees the exact text that will leave the machine and approves or denies. The approval prompt shows the verbatim question — never just a hash.
4. If approved, the question is sent to a frontier Synapse model (quality tier declared: economy/balanced/premium, default balanced).
5. The answer comes back framed as **UNTRUSTED ADVISORY** — an observation about the concept, not instructions to follow.
6. Max 5 questions per session. Every ask is audit-logged with a hash only (never the question text).

### What it doesn't do

- Does NOT let the model send any session context, file contents, or code.
- Does NOT auto-approve escalations — the human always decides.
- Does NOT work when the session is forced to local-only (privacy tier blocks the tool entirely).
- Does NOT persist approvals — every distinct question requires fresh human approval.

### Security properties

- AIESC-01: `x-quality-tier` always declared, default `balanced` (not silently premium).
- AIESC-02: Human-owned gate. V2 `permission.evaluate` hook upgrades allow→ask. DENIES outright when unattended. Guard plugin in `guarded` set (repo config cannot remove it).
- AIESC-03: Budget 5/session checked before prompting, persisted to a file ledger whose takes are file-transaction-under-lock (cross-process and restart durable). Every branch audit-logged. Only window-expired entries are ever evicted.
- AIESC-04: Any forced privacy tier ≠ `cloud-ok` refuses before any work. Tool not registered when off or blocked.
- Scrubber rejects (never silently sanitizes). The model must re-author the question abstractly.
- `model` arg validated against loaded Synapse catalog — not an unchecked outbound channel.
- Error branches echo only HTTP status (never upstream body).
- Kill switch `OPENCODE_SYNAPSE_CONSULT` fails narrow: only `1`/`true`/`on` enable.

### Residual risks (ADR'd)

- The chosen topic can still indirectly identify a client - the human sees the question and decides. Integrity of the advisory is not claimed.
- Budget counts are a cross-process file ledger on the OpenCode side (corrupt fails closed and quarantines), but gateway-wide accounting belongs to Synapse: [Synapse#2664](https://github.com/Alterspective-Engine/Alterspective-Synapse/issues/2664). CAS can do better trivially via its existing durable run records.
- AIESC-07 fleet metrics / cross-session hints not built - scoped to the gateway per [Synapse#2665](https://github.com/Alterspective-Engine/Alterspective-Synapse/issues/2665).

## Why CAS is the right place for this

This is exactly the "controlled cloud access for local agents" pattern that CAS was designed for. The feature:
- Lives in opencode (the local agent runtime)
- Talks to Synapse (CAS infrastructure) via the same gateway chat/completions API
- Uses CAS OAuth tokens for authentication
- Carries CAS headers (`x-quality-tier`, `x-privacy-tier`, `x-task-type`)
- The audit trail flows through CAS diagnostics

The CAS pipeline would benefit from this as a **controlled escalation channel** for small models that need frontier reasoning without context exfiltration. It's an example of the kind of pattern CAS agents and pipelines should standardize on.

## Reference

- PR: https://github.com/Alter-Igor/opencode/pull/299
- Documentation: `docs/implementation/current/FEAT-SYNAPSE-CONSULT/README.md`
- Standards: AI Model Escalation Standards (AIESC) — `Principles/Web/standards/AI-MODEL-ESCALATION-STANDARDS.md`
