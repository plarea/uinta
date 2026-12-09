# Decision records

This directory holds the project's **any-decision records** (ADRs):
short, permanent documents for decisions that meet all three parts of
the bar —

1. **the decision carries weight** (it shapes architecture, security,
   data, or how the product behaves for a long time),
2. **it is costly to undo** (reversing it takes significant work or a
   migration, not a revert), and
3. **there were real alternatives** with real trade-offs (if there was
   only one plausible option, there is nothing to record).

Routine choices, naming, and anything a single PR review can settle do
not get a record. The point is that a future reader — human or agent —
can find *why* the system is the way it is without archaeology through
PR threads and chat history, and does not quietly reverse a decision
whose reasons they never saw.

## How to add one

- Copy `template.md` (the [MADR](https://adr.github.io/madr/) format)
  to `NNNN-kebab-case-title.md`, where `NNNN` is the next unused
  number, zero-padded to four digits.
- Fill it in as part of the change that makes the decision, in the
  same PR. Status starts as `proposed` while the PR is open and
  becomes `accepted` when the owner approves the merge.
- Records are **immutable once accepted**. To change a decision, write
  a new record that supersedes the old one and mark the old one
  `superseded by ADR-NNNN`. Never edit an accepted record's decision;
  fixing typos is fine.

## Index

| ADR | Title | Status |
| --- | ----- | ------ |
| [0001](0001-cloudflare-native-observability.md) | Use Cloudflare-native tracing and logs as the operational telemetry layer | accepted |
