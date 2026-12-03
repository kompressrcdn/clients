import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { KompressrClient } from '../client.js';
import { VALID_QUALITIES } from '../constants.js';
import { failure, NOT_CONFIGURED, result } from './result.js';
import { KompressrError } from '@kompressr/sdk';
import { cleanupWarning, UploadCleanupError } from '../download.js';

export function uploadAssetTool(server: McpServer, client: KompressrClient, isConfigured: () => boolean): void {
  server.tool('upload_asset', 'Upload a supported image, video, PDF, font or text asset, or opt into exact-byte passthrough storage on an enabled eligible plan. Wait for processing before sharing an optimized link. A retained original can be available immediately. Project-user scoped upload keys restrict uploads to their identity. The 30-day free trial includes 100 image uploads total, shared across API, SDKs, MCP and dashboard. This allowance does not renew monthly.', {
    file_path: z.string().optional().describe('Local file path; provide exactly one file source'),
    file_url: z.string().url().optional().describe('HTTP(S) file downloaded on the MCP machine, then uploaded'),
    content_type: z.string().optional().describe('Bare file media type, such as image/png'),
    passthrough: z.boolean().optional().describe('Store original bytes without optimization; requires an enabled eligible plan'),
    output_format: z.enum(['webp', 'avif', 'both']).optional().describe('Output format for optimized still images; AVIF requires plan access'),
    max_width: z.number().int().positive().max(2147483647).optional().describe('Maximum output width in pixels'),
    max_height: z.number().int().positive().max(2147483647).optional().describe('Maximum output height in pixels'),
    quality: z.enum(VALID_QUALITIES).optional().describe('Video quality only; availability depends on the plan'),
    visibility: z.enum(['public', 'private']).optional(),
    private_url_expires_in: z.number().int().min(60).max(604800).optional(),
    data: z.record(z.string(), z.union([z.string().max(512), z.number().finite(), z.boolean(), z.null()])).optional().describe('At most five scalar fields; UTF-8/encoded size limits apply'),
  }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, async ({ file_path, file_url, content_type, passthrough, output_format, max_width, max_height, quality, visibility, private_url_expires_in, data }, context) => {
    if (!isConfigured()) return { isError: true, content: [{ type: 'text' as const, text: NOT_CONFIGURED }] };
    if (!!file_path === !!file_url) return failure(new KompressrError('Provide exactly one of file_path or file_url.', { kind: 'validation', code: 'INVALID_ARGUMENT' }));
    try {
      const options = {
        passthrough, contentType: content_type, outputFormat: output_format, maxWidth: max_width, maxHeight: max_height,
        quality, visibility, privateUrlExpiresIn: private_url_expires_in, data, signal: context.signal,
      };
      const response = file_path ? await client.uploadFile(file_path, options) : await client.uploadFromUrl(file_url!, options);
      if (!response.success || !response.data) throw new KompressrError(response.error ?? 'Upload failed.', { kind: 'api', code: 'API_ERROR' });
      const asset = response.data;
      const delivery = asset.visibility === 'public' ? Boolean(asset.cdn_url) :
        Boolean(asset.private_url && asset.private_url_expires_at && Date.parse(asset.private_url_expires_at) > Date.now());
      const ready = asset.status === 'processed' && asset.deletion_status === 'active' && delivery;
      const text = [`Upload accepted. Asset ID: ${asset.asset_id}`, `Status: ${asset.status}`, `Visibility: ${asset.visibility}`, `Original size: ${(asset.original_size / 1024).toFixed(1)} KB`,
        ready ? (asset.visibility === 'private' ? 'An initial private link is available until its expiry.' : `CDN URL: ${asset.cdn_url}`) : 'Save the asset ID. Call wait_for_asset or get_asset_status before sharing the optimized link.'];
      if (asset.original_url) text.push(`Original download URL: ${asset.original_url}`);
      else if (asset.original_private_url) text.push('The receipt includes an expiring private original link. Verify access before sharing it.');
      else if (asset.original_available) text.push('After verifying access, request a private link with variant original.');
      if (response.warning) text.push(`Warning: ${response.warning}`);
      if (response.cleanup_warning) text.push(response.cleanup_warning);
      return result({ ...asset, ready, ...(response.cleanup_warning ? { cleanup_warning: response.cleanup_warning } : {}) }, text.join('\n'));
    } catch (error) {
      return error instanceof UploadCleanupError ? failure(error.primary, cleanupWarning) : failure(error);
    }
  });
}
