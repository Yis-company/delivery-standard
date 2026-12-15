# Delivery standard

One way to release an app to Kubernetes, written down once so every project does it the same way.

This is **standard 1**. It covers one shape: **a project that releases straight to production**, with no staging or dev environment. Other shapes are listed under [Not covered yet](#not-covered-yet).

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

## What a project looks like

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

## Commands

Needs Node 22 or newer. Run from the repo you are working on:

```sh
npx --yes github:Yis-company/delivery-standard#v1 check
npx --yes github:Yis-company/delivery-standard#v1 init configs --project my-app --image registry.example.com/my-app/web
npx --yes github:Yis-company/delivery-standard#v1 init app     --project my-app --image registry.example.com/my-app/web
```

- **`check`** reads a configs repo and prints one line per gap against the rules. It exits 1 if there are any. It reads files only: no network, no cluster.
- **`init`** writes the starting files. It reads the repo's address from the Git remote `origin`; in a folder without one, add `--repo https://github.com/<owner>/<repo>.git` (the configs repo for `init configs`, the app repo for `init app`). It never changes a file that already exists, so it is safe to run again, and safe to run in a repo that already has some of the files.

## Which playbook?

| Your situation | Playbook |
|---|---|
| Nothing is deployed yet | [New project](#new-project) |
| It is deployed, but the configs repo has no `delivery.yaml` | [Convert an existing project](#convert-an-existing-project) |
| `delivery.yaml` has an older `standard:` number | [Update](#update) |

### New project

The templates assume this organisation's setup: GitHub Actions runners labelled `arc-ci` and `arc-ci-docker`, Bun with a committed lockfile, a `Dockerfile` at the root of the app repo, and a private registry. Change those lines if yours differ.

In the **app repo**:

1. Run `init app`. It writes `.github/workflows/release.yaml` and `.changeset/config.json`.
2. In `package.json`, set `"private": true` and `"version": "0.0.0"`, and add `@changesets/cli` and `@changesets/changelog-github` as dev dependencies.
3. In the workflow, replace `bun run test` with your project's checks. Keep the rest.
4. Add four repository secrets: `HARBOR_USERNAME` and `HARBOR_PASSWORD` (may push to the registry), `APP_ID` and `APP_PRIVATE_KEY` (a GitHub App that may open pull requests, so the Version PR runs CI).
5. Merge a pull request with a changeset, then merge the Version PR it opens. The registry now holds your first `vX.Y.Z` image.

In the **configs repo**:

6. Run `init configs`.
7. Add the [credentials](#credentials). This needs cluster access. Without it, stop here and hand over: `check` and the `credentials` folder both fail until the Git credential exists, and that is the only gap `init` leaves.
8. Shape `configs/<project>/kustomize/base/` to your app: port, health checks, limits, ingress, and a pull secret if the registry is private. If more than one file runs the released image, add a `yaml-update` step for each in `kargo/resources/promotion-task.yaml`. List every kind you use in `apps/applications/<project>/project.yaml`.
9. Run `check` until it prints no gaps. Merge.
10. In your root Argo repo, add one Application that points at `apps/applications/<project>` (see [the parent file](#the-parent-file)). Within about a minute Kargo finds the release and deploys it. Until then the pod cannot start, because its image line is a placeholder.
11. Done when the configs repo has a commit from Kargo named `Release <project> vX.Y.Z`, and the Argo app is synced and healthy.

### Convert an existing project

Go one step at a time. The project keeps deploying the old way until the last step.

1. Add `delivery.yaml`. Run `check` and read the gaps. Nothing has changed yet.
2. Move files into the standard layout if they are elsewhere. Render the manifests before and after, and confirm the output is identical.
3. Run `init configs`. It adds only the files that are missing. Add the [credentials](#credentials).
4. In the app repo, make the workflow follow rules 1 to 3. `init app` writes a reference copy if there is no `release.yaml` yet.
5. **Switch who writes the image line.** Remove the step in CI (or the habit) that edits the configs repo, and let Kargo do it. Do this in one change, so two writers never fight.
6. Run `check` until it prints no gaps, and add it to CI (`init configs` writes `.github/workflows/delivery-check.yaml`).

### Update

Run `check`. Each line names a file and what it should say. Fix them, then raise `standard:` in `delivery.yaml`.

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

## Day to day

- **Release:** merge the Version PR. Nothing else.
- **Roll back:** in Kargo, promote the earlier release to production. This restores the image, not the database.
- **Attend a risky release:** set `autoPromotionEnabled: false` in `kargo/resources/project-config.yaml` first, promote by hand in Kargo, then set it back. `check` reports the gap while it is off, on purpose.
- **Recommended:** require the workflow's checks to pass before merging to main. Rule 3 protects production either way, but a red merge leaves main broken until someone fixes it.

## Optional parts

- [Run a database migration on every release](templates/optional/migration-job.md)

## Not covered yet

Each of these will get its own section once it has been worked out on a real project:

- Staging before production.
- Dev environments that deploy every commit without a release, and a preview per pull request.
- More than one image, or more than one app in a repo.
- Projects that build a separate image for each environment, with or without Argo. The move to this standard will be written as phases, each useful by itself: report gaps only → build once and reuse the image everywhere → pin by fingerprint → let Kargo write the pin → add Argo where it is missing.

## Working on this repo

`npm test` runs the checks. Templates live in `templates/`; in file names and contents, `__PROJECT__`, `__IMAGE__`, `__REPO__`, `__APP__`, `__REGISTRY__` and `__SLUG__` are filled in by `init`.
