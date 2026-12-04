// PM2 process file for a host without Docker (this is how the dev server runs). Build first: npm run build
// Secrets come from the git-ignored .env via --env-file; nothing secret lives in this file.
const root = __dirname + "/..";
const env = { NODE_ENV: "production", STORAGE_DIR: process.env.STORAGE_DIR || root + "/.data/storage" };
module.exports = { apps: [
  { name: "sf-api",    cwd: root, script: "dist/api/server.mjs",       node_args: "--env-file=.env", env, max_memory_restart: "400M" },
  { name: "sf-worker", cwd: root, script: "dist/worker/worker.mjs",    node_args: "--env-file=.env", env, max_memory_restart: "600M", kill_timeout: 120000 }, // a graceful stop waits for in-flight PDF jobs (up to ~90 s)
  { name: "sf-web",    cwd: root + "/apps/web", script: root + "/node_modules/next/dist/bin/next", args: "start -p 3100 -H 127.0.0.1", env: { NODE_ENV: "production", API_INTERNAL_URL: "http://127.0.0.1:4100" } },
] };
