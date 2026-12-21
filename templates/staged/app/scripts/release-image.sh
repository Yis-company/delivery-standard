set -euo pipefail

digest() {
  docker buildx imagetools inspect "$1" --format '{{json .Manifest.Digest}}' | tr -d '"'
}

candidate="$(digest "$IMAGE:candidate-$HEAD_SHA")"
if [[ ! "$candidate" =~ ^sha256:[a-f0-9]{64}$ || "$candidate" != "$STAGING_DIGEST" ]]; then
  echo 'Staging does not match the Version PR. Check the promotion before retrying.' >&2
  exit 1
fi

tag="v$VERSION"
release="$IMAGE:$tag"
if git rev-parse --verify --quiet "refs/tags/$tag" >/dev/null; then
  [[ "$(git rev-parse "refs/tags/$tag^{commit}")" == "$GITHUB_SHA" ]]
fi
if existing="$(digest "$release" 2>&1)"; then
  [[ "$existing" == "$candidate" ]] || { echo "Conflicting image for $tag" >&2; exit 1; }
else
  # Only an absent tag permits a write. Fail closed on registry errors.
  grep -Ei 'manifest unknown|: not found|404 Not Found' <<< "$existing" || { echo "$existing" >&2; exit 1; }
  docker buildx imagetools create --prefer-index=false -t "$IMAGE:release-check" "$IMAGE@$candidate"
  [[ "$(digest "$IMAGE:release-check")" == "$candidate" ]]
  docker buildx imagetools create --prefer-index=false -t "$release" "$IMAGE@$candidate"
  [[ "$(digest "$release")" == "$candidate" ]]
fi
gh release view "$tag" >/dev/null 2>&1 ||
  gh release create "$tag" --target "$GITHUB_SHA" --title "$tag" --generate-notes
