# Technical walkthrough

Start the database, run the migration and start the API using the [README commands](../README.md#local-setup). Open `/docs` and inspect `/docs/json`. A request to an unknown path shows how the API returns a machine-readable error and attaches the request ID. In a local demo, stop the development database to show `/health` returning 200 and `/ready` returning 503. Start it again and wait for readiness to recover.

Seed demo accounts and log in as a customer. Call `/api/auth/me` and read the same UUID on `/api/actors/:id`. Try the same read for a rider, then repeat with an admin token to demonstrate the route's explicit admin grant. Enable the evaluator in an isolated environment, run the 410-actor example and use one returned token to call `/api/auth/me`. [PowerShell examples](../README.md#test-logins).

## Phase 1 interview questions

1. **How do authentication and authorization differ?** Authentication establishes the current actor from verified claims and a database lookup. Authorization evaluates whether that actor can perform the requested action on the resource.
2. **Why do you need ownership checks after JWT verification?** The JWT identifies the caller. The target ID is caller input. The policy compares the authenticated actor ID with the stored owner ID and considers only the explicit role grants for the action.
3. **What happens when an actor is disabled after receiving a token?** Each protected request reads the actor's current state from PostgreSQL. A missing, inactive or role-mismatched actor fails with 401 even if the token still has a valid signature and expiry.
4. **Why use a transaction for evaluator provisioning?** The evaluator expects a usable set of actors. A failure in a profile insert or in signing raises an error before commit, so PostgreSQL rolls back the whole set.
5. **Why are evaluator accounts passwordless?** The hook issues signed, short-lived tokens after preparing actor and profile records. Credential rows and password hashing are needed only for accounts that use login.
6. **How does bulk insert change the workload?** UUIDs are allocated in memory, so foreign keys can be assembled before writing. One actor insert and up to three profile inserts handle the batch independently of actor count within the configured limits.
7. **Why longitude first in PostGIS?** `ST_MakePoint` takes Cartesian X and Y. In WGS 84, X is longitude and Y is latitude. Setting SRID 4326 and using geography lets PostGIS measure and project in meters.
8. **Can actors provisioned by separate calls work together?** Each call generates fresh actor IDs and tags them with a batch UUID. The tag supports provenance, while the authorization policies use role and resource ownership.
9. **How do admins get accounts?** An operator supplies separate local secrets to an explicit seed command. The public API only authenticates existing accounts. Evaluator input supports only customer, restaurant and rider counts.
10. **How will order routes enforce ownership?** Each route will check the operation's allowed roles and constrain database access by the appropriate stored customer, restaurant or assigned rider ID. Mutations will apply these checks with the state transition in the same transaction. Admin access needs a separate grant for each policy.

## Questions to practice

**Why split `app.ts` and `server.ts`?** The factory composes routes, logging, errors and database lifecycle. The entry point validates environment variables, binds the port and handles signals. Unit tests inject HTTP requests without binding sockets.

**What does readiness prove?** It opens or reuses a real PostgreSQL session, checks that the PostGIS extension is registered and invokes its library version function. Connection and query timeouts bound the work. Liveness stays independent of dependencies.

**What is guaranteed on shutdown?** Fastify stops accepting requests and permits active handlers to finish. The `onClose` hook then destroys Kysely's pool. The standalone migration process owns and destroys its own pool in a `finally` block.

**Why migrate when the PostGIS image already initializes the extension?** The container initialization prepares first-run development data. The migration records the application prerequisite on every target database and is safe to apply when the extension already exists. The integration test creates a fresh database from `template0` to verify that the migration actually installs it.

**What connects an HTTP error to a log line?** Fastify generates a UUID for each request and includes it in the request logger, response header and error envelope. The log serializers record method, status and short error codes while excluding raw credentials, body data and exception messages.

**What will enforce dispatch correctness later?** Order readiness and job insertion will be atomic. Queue claims coordinate workers, while separate business locks and database constraints will guard reservations, assignments and capacity. The acceptance transaction will read database time after locking the relevant state. Dispatch and its race tests are planned.

**How do the remaining features fit?** [Architecture](../ARCHITECTURE.md#planned-system) describes authorized order and payment state, location lookup, the worker, SSE replay and grounded AI support. The [API contract](API_CONTRACT.md) lists decisions that need evaluator confirmation before implementation.
