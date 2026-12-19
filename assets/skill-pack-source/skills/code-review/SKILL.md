---
name: code-review
description: "Two-axis self-check (Standards, Spec) of the Builder's changes since the base commit. The authoritative reviews are run by the Factory controller's Standards and Spec reviewers."
---

<!-- Factory adaptation of mattpocock-skills 1.3.1 `code-review` (MIT). Only the review integration changed: no sub-agents, no setup skill. -->

In the Factory, the Standards and Spec reviews are separate workers coordinated by the controller; you never spawn or simulate them.
Use this skill only as a self-check before finishing:

- Diff: `git -C /workspace/checkout diff <base-commit>...HEAD` and `git log <base-commit>..HEAD --oneline`.
- **Spec** axis: compare the diff with the preserved request in `/artifacts/spec/vN/` (Ticket + explicitly referenced documents only).
  Note requirements missing or partial, behaviour not asked for, and requirements that look wrong.
  When the request cites an observable value (a text, a value, a state or a provider signal), check that the test that claims to cover
  it starts from the data the real path produces: it calls the production code that generates the data, or starts from the recorded
  state the request carries. A test that proves the value only with data written by hand that production never produces is not
  coverage of it: note a partial requirement that points at the section of the request where the value appears. When, reading the
  code, you cannot confirm that production produces that data, note the same finding: it is a finding, not a limitation. A provider
  signal you declare unverified (written from memory, not confirmed) and that has no source (documentation, the pinned SDK or a real
  response observed) is a finding too, and the fixture that reproduces it must cite its source.
- **Standards** axis: compare with the preserved instructions in `/artifacts/instructions/vN/`. A documented standard can be a hard
  violation; the smell baseline (Mysterious Name, Duplicated Code, Feature Envy, Data Clumps, Primitive Obsession, Repeated Switches,
  Shotgun Surgery, Divergent Change, Speculative Generality, Message Chains, Middle Man, Refused Bequest) is always a judgement call,
  and a documented repository standard overrides it. Skip only what tooling decides entirely: a documented rule whose substance
  tooling does not judge stays a finding.

Report the two axes separately; do not merge or rerank them. Fix what you agree with; justify what you leave.
