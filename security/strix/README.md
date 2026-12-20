# Whole-project Strix assessment

For live testing against the isolated API + wallet + Vault environment, see
[the security lab](lab/README.md). Start with `npm run security:lab:up`,
`npm run security:lab:verify`, then `npm run security:lab:scan`.

Install the pinned CLI with `uv tool install strix-agent==1.7.0` and start Docker.
Configure `STRIX_LLM` and `LLM_API_KEY` in your shell for your chosen provider;
do not add credentials to source control. Strix also supports its own saved
provider configuration. This runner does not load the application's `.env`.

For ChatGPT Plus/Pro browser sign-in instead of an API key:

```sh
strix auth login chatgpt
export STRIX_LLM='chatgpt/gpt-6.1-sol'
strix auth status
npm run security:scan
```

```sh
npm run security:prepare
# Review the printed source snapshot, then configure your provider:
export STRIX_LLM='provider/model'
read -rs 'LLM_API_KEY?LLM API key: '; export LLM_API_KEY # zsh
npm run security:scan
```

The scan uses deep mode and explicit full scope. It copies current tracked and
unignored source files from selected project directories, including local edits,
into a unique `.strix/assessment-*/source` directory. Runtime config, wallet
files, application env files and symlinks are excluded. Example env files are
included. Review for credentials embedded in code/docs: filename filtering cannot
detect every secret. Source is processed by the selected LLM provider.

Strix can edit the copy, not the original checkout. Reports are under that
assessment's `strix_runs/` directory; keep the snapshot with its findings for
reproduction. Exit status is preserved: 0 completed without findings, 1 error,
2 findings. A stopped or incomplete assessment is not proof of security.

The runner prints a `Live log:` path and saves Strix output there as `scan.log`.
Use `tail -f <printed-path>` in another terminal to follow it. First-run Docker
download progress can be followed separately with
`docker pull ghcr.io/usestrix/strix-sandbox:1.3.0`.

The scope covers this API repository. Other Marketbot repositories need separate
integration. Dynamic testing is limited to disposable sandbox services and mocked
external integrations, so end-to-end payment, exchange and custody behavior needs
a separately configured test environment. No live URL is automatically targeted.
The instructions are guidance, not enforced network isolation. LLM usage is
billable according to your provider. The runner defaults to a $10 estimated
budget and 100 turns per agent. Override with `STRIX_MAX_BUDGET` and
`STRIX_MAX_TURNS`. Cost estimates are best effort and are not a billing hard cap;
subscription usage limits still apply. A budget-stopped run is incomplete.

See [Strix CLI documentation](https://docs.strix.ai/usage/cli.md) and
[assessment instructions](scope.md). The first run downloads Strix's sandbox image.
