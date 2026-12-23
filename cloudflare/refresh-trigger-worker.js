/**
 * TrendScan Snapshot Refresh Trigger — Cloudflare Worker Cron
 *
 * Purpose:
 *   GitHub Actions cron is unreliable — scheduled runs are frequently
 *   delayed 30min–6h+ or dropped entirely during peak load. This Worker
 *   provides a backup trigger that fires on Cloudflare's cron scheduler
 *   (which is far more reliable) and calls GitHub's workflow_dispatch
 *   API to trigger the refresh-snapshot.yml workflow.
 *
 * Schedule:
 *   Every 2 hours, 24/7 (12 fires per day). Cron expression:
 *     0 0/2 * * *    (00:00, 02:00, 04:00, ... 22:00 UTC)
 *     (Audit F-14-b-15: written as `0 0/2` rather than the equivalent
 *     `0 * /2` form (the space is intentional) to avoid the JSDoc star-slash
 *     comment-terminator sequence. Both cron forms are accepted by Cloudflare;
 *     see REFRESH_TRIGGER_SETUP.md.)
 *   Cloudflare cron uses standard 5-field Unix cron syntax.
 *   More frequent than the GitHub Actions cron (0 4,10,16,22 * * *) it backs
 *   up — keeps the snapshot from ever going more than 2h stale.
 *
 *   CADENCE NOTE (2026-12-23): the DEPLOYED worker was raised from 4h to 2h
 *   in the Cloudflare dashboard (Triggers tab). This file's docs now match;
 *   observed cadence with GHA's 4×/day backstop is 15-17 runs/day. If you
 *   change the trigger again, update this header, REFRESH_TRIGGER_SETUP.md,
 *   the worker-watchdog + archive-probe thresholds in
 *   snapshot-health-check.yml, and README's cadence claims.
 *
 * Required secrets (set via Cloudflare dashboard or wrangler):
 *   GH_TOKEN         — GitHub PAT with `repo` + `workflow` scopes, OR a
 *                      fine-grained PAT with `Actions: write` + `Contents: read`
 *                      on trend-scan/trend-scan.github.io
 *   (Optional) NOTIFY_WEBHOOK — Slack/Discord webhook URL for failure alerts.
 *                      If set, sends a notification when the dispatch fails.
 *
 * Deploy:
 *   1. Go to https://dash.cloudflare.com → Workers & Pages → Create
 *   2. Name: trendscan-refresh-trigger
 *   3. Copy this entire file into the editor
 *   4. Set the GH_TOKEN secret (Settings → Variables → Add):
 *        GH_TOKEN = <your GitHub PAT>
 *   5. Click "Deploy"
 *   6. Go to the Triggers tab → Cron Triggers → Add cron trigger:
 *        Cron expression: 0 0/4 * * *  (see note above re: form)
 *   7. (Optional) Set NOTIFY_WEBHOOK for failure alerts
 *
 * Why this is needed:
 *   On 2026-07-22, GitHub Actions cron missed 3 consecutive scheduled runs
 *   (22:00, 04:00, 10:00 UTC) — only the user's manual dispatch fired.
 *   Without this backup, the snapshot could go stale for 18+ hours before
 *   anyone notices. The health-check workflow (snapshot-health-check.yml)
 *   opens a GitHub Issue when the snapshot is stale, but it ALSO runs on
 *   GitHub Actions cron — so when GitHub's scheduler is degraded, the
 *   alerting fails too. This Worker breaks that dependency.
 *
 * Free tier: 100,000 requests/day. We fire 12× daily (every 2h) = ~365/month.
 * Well within free tier.
 *
 * Verification:
 *   - Check Cloudflare Worker logs (Workers → your-worker → Real-time Logs)
 *     after each cron fire
 *   - Check GitHub Actions tab for new workflow_dispatch runs from
 *     "trend-scan[bot]" or whatever name the PAT is associated with
 *   - The Worker's fetch handler returns JSON status for manual testing:
 *       curl https://<worker-url>/
 *     → { "ok": true, "last_dispatch": "...", "last_run_id": 123 }
 *
 * Idempotency:
 *   GitHub's workflow_dispatch API will create a new run even if one is
 *   already in progress. The refresh-snapshot.yml workflow has a concurrency
 *   group `snapshot-refresh` with `cancel-in-progress: false`, so a second
 *   dispatch while one is running will queue but not cancel the first.
 *   Worst case: we get 2 refresh runs back-to-back, which is harmless.
 */

