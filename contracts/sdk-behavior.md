# SDK behavior across languages

The JavaScript SDK source and the [HTTP contract](README.md) define the compatibility baseline. Language clients use native naming, input types and cancellation mechanisms. Each package documents its supported runtimes and maps its methods to this API. A generated HTTP wrapper alone does not provide waiting, recovery or safe retry behavior.

## File and platform operations

Every SDK covers file and byte uploads, upload status, readiness waiting, private URL generation, upload listing and iteration, managed-asset listing/detail, single and bulk deletion, and platform identity/key administration. Native file/stream inputs replace JavaScript-specific Blob inputs where appropriate. Dashboard session endpoints in the OpenAPI snapshot are outside the SDK surface.

Platform administration includes listing, creating, updating, suspending and reactivating project users, and listing, creating, rotating and revoking their upload keys. A project credential is required for administration. Passing a scoped key to an administration client does not grant additional authority.

## Defaults and limits

| Setting | Shared behavior |
| --- | --- |
| Management origin | `https://kompressr.com` |
| Upload-body origin | `https://uploads.kompressr.com` |
| Custom management origin | Also used for uploads unless an explicit upload origin is supplied |
| Management request deadline | 30 seconds, including body reads and retry delays |
| Upload deadline | 600 seconds |
| Eligible read retries | At most two by default; configurable from zero to five |
| Readiness wait | 120 seconds, polling approximately every two seconds |
| Private link lifetime | 3,600 seconds by default; 60–604,800 allowed |
| List page / size | Page 1, 20 items; maximum 100 per page |
| Bulk deletion | 1–100 explicit IDs; retain per-item outcomes |
| JSON response | Maximum 2 MiB |

SDKs validate inputs before dispatch, including positive IDs, UUIDs where required, finite durations, supported enums and UTF-8 metadata limits. The shared ID compatibility range is positive integers up to 9,007,199,254,740,991. JSON booleans and strings are not numeric IDs. Each package documents its duration units.

## Lifecycle and recovery

An accepted upload is still allowed to be processing. Save its ID before waiting. A public asset is ready only after successful processing with a delivery URL; a private asset is ready for signing when the service permits generating a private URL. Failed, unprocessable, unknown and deleting states do not become successful delivery results.

Upload methods wait for the file transfer and acceptance. Image optimization runs in the background. Check the saved ID with the status or readiness method for the finished output. Receipts for reused processed uploads include the recorded primary output format, size in bytes and savings percentage when available. `kompressd_size` and `savings_percent` describe the primary rendition.

An active public image with a confirmed AVIF rendition includes its `cdn_url_avif` and separate `avif_size`. Reused receipts, status and lists carry these fields when available. Non-image results omit both. Compare each rendition's byte count with `original_size` when displaying its savings. Go and Java expose the new metrics through their rendition-aware methods.

A status response that says `processed` but omits the public delivery URL or denies private URL generation is an invalid response. Readiness waiting stops with that error and retains the asset ID; it does not keep polling an inconsistent completed result.

A wait timeout or cancellation retains the asset ID so the application can check later. Stopping the caller's wait does not cancel server processing. A resumed wait checks the existing asset; it does not upload it again. Private links expire independently of the asset.

Optimized uploads may include `original_available` and a public `original_url`. A private upload receipt can include `original_private_url` and `original_private_url_expires_at`. Status and list responses omit those signed source links. The primary output uses `cdn_url` for public files. A second AVIF uses `cdn_url_avif` and `avif_size` in bytes. A receipt for an already processed file may include `kompressd_size`, `savings_percent` and `output_format`.

Omit `variant` to sign the processed primary file, including an AVIF-only image or a Store original file. Request `webp` or `avif` explicitly only for an available rendition. If an optimized upload reports `original_available: true`, use `original` to sign the retained source, even while processing. Authorize the viewer before sharing any private link. The SDK rejects a response that substitutes a different explicit variant or returns a retained source when the primary was requested.

Deletion acceptance indicates that cleanup was requested, not that physical removal or cache invalidation has finished. Bulk deletion retains every accepted and failed item, including failures inside an HTTP 200 response. Pagination advances lazily and checks the returned page; it does not promise an immutable snapshot while files change.

Asset detail includes `storage_credited_bytes` when the exact storage credit is known. Zero means no bytes have been credited yet. The API omits this field before a deletion request, on lists and for historical credits without exact sizes. The legacy `storage_credited_mb` value is rounded and always zero on lists. These credits free storage capacity and have no cash value.

## Failure contract

Errors distinguish validation, API, network, timeout, cancellation, invalid-response and processing failures. Preserve the machine-readable code, HTTP status when known, retry delay, safe asset ID and `mayHaveSucceeded` (using idiomatic field naming). Messages omit raw gateway pages, credentials and private URLs.

