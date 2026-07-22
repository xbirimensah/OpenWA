# Bridge-hybrid foundation TDD evidence

## Source and scope

Source design: [`docs/bridge-hybrid-design.md`](../bridge-hybrid-design.md). This Phase 2 slice adds
only generic canonical-identity projection and an opt-in, read-only agent-context endpoint. It does
not add annotations/transcription, local-agent behavior, outbound sends, or integrations.

## User journeys

- As a scoped API consumer, I can obtain a small context for one selected inbound message without
  receiving raw metadata, media, an arbitrary message search, or send capability. The fixed history
  window includes that trigger but excludes messages with a later WhatsApp event timestamp.
- As a scoped API consumer, I receive only the quote/current-reaction context and aggregate persisted
  receipt status; only the `quotedMessage` and `reactions` paths of the row's metadata are extracted
  in SQL, never the metadata document, media, or a fallback body.
- As an operator, I can keep this surface absent unless `AGENT_CONTEXT_ENABLED=true` is explicitly
  set.
- As a consumer of WhatsApp identities, I receive a canonical phone JID when a persisted LID mapping
  is known and an explicit unresolved-LID state when it is not.

## RED and GREEN evidence

The initial focused test run after adding tests failed because the new implementation modules did
not exist. After implementation, a repository mock exposed a missing defensive context cap; the
service now slices its result as well as requesting a database-level `take`.

| Guarantee                                                                                                                                                            | Test                                                                    | Result |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------ |
| Phone, resolved LID, unresolved LID, and special JIDs project safely                                                                                                 | `src/engine/identity/canonical-identity.spec.ts`                        | PASS   |
| Context is session/chat bounded, inbound-only, body capped, metadata unselected, and cross-session ids do not disclose existence                                     | `src/modules/agent-context/agent-context.service.spec.ts`               | PASS   |
| History includes the selected trigger, uses WhatsApp timestamp, excludes post-trigger/backfilled and ambiguous same-second events, and falls back only if absent     | `src/modules/agent-context/agent-context.service.spec.ts`               | PASS   |
| Resolved phone/LID aliases and both direct-user JID dialects share a capped same-session bucket, while unresolved LIDs remain isolated                               | unit regression plus `test/agent-context.e2e-spec.ts`                   | PASS   |
| Quote/current-reaction context is read from scalar metadata paths only, bounded, canonicalized and validated; PostgreSQL and SQLite paths; read failure is fail-soft | `src/modules/agent-context/agent-context.service.spec.ts`, endpoint E2E | PASS   |
| Feature defaults off and requires exact `true`                                                                                                                       | `src/config/feature-flags.spec.ts`                                      | PASS   |
| Enabled API is viewer-readable, session-scoped, six-entry bounded, GET-only, and feature-gated                                                                       | `test/agent-context.e2e-spec.ts`                                        | PASS   |

## Verification

Re-run on the fork after rebasing onto upstream v0.35.0 (exact counts in the fork handoff report):

```bash
npx jest --runInBand src/engine/identity/canonical-identity.spec.ts src/config/feature-flags.spec.ts src/modules/agent-context
npx jest --config test/jest-e2e.json --runInBand test/agent-context.e2e-spec.ts
npx jest src/modules/auth/capability-route-coverage.spec.ts src/modules/auth/chat-scope-coverage.spec.ts --testPathIgnorePatterns=/node_modules/
npx tsc --noEmit && npm run lint && npm run build
```

On the fork the route carries `messages:read`, so a key blocked from that capability is refused, and it
is not `@ChatScoped`, so the guard's default deny refuses a chat-restricted key. A session allow-list
mismatch answers `403`, as upstream does for every session-scoped route.

This evidence covers only the generic Phase 2 foundation; local bridge adapters and deployment-specific integrations remain out of scope.
