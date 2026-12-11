# Postgres 16 with BOTH extensions this app needs:
#   - Apache AGE (relationship graph) — from the apache/age base image (release_PG16_1.6.0)
#   - pgvector (embeddings: memories, nvc_knowledge, people)
#
# Why: the official apache/age image does NOT ship pgvector, and pgvector/pgvector:pg16
# does NOT ship AGE. Switching to either one alone breaks the app.
#
# Build & push for the Hetzner server (amd64 — note the platform flag, Macs are arm64):
#   cd /Users/alexanderbuckner/+Code/empathy-link-backend
#   docker buildx build --platform linux/amd64 \
#     -f docker/pg16-age-pgvector.Dockerfile \
#     -t <YOUR_REGISTRY>/<YOUR_USER>/postgres:16-age-1.6.0-pgvector \
#     --push docker
#
# Then in Coolify: Postgres service → image = <YOUR_REGISTRY>/<YOUR_USER>/postgres:16-age-1.6.0-pgvector
# (keep the existing data volume!), redeploy. Afterwards: npx drizzle-kit push,
# npx tsx scripts/setup-age.ts, npx tsx scripts/backfill-graph.ts (see docs/AGE-SETUP.md).

FROM apache/age:release_PG16_1.6.0

RUN apt-get update \
	&& apt-get install -y --no-install-recommends postgresql-16-pgvector \
	&& rm -rf /var/lib/apt/lists/*
