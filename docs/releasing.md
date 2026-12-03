# Releasing Pi Factorio

Factorio ships as one npm package. Pi loads `src/index.ts` through the `pi.extensions` manifest; there is no bundling step. The Node.js baseline is 22.19 or later. The clean tarball check uses Pi 1.6.1, and the extension has also been tested interactively on Pi 1.7.0. Native terminal UI is required for the workflow picker, editor, and run panel, not for launching workflows by tool call. Automatic journal lock recovery after a hard kill is verified on Linux with util-linux `flock` and a local filesystem that supports locking and hard links; see the [workflow guide](../src/features/workflow/README.md#inspect-and-recover-a-run) for the fallback.

## Prepare without publishing

1. Confirm the public npm name/scope and publishing account. `pi-factorio` is the current proposal; an npm `404` is not proof you can claim it. Confirm the distribution license and add its text if applicable. `UNLICENSED` is a placeholder, not an open-source license. Confirm the source repository before adding repository or issue-tracker links.
2. Match `package.json`, the lockfile, and the top version heading in `CHANGELOG.md`.
3. From the project root, run:

   ```sh
   npm ci
   npm run check
   npm test
   npm audit --omit=dev
   npm run check:package
   ```

   `check:package` uses the Pi CLI pinned in development dependencies. It packs the actual artifact, checks its file list, installs the tarball and runtime dependencies into a temporary directory (with npm’s peer installation disabled, as in Pi-managed npm installs), and checks extension and skill discovery and runs `/factorio-status` using a fresh, offline Pi configuration. It does not alter your normal Pi settings. npm may need the network for dependencies. Set `npm_config_offline=true` to rely on an already populated cache.
4. Create and inspect the candidate you intend to release. Keep it outside the source directory:

   ```sh
   release_dir="$(mktemp -d)"
   npm pack --pack-destination "$release_dir"
   tar -tzf "$release_dir/pi-factorio-0.1.0.tgz"
   ```

   Adjust the filename to match npm’s output if you change the name or version. Confirm the tarball contains only the package manifest, README, changelog, source, skills and docs, plus the agreed license if applicable. Do not ship tests, prototypes, plans, session data, or credentials.

## Publish only after approval

Pushing to GitHub does not publish to npm. After the owner has approved public distribution, ensure the publishing account has 2FA enabled. Sign in with `npm login --registry=https://registry.npmjs.org/` if needed and verify the account with `npm whoami --registry=https://registry.npmjs.org/`. From the source checkout, repeat the checks above and use the reviewed tarball, not a different build:

```sh
npm publish "$release_dir/pi-factorio-0.1.0.tgz" --access public --registry=https://registry.npmjs.org/
```

Publishing a tarball does not run the checkout’s `prepublishOnly` hook; do not skip the explicit check and test commands above. Use npm’s 2FA prompt when required. An npm name/version cannot be republished, even after removal. See [npm’s publishing guide](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages/) and [Pi’s package documentation](https://docs.pi.dev/latest/packages).

After publication, test the registry install in a disposable Pi configuration. Substitute the published name and version if they differ:

```sh
(
  set -e
  smoke_dir="$(mktemp -d)"
  trap 'rm -rf "$smoke_dir"' EXIT
  cd "$smoke_dir"
  export PI_CODING_AGENT_DIR="$smoke_dir/config"
  pi install npm:pi-factorio@0.1.0
  pi --no-session
)
```

Run `/factorio-status`, then quit Pi. The normal user install is `pi install npm:pi-factorio`.
