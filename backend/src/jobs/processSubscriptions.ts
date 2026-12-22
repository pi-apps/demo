// Collects due subscription renewals for one or more services on Pi's Subscription contract.
//
// Renewals don't happen on their own: the merchant (the wallet that owns the services) has to call the
// contract's `process` at least once per billing period. This script does that from the server with
// pi-backend's SmartContract.Subscription.process, one batch of subscriptions per transaction.
// See README.md in this folder, and doc/subscription-processing.md for the details.
//
// Usage (from backend/, after putting your merchant secret and service id in backend/.subscriptions/settings.env):
//   yarn subscriptions:preview    run once as a preview: spends nothing (also checks the wallet owns the service)
//   yarn subscriptions:run        run once
//   yarn subscriptions:start      keep running, every SUBSCRIPTION_PROCESS_EVERY_MINUTES (default 60), until Ctrl-C
//
// Flags, if you run the built file directly (node build/jobs/processSubscriptions.js):
//   --simulate      preview only
//   --start         keep running, SUBSCRIPTION_PROCESS_EVERY_MINUTES after each run ends
//
// Settings: see subscriptionSettings.ts. Run once, it exits with status 0 when every batch ran, 1 otherwise,
// so cron (or whatever runs it) can alert on failures.

import { parseArgs } from "util";
import { SmartContract, PiSubscriptionError } from "pi-backend";
import { readEveryMinutes, readSettingSources, readSettings, Settings } from "./subscriptionSettings";

type Totals = { charged: number; failed: number; skipped: number };
// What one call of process returns: the batch's counts and how many subscriptions the service has right now.
type BatchResult = Totals & { total: number };

function describeError(err: unknown): string {
  if (err instanceof PiSubscriptionError) {
    // The message already names the contract error (e.g. NotServiceOwner) when there is one.
    const parts = [`${err.code}: ${err.message}`];
    if (err.detail) parts.push(`detail ${err.detail}`);
    if (err.txid) parts.push(`txid ${err.txid}`);
    if (err.guardFallback) parts.push(`guard ${err.guardFallback}`);
    return parts.join(" | ");
  }
  return err instanceof Error ? err.message : String(err);
}

// The batch being sent, if any. Stopping the job (Ctrl-C, or the container stopping) while a batch is being sent
// waits for that call to finish, so its txid and outcome are logged instead of only being visible on chain. A
// second signal stops it right away. Either way the next run can't charge anyone twice: the contract only charges a
// renewal that is due when the transaction executes, and a charge that landed (now or later) moves its due date.
let inFlight: string | undefined;
let stopRequested: { signal: string; code: number } | undefined;
let shutdown: Promise<never> | undefined;
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.on(signal, () => {
    if (stopRequested || shutdown) {
      if (inFlight) log(`Stopped during batch ${inFlight} without waiting for it: its transaction may still land.`);
      process.exit(code);
    }
    if (!inFlight) {
      shutdown = exitAfterLogging(code);
      return;
    }
    stopRequested = { signal, code };
    log(`${signal}: waiting for batch ${inFlight} to finish before stopping (send it again to stop right away).`);
  });
}

// Called once the batch that was in flight has finished and been logged.
async function exitIfStopRequested() {
  if (!stopRequested) return;
  log(`Stopped by ${stopRequested.signal} after that batch. The next run collects whatever is still due.`);
  await exitAfterLogging(stopRequested.code);
}

// A range is tried at most this many times in total: once more after a preview's RPC error, or after a submission
// the RPC server refused or whose RPC request failed (that one only while a recovery call is left, see below).
const BATCH_ATTEMPTS = 2;
const RETRY_DELAY_MS = 5000;

// Recovery calls a run can make per service, on top of each top-level batch's own first submission (see run).
export const RECOVERY_CALLS = 10;

// Where a failure came from: the job's own free preview, or the call that submits (pi-backend simulates again, then
// signs and sends).
type Phase = "preview" | "submit";

// A range's failure and where it came from. (Plain objects: the backend compiles to ES5, where subclasses of Error
// don't keep their prototype.)
type BatchError = { kind: "batch error"; phase: Phase; cause: unknown };
const batchError = (phase: Phase, cause: unknown): BatchError => ({ kind: "batch error", phase, cause });
const isBatchError = (err: unknown): err is BatchError =>
  typeof err === "object" && err !== null && (err as { kind?: unknown }).kind === "batch error";

