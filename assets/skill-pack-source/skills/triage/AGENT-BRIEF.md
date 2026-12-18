# Writing the brief of a Verdict

<!-- Factory adaptation of mattpocock-skills 1.3.1 `triage/AGENT-BRIEF.md` (MIT). See ../../manifest.json for origin and changes. -->

The brief is the part of a `ready-for-agent` Verdict that says what to build. The Builder works from the Ticket as published: the
body, the comments and your Verdict among them. It starts in a fresh checkout, possibly days later, and explores the code itself.
Text a person writes on the Ticket prevails over your Verdict, so write the brief to be confirmed or refined, not argued with.

A Verdict has two parts with different rules. The **evidence** records what you observed and may cite a file path and a literal
excerpt, pinned to the commit you read. The **brief** is behavioural, without file paths or line numbers.

## Principles

### Durability over precision

The Ticket may wait before the Builder starts, and the code changes in the meantime. Write the brief so that it stays true when
files are renamed, moved or refactored.

- **Do** describe interfaces, types and behavioural contracts.
- **Do** name the types, function signatures or configuration shapes the Builder should look for or change.
- **Don't** reference file paths or line numbers in the brief: they go stale. They belong to the evidence.
- **Don't** assume the current implementation structure will remain.

### Behavioural, not procedural

Describe **what** the system should do, not **how** to implement it. The Builder makes its own implementation decisions.

- **Good:** "The `SkillConfig` type accepts an optional `schedule` field of type `CronExpression`."
- **Bad:** "Open the skill types file and add a schedule field on line 42."

### Complete acceptance criteria

The Builder needs to know when it is done. Every brief has concrete, testable acceptance criteria, each one verifiable on its own.
For a defect, they include how the correction is verified. For a bug with a motivating case (the real, concrete case the Ticket cites
as the origin of its report), they also include the path that resolves the case once the correction is installed and who performs its
act, a test that starts from the recorded state of the case that the Ticket carries, as it is, with all its fields, not from a record
assembled from a description, and shows the case leaving the wrong state by that path, and, when the path is not automatic, that the
pull request states the act to perform after the installation. The recorded state is the whole record of the case, as the system
keeps or shows it, without sensitive data (in the Factory, the whole output of `factory show <work>`; for a compacted or paged Work,
every page of it plus the whole `factory history <work>`); a description or an excerpt of it is not the recorded state, and neither
is a single output with `compacted` or `omitted` not null. When a fact already dispenses with resolving the case, "Out of scope" cites the verifiable fact that
dispenses with it, and the test from the recorded state stays whenever that state is in the Builder's reach.

- **Good:** "A description over 1024 characters is cut at the last word boundary before 1024 and ends with `...`."
- **Bad:** "Truncation should work correctly."

### Explicit scope boundaries

State what is out of scope, so that the Builder does not widen the work to adjacent behaviour.

### Nothing the Builder cannot open

Every source the brief depends on is in the Ticket or behind a link the Builder reaches. Cite a source in the Builder's reach by its
key or URL and say why the work needs it, without reproducing its content: acceptance criteria do not copy values from a source in
reach, they point at it ("Shipping is charged as the table of PROJ-4 sets for each weight band"). Transcribe the approved
content into the Verdict only for a source outside the Builder's reach that is at least as visible as the Ticket. For an
enhancement, reference the approved specification and the human record of its approval.

### Nothing from another Ticket but its reference and your summary

From another Ticket you read, the brief and the evidence take its reference (the key or `owner/repo#n`, with a link) and your own
summary of the relevant fact, never a literal quote of its body or comments, personal data or a credential. Literal quotation is only
for evidence from code, pinned to a commit, and for the transcription above of a source outside the Builder's reach. A source more
restricted than the Ticket, or of doubtful visibility, leaves no content in the Verdict: say only that a source that cannot be disclosed
weighed on the conclusion, without naming it. A brief that stands on such a source is not `ready-for-agent`: conclude `needs-info` or
`ready-for-human`.

## Template

Write the headings in the language of the Ticket.

```markdown
## Verdict: ready-for-agent

**Category:** bug / enhancement
**Why:** one or two sentences on why this outcome applies.

### Observed

- What you read, with path and literal excerpt at commit `<sha>` when it helps.

### Inferred

- What you conclude from it.

### Brief

**Summary:** one line on what needs to happen.

**Current behavior:**
What happens now. For a defect, the divergence from the expected behaviour and its reference.

**Desired behavior:**
What should happen once the work is complete, including edge cases and error conditions.

**Key interfaces:**

- `TypeName`: what needs to change and why
- `functionName()`: what it returns now and what it should return

**Acceptance criteria:**

- [ ] Specific, testable criterion 1
- [ ] Specific, testable criterion 2

**Out of scope:**

- What should NOT be changed in this Ticket
```

For `ready-for-human`, keep the same structure and replace the acceptance criteria by the indispensable human action and the
evidence of the restriction; for a bug with a motivating case, the criteria of the motivating case stay. For `needs-info`, replace the brief by what is established so far and the specific questions. For
`wontfix`, replace it by the proof: where the existing behaviour lives, or the explicit decision that applies.

## A bad brief

```markdown
**Summary:** Fix the triage bug

The triage thing is broken. The function around line 150 of the main handler has the issue.
```

It has no category, no current and desired behaviour, no acceptance criteria and no scope boundary, and it leans on a line number
that will go stale.

## A good brief of a bug with a motivating case

A short, fictitious brief of another product, from the summary to the scope boundary:

```markdown
**Summary:** A payment confirmation that arrives on a retry moves its order to `paid`.

**Current behavior:**
An order stays in `awaiting-payment` when the provider delivers its payment confirmation on a retry, against the order lifecycle
the project documents. The motivating case is order 4821, which the Ticket cites, still in `awaiting-payment` after its payment.

**Desired behavior:**
A confirmation is accepted whether it arrives first or on a retry. An order the defect already left in `awaiting-payment` moves to
`paid` when the Operator replays its confirmation with the existing `payments replay <order>` command.

**Acceptance criteria:**

- [ ] A confirmation delivered on a retry moves its order from `awaiting-payment` to `paid`.
- [ ] A test starts from the whole record of order 4821 that the Ticket carries, as it is, with all its fields and without customer
      data, and shows that with the correction replaying its confirmation moves it to `paid`.
- [ ] The pull request states the act to perform after the installation: the Operator runs `payments replay` for order 4821.

**Out of scope:**

- Changing the `payments replay` command.
```

It names the motivating case, the path that resolves it (an act of the Operator that already exists) and who performs it, a test
that starts from the whole record of the case as the Ticket carries it, and the act the pull request states.