Only GET network errors and HTTP 429/502/503/504 responses automatically retry. Respect `Retry-After` without shortening it, and stop when the overall request deadline expires. Processing failures, malformed responses and permission denials are not transient read failures. The configured retry count bounds the SDK retry loop. A native library's safe connection recovery for GET requests must be documented and stay within the same deadline; it must never replay a mutation or follow a redirect.

Writes are never automatically replayed. A dispatched write that times out, loses its response or receives malformed successful data can have succeeded. Preserve this uncertainty even when response validation fails. An upload may recover an asset ID from a parsed envelope with boolean `success` and a valid numeric `data.asset_id`, including `success: false` and non-2xx responses. A recovered ID on an upload error sets `mayHaveSucceeded` because retained work may need status checks or cleanup; never replay automatically or infer an ID from broken JSON. A malformed single-asset mutation retains its requested ID. A bulk failure does not arbitrarily select one ID. Cancellation before dispatch sends nothing and does not claim a possible write.

## Credentials and permissions

SDKs use only the supplied credential. The service enforces plan access, project/identity ownership and scopes. Clients preserve denials rather than switching credentials or hiding failures. Omitting scopes uses server defaults (`upload`, `status`, `list`, `private_url`), which exclude deletion. An explicitly empty scopes list is a local validation error and sends no request; a nonempty list replaces defaults. If application permission filtering leaves no scopes, skip issuing the key. The JS SDK enforces this guard starting in 1.0.1; applications using 1.0.0 must validate explicit scopes before issuing keys. Returned provisioning/rotation secrets belong only to the caller and are not included in exceptions or routine logs.

Application authentication, conversation access, secure key storage and durable recovery records remain application responsibilities. A client library cannot establish these boundaries for an application.

## Verification

Each package's parity reference maps these behaviors to its implementation and tests. Verification must exercise real local HTTP boundaries, including multipart ordering, separate origins, delayed bodies, cancellation, malformed mutations, retries, permission denials, platform operations and partial bulk results. Build and install the actual distribution in a clean consumer as part of release checks.

Shared [lifecycle fixtures](fixtures/file-lifecycle.json) provide synthetic baseline records. Local permission fixtures test how a client handles denials; authenticated service checks are required to verify deployed authorization. CI and source tests do not establish registry publication or production verification.

## Passthrough uploads

When enabled on Pro, Growth, Platform or Enterprise, passthrough stores arbitrary original bytes, including empty files, without optimization. Default file caps are 250 MiB, 500 MiB, 1 GiB and 2 GiB respectively; account overrides apply. Storage counts one retained copy and bandwidth remains metered. The separate organization rate pool defaults to five times normal non-video limits. Scoped type restrictions must permit File (11).

Paid optimizations share rolling organization limits across uploads and URL Prepend. Video has separate windows and duration limits. The 30-day trial covers 100 image uploads across all clients and projects. Deleting an upload does not restore that allowance. New URL Prepend processing requires a paid plan.

Keep any returned asset ID, including on a late 403. Check status before retrying an uncertain upload. For a 409, check storage progress for `ASSET_STORAGE_UNRESOLVED`, contact support for `ASSET_LEGACY_REVIEW_REQUIRED` and check deletion for `ASSET_RETIRED`. A 429 means a rate limit was reached. A 503 can indicate a temporary admission outage or an uncertain write. Respect `Retry-After` and never replay an uncertain upload automatically.

Public Store original files receive a `cdn_url` only after storage succeeds. Existing public links remain valid for active files. Identical bytes in the same project, identity and visibility reuse the active file and its first URL. Reuploading a public stored original after deletion creates a new asset ID and a fresh URL. Always use the returned URL.

The SDK puts the optional boolean in the URL query, before dispatch; it is never a multipart field. Omitted or false preserves normal uploads. A successful passthrough response reports `status: processed`, `asset_type: file` and `passthrough: true`. The SDK also checks that any explicitly requested visibility matches the receipt. Quality, format and resizing options do not optimize a passthrough file. An omitted private-link variant signs the primary. For an AVIF-only private image, older SDK releases that send WebP by default can explicitly request AVIF. For a passthrough upload the primary contains its original bytes; AVIF is unavailable.

If the receipt contradicts the request, the SDK raises `INVALID_RESPONSE` and preserves any safely recovered asset ID with write uncertainty. Inspect the existing asset before retrying; the SDK never automatically replays the upload. Normal uploads remain compatible with responses that omit the new field.

The file-part type can be supplied explicitly where the SDK documents its upload options. Use a bare type such as `image/png` or `application/octet-stream`. Without an explicit type, the SDK uses a supplied source type when available, then infers JPEG, PNG, WebP, GIF or AVIF from the filename. Other names fall back to binary. The service controls inline delivery and can reuse existing headers for deduplicated originals.
