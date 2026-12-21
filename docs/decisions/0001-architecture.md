# ADR 0001 — Modular monolith with PostgreSQL

Status accepted for Phase 0. Business design is planned.

## Context

The backend handles a single city at a target of 50,000 orders per day. Evaluation includes 100 riders sending five-second pings and 300 orders over two minutes. The hardest requirements involve consistent order transitions, offer expiry and rider capacity across concurrent processes. The project also needs an implementation that one engineer can explain, run and inspect.

## Decision

Use Node 24 LTS and strict TypeScript in a pnpm workspace. Use Fastify with TypeBox schemas and Swagger to serve JSON and SSE from one API. Use Pino and server-generated request IDs for diagnostics. Use PostgreSQL 17 and PostGIS as the authoritative store. Kysely keeps ordinary queries typed and leaves room for parameterized spatial and locking SQL. Use Vitest and real PostGIS Testcontainers to verify runtime behavior. Build the API with Docker and use GitHub Actions as the repeatable quality gate.

Introduce an independent dispatch worker entry point when dispatch is implemented. An order readiness transition and job creation will share one PostgreSQL transaction. Claims will prevent two workers from handling the same pending row at once. Transaction-scoped locks and uniqueness constraints will separately protect order assignment and rider capacity. A claim abandoned by a worker will become available for recovery. Persist event records with their state changes, then notify interested processes after commit.

## Consequences

Data invariants live in PostgreSQL and hold through split API and worker deployments. Worker polling, retries, event retention and transaction lock ordering need explicit policies and tests. PostGIS requires a compatible installation and fresh environments run the same tracked migration. The API runtime and migration job can use separate database roles in production.

Redis, Kafka and independently deployed services would add coordination, deployment and recovery surfaces. Defer them until measurements demonstrate that the PostgreSQL approach misses a documented requirement. Keep one modular codebase and add boundaries at the domain and process level.
