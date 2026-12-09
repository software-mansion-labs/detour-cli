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

2. Merge it. The [Release](.github/workflows/release.yml) workflow lints, tests and stages the version on npm through trusted publishing. It then pushes the `v0.6.2` tag and creates the GitHub release as a prerelease.
3. A package maintainer approves the staged version with 2FA: open the package on npmjs.com and go to Staged Packages, or run `npm stage approve <stage-id>` (`npm stage list @swmansion/detour-cli` shows the id). The version is installable only after this step.
4. Start the workflow once more to mark the GitHub release as the latest one. npm sends no signal on approval, so this step is manual:

   ```sh
   gh workflow run release.yml
   ```

Only stable `X.Y.Z` versions are supported. Don't put `[skip ci]` in the merge commit title, as it stops the workflow from starting.

If a run fails, re-run it or start it from `main`: it only does what is still missing. To drop a staged version, reject it on npm, delete the tag and the GitHub release, and release the next patch.
