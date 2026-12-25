// The dashboard API of mobile-agent-testers, on Supabase.
// A port of the local server in scripts/dashboard.py: same routes, same rules.
//
//   GET  /run                    the whole run: personas, screens, groups (was /api/run)
//   GET  /screen?persona=&name=  a screenshot, redirected to its public URL in storage (was /api/screen)
//   POST /trace?persona=         save trace.json after an edit of the checks (was /api/trace)
//   POST /notes?persona=         save trace.notes.json after comments or merges (was /api/notes)
//
// Every call wants the dashboard token, in the header X-Dashboard-Token or the
// query ?t=, like the local server's printed link. The token lives in the
// MAT_DASHBOARD_TOKEN project secret; the page link carries it after #t=, and
// the page keeps it in sessionStorage and sends it back on every call.
// Writes also want the X-Dashboard: 1 header and a JSON body, as before: a page
// of another site can send neither without the browser asking first (CORS).
// With no MAT_DASHBOARD_TOKEN secret the API is open, for local development.
//
// The checks of a trace may change; the steps must stay as explored. The trace
// as explored sits next to the trace in the mat_personas row (explored), where
// the local server kept trace.explored.json.
import { createClient } from "npm:@supabase/supabase-js@2";

const NOTES_SCHEMA = "mobile-agent-testers.notes/0";

type Json = any;

const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const corsHeaders = (req: Request) => ({
  "Access-Control-Allow-Origin": req.headers.get("origin") ?? "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-dashboard, x-dashboard-token, prefer",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin",
});

const json = (req: Request, data: Json, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(req),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });

function sameToken(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let d = 0;
  for (let i = 0; i < ea.length; i++) d |= ea[i]! ^ eb[i]!;
  return d === 0;
}

function hasToken(req: Request, url: URL): boolean {
  const expected = Deno.env.get("MAT_DASHBOARD_TOKEN") ?? "";
  if (!expected) return true;
  const given = req.headers.get("X-Dashboard-Token") ?? url.searchParams.get("t") ?? "";
  return sameToken(given, expected);
}

const isObj = (v: Json) => v !== null && typeof v === "object" && !Array.isArray(v);

// ---------- the checks a trace must pass (port of scripts/dashboard.py:check_trace) ----------

function checkTrace(trace: Json): string[] {
  const problems: string[] = [];
  if (!isObj(trace)) return ["the trace is not a JSON object"];
  if (trace.schema !== "ecr.trace/0") problems.push('schema must be "ecr.trace/0"');
  const steps = trace.steps;
  if (!Array.isArray(steps) || !steps.length) return problems.concat(["a trace needs at least one step"]);
  const ids = steps.map((s: Json) => (isObj(s) ? s.id : null));
  if (ids.some((i: Json) => typeof i !== "string" || !i)) problems.push("every step needs an id");
  else if (new Set(ids).size !== ids.length) problems.push("two steps have the same id");
  for (const s of steps) {
    if (!isObj(s) || !isObj(s.action) || !s.action.kind) {
      problems.push(`step ${isObj(s) ? s.id : "?"} has no action`);
    }
  }
  const oracleIds: Json[] = [];
  for (const s of steps) {
    if (!isObj(s)) continue;
    const cps = s.checkpoints;
    if (cps === undefined || cps === null) continue;
    if (!Array.isArray(cps)) {
      problems.push(`step ${s.id} checkpoints must be a list`);
      continue;
    }
    for (const o of cps) {
      const check = isObj(o) ? o.check : null;
      const target = isObj(check) ? check.target : null;
      oracleIds.push(isObj(o) ? o.id : null);
      if (!isObj(check) || (check.kind !== "visible" && check.kind !== "notVisible") || !isObj(target) ||
        (!(("text" in target) || ("id" in target)))) {
        problems.push(`check ${oracleIds[oracleIds.length - 1]} must say visible or notVisible, of a text or an id`);
      } else {
        const observed = isObj(o) && o.observed !== undefined ? o.observed : "held";
        if (observed !== "held" && observed !== "failed") {
          problems.push(`check ${oracleIds[oracleIds.length - 1]}: observed is held or failed`);
        }
      }
    }
  }
  if (oracleIds.some((i: Json) => typeof i !== "string" || !i) || new Set(oracleIds).size !== oracleIds.length) {
    problems.push("every check needs its own id");
  }
  const first = isObj(steps[0]) ? steps[0].action : null;
  const adapter = trace.adapter;
  if (isObj(adapter) && adapter.id === "mobile-maestro" && (!isObj(first) || first.kind !== "launchApp")) {
    problems.push("the first step of a mobile trace must be launchApp");
  }
  return problems;
}

// The steps of a trace without their checkpoints: what "only checks can change" compares.
function stripSteps(trace: Json): Json {
  const steps = isObj(trace) && Array.isArray(trace.steps) ? trace.steps : [];
  return steps.filter((st: Json) => isObj(st)).map((st: Json) => {
    const c = { ...st };
    delete c.checkpoints;
    return c;
  });
}

