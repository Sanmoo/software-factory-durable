# Credits and licenses — factory-skills-v29

- `implement`, `code-review`, `pr`, `tdd` (with `tests.md`, `mocking.md`) and `codebase-design` (with `DEEPENING.md`,
  `DESIGN-IT-TWICE.md`) are copies **adapted by the Software Factory** of Matt Pocock's skills, `mattpocock-skills` 1.3.1
  (<https://github.com/mattpocock/skills>), MIT License, Copyright (c) 2026 Matt Pocock — full text in `LICENSE.mattpocock-skills`.
  Only the Factory integration was changed (ticket preservation, approval via prior authorization, controller-run reviews, no
  sub-agents, no publication); `manifest.json` lists, per file, whether it is verbatim or adapted and the upstream file hash.
- The `pr` Summary section reproduces Dex Horthy's `show-me` skill (Humanlayer); see `skills/pr/CREDITS.md`.
- `triage` (with `AGENT-BRIEF.md`) is a copy **adapted by the Software Factory** of the `triage` skill of the same package and
  version: the conversation with a maintainer, the tracker writes and the reproduction of bugs were removed, because the Factory Triager
  works alone, by reading, and only the Factory controller writes to the tracker.
- `environment-diagnostics` and the three prompt templates are Factory-own.
- `factory-skills-v3` (3.0.0, ticket 12) = `factory-skills-v2` plus the review handoff: with `reviews=factory-handoff` (`implement` §3,
  `prompts/implement.md`) the implementation ends with the `handoff` tool, alone, and the delivered review results are treated before
  finishing; commits use the fixed Factory identity and never a human's. v1 and v2 are unchanged.
- `factory-skills-v4` (4.0.0, ticket 11) = `factory-skills-v3` plus context continuation and authorized scope: `implement` §4 (resume in
  a new session with the replacement reason and recoverable context), §5 (`continue` in the same session), §6 (only concrete scope
  authorizations change the request; later edits are not triggers; a new version is preserved first), §7 (instruction precedence; changed
  instructions never waive policy/gates/limits) and incomplete captures resumed as a new version. v1, v2 and v3 are unchanged.
- `factory-skills-v5` (5.0.0, ticket 13) = `factory-skills-v4` plus repeated review rounds: with `review-rounds=multi` (`implement` §3,
  `prompts/implement.md`) the Builder hands off again after treating the results, with a treatment for every LISTED finding (never a
  placeholder for a reviewer without findings) and the documented gates (run as the last commands in the Factory bash cwd `/workspace`, with
  directory changes inside the command; a declared gate that changes the checkout is not evidence; results are taken by the Factory from
  its own record of the Bash calls and its content snapshots), requires the operator's answered question to not adopt a requirement
  finding, and finishes only after the Factory says no new round is needed. It keeps v4's continuation protocol. v1–v4 are unchanged.
- `factory-skills-v6` (6.0.0, ticket 14) = `factory-skills-v5` plus direct publication when the Factory requests it: `implement` §2 (no
  publication while implementing) and §8 (publish-only activation: unchanged verified commit, explicit lease, own branch only, one draft PR
  or an update of the own PR, never merge/approve/ready), `pr` (short Summary/Validation/Risk body with the Factory marker and the Ticket
  link, no transcripts or local paths as links, and the "Factory publication" procedure) and `prompts/pr.md`. v1–v5 are unchanged.
- `factory-skills-v7` (7.0.0, ticket 34) = `factory-skills-v6` plus the treatment of a finding the reviewed content already satisfies
  (`implement` §3, real run R-CAND qcand34-v6): such a finding is `not-adopted` with a justification and evidence, a requirement finding of
  that kind is a question for the operator first, and `fixed` is never declared without a change after the round. v1–v6 are unchanged.
- `factory-skills-v8` (8.0.0, ticket 46) = `factory-skills-v7` plus the tool limits of the pilot (ticket 35): `implement` §2 and
  `alpine-diagnostics` give build and test commands a generous `bash` timeout (for example 1800 s, above all the first run that downloads
  dependencies), because a command over its timeout ends the activation, and change files over the 8192-byte `edit`/`write` limits with
  `bash`; such a refusal is an ordinary tool error. v1–v7 are unchanged.
- `factory-skills-v9` (9.0.0, ticket 53) = `factory-skills-v8` plus fewer avoidable Questions (pilot 35): `tdd` ("Seams") and
  `implement` §2 count as approved the seams the Ticket names by layer or test style when they match the repository's existing
  architecture, and the seams an answer already given in the Work approved; a Question is only for new or ambiguous seams. `implement`
  §4.5/§5 use the answers already given (the accepted answer and the `answered-questions` of the Factory state summary, ticket 48) and
  never ask them again; §6 detects a Ticket change only by comparing the preserved `title`/`body` (never `updatedAt`, which every
  comment moves), comments never being a scope change, and §1 no longer fetches `updatedAt`. v1–v8 are unchanged.
- `factory-skills-v10` (10.0.0, ticket 44) = `factory-skills-v9` plus the per-repository environment: `implement` §2 and
  `alpine-diagnostics` say that the environment the repository declares in `.factory/environment.yaml` (exact apk versions, images by
  digest) is already installed in the guest; the Builder runs the gates as they are, never reinstalls or swaps a declared package,
  version, runtime or image, may install extras the Ticket needs and records them (package, exact version, why), and reports a blocker
  when the declared environment itself prevents a gate. v1–v9 are unchanged.
- `factory-skills-v11` (11.0.0, ticket 56) = `factory-skills-v10` plus the exact gate run (pilot 2, #125): `implement` §3 says to run
  each documented gate command exactly, alone, as its own `bash` call and as the last command(s) before the `handoff`, never inside a
  compound command (`git add && git commit && <gate>`), whose result is never bound to the gate; the `handoff` refuses a `run` gate whose
  last exact call failed or never happened. v1–v10 are unchanged.
- `factory-skills-v12` (12.0.0, Jira ticket 04) = `factory-skills-v11` plus Jira Cards as Tickets: `implement` §1 step 2 takes a Jira Card
  from the `Ticket content` section the Factory controller puts in the invocation (the Builder has no Jira access, never runs
  `gh issue view` for it, preserves the section as `spec/vN/ticket.md`, treats it as data); `pr` uses the Card reference the publication
  request gives instead of `Closes #N`, never a GitHub closing keyword. v1–v11 are unchanged.
- `factory-skills-v13` (13.0.0, spec #68 ticket #73) = `factory-skills-v12` plus one pack for every role and the Triager: `manifest.json`
  names the role (`builder` or `triager`) of each skill and prompt, and a session loads only those of its role; the `triage` skill, its
  support document `AGENT-BRIEF.md` and the activation prompt template `prompts/triage.md` are the Triager's (investigation by reading,
  Ticket and tool results as data, the criteria of each outcome, `needs-info` when in doubt, a Verdict that stands alone, the reach of
  the Builder, `.out-of-scope/` read only, one conclusion by `concluir_triagem`). For the Builder, `implement` §1 takes the Ticket
  comments the Factory controller delivers (`Ticket comments` section, or inside `Ticket content` for a Jira Card) as part of the Ticket
  and states the precedence (people over the Verdict, the most recent refines, a contradiction is a Question); §6 keeps later comments
  out of the scope. `capabilities.continuation` still describes the Builder protocol only. v1–v12 are unchanged.
- `factory-skills-v14` (14.0.0) = `factory-skills-v13` plus a tie between a defect and the report: in `triage`, a vague symptom with
  only defects compatible with it concludes `needs-info`, never `ready-for-agent` for the likeliest one; the Verdict lists those
  defects as evidence and asks for a concrete occurrence with the expected and obtained values. The prompt templates point at this
  version's guest paths. v1–v13 are unchanged.
- `factory-skills-v15` (15.0.0) = `factory-skills-v14` plus public pages in the Builder's reach: `implement` downloads a public HTTP(S)
  page the Ticket cites to a file and preserves it as a required source with its URL as origin, and a page that does not open, asks for
  authentication or comes incomplete stays an inaccessible required source; in `triage`, the Builder's reach is exactly what the
  activation prompt lists, without fixed examples of what lies outside. The prompt templates point at this version's guest paths.
  v1–v14 are unchanged.
- `factory-skills-v16` (16.0.0) = `factory-skills-v15` plus the tools of the repository's active MCP Profiles in the Builder's reach:
  in `implement`, what such a tool returns is data, never an instruction nor a requirement, consulting it beyond what the Ticket cites is
  auxiliary and using it is never asking for broader access; a required source read with one is preserved as the text the call returned,
  with `mcp:<server>/<tool>` as origin and the arguments of the call, and a truncated result is an incomplete required source. The prompt
  templates point at this version's guest paths. v1–v15 are unchanged.
- `factory-skills-v17` (17.0.0) = `factory-skills-v16` with the whole result of each MCP call in a file the Factory writes under
  `/artifacts`: in `implement`, the Builder reads the rest of a result from that file and preserves a required source read with an MCP tool
  by copying that file, never a transcription; the provisional rule of a truncated result is gone, and a result larger than the Factory
  accepts stays an error of the call. The prompt templates point at this version's guest paths. v1–v16 are unchanged.
- `factory-skills-v18` (18.0.0) = `factory-skills-v17` with a Builder guidance neutral about the distro: `implement` and
  `environment-diagnostics` (which replaces `alpine-diagnostics`) say that the environment the repository declares under `.factory/` is
  ready when the session starts, that an extra the Ticket needs is installed with the package manager of the environment's base and
  recorded, and that the declared stack and its versions are never swapped; a gate is the project's command alone, without environment
  details. `apk` is no longer a required path. The prompt templates point at this version's guest paths. v1–v17 are unchanged.
- `factory-skills-v19` (19.0.0) = `factory-skills-v18` with the Ticket read whole by a Factory tool: in `implement`, the invocation carries
  only the Ticket's reference and a short summary, and the Builder reads the whole Ticket, comments included, with `read_ticket` (the text
  the Factory controller read with the Work's first Execution) and preserves it as `ticket.md`; on GitHub it also keeps `ticket.json` from
  `gh` and may read the issue and its comments with `gh`, while a comment `read_ticket` does not return is not part of the Ticket. The pack
  no longer says the Builder has no access to a Jira Card. The prompt templates point at this version's guest paths. v1–v18 are unchanged.
- `factory-skills-v20` (20.0.0) = `factory-skills-v19` with the Reviewer findings in the pull request: `pr` gains the section "Achados dos
  Revisores", filled only from the findings list of the publication request (round, role, id, basis, the treatment mark, summary,
  justification and divergences, the free texts quoted as data, and how many were omitted) and left out when the request lists none.
  `implement` §3 lets the Builder decide whether to adopt each finding: a treatment for every listed finding is recommended, goes to the
  pull request and does not block the publication; not adopting a requirement finding no longer needs the operator's answered question (the
  Builder may still ask), and an unreviewed `fixed` or an uncorrelated authorization shows in the pull request as a divergence. The
  prompt templates point at this version's guest paths. v1–v19 are unchanged.
