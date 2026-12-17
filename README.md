# RS3 Solo Dungeoneering Speedrunning Leaderboard

A curated, static, Git-backed speedrunning leaderboard for **RuneScape 3 Solo Dungeoneering** that groups alternate accounts under distinct human players, separates **Legit**, **Bought**, and **Not sure** accounts, tracks historical progression, and detects account name changes.

Live target URL: `https://icy-001.github.io/dg-hiscores/`

---

## Features

- **Curated Leaderboards (`Legit`, `Bought`, `Not sure`, `All`)**: Groups alternate accounts under their human owner, selects each player's fastest qualifying floor time in each category (using Jagex's official global rank as the tiebreaker), and retains the full unfiltered official ranking on the `All` tab.
- **Official Data Acquisition**: Uses Jagex's public `group_hiscores` JSON endpoint (`https://secure.runescape.com/m=group_hiscores/v1/groups?groupSize=1&bossId=2`) by default — allowed by `secure.runescape.com/robots.txt`, returning 100 entries per request with Jagex record IDs, tick-exact floor times, and official completion timestamps (`timeOfKill`). Also includes a Cheerio HTML parser for `https://rs.runescape.com/hiscores/dungeoneering-runs/1?page=N` (`--source=html`).
- **Append-Oriented History & Historical Reconstruction**: Stores a sparse baseline checkpoint plus compact change events (`data/generated/history.json`), enabling exact reconstruction of any previously recorded leaderboard date — including historical ownership and classification decisions — without storing redundant full snapshots every six hours.
- **Intelligent Rename Suggestions**: Compares consecutive snapshots using Jagex record IDs, official completion timestamps, identical floor times, relative tie-group order, and unchanged backbone neighbors (resilient to unrelated players improving their PBs). Never auto-merges identities; all renames are confirmed or rejected manually.
- **Local-Only Curation Admin (`pnpm admin`)**: Fast keyboard-driven administration UI bound strictly to `127.0.0.1`, featuring single-key triage (`L`/`B`/`N` + `↑`/`↓`), a dedicated `Not sure` review queue, bulk actions, alt grouping/splitting, performance-specific overrides, rename confirmation, CSV/TSV spreadsheet import, live leaderboard preview, pending diff review, and undo/redo. Excluded from production GitHub Pages builds.

---

## Installation

Prerequisites: **Node.js 22+** and **pnpm 12+**.

```bash
pnpm install
```

---

## Common Commands

| Command | Description |
| --- | --- |
| `pnpm dev` | Run the public leaderboard locally with Vite |
| `pnpm run fetch` | Fetch, validate, and process the top 1,000 official solo hiscores |
| `pnpm rebuild` | Rebuild derived `site-data.json` / `history.json` from `data/manual/curation.json` without scraping |
| `pnpm admin` | Launch the local-only curation administration UI (`http://127.0.0.1:5174/admin.html`) |
| `pnpm test` | Run the Vitest automated test suite |
| `pnpm check` | Run strict TypeScript and Svelte type checking |
| `pnpm build` | Build the static GitHub Pages bundle into `dist/` (excludes `admin.html`) |
| `pnpm preview` | Preview the production `dist/` bundle locally |

---

## Updating Hiscores Manually

Fetch the default top 1,000 accounts using the official Jagex JSON API (~10 sequential requests with 1 second between requests):

```bash
pnpm run fetch
```

Supported flags:

```bash
pnpm run fetch -- --limit 1000 --source api --delay 1000
pnpm run fetch -- --limit 100 --source html --dry-run
pnpm run fetch -- --force-timestamp
```

- `--dry-run`: Fetches and validates pages without writing any files.
- `--source api|html`: Choose between the official JSON endpoint (`api`, default) and Cheerio SSR HTML parsing (`html`).
- `--limit <N>`: Number of top accounts to track (default `1000`).
- `--delay <ms>`: Delay between sequential HTTP requests (default `1000`).