const REPO_OWNER = 'trend-scan';
const REPO_NAME = 'trend-scan.github.io';
const WORKFLOW_ID = 'refresh-snapshot.yml'; // can be filename or numeric ID
const REF = 'main';

// Audit F-14-b-3: constant-time string comparison for the X-Worker-Token shared secret.
// (See cloudflare/yahoo-proxy-worker.js for the same helper, with rationale.)
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) {
    let dummy = 0;
    for (let i = 0; i < b.length; i++) dummy |= b.charCodeAt(i) ^ b.charCodeAt(i % b.length);
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// In-memory state (resets on Worker restart)
// F-14-b-5 (2026-08-26): user chose option (c) — accept isolate-local
// state, remove the unreliable status endpoint. The previous status
// endpoint (GET /) returned _lastDispatch / _lastRunId / _lastError
// from isolate-local `let` variables that weren't shared across Worker
// isolates. The endpoint was therefore unreliable (different isolates
// could report different state) and also leaked operational info
// (last_error contained a 200-char slice of GitHub API responses —
// F-14-b-4). The status endpoint is now removed entirely; the /trigger
// endpoint (POST, X-Worker-Token gated) remains for ad-hoc manual
// triggers. Users who want to check refresh status should look at the
// GitHub Actions tab directly, which is the authoritative source.
let _lastDispatch = null;
let _lastRunId = null;
let _lastError = null;

/**
 * Trigger the refresh-snapshot workflow via GitHub's workflow_dispatch API.
 * Returns the HTTP status code and any error message.
 */
async function triggerRefresh(env) {
  const token = env.GH_TOKEN;
  if (!token) {
    throw new Error('GH_TOKEN secret not set on Worker');
  }

  const url = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/actions/workflows/${WORKFLOW_ID}/dispatches`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'trendscan-refresh-trigger-worker',
    },
    body: JSON.stringify({ ref: REF }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  // GitHub returns 204 No Content on success
  return { status: res.status, ok: true };
}

/**
 * Look up the most recent run of the refresh-snapshot workflow so we can
 * report the run number back to the caller (helpful for debugging).
 */
async function getLatestRunId(env) {
  const token = env.GH_TOKEN;
  if (!token) return null;

  const url = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/actions/workflows/${WORKFLOW_ID}/runs?per_page=1`;
  try {
    const res = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'trendscan-refresh-trigger-worker',
      },
    });
    if (!res.ok) return null;
    const d = await res.json();
    const run = d.workflow_runs?.[0];
    return run ? { id: run.id, number: run.run_number, status: run.status, created_at: run.created_at } : null;
  } catch {
    return null;
  }
}

/**
 * Send a notification to a Slack/Discord webhook if NOTIFY_WEBHOOK is set.
 * Both platforms accept the same JSON payload format with { text: "..." }.
 */
async function notify(env, message) {
  if (!env.NOTIFY_WEBHOOK) return;
  try {
    await fetch(env.NOTIFY_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `⚠️ TrendScan refresh-trigger: ${message}` }),
    });
  } catch {
    // Notification failures are non-fatal — log and move on
  }
}

/**
 * Scheduled handler — fires on Cloudflare cron trigger.
 */
