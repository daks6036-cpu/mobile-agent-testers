// Where the dashboard of the Supabase port finds its API: the mat-api edge
// function of the project the run was imported into (see supabase/README.md).
// The link the run's importer prints carries the dashboard token after #t=,
// exactly as the link of the local server of scripts/dashboard.py does.
window.MAT_CONFIG = {
  api: "https://pbiuenuubolgizqbnkpn.supabase.co/functions/v1/mat-api",
};
