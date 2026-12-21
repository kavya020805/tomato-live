# AI usage log

## 21 December 2026 — Phase 0

Codex audited the Windows tooling, initialized Git, created the requested public repository using the authenticated personal account, and authored the workspace, API, database setup, tests, CI and first documentation. The project owner supplied the assessment requirements, scope and architectural direction.

Codex used upstream compatibility documentation and published package metadata to select versions, then verified the resolved dependencies through frozen installation, type checking, tests and a container build. A registry audit identified vulnerable Swagger UI transitive dependencies. Codex selected a patched Fastify-compatible static plugin override and verified the resulting dependency graph and served assets.

Local verification included 26 unit tests, three real PostgreSQL and PostGIS Testcontainers tests, migrations and a repeat run, and nine HTTP checks against the API container. The HTTP checks covered Swagger, the generated OpenAPI document, readiness failure and recovery through a database restart. The container terminated cleanly on SIGTERM. See [progress](../PROGRESS.md) for the current verification record.

Proposed dispatch, geospatial lookup, realtime, payment and support details are design drafts. They have no business implementation, benchmark or tested workload result in this phase. The project owner should independently review the implementation and use the [walkthrough questions](WALKTHROUGH.md) to prepare to explain it.
