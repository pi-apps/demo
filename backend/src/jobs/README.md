# Subscription processing job

Pi subscriptions run on the on-chain Subscription contract, and **renewals don't happen on their own**: the
merchant has to call the contract's `process` to collect each payment that is due, at least once per billing
period. This job does that from your server, signing with your merchant wallet (the wallet that owns the
subscription service).

From the `backend` folder:

```shell
yarn install

mkdir -p .subscriptions && chmod 700 .subscriptions
cp subscription-settings.env.example .subscriptions/settings.env && chmod 600 .subscriptions/settings.env
# 1. edit .subscriptions/settings.env: your merchant secret seed and service id(s)
yarn subscriptions:preview    # 2. see what would be charged (spends nothing, checks the wallet owns the services)
yarn subscriptions:start      # 3. run now, then wait 60 minutes after each run, until Ctrl-C
```

Settings, output, failure handling, costs and how to schedule it on a server (Docker or your own) are in
**[doc/subscription-processing.md](../../../doc/subscription-processing.md)**.

## Files

| File | What's in it |
| --- | --- |
| [`processSubscriptions.ts`](./processSubscriptions.ts) | The job: pages through each service's subscriptions and calls `process`, one batch per transaction. |
| [`subscriptionSettings.ts`](./subscriptionSettings.ts) | Every setting and its default, and where they are read from (also used by [`docker/processes.config.js`](../../docker/processes.config.js)). |
| [`../../test/jobs/`](../../test/jobs/) | Tests: `yarn test:jobs` runs the job and the Docker PM2 config against a fake `pi-backend` (no network, nothing spent). |
