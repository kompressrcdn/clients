# SDK development

Use a checkout of [kompressrcdn/clients](https://github.com/kompressrcdn/clients) with Node.js 24 for development tooling. The published package supports Node.js 22 and later. CI installs development dependencies on Node 24 before running the suites on each supported runtime. From `sdk-js`:

```sh
npm ci --ignore-scripts
npm run verify
```

Verification builds ESM/CommonJS outputs, checks TypeScript, runs local HTTP regressions and validates installed package imports, declarations and executable examples. It requires no live account.

From the repository root, run `node scripts/verify.mjs` after editing shipped SDK files. It checks the MCP integration with the packed local SDK. MCP's lockfile pins an exact npm version. For joint SDK and MCP changes, see the [repository contribution guide](https://github.com/kompressrcdn/clients/blob/main/CONTRIBUTING.md#js-sdk-and-mcp).

After building, optional memory checks are `node scripts/verify-large-file.mjs` for a file-backed upload and `node --expose-gc scripts/verify-bytes-memory.mjs` for bytes-input allocation. Both use local fixtures; neither is a service load test.

Keep examples, public types and API.md aligned with behavior. Use synthetic credentials and reserved example domains. See the [repository contribution guide](https://github.com/kompressrcdn/clients/blob/main/CONTRIBUTING.md).
