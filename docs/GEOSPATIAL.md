# Phase 4 geospatial measurements

Local run on 21 December 2026, Windows x64, Node 24.24.0, pnpm 10.34.10, Docker Desktop Engine 29.6.2, Linux amd64, PostgreSQL 17 and PostGIS 3.7. Run from the repository root with the pinned tools and Docker running.

```powershell
docker build -t tomato-live-api:smoke .
corepack pnpm location:bench
```

The command creates a private network, fresh PostGIS container and two production API containers with temporary credentials and loopback ports. It runs the compiled migrations twice and provisions evaluator tokens in memory. It ignores the developer database URL. It removes the containers, anonymous database volume and network on completion. It prints summaries without tokens, coordinates or raw plans. Run separately from CI and other load. A failed or interrupted Docker daemon may require cleanup of the affected `location-<uuid>` resources.

## Query plans

The fixture generates a dense central cluster around Ahmedabad and a wider disk extending roughly 24 km. Three riders start close to pickup. Every fifth rider has an expired fix, every nineteenth lacks a point and every 37th account is inactive. These groups overlap. Each size starts clean. The script analyzes the three tables, warms the production statement once per radius, then uses `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` without changing planner settings. These are individual warm samples, not percentiles.

| Riders | Radius m | Eligible / returned (limit 10) | Plan / execute ms | GiST access | Examined / filtered | Shared hits / reads |
| -----: | -------: | -----------------------------: | ----------------: | ----------- | ------------------: | ------------------: |
|    100 |      300 |                          3 / 3 |     0.183 / 0.163 | Index       |               5 / 2 |              10 / 0 |
|    100 |   20,000 |                        60 / 10 |     0.220 / 0.863 | Index       |             90 / 30 |              84 / 0 |
|  1,000 |      300 |                        22 / 10 |     0.297 / 0.374 | Bitmap      |              31 / 9 |             122 / 0 |
|  1,000 |   20,000 |                       606 / 10 |     1.275 / 6.593 | Index       |           914 / 308 |           2,303 / 0 |
| 10,000 |      300 |                       164 / 10 |     0.837 / 4.246 | Bitmap      |           317 / 153 |             868 / 0 |
| 10,000 |   20,000 |                     6,119 / 10 |  11.815 / 116.926 | Index       |       9,128 / 3,009 |          27,448 / 0 |

Eligible is the sort input. Examined counts location tuples returned plus rows removed by the scan filter, including exact radius, freshness and active-account checks. Bitmap means a GiST bitmap index scan feeding a bitmap heap scan. Buffers are root totals, including repeated hits. The widest 10,000-rider run spent 20.734 ms in JIT. The spatial index helped most at 300 m, where it narrowed 9,474 stored points to 317 for filtering. A broad radius still requires exact ranking of thousands of points.

**Planner diagnosis.** An earlier three-table join estimated one location match at 20 km. At 1,000 riders the resulting nested loops scanned actors 623 times and profiles 606 times (168.275 ms in a diagnostic sample). At 10,000 it exceeded the two-second statement limit. Separate radius and distance aggregates each took under 80 ms including the client round trip. Scalar primary-key lookups in the same statement preserved eligibility before limiting. At 10,000 and 20 km PostgreSQL used 7,289 indexed account probes and only ten indexed capacity lookups. At 100 it chose small sequential identity scans. No per-rider network round trips or planner hints were needed.

**Freshness index experiment.** At 10,000 riders an additional B-tree on receipt fed 7,579 entries into a bitmap intersection. At 300 m the sample took 2.931 ms with 875 buffer hits, compared with 4.246 ms and 868 hits above. At 20 km it took 58.533 ms with 22,080 hits. The second run had warmer caches. Broad searches may benefit, but the selective case showed no reduction in buffer work. Every accepted ping would maintain another changing key. The migration keeps only the primary key and GiST. The benchmark drops the trial index before measuring writes. A sustained comparison of WAL and vacuum cost remains open.

A second run against the final image returned the same 164 and 6,119 candidates at 10,000 riders. Execution took 2.584 and 78.064 ms without the receipt index and 3.203 and 87.227 ms with it. The timing advantage did not repeat.

## Moving riders

All writes used real authenticated HTTP over Docker loopback, including response parsing. The load generator scheduled one ping every 50 ms across 100 riders for twelve rounds. The distinct burst and same-rider race launched all requests together. Only the race alternated between APIs, each with its own pool, using shuffled source times ten milliseconds apart. Other runs used one API. Mixed searches ran directly through a separate bounded Kysely pool at 1 km, limit ten. No Fastify injection was timed.

| Scenario                     | Seconds | Attempts | Success | Stale 409 | Unexpected | Attempts/s |       p50 / p95 / p99 ms | Correct / final rows |
| ---------------------------- | ------: | -------: | ------: | --------: | ---------: | ---------: | -----------------------: | -------------------: |
| Five-second cadence          |  60.009 |    1,200 |   1,200 |         0 |          0 |      20.00 |    11.37 / 15.52 / 21.12 |            100 / 100 |
| Distinct burst               |   0.370 |      100 |     100 |         0 |          0 |     270.24 | 322.03 / 350.00 / 350.81 |            100 / 100 |
| Same rider                   |   0.463 |      100 |       6 |        94 |          0 |     215.90 | 228.21 / 431.83 / 434.22 |                1 / 1 |
| Mixed writes                 |  10.008 |      400 |     400 |         0 |          0 |      39.97 |    10.74 / 15.23 / 24.24 |            100 / 100 |
| Mixed searches (same window) |  10.008 |      400 |     400 |         0 |          0 |      39.97 |      6.77 / 9.33 / 10.90 |            100 / 100 |
| Higher rate                  |  10.000 |    1,000 |   1,000 |         0 |          0 |     100.00 |     9.75 / 13.38 / 20.10 |            100 / 100 |

Each run starts with empty locations. The script compares each final stored X/Y pair to its expected last position. The race retained the greatest observation and accepted about 13 writes/s. Its success count depends on lock order. Latencies include expected conflicts. Mixed reads check ordering, uniqueness, capacity, radius and full results after warm-up. Rates use unrounded elapsed time including scheduled intervals and exclude setup and final verification.

Across 33 Docker stats samples per container during the workloads, maximum observed memory was 90.01 MiB for API A, 48.07 MiB for API B and 132 MiB for PostgreSQL. Highest observed CPU was 50.98%, 44.78% and 145.10% respectively (100% per core). Sampling can miss short peaks. The pools retained ten connections per process, two-second checkout and statement limits and three-second client query limits. These short local trials do not establish sustained production capacity or vacuum equilibrium.
