// PM2 config file to run the app in production mode.
// Make sure the name of this file ends with config.js

const apps = [{
  name: "demoapp-backend",
  script: "/usr/src/app/build/index.js",
  exec_mode: "cluster",
  instances: 4,
}];

// The subscription processing job (see doc/subscription-processing.md). It runs its own loop (--start): once when the
// container starts, then SUBSCRIPTION_PROCESS_EVERY_MINUTES after each run ends, so runs never overlap. When it
// exits, PM2 waits a minute before restarting it.
//
// Settings are read once, when the container starts, the same way the job reads them: the container's environment
// first, then .subscriptions/settings.env next to this file (docker-compose.yml mounts backend/.subscriptions there
// read-only). The job is only scheduled once PI_SUBSCRIPTION_SERVICE_ID and PI_MERCHANT_SECRET are both set, so the
// app runs as before without them, and it previews (simulate) unless SUBSCRIPTION_PROCESS_MODE says otherwise.
//
// PI_MERCHANT_SECRET goes only into the job's `env`, not the container's environment, the API workers' environment
// or `docker inspect`. The API workers can still read the mounted file (same user, same container): fine for a demo,
// but in production run the job in a container of its own.
//
// kill_timeout lets a batch that is being sent finish when the container stops, so its txid is logged. With
// pi-backend 1.0.0's timeouts a call takes at most about 221 s: up to 30 s to load the account, the transaction's
// 180 s validity window, then up to 11 s of polling (pi-backend's own retry shares that window). 240 s leaves some
// margin. docker-compose.yml's stop_grace_period must stay longer than this.
const { readSettingSources } = require("./build/jobs/subscriptionSettings.js");

// Never stops the app, and never prints a value.
const sources = readSettingSources((file, code) => console.error(`Couldn't read subscription settings ${file} (${code}).`));
const setting = (name) => (sources[name] || "").trim();
const serviceId = setting("PI_SUBSCRIPTION_SERVICE_ID");
const merchantSecret = setting("PI_MERCHANT_SECRET");

if (serviceId && merchantSecret) {
  apps.push({
    name: "process-subscriptions",
    script: "/usr/src/app/build/jobs/processSubscriptions.js",
    args: "--start",
    env: {
      PI_SUBSCRIPTION_SERVICE_ID: serviceId,
      PI_MERCHANT_SECRET: merchantSecret,
      SUBSCRIPTION_PROCESS_MODE: setting("SUBSCRIPTION_PROCESS_MODE") || "simulate",
    },
    exec_mode: "fork",
    instances: 1,
    restart_delay: 60_000,
    kill_timeout: 240_000,
  });
}

module.exports = {
  apps,
}
