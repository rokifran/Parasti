## Project rules (.rule/)

This repo keeps its branching and versioning rules in `.rule/` — they are normative, not optional.

- `.rule/BRANCHING.md` — `main` + short-lived `feature/*` / `fix/*` / `chore/*` branches, Conventional Commits, `main` always deployable. No `dev`/`staging` branches.
- `.rule/VERSIONING.md` — SemVer (`vX.Y.Z`), bump derived from commit types (`feat:` MINOR, `fix:`/`chore:` PATCH, `feat!:`/`BREAKING CHANGE` MAJOR), one bump per merge cycle, one annotated tag per release on `main`, re-tagging forbidden. `mcp/` versions independently (`mcp-v*` tags). Migration files are sequential and never renamed or deleted.

Read the relevant file before creating a branch, writing commit messages that affect the bump, cutting a release/tag, touching `migrations/`, or touching `mcp/package.json`. Follow them even when a task seems small.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.

## code-review-graph

A second, independent knowledge graph lives at `.code-review-graph/graph.db` (SQLite, Tree-sitter, MCP server `code-review-graph`). It coexists with graphify — they store data in separate directories and must not be merged.

- Never run `code-review-graph install`/`init`/`uninstall` here: it rewrites AI-tool configs and hooks and can clobber the graphify setup. The MCP server is already registered in `~/.config/opencode/opencode.json` (`code-review-graph serve`).
- After modifying code, run `code-review-graph update` alongside `graphify update .` to keep both graphs current.
- Use code-review-graph (MCP tools or CLI) for change-impact/blast-radius questions: `detect-changes --brief`, `impact`, `dead-code`, `refactor`. Use graphify for architecture, relationships and concepts.
- If one graph reports stale or wrong data, fix that graph only; the other is unaffected.
