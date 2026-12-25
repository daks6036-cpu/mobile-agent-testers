"""Loads a collected run into Supabase: the data side of the full port.

The backend of the dashboard lives in supabase/: the schema in
supabase/migrations, the API in supabase/functions/mat-api (a port of the local
server of scripts/dashboard.py) and the ingest in supabase/functions/mat-import,
which this script drives.

Usage:
  python3 scripts/supabase_import.py --url https://<project-ref>.supabase.co \
      [--key <MAT_IMPORT_KEY>] [--token <MAT_DASHBOARD_TOKEN>] \
      <collected run dir> [<another dir> ...] [--run-id ID] [--title T] \
      [--batch-bytes N] [--verify-only]

--key and --token default to the environment variables MAT_IMPORT_KEY and
MAT_DASHBOARD_TOKEN. The key travels in the X-Mat-Import-Key header and is
wanted by mat-import only; the token is what the dashboard uses on mat-api.

What it does, in the order of scripts/dashboard.py:
  1. reads the run with the repo's own dashboard.load_run(): the same screen
     grouping, titles, elements and notes the local server computes;
  2. uploads every screenshot into the public mat-screens bucket;
  3. writes the run, the personas (trace, explored, notes, findings), the
     screens and the screen groups through the mat-import edge function, in
     batches small enough for one request;
  4. with a token, reads the run back from mat-api and checks that every
     persona, screen, group, trace, note and finding arrived unchanged.

Machines that cannot reach Supabase (a restricted sandbox, for instance) use
--sql-out DIR instead of --key: the script writes one .sql file per request,
each a net.http_post call of pg_net (the key comes from vault.decrypted_secrets,
or from --embed-key), and screenshots are pulled by mat-import from a public
base URL (--files-from, by default this repo at HEAD on jsDelivr).
"""
import argparse
import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dashboard import load_run  # noqa: E402  the grouping of the local server itself

MEDIA = {".png": "image/png", ".svg": "image/svg+xml"}


# ---------- one plan of requests, in either mode ----------

def public_url(project_url, path):
    """The URL storage serves the object at, the same getPublicUrl() builds."""
    return f"{project_url.rstrip('/')}/storage/v1/object/public/mat-screens/{urllib.parse.quote(path)}"


def plan(project_url, run, meta, run_id, roots, batch_bytes, files_base=None, files_per_request=12):
    """Every request mat-import gets, in order. Files with no files_base are
    sent inline (base64); with one, mat-import pulls them from that URL."""
    steps = []
    source = {"roots": [r.name for r in roots]}
    if meta["about"]:
        source["demo"] = meta["about"]
    for root in roots:
        note = root / "SOURCE.md"
        if note.is_file():
            source["source_md"] = note.read_text(encoding="utf-8")[:4000]

    steps.append(("reset", {"kind": "reset", "run": {"id": run_id, "title": meta["title"],
                                                     "app_name": meta["app_name"], "demo_note": meta["demo_note"],
                                                     "source": source}}))

    personas = []
    screens = []
    files = []
    for p in run["personas"]:
        personas.append({
            "key": p["key"], "mapper": p["mapper"], "trace": p["trace"], "explored": p["trace"],
            "notes": p["notes"], "findings": p["findings"],
        })
        for nn, s in p["screens"].items():
            path = f"runs/{run_id}/personas/{p['key']}/{s['file']}"
            src = None
            for root in roots:
                cand = root / p["key"] / s["file"]
                if cand.is_file():
                    src = cand
                    break
            if src is None:
                raise SystemExit(f"missing screenshot file for {p['key']} {nn}: {s['file']}")
            screens.append({"personaKey": p["key"], "nn": nn, "file": s["file"], "title": s["title"],
                            "grp": s["group"], "elements": s["elements"],
                            **({"saliency": s["saliency"]} if "saliency" in s else {}),
                            "storagePath": path, "url": public_url(project_url, path)})
            one = {"path": path, "contentType": MEDIA[src.suffix], "src": src}
            if files_base is None:
                one["b64"] = base64.b64encode(src.read_bytes()).decode("ascii")
            else:
                one["srcUrl"] = f"{files_base}/{repo_rel(src)}"
            files.append(one)

    groups = [{"gid": gid, "title": g["title"], "count": g["count"], "members": g["members"]}
              for gid, g in run["groups"].items()]

    size = lambda rows: len(json.dumps(rows, ensure_ascii=False))
    for kind, rows in (("personas", personas), ("screens", screens), ("groups", groups)):
        batch, n = [], 0
        for r in rows:
            k = size([r])
            if batch and n + k > batch_bytes:
                steps.append((kind, {"kind": kind, "runId": run_id, "rows": batch}))
                batch, n = [], 0
            batch.append(r)
            n += k
        if batch:
            steps.append((kind, {"kind": kind, "runId": run_id, "rows": batch}))
    if files_base is None:
        batch = []
        for f in files:
            if batch and size(batch) + len(f["b64"]) > batch_bytes:
                steps.append(("files", {"kind": "files", "files": batch}))
                batch = []
            batch.append({"path": f["path"], "b64": f["b64"], "contentType": f["contentType"]})
        if batch:
            steps.append(("files", {"kind": "files", "files": batch}))
    else:
        for i in range(0, len(files), files_per_request):
            batch = [{"path": f["path"], "src": f["srcUrl"], "contentType": f["contentType"]}
                     for f in files[i:i + files_per_request]]
            steps.append(("pull-files", {"kind": "pull-files", "base": files_base, "files": batch}))
    return steps, {"personas": len(personas), "screens": len(screens), "groups": len(groups), "files": len(files)}


