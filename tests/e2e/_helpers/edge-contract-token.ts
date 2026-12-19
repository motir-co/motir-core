// THE EDGE'S BEARER, as the acceptance lane sets it (Story MOTIR-11284).
//
// `GET /api/public/hosts/{host}` carries an `upstream` only for the caller that
// presents `Authorization: Bearer <MOTIR_EDGE_CONTRACT_TOKEN>`
// (`lib/publicAddresses/edgeContractToken.ts`). The lane's web server reads the
// variable and a spec presents it as its bearer, so both sides name ONE literal
// here rather than each spelling its own — the same shape as
// `E2E_AI_TO_CORE_SERVICE_TOKEN` in `./billing-push.ts`. Imports nothing that
// opens a database, so `playwright.acceptance.config.ts` can import it.

/** The edge's bearer: the web server's `MOTIR_EDGE_CONTRACT_TOKEN` and the spec's `Authorization`. */
export const E2E_EDGE_CONTRACT_TOKEN = 'e2e-acceptance-edge-contract-token';
