# Phase 0 technical walkthrough

Start the database, run the migration and start the API using the [README commands](../README.md#local-setup). Open `/docs` and inspect `/docs/json`. A request to an unknown path shows how the API returns a machine-readable error and attaches the request ID. In a local demo, stop the development database to show `/health` returning 200 and `/ready` returning 503. Start it again and wait for readiness to recover.

## Questions to practice

**Why split `app.ts` and `server.ts`?** The factory composes routes, logging, errors and database lifecycle. The entry point validates environment variables, binds the port and handles signals. Unit tests inject HTTP requests without binding sockets.

**What does readiness prove?** It opens or reuses a real PostgreSQL session, checks that the PostGIS extension is registered and invokes its library version function. Connection and query timeouts bound the work. Liveness stays independent of dependencies.

**What is guaranteed on shutdown?** Fastify stops accepting requests and permits active handlers to finish. The `onClose` hook then destroys Kysely's pool. The standalone migration process owns and destroys its own pool in a `finally` block.

**Why migrate when the PostGIS image already initializes the extension?** The container initialization prepares first-run development data. The migration records the application prerequisite on every target database and is safe to apply when the extension already exists. The integration test creates a fresh database from `template0` to verify that the migration actually installs it.

**What connects an HTTP error to a log line?** Fastify generates a UUID for each request and includes it in the request logger, response header and error envelope. The log serializers record method, status and short error codes while excluding raw credentials, body data and exception messages.

**What will enforce dispatch correctness later?** Order readiness and job insertion will be atomic. Queue claims coordinate workers, while separate business locks and database constraints will guard reservations, assignments and capacity. The acceptance transaction will read database time after locking the relevant state. Dispatch and its race tests are planned.

**How do the remaining features fit?** [Architecture](../ARCHITECTURE.md#planned-system) describes authorized order and payment state, location lookup, the worker, SSE replay and grounded AI support. The [API contract](API_CONTRACT.md) lists decisions that need evaluator confirmation before implementation.
