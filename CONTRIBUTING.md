# Contributing

## Releasing

A release starts with a version bump merged into `main`. Nothing is published or tagged from your machine.

1. Open a pull request with the bump:

   ```sh
   git switch -c release/0.6.2 origin/main
   npm pkg set version=0.6.2
   git commit -am "chore: release 0.6.2"
   gh pr create --fill
   ```

2. Merge it. The [Release](.github/workflows/release.yml) workflow lints, tests and publishes the version on npm through trusted publishing. It then pushes the `v0.6.2` tag and creates the GitHub release.

Only stable `X.Y.Z` versions are supported. Don't put `[skip ci]` in the merge commit title, as it stops the workflow from starting.

If a run fails, re-run it or start it from `main`: it only does what is still missing. A published version can't be replaced: to withdraw one, deprecate it with `npm deprecate` and release the next patch.

Publishing needs the npm trusted publisher for `release.yml` to allow `npm publish`. A package maintainer can check it with `npm trust list @swmansion/detour-cli`.
