set -euo pipefail
[[ "$#" == 2 && "$1" == "$(git rev-parse HEAD)" && "$2" == v* ]]
[[ -z "$(git status --porcelain)" ]]
git fetch --no-tags origin main
git merge-base --is-ancestor "$1" FETCH_HEAD
deno task jsr:versions "$2"
deno task release:pass "$1"
git push origin "$1:refs/tags/$2"
