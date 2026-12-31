# API reference

Import `Kompressr.Sdk`. All HTTP methods return `Task<T>` (or `Task` for revocation), and accept an optional final `CancellationToken`. Options use `init` properties. Returned models are typed classes; their default `ToString()` does not expose credentials or signed URLs.

## Client configuration

`new KompressrClient(ClientOptions)` exposes the file API and its `Platform` property. `new PlatformClient(ClientOptions)` exposes administration separately, with the same credential and transport rules.

| ClientOptions property | Default / meaning |
| --- | --- |
| `ApiKey` | Required project or scoped credential, supplied explicitly |
| `ProjectId` | Optional default UUID for upload listing |
| `ApiBaseUrl` | `https://kompressr.com`; absolute HTTP(S) origin only |
| `UploadBaseUrl` | `https://uploads.kompressr.com` for the production management origin; otherwise the custom management origin |
| `RequestTimeout` | 30 seconds, including response bodies and retry delays |
| `UploadTimeout` | 600 seconds |
| `MaxReadRetries` | 2; configurable from 0 through 5 |

`KompressrClient.ApiBaseUrl` and `.UploadBaseUrl` expose the resolved origins. Clients may be reused concurrently and need no disposal. Reads share a connection pool with bounded idle and connection lifetimes. The runtime can recover a failed GET connection within the same deadline. The configured retry count bounds the SDK's own retry loop. Each request supplies its own authorization. Writes use fresh HTTP/1.1 connections. Redirects, cookies and automatic authentication are disabled. Normal OS proxy configuration is honored. A proxy or service can still have its own behavior outside the client.

`RequestOptions.Timeout` overrides the constructor deadline for one call. Durations are `TimeSpan` values containing positive whole milliseconds, at most 2,147,483,647 milliseconds. Cancellation before dispatch sends nothing. File opening and OS filesystem stalls are outside HTTP deadline guarantees; only trusted regular local files are supported as paths. The SDK does not accept arbitrary `Stream` implementations.

## File methods

| Method | Input | Return value |
| --- | --- | --- |
| `UploadFileAsync` | `string path`, `UploadOptions?` | `UploadAccepted`; bounded-memory multipart from a local file |
| `UploadBytesAsync` | `ReadOnlyMemory<byte> bytes`, `string filename`, `UploadOptions?` | `UploadAccepted`; snapshots bytes before dispatch |
| `GetUploadStatusAsync` | `long id`, `RequestOptions?` | `UploadAsset`; current processing and delivery state |
| `WaitUntilReadyAsync` | `long id`, `WaitOptions?` | Ready `UploadAsset`; preserves ID on failure |
| `GeneratePrivateUrlAsync` | `long id`, `PrivateUrlOptions?` | `PrivateUrl` with `.Url`, `.AssetId`, `.Variant`, `.ExpiresAt`, `.ExpiresIn` |
| `ListUploadsAsync` | `UploadFilters?` | `Page<UploadAsset>`; requires a project UUID in filters or client options |
| `IterateUploadsAsync` | `UploadFilters?` | `IAsyncEnumerable<UploadAsset>`; fetches pages lazily |
| `ListAssetsAsync` | `AssetFilters?` | `Page<AssetState>`; project inferred from the key |
| `GetAssetAsync` | `long id`, `RequestOptions?` | `AssetState`; lifecycle detail and storage credits |
| `DeleteAssetAsync` | `long id`, `RequestOptions?` | `AssetState`; deletion acceptance, not completed cleanup |
| `BulkDeleteAssetsAsync` | `IReadOnlyList<long> ids`, `RequestOptions?` | `BulkDeletion`; preserves every outcome |

Asset IDs are positive integers no greater than 9,007,199,254,740,991. Bulk deletion accepts 1–100 explicit IDs; duplicates count toward this input limit, then response validation follows first-seen unique IDs. Nothing automatically expands a deletion selection or repeats a write.

`UploadOptions` adds `Visibility` (`public` or `private`), `Quality` (`480p`, `720p`, `1080p`, `4k`), `PrivateUrlExpiresIn` (60–604800 seconds), and `Data` (`IReadOnlyDictionary<string, object?>`). Omitted values use server defaults. Data supports at most five string, finite number, boolean or null values. Keys are trimmed, unique after trimming and at most 64 UTF-8 bytes; string values support 512 bytes. Upload data's encoded JSON limit is 4096 bytes. Multipart fields always precede the file. Format and plan entitlement remain service decisions.

`UploadAccepted` normalizes wire `asset_id` to `Id`. For a reused processed upload, `PrimaryRendition` can contain the optional `KompressdSize`, `SavingsPercent`, and `OutputFormat`. On `UploadAsset`, read those fields directly. Both types expose `CdnUrlAvif` and `AvifSize` when a public image rendition is available. Sizes are bytes. Check status for readiness before sharing a public URL.

