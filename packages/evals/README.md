# Eval tooling

`@quietlabs/evals` is the shared layer for collecting and grading Quiet evaluations. A suite keeps
its case definitions, domain-specific collection and scoring; it uses this package for isolated
installations, provenance, run storage, immutable grading passes, shared pass-rate math, paired
comparisons, cached judges and the cross-suite run index. Collection and grading are separate:
collection saves the observed output and journal once, while code graders can run for free and
judge graders go through the suite's spend guard.

`EvalSuiteDefinition` makes that boundary explicit: it lists cases, accepts a collect function,
and declares separate code and judge grader functions. The travel suite uses this contract for
prompt collection, live-evidence judging and free price grounding.

## Run layout

Runs live at `.quiet/evals/<suite>/<run-id>/`. `manifest.json` records the source checkout, SHA,
dirty-diff hash, role-labelled model configuration, reasoning, approval mode, planned cases, every
`(caseId, repetition)` attempt and run timestamps. Attempt status is `planned`, `collected`,
`graded` or `crashed`; comparisons reject missing, duplicate, unexpected or unfinished attempts
before aggregation. Collected inputs are append-only below `cases/<case>-rN/` and validated with
`CollectionPassSchema`. Every grading pass is written to a new file below `grades/<pass-id>.json`;
`GradePassSchema` records grader source SHA, rubric hash, grader configuration and input hashes.
This lets a later rubric score the same evidence without collecting again or starting an
installation.

`mise run eval:runs` lists validated run manifests across suites. `comparePaired` requires matching
planned case sets, attempt identities and provenance, rejects missing metrics and duplicate rows,
computes paired per-scenario deltas, and bootstraps uncertainty over scenarios. Suites declare a
primary metric, guardrails and minimum scenario count; optional A/A calibration supplies a noise
band. Pass/fail metrics use 1 and 0. `collectJournalUsage` reads transcript calls and separate
journal receipts such as compaction, retaining model IDs, pricing source and complete/partial
totals. Judge usage has a separate field from collected agent usage. `cachedJudge` keys saved judge
replies by the prompt/packet, rubric and judge model.

Travel gives a failed attempt pass rate 0, no fare and maximum regret in its run report. Paired
comparisons reject a run with any crashed or unfinished repetition before aggregation, so a
partial arm cannot improve its average by dropping a failed attempt.

The installation manager starts and stops Quiet from a checkout at a separate state directory.
It records source provenance and traces, copies the owner's Codex access token without its refresh
token, and refuses the owner's live state. `tone/installation.ts` remains a compatibility entry
point while callers migrate.

## Migration notes

- **Travel:** first consumer. Flight cases, the Google Flights oracle sweep, grounded fare regret,
  coverage and browser failure metrics stay in `packages/runtime/evals/travel`.
- **Tone:** migrate transcripts and per-turn grades to shared manifests and immutable grading
  passes; keep its tone-specific rubric.
- **Memory review set:** preserve train/test and harm semantics while moving component replay
  artifacts and comparisons onto the shared store and paired bootstrap.
- **Persistence:** retain the session driver and safety checks; move its provenance, output layout,
  grading-pass storage and judge cache to this package.
- **Reviewer and other eval suites:** keep task-specific fixtures and judges; migrate suite
  manifests and storage, and use offline rescoring of recorded probes for rubric and threshold
  changes.

This package intentionally only contains shared pieces used by the current travel and tone
consumers. It does not define a generic case language or a new suite runner protocol.

## Runtime skill publication

Runtime owner-conversation evals use `packages/runtime/evals/host-fixture.ts`'s
`evalHostFixture`, which discovers bundled skills from the runtime assets and personal roots,
then calls production's `refreshDiscoveredSkills()` before any owner prompt. Ordinary unit
`hostFixture` callers retain their original empty initial catalogue. The repository's
`sources/restricted` lint policy rejects value imports, dynamic imports and re-exports of the
plain fixture from Runtime and browser eval sources, including newly added suites. Repository-wide
caller guards also reject shared helpers that import or re-export the plain fixture or its public
testing barrel. Ordinary unit tests retain direct access. The production eval entry point, public
unit-test barrel and three existing unit helpers are the only named non-test callers; those unit
helpers themselves cannot be imported into evals. The minimal `evalFixture` and its public barrel
are restricted to existing scripted consumers by exact filename, including tests. Each exception
has its reason in `eslint.config.mjs`, and missing allow-list paths fail lint configuration loading.
The independent guard instances preserve each workspace's existing source restrictions.
An intentional no-skills eval uses `skills: { publication: "none", reason: "..." }`.
The schedule-tick benchmark explicitly excludes skills because it measures scheduler reads
without configuring or prompting a model. Browser-package model harnesses, reviewer-only
probes and view-streaming's minimal transport fixture are different systems under test and
remain unchanged.

Collected Runtime records carry `skillCatalogue`: publication mode, published count and a
SHA-256 over the complete published catalogue (including search-only instructions and
supporting files, excluding absolute source paths). This fingerprints the published snapshot,
not just names. Publication failure aborts setup. Shared run manifests and collection passes
accept this field. Now-cards records it both per replay and in its shared run manifest;
memory-review-set records it per replay and requires matching catalogues for each case
before comparison. Now-cards blocks mismatched catalogues before pairwise grading and
preserves the source catalogue when copying a run for rendering. Feed-runs retains publication
metadata in its parsed summary and refuses matrices mixing catalogue snapshots or historical
and published runs. Its free regrader preserves the saved catalogue or its absence; older
re-scored results keep the "no skills in prompt" label. Real-threads retains catalogue metadata
through its collected-evidence schema and regrading, and suppresses headline scores when
repetitions of a case mix historical or different published catalogues. Different cases may
have different capabilities and therefore different catalogues. Shared `comparePaired` also rejects missing-versus-published or differing
catalogues, in either direction. Callers must forward their saved `skillCatalogue` field to
that comparison, rather than reconstructing it from the current checkout.

For historical fixture-based runs, absent publication metadata is labelled **no skills in
prompt**, not invalid. Keep those observations as evidence of the setup they used. Do not
compare them against published-catalogue runs. This historical label does not describe
installation-backed suites or separate browser/reviewer component models.

The legacy suites currently save this metadata in their output records only: multi-part,
questions, tool-use, thread-messages, booking-recovery, browser, completion, link-requests,
email-cards, schedule-delivery, injection and skills. They have no shared manifest
or enforced paired comparison entry point. Now-cards' replay record and memory-review-set's
replay retain per-case metadata because seeded personal skills can differ between cases.

Terminal-Bench's owner must configure bundled plus personal sources in `session.ts`, call
`refreshDiscoveredSkills()` before first input, fail on publication failure, and persist the
actual catalogue in each attempt/run's provenance. This change deliberately leaves that
file untouched. Real-threads now uses `evalHostFixture` and saves the actual catalogue with
collected evidence and its matrix output. Do not infer the catalogue of recorded or
installation-backed runs from this fixture.
