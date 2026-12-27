<div align="center">

# actual-privacy-mcp

**A privacy-first MCP server for [Actual Budget](https://actualbudget.org).**

[![npm version](https://img.shields.io/npm/v/actual-privacy-mcp?style=flat-square)](https://www.npmjs.com/package/actual-privacy-mcp)
[![CI](https://img.shields.io/github/actions/workflow/status/jakednoh/actual-privacy-mcp/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/jakednoh/actual-privacy-mcp/actions/workflows/ci.yml)
[![Node.js >=22](https://img.shields.io/badge/node-%3E%3D22-brightgreen?style=flat-square)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-stdio-blue?style=flat-square)](https://modelcontextprotocol.io)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow?style=flat-square)](LICENSE)

Categorize transactions, link transfers, edit categories & notes, learn native Actual rules, merge duplicates, forecast cashflow, and sync banks — **without sending raw transaction details, cities/postcodes, or income sources to your LLM**.

</div>

---

## What the AI Actually Sees

Instead of dumping raw bank rows into your LLM context, `actual-privacy-mcp` resolves known merchants locally first and sends only deduplicated, PII-scrubbed stubs:

```text
Your Actual Budget (stays local)               Sent to LLM (strict mode)
─────────────────────────────────              ─────────────────────────
id:      12345678-abcd-...                     stubId:  "M-001"
account: "Everyday Checking 12-3456"   ──▶     merchant: "WOOLWORTHS NZ"
date:    "2026-12-15"                          direction: "outflow"
amount:  -$84.23                               amountBucket: "$50-$200"
payee:   "VISA PURCHASE WOOLWORTHS             transactionCount: 2
          AUCKLAND 1010 NZ CARD 4829
          REF:998877"
notes:   "Groceries for Alice's party"

payee:   "ACME CORP PAYROLL" (+$3,200) ──▶     merchant: "Income" (incomeMasked: true)
```

---

## Highlights

- **Privacy-first AI categorization** — Matches local rules & history first, classifies opaque merchant stubs (`M-001`), and synthesizes permanent native Actual rules.
- **Global Privacy Shield** — `strict` (default), `balanced`, or `full` across all tools; strips cities & postcodes (keeping countries), masks income sources as `"Income"`, and excludes sensitive categories, accounts, P2P transfers, and regex patterns.
- **Read-only by default** — Every write/delete requires `--enable-write` (`ACTUAL_READ_ONLY=false`) **and** a two-step preview → one-time `confirmToken`.
- **Local analytics & forecasting** — Spending summaries, trends, anomaly alerts, subscription/price-hike detection, and 30/90-day cashflow & runway projections.
- **Duplicate detection & native merge** — Separates true double-imports from distinct bank IDs and merges via Actual's `mergeTransactions` (preserving `imported_id`).
- **Native transfer linking** — Detects unlinked cross-account transfers (e.g. bank-synced card payments or savings transfers) and links them natively while preserving both sides' `imported_id`.
- **Opaque-handle transaction editing** — Look up specific transactions by merchant, date, or amount range (`TX-001...`) and update category, notes (replace/append/clear), payee, or cleared status via preview → confirm without exposing raw IDs or private notes.
- **Safe bank sync** — Cross-process mutex lock + cooldown + pre/post CRDT sync + automatic post-sync duplicate and unlinked-transfer scan.

---

## Quick Start

Requires **Node.js >= 22**.

### Claude Desktop / Cursor / Antigravity

```json
{
  "mcpServers": {
    "actual-budget": {
      "command": "npx",
      "args": ["-y", "actual-privacy-mcp"],
      "env": {
        "ACTUAL_SERVER_URL": "http://localhost:5006",
        "ACTUAL_PASSWORD": "your-server-password",
        "ACTUAL_SYNC_ID": "your-budget-sync-id"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add actual-budget \
  -e ACTUAL_SERVER_URL=http://localhost:5006 \
  -e ACTUAL_PASSWORD=your-server-password \
  -e ACTUAL_SYNC_ID=your-budget-sync-id \
  -- npx -y actual-privacy-mcp
```

> **Tip:** Find `ACTUAL_SYNC_ID` in Actual Budget under **Settings → Show advanced settings**.
> To allow writes, add `"ACTUAL_READ_ONLY": "false"` (or pass `--enable-write` in `args`).

---

## Try Asking

- *"Categorize my uncategorized transactions privately and propose rules for recurring merchants."*
- *"Mine my transaction history for missing Actual Budget rules."*
- *"Scan the last 90 days for duplicate transactions."*
- *"Find and link my unlinked transfers between accounts from the last 90 days."*
- *"Find my recent $400 ticket purchase, recategorize it, and append a note."*
- *"Project my 30-day and 90-day cashflow and show my cash runway."*
- *"Find any spending anomalies or subscription price increases this month."*
- *"Run a safe bank sync and check if any duplicates came in."*

---

## Privacy Modes

Set via `ACTUAL_PRIVACY_MODE` or `--privacy=strict|balanced|full`.

| Mode | Notes | Payee PII | `list_transactions` | Categorization |
| :--- | :--- | :--- | :--- | :--- |
| **`strict`** *(default)* | Stripped | Scrubbed (cities, postcodes & income sources masked; countries kept); P2P & account-only excluded | `YYYY-MM`, amount bucket, masked account alias, no raw ID | Opaque stubs (`M-001`), PII/city/income masked |
| **`balanced`** | Stripped* | Scrubbed (cities, postcodes & income sources masked; countries kept) | Exact date, exact amount, real account name | Opaque stubs (`M-001`), PII/city/income masked |
| **`full`** | Shown | Unmodified | Unredacted *(for local LLMs)* | Opaque stubs (`M-001`), unscrubbed labels |

<sub>*Set `ACTUAL_REDACT_NOTES=false` to show notes in `balanced` mode.</sub>

**Automatic protections in `strict` & `balanced` modes:**
- **Cities & postcodes stripped (countries kept):** Standalone city/suburb names and NZ/AU/US/UK/CA postcodes are scrubbed (e.g. `GRAND HOTEL AUCKLAND 1010 NZ` → `GRAND HOTEL NZ`), with optional extra locations via `ACTUAL_REDACTED_LOCATIONS`.
- **Income sources masked as `"Income"`:** Categorized income transactions, positive-amount schedules, income-targeting rules, payroll keywords, `ACTUAL_INCOME_PATTERNS`, and uncategorized inflows with no prior outflows to that merchant are replaced with `"Income"` (while recognized retail refunds matching prior outflows pass through normally). `transactions_find` also blocks oracle-probing masked income names or redacted notes, and `categorize_preview` blocks rule synthesis on masked `"Income"` stubs.

---

## Tools & Prompts

25 tools (with MCP `readOnlyHint` / `destructiveHint` annotations) and 2 workflow prompts:

| Area | Tools |
| :--- | :--- |
| **Budget & Discovery** | `get_budget_overview`, `get_budget_month`, `list_transactions`, `list_rules`, `list_schedules`, `budget_set_amount`*, `sync_budget` |
| **Transaction Lookup & Edit** | `transactions_find`, `transactions_update`* |
| **AI Categorization** | `categorize_prepare`, `categorize_preview`, `categorize_apply`*, `rules_propose_from_history` |
| **Duplicates, Transfers & Sync** | `duplicates_find`, `duplicates_merge`*, `transfers_find`, `transfers_link`*, `bank_sync_safe`* |
| **Rules** | `rule_create`*, `rule_delete`* |
| **Analytics & Forecast** | `analytics_spending_summary`, `analytics_category_trends`, `analytics_anomalies`, `analytics_recurring`, `analytics_cashflow_forecast` |
| **Built-in Prompts** | `privacy-categorize`, `monthly-budget-review` |

<sub>*Requires write mode (`ACTUAL_READ_ONLY=false` or `--enable-write`). Mutations also require a two-step preview → `confirmToken`.</sub>

<details>
<summary><strong>Configuration Reference & CLI Flags</strong></summary>

See [.env.example](.env.example) for a full template.

| Variable | Default | Description |
| :--- | :--- | :--- |
| `ACTUAL_SERVER_URL` | *(required)* | Actual Budget server URL |
| `ACTUAL_PASSWORD` | *(required)* | Actual Budget server password |
| `ACTUAL_SYNC_ID` | *(required)* | Budget Sync ID |
| `ACTUAL_ENCRYPTION_PASSWORD` | — | E2E budget encryption password, if enabled |
| `ACTUAL_DATA_DIR` | `~/.cache/actual-privacy-mcp` | Local Actual SQLite cache & bank sync lock directory |
| `ACTUAL_PRIVACY_MODE` | `strict` | `strict` \| `balanced` \| `full` (CLI: `--privacy=...`) |
| `ACTUAL_READ_ONLY` | `true` | Block all writes (CLI: `--enable-write` / `--read-only`) |
| `ACTUAL_REDACT_NOTES` | `true` | Strip notes in `balanced` mode |
| `ACTUAL_SENSITIVE_CATEGORIES` | — | Comma-separated category names to exclude |
| `ACTUAL_SENSITIVE_ACCOUNTS` | — | Comma-separated account names to exclude |
| `ACTUAL_SENSITIVE_PATTERNS` | — | Comma-separated regexes to redact/exclude |
| `ACTUAL_REDACTED_LOCATIONS` | — | Extra comma-separated city/suburb names to strip (countries kept) |
| `ACTUAL_INCOME_PATTERNS` | — | Extra comma-separated employer/payer regexes to mask as `"Income"` |
| `ACTUAL_CURRENCY_SYMBOL` | `$` | Currency symbol for summaries & buckets |

</details>

---

## Development

```bash
npm install
npm run typecheck && npm test && npm run build
```

Test interactively with MCP Inspector:

```bash
cp .env.example .env
npx @modelcontextprotocol/inspector node --env-file=.env dist/index.js
```

---

## License

[MIT](LICENSE)