def repo_rel(path):
    """The path of a file in this repo, for a public base URL of the branch."""
    top = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=True).stdout.strip()
    return Path(path).resolve().relative_to(Path(top)).as_posix()


# ---------- direct mode ----------

def call_import(base, key, payload):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"{base.rstrip('/')}/functions/v1/mat-import", data=data,
        headers={"Content-Type": "application/json", "X-Mat-Import-Key": key}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            out = json.loads(r.read().decode("utf-8"))
            if not out.get("ok"):
                raise RuntimeError(out.get("error", "import failed"))
            return out
    except urllib.error.HTTPError as e:
        body = ""
        try:
            body = e.read().decode("utf-8", "replace")[:300]
        except OSError:
            pass
        if e.code in (401, 403):
            raise SystemExit(f"mat-import refused the key ({e.code}): check MAT_IMPORT_KEY")
        raise RuntimeError(f"mat-import answered {e.code}: {body}")


def run_direct(base, key, steps, counts):
    done = 0
    for name, payload in steps:
        out = call_import(base, key, payload)
        done += 1
        where = {"reset": "run row", "personas": "personas", "screens": "screens", "groups": "groups",
                 "files": "screenshots", "pull-files": "screenshots pulled"}[name]
        print(f"  [{done}/{len(steps)}] {where}: {out.get('reset') or out.get('personas') or out.get('screens') or out.get('groups') or len(out.get('files') or [])}")


# ---------- sql mode: the same requests as net.http_post files ----------

def sql_body(payload):
    """The payload as a jsonb literal. Dollar quotes, so no JSON text needs escaping;
    the tags are long enough that no real payload contains one."""
    text = json.dumps(payload, ensure_ascii=False)
    tag = "matq" + str(abs(hash(text)) % (10 ** 8))
    return f"${tag}${text}${tag}$::jsonb"


