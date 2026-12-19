# Conformance Suite POC

Proof-of-concept implementation of [conformance/RFC.md](../RFC.md) using zero runtime dependencies on Node.js 26+.

## Files

- `openapi.yaml`: Suite API covering the 9 methods from `conformance/RFC.md`.
- `cases/core.yaml`: 20 test cases covering wire names, tagged values (`$datetime`, `$date`, `$int64`, `$bytes`), URL escaping, SDK variable fallback/override, unknown response properties, declared `404` and `4XX` errors, undeclared status text, repeated and special-character query params, header params, colliding param/body names, `204` no-body, same-name method+subgroup (`projects.archive` / `projects.archive.restore`), nested array body with `200`/`201` response shapes, and `dnsRecords.getById` rich schemas.
- `runner.mjs`: Standalone runner implementing the mock HTTP server, JSON-lines stdio protocol, tagged value comparison, dependency-free YAML parser (RFC case subset), `--skip`, `--expect-fail`, and `--write-failures`.
- `ts-client.mjs`: Client program wrapping the generated TypeScript SDK via Node's native type stripping and `module.registerHooks`.
- `gen-ts/`: Generated TypeScript SDK output from `forge generate --target ts`.
- `expected-failures.txt`: Known genuine Forge TS gaps written by `--write-failures`.

## Reproduce

Requires Node.js >= 26 (provides `Temporal`, `JSON.rawJSON`, native TypeScript stripping, and `module.registerHooks`) and `forge`.

```sh
# 1. Generate the TypeScript SDK
forge generate --input conformance/poc/openapi.yaml --target ts --out conformance/poc/gen-ts

# 2. Run the suite (exits 1 while Forge TS has the two expected failures)
node conformance/poc/runner.mjs \
  --cases conformance/poc/cases \
  --client "node conformance/poc/ts-client.mjs"

# 3. Run with the checked-in expected-failures list (exits 0)
node conformance/poc/runner.mjs \
  --cases conformance/poc/cases \
  --client "node conformance/poc/ts-client.mjs" \
  --expect-fail conformance/poc/expected-failures.txt

# 4. Regenerate the expected-failures list
node conformance/poc/runner.mjs \
  --cases conformance/poc/cases \
  --client "node conformance/poc/ts-client.mjs" \
  --write-failures conformance/poc/expected-failures.txt
```

## Findings against Forge TS (`forge 0.5.0`)

18 of 20 cases pass. Two fail due to current `ts` target limitations:

1. **Special-character query parameters are omitted** (`projects.update`, `filter[status]`): `src/bin/forge/ts/client.rs` skips query parameters whose wire name does not pass `valid_name`.
2. **Header parameters are omitted** (`projects.update`, `X-Idempotency-Key`): the `ts` target does not emit `Location::Header` parameters on generated request types or operations.

Additionally, `forge` does not read `x-fern-sdk-variable`, so `orgId` is generated as a required path parameter on each method rather than a `ClientOptions` variable; `ts-client.mjs` resolves `call.path?.orgId ?? variables?.orgId` so both variable fallback and call override behave as the RFC specifies.
