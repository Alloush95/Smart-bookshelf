# Phase 6 backend completion report

The partial checkpoint shipped 46 implemented routes and 379 passing tests across 33 files. Step 7 brought the total to 49 with physical registration. Section reconciliation brought the total to 51. Advanced weight-event decisions extend the existing resolution route. Borrowing cancellation brought the total to 52. Automatic LED lifecycle management adds hardware payload profiles while keeping those routes. Arduino qualification remains open.

| Step | Remaining scope | Status |
|---|---|---|
| 6.3 | DELETE administrator device | Implemented. All 16 device tests passed on disposable PostgreSQL. |
| 6.4 | POST administrator section LED | Existing timed maintenance pulse remains separate from the gated Locate lifecycle. |
| LED lifecycle | Existing Locate, heartbeat, poll, and acknowledgement routes | Copy-specific leases and automatic release implemented for upgraded controllers. Simulated verification and real hardware qualification are separate. |
| 7 | Start, advance, read, and cancel physical registrations | Implemented, including authenticated progression and cancellation with retained evidence. |
| 8 | PATCH copy, POST copy archive | Implemented. Five focused copy tests passed on disposable PostgreSQL, including three checkpoint evidence regressions. |
| 9 | GET event list and detail, POST event resolution | Implemented reads, removal selection, original-section return selection, physical inventory restoration, and audited invalid-detection dismissal. |
| Reconciliation | GET section preview, POST section confirmation | Implemented physical inventory verification and an audited baseline reset with explicit reading dispositions. |
| 10 | POST borrowing cancellation | Implemented for eligible pending and confirmed loans with verified physical presence. |
| 11 | GET administrator dashboard | Implemented and verified on empty and populated data by one focused test. |
| 12 | Public SSE semantics and frontend refresh review | Reviewed all four publishers and documented administrator REST invalidation. Committed administrator removal selection reuses borrowing.pending. |
| 13 | Combined backend integration verification | The connected suite covers setup across two shelves through physical registration, Locate, confirmation, guarded LED release, and return using the same API-created inventory. |
| 14 | Independent audit and final disposable-database verification | Final backend integration verification passed. The backend is ready for an independent final audit. |

Use the implemented route reference as the endpoint inventory. Only verified disposable PostgreSQL receives test writes. The owner performs all Git and GitHub writes.

## Implemented endpoint inventory

