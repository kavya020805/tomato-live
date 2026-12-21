# Tomato Live agent instructions

- Start with [PROGRESS.md](PROGRESS.md). Open only the code and documentation relevant to the current task. Use the [API contract](docs/API_CONTRACT.md) before changing an external route or schema and the [requirements](docs/REQUIREMENTS.md) for acceptance criteria.
- Implement only the requested phase. Keep one modular monolith, split network startup from application creation and give a future dispatch worker its own entry point. Keep PostgreSQL authoritative. Keep payment, dispatch and order state independent.
- Use the pinned Node and pnpm versions, strict TypeScript, parameterized SQL and small domain modules. Add dependencies and folders when required by real callers.
- Run `pnpm check` for local changes. Run `pnpm test:integration` for database, migrations and concurrency changes. Report skipped or unavailable checks explicitly. Document actual verification results in `PROGRESS.md`.
- Never store or print production or competition secrets. Keep `.env` ignored. Keep request bodies, credentials and database internals out of client errors and logs. Preserve resource ownership and exact evaluator routes and fields. Track ambiguous requirements as open questions.
- Use scoped Conventional Commits for genuine changes. Review staged content and scan for secrets and generated files before publishing. Preserve public history and actual commit dates.