// Key order never matters, as in the python dict equality of the local server:
// jsonb does not keep it either.
function canonical(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObj(v)) {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

// ---------- the run, the way load_run() of scripts/dashboard.py assembles it ----------

async function defaultRunId(): Promise<string> {
  const { data } = await sb.from("mat_runs").select("id").order("created_at").limit(1);
  return data?.[0]?.id ?? "";
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const at = url.pathname.lastIndexOf("/mat-api");
  const route = at >= 0 ? url.pathname.slice(at + "/mat-api".length) : url.pathname;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });

  if (route === "/" && req.method === "GET") {   // a health check: says nothing about any run
    return json(req, { ok: true, name: "mat-api" });
  }

  if (!hasToken(req, url)) {
    return json(req, { error: "open the link the dashboard printed: it holds the token" }, 403);
  }

  let runId = url.searchParams.get("run") ?? "";
  if (!runId) runId = await defaultRunId();
  if (!runId) return json(req, { error: "no run is loaded: run scripts/supabase_import.py first" }, 404);

  if (route === "/run" && req.method === "GET") {
    const { data: runRow, error: runErr } = await sb.from("mat_runs").select("*").eq("id", runId).maybeSingle();
    if (runErr) return json(req, { error: runErr.message }, 500);
    if (!runRow) return json(req, { error: "no such run" }, 404);
    const [p, s, g] = await Promise.all([
      sb.from("mat_personas").select("key,mapper,trace,notes,findings").eq("run_id", runId).order("key"),
      sb.from("mat_screens").select("persona_key,nn,file,title,grp,elements,saliency,url").eq("run_id", runId),
      sb.from("mat_groups").select("gid,title,count,members").eq("run_id", runId).order("gid"),
    ]);
    const err = p.error ?? s.error ?? g.error;
    if (err) return json(req, { error: err.message }, 500);
    const byPersona: Record<string, Json> = {};
    for (const sc of s.data ?? []) {
      const mine = (byPersona[sc.persona_key] ??= {});
      const one: Json = { file: sc.file, elements: sc.elements ?? [], title: sc.title ?? "", group: sc.grp, url: sc.url };
      if (sc.saliency) one.saliency = sc.saliency;
      mine[sc.nn] = one;
    }
    const groups: Record<string, Json> = {};
    for (const gr of g.data ?? []) {
      groups[gr.gid] = { title: gr.title ?? "", count: gr.count ?? 0, members: gr.members ?? [] };
    }
    return json(req, {
      run: runRow.title,
      ...(runRow.app_name ? { appName: runRow.app_name } : {}),
      ...(runRow.demo_note ? { demoNote: runRow.demo_note } : {}),
      static: false,
      ecr: false,
      personas: (p.data ?? []).map((row: Json) => ({
        key: row.key,
        mapper: !!row.mapper,
        trace: row.trace,
        notes: row.notes ?? { schema: NOTES_SCHEMA, screens: {}, steps: {} },
        findings: row.findings ?? null,
        screens: byPersona[row.key] ?? {},
      })),
      groups,
      groups0: groups,
    });
  }

  if (route === "/screen" && req.method === "GET") {
    const persona = url.searchParams.get("persona") ?? "";
    const name = url.searchParams.get("name") ?? "";
    if (!/^\d{1,4}\.(png|svg)$/.test(name)) return json(req, { error: "no such screen" }, 404);
    const nn = name.slice(0, name.lastIndexOf("."));
    const { data, error } = await sb.from("mat_screens").select("url").eq("run_id", runId)
      .eq("persona_key", persona).eq("nn", nn).maybeSingle();
    if (error) return json(req, { error: error.message }, 500);
    if (!data?.url) return json(req, { error: "no such screen" }, 404);
    return new Response(null, { status: 302, headers: { ...corsHeaders(req), Location: data.url, "Cache-Control": "no-store" } });
  }

  if (route === "/trace" && req.method === "POST") {
    if (req.headers.get("X-Dashboard") !== "1" || !(req.headers.get("content-type") ?? "").includes("application/json")) {
      return json(req, { error: "refused" }, 403);
    }
    let trace: Json;
    try {
      trace = await req.json();
    } catch {
      return json(req, { error: "not JSON" }, 400);
    }
    const persona = url.searchParams.get("persona") ?? "";
    const { data: row, error: rowErr } = await sb.from("mat_personas").select("trace,explored")
      .eq("run_id", runId).eq("key", persona).maybeSingle();
    if (rowErr) return json(req, { error: rowErr.message }, 500);
    if (!row) return json(req, { error: "no such persona" }, 404);
    let problems = checkTrace(trace);
    if (!problems.length && canonical(stripSteps(trace)) !== canonical(stripSteps(row.explored ?? row.trace))) {
      problems = ["only checks can change: the steps must stay as explored"];
    }
    if (problems.length) return json(req, { ok: false, problems }, 422);
    const patch: Json = { trace };
    if (!row.explored) patch.explored = row.trace;   // keep the explored steps, as trace.explored.json did
    const { error } = await sb.from("mat_personas").update(patch).eq("run_id", runId).eq("key", persona);
    if (error) return json(req, { ok: false, problems: [error.message] }, 500);
    return json(req, { ok: true, checkedByEcr: false });
  }

  if (route === "/notes" && req.method === "POST") {
    if (req.headers.get("X-Dashboard") !== "1" || !(req.headers.get("content-type") ?? "").includes("application/json")) {
      return json(req, { error: "refused" }, 403);
    }
    let notes: Json;
    try {
      notes = await req.json();
    } catch {
      return json(req, { error: "not JSON" }, 400);
    }
    if (!isObj(notes) || !isObj(notes.screens) || !isObj(notes.steps)) {
      return json(req, { error: "notes need a screens object" }, 400);
    }
    notes.schema = NOTES_SCHEMA;
    const persona = url.searchParams.get("persona") ?? "";
    const { error } = await sb.from("mat_personas").update({ notes }).eq("run_id", runId).eq("key", persona);
    if (error) return json(req, { ok: false, problems: [error.message] }, 500);
    return json(req, { ok: true });
  }

  return json(req, { error: "not found" }, 404);
});
