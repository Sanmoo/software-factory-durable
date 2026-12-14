# Credits and licenses

- `implement`, `code-review`, `pr`, `tdd` (with `tests.md`, `mocking.md`) and `codebase-design` (with `DEEPENING.md`,
  `DESIGN-IT-TWICE.md`) are copies **adapted by the Software Factory** of Matt Pocock's skills, `mattpocock-skills` 1.3.1
  (<https://github.com/mattpocock/skills>), MIT License, Copyright (c) 2026 Matt Pocock — full text in `LICENSE.mattpocock-skills`.
  Only the Factory integration was changed (ticket preservation, approval via prior authorization, controller-run reviews, no
  sub-agents, no publication); `manifest.json` lists, per file, whether it is verbatim or adapted and the upstream file hash.
- The `pr` Summary section reproduces Dex Horthy's `show-me` skill (Humanlayer); see `skills/pr/CREDITS.md`.
- `triage` (with `AGENT-BRIEF.md`) is a copy **adapted by the Software Factory** of the `triage` skill of the same package and
  version: the conversation with a maintainer, the tracker writes and the reproduction of bugs were removed, because the Factory Triager
  works alone, by reading, and only the Factory controller writes to the tracker.
- `retro` is a copy **adapted by the Software Factory** of the `retro` skill of the same package and version (spec #952 ticket #955):
  the step that calls `writing-for-agents` is gone (the Retrospector only proposes; the Builder of the Work writes the change), the
  global `AGENTS.md` is only the repository's, `CODING_STANDARDS.md` is the documented standards the Standards reviewer reads, the
  environment category is added, the tool economy and information access that depend on the Factory go with destination `factory`, and
  "present it to the user" is registering the result with the completion tool.
- `environment-diagnostics` and the four prompt templates are Factory-own.
