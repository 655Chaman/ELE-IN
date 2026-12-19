# Known Issues & Post-Mortems

## Persistent API Error 502 / "Failed to fetch" on Save

### Root Cause
The save campaign endpoint produces two distinct failures:

1. **502 Bad Gateway**: Caused by orphaned `uvicorn` Python processes running in the background holding port 8000. When `uvicorn --reload` restarts or a terminal is closed abruptly, the master process may die but leave ghost workers behind. The Vite proxy then routes requests to a dead worker, causing an instant dropped connection and a 502.

2. **"Failed to fetch"**: The backend is completely unreachable — no process is listening on port 8000 at all. This is a pure connectivity failure. The Vite proxy correctly propagates this as a network error to the browser.

A secondary cause was an **agent debugging contamination**: during a debugging session, `workspace_id: str = Depends(get_current_workspace)` was temporarily replaced with `workspace_id: str = "test-workspace"` in `elein.py`. This was left in place across ALL endpoints, causing all authenticated requests to route data into a `"test-workspace"` bucket instead of the actual user's workspace. This meant campaigns appeared to save (no error) but never showed up in the user's campaigns list.

### Resolution
1. All orphaned Python processes on port 8000 were forcefully killed using `lsof -i :8000` and `kill -9`.
2. `workspace_id: str = "test-workspace"` was replaced back to `workspace_id: str = Depends(get_current_workspace)` across all endpoints in `backend/app/api/routers/elein.py`.
3. Created `backend/start.sh` which kills port 8000 occupants before starting uvicorn — prevents ghost processes permanently.
4. Added `onError` handler to `frontend/vite.config.ts` Vite proxy so "Failed to fetch" now returns a clear 503 with an actionable message instead of a silent failure.
5. Updated error handling in `EleInCreateCampaign.tsx` to distinguish "backend not running" from API errors and give the user an actionable message.

### Prevention
- **Always start the backend using `./backend/start.sh`** — never run uvicorn directly. The script automatically clears ghost processes.
- **Never leave debug test values** (like `workspace_id = "test-workspace"`) in production code. If debugging, use a git stash or a test branch — never leave test stubs in files.
- If you ever temporarily change a `Depends(...)` for debugging, always revert it before finishing.

---

## Resume Draft Lands on Campaign Setup Instead of Sequence Step

### Root Cause
The draft autosave stored only the sequence nodes (from the tree store), not the full form state (campaign name, lead list, senders, step index). When "Resume Draft" was clicked, it navigated to `/new?resume=true`, loaded the nodes into the tree store, but the step state initialized to `0` (Campaign Setup), so the user had to manually navigate to the Sequence step again.

### Resolution
1. The draft autosave now writes `{ nodes, formState, step, timestamp }` to `localStorage` on every change.
2. The resume logic now restores: sequence nodes, all form fields (name, lead list, senders, etc.), and the exact step the user was on.
3. The draft is cleared from `localStorage` on successful save so the "Unsaved Draft" banner does not reappear after saving.

### Prevention
When saving any resumable state, always persist the **entire application state** needed to fully restore the UX context — not just the primary data. Include the navigation step, all form fields, and any UI selection state.

---

## Knowledge Base Scraping Hangs Indefinitely

### Root Cause
The URL scraper runs in a background task (`process_url_bg`). It successfully scraped the URL, but crashed while trying to generate embeddings because `get_active_nvidia_keys()` tried to query a missing table `system_api_keys`. Due to the exception, the task attempted to update the database asset status to "failed", but if the backend was running inside an isolated sandbox, the outbound connection to Supabase was blocked, causing the error handler to crash as well. This left the asset permanently marked as "processing", causing the UI to spin forever.

### Resolution
1. Added a `try/except` block inside `get_active_nvidia_keys()` in `elein_ai_service.py` so it gracefully falls back to `.env` variables if the `system_api_keys` table does not exist.
2. Verified that if the embedding step fails (e.g., due to missing LLM keys), the background task now successfully updates the database status to `failed`, and the UI shows the failure instantly.

### Prevention
- Never assume database tables exist without a `try/except` fallback, especially when migrating or setting up new environments.
- Always ensure error handlers in background tasks do not themselves throw unhandled exceptions.

---

## Local App Boot: Internal App Only (Never Hijack Root with Waitlist)

### Root Cause
Commit `df964da` configured `path="/"` to render `<EleInWaitlist />` for the public GitHub Pages marketing deploy. This caused local development servers (`http://localhost:5173/`) to boot into the public waitlist landing page instead of the core application dashboard (`/elein`).

