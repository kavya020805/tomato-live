# AI usage log

## 27 December 2026 — Phase 13C

The owner specified the budgets, the preview, the administrator rules and the limits of the work. Claude Code designed and implemented them on a local branch, with tests and documentation. All model answers in tests were scripted. No hosted model was called and nothing was deployed.

## 27 December 2026 — Phase 13B

The owner specified the audit, its evidence rules and its limits. Claude Code read the source, wrote a separate workflow check over HTTP, traced the one parked rider of the G2 run, changed the simulator, repeated three workloads and wrote the [audit](FINAL_AUDIT.md) with its interview answers. Everything ran in disposable local containers with synthetic data. Production was only read, and no hosted model was called.

## 27 December 2026 — Phase 13A

The owner specified the release order, the safety limits and the checks, opened SSH access, and approved a temporary admin account for one check. Claude Code traced the acceptance failures, wrote the fixes and release helpers, rehearsed the upgrade locally, deployed over the existing SSH identity and verified the public site. All production data it created was synthetic. One support question reached the hosted model, with two provider requests and 752 tokens.

## 27 December 2026 — Phase 12B

The owner specified the three views, the isolation and payment rules, the scope and the limits. Claude Code designed and implemented the demonstration backend, the live client, the local stack, the tests and the documentation, and reviewed screenshots of every view. Browser tests ran real deliveries through the local API image, worker and database. The label for an assisted answer was tested with an offline fixture. No hosted model, provider credits or production access were involved.

## 26 December 2026 — Phase 12A

The owner specified the product direction, visual rules, honesty requirements and limits. Claude Code designed and built the web client, its replay engine, map, tests and documentation, and reviewed screenshots of it in Chromium over several passes. Those reviews and measurements led to changes, including new marker drawing after the first version repainted the whole map for every step. All displayed activity comes from the recorded synthetic run. No hosted model, provider credits or production access were involved.

## 26 December 2026 — Phase 11B

The owner specified the workloads, fault scenarios, scope and limits. Claude Code traced the long pickup wait in the recorded timeline, wrote the fairness rule, the fault scenarios, the replay format and their tests, and ran every workload against local containers. The first fault trial failed and exposed a defect in the delay review, which has its own fix and regression tests. Support changes used local rules and offline fixtures. No hosted model, provider credits or production access were involved.

## 25 December 2026 — Phase 11A

The owner specified the scope, safety rules, profiles and required runs. Claude Code designed and implemented the simulator, its tests and documentation, and ran it against local containers. Its own tests exposed a scenario flaw in which no restaurant received both compatible and opposing orders. All actors, coordinates and payments are synthetic. Support questions used local rules and an offline fixture. No hosted model, provider credits or production access were involved.

## 25 December 2026 — Phase 10

Claude Code designed and implemented the shared request limits, migration, tests, Docker workloads and documentation. Verification used synthetic actors, signed test payments and disposable local containers. It also found and corrected a misplaced grant in the release script. Limits use fixed arithmetic in PostgreSQL and no model. No external inference, provider credits or production access were involved.

## 24–25 December 2026 — Phase 9

