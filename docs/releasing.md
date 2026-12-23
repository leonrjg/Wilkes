# Building and publishing releases

The **Build** workflow is the single release entry point. A pushed version tag
runs release preparation, the reusable Test workflow, the desktop build matrix,
and native Docker builds for both architectures. Every checkout uses the same
resolved commit SHA. Docker, CI and local Cargo commands use the toolchain pinned
in `rust-toolchain.toml`. Rust builds enforce the committed lockfile; frontend
dependencies are installed with `npm ci`. The GitHub release is created only after these jobs succeed;
container publication requires successful desktop builds and container smoke tests,
except in a container-only release (below), which has no desktop builds.
The Docker workflow has no independent push or manual-publication trigger.

## Releasing only the container

A pushed `docker-vX.Y.Z` tag goes through the same **Build** workflow but publishes
only the container image: the test suite, version checks and container smoke tests
still have to pass, while the desktop builds and the GitHub release are skipped. The
container tags move as they do for `vX.Y.Z`, `latest` included.

A version belongs to one commit, so once `docker-vX.Y.Z` is published, the next
release of any kind takes a higher version: do not tag `vX.Y.Z` later.

To check the images first without publishing:

```sh
gh workflow run build.yml --ref <branch> -f docker_only=true
```

## Supported artifacts

| Platform | Architecture | Artifacts |
| --- | --- | --- |
| macOS | Apple Silicon (`aarch64`) | DMG |
| Windows | x86-64 | NSIS EXE, MSI, portable ZIP |
| Linux desktop | x86-64 | DEB, AppImage |
| Linux server | amd64 and arm64 | Multi-platform container image |

Intel macOS, ARM Windows, and ARM Linux desktop packages are not built by this
matrix. A successful build is not installation acceptance: install the candidate
packages on the supported operating systems before promoting the release.

## Signing configuration

Set the GitHub repository variable `RELEASE_SIGNING` explicitly to one of:

- `signed`: macOS uses Developer ID signing and notarization, and Windows uses
  Authenticode signing. Missing credentials or failed verification stop the build.
- `unsigned`: macOS uses an ad-hoc signature and Windows artifacts are unsigned.
  This mode is recorded in the GitHub release. These artifacts do not have a
  verified publisher and may require operating-system installation overrides.

No tag can publish while this variable is unset. A manual Build run defaults to
`unsigned` when the variable is unset and never publishes, even when run on a tag.
By default it validates and builds both the desktop packages and container images.

For a Windows packaging retry after a source fix, run the same **Build** workflow
with `windows_only=true` on the corrected branch. This uses the existing Windows
packaging steps and skips the test suite, macOS, Linux, and containers. It never
publishes and can run alongside a full build without cancelling it. Its artifacts
belong to the corrected commit; success is a packaging check, not full release
validation. A rerun of an old failed job always uses the old commit.

```sh
gh workflow run build.yml --ref <corrected-branch> -f windows_only=true
```

For `signed`, configure these repository secrets:

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | Base64-encoded Developer ID Application `.p12`, including the private key |
| `APPLE_CERTIFICATE_PASSWORD` | Password protecting that `.p12` |
| `APPLE_SIGNING_IDENTITY` | Full Developer ID Application signing identity |
| `APPLE_ID` | Apple account email used for notarization |
| `APPLE_PASSWORD` | Apple app-specific password for notarization |
| `APPLE_TEAM_ID` | Apple Developer team ID |
| `WINDOWS_CERTIFICATE` | Base64-encoded code-signing `.pfx`, including the private key |
| `WINDOWS_CERTIFICATE_PASSWORD` | Password protecting that `.pfx` |
| `WINDOWS_CERTIFICATE_THUMBPRINT` | Thumbprint of the imported signing certificate |

The macOS job imports its certificate into a temporary keychain, removes the
certificate file, and deletes the keychain after the build. It verifies the app's
signature, notarization ticket, and Gatekeeper assessment. The Windows job removes
the PFX file after import, signs the portable application's loose executables,
and checks the certificates on the installers and executables. Verify installation
of the real bundles separately; these checks do not launch the desktop UI.