// Thrown for a submission this run has no recovery call left for: nothing was called.
const DEFERRED = { kind: "deferred" };

// What to do when a range fails:
// - "stop": the transaction may have landed (transaction_not_confirmed, or unexpected_response with a txid). The
//   SDK's NOT_FOUND detail can also come from a failed send RPC request, and a lagging lookup can miss a
//   transaction. Send nothing more this run, including pending split parts.
// - "split": the transaction was included and failed on chain (transaction_failed). One subscription can make the
//   whole call fail, so retrying the same range fails the same way: run each half instead (see splitBatch).
// - "refused": pi-backend refused to send (fee_too_high: the footprint guard's added fee is over its 1 Pi bound).
//   A smaller range carries a smaller fee, so it is split the same way. The guard is never turned off to force it.
// - "retry": an RPC error during the job's preview (always), or a submission the RPC server refused or whose RPC
//   request failed (only while a recovery call is left). Neither depends on which subscriptions are in the range:
//   wait, preview again, and try once more.
// - "skip": anything else, such as the contract refusing the call in simulation: go on to the next range.
function onFailure({ phase, cause }: BatchError): "stop" | "split" | "refused" | "retry" | "skip" {
  if (!(cause instanceof PiSubscriptionError)) return "skip";
  if (phase === "preview") return cause.code === "rpc_error" ? "retry" : "skip";
  switch (cause.code) {
    case "transaction_not_confirmed":
      return "stop";
    case "unexpected_response":
      return cause.txid ? "stop" : "skip";
    case "transaction_failed":
      return "split";
    case "fee_too_high":
      return "refused";
    case "transaction_rejected":
    case "rpc_error":
      return "retry";
    default:
      return "skip";
  }
}

type Outcome = "ok" | "failed" | "stop";

// One top-level batch: every part of a split, and every addition run inside one, belongs to the batch it came from.
type Batch = { submitted: boolean };

// What the run has done so far for one service: the counts of every range that ran, the latest subscription count,
// the submit-mode calls made and the recovery calls left, and the ranges and offsets to report.
type RunState = Totals & {
  total: number;
  calls: number;
  extras: number;
  failedAlone: number[];
  refusedAlone: number[];
  deferred: string[];
};

// Runs one service. Returns "failed" if any batch failed or was deferred, or "stop" when a transaction may have landed.
//
// Calls to the SDK in submit mode are bounded: each top-level batch gets one of its own, and the service shares
// RECOVERY_CALLS more across all its batches, for repeat submissions and split parts. Count queries and previews
// (and their retries) are free. With no recovery call left, the job still previews and makes each new top-level
// batch's first submission, but splits and repeats nothing more: those ranges are reported as deferred and the run
// fails. So a service makes at most (top-level batches visited) + RECOVERY_CALLS submit-mode calls per run.
async function run(settings: Settings): Promise<Outcome> {
  const { serviceId, batchSize, mode } = settings;
  const started = Date.now();
  log(`Processing service ${serviceId} (mode ${mode}, batch size ${batchSize})`);

  // How many subscriptions there are to page through, from a free simulation that covers none of them (limit 0),
  // so no single batch's problem can keep the run from reaching the others.
  const total = await countSubscriptions(settings);
  if (total === 0) {
    log("The service has no subscriptions. Nothing to do.");
    return "ok";
  }

  const state: RunState = {
    charged: 0,
    failed: 0,
    skipped: 0,
    total,
    calls: 0,
    extras: RECOVERY_CALLS,
    failedAlone: [],
    refusedAlone: [],
    deferred: [],
  };
  let failedBatches = 0;
  let result: Outcome = "ok";

  // Each batch reports the service's current total, so a subscription added during the run is still reached, as a
  // top-level batch of its own when it falls past the ranges already done. (One removed during the run can shift a
  // subscription past the offset already done; the next run gets it.)
  for (let offset = 0; offset < state.total; offset += batchSize) {
    const outcome = await runBatch(settings, state, { submitted: false }, offset, batchSize);
    if (outcome === "ok") continue;
    failedBatches += 1;
    result = outcome;
    if (outcome === "stop") break;
  }

  const verb = mode === "simulate" ? "would charge" : "charged";
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const notes: string[] = [];
  if (state.failedAlone.length) {
    notes.push(
      `${state.failedAlone.length} subscription(s) that failed on chain on their own (offset ${state.failedAlone.join(", ")})`,
    );
  }
  if (state.refusedAlone.length) {
    notes.push(
      `${state.refusedAlone.length} subscription(s) not sent: fee over the guard's bound (offset ${state.refusedAlone.join(", ")})`,
    );
  }
  if (state.deferred.length) notes.push(`deferred, no recovery calls left: ${state.deferred.join(", ")}`);
  const calls =
    mode === "submit" ? ` ${state.calls} submit call(s), ${RECOVERY_CALLS - state.extras} of ${RECOVERY_CALLS} recovery call(s) used.` : "";
  log(
    `Done in ${seconds}s: ${verb} ${state.charged}, failed ${state.failed}, skipped ${state.skipped} ` +
      `of ${state.total} subscription(s); ${failedBatches} batch(es) failed` +
      `${notes.length ? `, including ${notes.join("; ")}` : ""}.${calls}`,
  );
  return result;
}

