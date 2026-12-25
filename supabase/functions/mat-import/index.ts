// The ingest pipeline of the mobile-agent-testers port on Supabase.
// scripts/supabase_import.py calls it: it computed the run with the repo's own
// dashboard.load_run(), then sends it here in batches.
//
//   POST { kind: "reset",    run: { id, title, app_name?, demo_note?, source? } }
//   POST { kind: "personas", runId, rows: [{ key, mapper, trace, explored?, notes?, findings? }] }
//   POST { kind: "screens",  runId, rows: [{ nn, file, title, grp, elements, saliency?, storagePath }] }
//   POST { kind: "groups",   runId, rows: [{ gid, title, count, members }] }
//   POST { kind: "files",    files: [{ path, b64, contentType }] }
//
// "reset" replaces the whole run (its rows cascade), "files" uploads screenshots
// into the public mat-screens bucket and returns their URLs. "pull-files"
// uploads screenshots fetched from a public base URL (a pushed branch of this
// repo, for instance): the machine that runs the import never needs to reach
// Supabase. Every call wants the shared ingest key in X-Mat-Import-Key, which
// lives in the MAT_IMPORT_KEY project secret. Callers:
// scripts/supabase_import.py, and nothing else.
import { createClient } from "npm:@supabase/supabase-js@2";

const BUCKET = "mat-screens";

type Json = any;

const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const json = (data: Json, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

function sameKey(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let d = 0;
  for (let i = 0; i < ea.length; i++) d |= ea[i]! ^ eb[i]!;
  return d === 0;
}

let bucketReady = false;
async function ensureBucket(): Promise<string | null> {
  if (bucketReady) return null;
  const { error } = await sb.storage.createBucket(BUCKET, {
    public: true,
    fileSizeLimit: 5242880,
    allowedMimeTypes: ["image/png", "image/svg+xml"],
  });
  if (error && !/already|duplicate|exists/i.test(`${error.name ?? ""} ${error.message ?? ""}`)) {
    return error.message ?? "could not create the bucket";
  }
  bucketReady = true;
  return null;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
  const expected = Deno.env.get("MAT_IMPORT_KEY") ?? "";
  if (!expected || !sameKey(req.headers.get("X-Mat-Import-Key") ?? "", expected)) {
    return json({ ok: false, error: "forbidden" }, 403);
  }
  let body: Json;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "not JSON" }, 400);
  }
  try {
    switch (body.kind) {
      case "reset": {
        if (!body.run?.id || !body.run?.title) return json({ ok: false, error: "a run needs an id and a title" }, 400);
        const del = await sb.from("mat_runs").delete().eq("id", body.run.id);
        if (del.error) return json({ ok: false, error: del.error.message }, 500);
        const { error } = await sb.from("mat_runs").insert({
          id: body.run.id,
          title: body.run.title,
          ...(body.run.app_name !== undefined ? { app_name: body.run.app_name } : {}),
          ...(body.run.demo_note !== undefined ? { demo_note: body.run.demo_note } : {}),
          source: body.run.source ?? {},
        });
        if (error) return json({ ok: false, error: error.message }, 500);
        return json({ ok: true, reset: body.run.id });
      }
      case "personas": {
        const rows = (body.rows ?? []).map((r: Json) => ({
          run_id: body.runId,
          key: r.key,
          mapper: !!r.mapper,
          trace: r.trace,
          explored: r.explored ?? null,
          findings: r.findings ?? null,
          ...(r.notes !== undefined ? { notes: r.notes } : {}),
        }));
        if (!rows.length) return json({ ok: true, personas: 0 });
        const { error } = await sb.from("mat_personas").upsert(rows);
        if (error) return json({ ok: false, error: error.message }, 500);
        return json({ ok: true, personas: rows.length });
      }
      case "screens": {
        const rows = (body.rows ?? []).map((r: Json) => ({
          run_id: body.runId,
          persona_key: r.personaKey,
          nn: r.nn,
          file: r.file,
          title: r.title ?? "",
          grp: r.grp,
          elements: r.elements ?? [],
          ...(r.saliency !== undefined ? { saliency: r.saliency } : {}),
          storage_path: r.storagePath,
          url: r.url,
        }));
        if (!rows.length) return json({ ok: true, screens: 0 });
        const { error } = await sb.from("mat_screens").upsert(rows);
        if (error) return json({ ok: false, error: error.message }, 500);
        return json({ ok: true, screens: rows.length });
      }
      case "groups": {
        const rows = (body.rows ?? []).map((r: Json) => ({
          run_id: body.runId,
          gid: r.gid,
          title: r.title ?? "",
          count: r.count ?? 0,
          members: r.members ?? [],
        }));
        if (!rows.length) return json({ ok: true, groups: 0 });
        const { error } = await sb.from("mat_groups").upsert(rows);
        if (error) return json({ ok: false, error: error.message }, 500);
        return json({ ok: true, groups: rows.length });
      }
      case "files": {
        const err = await ensureBucket();
        if (err) return json({ ok: false, error: err }, 500);
        const out: Json[] = [];
        for (const f of body.files ?? []) {
          if (!/^image\/(png|svg\+xml)$/.test(f.contentType ?? "")) {
            return json({ ok: false, error: `bad content type for ${f.path}` }, 400);
          }
          const bytes = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0));
          const { error } = await sb.storage.from(BUCKET).upload(f.path, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), {
            contentType: f.contentType,
            upsert: true,
          });
          if (error) return json({ ok: false, error: `${f.path}: ${error.message}` }, 500);
          out.push({ path: f.path, url: sb.storage.from(BUCKET).getPublicUrl(f.path).data.publicUrl });
        }
        return json({ ok: true, files: out });
      }
      case "pull-files": {
        // body: { base, files: [{ path, src, contentType }] } — fetches each
        // file from base + src and uploads it to the bucket at path.
        const err = await ensureBucket();
        if (err) return json({ ok: false, error: err }, 500);
        const base = String(body.base ?? "").replace(/\/+$/, "");
        if (!base) return json({ ok: false, error: "pull-files wants a base URL" }, 400);
        const out: Json[] = [];
        for (const f of body.files ?? []) {
          try {
            const res = await fetch(`${base}/${f.src}`);
            if (!res.ok) {
              out.push({ path: f.path, error: `HTTP ${res.status}` });
              continue;
            }
            const buf = await res.arrayBuffer();
            const { error } = await sb.storage.from(BUCKET).upload(f.path, buf, {
              contentType: f.contentType,
              upsert: true,
            });
            out.push(error ? { path: f.path, error: error.message }
              : { path: f.path, size: buf.byteLength, url: sb.storage.from(BUCKET).getPublicUrl(f.path).data.publicUrl });
          } catch (e) {
            out.push({ path: f.path, error: String((e as Error)?.message ?? e) });
          }
        }
        return json({ ok: out.every((o) => !o.error), files: out });
      }
      default:
        return json({ ok: false, error: "unknown kind" }, 400);
    }
  } catch (e) {
    return json({ ok: false, error: String((e as Error)?.message ?? e) }, 500);
  }
});
