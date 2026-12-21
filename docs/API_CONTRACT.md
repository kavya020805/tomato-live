# API contract

## Official routes

The order, rider, payment and support routes are planned. Evaluation provisioning and Swagger UI are implemented. [Evaluator hook examples](REQUIREMENTS.md#evaluator-hooks) preserve the documented requests and responses.

| Method | Path                                     | Official details                                                                                                                                                            |
| ------ | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/orders`                            | Requires `Idempotency-Key`. Order JSON includes `id`, `status` and `total`.                                                                                                 |
| POST   | `/api/orders/:id/status`                 | Applies legal status transitions.                                                                                                                                           |
| POST   | `/api/riders/:id/location`               | Accepts rider location updates.                                                                                                                                             |
| POST   | `/api/riders/:id/offers/:offerId/accept` | Accepts the specified offer.                                                                                                                                                |
| GET    | `/api/orders/:id`                        | Order JSON includes `id`, `status` and `total`.                                                                                                                             |
| GET    | `/api/orders/:id/track`                  | Authenticated Server-Sent Events.                                                                                                                                           |
| GET    | `/api/riders/:id/offers`                 | Returns an `offers` array of objects with `offer_id` and `order_id`.                                                                                                        |
| POST   | `/api/eval/actors`                       | Environment-gated unauthenticated evaluation provisioning. The documented shape includes `riders`, `restaurants`, `customers`, `near.lat`, `near.lng` and `rider_capacity`. |
| POST   | `/api/payments/webhook`                  | Signed event with `id`, `type`, `data.order_id` and `data.amount`. Verify the header and raw body exactly as documented.                                                    |
| POST   | `/api/support/ask`                       | Ground the answer in facts the caller is allowed to access.                                                                                                                 |
| GET    | `/docs`                                  | Swagger UI. Implemented.                                                                                                                                                    |

The probe routes and `/docs/json` are listed in the [README](../README.md#current-endpoints).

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

## Proposed application defaults

These decisions need confirmation before the relevant business work. Use integer monetary values in an explicit currency unit. Prefer opaque IDs and UTC timestamps. Scope idempotency keys by authenticated customer and compare the normalized request for repeated keys. Use the Phase 0 machine-readable error envelope for application errors. Use least-privilege role and ownership rules. Pending agreement, allow cancellation only before pickup and define the actor permissions, payment handling, reservation release and terminal state together.

## Open evaluator questions

- What are the complete request and response schemas for order create and status updates, rider pings and offer acceptance, and support questions? Which order responses embed an order object?
- Which monetary unit and currency does `total` or webhook `amount` represent? What ID formats, event IDs and duplicate response semantics does the evaluator expect?
- Which actor can cancel, from which states, and what payment or assignment changes are required? Which error status codes does the evaluator assert for transition conflicts, stale offers, ownership failures or repeated webhook events?
- What is the expected SSE authentication mechanism for browsers, and are event names, payloads and reconnect cursor semantics prescribed?
- Does the evaluator need higher count or capacity limits, longer token lifetimes, a different placement radius, or initial rider staging coordinates? What deployment isolation or fixture retention does the evaluator expect between independent runs?
- What timestamp skew is allowed on the payment webhook? Does the sender issue multiple signatures or additional event types?
- Does support evaluation require specific tool names, reason codes, or payload fields?