`WaitOptions.Timeout` defaults to 120 seconds for the entire wait; `PollInterval` defaults to 2 seconds, at most 30 seconds. Each status request also has the client's management deadline. A processed public asset needs a CDN URL; a private one must permit signing. Failed, unprocessable and unknown states raise `PROCESSING_FAILED`; nonactive deletion raises `ASSET_DELETED`. Resuming a wait checks the saved asset ID without uploading or signing again.

`PrivateUrlOptions.ExpiresIn` defaults to 3600 seconds (60–604800 allowed). Omit `Variant` for the primary file, including an AVIF-only image or a Store original file. An explicit `"webp"` or `"avif"` requests that rendition. To sign the retained source of an optimized private upload, use `new PrivateUrlOptions { Variant = "original" }` when `OriginalAvailable` is true, even while optimization is pending. Store or return `.Url` only to the intended caller.

`UploadAccepted` and `UploadAsset` may include `OriginalAvailable` and a public `OriginalUrl`. A private upload receipt can include `OriginalPrivateUrl` and `OriginalPrivateUrlExpiresAt`. Status and list results never include these signed source links.

## Pagination and lifecycle models

`PageOptions` has `Page` (default 1), `Limit` (default 20, maximum 100), and request timeout. `Page<T>` returns `Data`, `PageNumber`, `Limit` and `Total`.

`UploadFilters` adds `ProjectId`, `Visibility`, `ExternalId` (maximum 512 UTF-8 bytes), `Data` (up to five string filters), `DeletionStatus`, and `Status`. Status accepts `pending`, `processing`, `processed`, `failed`, `unprocessable`, or numeric filter strings `1` through `6`. `AssetFilters` adds only `DeletionStatus`. Deletion filters are `active` (server default), `deleting`, `deleted`, `legacy_deleted`.

Iteration starts at the selected page, validates the returned page and stops at exhaustion. Breaking or cancelling prevents subsequent page requests. Offset pagination does not promise a stable snapshot during concurrent changes.

`AssetState` includes `Id`, `ProjectId`, `Kind`, `Source`, numeric `ProcessingStatus`, `DeletionStatus`, `StorageCreditedMb`, and optional `DeletionRequestedAt`, `AccountingStatus`, `LastFailure`. It is a lifecycle record without upload URLs.

Asset detail includes `StorageCreditedBytes` when the exact storage credit is known. Zero means no bytes have been credited yet. The API omits this field before a deletion request, on lists and for historical credits without exact sizes. The legacy `StorageCreditedMb` value is rounded and always zero on lists. These credits free storage capacity and have no cash value.

`BulkDeletion.Results` contains `Id`, HTTP `Status`, `Accepted`, and optional `State`, `Code`, `Error`. `Counts` contains `Total`, `Accepted`, `Failed`. Acceptance does not certify cache removal or finished physical cleanup.

## Platform methods

All methods below use `client.Platform` or a standalone `PlatformClient`. Project/master authority is required; passing a scoped key does not elevate it.

| Method | Input before optional request options/token | Return |
| --- | --- | --- |
| `ListUsersAsync` | `PageOptions?` | `ProjectUserPage` |
| `CreateUserAsync` | `CreateUserOptions` | `CreatedUser` with `Created` and `ProjectUser` |
| `UpdateUserAsync` | user UUID, `UpdateUserOptions` | `ProjectUser` |
| `SuspendUserAsync` | user UUID | `ProjectUser`; revokes keys, retains files |
| `ReactivateUserAsync` | user UUID | `ProjectUser`; old keys remain revoked |
| `ListUploadKeysAsync` | user UUID, `PageOptions?` | `Page<UploadKey>`; no raw secrets |
| `CreateUploadKeyAsync` | user UUID, `CreateKeyOptions` | `IssuedKey`; one-time secret |
| `RotateUploadKeyAsync` | user UUID, key-record UUID | `IssuedKey`; optional key record |
| `RevokeUploadKeyAsync` | user UUID, key-record UUID | `Task`; success envelope required |

`CreateUserOptions.CustomerUserId` is required (1–256 UTF-8 bytes after trimming). `DisplayName` is optional (120 bytes); `Metadata` uses upload scalar/key limits with an 8192-byte encoded limit. `UpdateUserOptions` has the same optional display and metadata fields. Stable customer IDs allow the service to find or create the same application identity.

`CreateKeyOptions.Name` is required (1–120 UTF-8 bytes after trimming). Optional `Scopes` replaces server defaults; supported values are `upload`, `status`, `list`, `private_url`, `delete`. Omitted or `null` scopes leave the field out of the request and use server defaults, which exclude deletion. An explicit empty collection raises `INVALID_ARGUMENT` before any HTTP request; it does not mean no permissions. Nonempty selections are sent exactly as supplied. `AllowedVisibility` is `public`, `private` or `both`; `AllowedAssetTypes` contains positive numeric types (empty means all supported); `ExpiresAt` is a future `DateTimeOffset`.

