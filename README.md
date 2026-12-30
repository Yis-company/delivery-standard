# Delivery standard

One way to release an app to Kubernetes, written down once so every project does it the same way.

This is **standard 1**. Choose **straight to production** (the default) or [staging before production](#staging-before-production) for a single image, or [release multiple images together](#release-multiple-images-together). Other shapes are listed under [Not covered yet](#not-covered-yet).

It uses [Changesets](https://github.com/changesets/changesets) to decide versions, [Kargo](https://kargo.io) to move a release into the configs repo, and [Argo CD](https://argo-cd.readthedocs.io) to apply it to the cluster.

## Straight to production

```
pull request ──► main ──► Version PR merged ──► image tagged vX.Y.Z ──► Kargo ──► configs repo ──► Argo ──► cluster
 needs a          tests run,                     the tested image,       writes the image's         syncs
 changeset        image built once               no rebuild              fingerprint
```

### The rules for straight to production

1. **Every pull request carries a changeset**, or CI fails.
2. **Every push to main runs the tests and builds one image**, tagged with the commit id.
3. **Merging the Version PR releases.** The same workflow creates the GitHub release and adds the tag `vX.Y.Z` to the image it has just tested. It never rebuilds, and it fails unless both tags point at the same image.
4. **Kargo watches `vX.Y.Z` tags only**, promotes each new one to production by itself, and writes the image's fingerprint (`@sha256:...`) into the configs repo. Nothing else writes that line: not CI, not a person.
5. **Argo syncs** the configs repo to the cluster.

So an untested commit can never be released, CI holds no Kargo or cluster credentials, and a release costs one build, one commit to the configs repo and one sync.

## Staging before production

```
Version PR opens or changes → tests → build one candidate → Kargo → staging
You check staging and merge → verify the candidate → tag that image → Kargo → production
```

One build per Version PR update, zero at merge. Each promotion writes one config commit. The pilot shipped two consecutive releases with matching staging and production digests. Both production config commits landed within five minutes of the GitHub release. Allow time for Argo to sync afterwards.

### Set up staging

**Agent.** Use the [new project](#new-project) prerequisites and credentials. Start with one private root package at version 0.0.0. Run the first command in the app repo and the other two in the configs repo. The example assumes HTTPS Git remotes, the same GitHub owner and a configs repo named after the app with a `-configs` suffix. Otherwise pass `--app-repo https://github.com/owner/app.git` to `init configs` for the correct source URL.

```sh
npx --yes github:Yis-company/delivery-standard#main init app --project my-app --image registry.example.com/my-app/web --stages staging,production
npx --yes github:Yis-company/delivery-standard#main init configs --project my-app --image registry.example.com/my-app/web --stages staging,production
npx --yes github:Yis-company/delivery-standard#main check
```

The staged templates are on `main`. Pin a reviewed commit in CI for reproducible checks. The original `v1` tag only knows production. Omitting `stages` in `delivery.yaml` preserves that default. The staged variant adds `stages: [staging, production]`.

1. **Agent.** Fit the tests and workload as for production. Give staging its own secrets, data and ingress. Render both overlays with `kubectl kustomize`. Confirm separate namespaces and one image digest per overlay. The shared base is a placeholder. Kargo updates only the selected overlay.
2. **You.** Set the app repository variable `CONFIGS_REPO` to the configs repo name without the owner. Install the GitHub App there with read access to contents. For a private app repo, also seal a read-only Git credential for Kargo to watch its Version PR branch and list it in the credentials kustomization. Protect the branch so only the release bot can update it. Require the tests and changeset check. Use immutable candidate and version tags and allow the scratch tag `release-check` to change.
3. **You.** Enable the parent after checking for existing candidate and version tags. Automatic promotion can select an existing release immediately. A fresh install has placeholder images until each first promotion. Confirm that Kargo can run independently of workload health. Merge a real changeset, wait for the candidate and verify staging in Argo before merging the Version PR **with a merge commit**. Squashing and rebasing cannot prove the two parents.
4. **Agent.** Confirm the production digest equals the reviewed staging digest, both Argo apps are healthy and staging did not move during promotion. The check command reads files only. It cannot prove live health, registry permissions or who can promote manually.

### Convert a production-only project

```text
Generate staged examples in two empty directories with the real repo URLs.
Compare them with my app and configs. Preserve production names, secrets,
health checks and the live digest. Show both rendered overlays and propose
separate changes for the config, app workflow and automation. Do not merge,
sync, change credentials or start a release.
```

**Agent.** Use the generated files as a diff. Rerunning init keeps existing files. Move the current production pin into its overlay before changing the promotion task. Keep the existing production Application and namespace. Verify identical rendered production output. Prepare the staging Application, candidate feed, per-stage tasks and the new workflow together with its scripts.

**You.** Freeze releases with no Version PR or promotion in flight. Record both pins. Disable automatic promotions, sync the config change, replace the old publisher, then enable both policies. Verify no unintended deployment. Keep old credentials until one real release succeeds. To undo, disable automation first, restore the previous workflow and config, then verify the saved digests before resuming.

### When a release stops

CI requires an unchanged two-parent merge, no waiting changesets, a candidate digest matching the staging overlay and an unused version tag or an identical digest. A merge and revert also counts as a change. If staging lags, retry the same workflow once it catches up. For a changed base, add a changeset and review the next Version PR. Never overwrite a conflicting tag. A retry after tagging can finish the GitHub release without retagging.

For example, a stale Version PR fails before the production tag is written. Someone with permission to create Kargo Promotions can still promote existing freight. Check the project's role bindings and record whether the owner accepts that exception. A later config commit may make Kargo report a revision mismatch. Keep the exact revision wait and compare Argo health and the running digest before deciding to roll back.

## Release multiple images together

Use this for two or more services in one workspace, one registry and one fixed Changesets group. Each Version PR builds each service once. Kargo writes all the image digests in one commit per environment. Kubernetes may roll out the pods at different times, so keep old and new services compatible.

### Generate both repositories

**Agent.** Copy [the example manifest](examples/release.yaml) to `release.yaml` at the app root. The API package supplies the version. Web and contracts share it, even though contracts has no image. Set the actual package names, paths, unique service names and untagged image repositories. Docker builds use the app root as context. Add `yaml` version 2 as a dev dependency alongside the [Changesets dependencies](#new-project). Commit the lockfile. Start all packages at the same stable version.

From the parent of the two checkouts, run these commands with reviewed GitHub HTTPS remotes. Replace the sample repository names and pin the standard to a reviewed commit when adopting it.

```sh
npx --yes github:Yis-company/delivery-standard#main init app --project demo --manifest demo/release.yaml --stages staging,production demo
npx --yes github:Yis-company/delivery-standard#main init configs --project demo --manifest demo/release.yaml --stages staging,production --app-repo https://github.com/example/demo.git demo-configs
npx --yes github:Yis-company/delivery-standard#main check demo-configs
```

Both generators read the same manifest. The app workflow validates Dockerfiles and workspace versions. The configs repo keeps `standard: 1` and an `images` list in place of `image`. Its offline checker expects the generated Kargo expressions, one digest per image per overlay and workloads that reference them. It cannot verify live digests or decrypted credentials.

**Existing projects.** Generate into empty folders with explicit `--repo` URLs. Compare the files before applying changes because init preserves existing files. Keep production resource names, pins, migrations, secrets and health checks. Adjust each Service and Deployment, render both overlays with `kubectl kustomize` and compare every running image. Follow the [cutover and undo steps](#convert-a-production-only-project). Reconcile both repos whenever services change.

**You.** Follow [staging setup](#set-up-staging), including the private source credential and branch protections. For each private image seal a separate read credential named `<project>-registry-<service>` with that exact image as `repoURL`. Remove public image entries from the credentials kustomization. Require immutable candidate and version tags in each repository. Only the scratch tag `release-check` needs replacement.

### Verify and recover

1. After tests, up to four builds run together. Retry just the failed jobs. Kargo waits for every revision to match the Version PR head. Before merging, check the exact config commit in Argo, both sync and health, and every running digest against the reviewed builds.
2. Merge with a merge commit. The main workflow checks the version increase, unchanged history, remaining changesets, staging pins and existing tags. It copies by digest without rebuilding. Kargo can promote as soon as all version tags match, before GitHub release creation finishes. Verify the production revision and digests.
3. For an interrupted release, rerun the original job. It skips matching tags. If staging moved with tags missing, stop and review a new version. Never overwrite partial tags. If every immutable tag matches, the retry can complete the single GitHub release even after staging moves. Conflicts and registry lookup failures stop publication. Roll back by promoting the previous complete set in Kargo. Database recovery is separate.

A failed staging check prevents CI from adding tags. A registry writer could still add missing tags, and anyone allowed to create Kargo Promotions could promote existing freight. During adoption, record the identities, registry grants and Kargo role bindings, then obtain the owner's decision on each exception. Assume no bypass is approved.

**Agent prompt**

```text
Compare our app and configs with the multi-image example. List the shared
version group, image names, Dockerfiles and manual promotion permissions.
Generate a scratch comparison and show rendered changes for both environments.
Flag conflicting pins or credentials. Do not merge, publish, sync or edit secrets.
```

## Dev and PR previews without releases

Choose either option or both. Omitting both leaves the release setup unchanged. These options work alongside production-only, staged and grouped releases. They have separate workflows and image repositories. They never add a release stage or create a release. Existing PR tests and changeset requirements still apply.

| Add to both init commands | What happens |
|---|---|
| `--dev-branch develop` | Each tested push to the protected branch updates a shared dev environment. |
| `--dev-branch develop --dev-name pre-dev` | Give that same environment a project-specific name. |
| `--previews` | Request an isolated environment by adding the `preview` label to a same-repo PR. Forks and Version PRs are excluded. |

### Generate and compare

**Agent.** Use HTTPS GitHub remotes. From the parent of both checkouts, generate into **empty scratch folders** first. The example uses one image. For grouped releases replace `--image registry.example.com/demo/web` with `--manifest demo/release.yaml --stages staging,production`. Pin a reviewed commit in CI once adopted.

```sh
npx --yes github:Yis-company/delivery-standard#main init app --project demo --image registry.example.com/demo/web --repo https://github.com/example/demo.git --dev-branch develop --previews scratch/app
npx --yes github:Yis-company/delivery-standard#main init configs --project demo --image registry.example.com/demo/web --repo https://github.com/example/demo-configs.git --app-repo https://github.com/example/demo.git --dev-branch develop --previews scratch/configs
npx --yes github:Yis-company/delivery-standard#main check scratch/configs
```

For an existing project, review the diff including `delivery.yaml`, Kargo resources, credentials, policies and the checker version. Init preserves existing files. Copy only the reviewed additions and merge shared-file changes by hand. Keep the release workflows, applications and live pins intact. Optional resources use the generated policy as the checker's baseline. Tune the new workloads for ports, startup and synthetic data. Render dev, two distinct preview namespaces and all release overlays. Compare release output before and after.

```text
Generate dev and preview examples in scratch for these two repositories.
Show the triggers, affected permissions, rendered workloads, and cleanup tests.
Flag missing prerequisites and confirm the release paths are identical.
Do not merge, provision access, publish images or deploy.
```

### Operator prerequisites

**You.** Set these up before enabling either path. Offline checks cannot verify permissions, image immutability or cluster policy enforcement.

- Protect the dev branch. Use separate GitHub environments named `dev` and `preview`. Restrict dev to its configured branch and preview to the trusted default branch. For preview require maintainer review on each publisher run and prevent self-approval. Verify the PR and full commit before approving. Restrict label management to trusted collaborators. A label alone is not proof of approval.
- Set environment secrets `BUILD_USERNAME` and `BUILD_PASSWORD` for the relevant image suffix only, `-dev` or `-preview`, with no release access. Enforce immutable tags. Provide read-only pulls to workloads through the cluster's namespace provisioning policy. Configure retention for superseded builds and closed PRs while keeping active digests. The generated examples expect GitHub-hosted Ubuntu runners, Bun, a root build context and one common registry.
- For dev grant Kargo read access to the app repo, write access to the configs repo and read access to each private dev image. Seal `<project>-dev-<service>.yaml` entries as in [Credentials](#credentials). The single service is `app`. Remove unused public credential references. Preserve the workflow identity and run counter. Renaming or recreating a workflow requires checking the highest existing dev tag before resuming.
- For previews allow the parent to manage the ApplicationSet and its AppProject. In Argo's namespace provide `<project>-preview-reader` with key `token` for read-only PR polling. Reserve the project's PR namespaces exclusively for this controller. Enforce restricted pods, quotas and NetworkPolicy. The default policy permits only same-namespace traffic, including no external DNS. Supply narrowly scoped DNS access through cluster policy if needed. No public ingress, real data or production credentials. Use authenticated port forwarding for review.

### What to verify

**Dev.** At most four images build at a time. Retry failed jobs in the original run. A matching immutable revision is reused. Kargo polls every five minutes and selects the greatest zero-padded run number per image. All commit suffixes must match the branch tip. A second checkout checks the tip before pushing one config commit. A stale promotion fails without pushing. Check the newest run and Argo's exact revision before intervening. A branch push during the final Git write may briefly leave dev behind until the next promotion.

**Preview.** Builds use isolated runners with read-only checkout. The default-branch workflow checks the complete artifact list, requires approval, checks the live PR and publishes OCI archives without executing them. It checks again before adding the readiness label. Missing PR associations or mismatched revisions stop publication. The readiness label is `r`, the PR number (up to eight digits), a hyphen and the full commit ID. Reserve this format for automation. Never add it manually.

Argo polls every minute. A missing or stale label yields zero Applications. A ready replacement may update directly. Confirm the Application's `preview.commit` annotation, image tags and health. Closing or removing `preview` removes the Application and its owned namespace. If deletion stalls inspect finalizers and namespace events. Allow retries during recreation. Before rollout, rehearse two concurrent PRs, a failed build, a new head, unlabelling, closing and actual namespace removal on an isolated pilot. The [offline generator proof](proof/README.md) checks selection only.

## Start here

Pick the line that matches your project. Each path below has the steps in order, marked with who does them, and a prompt you can paste into a coding agent to do the file work for you.

| Your situation | Go to |
|---|---|
| Dev or temporary PR environments | [Dev and previews](#dev-and-pr-previews-without-releases) |
| Several services ship under one version | [Release multiple images together](#release-multiple-images-together) |
| You want to test the Version PR on staging | [Staging before production](#staging-before-production) |
| Nothing is deployed yet | [New project](#new-project) |
| It is deployed, but the configs repo has no `delivery.yaml` | [Convert an existing project](#convert-an-existing-project) |
| `delivery.yaml` has an older `standard:` number | [Update](#update) |
| You only want to know where a project stands | [Just check](#just-check) |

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
10. **You.** In your root Argo repo, add one Application that points at `apps/applications/<project>` (see [the parent file](#the-parent-file)). This switches the project on. Kargo looks for the release on its next poll. The cluster can impose a five-minute minimum. Until then the pod cannot start, because its image line is a placeholder.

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

## Day to day

- **Release:** merge the Version PR. Nothing else.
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

Needs Node 26 or newer. Run from the repo you are working on:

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

- Independent releases for apps sharing a repo.
- Projects that build a separate image for each environment, with or without Argo. The move to this standard will be written as phases, each useful by itself: report gaps only → build once and reuse the image everywhere → pin by fingerprint → let Kargo write the pin → add Argo where it is missing.

## Working on this repo

`npm test` runs the checks with Git, Bash and jq on PATH. Templates live in `templates/`; in file names and contents, `__PROJECT__`, `__IMAGE__`, `__REPO__`, `__APP__`, `__REGISTRY__` and `__SLUG__` are filled in by `init`.

When reviewing a staging gate, trace one failed release. Name who can still promote it, cite the permission, and state whether the owner accepts that exception.

When reviewing a change to who writes the image line or applies it to the cluster, trace one environment through each step and its undo. Name both owners at each step. Flag any step where the old owner is not stopped first, ownership is unknown, or undo could delete workloads.
