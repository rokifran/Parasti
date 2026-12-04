# Branching workflow

Solo-maintained project — kept deliberately simple: **`main` plus short-lived
work branches**. No `dev`, no `staging` branches — QA happens locally (or on
the `parasti-staging` Worker, deployed from whatever build needs testing)
before merging to `main`.

## The branches

| Branch | Purpose | Direct commits? |
|---|---|---|
| `main` | Always buildable and deployable. Releases are tagged here. | ✅ yes, for small changes |
| `feature/*`, `fix/*`, `chore/*` | Short-lived work branches for anything bigger | ✅ yes — cut from `main`, merge back, delete |

No `dev`, no `staging` branch — the old three-branch flow is retired. The
`parasti-staging` Worker (own D1 database + bucket) still exists and stays
useful for QA and the PBKDF2 CPU-time check before a production release; deploy
it from the build you want to test, without needing a branch for it.

## Naming conventions

- `feature/<short-name>` — new functionality (`feature/google-sync`)
- `fix/<issue-or-topic>` — bug fixes (`fix/calendar-overlap`)
- `chore/<topic>` — tooling, docs, refactors (`chore/migration-cleanup`)

Commit messages follow Conventional Commits, same as the existing history:
`feat(calendar): google-calendar style day view with timed blocks`.

## One cycle

```bash
# Small change: commit straight to main
git switch main
# …work, commit, push…

# Bigger change: branch, work, merge, delete
git switch main
git switch -c feature/google-sync
# …work, commit…
git switch main
git merge feature/google-sync
git branch -d feature/google-sync
```

## Rules worth keeping

1. **`main` is always deployable.** Never push something that breaks the
   Cloudflare build; test before merging.
2. **Branches die after merge.** Keep work branches days old, not months.
3. **Version bump follows the commits** — see [VERSIONING.md](VERSIONING.md).
   One merge cycle = one bump, tagged on `main`.
4. **The MCP package rides along, not ahead.** `mcp/` changes are integrated on
   `main` like everything else; only its *release* is independent
   (`mcp-v*` tag, see VERSIONING.md).