// Runs every service, one after the other: they share the merchant wallet, so transactions sent at the same time would
// use the same sequence number. A service that fails doesn't keep the others from running, but a transaction that may
// have landed stops all further sends, for every service.
async function runAll(services: Settings[]): Promise<boolean> {
  let ok = true;
  for (let i = 0; i < services.length; i += 1) {
    const { serviceId } = services[i];
    try {
      const outcome = await run(services[i]);
      if (outcome === "ok") continue;
      ok = false;
      if (outcome === "stop") {
        const left = services.slice(i + 1).map((service) => service.serviceId);
        if (left.length) log(`Left for the next run: service(s) ${left.join(", ")}.`);
        break;
      }
    } catch (err) {
      // Every service uses the same seed. The SDK checks it before making any RPC calls.
      if (err instanceof PiSubscriptionError && err.code === "invalid_merchant_secret") throw err;
      logError(`Service ${serviceId} FAILED: ${describeError(err)}`);
      ok = false;
    }
  }
  return ok;
}

// Runs the subscriptions [offset, offset + limit) of a top-level batch and adds what they did to state. Tries them
// once more when that's safe, and splits them in two when their transaction failed on chain or was refused for its
// fee (see onFailure). Returns "failed" if any part of the range failed or was deferred, or "stop" when the run must
// end here.
//
// Splitting goes down to single subscriptions: one that still fails on its own is logged and left for the next
// run. Each part is previewed first, as usual, and submitted only if something in it is due. One subscription that
// keeps failing in a batch of 20 takes at most 1 + 2 * ceil(log2(20)) = 11 submit-mode calls, within the recovery
// budget when it is the run's only problem.
async function runBatch(
  settings: Settings,
  state: RunState,
  batch: Batch,
  offset: number,
  limit: number,
): Promise<Outcome> {
  const range = `[${offset}, ${offset + limit})`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await processBatch(settings, state, batch, offset, limit, range);
      await exitIfStopRequested();
      add(state, result);
      state.total = result.total;
      return "ok";
    } catch (err) {
      if (shutdown) return shutdown;
      if (err === DEFERRED) return defer(state, range);
      const failure = isBatchError(err) ? err : batchError("submit", err);
      log(`${range} FAILED: ${describeError(failure.cause)}`);
      await exitIfStopRequested();
      const next = onFailure(failure);
      if (next === "stop") {
        log(
          `Stopping this run: the transaction for ${range} may have landed. Keep its txid to check settlement and ` +
            "fees. The next run previews again and collects whatever is still due.",
        );
        return "stop";
      }
      if (next === "split" || next === "refused") {
        return splitBatch(settings, state, batch, offset, limit, range, failure.cause, next);
      }
      if (next === "skip" || attempt === BATCH_ATTEMPTS) return "failed";
      if (failure.phase === "submit" && state.extras === 0) return defer(state, range);
      log(`${range} retrying in ${RETRY_DELAY_MS / 1000}s...`);
      await sleep(RETRY_DELAY_MS);
    }
  }
}

function defer(state: RunState, range: string): "failed" {
  log(`${range} deferred: no recovery calls left this run. The next run collects it.`);
  state.deferred.push(range);
  return "failed";
}

