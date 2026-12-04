# CI recipes

These recipes run a CI job's tests in a fresh Hangar environment: create one for the commit, run the commands in it, and delete it when the job ends. The job's runner needs only the `hangar` binary and a token.

## Make a token for CI

Create a token that can create, run in and delete environments, and nothing else. `--names` limits it to environments whose names start with `ci-`, so a leaked token cannot touch anyone's own work:

```sh
hangar token create ci --scope envs:create,envs:run,envs:delete --names 'ci-*' --expires 90d
```

The token is printed once. Store it in your CI system's secrets as `HANGAR_TOKEN`, and your instance's URL as `HANGAR_URL`. With both set, the CLI uses them and reads no config file.

To pin CI to one template or provider, add `--template ci` or `--provider <name>`; the token then creates environments only from that template, or only on that provider.

## The job, step by step

Name the environment after the job, so retries reuse nothing and parallel jobs never collide:

```sh
hangar new "ci-$JOB_ID" --repo "$REPO_URL" --ref "$COMMIT_SHA" --template ci --label job="$JOB_ID"
```

`hangar new` waits until the environment is ready, and exits non-zero if it fails. Then run each step. `hangar run` exits with the command's own exit code and streams its output, so the CI system reads it as a local command:

```sh
hangar run "ci-$JOB_ID" -- bun install --frozen-lockfile
hangar run "ci-$JOB_ID" --timeout 20m -- bun test
```

Delete the environment whatever happened. `--yes` skips the prompt, which a job without a terminal needs:

```sh
hangar delete "ci-$JOB_ID" --yes
```

The CLI's exit codes tell a script what went wrong: 0 worked, 1 failed, 2 usage error, 3 not found, 4 not allowed, 5 the broker or provider could not be reached.

## GitHub Actions

```yaml
# .github/workflows/test.yml
name: test
on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    env:
      HANGAR_URL: ${{ vars.HANGAR_URL }}
      HANGAR_TOKEN: ${{ secrets.HANGAR_TOKEN }}
      ENV_NAME: ci-${{ github.run_id }}-${{ github.run_attempt }}
    steps:
      - name: Install the Hangar CLI
        run: |
          curl -fsSL "$HANGAR_CLI_URL" -o /usr/local/bin/hangar
          chmod +x /usr/local/bin/hangar
        env:
          HANGAR_CLI_URL: ${{ vars.HANGAR_CLI_URL }}
      - name: Create the environment
        run: hangar new "$ENV_NAME" --repo "${{ github.server_url }}/${{ github.repository }}" --ref "${{ github.sha }}" --template ci
      - name: Test
        run: hangar run "$ENV_NAME" --timeout 20m -- bun test
      - name: Delete the environment
        if: always()
        run: hangar delete "$ENV_NAME" --yes
```

Hangar does not publish release binaries yet, so `HANGAR_CLI_URL` points at a copy of the `hangar-linux-x64` binary you built and host yourself, such as on an internal artifact server.

## GitLab CI

```yaml
# .gitlab-ci.yml
test:
  image: debian:bookworm-slim
  variables:
    ENV_NAME: ci-$CI_PIPELINE_ID-$CI_JOB_ID
  before_script:
    - apt-get update && apt-get install -y curl
    - curl -fsSL "$HANGAR_CLI_URL" -o /usr/local/bin/hangar && chmod +x /usr/local/bin/hangar
  script:
    - hangar new "$ENV_NAME" --repo "$CI_PROJECT_URL" --ref "$CI_COMMIT_SHA" --template ci
    - hangar run "$ENV_NAME" --timeout 20m -- bun test
  after_script:
    - hangar delete "$ENV_NAME" --yes
```

Set `HANGAR_URL`, `HANGAR_TOKEN` and `HANGAR_CLI_URL` as CI/CD variables, with the token masked.

## A template for CI

A template keeps CI's environments small and the same every time. Save this as `ci.jsonc`:

```json
{
  "hostRequirements": { "cpus": 4, "memory": "8gb" },
  "customizations": {
    "hangar": {
      "lifecycle": { "idleTimeout": "30m", "ttl": "1d" }
    }
  }
}
```

Then publish it. Its name comes from the file name:

```sh
hangar template publish ci.jsonc --description "Environments for CI jobs"
```

The `ttl` deletes an environment a cancelled job left behind, and `idleTimeout` pauses one that stopped doing anything.

## Private repositories

The environment clones as the token's user. Connect your forge account once, in the console under **Account**, and Hangar gives every environment a fresh, host-scoped token on tmpfs. For a CI user, connect its account the same way, or save a personal access token as a credential:

```sh
hangar credential set gitlab-token
```

## From code instead of the CLI

The [SDKs](sdks.md) do the same in TypeScript or Python, and the [API reference](/docs/api/) lists the HTTP calls. `POST /v1/environments/{env}:run` streams a command's output as JSON lines and ends with its exit code.