export default {
  async scheduled(event, env, ctx) {
    const scheduledTime = new Date(event.scheduledTime).toISOString();
    console.log(`[${scheduledTime}] Cron trigger fired (cron: ${event.cron})`);

    try {
      const result = await triggerRefresh(env);
      _lastDispatch = scheduledTime;
      _lastError = null;
      console.log(`✓ Dispatched refresh-snapshot workflow (HTTP ${result.status})`);

      // Wait briefly for GitHub to register the run, then look up its ID
      await new Promise(r => setTimeout(r, 3000));
      const latestRun = await getLatestRunId(env);
      if (latestRun) {
        _lastRunId = latestRun;
        console.log(`  Latest run: #${latestRun.number} (id=${latestRun.id}, status=${latestRun.status})`);
      }
    } catch (e) {
      _lastError = e.message;
      console.error(`✗ Failed to dispatch refresh-snapshot: ${e.message}`);
      await notify(env, `Failed to dispatch refresh-snapshot workflow: ${e.message}`);
    }
  },

  /**
   * HTTP fetch handler — for manual testing and status checks.
   *
   * F-14-b-5 (2026-08-26): GET / status endpoint removed. The isolate-local
   * state variables (_lastDispatch, _lastRunId, _lastError) are not shared
   * across Worker isolates, so the status response was unreliable.
   * Users who want to check refresh status should look at the GitHub
   * Actions tab directly.
   *
   * POST /trigger → manually triggers a refresh (requires X-Worker-Token
   *                   header matching WORKER_TOKEN secret, for ad-hoc
   *                   testing). F-14-b-4: CORS restricted to TrendScan
   *                   origins only — previously allowed any origin (*),
   *                   which exposed the endpoint to cross-site requests.
   */
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // F-14-b-4 (2026-08-26): CORS restricted to TrendScan origins only.
    // Previously `Access-Control-Allow-Origin: *` allowed any website to
    // call the status / trigger endpoints. The trigger endpoint is gated
    // by X-Worker-Token (so abuse is bounded), but the status endpoint
    // exposed last_error containing GitHub API request URLs + rate-limit
    // hints — useful for reconnaissance. Now only TrendScan origins can
    // make cross-origin requests; same-origin requests (e.g., from the
    // deployed site) are allowed automatically.
    const allowedOrigins = [
      'https://trend-scan.github.io',
      'https://trendscan.github.io',
    ];
    const requestOrigin = request.headers.get('Origin') || '';
    const isAllowedOrigin = !requestOrigin || allowedOrigins.includes(requestOrigin);
    const corsOrigin = isAllowedOrigin ? (requestOrigin || allowedOrigins[0]) : 'null';

    const corsHeaders = {
      'Access-Control-Allow-Origin': corsOrigin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Worker-Token',
      'Vary': 'Origin',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // F-14-b-5: GET / status endpoint removed (see file-header note).
    // Return 404 with a helpful message for anyone who cached the old URL.
    if (url.pathname === '/' && request.method === 'GET') {
      return new Response(JSON.stringify({
        error: 'Status endpoint removed (F-14-b-5, 2026-08-26).',
        hint: 'Check GitHub Actions tab for refresh-snapshot workflow runs.',
        repo: `${REPO_OWNER}/${REPO_NAME}`,
        workflow: WORKFLOW_ID,
      }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ...corsHeaders },
      });
    }

    if (url.pathname === '/trigger' && request.method === 'POST') {
      // Manual trigger endpoint — requires token auth
      // Audit F-14-b-3: timing-safe compare + fail-closed when WORKER_TOKEN unset.
      const token = request.headers.get('X-Worker-Token') || '';
      const expectedToken = env.WORKER_TOKEN || '';
      if (!expectedToken) {
        return new Response(JSON.stringify({ error: 'Server misconfigured: WORKER_TOKEN not set.' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }
      if (!token || !timingSafeEqual(token, expectedToken)) {
        return new Response(JSON.stringify({ error: 'Unauthorized: missing or invalid X-Worker-Token header' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      try {
        const result = await triggerRefresh(env);
        _lastDispatch = new Date().toISOString();
        _lastError = null;
        await new Promise(r => setTimeout(r, 3000));
        const latestRun = await getLatestRunId(env);
        if (latestRun) _lastRunId = latestRun;
        return new Response(JSON.stringify({
          ok: true,
          dispatch_status: result.status,
          latest_run: latestRun,
        }, null, 2), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      } catch (e) {
        _lastError = e.message;
        return new Response(JSON.stringify({ ok: false, error: e.message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }
    }

    return new Response(JSON.stringify({ error: 'Not found', path: url.pathname }), {
      status: 404,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  },
};