See the [Tauri macOS signing instructions](https://v2.tauri.app/distribute/sign/macos/)
for certificate export and notarization requirements.

## Candidate and stable tags

Before tagging, update the Cargo workspace version, workspace entries in
`Cargo.lock`, `ui/package.json`, and both root versions in `ui/package-lock.json`.
A Tauri version override, if added, must agree too. Commit those changes before
creating the tag. Release preparation rejects mismatches.

Stable Windows MSI packages derive their numeric installer version from the
application version. For prereleases with a suffix such as `rc.1`, WiX needs an
explicit numeric `bundle.windows.wix.version` in a platform configuration such
as `crates/desktop/tauri.windows.conf.json`. The `1.0.0-rc.1` candidate used
`1.0.0.1`; that candidate override was removed for stable `1.0.0`. Remove or
update any such override during promotion. Test MSI upgrade behavior separately:
Windows Installer compares only the first three version fields.

Use `v1.0.0-rc.1` with package versions `1.0.0-rc.1` for a candidate. Tags must be
SemVer with a leading `v`; build metadata (`+...`) is not accepted because the
same version must also be a valid Docker tag.

| Tag | GitHub release | Container tags |
| --- | --- | --- |
| `v1.0.0-rc.1` | Prerelease; does not become latest | `1.0.0-rc.1` only |
| `v1.0.0` | Stable; becomes latest | `1.0.0`, `1.0`, `latest` |
| `docker-v1.0.0-rc.1` | None | `1.0.0-rc.1` only |
| `docker-v1.0.0` | None | `1.0.0`, `1.0`, `latest` |

Native container images are built, loaded, and tested before pushing. The smoke
test starts the packaged Rust worker with EOF, starts the server with a fresh
data directory, checks settings and frontend responses, then uploads and searches
a text document without model downloads. On amd64 it also opens the web UI in
headless Chrome, on the empty server and again with the document, and fails on any
request answered with an error, console error or uncaught exception
(`scripts/visit_page.mjs`, which takes the URL of any running server). The manifest merges the exact pushed image digests from this run.
Run-scoped `build-...-amd64` and `build-...-arm64` tags are staging references,
not stable release aliases.

Desktop bundle output is cleared before building. Missing, empty, or duplicate
expected packages fail validation; Windows portable archives must contain the
application, Rust worker, and Python worker resources. The GitHub release includes
`SHA256SUMS`, the validated source SHA, signing mode, and supported platforms.

Releases are serialized to prevent concurrent runs from racing over stable
aliases; manual runs publish nothing and do not hold them up. GitHub releases and GHCR manifests are separate publication operations;
publication is not transactional across those services. If the final GitHub
release upload fails after a container manifest is published, inspect the run and
rerun the failed jobs for the same tag. Do not move an existing version tag to a
different commit. Rerun manual builds through **Build**, rather than inventing an
independent Docker publication path.

## Checking the upgrade from the previous release

Before tagging, see what the new version does to data the last release wrote:

```sh
just upgrade-check
```

It needs `uv` and the Rust toolchain. It builds the servers of the last release and of `HEAD` (uncommitted changes are not
seen; `--old` and `--new` name other versions) and keeps them, so each version is
built once. The last release then creates two workspaces with documents, tags, a
smart collection, bookmarks, searches and a semantic index, and gives each setting
it can a value that is not its default. The check reads that data out
through the API and from the databases, opens the same folder with the new version,
and reads it out again. Restarting the last release on its own data first shows what
any restart changes, and that is left out. Finally the last release opens the
upgraded folder, to tell whether a user can go back. The servers run with the model
folders the container image sets, so a restart that loses a model shows here.

`just upgrade-check --state DIR` starts from a copy of a real data folder, which it
only reads: the servers can write only to the run's own folder and reach no network.
The report then leaves values out. Give the folder's own version as `--old` if it is
not the last release. macOS only.

On Windows, run the script itself in a clone, in place or over SSH. It needs Git,
Python 3.11, and Rust with the Visual Studio C++ tools and LLVM; the servers are not
kept offline there. Paths and file locking differ, so a release with desktop packages
should pass through both:

```sh
ssh <windows machine> 'cd <clone> && git pull --tags && python scripts\release_upgrade_check.py'
```

An answer that failed in the last release and still fails is a finding too: having
been there before does not make an error right.

The report lists findings; it never fails the release. It is written to the run's
folder, named on the last line. Evaluate each finding that is not an addition in
`docs/upgrades/<new version>.toml`, and run the check again to see it there:

```toml
[[finding]]
id = "settings: body.example removed"
verdict = "document"  # expected, document (tell users in CHANGELOG.md) or fix
reason = "What a user notices, and why that is acceptable or not."
```

It does not cover the desktop window's own storage, Python environments, downloaded
models or catalogues, nor features that need a language model. The check itself
failing to run (exit status 2) says nothing about the new version.

## Local checks

```sh
python3 -m unittest discover -s scripts -p 'test_release*.py' -v
bash -n scripts/smoke-container.sh
actionlint
```

With a running Docker daemon, build and smoke-test the native image:

```sh
docker build -t wilkes-release-check .
bash scripts/smoke-container.sh wilkes-release-check --visit-page
```

The Test workflow runs the release-tooling checks, the Rust workspace tests
(including the worker), frontend tests with coverage, and the production frontend
build. Pull requests retain their coverage comment; reusable release validation
does not attempt to create one.