### Resolution & Canonical Rule
1. **Root Route Contract**: In `core/frontend/App.tsx`, `path="/"` must ALWAYS be nested inside `<ProtectedRoute><AppLayout /></ProtectedRoute>` with `<Navigate to="/elein" replace />`.
2. **Public Waitlist Isolation**: The public waitlist must ONLY reside on `/waitlist`. It must NEVER hijack `/` for local development or authenticated workspace sessions.
3. **Canonical Startup Procedure**:
   - Backend: `./backend/start.sh` (always, never bare uvicorn).
   - Frontend: `npx vite --host` or `npm run dev`.
   - Verification: Confirm `http://127.0.0.1:8000/health` returns healthy and `http://localhost:5173/` routes to `/elein` (or `/login`).

---

## The "Three-Layer Logic Architecture" (Paranoia Framework)
Every single piece of logic or bug fix must rigorously pass through these three distinct, uncompromising layers before it is considered complete. Do not dilute the quality of any layer; each is a massive architectural step.

### Layer 0: The Foundational Layer
Solve the core issue. This is the basic implementation that everyone knows how to do. Get the fundamental mechanic working.

### Layer 1: Environmental Failure Analysis
Ask exactly this question: *"In what situations or in what environments will this foundational logic fail?"*
- Generate a comprehensive list of edge cases, race conditions, system crashes, network drops, or environmental shifts where the code breaks.
- Find a robust architectural solution for *each and every* identified failure point.
- Integrate these solutions into the codebase.

### Layer 2: Human Paranoia (The Human Error Element)
Ask exactly this question: *"How can a human make a mistake in this section?"*
- Assume the human user will do the stupidest, most extreme thing possible (e.g., clicking 50 times, typing the wrong format, leaving the app open in 10 tabs, misinterpreting the UI, doing exactly what they were told not to do).
- Generate a plethora of answers mapping out these human errors.
- Find a robust, physically preventative solution for *each and every* identified human error.
- Integrate these solutions into the codebase to completely block the user from harming themselves or the system.

---

## Mandatory End-to-End Audit & Zero-Blind-Spot Execution Framework

Every audit, UX overhaul, or production-readiness pass in this codebase MUST follow this exact five-phase sequence. **Never lean too early** — do not stop at surface-level code or declare a section clean after a green build.

### Phase 1: Local File Audit
- Read the target component/route and every local module, store, helper, and schema it directly imports or mutates.
- Identify dead code, unused state, mismatched field names, hardcoded/fake data, and visual/UX bloat.

### Phase 2: Full End-to-End User Journey Trace
Trace every single user action from click to database to background worker — never just the happy path:
1. **UI Control -> Local State / Store**: Verify every toggle, dropdown, input, Cancel/Escape revert, Undo/Redo, and auto-select default.
2. **Frontend Validation -> Save Draft & Step Navigation**: Test clicking Save Draft on *every* step (not just the final step), navigating backward/forward, reloading an existing draft or active campaign in Edit Mode, and resuming from `localStorage`.
3. **API Payload -> Backend Router (`POST` / `PUT` / action endpoints)**: Verify that every frontend guard is mirrored on the backend (workspace ownership, invalid ID combinations, account health, status transitions, negative/sentinel counts) and that every field sent by the UI is actually persisted and returned on reload.
4. **Database -> Background Worker / Orchestrator / Webhook Execution**: Verify that saved fields actually change runtime behavior (e.g., `exclude_list_id`, `stopOnReply`, node delay units, webhook auth headers) instead of being silently ignored.

### Phase 3: Secondary Surfaces, Modals & Control Panels
Never stop at the top-level screen. Inspect **every reachable secondary surface** before finalizing an audit:
- Every side drawer, node config panel, collapsed "Advanced / Optional" panel, confirmation modal, preflight modal, paywall modal, and studio modal opened from the screen.
- Every starter template, preset, and default payload — run them through the exact runtime validator and UI error-badge logic to ensure no default or preset triggers false errors or invalid state.

### Phase 4: Anti-Premature-Closure Rule (Never Lean Too Early)
- Do **not** begin patching after spotting the first 2–3 obvious UI issues; finish Phases 1–3 completely first so systemic frontend-to-backend gaps are caught in one pass.
- Never treat `tsc`, `oxlint`, `vite build`, or passing unit tests as proof of production readiness. Static checks do not catch silent data loss, race conditions, or broken cross-step flows.

### Phase 5: Fix & Sovereign Paranoia Re-Audit (7-Layer Crucible)
After implementing fixes and verifying builds/tests, brutally re-audit your own changes against all seven layers of `sovereign_paranoia_architecture.md`:
- **Layer 0 (Deterministic Core)**: Pure state machine, zero schema/field-name drift between frontend, API, and worker.
- **Layer 1 (Physics & Infra)**: Partial network failures, mid-flight save crashes, SWR cache staleness, non-atomic multi-request saves.
- **Layer 2 (Kinetic & Cognitive Human)**: Double-clicks, rapid switches, multi-tab draft overwrites, editing active campaigns, stale `localStorage` state.
- **Layer 3 (Adversarial & Byzantine)**: Tampered payloads, cross-workspace IDs, malformed/negative API values, prompt/template injection.
- **Layer 4 (Temporal & Scale Decay)**: Large lists, many senders, unbounded undo/autosave state, polling storms.
- **Layer 5 (Second-Order & Cascading Collapse)**: Defensive checks that accidentally deadlock valid edits, lock leads prematurely, or block recovery.
- **Layer 6 (Epistemic & Silent Failure)**: Returning `200 OK` / "Saved" while silently dropping fields, leaving orphaned DB state, or misreporting success.