// After a range's transaction failed on chain, or pi-backend refused it for its fee: runs each half, or gives up on
// a single subscription.
async function splitBatch(
  settings: Settings,
  state: RunState,
  batch: Batch,
  offset: number,
  limit: number,
  range: string,
  err: unknown,
  why: "split" | "refused",
): Promise<"failed" | "stop"> {
  // The SDK simulates again before sending. If the job's preview saw just one subscription in a wider range,
  // refresh the count before giving up: that transaction may have included newer subscriptions too. The count only
  // grows, so if it is unchanged the transaction held that one subscription alone.
  let countKnown = true;
  if (limit > 1 && state.total === offset + 1) {
    try {
      state.total = (await simulate(settings, 0, 0)).total;
    } catch (err) {
      countKnown = false;
      log(`${range} couldn't refresh the subscription count: ${describeError(err)}`);
    }
    if (shutdown) return shutdown;
  }
  // Only the subscriptions that exist (as of the latest count) are split, so a short last batch splits less.
  const size = Math.min(limit, state.total - offset);
  if (size <= 0) {
    log(`${range} has no subscriptions left (the service now has ${state.total}): nothing to split.`);
    return "failed";
  }
  if (size === 1) {
    if (!countKnown) {
      log(`${range} may have held more than the subscription at offset ${offset}: not split, left for the next run.`);
      return "failed";
    }
    if (why === "refused") {
      log(
        `Subscription at offset ${offset} not sent: its fee is over the footprint guard's bound even on its own. ` +
          "Left for the next run, moving on.",
      );
      state.refusedAlone.push(offset);
      return "failed";
    }
    const txid = err instanceof PiSubscriptionError && err.txid ? `txid ${err.txid}` : "no txid";
    const detail = err instanceof PiSubscriptionError && err.detail ? `, ${err.detail}` : "";
    log(
      `Subscription at offset ${offset} failed on chain on its own (${txid}${detail}): left for the next run, ` +
        "moving on.",
    );
    state.failedAlone.push(offset);
    return "failed";
  }
  if (state.extras === 0) return defer(state, range);
  const half = Math.ceil(size / 2);
  const reason =
    why === "refused"
      ? "pi-backend refused it before sending (fee over the guard's bound), and a smaller range costs less"
      : "one subscription can fail the whole call";
  log(
    `${range} ${why === "refused" ? "not sent" : "failed on chain"}: ${reason}, so running ` +
      `[${offset}, ${offset + half}) and [${offset + half}, ${offset + size}) separately.`,
  );
  const first = await runBatch(settings, state, batch, offset, half);
  if (first === "stop") return "stop";
  const second = await runBatch(settings, state, batch, offset + half, size - half);
  if (second === "stop") return "stop";
  // The size above came from the latest count before the failed transaction. Each part reports the service's
  // current total, so subscriptions added since then that fall in this range are run too, as the whole batch would
  // have: the outer loop moves on past the range. They share this batch's recovery calls.
  for (let start = offset + size; start < Math.min(offset + limit, state.total); ) {
    const end = Math.min(offset + limit, state.total);
    log(`The service now has ${state.total} subscription(s): also running [${start}, ${end}).`);
    if ((await runBatch(settings, state, batch, start, end - start)) === "stop") return "stop";
    start = end;
  }
  return "failed";
}

function simulate({ merchantSecret, serviceId }: Settings, offset: number, limit: number): Promise<BatchResult> {
  return SmartContract.Subscription.process(merchantSecret, serviceId, offset, limit, { mode: "simulate" });
}

// The service's subscription count. It sends nothing, so after a failed RPC request it's simply tried once more.
// Any other failure (e.g. a wrong service id, or a wallet that doesn't own it) concerns every batch of the service.
async function countSubscriptions(settings: Settings): Promise<number> {
  try {
    return (await simulate(settings, 0, 0)).total;
  } catch (err) {
    if (!(err instanceof PiSubscriptionError && err.code === "rpc_error")) throw err;
    log(`Counting subscriptions FAILED: ${describeError(err)}. Retrying in ${RETRY_DELAY_MS / 1000}s...`);
    await sleep(RETRY_DELAY_MS);
    return (await simulate(settings, 0, 0)).total;
  }
}