def run_sql(steps, out_dir, project_url, vault_key=True, embed_key=None):
    out = Path(out_dir)
    (out / "sql").mkdir(parents=True, exist_ok=True)
    key_expr = "(select decrypted_secret from vault.decrypted_secrets where name = 'MAT_IMPORT_KEY')"
    if not vault_key:
        key_expr = f"({json.dumps(embed_key)})"
    names = []
    for i, (name, payload) in enumerate(steps, 1):
        fname = f"{i:03d}-{name}.sql"
        text = f"""-- {fname}: one request to mat-import, sent by pg_net (async).
-- Read the answer later: select id, status_code, left(content::text, 400) from net._http_response order by id desc;
with k as (select {key_expr} as key)
select net.http_post(
  '{project_url.rstrip('/')}/functions/v1/mat-import',
  {sql_body(payload)},
  '{{}}'::jsonb,
  jsonb_build_object('X-Mat-Import-Key', (select key from k)),
  180000
) as request_id;
"""
        (out / "sql" / fname).write_text(text, encoding="utf-8")
        names.append(str(out / "sql" / fname))
    (out / "README.txt").write_text(
        "Run every .sql file here, in name order, against the Supabase database "
        "(the connector's execute_sql, the SQL editor, or psql), then check:\n"
        "  select (select count(*) from mat_personas) personas, (select count(*) from mat_screens) screens,\n"
        "         (select count(*) from mat_groups) groups,\n"
        "         (select count(*) from storage.objects where bucket_id = 'mat-screens') screenshots;\n",
        encoding="utf-8")
    print(f"wrote {len(names)} SQL files to {out / 'sql'} (run them in name order)")


# ---------- the read-back check (direct mode) ----------

def read_back(base, token, run_id=None):
    q = f"?run={urllib.parse.quote(run_id)}" if run_id else ""
    req = urllib.request.Request(f"{base.rstrip('/')}/functions/v1/mat-api/run{q}",
                                 headers={"X-Dashboard-Token": token})
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raise SystemExit(f"mat-api refused the read-back ({e.code}): {e.read().decode('utf-8', 'replace')[:300]}")


def verify(base, token, run, meta, run_id=None):
    got = read_back(base, token, run_id)
    problems = []
    if got.get("run") != meta["title"]:
        problems.append(f"run title: {got.get('run')!r} != {meta['title']!r}")
    if (got.get("appName") or None) != (meta["app_name"] or None):
        problems.append(f"appName: {got.get('appName')!r} != {meta['app_name']!r}")
    want_personas = {p["key"]: p for p in run["personas"]}
    got_personas = {p["key"]: p for p in got["personas"]}
    if set(got_personas) != set(want_personas):
        problems.append(f"personas differ: only here {sorted(set(got_personas) - set(want_personas))[:3]}, "
                        f"only there {sorted(set(want_personas) - set(got_personas))[:3]}")
    for key, want in want_personas.items():
        one = got_personas.get(key)
        if not one:
            continue
        if one.get("trace") != want["trace"]:
            problems.append(f"{key}: trace changed on the way")
        if one.get("notes") != want["notes"]:
            problems.append(f"{key}: notes changed on the way")
        if one.get("findings") != want["findings"]:
            problems.append(f"{key}: findings changed on the way")
        if one.get("mapper") != want["mapper"]:
            problems.append(f"{key}: mapper changed on the way")
        want_screens = dict(want["screens"])
        got_screens = {nn: {k: v for k, v in s.items() if k != "url"} for nn, s in one.get("screens", {}).items()}
        if got_screens != want_screens:
            diffs = [nn for nn in set(want_screens) | set(got_screens)
                     if want_screens.get(nn) != got_screens.get(nn)][:5]
            problems.append(f"{key}: screens differ ({diffs})")
        else:
            for nn, s in one.get("screens", {}).items():
                if not s.get("url"):
                    problems.append(f"{key} {nn}: no url for the screenshot")
    if got.get("groups") != run["groups"]:
        diffs = [g for g in set(run["groups"]) | set(got.get("groups") or {})
                 if (run["groups"] or {}).get(g) != (got.get("groups") or {}).get(g)][:5]
        problems.append(f"groups differ ({diffs})")
    return got, problems


# ---------- main ----------