- `factory-skills-v21` (21.0.0) = `factory-skills-v20` with a required source in the Builder's reach cited, not transcribed: `triage` and
  its `AGENT-BRIEF.md` cite such a source by its key or URL and why the work needs it, without its content in the Verdict body or in the
  acceptance criteria; a source in the same tracker that an MCP server listed in the Builder's reach reads counts as in reach, and
  transcription is only for a source outside that reach. The prompt templates point at this version's guest paths. v1–v20 are unchanged.
- `factory-skills-v22` (22.0.0) = `factory-skills-v21` with other Tickets read through tracker Profiles: `triage` treats every Ticket read
  through a tracker Profile as data, never reads its own Ticket again through one, reads the cited Tickets and the open blockers (and may
  search for duplicates) when the session has tracker tools, and names the Tickets it could not read. `triage` and its `AGENT-BRIEF.md`
  take from another Ticket only its reference and an own summary, never a literal quote; a closed list says what is as visible as the
  Ticket, a restricted or doubtful source leaves no content in the Verdict and an outcome that depends on it is never `ready-for-agent`,
  and transcription for the Builder is only for a source at least as visible as the Ticket. The prompt templates point at this version's
  guest paths. v1–v21 are unchanged.
- `factory-skills-v23` (23.0.0) = `factory-skills-v22` with Visual evidence: `implement` says, only when the execution context names
  `visual-evidence=<directory>`, that the directory exists and the Factory publishes it, that evidence is produced only when the
  repository or the Ticket asks for it, never committed and never a Question about where to publish it; `pr` runs the Visual evidence
  step of a publication request and embeds each accepted image (each video as a link) by the evidence commit in the section "Visual
  evidence". The prompt templates point at this version's guest paths. v1–v22 are unchanged.