Snapshots are strictly validated before any file is modified. If an acquisition fails or returns partial/corrupted data, existing historical data is preserved untouched.

---

## Maintaining Account Ownership and Classifications

Start the local-only administration interface:

```bash
pnpm admin
```

Open `http://127.0.0.1:5174/admin.html` in your browser.

### Routine Workflow

1. **Pull the latest automated data** from GitHub before making curation changes:
   ```bash
   git pull --rebase origin main
   ```
2. **Open the local admin UI**:
   ```bash
   pnpm admin
   ```
3. **Classify and group accounts**:
   - Switch to **Review Queue** to work through `Not sure` (or newly discovered) accounts quickly.
   - Use keyboard shortcuts: `↑`/`↓` to move rows, `L` for **Legit**, `B` for **Bought**, `N` for **Not sure**, `Ctrl+Z` / `Ctrl+Y` to undo/redo. Shortcuts are automatically disabled while typing in inputs.
   - Use checkboxes to bulk-classify or **Group as Alts** under a player name.
   - Use the right-hand inspector to assign an account to an existing player, split/detach accounts, change a player's preferred display name, or add a **performance-specific classification override** (e.g., if a previously bought account later achieves a legitimate faster time).
4. **Preview & Save**:
   - Open the **Preview** tab to inspect the exact resulting rankings before saving.
   - Open **Pending** to review every change, then click **Save**. This validates and writes `data/manual/curation.json` and updates derived files in `data/generated/`.
5. **Commit and push your curation update**:
   ```bash
   git add data/manual/curation.json data/generated/
   git commit -m "chore(curation): update account classifications and groupings"
   git push origin main
   ```

> **Privacy Reminder:** Everything committed to a public GitHub repository (including Git history) is public. Never store private evidence, chat logs, or confidential notes in `data/manual/curation.json`.

---

## Importing Existing Spreadsheet Data

In `pnpm admin`, open the **Import** tab:

- Paste tab-separated rows directly from Google Sheets / Excel, or upload a `.csv`/`.tsv` file.
- Supported layouts include:
  - Headered sheets: `Player, Classification, Alts` (or comma/semicolon-separated alt columns)
  - Headerless leaderboard pastes: `Rank, Global, Player, Time, Alt1, Alt2, ...`
- Review the live preview (matched accounts, pre-seeded accounts not yet in the top 1,000, groups updated, warnings), apply to your draft, preview the resulting leaderboard, and save.

---

## Reviewing Name Changes

In `pnpm admin`, open the **Renames** tab:

- Every suggested rename lists its confidence tier (`Very High`, `High`, `Medium`, `Low`), numeric score, and explicit explanation (matching Jagex record ID, identical official completion timestamp, identical floor time, preserved position within tie group, unchanged backbone neighbors, and any ambiguity warnings).
- Click **Confirm Rename** to merge the provisional account into the permanent account ID (preserving internal ID, ownership, classifications, overrides, performance history, and previous display names) or **Reject** to dismiss the suggestion.
- Use **Manual Rename Confirmation / Correction** for renames that happened alongside a PB improvement without a matching ID.
- If a former RSN is later claimed by a different RuneScape player, identity matching only checks `currentRsn` (never `previousRsns`), so the reused name receives a fresh account ID defaulting to `Not sure`.

---

## Data Model and Historical Semantics

Manual and generated data are strictly separated:

- `data/manual/curation.json` — Human-maintained curation decisions (**never overwritten by the scraper**):
  - `players`: Multi-account human players (`id`, preferred `displayName`, `accountIds`). Standalone accounts do not need entries here.
  - `accounts`: Per-account `classification` (`legit` | `bought` | `not_sure`) and optional `performanceOverrides`. `Bought` and `Not sure` apply only to floor times **≤ 6:15** (`375s`); any performance slower than `6:15` (`> 375s`) is automatically classified as `Legit` (and will automatically enter `Not sure` for review if the account later improves to `≤ 6:15`).
  - `confirmedRenames` / `rejectedRenames`: Manual rename decisions.