def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("run", nargs="+", help="collected runs (runs/<run id>), or results dirs")
    parser.add_argument("--url", required=True, help="the Supabase project URL, https://<ref>.supabase.co")
    parser.add_argument("--key", default=None, help="the MAT_IMPORT_KEY value (default: the env var)")
    parser.add_argument("--token", default=None, help="the MAT_DASHBOARD_TOKEN value, for the read-back (default: the env var)")
    parser.add_argument("--run-id", default=None, help="the id the run gets in mat_runs (default: the folder names joined)")
    parser.add_argument("--title", default=None, help="the run name the page shows")
    parser.add_argument("--batch-bytes", type=int, default=120000, help="target size of one request, in characters")
    parser.add_argument("--verify-only", action="store_true", help="read the run back from mat-api and compare it, write nothing")
    parser.add_argument("--sql-out", metavar="DIR", help="write net.http_post SQL files instead of calling Supabase from here")
    parser.add_argument("--embed-key", default=None, help="with --sql-out: put this key in the SQL instead of reading vault.decrypted_secrets")
    parser.add_argument("--files-from", default=None, help="a public base URL mat-import pulls the screenshots from (default: this repo at HEAD on jsDelivr); 'inline' sends them as base64")
    parser.add_argument("--files-per-request", type=int, default=12, help="screenshots per pull-files request")
    args = parser.parse_args(argv)

    base = args.url.rstrip("/")
    roots = [Path(r) for r in args.run]
    for root in roots:
        if not root.is_dir():
            parser.error(f"{root} is not a folder")

    run = load_run(roots)
    about = None
    if len(roots) == 1:   # a packed demo (scripts/demo_pack.py), as --export reads it
        try:
            about = json.loads((roots[0] / "demo.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            about = None
    meta = {
        "about": about,
        "title": args.title or ("Demo on a real open-source app" if about and about.get("name") else run["run"]),
        "app_name": about.get("name") if isinstance(about, dict) else None,
        "demo_note": "Run it on your app" if isinstance(about, dict) and about.get("name") else None,
    }
    run_id = args.run_id or "+".join(r.name for r in roots)

    if args.verify_only:
        token = args.token or os.environ.get("MAT_DASHBOARD_TOKEN")
        if not token:
            parser.error("--verify-only wants --token or MAT_DASHBOARD_TOKEN")
        got, problems = verify(base, token, run, meta, run_id)
        count_screens = sum(len(p.get("screens") or {}) for p in got["personas"])
        print(f"read back: {len(got['personas'])} personas, {count_screens} screenshots, {len(got['groups'])} groups")
        for p in problems:
            print("MISMATCH:", p)
        return 1 if problems else 0

    files_base = args.files_from
    if args.sql_out and files_base is None:
        files_base = files_base_from_git()
    steps, counts = plan(base, run, meta, run_id, roots, args.batch_bytes, files_base, args.files_per_request)
    print(f"run {run_id}: {counts['personas']} personas, {counts['screens']} screenshots, "
          f"{counts['groups']} groups, {counts['files']} files -> {len(steps)} requests"
          + (f", screenshots pulled from {files_base}" if files_base else ", screenshots sent inline"))

    if args.sql_out:
        run_sql(steps, args.sql_out, base, vault_key=args.embed_key is None, embed_key=args.embed_key)
        return 0

    key = args.key or os.environ.get("MAT_IMPORT_KEY")
    if not key:
        parser.error("--key, or the MAT_IMPORT_KEY env var (or use --sql-out)")
    run_direct(base, key, steps, counts)

    token = args.token or os.environ.get("MAT_DASHBOARD_TOKEN")
    if token:
        got, problems = verify(base, token, run, meta, run_id)
        count_screens = sum(len(p.get("screens") or {}) for p in got["personas"])
        print(f"read back: {len(got['personas'])} personas, {count_screens} screenshots, {len(got['groups'])} groups")
        for p in problems:
            print("MISMATCH:", p)
        if problems:
            return 1
        print("the run in Supabase matches the run on disk")
    else:
        print("no token: skipped the read-back check")
    return 0


def files_base_from_git():
    """The default pull base for screenshots: this repo at HEAD, on jsDelivr."""
    def git(*a):
        return subprocess.run(["git", *a], capture_output=True, text=True, check=True).stdout.strip()
    top = Path(git("rev-parse", "--show-toplevel"))
    sha = git("rev-parse", "HEAD")
    origin = git("config", "--get", "remote.origin.url")
    m = origin.rsplit(":", 1)[-1] if origin.startswith("git@") else origin
    repo = m.removesuffix(".git").removesuffix("/")
    owner_repo = repo.split("/")[-2] + "/" + repo.split("/")[-1] if "/" in repo else repo
    return f"https://cdn.jsdelivr.net/gh/{owner_repo}@{sha}"


if __name__ == "__main__":
    sys.exit(main())
