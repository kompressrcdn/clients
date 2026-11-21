import { KompressrError } from '@kompressr/sdk';
export const NOT_CONFIGURED = 'Set KOMPRESSR_API_KEY (project or scoped key) or use register and verify_email. The 30-day free trial includes 100 image uploads total, shared across API, SDKs, MCP and dashboard. This allowance does not renew monthly. KOMPRESSR_PROJECT_ID is also required for upload listing.';
export function result(data: Record<string, unknown>, text: string) {
  return { content: [{ type: 'text' as const, text }, { type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
}
export function failure(error: unknown, cleanupWarning?: string) {
  const message = error instanceof KompressrError ? error.message : 'The operation failed. Check your input, configuration and connection.';
  const details = error instanceof KompressrError ? error.toJSON() : { code: 'REQUEST_FAILED', message };
  return { ...result(cleanupWarning ? { ...details, cleanup_warning: cleanupWarning } : details,
    cleanupWarning ? message + '\n' + cleanupWarning : message), isError: true };
}
export const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
