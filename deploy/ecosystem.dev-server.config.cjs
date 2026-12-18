// pm2 processes for THIS server's live instance (web on 0.0.0.0:8092, settings straight from .env). Not the nginx/production layout:
// that one is deploy/ecosystem.config.cjs. Apply a change with:  pm2 startOrReload deploy/ecosystem.dev-server.config.cjs  (then `pm2 save`, see docs/deployment.md)
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const common = { cwd: root, autorestart: true, min_uptime: "10s", max_restarts: 20, exp_backoff_restart_delay: 500, time: true, merge_logs: true };
const storage = { STORAGE_DIR: path.join(root, ".data/storage") };
const log = (n) => ({ out_file: path.join(root, `.data/pm2-${n}.out.log`), error_file: path.join(root, `.data/pm2-${n}.err.log`) });

module.exports = {
  apps: [
    { ...common, name: "supportflow-api", script: "dist/api/server.mjs", node_args: ["--env-file=.env"], env: storage, max_memory_restart: "400M", kill_timeout: 10000, ...log("api") },
    // A graceful stop waits for in-flight document jobs (a PDF parse can take up to ~90 s): do not SIGKILL it sooner.
    { ...common, name: "supportflow-worker", script: "dist/worker/worker.mjs", node_args: ["--env-file=.env"], env: storage, max_memory_restart: "600M", kill_timeout: 120000, ...log("worker") },
    // `next start` must not inherit NODE_ENV=development from .env, so the web process gets its own environment.
    { ...common, name: "supportflow-web", cwd: path.join(root, "apps/web"), script: path.join(root, "node_modules/next/dist/bin/next"), args: "start -p 8092 -H 0.0.0.0",
      env: { NODE_ENV: "production", API_INTERNAL_URL: "http://127.0.0.1:4100" }, kill_timeout: 10000, ...log("web") },
  ],
};