`ProjectUserPage` adds `ProjectActiveCount`, `OrgActiveCount` and optional `UsagePeriod`. `ProjectUser` includes identity, status, metadata and optional usage/activity fields. `UploadKey` includes its IDs, name, scopes, visibility, permitted types and optional expiry/revocation/activity timestamps. `IssuedKey.ApiKey` is secret authorization material. The client never persists or logs it; your application must securely store or deliver it before discarding the result.

## Error and recovery behavior

`KompressrException` exposes `Kind`, `Code`, optional `Status`, `RetryAfter` (`TimeSpan`), `AssetId` and `MayHaveSucceeded`. Kinds are `validation`, `api`, `network`, `timeout`, `cancelled`, `invalid_response`, `processing`.

Client codes include `INVALID_ARGUMENT`, `INVALID_RESPONSE`, `NETWORK_ERROR`, `REQUEST_TIMEOUT`, `REQUEST_CANCELLED`, `WAIT_TIMEOUT`, `WAIT_CANCELLED`, `PROCESSING_FAILED`, `ASSET_DELETED`. Safe machine-readable API codes are preserved. Error messages redact the supplied credential, bearer tokens, credential assignments and URLs; raw gateway pages and transport inner exceptions are omitted. Response bodies are bounded at 2 MiB. Native filesystem failures during preparation may remain .NET I/O exceptions.

Only GET network errors and HTTP 429/502/503/504 retry automatically, within the original deadline. `Retry-After` is never shortened. Invalid responses, permission denials and terminal processing failures are not transient reads. `MaxReadRetries` limits retries by the SDK. Even when set to zero, .NET can reconnect and repeat a GET if the connection closes before the response arrives. The original deadline still applies. The SDK prevents automatic reconnection from replaying a write.

A dispatched write interrupted by timeout/cancellation, a lost response, rejected redirect, server failure or malformed success can have succeeded. `MayHaveSucceeded` preserves that uncertainty. Validated single-asset mutation IDs survive errors; upload recovery accepts only a safe numeric `data.asset_id` inside a parsed envelope with boolean `success`, including failed envelopes and non-2xx responses. A recovered upload ID sets `MayHaveSucceeded=true` so callers can check retained work without replaying it. Broken JSON, unsafe IDs and bulk results never produce guessed recovery IDs. A false ambiguity flag is not a promise that repeating your whole application workflow is safe.

## Store original bytes

```csharp
await files.UploadFileAsync("archive.zip", new() { Passthrough = true });
```

When enabled on Pro, Growth, Platform or Enterprise, passthrough stores arbitrary original bytes, including empty files, without optimization. Default file caps are 250 MiB, 500 MiB, 1 GiB and 2 GiB respectively; account overrides apply. Storage counts one retained copy and bandwidth remains metered. The separate organization rate pool defaults to five times normal non-video limits. Scoped type restrictions must permit File (11).

Paid optimizations share rolling organization limits across uploads and URL Prepend. Video has separate windows and duration limits. The 30-day trial covers 100 image uploads across all clients and projects. Deleting an upload does not restore that allowance. New URL Prepend processing requires a paid plan.

Keep any returned asset ID, including on a late 403. Check status before retrying an uncertain upload. For a 409, check storage progress for `ASSET_STORAGE_UNRESOLVED`, contact support for `ASSET_LEGACY_REVIEW_REQUIRED` and check deletion for `ASSET_RETIRED`. A 429 means a rate limit was reached. A 503 can indicate a temporary admission outage or an uncertain write. Respect `Retry-After` and never replay an uncertain upload automatically.

The SDK puts the optional boolean in the URL query, before dispatch; it is never a multipart field. Omitted or false preserves normal uploads. A successful passthrough response reports `status: processed`, `asset_type: file` and `passthrough: true`. The SDK also checks that any explicitly requested visibility matches the receipt. Quality, format and resizing options do not optimize a passthrough file. The default private-link variant selects its original bytes; AVIF is unavailable.

If the receipt contradicts the request, the SDK raises `INVALID_RESPONSE` and preserves any safely recovered asset ID with write uncertainty. Inspect the existing asset before retrying; the SDK never automatically replays the upload. Normal uploads remain compatible with responses that omit the new field.

Set `UploadOptions.ContentType` to override the file part. Use a bare type such as `image/png` or `application/octet-stream`. Without an explicit type, the SDK uses a supplied source type when available, then infers JPEG, PNG, WebP, GIF or AVIF from the filename. Other names fall back to binary. The service controls inline delivery and can reuse existing headers for deduplicated originals.