- `data/generated/latest-raw.json` — Latest validated official snapshot.
- `data/generated/registry.json` — Permanent internal account IDs, current and previous RSNs, Jagex record IDs, and recorded PBs.
- `data/generated/history.json` — Baseline checkpoint + append-only event log (`first_observed`, `pb_improved`, `entered_range`, `left_range`, `renamed`, `classification_changed`, `performance_override_changed`, `ownership_changed`, `player_renamed`).
- `data/generated/rename-suggestions.json` — Pending rename suggestions from the latest snapshot diff.
- `data/generated/site-data.json` — Compact precomputed payload served to the public static site.

### Timestamps & Tracked Range Semantics

- **Observation timestamp (`observedAt`) vs Official completion date (`officialCompletedAt`)**: The system never fabricates a completion date. When fetching via the Jagex JSON API, Jagex's `timeOfKill` is stored separately as `officialCompletedAt`. When data lacks an official timestamp (e.g., HTML scraping), `officialCompletedAt` is `null` and only `observedAt` is shown.
- **Tracked range**: Accounts disappearing from the top 1,000 are recorded as `left_range` (outside the tracked range), not deleted or automatically assumed renamed.
- **Idempotency**: Processing identical snapshot data repeatedly produces zero duplicate history events.

---

## Running Tests & Verification

```bash
pnpm check
pnpm test
pnpm build
```

---

## GitHub Pages & GitHub Actions Setup

1. Create or configure the GitHub repository `icy-001/dg-hiscores` with default branch `main`.
2. In GitHub **Settings → Pages → Build and deployment**:
   - Set **Source** to **GitHub Actions**.
3. In GitHub **Settings → Actions → General → Workflow permissions**:
   - Ensure GitHub Actions is enabled. Each workflow declares minimal job-level permissions (`contents: read` by default, `contents: write` only for the data commit job, and `pages: write` + `id-token: write` only for Pages deployment).
4. Workflows included:
   - `.github/workflows/update-hiscores.yml`: Runs every 6 hours (`17 */6 * * *`) and on manual `workflow_dispatch`. Commits only when meaningful changes occur, rebases cleanly to preserve manual edits, and directly invokes `deploy.yml` when data changes so Pages always updates without recursive workflow triggers.
   - `.github/workflows/deploy.yml`: Rebuilds derived data, compiles `dist/` with Vite `base: '/dg-hiscores/'`, verifies `admin.html` is absent, and deploys to GitHub Pages.
   - `.github/workflows/ci.yml`: Runs `pnpm check`, `pnpm test`, and `pnpm build` on pushes and PRs.
   - `.github/workflows/test-acquisition.yml`: Manual `workflow_dispatch` workflow to test live acquisition (`api` or `html`) independently of deployment.

### Recovering from Disabled Scheduled Workflows

GitHub automatically disables scheduled (`cron`) workflows after 60 days of repository inactivity (no manual commits). If scheduled syncs pause:

1. Open the repository's **Actions** tab on GitHub.
2. Select **Update Hiscores** in the left sidebar.
3. Click **Enable workflow**.
4. Optionally click **Run workflow** to trigger an immediate sync.

---

## Troubleshooting Acquisition Failures

- **HTTP 429 / 503 / timeouts**: The fetcher automatically retries with exponential backoff and respects `Retry-After` headers. If Jagex experiences downtime, the workflow fails visibly while keeping the last known good dataset intact.
- **Structure change errors (`AcquisitionStructureError`)**: If Jagex changes the JSON schema or HTML table structure, the scraper aborts before writing any files. Run **Actions → Test Acquisition** (or `pnpm run fetch -- --dry-run --limit 20`) to inspect the exact validation error and test switching `--source html` vs `--source api`.
- **Rebase conflict in automated updates**: `update-hiscores.yml` only modifies `data/generated/` and automatically falls back to re-fetching on top of latest `main` if a concurrent manual curation push occurred during the run.
