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

- Reject explicitly empty scoped-key permissions before dispatch; omission still uses server defaults.
- Reject nonidentity response encodings before decompression to preserve bounded response memory and write-error context.
- Retain known retry delays on request timeout and cancellation, clearing prior response metadata before another attempt.

- Add typed sync and asyncio clients for uploads, readiness, private signing, listing and asset lifecycle operations.
- Add complete project identity and scoped-key administration.
- Bound DNS worker and connection resources, preserve TLS hostname verification and ensure slow resolver calls cannot delay cancellation or cause late writes.
- Preserve bounded deadlines, read-only retries, cancellation, ambiguous-write context and credential-safe errors.
- Add local HTTP regressions, package consumer verification, runnable examples and publishing guidance.
