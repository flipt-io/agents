# Issue Health Check — composite action

Comment on newly opened issues with an actionability check, missing-information
checklist when needed, support links, and optional labels that already exist in
the target repository.

The model only returns structured analysis. The workflow code fetches the issue,
renders the comment, and applies labels deterministically.

## Use it in another repo

Add `.github/workflows/issue-health.yml` (see [`examples/issue-health-workflow.yml`](../../examples/issue-health-workflow.yml)):

```yaml
name: Issue Health Check

on:
  issues:
    types: [opened]

permissions:
  contents: read
  issues: write

jobs:
  issue-health:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4 # lets the agent read this repo's .agents/ overrides
      - uses: flipt-io/agents/actions/issue-health@v1
        env:
          CLOUDFLARE_API_KEY: ${{ secrets.CLOUDFLARE_API_KEY }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
        with:
          issue-number: ${{ github.event.issue.number }}
          model: cloudflare-workers-ai/@cf/moonshotai/kimi-k2.6
```

`model` is **required** — there is no default model or default provider, and the
provider's credentials come from the step's `env:`. See [Models](#models).

`@v1` tracks the latest 1.x — fixes and improved guidance arrive, inputs and
required credentials don't change under you. Use `@v1.0.0` to freeze the code
*and* the prompts, or `@main` for the unreleased tip. Both actions in this repo
share one version; see [Versioning](../../README.md#versioning) and
[`CHANGELOG.md`](../../CHANGELOG.md).

The defaults post one combined health-check/support comment and apply matching
labels only when those labels already exist in the target repository. The action
never creates labels, edits issue bodies, closes issues, assigns people, or
responds to issue edits/reopens in v1.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `issue-number` | yes | — | Issue number to analyze. |
| `repo` | no | current repo | `owner/name` of the issue. |
| `model` | yes | — | Provider-qualified issue-health model, e.g. `cloudflare-workers-ai/@cf/moonshotai/kimi-k2.6`. |
| `override-mode` | no | `merge` | `merge` or `replace` — how local `.agents/` overrides combine with defaults. |
| `local-config-dir` | no | `.agents` | Path in the target repo to `.agents`-compatible local overrides. Use workflow-specific directories like `.agents/issue-health` to keep multiple agents isolated. |
| `github-token` | no | `github.token` | Token for `gh`. Needs `issues: write`. |
| `comment-mode` | no | `always` | `always`, `needs-improvement`, or `off`. |
| `label-mode` | no | `existing-only` | `existing-only` or `off`. `existing-only` filters suggestions against labels already present in the target repo. |

Provider credentials (`ANTHROPIC_API_KEY`, `CLOUDFLARE_API_KEY`,
`CLOUDFLARE_ACCOUNT_ID`, …) are read from the workflow environment — pass them
via `env:` on the `uses:` step or at the job level rather than as action inputs.

## Per-repo overrides (`.agents/`)

A consuming repo can tailor the issue-health analysis by adding an `.agents/`
directory at its root. The action passes the selected local override directory
to the workflow via `ISSUE_HEALTH_TARGET_DIR` plus `ISSUE_HEALTH_LOCAL_CONFIG_DIR`,
and `override-mode` controls how those files combine with central defaults:

- `merge` (default): central defaults apply first, then local files refine them.
- `replace`: local files replace central files for the kinds the repo provides.

When multiple fleet agents run in the same repo, keep their overrides isolated by
putting them in workflow-specific directories and setting `local-config-dir`:

```yaml
- uses: flipt-io/agents/actions/issue-health@v1
  with:
    issue-number: ${{ github.event.issue.number }}
    model: cloudflare-workers-ai/@cf/moonshotai/kimi-k2.6
    local-config-dir: .agents/issue-health
```

The directory still uses the same shape (`prompts/`, `skills/`, `personas/`) as
`.agents/`.

## How it works

The composite action resolves this agents repo, installs dependencies, and runs:

```bash
pnpm issue-health -- --payload '{"issueNumber": 123, "repo": "owner/name"}'
```

It sets the `ISSUE_HEALTH_*` environment variables consumed by
`workflows/issue-health.ts`:

- `ISSUE_HEALTH_TARGET_DIR`
- `ISSUE_HEALTH_LOCAL_CONFIG_DIR`
- `ISSUE_HEALTH_OVERRIDE_MODE`
- `ISSUE_HEALTH_MODEL`
- `ISSUE_HEALTH_COMMENT_MODE`
- `ISSUE_HEALTH_LABEL_MODE`

GitHub IO is deterministic workflow code. The issue-health skill receives issue
context and target-repo label names, returns structured analysis, and cannot
post comments or apply labels on its own. The model has no shell, file tools, or
GitHub token, because issue text is untrusted.

## Models

There is no default model and no default provider: `model` is required, and the
action fails fast if it isn't provider-qualified as `<provider>/<model>`. Pass
the provider's credentials with `env:` on the calling step — they are read from
the process environment, not from action inputs.

```yaml
# Kimi K2.6 on Cloudflare Workers AI
- uses: flipt-io/agents/actions/issue-health@v1
  env:
    CLOUDFLARE_API_KEY: ${{ secrets.CLOUDFLARE_API_KEY }}
    CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
  with:
    issue-number: ${{ github.event.issue.number }}
    model: cloudflare-workers-ai/@cf/moonshotai/kimi-k2.6
```

```yaml
# Anthropic
- uses: flipt-io/agents/actions/issue-health@v1
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
  with:
    issue-number: ${{ github.event.issue.number }}
    model: anthropic/claude-sonnet-4-6
```

Flue resolves both providers through pi-ai's built-in catalog. For a provider
outside that catalog, register it in the workflow module before calling `start()`. Locally, set `ISSUE_HEALTH_MODEL` plus that provider's
credentials in `.env`.
