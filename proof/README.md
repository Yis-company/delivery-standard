# Verify preview readiness offline

Use a disposable source checkout of Argo CD v3.6.7 with its Go dependencies already cached. Generate configs with `--previews`. From the standard repository set `ARGO` to the absolute checkout path and `APPSET` to the absolute path of the generated `optional-preview.yaml`.

```sh
cp proof/preview_test.go "$ARGO/applicationset/generators/delivery_test.go"
(cd "$ARGO" && GOPROXY=off APPSET="$APPSET" go test ./applicationset/generators -run '^TestDeliveryPreview$' -count=1 -v)
```

The test replaces the GitHub service with two synthetic PRs. The real PR, List and Matrix generators must produce only the ready PR when the other label is absent, stale or copied from another PR. Both appear when both labels match. No Kubernetes or registry connection is required. Repeat before adopting a new Argo version.
