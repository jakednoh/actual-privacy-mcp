# Changelog

All notable changes to `actual-privacy-mcp` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-27

### Added
- **Native transfer linking (`transfers_find`, `transfers_link`):** Locally detects unlinked cross-account transfers (with global 1-to-1 matching, local transfer/account-name signal scoring, ambiguity flagging, and `budgetImpact` classification) and links them natively in Actual Budget via `updateTransaction` + `mergeTransactions` (with rollback on error) while preserving bank `imported_id`s, dates, and cleared flags on both legs.
- **Privacy-safe transaction lookup & editing (`transactions_find`, `transactions_update`):** Look up transactions by merchant query, date range, account (including strict aliases), category, direction, or amount range using ephemeral opaque handles (`TX-001...`), then update `category`, `notes` (`replace`, `append`, or clear), `payeeName`, and/or `cleared` via two-step preview → `confirmToken` without exposing raw transaction IDs or existing redacted notes.
- **City & postcode scrubbing (countries kept):** Automatically strips standalone city/suburb names and NZ/AU/US/UK/CA postcodes from merchant strings in `strict` and `balanced` modes while preserving country names and ISO codes (`NZ`, `AU`, `US`, `UK`, etc.). Added `ACTUAL_REDACTED_LOCATIONS` env var for custom suburbs/towns and added `IPY*` / `WPY*` processor prefix stripping.
- **Layer 1 & Layer 2A income-source masking (`"Income"`):** Masks sensitive income payers as `"Income"` in `strict` and `balanced` modes across transactions, schedules, rules, and categorization:
  - *Layer 1:* Transactions in `is_income` categories, positive-amount schedules (`list_schedules`, `analytics_cashflow_forecast`), and income-targeting rules (`list_rules`).
  - *Layer 2A:* Uncategorized inflows matching payroll/income keywords, `ACTUAL_INCOME_PATTERNS`, or having no prior outflows to that merchant in local history (while recognized retail refunds matching prior outflows pass through normally).

### Changed
- **Shared duplicate & transfer sessions:** `duplicates_merge` and `transfers_link` now remove only processed/overlapping pairs (`removePairs`) instead of invalidating the whole session, so duplicates and unlinked transfers from the same `duplicates_find` or `bank_sync_safe` scan can be resolved in sequence.
- **Post-sync unlinked transfer reporting:** `bank_sync_safe` now reports `unlinkedTransfersFound` alongside `mergeableDuplicatesFound` and directs callers to `transfers_link`.
- **Hardened categorization & rule safety:** `categorize_prepare` keeps distinct masked income payers as separate opaque `"Income"` stubs (`incomeMasked: true`), `categorize_preview` skips auto-rule synthesis on masked income stubs (`skipped_income_source_privacy`), `rules_propose_from_history` skips `is_income` categories in `strict`/`balanced` modes, and `transactions_find` blocks oracle-probing of redacted notes and masked income payer names.

- **OIDC Trusted Publishing & SemVer release workflow:** Updated `.github/workflows/release.yml` to use npm Trusted Publishing (OIDC) with strict SemVer tag validation (`vX.Y.Z` → `latest`, `vX.Y.Z-beta.N` → `beta`, `vX.Y.Z-rc.N` → `rc`).

## [0.1.0] - 2026-12-16

### Added
- Initial release of `actual-privacy-mcp` (21 MCP tools with `readOnlyHint`/`destructiveHint` annotations and 2 built-in prompts: `privacy-categorize`, `monthly-budget-review`).
- **Global Privacy Shield** (`strict` default, `balanced`, and `full` modes) with PII scrubbing, coarse amount bucketing, masked account aliases, note redaction, and exclusions for sensitive categories, accounts, P2P transfers, and regex patterns.
- **Read-only safety by default** (`ACTUAL_READ_ONLY=true`) plus two-step preview → one-time `confirmToken` confirmation on all write and delete tools.
- **Privacy-first AI categorization** (`categorize_prepare`, `categorize_preview`, `categorize_apply`, `rules_propose_from_history`) with Tier 0 local matching (rules + historical consensus), deduplicated opaque merchant stubs (`M-001...`), and native Actual Budget rule synthesis.
- **Duplicate detection & native merging** (`duplicates_find`, `duplicates_merge`) using Actual's native `mergeTransactions` (preserving `imported_id`).
- **Safe bank sync** (`bank_sync_safe`) with cross-process mutex lock, cooldown guard, pre/post CRDT sync, and automatic post-sync duplicate scan.
- **Local analytics & forecasting** (`analytics_spending_summary`, `analytics_category_trends`, `analytics_anomalies`, `analytics_recurring`, `analytics_cashflow_forecast`) and budget/rule/schedule discovery tools (`get_budget_overview`, `get_budget_month`, `list_transactions`, `list_rules`, `list_schedules`, `budget_set_amount`, `rule_create`, `rule_delete`, `sync_budget`).

### Fixed
- Normalized `bin` path in `package.json` (`119a9ee`).

[Unreleased]: https://github.com/jakednoh/actual-privacy-mcp/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/jakednoh/actual-privacy-mcp/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/jakednoh/actual-privacy-mcp/releases/tag/v0.1.0