The [API contract](API_CONTRACT.md#implemented-route-reference) lists all 52 implemented endpoints. This tranche of Phase 6 added these routes:

| Method and path | Behavior |
|---|---|
| `DELETE /api/v1/admin/devices/{deviceId}` | Soft retirement and replacement eligibility. |
| `POST /api/v1/admin/sections/{sectionId}/led` | Queues the existing timed ON pulse. |
| `GET /api/v1/admin/registrations/{registrationId}` | Reads persisted registration progress. |
| `POST /api/v1/admin/sections/{sectionId}/registrations` | Starts a registration with confirmed physical inventory. |
| `POST /api/v1/admin/registrations/{registrationId}/complete` | Captures the pre-add reading, records placement, or finalizes from fresh evidence. |
| `POST /api/v1/admin/registrations/{registrationId}/cancel` | Fails an abandoned or expired registration and places the section on hold. |
| `GET /api/v1/admin/sections/{sectionId}/reconciliation` | Previews recorded inventory, current sensor evidence, loans, and blockers without writing. |
| `POST /api/v1/admin/sections/{sectionId}/reconciliation` | Verifies the exact inventory assertion and reviewed evidence, establishes the baseline, and clears the hold. |
| `POST /api/v1/admin/borrowings/{borrowingId}/cancel` | Cancels an erroneous open loan with verified physical inventory and retains the hold. |
| `PATCH /api/v1/copies/{copyId}` | Corrects an eligible recorded section assignment and places affected sections on hold. |
| `POST /api/v1/copies/{copyId}/archive` | Archives an eligible copy with administrator attribution. |
| `GET /api/v1/admin/weight-events` | Lists bounded, filtered event summaries. |
| `GET /api/v1/admin/weight-events/{weightEventId}` | Reads persisted measurement, candidate, association and audit evidence. |
| `POST /api/v1/admin/weight-events/{weightEventId}/resolve` | Selects a verified offered removal or return, confirms restored inventory, or dismisses an invalid detection. |
| `GET /api/v1/admin/dashboard` | Reads bounded operational counts from one database snapshot. |

## Audit and handover

- Administrative writes reauthorize in their transaction. Weight-sensitive writes take the shared resolution lock. Copy and maintenance writes avoid waiting on a conflicting Copy or Device lock while holding Section locks.
- The software preserves previous assignments in persisted audit snapshots. Shelf deletion checks both device and copy assignment history. Recorded and effective device health remain distinct.
- Injected failures verified rollback of retirement, maintenance, copy archiving and event dismissal. Concurrent retirement and event dismissal retries preserve one final audit decision. Verified offered removal selection publishes the existing public pending event after commit.
- Retired devices fail the current controller authorization check. Heartbeat updates filter on active devices, readings and acknowledgements recheck activity under Device locks, and command polling filters active assignments in its database snapshot.
- Physical LED OFF requires the corresponding controller acknowledgement. Device credential provisioning remains a separate operator action. The REST refresh matrix documents what clients can recover on reconnect and which state is visible only in administrative views.
- A PostgreSQL driver deprecation warning appeared during relational event-detail verification with the current dependency version. The focused tests passed. Dependency vulnerability status remains unverified because npm returned `ENOTFOUND` for the registry.

## Partial checkpoint verification

The partial checkpoint review identified three corrections:

- Effective copy correction and archive reject queued readings even when referenced by a baseline pointer. They require trusted provenance for existing baselines and reject unresolved processed evidence beyond a verified anchor. Reassignment checks both sections. PostgreSQL cases for all three evidence types verify that rejected requests preserve all application rows, including audit history.
- The contract now records `POST /api/v1/sections/{sectionId}/led` as previously proposed and never implemented. The implemented administrative route continues to queue only the existing timed ON pulse.
- Malformed mixed-case admin URLs return the existing sanitized error with `Cache-Control: no-store`. The focused regression checks registration and event detail URLs.

- **379 passing tests across 33 test files**, comprising 374 host tests and five seed tests. This includes the previous 375-test baseline and all four checkpoint regressions, which also passed in a separate focused run. No failures, cancellations or skips in the final run.
- Prisma validation passed. The three existing migrations deployed successfully and reported up to date on the two disposable PostgreSQL 17 databases. Read-only fingerprints of the original development volume matched before and after the full run.
- JavaScript syntax passed for 95 files. Tracked and new-file whitespace checks passed. All 57 fenced JSON examples parsed and method-plus-path comparison matched 46 implemented routes. The schema inventory remains 15 models, 11 enums and three migrations. Four public SSE event types remain.
- The supported combined test used actual HTTP login and writes, an explicitly provisioned test controller, heartbeat and queued readings, LED polling and acknowledgement, retirement and replacement, dashboard counts and logout. Existing simulator regressions also covered borrowing and returning against their controlled fixtures. The combined test did not verify physical registration or a live Arduino or React deployment.

## Files and review status

Created the completion report, `src/controllers/admin-operations.controller.js`, and `src/services/admin-copy.service.js`, `admin-dashboard.service.js`, and `admin-weight-event.service.js` under the backend.

Modified the API contract, backend README, admin device controller, admin authentication and metadata routers, admin device, hierarchy deletion and section services, device command and health services, weight-resolution service, and `tests/integration/admin-device.test.js`.

The corrected subset was preserved in the partial Phase 6 checkpoint. The repository owner controls commit, push, PR and merge decisions.

Final read-only Git inspection showed `feature/backend-admin` even with its locally recorded upstream, with 12 modified tracked files, five untracked files and no staged changes. The implementation introduced no schema, migration, dependency, lockfile, frontend or firmware changes.

## Step 7 physical registration

The start audit records the sensor assignment and previous reading boundary. An exclusive active session, database timestamps, ordered reading evidence, and the explicit before/after references identify the reviewed interval. Ingestion leaves registration progress and its actor to authenticated administrator requests. Finalization writes the copy, registration, reading dispositions, verified baseline and business audits together. Controlled removal, confirmation, and return exercise the new baseline through ordinary matching.

The operator confirms physical inventory and placement. The sensor evidence establishes the measured change, and the system cannot independently count books with the same aggregate weight. A pristine section must start before its first reading and produce stable zero before placement. Contradictions or observations beyond the bounded evidence window require cancellation and reconciliation. Expiry alone performs no writes. No live hardware, frontend, or unattended progression was verified.

The full Step 7 regression run passed **382 tests across 33 files** (377 host and five seed), including the 379-test checkpoint baseline. There were no failures, cancellations or skips. Prisma validation passed, and the three existing migrations deployed and reported up to date on both disposable PostgreSQL databases. The original development volume's read-only content fingerprints matched. Syntax checks passed for 96 JavaScript files, 54 JSON contract examples parsed, and the 49 documented method-and-path pairs matched the route definitions. Whitespace checks passed.

The final focused rerun passed all three registration tests, including same-administrator reauthentication, cancellation of a commissioned registration with retained evidence, and audit rollback. The PostgreSQL driver emitted its existing concurrent-query deprecation warning during the tests.

## Section reconciliation

The confirmation binds the previewed inventory and evidence to the operator's exact copy and reading sets. The write rechecks eligibility under the shared weight-resolution and Section locks. It records the actual administrator, sensor, copy identities, reading dispositions, and old and new baselines. Reviewed unsafe observations remain in history as ignored and are excluded from trusted ordering. Delayed observations that predate reconciliation require review. Existing ordinary matching resumes from the audited anchor. Reconciliation preserves every copy, loan, and event record.

The workflow confirms agreement with recorded inventory. It cannot infer book identity from aggregate weight. Previews exceeding 32 entries in any evidence or inventory collection block confirmation. Genuine unresolved events require a separate decision before reconciliation.

The full regression run passed **386 tests across 33 files** (381 host and five seed), including the 382-test Step 7 baseline, with zero failures, cancellations or skips. All four focused tests passed again on disposable PostgreSQL. The cases covered empty and populated inventory, open loans, retired-sensor and cancelled-registration recovery, archival, outdated snapshots, live ingestion, audit rollback, and ordinary removal, confirmation and return. The driver emitted its existing concurrent-query deprecation warning.

Prisma validation and deployment of all three existing migrations passed, and both disposable databases reported up to date. The original development volume's read-only content fingerprint matched. Syntax passed for 97 JavaScript files, 55 JSON contract examples parsed, all 51 documented method-and-path pairs matched route definitions, and whitespace checks passed. Testing used simulated controllers. No schema, dependency, frontend, firmware or SSE contract changes were required.

## Advanced weight-event resolution

The existing resolution endpoint now accepts an explicitly verified offered return combination when all selected copies are originally from the detecting section. The transaction repeats the complete search, checks the persisted offer and registered weights, and uses the existing borrowing closure and baseline update. It preserves candidate combinations and emits existing return notifications after commit. Audited replays verify the persisted associations and loans and emit no additional notifications.

The restoration action closes a wrong-section or unmatched event as `dismissed` with reason `physical_inventory_restored` when a fresh reading and the operator's exact copy IDs confirm the recorded section has been physically restored. It keeps the section on hold until separate reconciliation. No loan is closed by restoration. The operator returns a misplaced copy to its original section after reconciling the detecting section.

Legacy ambiguous returns without captured candidate weights cannot be selected. Physical restoration remains available when the recorded inventory has actually been restored and verified. Persistent discrepancies and unsupported event states remain unresolved.

Backend changes are under `software/backend/`.

- `src/controllers/admin-operations.controller.js` validates the two new actions on the existing endpoint.
- `src/services/admin-weight-event.service.js`, `src/services/admin-reconciliation.service.js`, and `src/services/admin-section.service.js` verify, audit, and hold restored sections.
- `src/services/weight-detection.service.js`, `src/services/weight-matching.service.js`, and `src/services/weight-resolution.service.js` revalidate and resolve offered original-section returns.
- `tests/integration/admin-device.test.js` covers the new actions. `tests/integration/unresolved-weight-event.test.js` verifies that newly recorded ambiguous offers include exact registered weights.

The backend `README.md`, `docs/API_CONTRACT.md`, and this report document the workflow.

The final full regression run passed **390 tests across 33 files** (385 host and five seed), including the 386-test baseline. The four focused cases also passed separately. They covered confirmed and unconfirmed loan closure, retries, stale and incomplete offers, foreign and mixed sets, conflicting later observations, audit rollback, exactly-once post-commit return notifications, wrong-section recovery, and unmatched restoration. The tests used simulated controllers.

Prisma validation and deployment of all three existing migrations passed on two disposable PostgreSQL databases, both reporting up to date. The original development volume's read-only content fingerprint matched. Syntax passed for 97 JavaScript files, 57 JSON contract examples parsed, all 51 method-and-path pairs matched route definitions, and whitespace checks passed. The existing PostgreSQL driver deprecation warning remains. Git inspection was read-only. There are 12 modified tracked files and nothing staged.

## Borrowing cancellation

An authorized administrator can cancel an erroneous open loan when the section is on a timed administrative hold and a fresh observation supports the exact confirmed inventory with the target copy included. The original borrowing, borrower name, removal event and reading history remain intact. The copy becomes available, and matching stays blocked until a separate reconciliation uses an observation measured and received after cancellation. Identical retries return the stored receipt. The operation creates no return event or SSE notification.

The existing Section hold endpoint records a database-clock boundary against the current baseline. On a section already held without a timed manual boundary, an explicit request records that boundary if there is an open loan. Established hold retries keep the original timestamp. Cancellation remains blocked when inventory cannot be verified or the existing 32-entry evidence limits are exceeded.

The implementation adds `software/backend/src/services/admin-borrowing.service.js`. It updates `src/routes/admin-auth.routes.js`, `src/controllers/admin-operations.controller.js`, `src/services/admin-section.service.js`, `src/services/admin-reconciliation.service.js`, `tests/integration/admin-device.test.js`, and `tests/integration/admin-section.test.js` under `software/backend/`. The API contract, backend README, and this report document preview reuse, the cancellation receipt, and subsequent reconciliation.

The final regression run passed **394 tests across 33 files** (389 host and five seed), including the 390-test baseline. The four focused cancellation tests and manual-hold audit test also passed separately. They covered pending and confirmed loans, absent and equal-weight substitute inventory, unsafe evidence, concurrency, audit rollback, and ordinary borrowing and return after fresh reconciliation. Testing used simulated controllers.

Prisma validation and deployment of all three existing migrations passed, and both disposable PostgreSQL databases reported up to date. The original development volume's read-only content fingerprint matched. Syntax passed for 98 JavaScript files, 58 JSON contract examples parsed, all 52 documented method-and-path pairs matched route definitions, and whitespace checks passed. Git inspection was read-only. There are nine modified tracked files and one untracked implementation file, with nothing staged.

## Automatic Locate LED lifecycle

Upgraded logical LEDs are enabled by `SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS`. The JSON UUID list is checked against existing controller provisioning and defaults to legacy behavior on absent or invalid configuration. The existing Locate route issues copy-specific ON leases. Online heartbeat prepares at most one command for each lease revision from committed borrowing evidence. Polling remains read-only. Generation and revision checks suppress stale delivery and acceptance. Maintenance uses the 10-second pulse and retirement accounts for potentially illuminated leases.

The initial timer runs for 30 seconds from controller application. A validated removal replaces it with removal resolution plus 120 seconds. Confirmation requests release on the next heartbeat without an intentional delay. An unconfirmed return sets the deadline to return resolution plus 10 seconds, with a further 30-second delivery window for overdue guarded shutoff. Timeout leaves the loan untouched. Command preparation failure leaves borrowing confirmation and return committed. The four public SSE event types are unchanged.

Changed backend files under `software/backend/` are `src/services/locate-lease.service.js` (new), `src/services/device-command.service.js`, `src/services/admin-device.service.js`, `src/controllers/device.controller.js`, `src/middleware/device-auth.js`, and `tests/integration/admin-device.test.js`. The API contract, backend README, and this report document the new hardware profiles and cutover.

The Arduino team must qualify the local timer, UTC conversion, persistent generation tracking, GPIO acknowledgement, and online cadence before enabling any physical LED. A missed update follows the installed local fail-safe timer. A late command cannot revive an expired lease. Autonomous timer expiry without a hardware acknowledgement creates no backend physical OFF claim.

The final rerun passed **399 tests across 33 files** (394 host and five seed), including the 394-test baseline. All five focused LED tests also passed separately. They verified the four scenarios with simulated controllers, including the 20-to-140-second pending timer example, overdue return delivery, a fresh backend process, forced command-write failures, legacy capability gating, acknowledgement replay, and generation ordering.

Prisma validation passed and all three existing migrations deployed successfully on both disposable PostgreSQL databases, which reported up to date. The original development volume's read-only fingerprint matched before and after the full run. Syntax passed for 99 JavaScript files, 62 JSON examples parsed, all 52 documented route pairs matched their definitions, and whitespace checks passed. The checkout has eight modified tracked files and one untracked implementation file, with nothing staged.

## Final end-to-end backend integration

The checkout started clean on `feature/backend-admin` at `064cc58ee928e3810feb18a706d57c966368cf60`. A read-only remote lookup confirmed the same commit.

One connected case was added to [the existing admin-device integration suite](../software/backend/tests/integration/admin-device.test.js). It provisions the test administrator through the existing account service, then uses HTTP for login, bookcase creation, two shelves with two sections each, device registration, authenticated heartbeats, and reconciliation of all four initial baselines. It uses two measured before/after registrations and verifies exact registered weights, availability, assignments and audit attribution. The controller credential and capability lists are test-process configuration. Direct PostgreSQL reads verify outcomes. Existing test infrastructure owns disposable setup and cleanup.

The same API-created inventory is searched, located, removed, confirmed, and returned. The simulated controller applies and acknowledges the upgraded ON, pending deadline, and guarded OFF commands. The existing controlled processor resolves weight readings and creates the removal and return records. The test verifies pending, confirmed, and returned SSE notifications, REST snapshot recovery across an SSE disconnect, repeat confirmation, history, restored availability, and the final baseline reading.

| Existing coverage reused in the regression |
|---|
| `admin-device.test.js` covers the four LED scenarios, legacy capability gating, superseded commands, failed command writes, and recovery in a fresh backend process. |
| `admin-device.test.js` and `unresolved-weight-event.test.js` cover ambiguous removal and return decisions, wrong-section restoration, reconciliation, and preservation of unresolved evidence. |
| `admin-device.test.js` covers failed and cancelled registrations, incorrect borrowing cancellation followed by fresh reconciliation, copy correction and archival, and device retirement and replacement. |
| `weight-reading.test.js`, `polling.test.js`, `pending-borrowings.test.js`, and `weight-http-harness.test.js` cover reading order and retries, heartbeat recovery, concurrent requests, authorization, SSE reconnect and REST refresh, restart recovery, and rollback. |

This verifies the backend with simulated controllers and direct HTTP clients. Integrated browser workflows and physical Arduino calibration, clock conversion, GPIO execution, power-loss behavior and acknowledgement still require real system verification.

The clean checkpoint passed **399 tests** (394 host and five seed). The connected test passed independently and the final full run passed **400 tests across 33 files** (395 host and five seed), with zero failures, cancellations or skips. No backend defects were reproduced. The existing PostgreSQL driver concurrent-query deprecation warning remains.

Prisma validation passed. All three existing migrations deployed successfully on both clean disposable PostgreSQL databases, which reported up to date. The stopped development volume's read-only content fingerprint matched before and after the runs. Syntax checks passed for 99 JavaScript files, 62 documented JSON examples parsed, and all 52 documented routes matched their method and path in code. The schema remains at 15 models and 11 enums, and four public SSE event types remain. Whitespace checks passed. The API contract and production source were unchanged from the verified checkpoint.

The working tree contains two modified tracked files, this report and `software/backend/tests/integration/admin-device.test.js`. There are no new files and nothing staged. Git and GitHub inspection remained read-only.

## Independent audit correction P6-01

The correction started from clean checkpoint `e4e1bcb7745d93090455b5db91020b1a1cb9bec9` on `feature/backend-admin`. The two orderings in the new PostgreSQL regression both reproduced the defect on the original resolver. With one valid original-section return queued per section, the first invocation stopped with `FOREIGN_READING_PENDING` for whichever section went first. The guard treated every foreign queued reading as potentially hiding a removal, even when both were independent returns.

The resolver still locks the other sections without waiting under the shared resolution advisory lock. It now checks a sole pending foreign observation per section using the existing global matcher and loan provenance checks. An exception requires a complete, unique return to that foreign section with eligible copies disjoint from the local match and valid original-section loan evidence. Closing that foreign loan set can only remove separate candidates. It cannot change or create the local match. The proof does not write foreign readings or loans. Extra queued observations, incomplete or ambiguous matches, wrong-section alternatives, and unsafe or unresolved evidence still defer resolution. Each successful return retains its own atomic write and publishes SSE after commit.

Focused regressions cover both section orders, read retry, concurrent processing, rollback, preserved historical associations, post-commit SSE, and rejection of extra, ambiguous, wrong-section, incomplete, or held foreign evidence. Administrator selection for ambiguous returns keeps its strict foreign-evidence guard. The wire contracts, database schema, dependencies, and controlled queue entry point are unchanged. P6-02, P6-03, and P6-04 remain open.

The final targeted run passed all six new regressions and the existing administrator return-selection regression. The matching, queue, and return suites passed 52 tests.

The final full run passed **406 tests across 33 files** (401 host and five seed), with zero failures, skips, or cancellations. Prisma validation passed, and all three existing migrations deployed successfully to clean disposable PostgreSQL 17 databases. Both the main integration and seed databases reported up to date. The disposable resources were removed, and the original development volume's read-only content fingerprint matched before and after the runs. All 99 JavaScript files passed syntax checks, 62 documented JSON examples parsed, all 52 route pairs matched their definitions, and whitespace checks passed. The checkout has five modified tracked files, with no staged or untracked files.

## Independent audit correction P6-02

The correction started on clean `feature/backend-admin` at `0ee1f0fa63b0536aad0695a68bdcb039c684f7dd`. The new HTTP regression verified that 34 authenticated stable readings during a hold left 33 observations besides the eligible anchor. Final reconciliation returned `409 RECONCILIATION_BLOCKED` with `EVIDENCE_LIMIT_EXCEEDED` and there was no supported way to reduce the backlog. The test failed on the original implementation at the missing historical review offer.

The existing reconciliation GET now offers the oldest eligible historical evidence, up to 32 at once, with a separate token. The existing POST accepts the explicit `review_history` operation. It reauthorizes the administrator in the transaction, locks the section, sensor, inventory and affected readings, and checks the exact offered evidence again. Appended observations outside the selected prefix do not invalidate the selection. Protected and processed rows are excluded. Application of a batch preserves all measurements and changes only the selected dispositions to `ignored`, with individual reading audits and a section audit recording the authenticated actor and review boundary. A duplicate request writes nothing. No batch clears the hold, advances the baseline, changes loans or inventory, or emits SSE.

Final confirmation still requires the complete inventory and evidence snapshot. Its anchor must now also be measured and received after the last historical batch. The API contract documents the 34-reading recovery sequence, including the fresh anchor and final physical inventory verification. The original caps on inventory, open loans, event evidence, and processed or protected readings remain. Excess in those collections can still block the existing final workflow and this operation does not retire or hide it.

Three focused PostgreSQL cases cover ordinary recovery after HTTP overflow, three bounded batches for a 100-reading backlog, incoming observations and concurrent retries, authentication and selection errors, audit rollback, and preservation of protected evidence and unresolved events.

## Independent audit finding dispositions

| Finding | Disposition |
|---|---|
| P6-01 | Corrected and regression-tested for independent simultaneous returns. |
| P6-02 | Corrected and regression-tested for eligible historical reading backlogs. The separate reconciliation collection limits still apply. |
| P6-03 | Documentation corrected. Upgraded generations protect delivery and actuation, and old command rows can still accumulate. The controlled university lab accepts this limitation. Agree on a request-rate or command-creation limit before wider deployment. |
| P6-04 | Documentation corrected. Controller retry guidance now points to administrator-only reconciliation, bounded historical review, and final confirmation. Automatic stream and sequence resets remain unavailable. |

The previously verified baseline is 409 tests across 33 files. The documentation-only corrections are ready for independent follow-up audit.

## Follow-up audit correction F01

The correction started from clean checkpoint `10db27c73b9a2a2f51e98b2b45c662cd0b049c58`. The two PostgreSQL HTTP regressions both failed on the original resolver with `FOREIGN_READING_PENDING` when each section queued a 350 g or 450 g correct-section return followed by an unchanged reading. The prior guard rejected the second pending observation before checking what it represented.

The resolver now proves the foreign head using the existing classifier and complete global matcher, then checks the entire sensor tail in PostgreSQL for continuity, chronology, assignment, provenance and weight. Queued weights must remain within noise tolerance of the fixed return weight or verified baseline. If the preceding queue invocation already processed the return, the proof accepts unchanged work against that verified baseline. This allows progress when queue invocations stop at their work budget. The existing advisory and section locks protect the proof through commit, and the sensor lock is taken without waiting. Foreign evidence is untouched. Ordinary queue processing owns all dispositions, loan and baseline changes, and post-commit SSE.

The proof checks every tail row through the last queued observation and has no separate reading-count cap. Matching bounds and the transaction budget still apply. Gaps, cumulative drift, unsafe evidence and competing matches continue to defer. Tests cover both processing orders, a 102-reading foreign tail and its final sample, noise tolerance, unchanged dispositions, an ignored unstable observation, unsafe records, and post-commit SSE. F02 remains open.

All four focused F01 tests passed. The matching, classification, queue, and return suites passed 66 tests. The full regression passed **413 tests across 33 files** (408 host and five seed), with zero failures, skips, or cancellations. Prisma validation passed and all three existing migrations deployed to both clean disposable PostgreSQL 17 databases, which reported up to date. The disposable resources were removed and the stopped development volume's before and after read-only fingerprints matched. Syntax passed for 99 JavaScript files, 62 documented JSON examples parsed, all 52 route pairs matched their definitions, and whitespace checks passed. The checkout has six modified tracked files, with nothing staged or untracked.

All three focused tests passed. The affected suites passed 91 tests. The full regression passed **409 tests across 33 files** (404 host and five seed), with zero failures, skips, or cancellations. Prisma validation passed and all three existing migrations deployed to both clean disposable PostgreSQL 17 databases, which reported up to date. The disposable resources were removed and the stopped development volume's read-only fingerprint matched before and after the runs. All 99 JavaScript files passed syntax checks, 62 documented JSON examples parsed, all 52 route pairs matched their definitions, and whitespace checks passed. The schema remains at 15 models and 11 enums with three migrations, and the application still publishes four public SSE event types. The working tree includes six modified tracked files and nothing staged or untracked.

## Follow-up audit correction F02

F02 uses administrator-configured per-section capacity, independent of copy count and measured present weight. The fourth migration adds nullable capacity without assigning a hardware rating to legacy inventory. It also stores the verification cutoff for overload, sensor fault, and commissioned capacity changes. The global setting remains a labeled legacy fallback. Explicit configuration is required before administrative sensor assignment and replacement. Registration, finalization and effective relocation validate reserved weight under the existing transaction locks. Borrowed copies continue to reserve weight.

Protocol-valid overweight observations persist for review and consume their sequence. Sensor error heartbeats place the section on hold. Healthy heartbeat and valid ingestion alone leave the hold intact. Remove excessive load, cancel an interrupted registration when applicable, and use fresh evidence for reconciliation. Physical calibration and overload protection remain hardware responsibilities.

Reconciliation now verifies complete inventory and exposes bounded checklist pages with a consistency token. Large physical confirmations use a count and digest of independently verified identities. The audit retains the final decision and bounded identity records. Matching excludes consistent candidates heavier than target plus tolerance before applying the existing search bounds. The measured 33-copy reproduction and oversized matching remain separate from sensor capacity, prospective hardware ratings, and existing evidence review limits.

The eight focused F02 cases and the 151 affected integration tests passed. The full regression passed **421 tests across 33 files** (416 host and five seed), with zero failures, skips, or cancellations. All four migrations deployed and reported up to date on both clean disposable PostgreSQL databases. Prisma validation, 100 JavaScript syntax checks, 62 documented JSON examples, and all 52 route pairs passed. The stopped development database's read-only fingerprint matched before and after the runs. The disposable resources were removed. The backend retains 15 models, 11 enums and four public SSE event types. F02 is ready for independent follow-up verification.

## Final focused audit corrections

Against the original services at `38202eee`, nine of 13 new HTTP cases failed. Four initial registration transitions continued after a sensor error and an online heartbeat, including finalization from pre-fault readings. A capacity reduction accepted the old measurement. Cancellation and restoration accepted a changed digest confirmation count with both 3 and 33 copies. The four commissioned registration controls passed.

- Registration now distinguishes a pristine commissioning hold from a persisted verification cutoff. The locked eligibility and observation checks prevent an interrupted registration from establishing a baseline. Tests cover faults before and after capture, after placement and immediately before finalization. Each recovery cancels the session, verifies restored inventory with a fresh reading, reconciles and completes a new registration.
- Commissioned capacity reductions require both measurement and receipt to be fresh and strictly after the cutoff. The old reading returns 409 `SECTION_CAPACITY_MEASUREMENT_UNVERIFIED`. Fresh evidence permits the reduction and an identical retry leaves the audit and boundary unchanged.
- Cancellation and restoration audit the confirmation mode, reading, count, inventory digest and original snapshot for digest requests. Replay compares the committed evidence and returns 409 on changes. Cancellation receipts use stored values. Legacy explicit lists remain replayable and incomplete legacy digest records return 409. Tests include concurrent requests, forced audit rollback, unchanged state on retries and SSE silence.

All 15 focused tests and 146 affected integration tests passed. The full regression passed **436 tests across 33 files** (431 host and five seed), including the previous 421 tests, with zero failures, skips or cancellations. Focused and affected runs overlap the full suite. Prisma validation passed and all four migrations deployed to clean disposable PostgreSQL 17 databases. Both host and seed schemas reported up to date. All 100 JavaScript syntax checks, 62 documented JSON examples, 52 route pairs and whitespace checks passed. The backend retains 15 models, 11 enums and four public SSE event types. The disposable project was removed and the stopped development volume's read-only content fingerprints matched.

The PostgreSQL driver concurrent-query deprecation warning remains. Dependency advisories remain unverified. These corrections are ready for targeted independent verification.

## Final merged checkpoint

[PR #7](https://github.com/Alloush95/Smart-bookshelf/pull/7) merged verified feature commit `c41a3dd2aaa570a12e50539e7850bb3438662239` into `main` at `76dad3201d8575b01aa18e883b724131f1f2aa00`. Both commits have Git tree `34808fcf0d3169a398a7476419404cc75fc7d976`.

Before the merge, the first targeted run passed 11 of 15 tests. Four recovery previews returned `UNSAFE_READING_EVIDENCE` after the backend correctly blocked interrupted registrations. Four consecutive focused reruns and the complete suite passed. The root cause remains unresolved. The observation did not recur during local post-merge verification.

Local post-merge verification passed. `GET /api/health` returned HTTP 200. All 15 focused tests passed on the first run. The complete suite passed **436 tests across 33 files** (431 host and five seed), with zero failures, skips or cancellations. The focused tests are included in that total. All four migrations deployed successfully to clean disposable PostgreSQL 17 databases.

The development database remained stopped. Its read-only SHA-256 content fingerprint was identical before and after verification (`a0cab43d88529282fc5f5a42739f99106df2703fb9596561e3e637be67ebc844`). The disposable project was removed and the working tree was clean at that checkpoint. These are the recorded post-merge results. DOC-01 made documentation changes only and did not rerun the tests.
