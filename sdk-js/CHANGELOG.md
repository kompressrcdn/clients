# Changelog

## 1.3.0

- Show when the retained source is available, independently of optimized output readiness. Use its public URL or request a private link with the `original` variant.
- Check that private links match the requested variant. Omitting the variant continues to sign the primary file.
- Report exact storage credits in bytes when available, preserving the legacy rounded value.

## 1.2.0

- Expose output format, sizes, and additional delivery URLs in upload results when the server provides them.
- Sign the stored primary rendition by default. Specify WebP or AVIF to select a particular rendition.
- Improve upload timeout and cancellation handling while preserving recoverable asset IDs.

## 1.1.0

- Add optional passthrough uploads, immediate ready File results, and explicit mode confirmation with safe asset-ID recovery.
- Preserve validated asset IDs and write uncertainty on partial upload errors, including HTTP 403/409/500, without replaying uploads.

## 1.0.2

- Document API image uploads during the 30-day trial, with 100 uploads shared across API and dashboard. SDK runtime behavior is unchanged.

## 1.0.1

- Keep request and readiness deadlines active during garbage collection on supported Node versions.

- Support Node.js 22.0 and later.
- Reject explicitly empty scoped-key permissions before dispatch. Omitted scopes retain server defaults; nonempty selections replace defaults.

## 1.0.0

- Initial Node.js JavaScript/TypeScript SDK with ESM/CommonJS exports and declarations.
- File-backed, bytes and Blob uploads; bounded readiness waiting; public and private delivery; paginated listings; single/bulk deletion and identity/key administration.
- Production defaults and explicit custom management/upload origins.
- Typed validation/errors, cancellation, finite deadlines and bounded read retries. Ambiguous writes are never automatically replayed.
- Safe asset-ID recovery, optional historical filenames and efficient selected-view byte uploads.
