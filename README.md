# realtystack-mcp

This connector exposes real-estate tools via MCP. This source revision requires a caller bearer token, individually enables tools, and has no default upstream. The hosted deployment may differ.

## Tool list

One tool per RealtyStack `/v1` endpoint (from `realestate-api/openapi.yaml`; `/api/health` is intentionally not wrapped):

| Tool | RealtyStack endpoint | Description |
|---|---|---|
| `search_properties` | `GET /v1/properties` | Search property records by address, city/state/zip, or lat/long radius, with structural filters. |
| `get_property` | `GET /v1/properties/{id}` | Full detail for one property record by its RentCast id. |
| `avm_value` | `GET /v1/avm/value` | AVM sale-value estimate (point + range) with scored comparable sales. |
| `avm_rent` | `GET /v1/avm/rent` | AVM long-term-rent estimate (point + range) with scored comparable rentals. |
| `search_sale_listings` | `GET /v1/listings/sale` | Active (or inactive) for-sale listings with MLS + agent/office contact. |
| `search_rental_listings` | `GET /v1/listings/rental` | Active (or inactive) long-term rental listings. |

All 6 tools are read-only GETs, annotated `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }` — none of them write anything, and all of them reflect live, externally-changing real-estate data.

## Configuration

- `REALTYSTACK_MCP_CLIENT_TOKEN`: separately generated caller bearer token, at least 32 UTF-8 bytes. Missing or short values disable MCP access.
- `REALTYSTACK_MCP_ALLOWED_TOOLS`: comma-separated explicit tool names; empty by default.
- `REALTYSTACK_MCP_API_BASE_URL`: explicit origin, unset by default; remote origins require HTTPS and `REALTYSTACK_MCP_ALLOW_REMOTE_UPSTREAM=1`. Redirects are refused.
- `REALTYSTACK_MCP_PROXY_SECRET`: existing upstream proxy secret, separate from the MCP caller token.
- `REALTYSTACK_MCP_RATE_LIMIT`: per-IP, per-instance shaping, default 30 calls/hour; not a hard budget cap.
- `REALTYSTACK_MCP_LISTEN_HOST`: standalone bind host, default `127.0.0.1`.

A loopback API may itself call a metered provider. Flags do not authorize cloud workloads or expense. Existing clients must be migrated before restoration.

## Local verification

Run `npm run dev` on owned hardware. `npm run smoke` checks the protocol and skips a live lookup unless `SMOKE_ALLOW_REAL_LOOKUP=1` is set for an authorized workload. `REALESTATE_API_ROOT=/path/to/realestate-api npm run check:local` tests the connector against the real local API with networking denied by macOS sandbox. Do not push until automatic build triggers are verified disabled; hosted deployment requires authorization for the exact workload and expense.
