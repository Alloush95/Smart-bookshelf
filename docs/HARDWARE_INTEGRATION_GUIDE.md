# Smart Bookshelf hardware integration guide

## Contents

1. [Scope and ownership](#scope-and-ownership)
2. [System architecture](#system-architecture)
3. [Network bring-up](#network-bring-up)
4. [Logical identity map](#logical-identity-map)
5. [Provisioning a shelf](#provisioning-a-shelf)
6. [Controller credentials](#controller-credentials)
7. [Controller endpoint reference](#controller-endpoint-reference)
8. [Heartbeats and effective status](#heartbeats-and-effective-status)
9. [Weight readings](#weight-readings)
10. [Reliable reading delivery](#reliable-reading-delivery)
11. [Calibration and stability](#calibration-and-stability)
12. [Capacity and fault recovery](#capacity-and-fault-recovery)
13. [Weight processing](#weight-processing)
14. [LED polling](#led-polling)
15. [Command acknowledgements](#command-acknowledgements)
16. [Legacy timed pulse](#legacy-timed-pulse)
17. [Upgraded Locate leases](#upgraded-locate-leases)
18. [Firmware timing and fail-safe behavior](#firmware-timing-and-fail-safe-behavior)
19. [Physical registration](#physical-registration)
20. [Controller errors and troubleshooting](#controller-errors-and-troubleshooting)
21. [Suggested firmware organization](#suggested-firmware-organization)
22. [Simulation and controlled HTTP checks](#simulation-and-controlled-http-checks)
23. [Physical qualification checklist](#physical-qualification-checklist)
24. [Evidence and remaining work](#evidence-and-remaining-work)
25. [Related documentation](#related-documentation)

## Scope and ownership

Use this guide to bring up **one isolated section first**. Phase 6 merged through PR #7 at `76dad3201d8575b01aa18e883b724131f1f2aa00`. The [API contract](API_CONTRACT.md) governs the interface. Implemented HTTP behavior is available for integration. Hardware acceptance of the provisional protocol, timing and physical limits is outstanding.

- **Hardware team** owns Arduino Nano RP2040 Connect networking, load cell and amplifier, calibration, section LEDs, power safety, clock, persistent delivery and local shutoff.
- **Backend team and operators** own logical provisioning, secret delivery with the hardware team, API availability, durable processing, evidence review and controlled queue operation. Administrators verify physical inventory with the bench operator.
- **Frontend team** presents REST state, requests Locate, collects user decisions and refreshes after public SSE notifications. It cannot observe GPIO directly.

The historical system design and parallel development plan propose load cells with HX711 and overhead LEDs. This branch has a firmware placeholder. The available `origin/firmware-bookstructs` snapshot at `90935fe` contains Arduino interface, menu, movement and book/slot sketches under `hardware/firmware/bookshelf_interface`. Those sketches do not establish end-to-end controller support. Firmware instructions below are design recommendations and qualification requirements. No wiring, library, sampling rate or calibration coefficient is approved here.

All addresses, IDs, times and readings below are synthetic. Replace them with actual assignments and current UTC values for **new** requests. Preserve original timestamps on reading retries. Never send placeholders as credentials.

## System architecture

```mermaid
flowchart LR
    W[Section load cell and amplifier] --> A[Arduino controller]
    A --> L[Section LED]
    A -->|Wi-Fi HTTP requests| B[Express API]
    B -->|Receipts and polled commands| A
    B <--> P[(PostgreSQL)]
    F[Frontend] -->|REST| B
    B -->|REST responses and public SSE| F
```

The board initiates every exchange and interprets the HTTP response. Express queues work for an LED and the controller polls for it. Only firmware drives GPIO. Hardware must never access PostgreSQL. MQTT, Socket.IO and Arduino Cloud are unnecessary for this implemented path. Historical transport proposals do not change the HTTP routes.

## Network bring-up

**A. Isolated development LAN.** Join an authorized Wi-Fi network using privately provisioned credentials. Verify association, assigned IP, gateway and route to the backend computer. For example, with the computer at `192.168.10.24`, configure:

```text
origin = http://192.168.10.24:3000
apiBase = http://192.168.10.24:3000/api/v1
health = http://192.168.10.24:3000/api/health
```

On the Arduino, `localhost` and `127.0.0.1` refer to the board. [server.js](../software/backend/src/server.js) selects `Number(process.env.PORT) || 3000` and calls `app.listen(port, callback)` without a host. Node normally listens on the unspecified IPv6 address when available or IPv4 otherwise. Verify the actual listening socket and IPv4 reachability on this host. Allow only the authorized bench source and API TCP port. Check client isolation between Wi-Fi peers, VLAN routing and host firewall rules. Keep the database private.

From the controller network, first request public `GET /api/health` without a body or token. Expect HTTP 200:

```json
{"status":"ok","message":"Backend is running"}
```

This checks process liveness. Separately require HTTP 200 with a catalogue envelope from `GET /api/v1/books?limit=1` to exercise database access. Then verify an authenticated heartbeat. Use plain HTTP only with disposable credentials on an isolated bench because observers can read Bearer headers.

**B. Future remote service.** Configure an approved origin such as `https://bookshelf.example.org`, append the same paths once, verify DNS and outbound internet routing, synchronize time and validate the TLS chain, hostname and certificate validity against trusted roots before transmitting secrets. Fail closed on verification errors. Controller and server can use different networks if routing permits. Hosting and production transport remain pending.

## Logical identity map

One board may manage multiple separately provisioned logical devices. A `deviceId` is a backend UUID for one active role. A `sectionId` identifies the physical inventory zone. A `sensorId` identifies its configured measurement channel. The descriptive `hardwareAddress` can be shared and is neither a secret nor proof of possession. Sensor IDs are not globally unique. Type determines permitted operations. Status describes recorded health. The controller credential authorizes a set of device UUIDs.

Illustrative shelf on controller `bench-01`, with no implied pin assignments:

| Zone | Section UUID | Type | Device UUID | sensorId |
|---|---|---|---|---|
| Left | `44444444-4444-4444-8444-444444444444` | weight_sensor | `22222222-2222-4222-8222-222222222222` | left-a |
| Left | `44444444-4444-4444-8444-444444444444` | led | `33333333-3333-4333-8333-333333333333` | omitted |
| Right | `55555555-5555-4555-8555-555555555555` | weight_sensor | `66666666-6666-4666-8666-666666666666` | right-a |
| Right | `55555555-5555-4555-8555-555555555555` | led | `77777777-7777-4777-8777-777777777777` | omitted |

## Provisioning a shelf

Use an administrator session for these preparation steps. Paths here are relative to `/api/v1`. There is no controller self-registration or discovery operation.

1. Identify the bookcase or create it with `POST /bookcases`.
2. Identify the shelf or use `POST /bookcases/{bookcaseId}/shelves` with its shelf number. Verify the two automatically created sections against physical labels.
3. Set a verified safe capacity before adding a sensor. Use `PATCH /sections/{sectionId}` with only the numeric `maxWeightGrams` field.
4. Use `POST /admin/devices` separately for each channel. Two example request bodies follow. An active copy registration blocks creation. Each valid two-section shelf allows one active device per type per section.
5. Record the HTTP 201 UUIDs and cross-check assignments through `GET /admin/devices`. New records start offline without contact. Registering a sensor sets a reconciliation hold. Preserve the pristine commissioning path described below.
6. Generate a private controller token.
7. Map its digest to the authorized UUIDs on the server.
8. Restart all backend instances with consistent provisioning.
9. Install hardware safely and configure the firmware with the original token, channel map, origin and time source.
10. Heartbeat each ID separately and check effective status and actual channel correspondence before sending measurements.

```json
{"sectionId":"44444444-4444-4444-8444-444444444444","type":"weight_sensor","hardwareAddress":"bench-01","sensorId":"left-a"}
```

```json
{"sectionId":"44444444-4444-4444-8444-444444444444","type":"led","hardwareAddress":"bench-01"}
```

Use a trimmed 1–128 code-point address without control or bidi formatting characters. LED sensor IDs may be omitted or null. See [device administration](API_CONTRACT.md#administrator-device-listing-and-logical-registration).

```mermaid
sequenceDiagram
    participant O as Operator
    participant B as Backend
    participant A as Arduino
    O->>B: Prepare sections and capacity, register each role
    B-->>O: Assigned UUIDs
    O->>B: Configure digest and scope, restart
    O->>A: Securely provision token and mapping
    A->>B: Authenticated heartbeat per UUID
    B-->>A: Receipt per accepted report
    O->>B: Verify assignment and effective status
```

**Corrections and replacement.** Effective `PATCH /admin/devices/{deviceId}` changes to section, address or sensor ID require a non-retired, unused, unprovisioned device with offline status, no contact, readings, commands or commissioning history. Type is fixed. Check provisioning availability, shelf structure, registration locks, destination slot and sensor capacity. Sensor moves hold affected sections. An unchanged valid request can succeed without an effective change.

For a used device stop the stream, preserve its journal, resolve outstanding work, drain LED activity and verify physical OFF. Bodyless `DELETE /admin/devices/{deviceId}` retires it with 204 and retains history. Repeat retirement returns 204. Active registration, unexpired queued/accepted LED work or a potentially active lease can block retirement. Sensor retirement holds the section. Remove old scope across instances, install and register the replacement under a new UUID and reconcile. Retirement cannot disconnect hardware or turn off an output.

## Controller credentials

Provision one secret per physical controller through an approved private channel. Generate 32 cryptographically random bytes and encode as 64 hex characters. The [authentication middleware](../software/backend/src/middleware/device-auth.js) accepts the Bearer scheme case-insensitively, one space and exactly 64 hexadecimal characters. Send one header:

```http
Authorization: Bearer <original-64-hex-character-token>
```

Compute `hex(SHA-256(UTF-8(original token text)))`. Preserve the exact case and bytes of the 64 characters. Exclude the scheme, spaces, quotes and newline. Do not decode hex to binary before hashing. The board needs the original secret to prove possession. The server stores its digest and compares the SHA-256 result using timing-safe comparisons. Never put secrets in source control, URLs, serial diagnostics, screenshots or shared logs.

Example value for `SMART_BOOKSHELF_DEVICE_CONTROLLERS` using an all-zero **digest placeholder**. Replace it with the operator-generated digest.

```json
[{"tokenDigest":"0000000000000000000000000000000000000000000000000000000000000000","deviceIds":["22222222-2222-4222-8222-222222222222","33333333-3333-4333-8333-333333333333","66666666-6666-4666-8666-666666666666","77777777-7777-4777-8777-777777777777"]}]
```

The nonempty array requires exactly these two keys per entry, distinct 64-hex digests and nonempty UUID arrays. Digests and UUIDs normalize to lowercase in configuration. Repeated IDs within a scope collapse into a set. Overlapping scopes authorize **every** listed credential for that ID. Assign one owner normally to prevent competing writers.

Missing or invalid provisioning fails closed with 503. With valid configuration, authentication precedes path ID validation, scope and active-device lookup. A retired ID still in scope returns 404. Administrator credentials and controller credentials are separate. Operators rotate by securely distributing a replacement and coordinating configuration reload through restart. Remove the old digest everywhere to revoke it. Any temporary overlap needs explicit coordination. Rotation scheduling and production secret storage remain team decisions.

## Controller endpoint reference

Exactly four authenticated operations use the header above. Use canonical hyphenated UUIDs and UTF-8 `Content-Type: application/json` objects on POST. Send only documented keys. Omit query parameters everywhere. POST handlers ignore query parameters while polling rejects them. Use a bodyless GET. The public health check above is separate.

| Method and path | Logical device | Success and durable effect | Retry and limits |
|---|---|---|---|
| `POST /api/v1/devices/{deviceId}/heartbeat` | Sensor or LED | 200 contact receipt, guarded health update | Send current health again. No physical output proof |
| `POST /api/v1/devices/{deviceId}/readings` | Weight sensor | 201 new evidence, 200 identical replay | Preserve message. No loan decision promised |
| `GET /api/v1/devices/{deviceId}/commands` | LED | 200 items, read-only | Repeat with backoff. No reservation or execution |
| `POST /api/v1/devices/{deviceId}/commands/{commandId}/ack` | LED | 200 recorded command outcome | Repeat same report within lifecycle rules. No independent GPIO verification |

See the [controller errors](#controller-errors-and-troubleshooting) for shared and operation-specific failures. Use the same headers for every example below.

## Heartbeats and effective status

Send a separate report per UUID, normally every 10 seconds. During an active upgraded Locate lease heartbeat **and** poll that LED every 1–2 seconds. These are integration targets awaiting physical verification.

```json
{"deviceId":"22222222-2222-4222-8222-222222222222","status":"online","reportedAt":"2026-12-10T12:00:00.000Z","firmwareVersion":"bench-1.0"}
```

Required fields are the path-matching device UUID, status string `online` or `error` and a valid UTC `reportedAt` in `YYYY-MM-DDTHH:mm:ssZ` form with optional 1–3 fractional digits before Z. The only optional field, `firmwareVersion`, must match `^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$`. It is validated without persistence or capability negotiation. Example HTTP 200:

```json
{"deviceId":"22222222-2222-4222-8222-222222222222","receivedAt":"2026-12-10T12:00:00.250Z"}
```

The server accepts timestamps from receipt minus 30 seconds through receipt plus 5 seconds inclusive. It uses server receipt for `lastSeenAt`. An earlier receipt cannot overwrite a later one even if both return success. Client timestamps arriving out of order within the window can still change status. Report current health instead of replaying old heartbeats.

**Sensor fault reporting.** Sending a report, receiving HTTP 200 and persisting a status are distinct. The receipt contains only `deviceId` and `receivedAt`. An older server receipt can lose the conditional device update and still return 200. Only a successful sensor-error update sets the section hold and advances the sensor-specific `weightEvidenceAfter` cutoff in that transaction. HTTP 200 alone proves neither side effect. A fault the backend never records cannot establish that cutoff. Follow [fault recovery](#capacity-and-fault-recovery) even if contact returns.

Recorded status persists. Effective status is offline without contact or at **more than** 30 seconds since contact. Exactly 30 seconds still uses the recorded status. A disconnected board need not send offline. Readings, polling and acknowledgements never refresh contact.

```mermaid
sequenceDiagram
    participant A as Controller
    participant B as API
    participant D as PostgreSQL
    A->>B: Heartbeat with token and current UTC
    B->>D: Verify active assignment and record eligible contact
    D-->>B: Commit
    opt Online upgraded LED
        B->>D: Attempt separate lease preparation
    end
    B-->>A: 200 deviceId and receivedAt
```

A preparation failure does not undo committed health. A later online heartbeat can retry preparation.

## Weight readings

Send a **section total in grams** from the assigned sensor. The exact eight required fields are illustrated below.

```json
{"readingId":"left-41","deviceId":"22222222-2222-4222-8222-222222222222","sectionId":"44444444-4444-4444-8444-444444444444","sensorId":"left-a","weightGrams":1050.125,"stable":true,"sequence":41,"measuredAt":"2026-12-10T12:00:02.000Z"}
```

- `deviceId` matches the path. `sectionId` and `sensorId` must match current assignment. Use the same identifier grammar for `sensorId` and controller-generated `readingId`: 1–128 ASCII characters, first alphanumeric, remaining alphanumeric or `._:-`.
- `weightGrams` is a plain JSON decimal number from 0 to 999999999.999 with at most nine integer and three fractional digits. No sign, exponent, quoted number, extra precision or leading zero padding. Validate the serialized literal. Integer milligrams are useful internally. `stable` is a JSON boolean.
- `sequence` is a plain unsigned JSON integer from 0 to 9007199254740991, persisted as BigInt. The first accepted value may be any valid value. Every later new message must advance by exactly one per device, including ignored and review-required messages. Stop before exhaustion and arrange recovery with an operator.
- `measuredAt` is the actual sample UTC using heartbeat syntax. `receivedAt` comes from the server. The inclusive ingestion window is receipt minus 120 seconds through receipt plus 5 seconds. Equal sample times can occur with advancing sequence. Older-than-trusted or older-than-current-section observations and out-of-window new samples go to review.

Example HTTP 201 receipt:

```json
{"readingId":"88888888-8888-4888-8888-888888888888","deviceMessageId":"left-41","processingStatus":"queued","receivedAt":"2026-12-10T12:00:02.250Z"}
```

The request ID becomes `deviceMessageId`, unique per logical device. The receipt's `readingId` is the independent database UUID. Resending the exact request above after processing can yield HTTP 200:

```json
{"readingId":"88888888-8888-4888-8888-888888888888","deviceMessageId":"left-41","processingStatus":"processed","receivedAt":"2026-12-10T12:00:02.250Z"}
```

| Disposition | Meaning for firmware |
|---|---|
| `queued` | Durable stable evidence awaiting processing or audited registration review. Normally updates measured weight, except during registration. No copy identified by the receipt |
| `processed` | Backend processing has consumed the observation. Inspect application state for the business result |
| `ignored` | A timely safe unstable sample consumes sequence without updating measured weight. Processing may also ignore observations |
| `review_required` | Unsafe evidence is retained without advancing trusted measurement or baseline. Escalate for review |

Unsafe evidence includes overload, recorded sensor error, measurements or receipts at/before applicable verification cutoffs and late registration evidence. A stable sample during a legacy registration missing its start audit also requires review. Ingestion itself creates no loan, verified baseline change or public event.

## Reliable reading delivery

Persist an ordered outbox and next sequence **per device** across reboot. Atomically journal the immutable request and reserve its number before transmitting. Protect flash endurance and handle full storage by stopping the stream and alerting the operator. Do not overwrite unacknowledged evidence.

```text
on sample with trustworthy time and representative mass:
    atomically append serialized message and advance allocation counter
when connected and no request outstanding for this sensor:
    submit oldest pending entry asynchronously
on matching 201 or 200 receipt with valid UUID, disposition and receipt time:
    atomically record receipt and retire only that entry
    if review_required: alert operator and follow recovery plan
on lost response or temporary failure:
    keep original entry and schedule bounded backoff with jitter
on gap: recover earlier entries in order or stop for operator help
on conflict or changed ownership: quarantine stream and retain journal
```

```mermaid
sequenceDiagram
    participant A as Sensor journal
    participant B as Backend
    A->>B: POST left-41 sequence 41
    Note over B: Persist once, response lost
    A->>A: Reboot and recover oldest entry
    A->>B: Same serialized message
    B-->>A: 200 original UUID and receipt time, current status
    A->>A: Commit receipt locally
    A->>B: Submit sequence 42
```

Still-authorized identical replay works after the freshness window. A first delivery delayed past that window may instead create a review record. Never change identity, measurement, stability, sequence or timestamp to escape uncertainty. Never reset a counter automatically. If state is missing, recover the original journal or stop. Do not move an old payload to another device or section. Historical review and final reconciliation require administrator authorization.

## Calibration and stability

Recommended bench procedure, subject to physical validation:

1. Verify the mounting transfers the entire section load through the intended sensor. Check neighboring-section coupling, movement, strain relief, mechanical stops and safe ratings before loading.
2. With the installed empty platform, tare and repeat after warm-up and power cycling. Never zero away a book. For pristine commissioning keep calibration local until registration has started.
3. Apply known safe masses at several positions and increasing and decreasing loads. Record raw readings, conversion, grams, residual error, drift over time and repeatability. Check temperature effects, vibration and settling after removal.
4. Choose and document sampling, filtering and the stability decision from these traces. Send `stable:false` for representative moving samples. Detect disconnection, clipping and saturation separately. Recheck tare and reference masses after repair before resuming.
5. Compare the measured noise and errors with backend policy. Agree acceptance limits with the team before qualification. Reject unexplained drift or unstable classification.

Default `SMART_BOOKSHELF_WEIGHT_NOISE_GRAMS` is 5 g. Absolute change at or below it is classified as no change. Default `SMART_BOOKSHELF_WEIGHT_MATCH_GRAMS` is 5 g for matching candidate masses. Neither defines sensor accuracy. Equal-weight books or combinations can explain the same aggregate change. Leave identity decisions to matching and explicit review.

## Capacity and fault recovery

Configure each section from verified physical limits with safe margin. For illustration only, a protected section PATCH body could be:

```json
{"maxWeightGrams":3000.125}
```

The positive plain decimal maximum is 999999999.999 g with up to three fractional digits. Legacy null capacity uses `SMART_BOOKSHELF_WEIGHT_CAPACITY_GRAMS`, default 20000 g. Neither software value provides mechanical protection. Available, awaiting-name and borrowed copies reserve registered mass until archived or otherwise removed from that assignment. A loan leaves a return obligation even when measured weight falls.

A changed capacity must cover reservations and any trustworthy current load. Active registration blocks changes. For commissioned reductions require an effectively online sensor and its latest assigned stable queued or processed reading. Both timestamps must be after the verification boundary, no later than the check and at most 120 seconds old, with valid measurement-to-receipt timing. A commissioned change creates a hold and verification boundary. An identical configured retry does not advance it.

**Genuine overload.** A representative 3100 g total against 3000 g is valid evidence even though unsafe. Submit the real value once using the reading protocol. Expect 201 `review_required`, sequence consumed, hold retained or set, no trusted measurement or baseline advance. Replay unchanged on uncertainty. Invalid numeric input consumes no sequence. Do not overload hardware to demonstrate this rule.

**Unreliable or saturated sensor.** Stop sampling for submission, make the load safe and report a sensor heartbeat such as:

```json
{"deviceId":"22222222-2222-4222-8222-222222222222","status":"error","reportedAt":"2026-12-10T12:05:00Z"}
```

Never invent a zero, maximum or estimated reading. A recorded sensor fault sets `requiresReconciliation` and advances `weightEvidenceAfter` using server receipt. LED errors affect LED health. They are separate from sensor evidence.

### Recovering a sensor after a fault

This is recommended firmware and operator behavior. The local conditions below are not backend states or verified Arduino features.

1. **Isolate the affected sensor immediately.** Stop ordinary sampling for submission, outbox delivery and routine online reports. Persist an unresolved-fault marker crash-consistently per logical sensor before attempting network recovery. Preserve the outbox, original payloads and sequence counters. On reboot restore suspension before scheduling work. If storage cannot reliably record or restore the marker, lock out that channel and require operator intervention, including a safe restart check. Keep other devices and LED shutoff timers independent.

   **Recommended future firmware restart policy.** Start each sensor suspended after every reboot. A failed marker write can leave an intact older `NORMAL` record with no durable indication of failure. Power loss erases a volatile lockout. Neither a missing marker nor a valid old record authorizes ordinary measurements or reading delivery. Default to explicit operator verification after every reboot unless a separately qualified crash-consistent mechanism establishes safe restart. This protection still requires implementation and bench qualification.

   Check physical health, recovery-state integrity, outstanding messages, sequence continuity, possible unresolved faults and relevant backend holds and reconciliation evidence. A healthy sensor or cleared hold alone cannot rule out an unreported fault. If safety is uncertain, require operator review and keep the gate closed. Repair unreliable storage before releasing a lockout. If an unresolved fault cannot be ruled out, follow steps 2–6 below. Permit controlled recovery communication while ordinary work is suspended. A demonstrably safe restart needs no additional reconciliation.
2. **Report and escalate.** Serialize health requests per device. Discard unsent obsolete health reports and treat outstanding requests as uncertain. While the fault is present, send authenticated `error` heartbeats with fresh, trustworthy UTC when possible. Never backdate a heartbeat or replay a repaired fault as current. A lost request, lost response, superseded update or reboot leaves the marker set. Notify an administrator immediately, using a separate contact method if offline. Local suspension cannot stop earlier backend work retroactively. Review queued evidence and any inventory, loan or event changes committed before a hold took effect.
3. **Verify protection.** An administrator checks the section and its hold using `GET /api/v1/admin/sections/{sectionId}/reconciliation`. Active registration blocks final reconciliation and the ordinary hold request (409 `SECTION_REGISTRATION_ACTIVE`). Stop placement, remove any unregistered item, restore inventory and [cancel the interrupted registration](#physical-registration) with `sensor_failure`, including during first commissioning. Verify cancellation and recheck the hold. If the board rebooted after a possible final commit, first verify whether this same recovery already completed against the intended baseline. If confirmed and no new fault occurred, proceed directly to operator clearance. Otherwise, if a hold is needed, use administrator Bearer authentication on `PATCH /api/v1/sections/{sectionId}` without a query and send only `{"requiresReconciliation":true}` as `application/json`. Verify `requiresReconciliation: true` in current server state before recovery traffic. Escalate unresolved conflicts or unavailable protection and keep the sensor suspended. A manual hold blocks ordinary processing but does not set the sensor-error cutoff. A new manual hold records an audited `heldAt`. An existing hold with an open loan can acquire a missing timed hold for the current baseline. Other repeats can return unchanged without a new timestamp.

4. **Allow controlled recovery only.** After repair, calibration checks and operator confirmation of the hold, settle outstanding health requests and coordinate fresh online heartbeats. Verify effective online status. Online contact cannot clear a hold. Recover pending readings oldest first with their original IDs, sequences, measurements and timestamps. Stop on unresolved gaps or conflicts. Once caught up, submit a new stable reading of the restored inventory. Pause additional samples during confirmation while continuing required heartbeats. Keep the marker throughout.
5. **Reconcile.** Refresh the protected GET preview. Require the current assigned sensor, a contiguous stream and an eligible stable queued reading within capacity, measured within 120 seconds, with neither timestamp in the future. Both measurement and receipt must follow repair and all applicable fault, baseline, hold, cancellation, resolution and review boundaries. Use a new sample even if the hold timestamp did not change. Resolve open events, inconsistent inventory, weight mismatches and other blockers. Review offered historical batches through POST to the same path when needed. Historical review retains the hold. Refresh evidence after review.
6. **Verify before resuming.** Physically check inventory across every page of one consistent snapshot. Follow the [administrator reconciliation procedure](FRONTEND_INTEGRATION_GUIDE.md#section-reconciliation) for the eligible preview token, reading ID, reviewed IDs and explicit or digest inventory confirmation. POST to `/api/v1/admin/sections/{sectionId}/reconciliation`. Re-preview stale or uncertain results. Verify final success, the new baseline and cleared hold. Only then may the operator explicitly authorize local resumption for this fault. Clear the marker durably before returning to normal. A new fault invalidates prior clearance. There is no automatic controller recovery notification.

## Weight processing

> **Starting the standard Express backend does not automatically activate continuous weight-queue processing.**

1. Ingestion validates identity, assignment, numbers and order, then commits the reading and receipt.
2. The simulator and controlled HTTP harness explicitly invoke internal [processWeightQueue](../software/backend/src/services/weight-queue.service.js). No controller operation starts it. Limited work budgets can require more invocations.
3. Eligible queued stable evidence is compared with a verified baseline. Negative meaningful change indicates possible removal and positive change possible return. Unresolved events, holds, registration or unsafe evidence can defer progress.
4. Matching checks registered masses and eligible combinations. Unique verified movement can open a pending borrowing or close an eligible loan. Ambiguous choices need selection or administrator review. Untrustworthy state may require reconciliation. A return before name confirmation can close a loan as `returned_unconfirmed`.
5. Committed outcomes can notify the frontend through `borrowing.pending`, `borrowing.confirmed`, `copy.returned` or `weight-event.resolution-required`. Delivery is best effort. Refresh REST state after reconnect. Heartbeat and ingestion alone do not emit these events.

The Arduino neither identifies books nor creates loans. Agree on clock error, per-sensor progress, delayed delivery and gap recovery before activating continuous multi-sensor processing.

## LED polling

Poll only the provisioned LED for its current section. Example with no body or query:

```http
GET /api/v1/devices/33333333-3333-4333-8333-333333333333/commands HTTP/1.1
Host: 192.168.10.24:3000
Authorization: Bearer <original-64-hex-character-token>
```

Example HTTP 200 with `Cache-Control: no-store`:

```json
{"items":[{
  "commandId":"99999999-9999-4999-8999-999999999999",
  "deviceId":"33333333-3333-4333-8333-333333333333",
  "sectionId":"44444444-4444-4444-8444-444444444444",
  "type":"set_led",
  "payload":{"state":"on","durationMs":10000},
  "issuedAt":"2026-12-10T12:00:00.000Z",
  "expiresAt":"2026-12-10T12:00:30.000Z"
}]}
```

An eligible empty response is `{"items":[]}`. Require a non-retired effectively online LED. The [poll implementation](../software/backend/src/services/device-command.service.js) selects queued, matching device and section commands with expiry strictly later than PostgreSQL statement time. Up to 20 exact legacy pulses are ordered by ascending `issuedAt`, then `commandId`. On an upgraded LED only when this list is empty, the newest generation's highest applicable revision can yield one queued, unexpired lease command. No fallback to older lease work.

Polling changes no status, heartbeat or expiry. Repeat polls can return the same ID. Suggested poll cadence is 1–2 seconds with bounded backoff and jitter on transient failures. Serialize output per LED, validate every envelope, deduplicate before applying and avoid overlapping pulses. An empty poll never cancels a local timer.

## Command acknowledgements

Use the LED and command UUID from the envelope on the ACK route. Send one of these exact object shapes:

```json
{"status":"accepted"}
```
```json
{"status":"completed"}
```
```json
{"status":"failed","failureReason":"LED execution failed"}
```
```json
{"status":"expired"}
```

Only failure requires and permits `failureReason`. Use nonblank printable ASCII, at most 160 characters before trimming. Keep the same trimmed reason on replay. Exclude secrets, logs and internals. Example HTTP 200:

```json
{"commandId":"99999999-9999-4999-8999-999999999999","status":"accepted"}
```

Check the returned ID and status. Wait for confirmed acceptance before actuation. The server verifies ownership, current section, supported type and payload. It generates transition times after locking and preserves the deadline. ACK does not renew contact. An accepted operation can still report a valid completion or failure when heartbeat health has deteriorated. These reports cannot prove physical output.

| Stored state | Legacy pulse | Upgraded lease profiles |
|---|---|---|
| queued | Accept only with strictly more than 10000 ms left | Accept only the current command before expiry |
| accepted | Repeat acceptance only with sufficient time. Complete from acceptedAt + 10000 ms inclusive and before expiry, or fail before expiry | Repeat acceptance only while current and unexpired. Complete immediately after applying the action or fail before expiry. No pulse-duration wait |
| queued or accepted at/after expiry | Only new expired transition allowed | Same, including exact boundary |
| completed, failed or expired | Same terminal outcome replays with 200 even after expiry, including matching failure reason. Different outcome conflicts | Same terminal replay rules for supported commands |

Retries preserve original timestamps. Supersession checks on acceptance do not replace local checks before GPIO. After a lost ACK response resend the identical report while eligible. Never repeat physical execution to repair an ACK. If acceptance cannot be confirmed in time, keep output safe. A rejected ACK leaves the row unchanged. A deadline alone does not write an expired status.

## Legacy timed pulse

The frontend sends bodyless `POST /api/v1/copies/{copyId}/locate` for an available copy with an assigned effectively online LED. HTTP 202 returns a command ID and `status: "queued"`. A sole equivalent queued pulse may be reused even across copies in that section. Incompatible or accepted outstanding work can block another pulse. Maintenance also uses this timed profile.

```mermaid
sequenceDiagram
    participant F as Frontend
    participant B as Backend
    participant A as LED controller
    F->>B: Locate available copy
    B-->>F: 202 command ID
    A->>B: Poll
    B-->>A: Timed set_led
    A->>B: ACK accepted
    B-->>A: 200 accepted
    A->>A: Check remaining budget, ON for 10 seconds, OFF
    A->>B: ACK completed after shutdown
    B-->>A: 200 if eligible
```

Delivery lifetime is 30 seconds from issue. For issue at 12:00:00, acceptance at 12:00:20 is already too late. Acceptance at 12:00:05 permits completion from 12:00:15 until strictly before 12:00:30. Allow margin for response transit, the entire local pulse and the final ACK. Shut off locally even if disconnected. If unable to execute after acceptance, report failure while eligible. Do not restart a pulse on duplicate delivery. At exactly expiry a new execution ACK is too late.

## Upgraded Locate leases

Default behavior is legacy. After bench qualification, drain operations and coordinate restart with `SMART_BOOKSHELF_LOCATE_LEASE_DEVICE_IDS` set to a JSON array such as:

```json
["33333333-3333-4333-8333-333333333333"]
```

Use distinct case-normalized provisioned UUIDs for qualified active LEDs. Unset, empty, malformed, duplicate or unprovisioned lists enable no leases. Heartbeat version does not opt in. Drain leases before removal or rollback. Maintenance remains exclusive. Do not change capability mid-command.

### Wire profiles

All use the same `items` envelope and `type: "set_led"`. The legacy payload appears under polling. Example upgraded ON:

```json
{"items":[{
  "commandId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "deviceId":"33333333-3333-4333-8333-333333333333",
  "sectionId":"44444444-4444-4444-8444-444444444444",
  "type":"set_led",
  "payload":{"state":"on","mode":"locate_lease","copyId":"11111111-1111-4111-8111-111111111111","generation":42,"durationMs":30000},
  "issuedAt":"2026-12-10T12:00:00.000Z",
  "expiresAt":"2026-12-10T12:00:30.000Z"
}]}
```

Each later item has its own new command UUID and issue/expiry times. The next examples show only the exact `payload` field. `targetCommandId` always identifies the original ON. Internal borrowing IDs are stripped from the wire.

Revision 1, pending removal resolved at 12:00:20 UTC:

```json
{"mode":"locate_deadline","targetCommandId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","generation":42,"revision":1,"offAt":"2026-12-10T12:02:20.000Z"}
```

Revision 2, confirmed borrowing:

```json
{"state":"off","mode":"locate_release","targetCommandId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","generation":42,"revision":2}
```

Alternative revision 2, unconfirmed return resolved at 12:00:45 UTC:

```json
{"mode":"locate_deadline","targetCommandId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","generation":42,"revision":2,"offAt":"2026-12-10T12:00:55.000Z"}
```

### Eligibility and timing

- ON has implicit revision 0. Generations are positive safe integers per LED, increasing even across completed or expired ON history. An eligible same-section, same-copy queued or accepted command before expiry, or completed ON before completion plus 30 seconds, can be reused if no intervening borrowing resolved for that copy in the section since issue. **Reuse creates no new delivery opportunity and extends no deadline.** Another copy or intervening borrowing can cause supersession. HTTP 202 never proves illumination.
- Accept within the 30-second delivery window. Start a 30-second monotonic fallback at GPIO application. Complete ON immediately after application. The backend separately anchors eligibility to the recorded ON completion time C.
- The [lease service](../software/backend/src/services/locate-lease.service.js) requires the latest ON completed on that section. It selects the first qualifying borrowing by removal time then borrowing UUID for the exact copy, with a resolved removal in that section and a matching copy association. Both sample measurement and receipt must be strictly after C. Removal time equals measurement time. Resolution must be strictly between C and C + 30 seconds.
- Evidence must be stable, processed and section-consistent, with matching current weight, correct signed delta, detection no earlier than measurement or receipt and resolution no earlier than detection. Unresolved ambiguity and unacknowledged ON provide no extension.
- Online LED heartbeats independently prepare eligible updates from committed state. Polling only retrieves them. Borrowing, return and SSE transactions do not wait for LEDs. An update stays tied to the same borrowing. Revision 2 may be prepared directly if the decision already exists. No duplicate revision or second terminal decision is prepared.

| Action | Delivery expiry | What completion reports |
|---|---|---|
| ON, implicit 0 | Issue + 30 s | ON applied and fallback armed |
| Pending deadline, 1 | Resolved removal + 120 s, equal to offAt | Replacement deadline installed |
| Confirmation release, 2 | Confirmation + 30 s | Immediate OFF applied |
| Unconfirmed return deadline, 2 | offAt + 30 s, where offAt is resolved return + 10 s | Deadline installed or overdue shutoff applied |

Confirmation must occur at or after removal resolution and before the pending deadline. The alternative requires a resolved same-section return of the associated copy before that deadline, consistent positive event evidence, return time matching measurement and no earlier than removal. Delivery stops at exact expiry. A still-deliverable overdue terminal deadline shuts off a matching active lease immediately. A terminal update never reactivates an extinguished lease.

```mermaid
sequenceDiagram
    participant A as Firmware
    participant B as Backend
    A->>B: Poll and obtain ON, acknowledge acceptance
    B-->>A: Accepted
    A->>A: Apply ON and arm local fallback
    A->>B: Complete ON
    alt No qualifying evidence or missed update
        A->>A: OFF at installed deadline
    else Eligible committed removal
        A->>B: Online heartbeat then poll
        opt Revision 1 delivered while active
            B-->>A: Pending deadline
            A->>A: Confirm acceptance, install deadline, report completion
        end
        alt Confirmed in time
            A->>B: Next eligible heartbeat and poll
            B-->>A: Release if deliverable
            A->>A: After acceptance turn OFF and report
        else Returned unconfirmed in time
            A->>B: Next eligible heartbeat and poll
            B-->>A: Terminal deadline if deliverable
            A->>A: After acceptance install deadline or stop now and report
        else No terminal update
            A->>A: OFF at installed deadline
        end
    end
```

### Five bench traces

Assume issue at 12:00:00, application at 12:00:02 and completion recorded at 12:00:03 UTC.

1. **No removal.** Local OFF at 12:00:32 even if all later communications fail.
2. **Removal and confirmation.** Resolve at 12:00:20, install revision 1 before fallback. Confirm at 12:00:40. Next eligible heartbeat and poll can deliver release until 12:01:10 exclusive. Turn off on accepted release.
3. **Confirmation timeout.** Same removal, no decision. Installed revision 1 stops at 12:02:20. This timer does not cancel the borrowing.
4. **Unconfirmed return.** Resolve return at 12:00:45. Stop at 12:00:55. Delivery at 12:01:00 requires immediate OFF if still active. Delivery closes at 12:01:25.
5. **Supersession.** Generation 43 replaces 42. A delayed revision 2 targeting 42 cannot switch off 43. A repeated revision 0 cannot restart either timer.

## Firmware timing and fail-safe behavior

These are required protections for future qualification. Boot OFF before network initialization. Use one serialized output owner per LED and a persistent journal of command IDs, disposition, highest generation, target ON ID and highest revision. Preserve integer precision through 9007199254740991. If persistence is corrupt, keep outputs OFF and require operator recovery.

- Check device, section, payload, expiry and local ordering before accepting and again at application. Record intent durably before GPIO. A new accepted ON supersedes older output atomically. Reject lower generations, repeated actions and older revisions. Only an active matching generation and target can receive an update. A higher revision cannot create an ON.
- Deduplicate after reboot. Never replay a possibly applied command. Recover known reports only and keep expired or closed leases closed. If an accepted action cannot safely run, report failure while allowed.
- Use rollover-safe monotonic timing for local durations. For an absolute deadline, sample trustworthy UTC and monotonic time together. Set the monotonic target to now plus remaining UTC duration, accounting conservatively for clock uncertainty. Never start a new full duration on retry. Shut off on overdue terminal instructions.
- Without reliable UTC, refuse time-sensitive activation or extension. Keep the last safe local cutoff or turn off sooner. On missed updates, outages or ambiguous execution, honor local shutoff independently of the network. A safe shutdown cannot wait for an ACK.
- Poll eligibility uses PostgreSQL statement time and lease preparation checks PostgreSQL clock time. Locate issue and ACK decisions use the Node process clock. Synchronize both hosts and qualify controller drift and transit margins. Backend completion cannot establish present GPIO state.

## Physical registration

For **pristine commissioning**, start before sending readings. The section must have no prior readings, registrations, weight events, copies, retired sensors or stored measurements. An initial commissioning hold is eligible only without a verification cutoff. Use an assigned, configured, effectively online sensor. For existing inventory require consistency and an established trusted baseline.

```mermaid
sequenceDiagram
    participant O as Administrator
    participant B as Backend
    participant A as Sensor
    O->>B: Start with metadata and physical inventory confirmation
    B-->>O: 201 awaiting_baseline
    A->>B: Fresh stable before reading
    O->>B: capture_before
    B-->>O: 200 awaiting_book
    O->>O: Place exactly one book
    O->>B: placed
    B-->>O: 202 awaiting_stable_reading
    A->>B: Fresh stable sample after placement boundary
    O->>B: finalize
    B-->>O: 200 completed with copy ID on success
```

The operator starts via `POST /api/v1/admin/sections/{sectionId}/registrations` using an existing book ID or new metadata and `physicalInventoryConfirmed: true`. The three actions use `POST /api/v1/admin/registrations/{registrationId}/complete`. Capture tared zero for the first book, otherwise a mass within noise of the baseline. Both observation timestamps must follow start and both after-sample timestamps must follow the server placement boundary. Require fresh evidence within 120 seconds at selection and respect the 512-observation window. Pause or coordinate sampling to avoid exhausting it.

The backend derives the registered mass from a positive stable gain above noise, checks reservations and measured capacity and creates the copy. The board supplies observations only. An active session expires after 15 minutes without automatic release.

**Interrupted registration.** Stop placement, remove the unregistered item and restore inventory. An administrator uses `POST /api/v1/admin/registrations/{registrationId}/cancel` with exactly one reason. For a sensor fault use `{"reason":"sensor_failure"}`. For incorrect placement including an unsafe placement use `{"reason":"incorrect_placement"}`. Use `abandoned` for an abandoned attempt and `expired` only after expiry. Cancellation returns 200 with failed state and a hold. Identical cancellation can replay. A healthy heartbeat cannot validate pre-fault evidence. Reconcile with fresh evidence before restarting, including before the first baseline.

## Controller errors and troubleshooting

Read the HTTP status and JSON `error.code` when available. Retain the request ID for support without credentials. A missing or unreadable response leaves a write uncertain. Keep reading payloads and ACK reports intact. Use bounded backoff with jitter only where the operation permits.

| Operation and HTTP | Code | Controller response |
|---|---|---|
| All 400 | `VALIDATION_ERROR` | Check UUIDs, JSON types, timestamp, keys and numeric literals. Remove poll query. Correct a known rejection at source. Never rewrite an uncertain entry |
| All 401 | `DEVICE_UNAUTHENTICATED` | Stop authenticated sends. Check original token case, single Bearer header and digest |
| All 403 | `DEVICE_FORBIDDEN` | Check path UUID against configured scope. Operator must correct authorization |
| Reading, poll, ACK 403 | `DEVICE_TYPE_UNSUPPORTED` | Correct channel mapping. Do not retry on the wrong role |
| All 404 | `DEVICE_NOT_FOUND` | Operator checks UUID and retirement. Preserve old journal separately |
| Heartbeat 409 | `HEARTBEAT_STALE` | Resynchronize UTC and send a fresh current report |
| Reading or ACK 409 | `DEVICE_ASSIGNMENT_CHANGED` | Stop affected stream or output. Verify section and source with administrator |
| Reading 409 | `SENSOR_NOT_CONFIGURED` | Operator verifies sensor provisioning before resuming |
| Reading 409 | `READING_ID_CONFLICT` | Same ID with different evidence. Freeze and compare original journal |
| Reading 409 | `READING_SEQUENCE_CONFLICT` | Number already consumed. Investigate duplicate writers or lost state |
| Reading 409 | `READING_SEQUENCE_GAP` | Deliver missing original entries first. Escalate if unrecoverable |
| Poll 409 | `LED_UNAVAILABLE` | Repair fault, send fresh online heartbeat and poll again |
| ACK 404 | `COMMAND_NOT_FOUND` | Missing or different owner. Do not actuate. Check envelope |
| ACK 409 | `COMMAND_UNSUPPORTED` | Stop action and verify capability configuration and payload |
| ACK 409 | `COMMAND_STATE_CONFLICT` | Check supersession, acceptance and terminal journal. Never force another outcome |
| ACK 409 | `COMMAND_EXPIRED` | Stop new execution. Report expired only where permitted |
| ACK 409 | `COMMAND_NOT_EXPIRED` | Check clock. Do not report expiry before the boundary |
| ACK 409 | `COMMAND_INSUFFICIENT_TIME` | Skip the pulse. Never shorten or restart it to fit |
| ACK 409 | `COMMAND_COMPLETION_TOO_EARLY` | Check accepted time and physical shutdown. Retry truthful completion only while eligible |
| JSON POST 413 | `PAYLOAD_TOO_LARGE` | Check serialization against the 102400-byte default parser limit. Remove unsupported data and never truncate evidence |
| All 503 | `SERVICE_UNAVAILABLE` | Back off for temporary database issues. Persistent failures require operator checks of provisioning and applicable capacity policy |
| All 500 | `INTERNAL_ERROR` | Record sanitized context, preserve uncertain work and escalate repeated failures |

**Bench diagnosis**

- No Wi-Fi association: verify the authorized SSID, credentials privately and network compatibility. No health response: check board IP, routing, isolation, host listener, firewall, scheme and port. A 404 on health often indicates an extra `/v1`. Check the catalogue separately.
- Repeated 401 or 403: compare the deployed digest and assigned UUID list privately across instances. Repeated stale heartbeats: check UTC source, Z suffix, drift and network delay.
- Sensor errors: isolate the section, preserve the fault marker and follow [controlled recovery](#recovering-a-sensor-after-a-fault) even after a lost or superseded report. Missing sequence: inspect persistent storage before sending another observation.
- Empty LED queue: verify an available copy, correct section, effective contact, successful Locate, profile, expiry and prior acceptance. Reused commands may already be complete. Repeated expiry calls for clock, poll latency and scheduling checks.
- Queued readings without borrowing events: verify controlled processor invocation, baseline, hold, active registration, unresolved decisions and noise. Inspect durable state before assuming SSE loss or resending evidence.

## Suggested firmware organization

Illustrative pseudocode for independent tasks. Network calls must be asynchronous or isolated behind bounded work queues so reconnect, DNS, TLS and storage cannot starve the local shutoff mechanism.

```text
boot:
    force all LED outputs OFF
    close each sensor's restart gate before ordinary sampling or delivery
    load private configuration, per-device journal and high-water marks
    validate recovery state and sequence continuity, quarantine missing or inconsistent state
    restore each surviving fault marker as UNRESOLVED
    schedule authorized network connection and UTC synchronization
    allow controlled recovery traffic without blocking independent LED timers
    for each sensor independently:
        never infer clearance from a missing marker or old NORMAL record
        require operator verification unless a separately qualified mechanism proves safe restart
        if state is unreliable: keep locked out pending repair and operator verification
        if a fault remains possible: keep gate closed and follow UNRESOLVED recovery
        open gate and enter NORMAL only on verified safe restart with no unresolved fault

independent timer task:
    service monotonic cutoffs even during communication failures
    on timeout or unsafe shutdown force OFF and close local lease

scheduler:
    reconnect with backoff and refresh clock confidence
    serialize heartbeats per device and discard stale unsent health reports
    for each sensor independently, handle faults before ordinary work:
        on new fault in any mode:
            close restart gate, suspend ordinary work, invalidate clearance and preserve journal and counters
            enter UNRESOLVED and durably mark fault, alert administrator
            if persistence fails: lock out sensor for operator recovery even if old state looks valid
        if locked out: skip this sensor
        if UNRESOLVED:
            if operator verifies this recovery already completed and no new fault: enter VERIFIED
        if UNRESOLVED:
            while faulty, schedule fresh authenticated error reports when UTC and link permit
            keep marker even on 200, escalate lost or superseded reports
            if repaired and operator verifies hold and coordinates health transition:
                enter CONTROLLED_RECOVERY
            otherwise skip this sensor
        if CONTROLLED_RECOVERY:
            coordinate current online heartbeats and verify effective contact with operator
            if final result uncertain: pause submissions for administrator verification
            else if hold and online status verified: recover pending messages unchanged in order
            otherwise pause submissions and escalate
            only when authorized under that hold, online and caught up, journal and deliver fresh stable evidence on operator request
            pause samples for preview and physical confirmation, retain marker on blockers
            if operator verifies final reconciliation, baseline and cleared hold:
                enter VERIFIED
        if VERIFIED and operator explicitly authorizes this recovery and sensor remains healthy:
            durably clear marker or lock out on failure
            open gate and enter NORMAL only after successful clear for this recovery
        if NORMAL and restart gate open:
            schedule current heartbeats when due with valid UTC
            for commissioned or registration-enabled channels, sample and evaluate stability
            journal representative samples with valid UTC and run ordered delivery
    schedule independent LED health reports when due with valid UTC
    for each healthy LED when poll due:
        poll if connected and no poll outstanding
        serialize eligible commands by output
        validate ownership, profile, clock, journal, target and deadlines
        request acceptance and wait asynchronously for matching confirmation
        recheck eligibility and persist intent before actuation
        apply once with independent local cutoff or fail safely
        journal and send truthful outcome at the profile-specific time
    on lost receipt recover identical pending report within protocol limits
    on shutdown force OFF before any network cleanup
```

Keep servicing heartbeats during other work. An accepted legacy pulse completes only after shutdown. A lease ON completes on application. No task should rely on a remote OFF arriving.

## Simulation and controlled HTTP checks

Use the [backend setup guide](../software/backend/README.md) for prerequisites, environment guards and teardown. These commands are references for later controlled work. Never use development or production databases.

**Interactive simulator.** Follow the entire [isolated simulator setup](../software/backend/README.md#interactive-hardware-simulator) in a fresh PowerShell shell. It prepares a dedicated temporary PostgreSQL 17 project, empty migrated simulator database, guarded URL and simulator flag. Its launch command from `software/backend` is:

```powershell
node scripts/hardware-simulator.js
```

Use `status`, `remove A`, `remove B`, `return A`, `status` for the 950 g outcome. Independent `weight 950` changes the simulated total and offset. Use `retry` for uncertain pending delivery and `process` for another queue attempt without a new reading. The simulated journal is in memory. Confirm a pending borrowing via the documented HTTP workflow before returning it to compare confirmed and unconfirmed results. Observe [public SSE](../software/backend/README.md#subscribe-to-simulator-notifications) at `GET /api/v1/events` and refresh REST. Use `quit` and the documented dedicated cleanup.

**Controlled harness and LED simulation.** Follow the separate [disposable integration setup](../software/backend/README.md#database-integration-tests). Run serially from `software/backend` only in that guarded environment:

```powershell
node --test --test-reporter=tap --test-concurrency=1 tests/integration/weight-http-harness.test.js
node --test tests/integration/polling.test.js
```

The [HTTP harness](../software/backend/tests/integration/weight-http-harness.test.js) uses an ephemeral loopback Express process, synthetic sensor on one of two sections and a verified fixture baseline of 1400 g. Sequences 41–43 send 1050, 600 and 950 g. It checks lost-response replay after restart, recoverability after processing failure and explicit queue invocation. Expect three resolved events, 450 g on loan, 350 g returned unconfirmed and 600 g available.

The interactive simulator has **no LED fixture**. The [polling tests](../software/backend/tests/integration/polling.test.js) simulate heartbeat, Locate, delivery, ACK, concurrency and deadline behavior. These exercises cannot validate physical GPIO or durable Arduino recovery.

## Physical qualification checklist

All stages remain outstanding. Use an isolated authorized fixture and record board, firmware build, logical UUIDs, clock offsets and sanitized traces. Stop on any mismatch. Use a separate test assignment for early reading trials so the pristine registration fixture has no prior readings. Never test overload by exceeding physical ratings.

| Stage | Prerequisite | Evidence and pass condition |
|---|---|---|
| 1 Network | Approved LAN and reachable server | Record origin and response statuses. Health and database-backed catalogue both succeed |
| 2 Authentication | Isolated scoped credentials | Record redacted results. Valid request succeeds, invalid token gets 401 and unauthorized UUID gets 403 |
| 3 Heartbeats | Mapped channels and trusted UTC | Record each last contact. Independent status, fresh at 30 s, offline beyond 30 s and recovery agree |
| 4 Calibration | Safe mounting and known masses | Retain zero, drift and repeated load traces. Meet agreed accuracy and stability criteria |
| 5 Delivery | Dedicated sensor fixture | Match stable and unstable totals, timestamps and receipts. Only eligible stable evidence updates measurement |
| 6 Replay | Durable outbox and controlled lost response | Show same receipt UUID, ordered recovery, gap rejection and no duplicate effect |
| 7 Legacy pulse | Online LED and available copy | Capture ACK times and physical output trace. One 10 s pulse, automatic OFF and no duplicate actuation |
| 8 Lease | Isolated candidate firmware and test allowlist | Trace all five cases, command IDs, revisions and deadlines. Reject stale actions and verify local OFF before wider enablement |
| 9 Recovery | Journaled message and active timer | Interrupt network and reboot separately. Record safe OFF, no revived lease and exact sequence recovery |
| 10 Registration | Pristine or verified section and administrator | Record zero or baseline, placement boundary, after reading and derived copy mass. Exactly one correct copy |
| 11 Borrowing | Registered inventory and controlled processor | Compare actual movement, event, loan, returned copy and baseline. Exercise confirmed and unconfirmed return |
| 12 Fault and overload | Safe fault fixture, simulated lower software limit and administrator | Exercise overload, lost error request, lost response, superseded error, interrupted network and reboot while unresolved. Include the failed-write test below. Capture sanitized heartbeat order, durable marker, sequence journal, recorded health, hold, fresh readings and final baseline. Pass only if overload goes to review, suspension survives uncertainty, the administrator verifies or establishes protection and only controlled recovery proceeds until successful reconciliation and explicit clearance. Fail on lost evidence or premature restart |
| 13 Complete shelf | Both sections independently passed | Capture simultaneous channel traces and physical labels. No cross-actuation, misassignment, lost order or unsafe output |

**Stage 12 failed-write test (future bench work).** Detect a sensor fault and simulate a failed marker write that leaves the previous valid `NORMAL` record intact. Cut power before operator intervention. Reboot and record the retained state, closed gate and absence of ordinary sampling and reading delivery. Perform operator verification and any required administrator-assisted recovery. Record clearance and the first ordinary submission. Pass only if the controller stays suspended until safe recovery is established and explicitly authorized. Resuming solely from the old record fails this test.

## Evidence and remaining work

The [post-merge record](PHASE_6_COMPLETION_REPORT.md#final-merged-checkpoint) reports 436 passing tests across 33 files, comprising 431 host tests and five container seed tests. The 15 focused regressions are included. Four migrations deployed successfully on disposable PostgreSQL. Simulator and controlled HTTP checks provide backend evidence only.

Before merge, four recovery previews returned `UNSAFE_READING_EVIDENCE` after interrupted registrations were correctly blocked. The initial focused result was 11/15. Four consecutive focused reruns and the complete suite passed. Post-merge focused verification passed on its first attempt without recurrence. The underlying cause remains unresolved. Dependency advisories remain unverified and the PostgreSQL driver concurrent-query deprecation warning remains.

Outstanding hardware work includes real Arduino qualification, calibration, mechanical overload protection, stability policy, GPIO timing, synchronized clocks, durable sequence and generation storage, reboot and power-loss recovery. Agree protocol and transport details with the hardware team. Backend and integration work still includes controlled activation of continuous processing, cross-sensor progress guarantees, actual React integration, production HTTPS and deployment configuration, credential policy and command creation limits before wider deployment. Full cross-team integration testing belongs to DOC-07. Phase 7 has not started.

## Related documentation

- [API contract](API_CONTRACT.md)
- [Backend architecture](BACKEND_ARCHITECTURE.md)
- [Database design and ERD](DATABASE_DESIGN.md)
- [Frontend integration](FRONTEND_INTEGRATION_GUIDE.md)
- [Backend setup and operations](../software/backend/README.md)
- [Database operations](../software/database/README.md)
- [Phase 6 completion report](PHASE_6_COMPLETION_REPORT.md)
- [Project overview](../README.md)