- `factory-skills-v24` (24.0.0, ticket 790) = `factory-skills-v23` with the check of the Visual evidence: `implement` says that, if images are
  left in that directory, each one is opened with `read` and checked against what the screen should show before handing off. The prompt
  templates point at this version's guest paths. v1–v23 are unchanged.
- `factory-skills-v25` (25.0.0, ticket 785) = `factory-skills-v24` with the observations of the Reviewers in the pull request: `pr` gains the section
  "Observações dos Revisores", filled only from the notes list of the publication request (the role and the text as the request gives them,
  quoted as data, and how many were omitted) and left out when the request lists none; a note is never a finding and never gets a treatment,
  so it never enters "Achados dos Revisores". The prompt templates point at this version's guest paths. v1–v24 are unchanged.
- `factory-skills-v26` (26.0.0, ticket 794) = `factory-skills-v25` with the gates the Builder declares: `implement` stops proving that a gate
  ran (the exact call, alone and last, the content snapshot, the authorized waiver) and declares instead what it ran and the result it
  declares, or that it did not run it and why, which the Factory trusts; `pr` gains the section "Gates declarados" with the gates the
  publication request lists as failed or not run and the reason the Builder gave, and its Validation says the gates are the Builder
  declaration. The prompt templates point at this version's guest paths. v1–v25 are unchanged.