Codex implemented the geographical pressure calculation, worker priority, ADMIN aggregate route, tests and disposable Docker comparisons. The [measurements](SURGE.md#results) use synthetic orders, signed test payments and actual PostgreSQL deadlines. The scheduler uses deterministic arithmetic and local database evidence. No external model calls or production access were involved. Claude Code audited the result, fixed the expiry probe fallback and added its regression test.

## 24 December 2026 — Phase 8B

Codex extended the shared ETA calculation, tracking evidence and transactional wake-ups. It tested customer isolation and provider refresh with synthetic data and an offline provider fixture, then compared guided and independent simulated travel in disposable Docker stacks. The work used no paid inference or production resources.

## 24 December 2026 — Phase 8A

Codex implemented the deterministic route planner, migration, dispatch and lifecycle integration, rider endpoint and local tests. Verification used synthetic coordinates, disposable PostgreSQL and Docker, and the existing dispatch workload. The planner uses geographical calculations and makes no model calls.

## 23 December 2026 — Phase 7D

Codex compared the documented public contract and production proxy settings, built the read-only GitHub Actions monitor, and verified public responses using ordinary curl trust validation. Local fixtures exercised response and HTTP failures, timeouts, retries and the certificate lifetime threshold. Codex reviewed GitHub notification routing and the host's TLS, backup and migration privilege procedures. Production checks used only public GET requests.

## 23 December 2026 — Phase 7C

Codex prepared release, backup, restore, TLS and smoke-test tooling, checked vendor documentation and operated the owner's existing Lightsail instance over verified SSH. The [public verification](../PROGRESS.md) used one synthetic order. Groq `openai/gpt-oss-120b` selected `get_order_status` for “Where is my order?” and completed a validated plan. The API returned `AI_ASSISTED` using two provider requests, 757 reported tokens and 707 ms of inference. Credentials stayed out of source, images and CI. No application or model changes.

## 23 December 2026 — Phase 7B

Codex assisted with the Groq adapter, response validation, operational controls, synthetic verification command, tests and documentation. Development included checking the official Groq documentation and running offline protocol and database tests. The opt-in hosted check used synthetic orders and eight provider requests. No provider credentials belong in this log. [Runtime behavior and measured results](SUPPORT.md#hosted-inference) are documented separately.

## 23 December 2026 — Phase 7A

Codex implemented and tested authorized evidence tools, deterministic question handling, delay policy and admin review. Development used synthetic actors and isolated PostgreSQL and HTTP fixtures, including deliberately aged timestamps. The running service makes no model requests. [Support verification](SUPPORT.md) covers the deterministic path. Hosted tool calling and provider failure tests remain for Phase 7B.

## 22 December 2026 — Phase 6B

Codex implemented the deterministic ETA model, atomic movement updates and customer GET and SSE integration. It exercised real PostgreSQL/PostGIS and containerized HTTP. Simulated rider paths demonstrate the algorithm's response to changing inputs. Runtime ETA uses geographic distances and explicit assumptions. [Formulas, evidence and limits](ETA.md).

## 22 December 2026 — Phase 6A

Codex traced identity, order and assignment mutations, added transactional wake-ups and the authorized SSE gateway, and exercised snapshot races, privacy and recovery over real HTTP and PostgreSQL. The opt-in production-image benchmark records first snapshot and movement latency, lifecycle delivery and resource samples. [Design, reproduction and measurements](TRACKING.md).

## 22 December 2026 — Phase 5C

Codex traced the transaction paths and schema, tested independent pools and production containers, and reproduced delayed HTTP shutdown with an active keep-alive request. It added a drain regression and fix, corrected reuse classifications and wrote the seeded workload, fault checks and read-only reconciliation. A diagnostic run identified pool acquisition failures with seven concurrent integration files. The default now runs two files together with unchanged races and timeouts. Review the [local evidence and limits](RELIABILITY.md) before using these results in the walkthrough.

## 22 December 2026 — Phase 5B

Codex inspected the Phase 5A constraints on PostgreSQL, implemented conversion, lifecycle access and release, and added real lock, rollback and HTTP tests. A test initially woke an unrelated pending deadline. Restricting its artificial wake-up to missed requests isolated capacity reuse. The first benchmark log collection failed after the database audit. The runner now allows a larger Docker output buffer and retains separate sanitized results. Review active retry semantics and the [measured retry policy](DISPATCH.md#capacity-reuse-on-22-december-2026) with the evaluator.

## 22 December 2026 — Phase 5A

Codex reviewed the READY and cancellation transactions, designed the bounded slot and due-time queue, implemented matching, workers and rider reads, and wrote the integration tests, Docker smoke, benchmark and [decision record](DISPATCH.md). A forced database disconnect exposed a second client error event. The pool now handles that event as well as the rejected query. Review the provisional radius, offline policy and rotation with the evaluator. Acceptance and assignment are deferred.

## 21 December 2026 — Phase 4

Codex implemented rider location ingestion, timestamp ordering, freshness and spatial discovery, wrote integration tests and ran isolated Docker measurements. The initial broad plan timed out. Comparing isolated spatial calls with join loops led to keyed account and capacity lookups. Reviewed the [PostGIS distance semantics](../ARCHITECTURE.md#implemented-in-phase-4) and verified ordering with a case where spherical and spheroidal results differ. The time window, search bounds and response are implementation choices pending evaluator confirmation. [Measurements and limitations](GEOSPATIAL.md).

## 21 December 2026 — Phase 3.5

The owner specified the deployment architecture, audit scope, measurements and local-only verification. Codex reviewed the Docker build, startup, PostgreSQL driver and CI, chose a standalone production Compose file with a private database and loopback API, and wrote the deployment runbook. Codex used Context7, upstream references and the installed driver source to check verified TLS and pool behavior.

Codex ran a fresh image build, the existing signed payment smoke and automated suites, and used temporary local fixtures to measure resources and verify container replacement, shutdown and certificate rejection. The [deployment runbook](DEPLOYMENT.md#measured-resources) records observations and sizing assumptions. No hosting resources were provisioned.

## 21 December 2026 — Phase 3

The owner provided the payment contract, security constraints, duplicate policy and race scenarios. Codex inspected the existing order lock and payment gate, consulted Fastify, Node and PostgreSQL documentation, and implemented the scoped raw parser, signature verification, settlement ledger, simulation tool and tests. The implementation uses one success-only receipt per order and retains the existing lifecycle version.

Codex verified an independent Web Crypto signature, forced transactional failures, coordinated multi-pool races and exercised the production container over HTTP. The [verification record](../PROGRESS.md) distinguishes local measurements from hosted CI. Provider-specific assumptions are in the [contract](API_CONTRACT.md#signed-payment-webhook).

## 21 December 2026 — Phase 2

The owner specified the order scope, provisional API and concurrency acceptance criteria. Codex implemented the migration and order module, chose a deferred foreign key for transactional key reservation, and documented normalization, replay and lock ordering. Codex used Kysely, Fastify and PostgreSQL documentation to verify the transaction and request-validation behavior.

Codex wrote and ran Testcontainers cases covering real lock waits across separate API pools, transactional fault injection, profile changes and migration upgrades. A first integration run caught an event constraint that rejected a null reason on forward events. The constraint now explicitly permits a null reason and restricts supplied reasons to cancellation. Verification results and measured smoke runs are recorded in [progress](../PROGRESS.md).

## 21 December 2026 — Phase 1

Codex implemented actor persistence, controlled login, live role and account checks, resource ownership and evaluator provisioning in the existing service. The owner provided the endpoint contract, constraints and required verification. Codex selected the profile foreign-key model, per-process login limits and fixture placement policy, and documented the trade-offs. Context7 was quota-limited, so Codex checked upstream plugin, validator and PostGIS documentation.

The integration suite exposed ambiguous parameter types in the PostGIS projection overload. Codex added explicit floating-point casts and reran against real PostGIS. Run results and measurements are maintained in [progress](../PROGRESS.md).

## 21 December 2026 — Phase 0

Codex audited the Windows tooling, initialized Git, created the requested public repository using the authenticated personal account, and authored the workspace, API, database setup, tests, CI and first documentation. The project owner supplied the assessment requirements, scope and architectural direction.

Codex used upstream compatibility documentation and published package metadata to select versions, then verified the resolved dependencies through frozen installation, type checking, tests and a container build. A registry audit identified vulnerable Swagger UI transitive dependencies. Codex selected a patched Fastify-compatible static plugin override and verified the resulting dependency graph and served assets.

Local verification included 26 unit tests, three real PostgreSQL and PostGIS Testcontainers tests, migrations and a repeat run, and nine HTTP checks against the API container. The HTTP checks covered Swagger, the generated OpenAPI document, readiness failure and recovery through a database restart. The container terminated cleanly on SIGTERM. See [progress](../PROGRESS.md) for the current verification record.

Proposed dispatch, geospatial lookup, realtime, payment and support details are design drafts. They have no business implementation, benchmark or tested workload result in this phase. The project owner should independently review the implementation and use the [walkthrough questions](WALKTHROUGH.md) to prepare to explain it.
