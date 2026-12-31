# Contributing

Each package has its own manifest and release. Build and test from a checkout; no live account or additional service repository is required. Use Node.js 24 for development tooling and shared repository checks. The published JS SDK and MCP packages support Node.js 22 and later. Python 3.11+ reads native distribution archives for the shared public-content scanner; neither is a runtime dependency of the other language SDKs.

## JS SDK and MCP

```sh
npm --prefix sdk-js ci --ignore-scripts
node scripts/verify.mjs
```

The root verifier checks public content and the contract snapshot, builds/tests the SDK, installs its packed artifact into MCP with locked dependencies, and verifies MCP. Local HTTP/stdio fixtures cover uploads, readiness, signing, deletion, errors and cancellation. CI installs development dependencies with Node 24, then runs the complete source and installed-consumer suites on Node 22.0.0 and the latest patches of Node 22–26. This keeps the test tools’ installation requirements separate from the packages’ runtime requirements.

For SDK-only work, run `npm --prefix sdk-js run verify`. For MCP-only work, run `npm --prefix mcp-server run install:local-sdk` followed by `npm --prefix mcp-server run verify`. Repeat installation after SDK changes. The helper supplies the local SDK without changing MCP's registry dependency or lockfile.

Run the root verifier after editing files shipped in the SDK. It tests the packed local SDK even when its version differs from MCP's registry pin. The override lives in the isolated install and test consumer. The consumer checks both installed tarballs against their local builds. When updating MCP's pin to a published SDK version, run `node scripts/update-sdk-integrity.mjs` to read that version's checksum from npm. Use `npm --prefix mcp-server ci --ignore-scripts` and `npm --prefix mcp-server run verify -- --registry` to test the published dependency that MCP will ship with. Keep tarballs, workspace links and filesystem dependencies out of release metadata.

When preparing both packages together, build the SDK from clean sources on Node 24 with `npm --prefix sdk-js run verify`. From `sdk-js`, use `npm pack --ignore-scripts --dry-run --json` to read the version and integrity of the verified package. Pin that exact version in MCP's manifest and lockfile, using the npm tarball URL and the reported integrity. Recheck after any change to shipped SDK files. The SDK build checks the actual archive before publication. MCP then requires the same bytes from npm before its release build. Independent SDK changes can leave MCP on its existing version.

## Additional SDKs

Install the toolchain for the package you are changing, then use its native verifier. These commands build a distribution and exercise an isolated installed consumer as well as the source tests.

| Package | Toolchain | Native verification from the package directory |
| --- | --- | --- |
| [Python](sdk-python/README.md) | Python 3.11+; install `python -m pip install -e '.[dev]'` in a virtual environment | `python scripts/verify.py` |
| [Go](sdk-go/README.md) | Go 1.24+ | `go run ./scripts/verify.go` |
| [Java](sdk-java/README.md) | JDK 17+, Maven 3.9+ | `sh scripts/verify.sh` |
| [C#/.NET](sdk-dotnet/README.md) | .NET SDK 8+ | `sh scripts/verify.sh` |
| [PHP](sdk-php/README.md) | 64-bit PHP 8.1+, cURL with asynchronous DNS, Composer 2 | `php scripts/verify.php` |
| [Ruby](sdk-ruby/README.md) | MRI Ruby 3.2+, RubyGems and Bundler; run `bundle install` | `ruby scripts/verify.rb` |

The PHP verifier also needs standard Phar support, `proc_open` and permission to open loopback test sockets. Its TAR distribution check does not require the ZIP extension.

From the repository root, `node scripts/verify-all.mjs python go` runs selected packages and scans their actual distributions. With no arguments it requires and verifies every package; missing tools fail visibly. The `node` target covers the JS SDK and MCP together. Set `KOMPRESSR_PYTHON` to a Python executable when the default `python3` is not your development environment.

CI covers Node 22.0.0 and 22–26, Python 3.11–3.15, Go 1.24–1.27, Java 17/21, .NET 8/10, PHP 8.1–8.5 and MRI Ruby 3.2/3.3/3.4/4.0. Verification runs when a pull request targeting main opens or changes, and after a push to main. Ordinary branch pushes have no separate verification run. Only affected packages run their runtime matrices: JavaScript changes also select MCP, and shared contract/build changes can select every package. Common source, metadata and release-tool checks always run. Package documentation is part of the package and selects its checks; usage guides outside packages need only common checks. Superseded pull-request runs are cancelled. The required aggregate check accepts deliberate omissions but rejects failed, cancelled or unexpectedly skipped selected jobs. It uses local HTTP fixtures and does not publish packages or call a live Kompressr account. See each package's `PARITY.md` for behavior coverage and native API differences. A passing JS check does not verify another language package.

The supported minimums are compatibility commitments: raise a minimum only in a major package release, with a migration note. Add newly released stable runtime lines to CI before claiming support for them. Prefer the latest patch of a supported runtime line; SDK compatibility does not extend the runtime vendor’s security-maintenance period.

Keep usage examples, public types, response validation and the [shared contract](contracts/README.md) aligned. The [SDK behavior reference](contracts/sdk-behavior.md) records the common guarantees. Preserve bounded waits, per-item bulk outcomes, credential redaction and the distinction between accepted and completed work. Add regressions for changed behavior; never automatically replay ambiguous writes.

All tracked content and release artifacts are public. Use reserved example domains and synthetic identities in tests; use local HTTP servers for integration fixtures. Keep live endpoint overrides, credentials, resource inventories and operational reports outside this repository. `node scripts/check-public-content.mjs` checks the source tree; package verification also checks every shipped file.

See package contribution notes for memory checks. Report bugs through [issues](https://github.com/kompressrcdn/clients/issues) and security concerns through [SECURITY.md](SECURITY.md).

The common checks also run `node --test scripts/skill-examples.test.mjs`. This
executes the JavaScript/Python skill snippets with synthetic SDK results to check
persistence ordering, cancellation and recovery without repeating uploads. It
requires Node and Python, makes no live requests and does not replace native SDK
verification or behavioral evaluation of an agent reading untrusted content.

The Go, Java, .NET, PHP and Ruby verification jobs execute the shipped skill
recipes on local HTTP fixtures after package verification. Use
`python3 scripts/verify-native-skill.py http` with curl and jq to check the
documented HTTP upload and receipt filter.

For a separate agent evaluation, use the shipped `kompressr` skill and
the prompts from `node mcp-server/scripts/skill-agent-fixture.mjs --cases`.
Configure the fixture as the session's Kompressr stdio server by passing the
scenario name and a fresh, private trace path to the script. Use
`--check SCENARIO TRACE` to check recorded calls. The fixture uses synthetic
data and credentials are unnecessary. Record the model and skill revision
with any behavioral evaluation results.

Release tooling changes can be checked without registry credentials or publication:

```sh
python3 -m unittest discover -s scripts/release -p 'test_*.py' -v
python3 scripts/release/release.py versions
```

These checks require Python 3.11 or newer. They exercise version consistency, CI provenance, retained artifacts and partial-publication recovery using fixtures. Workflow changes should also pass `actionlint`.