### Post-Mortem Log: Mistakes Never to Repeat (Steps 1–3 Lessons)
1. **Only auditing the top-level canvas and missing secondary control panels**: Missed `EITreeNodeConfigPanel` Cancel/Escape corruption (merge-only `updateNodeData` couldn't remove newly added keys), duplicate `Escape` listeners, fake AI model names, and unwanted `Quick templates` / `High-Converting Openers` until pushed.
2. **Not validating presets & defaults against runtime validators**: Shipped starter templates in `eiTemplates.ts` that had redundant `if_connected` nodes, legacy `delayDays` keys, and `[Your Name]` placeholders, while `treeValidator.ts` missed `connection_ai_note`.
3. **Not tracing "Save Draft" on intermediate steps**: Failed to trace clicking "Save Draft" on Step 2 before senders were selected, which invoked `enrollAudienceForCampaign` -> HTTP 400 and risked prematurely locking leads as `in_campaign`.
4. **Frontend-only guards without backend enforcement**: Blocked `excludeListId === leadListId` and unhealthy senders (`CHALLENGE_REQUIRED`, `NEEDS_ATTENTION`) in React first, without checking `create_campaign` / `update_campaign` in `elein.py` for backend validation, workspace ownership, and metadata persistence.
5. **Exposing integration endpoints without auth context**: Left the Step 2 inbound webhook URL copy-box without surfacing that `inbound_webhooks.py` requires `X-API-Key` or `Authorization: Bearer`.
6. **Leaning too early on green builds**: Declared steps "done" once `tsc`/`oxlint`/`vite build`/`pytest` passed instead of brutally stress-testing every changed line through the 7-layer Sovereign Paranoia framework.
7. **Not self-auditing our own diff's failure paths & React re-render loops**: Introduced a duplicate-draft bug in `handleSaveDraft`'s `catch` block (stale `!effectiveCampaignId` after `POST DRAFT` succeeded before `PATCH /activate` threw `403`), left `if (isEvaluating) return;` blocking `abortRef.current.abort()`, and re-triggered a modal `useEffect` on parent prop updates that wiped `appliedSuccess`. **Mandatory rule**: Before declaring ANY fix complete, read your own diff end-to-end, trace every `catch`/error/abort path and every React prop->`useEffect` feedback loop, and write dedicated regression tests for every new guard added.

---

## Ponytail: Default Token-Efficient Engineering Mode (Mandatory Always-On)

Adopted from `https://github.com/dietrichgebert/ponytail` (`full` mode enabled by default on every coding, bug-fix, security, refactor, or review task unless explicitly turned off). Designed to save tokens exponentially while **never** relaxing security, correctness, accessibility, or Ele-in's 3-Layer / Zero-Blind-Spot verification gates.

1. **Before writing:** Read only the task and the exact code it touches. List every caller, test, fixture, config, and export affected, plus user data or callers it could break. That is scope; skip extra features and name what was skipped in one line.
2. **Smallest complete change (pick first option that works):**
   - Already in Ele-in (helper, component, service, validator, pattern)? Reuse it identically.
   - Standard library or platform native? Use it (unless a house helper exists). Never add a dependency for a few lines.
   - One clear readable line? Prefer it over a helper. Otherwise, write the minimum code that handles edge cases cleanly.
3. **Zero bloat:** No speculative abstractions, pass-through wrappers, unused options, boilerplate, or "for later" scaffolding. Deletion beats addition. Comment only non-obvious *why* in one line. Mark intentional bounded shortcuts with `# shortcut: <limit>, <when to upgrade>` (see `.agents/skills/ponytail/` and `.agents/skills/ponytail-debt/`).
4. **Fix root causes:** Before editing a bug or vulnerability, `grep` every caller and sibling, then fix once in shared code while preserving validation and error handling.
5. **Never cut:** Validation at trust boundaries, fail-closed security, error handling preventing data loss, accessibility, Ele-in 7-layer audit verification, or explicit user requirements.
6. **Mandatory small verification & concise closeout:** Non-trivial changes (branches, security, money, parsers, scripts) keep targeted regression tests/checks. Keep final replies lean and high-signal, ending with **one or two lines** naming what was skipped/not checked and any remaining risk the user must know.


