# API contract

## Official routes

Order creation, reads, transitions and tracking, the signed payment webhook, rider location, offer retrieval and acceptance, evaluation provisioning and Swagger UI are implemented. Support accepts the same request in both local and hosted modes. [Evaluator hook examples](REQUIREMENTS.md#evaluator-hooks) preserve the documented requests and responses.

| Method | Path                                     | Official details                                                                                                                                                            |
| ------ | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/orders`                            | Requires `Idempotency-Key`. Order JSON includes `id`, `status` and `total`.                                                                                                 |
| POST   | `/api/orders/:id/status`                 | Applies legal status transitions.                                                                                                                                           |
| POST   | `/api/riders/:id/location`               | Accepts rider location updates.                                                                                                                                             |
| POST   | `/api/riders/:id/offers/:offerId/accept` | Accepts the specified offer.                                                                                                                                                |
| GET    | `/api/orders/:id`                        | Order JSON includes `id`, `status` and `total`.                                                                                                                             |
| GET    | `/api/orders/:id/track`                  | Authenticated Server-Sent Events.                                                                                                                                           |
| GET    | `/api/riders/:id/offers`                 | Returns an `offers` array of objects with `offer_id` and `order_id`.                                                                                                        |
| GET    | `/api/riders/:id/route`                  | Owner-only guidance for accepted assignments.                                                                                                                               |
| POST   | `/api/eval/actors`                       | Environment-gated unauthenticated evaluation provisioning. The documented shape includes `riders`, `restaurants`, `customers`, `near.lat`, `near.lng` and `rider_capacity`. |
| POST   | `/api/payments/webhook`                  | Signed event with `id`, `type`, `data.order_id` and `data.amount`. Verify the header and raw body exactly as documented.                                                    |
| POST   | `/api/support/ask`                       | Ground the answer in facts the caller is allowed to access.                                                                                                                 |
| GET    | `/docs`                                  | Swagger UI. Implemented.                                                                                                                                                    |

The probe routes and `/docs/json` are listed in the [README](../README.md#current-endpoints).

## Support and delay review (provisional)

`POST /api/support/ask` accepts exactly `{"order_id":"<uuid>","question":"Where is my order?"}` from the owning CUSTOMER. No query keys, message alias, identity, role, status or tool arguments. Supply a 36-character hyphenated UUID and 1–500 Unicode code points including at least one non-whitespace character in at most 4096 bytes of UTF-8 JSON.

200 returns `order_id`, plain text `answer`, stored `status`, `intent`, tracking-shaped `eta`, `delay` with `code` and nullable boolean `is_delayed`, `mode` (`AI_ASSISTED` or `DETERMINISTIC`), ordered `tools_used` and ISO `as_of`. The ETA may include `shared_delivery: true` for a validated shared route. The ETA omits independent shared-work diagnostics by returning a null reason for multiple assignments. Timing fields remain heuristic. See [policy and tool schemas](SUPPORT.md).

Only two completed provider rounds with validated function calls and an evidence-backed plan qualify as `AI_ASSISTED`. For example, “Has someone collected my food yet?” can select `get_order_timeline` and produce “Your order is ready. We are looking for a rider. Pickup has not been recorded.” The `tools_used` list includes the selected tools followed by any further local reads, once per name in first-use order. The server also checks status, ETA and classification for the response fields. Local routing and provider failures return `DETERMINISTIC`. After an external attempt, `as_of` identifies the final authorized snapshot. Loss of access or database failure still produces an HTTP error.

`GET /api/admin/delays` is an additional ADMIN route. Optional query keys are `limit` (1–50, default 20), `after` (exclusive order UUID), `stage` (ETA stage), `code` (classification) and `scope` (`active` or `terminal`). The response contains `items`, `page_counts` (code and count), nullable `as_of` and `next_after`. Each item contains `order_id`, `status`, `stage`, `code`, `is_delayed`, `observed_seconds`, `threshold_seconds`, `quality`, `eta_available` and `action`. Continue with the returned cursor even for empty pages until it is null. Keep filters unchanged.

Both routes require a bearer token and return `Cache-Control: no-store`. The existing error envelope includes the request ID. Invalid input returns 400, absent, invalid or inactive authentication 401, prohibited roles 403, and foreign or missing support orders 404. Oversized and unsupported bodies return 413 and 415 respectively. Evaluator confirmation remains open for payloads, tool names, thresholds and codes.

## Rate limits

With `RATE_LIMIT_ENABLED=true`, limited routes return `RateLimit-Policy` and `RateLimit` headers. A caller over its allowance receives 429 with `RATE_LIMIT_EXCEEDED`, `Retry-After` in whole seconds and `Cache-Control: no-store`. No request work has happened at that point. Retry the same request, including the same `Idempotency-Key`, after the wait.

Limits apply to the authenticated actor, or to the client address for login and provisioning. Login, provisioning and support return 503 with `RATE_LIMIT_UNAVAILABLE` and `Retry-After: 1` if the allowance cannot be checked. The payment webhook, probes and documentation are never limited. No new request header or credential is required. With the flag off, only login is throttled and it keeps the code `TOO_MANY_REQUESTS`. See the [limits and a response example](RATE_LIMITING.md#policies). The values are provisional.

## Surge intelligence

`GET /api/admin/surge` requires an active ADMIN bearer token. The response uses `Cache-Control: no-store` and the standard error envelope. Optional filters are `level` (NORMAL, ELEVATED, HIGH or CRITICAL), `limit` (1–50, default 20) and `after` (exclusive cube ID in lexicographic order). Use the returned `next_after` with the same filters until it is null. Each page reads current data.

The response includes `as_of` in UTC, `snapshot_age_seconds`, `policy_version`, `enabled`, global `total_waiting_orders`, `online_riders`, `unique_available_slots`, `zones` and `next_after`. Each zone contains `zone_id`, `waiting_orders`, `due_orders`, `online_riders`, `effective_available_slots`, `pressure_ratio`, `level`, `no_supply`, `oldest_wait_seconds` and `priority_boost_seconds`. Neighbouring zones can share capacity. The global figures precede filtering. Empty demand returns an empty array. Disabled scheduling returns the same advisory calculation with `enabled` false.

Invalid filters return 400, invalid authentication 401, prohibited roles 403 and unavailable, incomplete or stale evidence 503 with `SURGE_UNAVAILABLE`. See the [worked example](SURGE.md#worked-http-example). Thresholds and the operational payload remain provisional.

The 12B additions are optional for clients: each zone also has `center` and `polygon`, the outline of its cube on the ground in WGS 84. They come from the zone ID alone and never from an actor. Orders and riders of demonstrations are left out here and in `GET /api/admin/delays`.

## Demonstrations

These routes serve the [live demo](FRONTEND.md#live-demo). Apart from the first one they exist only with `DEMO_ENABLED=true` and answer 404 otherwise. The public release has them on. No official route or field changed.

| Method and route                    | Access                    | Result                                                                                                                |
| ----------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `GET /api/demo`                     | Public                    | `enabled`, `session_seconds`, `max_orders`, `support_ai_questions` and `features` (`batching`, `surge`, `support_ai`) |
| `POST /api/demo/sessions`           | Public, 6 a minute per IP | `201` with one customer, restaurant and rider, each with `id`, `token` and `location`. No body is needed.             |
| `POST /api/demo/orders/:id/payment` | Owning demo CUSTOMER      | `200` with `payment_status` `SUCCEEDED`. Repeating it changes nothing.                                                |
| `GET /api/demo/operations`          | Any actor of the session  | `pressure` and `delays` in the shapes of the two admin routes, for this session only                                  |
| `POST /api/demo/end`                | Any actor of the session  | `200` with `ended` true. Open orders are cancelled, the rider is released and the tokens stop working.                |

- The payment route accepts no amount and no event. Ordinary orders and orders of another session answer 404, other roles 403 and finished orders 409.
- A demo customer can order only from the restaurant of the same session, at most four times (`DEMO_ORDER_LIMIT`). Riders receive offers from their own session only.
- Support questions from a demonstration are answered by fixed rules unless the server allows hosted support for them. `features.support_ai` and `support_ai_questions` say so. After the [limits](SUPPORT.md#request-budgets) the answer has mode `DETERMINISTIC` and status 200.
- 503 `DEMO_BUSY` with `Retry-After` means that all places are taken.
- The three accounts have ordinary roles and no admin access.

## Implemented identity endpoints

| Method and route        | Request and required access                                                                                              | Responses                                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /api/auth/login`  | JSON with `login` and `password`. Login is case-insensitive and allows surrounding spaces. Password is compared exactly. | `200` with `access_token` and `actor`, `400` for invalid input, `401` for rejected credentials, `429` for abuse limits.                                      |
| `GET /api/auth/me`      | `Authorization: Bearer <access_token>`.                                                                                  | `200` with the authenticated actor or `401`.                                                                                                                 |
| `GET /api/actors/:id`   | Bearer required. The path ID must be a UUID. The caller must be that actor or an admin.                                  | `200` with the actor, `400` for an invalid ID, `401` for invalid authentication, `403` for cross-actor access, `404` if an authorized lookup finds no actor. |
| `POST /api/eval/actors` | JSON in the [official shape](REQUIREMENTS.md#provisioning-actors). Enabled by `ENABLE_EVAL_ENDPOINTS=true`.              | `200` with the exact actor arrays and no wrapper, `400` for invalid input, normal `404` when disabled.                                                       |

The safe actor fields are `id`, `role`, `active` and ISO 8601 UTC `created_at`. An admin may read inactive actors through its explicit policy. Other callers receive a 403 on foreign IDs regardless of existence. Protected requests missing valid authentication receive the same 401 and `WWW-Authenticate: Bearer`. Token responses and protected reads use `Cache-Control: no-store`. Errors use `error.code`, `error.message` and `error.request_id`. Body limit and media type failures may return 413 or 415. Unexpected failures return a generic 500.

Fastify's default Ajv setup coerces input types and can remove properties from closed objects. Phase 1 disables coercion, removal and default insertion. Both POST bodies and the nested `near` object reject undeclared keys. An invalid request receives the generic validation envelope. [Fastify validation documentation](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/).

## Evaluation fixture assumptions

- Limits per request are 250 riders, 100 restaurants, 750 customers and 1,000 actors total. Each category may be zero, and the sum must be positive. Rider capacity is required and inclusive from 1 to 100. Latitude and longitude use inclusive WGS 84 bounds.
- Restaurants and customers are projected within 1 km of `near` using a random bearing and a distance distributed over the disk. PostGIS handles geodesic projection across the poles and the antimeridian. Tests inject the random source. Rider profiles begin with capacity only. Riders will become eligible only after sending fresh location data.
- Each call writes new actors with its own provenance UUID. Those UUIDs support cleanup and diagnostics. Actors from separate calls can interact once the business routes exist. The hook issues the same short-lived bearer token as login, with no password or admin actor.
- Proposal for dispatch tests is a fresh evaluation database per simulation run, with all calls for that run sharing the database. An enabled, long-lived evaluation environment will need an explicit operator process for identifying and deactivating stale fixtures before dispatch tests. Existing fixtures persist until an operator acts.

## Rider location

`POST /api/riders/:id/location` requires an active RIDER bearer token for the same UUID. Missing, invalid or disabled credentials return 401. Another rider or any other role, including ADMIN, gets 403. No search or location read API is exposed.

```json
{ "lat": 23.0225, "lng": 72.5714 }
```

Send JSON about every five seconds. WGS 84 latitude and longitude must be finite numbers within inclusive bounds ±90 and ±180 respectively. The only optional field is `observed_at`, for example `"2026-12-22T10:30:00.000Z"`. Use a current UTC timestamp with uppercase T and Z, seconds and optional 1–3 fractional digits. The illustration is time-sensitive. Strings for numbers, nulls, extra keys, query parameters, invalid times or IDs and observations over five seconds ahead return 400. The body limit is 1 KiB (413). Unsupported media types return 415.

An accepted ping returns 200 with the authenticated rider's position and UTC database receipt, for example

```json
{
  "rider_id": "44624854-05fa-47d4-9fb5-f3b8a0cb665d",
  "lat": 23.0225,
  "lng": 72.5714,
  "received_at": "2026-12-22T10:30:01.150Z",
  "online": true
}
```

- Compare each ping by its observation time if present, otherwise by database statement start. Only a strictly newer key wins. Measurements older than ten seconds at ingestion, older keys and equal keys (even with different coordinates) return 409 `STALE_LOCATION` without changing position or receipt. The same timestamp cannot revive an offline rider.
- A client clock slightly ahead can temporarily block an untimestamped update until database time passes it. Without a timestamp even an identical payload is a new ping at a later receipt. Network delays or replays cannot be identified in that case.
- Online at acceptance means active with a receipt strictly less than 60 seconds old. Later checks use database time. Exactly 60 seconds, no row or a disabled account means offline. The body shape beyond lat/lng, response and skew policy are local defaults pending evaluator confirmation.

## Rider route

`GET /api/riders/:id/route` requires the active owning rider’s bearer token. No query parameters. Responses use `Cache-Control: no-store`. Missing, invalid or disabled credentials return 401. Other riders and roles including ADMIN receive 403. Invalid UUIDs or query keys return 400 after authentication.

The response lists active `order_ids` by slot. Pending offers are excluded. `ACTIVE` means a confirmed two-order batch. `INDEPENDENT` means accepted work without a batch. `NONE` means no active assignments. In the latter two states `intelligent_batch` is false, `stops` is empty and `route_id`, `version`, `next_stop`, `remaining_meters`, `remaining_seconds` and `planned_at` are null.

For an active batch the version starts at 1. Stops carry the order UUID, `PICKUP` or `DELIVERY` and WGS 84 coordinates. The first stop is repeated as `next_stop`. Distance rounds to the nearest metre and duration rounds up to whole seconds. Both use the last plan time in UTC. Pickup changes the guidance. The first delivery or cancellation retires it and removes the resolved destination. See the [worked example](BATCHING.md#worked-http-example).

```json
{
  "rider_id": "d654a6fd-d7a1-4549-a3e9-c813e8234bcc",
  "state": "ACTIVE",
  "intelligent_batch": true,
  "order_ids": [
    "f4d38ff5-3fdc-4d4a-b562-922646f53a22",
    "163d2c65-3236-471e-8066-94eada730465"
  ],
  "route_id": "97c378e9-8f51-490e-b20b-e82db6e8d138",
  "version": 1,
  "stops": [
    {
      "order_id": "163d2c65-3236-471e-8066-94eada730465",
      "type": "PICKUP",
      "lat": 0,
      "lng": 0
    },
    {
      "order_id": "f4d38ff5-3fdc-4d4a-b562-922646f53a22",
      "type": "PICKUP",
      "lat": 0,
      "lng": 0
    },
    {
      "order_id": "163d2c65-3236-471e-8066-94eada730465",
      "type": "DELIVERY",
      "lat": 0,
      "lng": 0.009
    },
    {
      "order_id": "f4d38ff5-3fdc-4d4a-b562-922646f53a22",
      "type": "DELIVERY",
      "lat": 0,
      "lng": 0.01
    }
  ],
  "next_stop": {
    "order_id": "163d2c65-3236-471e-8066-94eada730465",
    "type": "PICKUP",
    "lat": 0,
    "lng": 0
  },
  "remaining_meters": 1223,
  "remaining_seconds": 481,
  "planned_at": "2026-12-24T07:09:50.017Z"
}
```

## Rider offers

`GET /api/riders/:id/offers` requires the active rider's bearer token and matching UUID. No query parameters. Responses use `Cache-Control: no-store`. Missing, invalid or disabled credentials return 401. Another rider or role including ADMIN gets 403. Invalid UUIDs return 400 for authenticated riders. Errors use the standard request ID envelope.

HTTP 200 returns only pending offers for still-valid, paid READY requests, sorted by creation time and offer UUID. Exactly at the database deadline the offer disappears even before cleanup. A lost GPS signal leaves an existing offer visible through the remaining window. The empty result is `{"offers":[]}`. Example with one offer

```json
{
  "offers": [
    {
      "offer_id": "9654da62-d6da-41b8-822a-badf4a16bf2f",
      "order_id": "74abe624-d214-4de2-92b4-a0f005754203"
    }
  ]
}
```

### Offer acceptance

`POST /api/riders/:id/offers/:offerId/accept` takes an active RIDER bearer JWT, two UUIDs, no query and either no body or `{}` as JSON. The principal must match the path and the stored recipient. HTTP 200 uses `Cache-Control: no-store` and this provisional shape

```json
{
  "offer_id": "9654da62-d6da-41b8-822a-badf4a16bf2f",
  "order_id": "cb7895ac-fdcc-4df6-b57f-75d40a54769a",
  "rider_id": "44624854-05fa-47d4-9fb5-f3b8a0cb665d",
  "status": "ACCEPTED"
}
```

This status describes the assignment. First acceptance keeps the paid order READY, removes the pending listing and retains the slot. After locking, PostgreSQL must still see an eligible request, a receipt younger than 60 seconds and time strictly before expiry. Movement beyond the original selection radius is allowed. An identical retry for an active assignment (READY or PICKED_UP) acknowledges the committed result even after expiry or GPS loss. It cannot recreate work after delivery or cancellation.

| HTTP      | Condition                                                                                                                        |
| --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 400       | Invalid UUID, query, malformed JSON or unexpected body fields                                                                    |
| 401       | Missing, invalid or inactive authentication                                                                                      |
| 403       | Wrong role or rider path                                                                                                         |
| 404       | `OFFER_NOT_FOUND` for a missing or another rider’s offer                                                                         |
| 409       | `OFFER_UNAVAILABLE` for offline first acceptance, expired pending, superseded, cancelled, completed or otherwise ineligible work |
| 413 / 415 | Body above 1 KiB or unsupported media type                                                                                       |

Errors include a code, message and request ID. Confirm the success shape, active retry policy, 3 km radius, cooldown and offline behavior with the evaluator.

## Implemented order endpoints

The JSON order routes require an active actor's bearer token. Requests and responses use snake_case JSON. A successful order response is unwrapped and contains `id`, `status`, `total`, `restaurant_id`, `payment_status`, `currency`, `items`, `created_at`, `updated_at` and `refund_required`. IDs are UUIDs and timestamps are ISO 8601 UTC. Location snapshots and customer identity are kept in PostgreSQL.

**POST /api/orders** accepts either of the following bodies. The authenticated customer supplies the customer identity. Pickup always comes from the active restaurant profile.

```json
{
  "restaurant_id": "914f1782-9a87-4c86-8fa2-383caff1540c",
  "items": [{ "name": "Margherita Pizza", "quantity": 2, "unit_price": 14900 }],
  "delivery_location": { "lat": 23.0225, "lng": 72.5714 }
}
```

```json
{ "restaurant_id": "914f1782-9a87-4c86-8fa2-383caff1540c", "total": 29800 }
```

- INR paise is provisional. The bounds are 1–10,000,000 paise per order, 1–1,000,000 paise per unit, 1–100 units per line, and 1–50 lines when `items` is present. Names have at most 120 characters and must contain text. The total must equal the calculated sum when both fields appear. Total-only orders have an empty `items` response. Client prices and total-only requests serve mock commerce. Real checkout requires authoritative menu pricing.
- An omitted delivery location uses the persisted customer default. Missing defaults require explicit delivery coordinates. Latitude is −90 to 90 and longitude is −180 to 180. Unknown fields, nulls where a value is required, and numeric strings are rejected. Creation accepts at most 32 KiB.
- Send one case-sensitive `Idempotency-Key` with 1–128 characters from `A–Z a–z 0–9 . _ ~ -`. Empty values, whitespace within the parsed value, multiple headers and comma-joined values are invalid. HTTP framing whitespace can be removed by the transport parser. Keys are scoped to the customer and retained for the life of the order, with no TTL.
- First creation returns `201` with `PLACED` and `PENDING`. Equivalent retries return `200` and the same creation result, including its original status, payment status and timestamps. JSON key order, UUID letter case, surrounding item-name whitespace and redundant matching totals are normalized. Line order is significant. Explicit delivery and omitted delivery are distinct even when the coordinates happen to match. Stored profile coordinates are excluded from request identity. Reuse with a changed request returns `409 IDEMPOTENCY_CONFLICT`.
- Invalid input returns `400 VALIDATION_ERROR`. A missing or inactive restaurant returns `404 RESTAURANT_NOT_FOUND`. Non-customers receive `403 FORBIDDEN`.

**GET /api/orders/:id** returns `200` with the current order. The owning customer, the owning restaurant and admins may read it. Missing orders and foreign customer or restaurant orders share `404 ORDER_NOT_FOUND`. Only the currently assigned rider may read the order. All other rider reads and writes, including missing orders, pending offers and historical assignments, return `403 ASSIGNMENT_REQUIRED`. Current responses include `rider_id` only during active assignment. The owning customer also receives the [current ETA object](ETA.md#consumer-contract). Creation, creation replays and transition responses keep their existing shapes. No slot, location or credential is returned.

**POST /api/orders/:id/status** takes `{"status":"ACCEPTED"}` or a cancellation such as `{"status":"CANCELLED","reason":"Kitchen closed"}`. The body limit is 2 KiB. Success returns `200` with the updated order.

| Transition                      | Authority and preconditions                                                                                                                                 |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLACED → ACCEPTED → READY`     | Owning restaurant. Each step requires `SUCCEEDED` payment. READY records a durable dispatch request.                                                        |
| `READY → PICKED_UP → DELIVERED` | Active verified assignment for the authenticated rider. Send `{"status":"PICKED_UP"}` then `{"status":"DELIVERED"}`. No GPS or proximity proof is required. |
| `PLACED → CANCELLED`            | Owning customer, owning restaurant or admin.                                                                                                                |
| `ACCEPTED → CANCELLED`          | Owning restaurant or admin.                                                                                                                                 |
| `READY → CANCELLED`             | Admin. Invalidate the request and release any pending or assigned slot atomically.                                                                          |

An admin must supply a meaningful cancellation reason. Other eligible actors may omit it. Supplied reasons are trimmed, bounded to 240 characters and reject control characters. A paid cancellation leaves the payment status intact and sets `refund_required` to indicate a review obligation. Both `DELIVERED` and `CANCELLED` are terminal. For callers who still have access, repeats, skips and backwards moves return `409 INVALID_ORDER_TRANSITION` or `409 ORDER_ALREADY_TERMINAL`. Restaurant transitions with pending or failed payment return `409 PAYMENT_REQUIRED`. Role mismatches return `403` and foreign order IDs use the read route's concealment policy.

All routes return `401` for missing or invalid authentication, `400` for invalid path or request data, and generic `500` for unexpected errors. Write routes may return `413` or `415` for body or media type errors. The order payloads, monetary units, limits, role rules, replay status and error semantics above are provisional application defaults.

## Authenticated order tracking

The customer ETA in GET order, tracking and support can include `shared_delivery: true` for a live route-prefix estimate. The field is absent for direct, unavailable and terminal estimates. The method remains `GEOGRAPHIC_ESTIMATE` with LOW confidence for shared estimates. No partner details or internal route versions are returned. A route-only patch keeps the current cursor. [Calculation and example](ETA.md#confirmed-shared-deliveries)

`GET /api/orders/:id/track` requires an active owning CUSTOMER bearer JWT. Missing, invalid or inactive authentication returns 401. Any other role returns 403. Missing and foreign orders share 404. Invalid input returns 400. Process and actor stream limits return 429, as does the separate [admission rate](#rate-limits). Tracking reads that fail during admission can return 503.

HTTP 200 uses `text/event-stream`. A new stream emits a `snapshot` with an ETA object, then `status`, `payment`, `assignment`, `location` and `eta` as relevant state changes. `completed` and `cancelled` carry terminal ETA and end the stream. A reconnect with `Last-Event-ID` can receive durable lifecycle events before its current snapshot. Fresh position is available only through an active assignment. [Event shapes, cursor rules, privacy and authenticated fetch examples](TRACKING.md).

## Signed payment webhook

`POST /api/payments/webhook` uses only `X-Signature: t=<unix seconds>,v1=<hex signature>` for authentication. Send `Content-Type: application/json` with optional UTF-8 charset. Sign the exact bytes sent, including any spaces and trailing newline.

```json
{
  "id": "evt_example_001",
  "type": "payment.succeeded",
  "data": {
    "order_id": "914f1782-9a87-4c86-8fa2-383caff1540c",
    "amount": 29800
  }
}
```

Compute HMAC-SHA256 using the exact UTF-8 `PAYMENT_WEBHOOK_SECRET` as the key. Feed the ASCII timestamp, one literal dot and the original HTTP entity bytes in that order. The receiver checks the 64 hex characters and compares equal-length binary digests using Node's timing-safe comparison before parsing JSON.

**Provisional evaluator defaults**

- Exactly one signature field in the order shown. Accept spaces and tabs around the field and comma, either hex case, no spaces around equals signs, no other components or versions. Timestamp is canonical unsigned decimal Unix seconds within the safe integer range. Absolute difference from server Unix seconds must be at most `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (default 300).
- Body limit 8 KiB. Require UTF-8 with no BOM. Allow absent or identity content encoding. Reject repeated media types, unsupported parameters, invalid JSON and unknown properties. IDs are case-sensitive Unicode strings of 1–128 characters without whitespace, ASCII controls or unpaired surrogates. Order UUIDs use the 36-character hyphenated form. Amount must use positive decimal digits, 1–10,000,000 INR paise, matching the order exactly.
- Return `200 {"payment_status":"SUCCEEDED"}` after commit. Lifecycle and version stay unchanged. A cancelled order stays cancelled with `refund_required=true`. Operations can find late settlements by `payment_events.after_cancellation`. Refund review does not issue a refund.

| HTTP      | Code in the standard error envelope            | Condition                                                                                       |
| --------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 401       | `INVALID_PAYMENT_SIGNATURE`                    | Missing, malformed, invalid, duplicate or out-of-window signature                               |
| 400       | `VALIDATION_ERROR`                             | Authenticated invalid body, unsupported event or invalid amount representation                  |
| 413 / 415 | `PAYLOAD_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` | Size or representation rejected                                                                 |
| 404       | `ORDER_NOT_FOUND`                              | Target order absent                                                                             |
| 409       | `PAYMENT_EVENT_REPLAYED`                       | Already committed ID with the same type, UUID and amount, even after reformatting or re-signing |
| 409       | `PAYMENT_EVENT_CONFLICT`                       | Already committed ID with different valid business data                                         |
| 409       | `ORDER_ALREADY_PAID`                           | New ID for an already paid order                                                                |
| 409       | `PAYMENT_AMOUNT_MISMATCH`                      | New event for an unpaid order with a different total                                            |
| 500       | `INTERNAL_ERROR`                               | Unexpected failure. Retry the same event with a current signature.                              |

Order lookup precedes replay classification. Only a committed success consumes an ID. These 409 responses implement the assessment's replay rejection rule. A production provider might need a successful no-op acknowledgement for identical retries to stop redelivery.

## Open evaluator questions

- What are the complete request and response schemas for order create and status updates, rider pings and offer acceptance, and support questions? Which order responses embed an order object?
- Which monetary unit and currency does `total` or webhook `amount` represent? What ID formats, event IDs and duplicate response semantics does the evaluator expect?
- Which actor can cancel, from which states, and what payment or assignment changes are required? Which error status codes does the evaluator assert for transition conflicts, stale offers, ownership failures or repeated webhook events?
- What is the expected SSE authentication mechanism for browsers, and are event names, payloads and reconnect cursor semantics prescribed?
- Does the evaluator need higher count or capacity limits, longer token lifetimes, a different placement radius, or initial rider staging coordinates? What deployment isolation or fixture retention does the evaluator expect between independent runs?
- What timestamp skew is allowed on the payment webhook? Does the sender issue multiple signatures or additional event types?
- Does support evaluation require specific tool names, reason codes, or payload fields?
- What request rates and which 429 fields does the evaluator use to assess endpoint-specific rate limiting?