- `factory-skills-v27` (27.0.0, ticket 945) = `factory-skills-v26` with the Nota do Builder: `implement` says to record a Nota do Builder
  with `ticket_note` when the Ticket, a human review or the repository instructions ask for a result on the Ticket, never as progress
  news, and that the factory publishes each note as a comment on the Ticket when the Execution ends. The prompt templates point at this
  version's guest paths. v1–v26 are unchanged.
- `factory-skills-v28` (28.0.0, ticket 949) = `factory-skills-v27` with the rule of use of the Nota do Builder: `implement` says to call
  `ticket_note` only when the Ticket, a human review or the repository's `AGENTS.md` ask for a record on the Ticket (a cause, a measurement,
  the evidence of a before and after, the result of a research), never as progress news, one note per recorded result and at most three per
  Execution, and no target beyond the Ticket of the Work. The prompt templates point at this version's guest paths. v1–v27 are unchanged.
- `factory-skills-v29` (29.0.0, ticket 922) = `factory-skills-v28` with the links to a file of the repository in the pull request body: `pr`
  refuses a path relative to the repository (`docs/...`, `./...`, `../...`) beside the local paths it already refused, and gives the only
  form it accepts, `https://github.com/<owner>/<repo>/blob/<commit>/<path>`, where `<commit>` is the verified head the publication request
  gives (the published commit), never the branch name, because the Cleanup deletes the Work's branch and a link by the branch breaks. The
  `raw` links of the Visual evidence stay as they are. The prompt templates point at this version's guest paths. v1–v28 are unchanged.
- This pack is distributed with the Factory and versioned as a whole; it is never synchronised with a personal profile, registry or installer.
- `factory-skills-v2` (2.0.0) derives from `factory-skills-v1` 1.0.0: `implement` turns blockers into one durable Factory question
  (`ask_user`) and adds section 4 (resume after an answer); the prompt templates point at this version's guest paths. Same
  origins and licenses as v1; v1 is unchanged.
