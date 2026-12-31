# Kompressr PHP SDK

Upload files, wait for optimization, deliver public or private URLs, manage deletion, and provision scoped credentials from your PHP backend. Use it in Laravel, Symfony or plain PHP applications without a framework adapter.

Requires 64-bit PHP 8.1 or later, Composer 2, and `ext-curl` with asynchronous DNS support. Standard PHP packages generally include this cURL capability; the constructor checks it. The client is synchronous: each call blocks its PHP request or worker until it completes, fails or is cancelled.

## Install

```sh
composer require kompressr/sdk:^0.4.0
```

Load Composer's `vendor/autoload.php` in a standalone script. Laravel and Symfony applications already load it.

## Upload and deliver a file

Create a Kompressr project and obtain its API key in the dashboard. Your subscription must include API uploads; see [current pricing](https://kompressr.com/pricing). Keep this key on your backend and load it from your application's secret store or environment.

```php
<?php
declare(strict_types=1);
require __DIR__ . '/vendor/autoload.php';

use Kompressr\Client;
use Kompressr\KompressrException;

$client = new Client(['apiKey' => getenv('KOMPRESSR_API_KEY') ?: '']);
$accepted = $client->uploadFile(__DIR__ . '/output.png', ['visibility' => 'public']);
$assetId = $accepted['id'];
// Save this ID in your application's durable job record before waiting.
try {
    $ready = $client->waitUntilReady($assetId);
    $publicUrl = $ready['cdn_url'];
} catch (KompressrException $e) {
    // On timeout/cancellation, retain the ID and resume status checks later.
    // Do not upload the same job again just because waiting stopped.
    throw $e;
}
```

An accepted upload may still be processing. Wait before sharing its URL. `uploadFile()` streams a readable regular file using bounded memory; keep that file unchanged during the call. `uploadBytes($bytes, $filename)` accepts a PHP binary string already held in memory. Network filesystems can block file reads outside the network deadline, so use local files. Arbitrary PHP stream resources and stream wrappers are not accepted.

## Private files

```php
$accepted = $client->uploadFile(__DIR__ . '/report.pdf', ['visibility' => 'private']);
$assetId = $accepted['id']; // Persist this before waiting.
$client->waitUntilReady($assetId);
$link = $client->generatePrivateUrl($assetId, ['expiresIn' => 300]);
$privateUrl = $link['private_url'];
```

Omit `variant` to sign the primary file, including an AVIF-only image or a file stored without optimization. Request `webp` or `avif` only when that rendition exists. To download a retained source when `original_available` is true, pass `['variant' => 'original']`.

Private URLs are temporary bearer links. Return one only after your application authorizes the viewer; keep private URLs and complete result arrays out of logs. Signing is explicit, even when an upload response includes a temporary link.

## Errors and recovery

Catch `KompressrException`. Its public fields are `kind`, `errorCode`, `status`, `retryAfterMs`, `assetId` and `mayHaveSucceeded`; `json_encode($error)` gives a redacted summary. `errorCode` holds the API/string code; PHP's inherited `getCode()` is not that field.

- A read may retry network failures or HTTP 429/502/503/504, at most twice by default.
- Writes never retry automatically. If `mayHaveSucceeded` is true, check the operation's outcome before trying again. A malformed upload response may still provide a safely recovered `assetId`.
- `WAIT_TIMEOUT` and `WAIT_CANCELLED` retain the asset ID. Resume with `getUploadStatus()` or `waitUntilReady()`.
- HTTP 401/403 or plan denials preserve the service response. The SDK never switches credentials.

Network deadlines include response bodies and retry delays. Management requests default to 30 seconds, uploads to 10 minutes, and waiting to 2 minutes. Options use **milliseconds**. Configure finite `timeoutMs` values appropriate for your worker's overall lifetime.

For cancellation, pass `['cancel' => function () use (&$applicationShouldStop): bool { return $applicationShouldStop; }]` with a boolean flag owned by your application. Capturing by reference lets a signal handler update the flag. The callback is polled during network activity and delays, approximately every 20 ms. It must be fast, nonblocking, and return a boolean. A cancellation does not undo server work. In ordinary single-threaded PHP, a callback can inspect a clock, signal-updated flag, or another application cancellation source; it does not make the client asynchronous.

## Regular and scoped keys

A project API key administers project users and their scoped upload keys. A scoped key identifies one project user and carries only its configured permissions. Use a stable application tenant/user ID when provisioning a project user. Authenticate your application users and decide which tenant they belong to before selecting credentials.

```php
$created = $client->platform->createUser(['customerUserId' => 'customer-123']);
$issued = $client->platform->createUploadKey($created['project_user']['id'], [
    'name' => 'chat-production',
    'allowedVisibility' => 'private',
]);
$scopedSecret = $issued->revealApiKey(); // Store encrypted; never log or send a master key.
$tenantClient = new Client(['apiKey' => $scopedSecret]);
```

`IssuedKey` hides the one-time secret from JSON, debug output and serialization; retrieve it explicitly with `revealApiKey()`. Scope defaults exclude deletion. Supplying `scopes` replaces the default set. Platform administration requires a project credential and a plan supporting scoped keys; see [pricing](https://kompressr.com/pricing). A scoped client cannot gain more access by calling an administration method.

[API reference](https://github.com/kompressrcdn/clients/blob/main/sdk-php/API.md) covers all methods and result shapes. [Examples](https://github.com/kompressrcdn/clients/blob/main/sdk-php/examples) include durable recovery receipts, private delivery and scoped provisioning. [Parity](https://github.com/kompressrcdn/clients/blob/main/sdk-php/PARITY.md) explains behavior and test coverage. [Contributing](https://github.com/kompressrcdn/clients/blob/main/sdk-php/CONTRIBUTING.md) describes verification.

## Store original bytes

```php
$client->uploadFile('archive.zip', ['passthrough' => true]);
```

When enabled on Pro, Growth, Platform or Enterprise, passthrough stores arbitrary original bytes, including empty files, without optimization. Default file caps are 250 MiB, 500 MiB, 1 GiB and 2 GiB respectively; account overrides apply. Storage counts one retained copy and bandwidth remains metered. The separate organization rate pool defaults to five times normal non-video limits. Scoped type restrictions must permit File (11).

Paid optimizations share rolling organization limits across uploads and URL Prepend. Video has separate windows and duration limits. The 30-day trial covers 100 image uploads across all clients and projects. Deleting an upload does not restore that allowance. New URL Prepend processing requires a paid plan.

Keep any returned asset ID, including on a late 403. Check status before retrying an uncertain upload. For a 409, check storage progress for `ASSET_STORAGE_UNRESOLVED`, contact support for `ASSET_LEGACY_REVIEW_REQUIRED` and check deletion for `ASSET_RETIRED`. A 429 means a rate limit was reached. A 503 can indicate a temporary admission outage or an uncertain write. Respect `Retry-After` and never replay an uncertain upload automatically.

The SDK puts the optional boolean in the URL query, before dispatch; it is never a multipart field. Omitted or false preserves normal uploads. A successful passthrough response is immediately `processed` and includes `passthrough: true`. Quality, format and resizing options do not optimize a passthrough file. The default private-link variant selects its original bytes; AVIF is unavailable.

If the server omits or denies the acknowledgment, the SDK raises `INVALID_RESPONSE` and preserves any safely recovered asset ID with write uncertainty. Inspect the existing asset before retrying; the SDK never automatically replays the upload. Normal uploads remain compatible with responses that omit the new field.
