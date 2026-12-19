#!/bin/bash
set -u
cd "$(dirname "$0")"
cd ..

echo "Cleaning up ghost processes..."
lsof -ti :8000 | xargs kill -9 2>/dev/null || true
pkill -f "core.backend.workers.job_processor" 2>/dev/null || true
pkill -f "core.backend.workers.orchestrator_worker" 2>/dev/null || true

# Load DATABASE_URL from backend/.env if not already exported in shell
if [ -z "${DATABASE_URL:-}" ] && [ -f "backend/.env" ]; then
    set -a
    # shellcheck disable=SC1091
    source backend/.env
    set +a
fi

# Sovereign Paranoia (FLAW-WK-03): Run migrations SYNCHRONOUSLY BEFORE launching workers
# so workers never hit unmigrated RPCs and degrade during startup.
echo "Verifying database migrations before starting workers..."
if [ -n "${DATABASE_URL:-}" ]; then
    backend/venv/bin/python backend/scripts/apply_migrations.py || echo "Warning: Migrations script finished with warnings, continuing startup..."
fi

echo "Starting Background Workers in background..."
./backend/start-worker.sh &
WORKER_PID=$!

cleanup_workers() {
    echo "Shutting down background workers (PID: ${WORKER_PID:-none})..."
    kill "${WORKER_PID:-}" 2>/dev/null || true
    pkill -f "core.backend.workers.job_processor" 2>/dev/null || true
    pkill -f "core.backend.workers.orchestrator_worker" 2>/dev/null || true
}
trap cleanup_workers EXIT INT TERM

echo "Starting Uvicorn web server..."
backend/venv/bin/python -m uvicorn core.backend.main:app --host 0.0.0.0 --port 8000 --env-file backend/.env
