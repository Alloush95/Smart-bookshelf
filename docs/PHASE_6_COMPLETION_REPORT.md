# Phase 6 backend completion report

The branch started this work with Steps 1–6.2 complete and 365 previously verified tests across 33 files. Nine additional routes bring the implemented total to 46. The three planned routes outside that total are both physical registration writes and borrowing cancellation. The implemented event action supports offered removal selection and invalid detection dismissal. Full Phase 6 implementation and its full physical registration-to-return workflow remain blocked.

| Step | Remaining scope | Status |
|---|---|---|
| 6.3 | DELETE administrator device | Implemented. All 16 device tests passed on disposable PostgreSQL. |
| 6.4 | POST administrator section LED | Implemented timed ON. All 44 focused device, Locate and polling tests passed. Early OFF needs an acknowledged firmware protocol. |
| 7 | POST section registration, POST registration completion, GET registration detail | Read-only detail verified by one focused test. Writes blocked on progression, attribution and abandonment rules. |
| 8 | PATCH copy, POST copy archive | Implemented. Five focused copy tests passed on disposable PostgreSQL, including three checkpoint evidence regressions. |
| 9 | GET event list and detail, POST event resolution | Implemented reads, offered removal selection, and audited dismissal. Two focused tests passed. Other decisions and clearing holds remain blocked. |
| 10 | POST borrowing cancellation | Blocked on the disposition of a copy whose open loan is cancelled while its physical presence is uncertain. |
| 11 | GET administrator dashboard | Implemented and verified on empty and populated data by one focused test. |
| 12 | Public SSE semantics and frontend refresh review | Reviewed all four publishers and documented administrator REST invalidation. Committed administrator removal selection reuses borrowing.pending. |
| 13 | Combined backend integration verification | Supported path passed from operator login through hierarchy, simulated controllers, maintenance, retirement, replacement, dashboard and logout. The physical-registration-to-return path remains blocked at registration. |
| 14 | Independent audit and final disposable-database verification | Source and contract review complete for the implemented subset. Full suite passed. Phase completion remains blocked. |

Use the implemented route reference as the endpoint inventory. Only verified disposable PostgreSQL receives test writes. The owner performs all Git and GitHub writes.

## Implemented endpoint inventory

The [API contract](API_CONTRACT.md#implemented-route-reference) lists all 46 implemented endpoints. This work adds nine:

| Method and path | Behavior |
|---|---|
| `DELETE /api/v1/admin/devices/{deviceId}` | Soft retirement and replacement eligibility. |
| `POST /api/v1/admin/sections/{sectionId}/led` | Queues the existing timed ON pulse. |
| `GET /api/v1/admin/registrations/{registrationId}` | Reads persisted registration progress. |
| `PATCH /api/v1/copies/{copyId}` | Corrects an eligible recorded section assignment and places affected sections on hold. |
| `POST /api/v1/copies/{copyId}/archive` | Archives an eligible copy with administrator attribution. |
| `GET /api/v1/admin/weight-events` | Lists bounded, filtered event summaries. |
| `GET /api/v1/admin/weight-events/{weightEventId}` | Reads persisted measurement, candidate, association and audit evidence. |
| `POST /api/v1/admin/weight-events/{weightEventId}/resolve` | Selects a verified offered removal set or dismisses an invalid detection. |
| `GET /api/v1/admin/dashboard` | Reads bounded operational counts from one database snapshot. |

## Audit and handover

- Administrative writes reauthorize in their transaction. Weight-sensitive writes take the shared resolution lock. Copy and maintenance writes avoid waiting on a conflicting Copy or Device lock while holding Section locks.
- The software preserves previous assignments in persisted audit snapshots. Shelf deletion checks both device and copy assignment history. Recorded and effective device health remain distinct.
- Injected failures verified rollback of retirement, maintenance, copy archiving and event dismissal. Concurrent retirement and event dismissal retries preserve one final audit decision. Verified offered removal selection publishes the existing public pending event after commit.
- Retired devices fail the current controller authorization check. Heartbeat updates filter on active devices, readings and acknowledgements recheck activity under Device locks, and command polling filters active assignments in its database snapshot.
- Physical LED OFF and early cancellation need a controller acknowledgement protocol that can establish the actual effect. Device credential provisioning remains a separate operator action. The REST refresh matrix documents what clients can recover on reconnect and which state is visible only in administrative views.
- A PostgreSQL driver deprecation warning appeared during relational event-detail verification with the current dependency version. The focused tests passed. Dependency vulnerability status remains unverified because npm returned `ENOTFOUND` for the registry.

## Final verification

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

The corrected subset is safe to preserve in a partial Phase 6 checkpoint. Full Phase 6 merge readiness remains blocked on the four outstanding designs. The repository owner controls commit, push, PR and merge decisions.

Final read-only Git inspection showed `feature/backend-admin` even with its locally recorded upstream, with 12 modified tracked files, five untracked files and no staged changes. The implementation introduced no schema, migration, dependency, lockfile, frontend or firmware changes.

## Physical registration decision

The existing registration fields store the initiating Admin and selected before/after reading IDs. They do not authorize a later sensor request to act as that administrator. Ingestion puts both stable registration observations and unsafe observations into `review_required`, without a durable per-reading registration attribution. Starting a session would also block the section indefinitely if a client vanished, because there is no approved abandonment writer with an audit actor. Approve an authenticated advancement and expiry workflow that can prove the selected before/after readings and release abandoned sessions with durable attribution. An alternative is an explicitly authorized backend actor and persisted reading attribution. Neither a sensor credential nor an Admin foreign key substitutes for the live transaction-bound proof used by business audits.

An option for review is to require authenticated advancement after each capture, including an explicit finalization replay after a stable post-add reading arrives. The contract would define attribution to an active registration, require freshness and contiguous sequence checks under lock, and specify who can expire a session after a bounded deadline. Fully asynchronous finalization instead needs a durable actor and an evidence link that survive session expiry and process restart.

## Physical reconciliation gap

The existing baseline fields identify a weight reading, not which physical copies were verified during reconciliation. A weight aggregate alone cannot distinguish equally weighted sets or establish the original location of a wrong-section return. Event dismissal deliberately leaves the section on hold. Approve a separate authenticated reconciliation contract that records the verified inventory assertion, identifies the exact current stable reading and assignment, and defines disposition of each pending reading or event. Revalidate that evidence and inventory under the existing resolution locks before clearing a hold. Administrative return selection and unmatched corrections additionally need explicit admissible evidence and state transitions for closed loans and wrong-section copies.

## Borrowing cancellation gap

The database permits cancelling a pending or confirmed loan that has no return record. The copy model offers available, awaiting borrower name, borrowed, and archived states. A cancellation without verified physical presence cannot safely assert availability, and keeping a borrowed or pending copy without an open loan breaks matching assumptions. Archiving the copy would remove a distinct inventory record from active circulation without an archival decision. Approve a copy disposition that remains represented and protected until verified reconciliation, or require verified presence in a supported reconciliation workflow before cancellation. An API that fabricates a return or silently changes physical availability remains outside scope.
