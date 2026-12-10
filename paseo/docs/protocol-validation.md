# Protocol Validation

The phone and web app check only the envelope of a daemon message. The daemon owns deep validation: it parses everything the app sends with Zod, and its test suite checks everything it sends against `WSOutboundMessageSchema`. Zod stays the source of truth for schemas and TypeScript types.

The reason is the phone. A full Zod parse of a 353 KB provider snapshot cost about 10.9 ms and 5.9 MB allocated on Hermes, and the generated validator that replaced it (zod-aot) added 13 MB to the bundle. The envelope check costs neither.

## Runtime path

`packages/protocol/src/validation/ws-outbound.ts` is the app boundary. It checks:

- the frame size against `MAX_WS_FRAME_BYTES`;
- that the envelope type is one this build knows (`pong`, `session`, `hello.rejected`, `session.token`);
- that a `session` message's inner `type` is one this build knows. Unknown types from a newer daemon are dropped, as the full parse dropped them.

It then runs the defaults pass (`outbound-defaults.ts`): it fills in what a parse would add (`.default()` leaves and the few normalising subtrees), walking only the paths that lead to one. An older daemon at the COMPAT floor may omit a field the schema defaults, and consumers rely on the value being there.

`hello.rejected` and `session.token` keep the full parse: they are tiny and steer authentication.

Node resolves `ws-outbound-node.ts` instead (the `node` export condition), which keeps the full Zod parse for the CLI and SDK.

## Contract C1

Two tests keep the split honest. Change one side, run both.

- `packages/protocol/tests/validation/ws-outbound-envelope.test.ts` (app side): for every outbound type and the captured fixtures, the envelope check plus the defaults pass gives the same result as `WSOutboundMessageSchema.parse`, including with each optional key removed.
- `packages/server/src/server/outbound-contract.ts` (daemon side): `sendMessageToSockets` checks every outbound message against `WSOutboundMessageSchema` under Vitest (or `PASEO_OUTBOUND_CONTRACT=1`) and throws `OutboundContractError` on a mismatch, so any server test that sends a malformed message fails. It is off in production.

## Schema purity

Message schemas are structural declarations. Do not put `.transform()`, `.catch()`, or `.preprocess()` on WebSocket message schemas: old apps parse with the schema they shipped with, and the defaults pass has to run each normaliser through Zod. If parsed data needs normalization, put it in an explicit consumer or post-validation pass.

Use `z.discriminatedUnion()` when every branch has a shared literal tag. The defaults pass picks union branches by their literal and enum fields, as a parse does.

Defaults are allowed only on primitive leaves. Do not place `.default()` on large arrays, item schemas, or big containers in outbound message schemas.
