# Delivery standard

One way to release an app to Kubernetes, written down once so every project does it the same way.

This is **standard 1**. It covers one shape: **a project that releases straight to production**, with no staging or dev environment. Unfinished work is hidden behind [feature flags](#production-only-with-feature-flags) instead of waiting in staging. Other shapes are listed under [Not covered yet](#not-covered-yet).

It uses [Changesets](https://github.com/changesets/changesets) to decide versions, [Kargo](https://kargo.io) to move a release into the configs repo, and [Argo CD](https://argo-cd.readthedocs.io) to apply it to the cluster.

## The flow

```
pull request ──► main ──► Version PR merged ──► image tagged vX.Y.Z ──► Kargo ──► configs repo ──► Argo ──► cluster
 needs a          tests run,                     the tested image,       writes the image's         syncs
 changeset        image built once               no rebuild              fingerprint
```

## The rules

1. **Every pull request carries a changeset**, or CI fails.
2. **Every push to main runs the tests and builds one image**, tagged with the commit id.
3. **Merging the Version PR releases.** The same workflow creates the GitHub release and adds the tag `vX.Y.Z` to the image it has just tested. It never rebuilds, and it fails unless both tags point at the same image.
4. **Kargo watches `vX.Y.Z` tags only**, promotes each new one to production by itself, and writes the image's fingerprint (`@sha256:...`) into the configs repo. Nothing else writes that line: not CI, not a person.
5. **Argo syncs** the configs repo to the cluster.

So an untested commit can never be released, CI holds no Kargo or cluster credentials, and a release costs one build, one commit to the configs repo and one sync.

## Start here

Pick the line that matches your project. Each path below has the steps in order, marked with who does them, and a prompt you can paste into a coding agent to do the file work for you.

| Your situation | Go to |
|---|---|
| Nothing is deployed yet | [New project](#new-project) |
| It is deployed, but the configs repo has no `delivery.yaml` | [Convert an existing project](#convert-an-existing-project) |
| `delivery.yaml` has an older `standard:` number | [Update](#update) |
| You only want to know where a project stands | [Just check](#just-check) |
| You want one production deployment and no staging | Any path above, plus [feature flags](#production-only-with-feature-flags) |

**Who does what.** An agent can do everything that is only files: run the commands, adapt the templates, open pull requests. Steps marked **You** change a live system or need a secret: adding repository secrets, sealing credentials, merging, and switching the project on. Keep those for a person.

### New project

**Before you start**, have two repos (app and configs), a project name such as `my-app`, and an image name such as `registry.example.com/my-app/web`.

The templates assume this organisation's setup: GitHub Actions runners labelled `arc-ci` and `arc-ci-docker`, Bun with a committed lockfile, a `Dockerfile` at the root of the app repo, and a private registry. Change those lines if yours differ.

**Prompt for your agent.** Fill in the four values and paste:

```text
Set up delivery for a new project by following https://github.com/Yis-company/delivery-standard
Read its README first and follow the "New project" path.

Project name: <my-app>
Image: <registry.example.com/my-app/web>
App repo: <path or URL>
Configs repo: <path or URL>

Do every step marked "Agent": run `init app` and `init configs`, fit the
workflow's test step and the manifests to this app, run `check`, and open one
pull request per repo. Do not merge, add repository secrets, seal credentials,
or touch the root Argo repo. Finish with the steps left for me, in order, and
the current output of `check`.
```

**The steps**

In the app repo:

1. **Agent.** Run `init app`. It writes `.github/workflows/release.yaml` and `.changeset/config.json`.
2. **Agent.** In `package.json`, set `"private": true` and `"version": "0.0.0"`, and add `@changesets/cli` and `@changesets/changelog-github` as dev dependencies.
3. **Agent.** In the workflow, replace `bun run test` with the project's checks. Keep the rest.
4. **You.** Add four repository secrets: `HARBOR_USERNAME` and `HARBOR_PASSWORD` (may push to the registry), `APP_ID` and `APP_PRIVATE_KEY` (a GitHub App that may open pull requests, so the Version PR runs CI).
5. **You.** Merge a pull request with a changeset, then merge the Version PR it opens. The registry now holds your first `vX.Y.Z` image.

In the configs repo:

6. **Agent.** Run `init configs`.
7. **Agent.** Shape `configs/<project>/kustomize/base/` to the app: port, health checks, limits, ingress, and a pull secret if the registry is private. If more than one file runs the released image, add a `yaml-update` step for each in `kargo/resources/promotion-task.yaml`. List every kind you use in `apps/applications/<project>/project.yaml`.
8. **You.** Add the [credentials](#credentials). This needs cluster access. Until the Git credential exists, `check` reports one gap and the `credentials` folder does not render. That is the only gap `init` leaves.
9. **You.** Run `check` until it prints no gaps, then merge.
10. **You.** In your root Argo repo, add one Application that points at `apps/applications/<project>` (see [the parent file](#the-parent-file)). This switches the project on. Within about a minute Kargo finds the release and deploys it. Until then the pod cannot start, because its image line is a placeholder.

**Done when** the configs repo has a commit from Kargo named `Release <project> vX.Y.Z`, and the Argo app is synced and healthy.

### Convert an existing project

Go one step at a time. The project keeps deploying the old way until step 5.

**Prompt for your agent.** Start with a report, so you see the size of the job before anything changes:

```text
This project is already deployed. Compare it with the delivery standard at
https://github.com/Yis-company/delivery-standard (read its README first).

Configs repo: <path or URL>
App repo: <path or URL>

Change nothing yet. Add `delivery.yaml` in a scratch copy, run `check`, and
read the app repo's release workflow against rules 1 to 3. Report: each gap,
what closing it would change, and which gaps could interrupt deploys. Then
propose the order to close them, following "Convert an existing project".
```

Then, once you agree with the order:

```text
Carry out steps 1 to 4 and step 6 of "Convert an existing project" from
https://github.com/Yis-company/delivery-standard for this project, one pull request per step. Before and after any file
move, render the manifests and show that the output is identical. Do not
merge, seal credentials, or do step 5 (switching who writes the image line):
prepare that change as a separate pull request and explain what happens when
it merges.
```

**The steps**

1. **Agent.** Add `delivery.yaml`. Run `check` and read the gaps. Nothing has changed yet.
2. **Agent.** Move files into the standard layout if they are elsewhere. Render the manifests before and after, and confirm the output is identical.
3. **Agent, then you.** Run `init configs`. It adds only the files that are missing. You add the [credentials](#credentials).
4. **Agent.** In the app repo, make the workflow follow rules 1 to 3. `init app` writes a reference copy if there is no `release.yaml` yet.
5. **You.** Switch who writes the image line. Merge the change that removes the step in CI (or the habit) that edits the configs repo, and let Kargo do it. Do this in one change, so two writers never fight.
6. **Agent.** Run `check` until it prints no gaps, and add it to CI (`init configs` writes `.github/workflows/delivery-check.yaml`).

**Done when** `check` prints no gaps and the next release reaches production without anyone editing the configs repo.

### Update

```text
This project's `delivery.yaml` has an older `standard:` number. Using
https://github.com/Yis-company/delivery-standard, run `check` in the configs repo, fix each gap it lists, raise the
number, and open a pull request. Show the output of `check` before and after.
```

1. **Agent.** Run `check`. Each line names a file and what it should say. Fix them, then raise `standard:` in `delivery.yaml`.
2. **You.** Review and merge.

### Just check

```text
Run `npx --yes github:Yis-company/delivery-standard#v1 check` in this configs
repo. Change nothing. Explain each gap in one plain sentence and say which
ones matter most.
```

## Credentials

Kargo needs two secrets in the `<project>-delivery` namespace. Only someone with cluster access can seal them, so `init` cannot write them. Seal each with `kubeseal` for that namespace, name the secret after its file, and save it under `configs/<project>/kargo/credentials/`. `repoURL` is the full configs repo address for the first and the image name for the second. The GitHub App behind the first must be installed on the configs repo with permission to write contents.

| File | Label on the secret | Keys | Used for |
|---|---|---|---|
| `<project>-config-git.yaml` | `kargo.akuity.io/cred-type: git` | `repoURL`, `githubAppID`, `githubAppInstallationID`, `githubAppPrivateKey` | pushing the fingerprint to the configs repo |
| `<project>-registry.yaml` | `kargo.akuity.io/cred-type: image` | `repoURL`, `username`, `password` | reading tags from a private registry |

For a public registry, leave the second one out and remove its line from `credentials/kustomization.yaml`.

Never commit a plain `Secret`.

## The parent file

The root Argo repo holds one small file per project. It is the switch that turns the project on:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: my-app-apps
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://github.com/<owner>/my-app-configs.git
    targetRevision: main
    path: apps/applications/my-app
    directory:
      recurse: true
      include: '*.yaml'
  destination:
    server: https://kubernetes.default.svc
    namespace: argocd
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

## Production only, with feature flags

One deployment, and no staging to try things in. Two separate switches replace it:

- **A release puts code in production.** It follows the five rules, unchanged.
- **A flag decides who sees it.** Turning a flag on or off is a setting inside the app. It needs no release, no commit and no Kargo.

Nothing changes in `delivery.yaml`, the templates or `check`. The flags live in the app.

**What the app needs**

1. **A list of flags in the code**, each with an id, a name and one sentence on what it does. An id that is not in the list is refused.
2. **One audience per flag, stored in the app's database**, so a change takes effect without a release:

   | Audience | Who sees the feature |
   |---|---|
   | `off` | nobody; the default for a new flag, and when no setting exists |
   | `development` | only your own test account or workspace, in production |
   | `beta` | chosen users who also opted in |
   | `stable` | everyone |

3. **The check on the server.** Hiding a button is not enough: the API behind it must refuse too.
4. **One place to change audiences**, open only to the owner.

`development` is what replaces staging: you try the real feature, on the real system, where only you can see it.

**The life of a feature**

1. Merge it in small pieces with the flag `off`. Releases keep flowing.
2. Set `development` and try it in production.
3. Set `beta`, then `stable`.
4. Delete the flag and the old code path in a later release. A flag left behind is a branch nobody tests.

If something goes wrong, set the flag to `off`. That is faster than a rollback and touches nothing else.

**What a flag cannot protect**

These reach everyone the moment the release does, so they need the care staging used to give:

| Change | What to do instead |
|---|---|
| Database migrations | Make each one work with the previous version too: add first, release, remove in a later release. Otherwise a rollback breaks the app. |
| Dependencies, startup code, configuration | Have CI start the real image against a real database, and open a page, before it is tagged. Give the app a readiness check so a broken release never takes traffic. |
| New required settings | Add the setting to the configs repo first, then release the code that needs it. |

**Test both sides.** CI runs the checks for a flagged feature with the flag off and on.

**Before you rely on this**, have a backup you have restored at least once, and do one practice rollback in Kargo. If the app needs a check that only a second environment can give, such as a risky data migration, use staging for that project.

**Prompt for your agent**

```text
This project releases straight to production and has no staging. Follow
"Production only, with feature flags" in
https://github.com/Yis-company/delivery-standard

App repo: <path or URL>

Change nothing yet. Report: whether the app already has feature flags and
which of the four needs they miss; whether CI starts the real image against a
real database before release; and whether the last three migrations would
still work with the version before them. Then propose the smallest change that
closes the gaps. Use the app's own database; do not add a flag service.
```

## Day to day

- **Release:** merge the Version PR. Nothing else.
- **Turn a feature off:** set its flag to `off` in the app. Try this before a rollback.
- **Roll back:** in Kargo, promote the earlier release to production. This restores the image, not the database.
- **Attend a risky release:** set `autoPromotionEnabled: false` in `kargo/resources/project-config.yaml` first, promote by hand in Kargo, then set it back. `check` reports the gap while it is off, on purpose.
- **Recommended:** require the workflow's checks to pass before merging to main. Rule 3 protects production either way, but a red merge leaves main broken until someone fixes it.

## Reference

### What a project looks like

Two repos: the **app repo** (source code) and the **configs repo** (what runs in the cluster).

The configs repo has a three-line file at its root, so people and tools know what they are looking at:

```yaml
# delivery.yaml
standard: 1
project: my-app
image: registry.example.com/my-app/web
```

Everything else follows from those two names:

```
delivery.yaml
apps/applications/my-app/        Argo: what to sync, and from where
  project.yaml                     permissions for the app
  web.yaml                         the app itself (named after the image)
  kargo-appproject.yaml            permissions for the Kargo files
  my-app-kargo-project.yaml        ┐
  my-app-kargo-resources.yaml      ├ one Argo Application per Kargo folder below
  my-app-kargo-credentials.yaml    ┘
configs/my-app/kargo/
  project/                       Kargo project "my-app-delivery"
  resources/                     what to watch, the production stage, the promotion steps
  credentials/                   sealed secrets Kargo needs
configs/my-app/kustomize/
  base/                          your manifests
  overlays/production/           the only environment
```

### Commands

Needs Node 22 or newer. Run from the repo you are working on:

```sh
npx --yes github:Yis-company/delivery-standard#v1 check
npx --yes github:Yis-company/delivery-standard#v1 init configs --project my-app --image registry.example.com/my-app/web
npx --yes github:Yis-company/delivery-standard#v1 init app     --project my-app --image registry.example.com/my-app/web
```

- **`check`** reads a configs repo and prints one line per gap against the rules. It exits 1 if there are any. It reads files only: no network, no cluster.
- **`init`** writes the starting files. It reads the repo's address from the Git remote `origin`; in a folder without one, add `--repo https://github.com/<owner>/<repo>.git` (the configs repo for `init configs`, the app repo for `init app`). It never changes a file that already exists, so it is safe to run again, and safe to run in a repo that already has some of the files.

## Optional parts

- [Run a database migration on every release](templates/optional/migration-job.md)

## Not covered yet

Each of these will get its own section once it has been worked out on a real project:

- Staging before production.
- Retiring a staging environment that already exists.
- Dev environments that deploy every commit without a release, and a preview per pull request.
- More than one image, or more than one app in a repo.
- Projects that build a separate image for each environment, with or without Argo. The move to this standard will be written as phases, each useful by itself: report gaps only → build once and reuse the image everywhere → pin by fingerprint → let Kargo write the pin → add Argo where it is missing.

## Working on this repo

`npm test` runs the checks. Templates live in `templates/`; in file names and contents, `__PROJECT__`, `__IMAGE__`, `__REPO__`, `__APP__`, `__REGISTRY__` and `__SLUG__` are filled in by `init`.

When reviewing a staging gate, trace one failed release. Name who can still promote it, cite the permission, and state whether the owner accepts that exception.
