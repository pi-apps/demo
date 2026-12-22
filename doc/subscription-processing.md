# Subscription processing (scheduled job)

Subscriptions run on Pi's on-chain Subscription contract, and renewals don't happen on their own. The
merchant (the wallet that owns the subscription service) has to call the contract's `process` to collect
every payment that is due, at least once per billing period.

The backend has a job for this: [`backend/src/jobs/processSubscriptions.ts`](../backend/src/jobs/processSubscriptions.ts).
It uses `SmartContract.Subscription.process` from the [`pi-backend`](https://github.com/pi-apps/pi-nodejs)
SDK (1.x) to sign each call with the merchant's secret seed on the server, and pages through each
service's subscriptions one batch per transaction. Nothing goes through the Pi Browser, so it can run
unattended.

> Subscriptions are available on Pi Testnet only for now. The job needs Node.js 22.12 or later. **One job covers
> one merchant wallet**, and any number of that wallet's services. Services owned by another wallet need a job of
> their own (see [Your own server](#your-own-server)).

## Quick start

From the `backend` folder, create the settings folder and file with private permissions **before** entering any
value, then fill them in:

```shell
yarn install

mkdir -p .subscriptions && chmod 700 .subscriptions
cp subscription-settings.env.example .subscriptions/settings.env && chmod 600 .subscriptions/settings.env
# edit .subscriptions/settings.env: PI_MERCHANT_SECRET and PI_SUBSCRIPTION_SERVICE_ID

yarn subscriptions:preview    # see what would be charged (spends nothing)
yarn subscriptions:start      # run now, then wait 60 minutes after each run, until Ctrl-C
```

From the repository root the same permissions are `chmod 700 backend/.subscriptions` and
`chmod 600 backend/.subscriptions/settings.env`. The job neither sets nor checks permission modes: setting them is
up to you.

`yarn subscriptions:preview` also verifies the settings: it fails (`NotServiceOwner`) if the wallet doesn't own a
service. `yarn subscriptions:run` runs the job once and exits. Each of these commands builds the code first, so
there's no separate build step. On a server, schedule the job instead (see [Schedule it](#schedule-it)).

## Configuration

| Variable | Required | Description |
| --- | --- | --- |
| `PI_MERCHANT_SECRET` | yes | Secret seed (starts with `S`) of the wallet that owns the services. |
| `PI_SUBSCRIPTION_SERVICE_ID` | yes | Your service's id on the Subscription contract, or several separated by commas (`12,34`). All must belong to the `PI_MERCHANT_SECRET` wallet. The job refuses a list that repeats a service. A new service isn't picked up until you add it here. |
| `SUBSCRIPTION_PROCESS_EVERY_MINUTES` | no | Minutes to wait after a run, for `--start` (`yarn subscriptions:start` and the Docker deployment): a whole number from 1 to 35791 (about 24 days). Default `60`. |
| `SUBSCRIPTION_PROCESS_BATCH_SIZE` | no | Subscriptions per transaction. Default `20`. See [Accepted limits](#accepted-limits-and-what-to-do-about-them) for when to lower it. |
| `SUBSCRIPTION_PROCESS_MODE` | no | `submit` (default) sends transactions. `simulate` only previews each batch and spends nothing. `yarn subscriptions:preview` does the same for one run. The Docker deployment defaults to `simulate`: set `submit` there to start collecting. |

**Keep `PI_MERCHANT_SECRET` secret.** Anyone who has it controls the merchant wallet. Keep it in
`backend/.subscriptions/settings.env` or an environment variable on the server, never in the code, a commit or the
frontend.

### Where the settings live

Put `PI_MERCHANT_SECRET` and `PI_SUBSCRIPTION_SERVICE_ID` in `backend/.subscriptions/settings.env`, starting from
the blank [`backend/subscription-settings.env.example`](../backend/subscription-settings.env.example). Make the
folder mode 700 and the file mode 600 before entering the values (see [Quick start](#quick-start)). Git and the
Docker build ignore the folder.

Both ways of running the job read it:

- **Locally** (`yarn subscriptions:*`), the job takes each setting from the first of these that has it: the
  environment (your shell, PM2, Docker), then `backend/.subscriptions/settings.env`, then `backend/.env`. Put the
  optional settings in `backend/.env`.
- **With Docker**, `docker-compose.yml` mounts the folder read-only into the backend container (at
  `/usr/src/app/.subscriptions`, the same place relative to the built code), and the container's PM2 configuration
  passes the two settings to the job only, when the container starts. Put the optional settings in the root `.env`.

The settings file is opened without blocking and read only if it is a regular file, so a named pipe or a folder in
its place can't hold up the API's startup.

## What the job does

Each run goes through the services in the order given, one at a time (they share the wallet, see
[Your own server](#your-own-server)). For each one it:

1. counts the service's subscriptions with a free simulation (`limit` 0);
2. pages through them in batches of `SUBSCRIPTION_PROCESS_BATCH_SIZE`, previewing each batch for free;
3. submits a batch only if its preview would charge someone (`charged > 0`) or turn someone's auto-renew off
   (`failed > 0`: a failed charge still needs that change).

Every submission turns on the SDK's **footprint guard** (`footprintGuard: true`) and leaves the SDK's own retry off.
The guard prepares the first send for Pi RPC's minimum-balance mismatch (see the known issue below), and it also
mitigates [pi-nodejs#45](https://github.com/pi-apps/pi-nodejs/issues/45). The job isolates failures by splitting
batches instead of retrying them, so the two don't stack (see the
[SDK's recovery guidance](https://github.com/pi-apps/pi-nodejs#subscription-processing-server-side)).

For each service, the output has one line per batch, then a summary:

```text
[...] [process-subscriptions] Processing service <id> (mode submit, batch size 20)
[...] [process-subscriptions] [0, 20) charged 3, failed 0, skipped 17 (txid ..., ledger ...)
[...] [process-subscriptions] Done in 9.4s: charged 3, failed 0, skipped 17 of 20 subscription(s); 0 batch(es) failed. 1 submit call(s), 0 of 10 recovery call(s) used.
```

- **charged**: renewals collected.
- **failed**: charges the contract couldn't make (low balance, used-up allowance, or at least one full billing
  period late). The contract turns auto-renew off for those subscriptions without charging them. A failed count
  alone never makes the job split anything.
- **skipped**: not due yet, or not auto-renewing.

When the guard couldn't widen a transaction, or widened it only partly, the line ends with
`guard fallback: ...` or `guard partial: ...` (on successes and on failures alike).

Each range shows the requested offsets; the final batch can contain fewer subscriptions. The summary uses the
latest subscription count, which can change while the job is paging through the service. The job exits with
status `0` when every batch of every service ran and `1` otherwise.

**Known issue: a subscriber just above the minimum balance.** Pi's RPC currently simulates with a higher minimum
account balance (1 Pi for an account without subentries) than the network enforces (0.98 Pi). If a subscriber's
balance after the charge would fall between the two, the preview counts that charge as failed, but the network lets
it go through. Without the guard, the transaction wasn't prepared for that write, so the whole transaction fails on
chain and nobody in it is charged. The guard makes the writes that charge needs possible before signing, so the
batch lands on the first send. If the guard can't (it falls back, or its added fee is over the SDK's 1 Pi bound),
the job splits the batch as below.

### When a batch fails

| Outcome | What the job does |
| --- | --- |
| Success | Logs the txid, ledger and counts. |
| `transaction_failed` (included, failed on chain) | Previews and processes each half separately, down to single subscriptions. A failed single subscription is reported (with its txid) and the job moves on. If the preview of a wider range saw only one subscription, the job refreshes the count first, in case the final batch changed. |
| `fee_too_high` (the SDK refused before sending) | Splits a range of several subscriptions the same way, within the recovery budget: each part gets the same fee check. A single subscription that is still refused is reported as unsent. The guard is never turned off to force a send. |
| `rpc_error` during the job's own preview | Waits 5 seconds and previews once more, even with no recovery calls left. |
| `transaction_rejected`, or `rpc_error` from the call that submits | If a recovery call is left, waits 5 seconds and tries once more, starting with a fresh preview. Otherwise the range is deferred. |
| `transaction_not_confirmed`, or `unexpected_response` with a txid | The transaction may have landed. Logs the txid and range, fails the run and stops all further sends for this run, including pending split parts and the services not reached yet. |
| Anything else (for example the contract refusing the call in simulation) | Moves on to the next batch. |

Each range is tried at most twice per run.

A service that fails doesn't keep the services after it from running. That includes one that can't be processed at
all, such as a wrong id or a service the wallet doesn't own: the job logs `Service <id> FAILED` and moves on. Only an
unknown outcome (below) ends the run for every service, because they all send from the same wallet.

**Unknown outcomes.** After a transaction whose outcome is unknown, the next scheduled run can preview normally: the
contract checks each renewal again when the transaction executes, and a charge that landed has already moved the
subscription's due date. Keep the logged txid to check settlement and fees. A later billing period can legitimately
be due by then. No manual pause or database reconciliation is needed for this demo.

### Recovery budget: ten extra calls per service

Each top-level batch gets **one submit-mode SDK call of its own**. In each run, a service shares **ten extra
submit-mode calls** across all its batches, for split parts and repeat submissions. Immediately before calling the SDK
in submit mode, the job takes one extra if this top-level batch has already made a submit-mode call. Every split part,
including subscriptions added during a split, belongs to its original top-level batch. A submit-mode call counts even
if the SDK refuses to send. Count queries, previews and their retries cost no calls.

With no extras left, the job still previews (and retries a preview once) and still makes the first submit-mode
call of every top-level batch that hasn't submitted yet. It doesn't split or repeat anything more: those ranges are
reported as deferred, and the run fails. It keeps paging. An unknown outcome still stops the whole run.

So a service makes at most (top-level batches visited) + 10 submit-mode calls per run: with 100 subscriptions and a
batch size of 20, at most 15. A subscription count that grows into a new top-level batch gives that batch its own
first call; new subscriptions inside an existing split share the recovery budget.

### Accepted limits and what to do about them

- **Later batches can stay blocked.** Every run starts each service at offset 0 with ten fresh extras. If two early
  batches each use five extras every run, a third failing batch never gets recovery, and healthy subscribers in it can
  miss their renewal. Once a transaction for them finally succeeds, the contract skips the charge and turns auto-renew
  off for any subscription that is already a full billing period late.
- **Watch the `RUN FAILED` lines** in the scheduled job's stderr. If the same ranges keep failing or losing
  recovery, lower `SUBSCRIPTION_PROCESS_BATCH_SIZE`. At `1`, every subscription gets its own first call, and a
  persistent on-chain failure costs one failed send per run instead of up to six. Healthy renewals then need
  separate transactions too, which can increase total fees and run time.
- **Fees.** The merchant wallet pays every transaction fee, so keep it funded. With a batch size of 20, isolating one
  persistent failure can cost five extra failed sends plus up to five successful sends for the other halves. With the
  original failed send, that's up to six failures per run, or 144 over 24 hourly runs, for each service with such a
  failure. The SDK's 1 Pi bound applies to the guard's added fee per transaction; there is no daily spending cap. No
  subscriber is charged by a failed transaction.

### Stopping the job

If the job is stopped (Ctrl-C, or the container stopping) while a batch is being sent, it waits for that call to
finish (at most about 4 minutes) and logs its outcome and txid before it stops. The Docker deployment allows for
that wait. A second signal to the job stops it immediately. The log says which batch was in flight, and its
transaction may still land.

To use Ctrl-C for both interrupts in a terminal, run `yarn build` and then
`node build/jobs/processSubscriptions.js --start` from `backend/`. When you use `yarn subscriptions:start`,
Yarn can return control to your shell after the first Ctrl-C while the job is still finishing the batch. Wait
for the job's final log line before starting it again.

## Schedule it

**Pick an interval that fits your billing period.** The next run starts `SUBSCRIPTION_PROCESS_EVERY_MINUTES` after
the previous one ends, so the interval plus the duration of a run must fit inside the shortest
billing period among your services (with room for a failed run), or renewals are collected late.

### Docker deployment (built in)

With the [Docker deployment](./deployment.md), the backend container schedules the job itself (with PM2,
see [`backend/docker/processes.config.js`](../backend/docker/processes.config.js)). On the server, create
`backend/.subscriptions/settings.env` as in [Quick start](#quick-start) (folder 700, file 600, then the values);
`docker-compose.yml` mounts that folder read-only into the backend container. Without the file the app runs as
before, without the job. Set the optional settings in the `.env` file at the root of the repository:

```shell
# optional, minutes between runs:
SUBSCRIPTION_PROCESS_EVERY_MINUTES=60
# preview before enabling submissions (the default for Docker):
SUBSCRIPTION_PROCESS_MODE=simulate
```

Then rebuild and recreate the backend: `docker-compose up -d --build --force-recreate backend`. The job runs once
(`--start`) when the container starts, then `SUBSCRIPTION_PROCESS_EVERY_MINUTES` after each run ends. It isn't
scheduled at all while `PI_SUBSCRIPTION_SERVICE_ID` or `PI_MERCHANT_SECRET` is empty. Read its output with
`docker-compose logs backend`; a run that fails also logs a `RUN FAILED` line to stderr, which you can alert on.

Check the preview logs, then change `SUBSCRIPTION_PROCESS_MODE` to `submit` and run
`docker-compose up -d backend` again. A value exported in the shell takes precedence over the root `.env` for the
optional settings. After you change `backend/.subscriptions/settings.env`, run
`docker-compose up -d --force-recreate backend`: the file is read when the container starts, and Compose can't see
a change inside the mounted folder, so a plain `up -d` keeps the running container.

**Who can see the secret.** Only the backend container gets the folder. Inside it, PM2 passes
`PI_MERCHANT_SECRET` to the job's process only: it isn't in the container's environment, the API workers'
environment or `docker inspect`. But the API workers run as the same user in the same container, so they (or
anyone who can `docker exec` into it, or read the folder on the host) could still read the mounted file. That's
fine for this demo; in production, run the job in a separate container (or on a separate host) that is the only
one given the secret.

If the job exits, PM2 waits a minute before restarting it. If a setting causes repeated exits, fix it and recreate
the backend as described above. Runs never overlap within one container: if you run several backend containers
(replicas, or several hosts), give the job's settings to only one of them, or their runs will overlap (see
[Your own server](#your-own-server)).

### Your own server

**Run one copy of the job per wallet.** Every copy signs with the same merchant wallet, and two copies running
at once build transactions on the same sequence number: only one of each pair can land, the other copy's batch
fails, and the retries that follow cost fees. Don't run the job in more than one deployed instance (several servers or containers with the
same `PI_MERCHANT_SECRET`), and don't start it by hand while the scheduled one is running.

The simplest way is to keep one copy running with `--start` under a process manager that restarts it. It runs
the next run only after the previous one ends, so runs never overlap. With pm2, build first and start the built
file with node directly:

```shell
yarn build
pm2 start build/jobs/processSubscriptions.js --name process-subscriptions --kill-timeout 240000 -- --start
```

Don't wrap it in yarn (`pm2 start "yarn subscriptions:start"`): yarn exits as soon as pm2 stops it, so pm2
doesn't wait for a batch that is being sent. A `pm2 restart` then starts a second copy while the first is still
sending, and the first copy's last lines (its txid) are lost. `--kill-timeout 240000` gives a batch that is being
sent time to finish; pm2's default (1.6 seconds) kills the job mid-batch. With systemd, set `TimeoutStopSec=250`
for the same reason (the default is 90 seconds).

To use cron instead (`crontab -e`), make the line exclusive, so a run that is still going when the next one is
due makes cron skip that one instead of starting a second copy. On Linux, `flock -n` does that. This line runs
the job every hour and appends the output to a log file in your home folder:

```crontab
0 * * * * cd /path/to/demo/backend && PATH=/path/to/node/bin:$PATH flock -n /tmp/process-subscriptions.lock yarn process-subscriptions >> "$HOME/process-subscriptions.log" 2>&1
```

A skipped run logs nothing; the next one collects whatever is due. macOS doesn't come with `flock`: install it
(`brew install flock`) or use `yarn subscriptions:start` as above.

Cron doesn't load your shell's `PATH`, so replace `/path/to/node/bin` with the folder that `dirname "$(which node)"`
prints (`yarn` must be in it too, or use its full path).

The settings come from `backend/.subscriptions/settings.env` and `backend/.env` as usual (see
[Where the settings live](#where-the-settings-live)). Build the backend (`yarn build`) after each update so the
job runs the current code.

### Deployment troubleshooting

If Docker Compose 1.27.4 on Docker Engine 29 reports that the project network needs to be recreated
(`com.docker.network.enable_ipv6`), run `docker-compose down` and then `docker-compose up -d --build`
from the repository root. This stops and restarts the full stack, including the API. The database
keeps its data in the host directory mounted by Compose.

If the backend container started before `backend/.subscriptions` existed, Docker created the folder empty, owned
by root on Linux: change its owner to you (`sudo chown`), then create the file as in [Quick start](#quick-start).

## Don't run it at the same time as A2U payments from the same wallet

Every transaction uses the sending account's next sequence number. If `PI_MERCHANT_SECRET` is also the
wallet you use for App-to-User payments, a `process` call and a payment built at the same moment can get
the same sequence number, and only one of them lands. Schedule the job when your server isn't sending
payouts, or use a separate wallet. See the
[`pi-backend` README](https://github.com/pi-apps/pi-nodejs#subscription-processing-server-side) for details.

## The bundled `pi-backend` package

`pi-backend` 1.0.0 isn't on npm yet, so the backend installs it from a file in the repository:
`backend/vendor/pi-backend-1.0.0-912658a.tgz`, built from
[pi-nodejs `912658a1fde443a76381a2597cb174220e5b7abe`](https://github.com/pi-apps/pi-nodejs/commit/912658a1fde443a76381a2597cb174220e5b7abe)
(which includes pi-nodejs#42, the opt-in retry, and #43, the footprint guard). `backend/package.json` points
`pi-backend` at it, and `backend/Dockerfile` copies it in before the frozen install. Each SDK revision gets a file
name of its own, so Yarn can't silently reuse an older build at the same path.

It was built from a clean SDK checkout (Node.js 22.13.0, npm 10.9.2, Yarn 1.22.22), with the demo checkout at
`../demo`:

```shell
git switch --detach 912658a1fde443a76381a2597cb174220e5b7abe
yarn install --frozen-lockfile
yarn clean
yarn build
npm pack
mkdir -p ../demo/backend/vendor
mv pi-backend-1.0.0.tgz ../demo/backend/vendor/pi-backend-1.0.0-912658a.tgz
```

**To check it**, repeat those steps up to `npm pack` in a second clean SDK checkout, leave the committed file alone,
and compare the complete unpacked contents (dotfiles included):

```shell
check_dir=$(mktemp -d)
mkdir "$check_dir/rebuilt" "$check_dir/committed"
tar -xzf pi-backend-1.0.0.tgz -C "$check_dir/rebuilt"
tar -xzf ../demo/backend/vendor/pi-backend-1.0.0-912658a.tgz -C "$check_dir/committed"
diff -qr "$check_dir/rebuilt" "$check_dir/committed"
```

**Once `pi-backend` 1.0.0 is published to npm:** switch to `pi-backend@^1.0.0` and regenerate `backend/yarn.lock`;
remove the bundled file, the empty `vendor` folder, the Dockerfile's copy step and this section; then repeat the
clean install, `yarn test:jobs` and the Docker build against the registry package.
