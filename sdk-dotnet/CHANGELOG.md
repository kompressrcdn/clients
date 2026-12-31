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

## 0.1.1

- Update the packaged contributor guide to describe automatic version detection in the verifier.
- Verify NuGet packages and installed consumers using the declared project version.

## 0.1.0

Initial async .NET SDK for file uploads, delivery, asset lifecycle and platform identity/key administration.

Reject explicit empty key-scope collections before dispatch, preventing accidental use of server default permissions. Omitted or null scopes still use defaults; nonempty selections are preserved.
