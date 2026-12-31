# Changelog

## 2.2.0

- Omit `variant` to sign the processed primary, including AVIF-only images. Request `original` to sign a retained source after authorizing the viewer.
- Distinguish primary readiness from retained source availability in upload and status results.
- Report exact storage credits in bytes when the API provides them.

## 2.1.0

- Add the optional `passthrough` setting to `upload_asset` for storing original files without optimization.
- Use SDK 1.1.0 to confirm original-file upload results and preserve recovery IDs after partial failures without replaying uploads.
- Update desktop tool metadata and public setup examples for the new release.

## 2.0.3

- Explain the shared 100-upload, 30-day image trial in onboarding and tool descriptions. Use SDK 1.0.2 documentation updates; file operations and permissions remain enforced by the API.

## 2.0.2

- Add official MCP Registry metadata and downloadable desktop bundles through GitHub Releases.
- Keep the existing tools, configuration and SDK 1.0.1 behavior.

## 2.0.1

- Support Node.js 22.0 and later, including the Smithery bundle.
- Use SDK 1.0.1 fixes for empty scoped-key permissions and request/readiness timeouts under garbage collection.

## 2.0.0

- Accept ordinary public IPv4 download sources outside the protocol/documentation blocks while preserving DNS and redirect protections.

- Use `@kompressr/sdk` for file operations and require Node.js 22.12+.
- Add readiness waiting, deletion/progress tools, pagination/filtering and structured results.
- Support separate management/upload origins with production defaults and explicit custom overrides.
- Stream local/remote files with destination, DNS and redirect validation; private/local remote sources require an explicit hostname allowlist.
- Propagate cancellation and disconnection through download/upload; clean temporary files and preserve ambiguous write outcomes.
- Improve credential persistence, response validation, optional filename handling and packed-package verification.

### Migration from 1.x

Upgrade Node.js, review the configuration in README.md and wait for readiness before sharing a delivery URL. Scoped keys exclude deletion by default. SDK publication must precede an MCP release depending on it.
