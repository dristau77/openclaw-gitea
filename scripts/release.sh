#!/bin/sh
# Make a git-installable release: build, test, and tag v<version> on a commit that
# includes dist/. OpenClaw installs plugin dependencies with lifecycle scripts off,
# so it never builds a plugin; the tag must carry the built code.
#
#   scripts/release.sh           # then: git push origin v<version>
#
# The tag's commit sits beside the branch (detached); the branch itself never
# tracks dist/.
set -eu
cd "$(dirname "$0")/.."

if [ -n "$(git status --porcelain)" ]; then
  echo "Commit or stash your changes first." >&2
  exit 1
fi
version=$(node -p "require('./package.json').version")
tag="v$version"
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  echo "Tag $tag already exists. Bump the version first." >&2
  exit 1
fi
source_commit=$(git rev-parse --short HEAD)
branch=$(git rev-parse --abbrev-ref HEAD)

npm run build
npx vitest run

git checkout -q --detach
git add -f dist
git commit -q -m "Release $tag (built from $source_commit)"
git tag -a "$tag" -m "openclaw-gitea $tag"
git checkout -q "$branch"

echo "Tagged $tag. Publish it with: git push origin $tag"
echo "Install with: openclaw plugins install git:github.com/dristau77/openclaw-gitea@$tag --accept-capabilities"
