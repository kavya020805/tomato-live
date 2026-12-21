# API contract

## Official routes

All `/api` business routes below are planned. [Evaluator hook examples](REQUIREMENTS.md#evaluator-hooks) preserve the documented requests and responses.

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

The Phase 0 probe routes and `/docs/json` are listed in the [README](../README.md#current-endpoints).

## Proposed application defaults

These decisions need confirmation before the relevant business work. Use integer monetary values in an explicit currency unit. Prefer opaque IDs and UTC timestamps. Scope idempotency keys by authenticated customer and compare the normalized request for repeated keys. Use the Phase 0 machine-readable error envelope for application errors. Use least-privilege role and ownership rules. Pending agreement, allow cancellation only before pickup and define the actor permissions, payment handling, reservation release and terminal state together.

## Open evaluator questions

- What are the complete request and response schemas for order create and status updates, rider pings and offer acceptance, and support questions? Which order responses embed an order object?
- Which monetary unit and currency does `total` or webhook `amount` represent? What ID formats, event IDs and duplicate response semantics does the evaluator expect?
- Which actor can cancel, from which states, and what payment or assignment changes are required? Which error status codes does the evaluator assert for transition conflicts, stale offers, ownership failures or repeated webhook events?
- What is the expected SSE authentication mechanism for browsers, and are event names, payloads and reconnect cursor semantics prescribed?
- Are evaluation counts bounded and must repeated calls be isolated? How should provisioned `near` affect initial coordinates? What authentication or access path is expected when provisioning is disabled?
- What timestamp skew is allowed on the payment webhook? Does the sender issue multiple signatures or additional event types?
- Does support evaluation require specific tool names, reason codes, or payload fields?