// Previews one range and, in submit mode, submits it if the preview would charge someone or turn someone's
// auto-renew off (a failed charge can still need that change; a failed count alone never splits anything). State can
// change after the preview, so a transaction that lands can pay a fee even if it changes no subscriptions.
async function processBatch(
  settings: Settings,
  state: RunState,
  batch: Batch,
  offset: number,
  limit: number,
  range: string,
): Promise<BatchResult> {
  const { merchantSecret, serviceId, mode } = settings;
  let simulated: BatchResult;
  try {
    simulated = await simulate(settings, offset, limit);
  } catch (err) {
    throw batchError("preview", err);
  }
  if (shutdown) return shutdown;
  // If the submission fails, splitting and paging still use the latest count from this preview.
  state.total = simulated.total;
  if (mode === "simulate") return logBatch(range, mode, simulated);
  if (simulated.charged === 0 && simulated.failed === 0) {
    log(`${range} nothing due: skipped ${simulated.skipped} (not sent, no fee)`);
    return simulated;
  }
  // The batch's first submit-mode call is its own; any later one takes a recovery call, even if pi-backend then
  // refuses to send.
  if (batch.submitted) {
    if (state.extras === 0) throw DEFERRED;
    state.extras -= 1;
  }
  batch.submitted = true;
  state.calls += 1;
  inFlight = range;
  try {
    // pi-backend's own retry stays off: this job splits failed ranges instead, and the two don't stack. The guard
    // prepares the first send for Pi RPC's minimum-balance mismatch (see doc/subscription-processing.md).
    const { txid, ledger, result, guardFallback } = await SmartContract.Subscription.process(
      merchantSecret,
      serviceId,
      offset,
      limit,
      { footprintGuard: true },
    ).catch((err) => {
      throw batchError("submit", err);
    });
    const guard = guardFallback ? `; guard ${guardFallback}` : "";
    return logBatch(range, mode, result, `txid ${txid}, ledger ${ledger}${guard}`);
  } finally {
    inFlight = undefined;
  }
}

function logBatch(range: string, mode: Settings["mode"], result: BatchResult, note?: string): BatchResult {
  const counts =
    mode === "simulate"
      ? `would charge ${result.charged}, fail ${result.failed}, skip ${result.skipped}`
      : `charged ${result.charged}, failed ${result.failed}, skipped ${result.skipped}`;
  log(`${range} ${counts}${note ? ` (${note})` : ""}`);
  return result;
}

function add(totals: Totals, result: Totals) {
  totals.charged += result.charged;
  totals.failed += result.failed;
  totals.skipped += result.skipped;
}

function log(message: string) {
  console.log(`[${new Date().toISOString()}] [process-subscriptions] ${message}`);
}

function logError(message: string) {
  console.error(`[${new Date().toISOString()}] [process-subscriptions] ${message}`);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Drain logs before explicitly exiting. PM2 pipes stdout and stderr, so process.exit can otherwise
// drop queued output, including the last transaction hash.
async function exitAfterLogging(code: number): Promise<never> {
  await Promise.all(
    [process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))),
  );
  process.exit(code);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      simulate: { type: "boolean", default: false },
      start: { type: "boolean", default: false },
    },
  });
  // Bad flags or settings stop the job right away, even when it's meant to keep running.
  const sources = readSettingSources();
  const services = readSettings(sources, values.simulate);
  if (!values.start) return (await runAll(services)) ? 0 : 1;
  const everyMinutes = readEveryMinutes(sources);

  // One run at a time: the next run starts `everyMinutes` after the previous one ends, so runs never overlap.
  // A run that fails is reported on stderr with a line of its own ("RUN FAILED"), for alerts on the logs.
  log(`Running every ${everyMinutes} minute(s). Press Ctrl-C to stop.`);
  for (;;) {
    if (!(await runAll(services))) {
      logError(`RUN FAILED: some services or batches failed (see above). Next run in ${everyMinutes} minute(s).`);
    }
    await sleep(everyMinutes * 60 * 1000);
  }
}

// Exit explicitly: under PM2 the IPC channel to the PM2 daemon would otherwise keep the process alive.
main()
  .then(exitAfterLogging)
  .catch((err) => {
    logError(`FAILED: ${describeError(err)}`);
    return exitAfterLogging(1);
  });
