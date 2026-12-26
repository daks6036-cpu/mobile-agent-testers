// Where the dashboard of the Supabase port finds its API: the mat-api edge
// function of the project the run was imported into (see supabase/README.md).
// The link the run's importer prints carries the dashboard token after #t=,
// exactly as the link of the local server of scripts/dashboard.py does — and a
// #t= link still wins over the token here. The token below ships the public
// demo run so the page opens with nothing at all; delete it to go back to
// link-only access (then mat-api answers 403 without a token).
window.MAT_CONFIG = {
  api: "https://pbiuenuubolgizqbnkpn.supabase.co/functions/v1/mat-api",
  token: "XF-VW93pfkIiQsNduCTSeXua76pVWQPr",
};
