# Changelog

## 0.4.0

- Show when the retained source is available, independently of optimized output readiness. Use its public URL or request a private link with the `original` variant.
- Check that private links match the requested variant. Omitting the variant continues to sign the primary file.
- Report exact storage credits in bytes when available, preserving the legacy rounded value.

## 0.3.0

- Expose output format, sizes, and additional delivery URLs in upload results when the server provides them.
- Sign the stored primary rendition by default. Specify WebP or AVIF to select a particular rendition.
- Improve upload timeout and cancellation handling while preserving recoverable asset IDs.

## 0.2.0

- Add optional passthrough uploads, immediate ready File results, and explicit mode confirmation with safe asset-ID recovery.
- Preserve validated asset IDs and write uncertainty on partial upload errors, including HTTP 403/409/500, without replaying uploads.

## 0.1.0

- Support PHP 8.1 and later; omit arguments and object references from SDK exception traces on every supported runtime.
- Add synchronous PHP file upload, status, readiness, private signing, listing and asset deletion APIs.
- Add all project-user and scoped-key administration operations.
- Preserve safe read retries, bounded network waits, cancellation, mutation uncertainty and credential redaction.
- Add real HTTP fixtures, streamed-file memory verification and installed Composer archive checks.

- Reject explicit empty scoped-key permissions before HTTP, while preserving omitted defaults.
- Saturate oversized Retry-After delays before integer conversion, preventing early retries on overflow.
