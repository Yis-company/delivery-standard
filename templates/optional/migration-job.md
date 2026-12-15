# Optional: run a database migration on every release

Use this only if the app needs a migration before the new image starts.

A Kubernetes Job cannot be edited after it is created, so each release needs a
Job with a new name. The promotion task builds that Job from a template file:

1. Keep the Job you want in `configs/<project>/templates/migration-release.yaml`.
   List `kustomize/base/migration-release.yaml` in the base `kustomization.yaml`.
2. Give the Job an earlier sync wave than the app, and the annotation
   `argocd.argoproj.io/sync-options: Prune=false,Delete=false`, so Argo runs it
   first and keeps it as a record.
<!-- {% raw %} -->

3. Add these steps to `promotion-task.yaml`, before `git-commit`:

```yaml
  - uses: copy
    config:
      inPath: ./main/configs/<project>/templates/migration-release.yaml
      outPath: ${{ vars.base }}/migration-release.yaml
  - uses: yaml-update
    config:
      path: ${{ vars.base }}/migration-release.yaml
      updates:
      - key: metadata.name
        value: ${{ "<project>-migrate-" + replace(imageFrom(vars.image).Tag, ".", "-") }}
      - key: spec.template.spec.containers.0.image
        value: ${{ vars.image + "@" + imageFrom(vars.image).Digest }}
```

<!-- {% endraw %} -->

Job names may be at most 63 characters. If you change the Job template without
a new release, add a revision suffix to the name so the old Job is not reused.

Rolling back promotes an older image. It does not undo the migration.
