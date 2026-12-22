// Preloaded with `node -r` in place of the real pi-backend, so the job can be tested without a network.
//
// FAKE_STEPS (JSON) scripts what each submit does, per batch offset: "ok", or an error code with an optional
// detail after a colon (e.g. "transaction_not_confirmed:NOT_FOUND"). An offset with no steps always succeeds; an
// offset with steps fails the test run once they run out. The job sends every part of a split
// batch at the offset it starts at, so a batch's first half takes that offset's next step.
// FAKE_PREVIEW_STEPS scripts the simulate calls the same way, in call order (default: always "ok"),
// FAKE_PREVIEW_STEPS_AT scripts them per offset ({ "60": ["rpc_error", "ok"] }) after FAKE_PREVIEW_STEPS, and
// FAKE_COUNT_STEPS the simulate calls with limit 0, which the job uses to count the subscriptions.
// Every batch has one subscription due, except the offsets in FAKE_NOTHING_DUE (JSON array). With FAKE_EVERY_DUE=1,
// every subscription is due instead (a batch charges as many as it holds).
// FAKE_BAD (JSON array of subscription offsets) are subscriptions whose charge the simulation counts as failed but
// that make any transaction including them fail on chain (transaction_failed, invokeHostFunctionTrapped).
// FAKE_REFUSED (JSON array of subscription offsets) make pi-backend refuse any submission including them before
// sending (fee_too_high, no txid), as it does when the footprint guard's added fee is over its bound.
// FAKE_GUARD_FALLBACK sets guardFallback on every submission's result and error.
// Offsets in FAKE_FAILED_CHARGE have one failed charge and no successful charges.
// FAKE_TOTAL is the service's subscription count. After FAKE_TOTAL_LATER_AFTER_CALLS calls (default 1),
// FAKE_TOTAL_LATER, if set, becomes the subscription count (a subscription added or removed during the run).
// FAKE_DELAY_MS makes every call take that long (after its FAKE line), like a real network request.
// Every call is printed as a "FAKE" line ending with its service id, so tests can count them. Each submission also
// prints its options. The scripted steps are shared by all services.
const Module = require("module");

class PiSubscriptionError extends Error {
  constructor(code, data = {}) {
    super(`fake ${code}`);
    this.code = code;
    Object.assign(this, data);
  }
}

const TOTAL = Number(process.env.FAKE_TOTAL ?? 40);
const TOTAL_LATER = Number(process.env.FAKE_TOTAL_LATER ?? TOTAL);
const TOTAL_LATER_AFTER_CALLS = Number(process.env.FAKE_TOTAL_LATER_AFTER_CALLS ?? 1);
const nothingDue = JSON.parse(process.env.FAKE_NOTHING_DUE ?? "[]");
const failedCharge = JSON.parse(process.env.FAKE_FAILED_CHARGE ?? "[]");
const steps = JSON.parse(process.env.FAKE_STEPS ?? "{}");
const previewSteps = JSON.parse(process.env.FAKE_PREVIEW_STEPS ?? "[]");
const previewStepsAt = JSON.parse(process.env.FAKE_PREVIEW_STEPS_AT ?? "{}");
const previewsAt = {};
const countSteps = JSON.parse(process.env.FAKE_COUNT_STEPS ?? "[]");
const everyDue = process.env.FAKE_EVERY_DUE === "1";
const bad = JSON.parse(process.env.FAKE_BAD ?? "[]");
const refused = JSON.parse(process.env.FAKE_REFUSED ?? "[]");
const BAD_STEP = "transaction_failed:txFailed: invokeHostFunctionTrapped";
const REFUSED_STEP = "fee_too_high";
const GUARD_FALLBACK = process.env.FAKE_GUARD_FALLBACK || undefined;
const DELAY_MS = Number(process.env.FAKE_DELAY_MS ?? 0);
const delay = () => new Promise((resolve) => setTimeout(resolve, DELAY_MS));
const calls = {};
let previews = 0;
let counts = 0;
let totalCalls = 0;

function total() {
  return totalCalls++ < TOTAL_LATER_AFTER_CALLS ? TOTAL : TOTAL_LATER;
}

const within = (list, offset, limit, count) => list.filter((i) => i >= offset && i < Math.min(offset + limit, count)).length;
const badIn = (offset, limit, count) => within(bad, offset, limit, count);

// What a batch holds: one due subscription unless the offset is in FAKE_NOTHING_DUE (see above for the rest).
function batch(offset, limit, count) {
  const size = Math.max(0, Math.min(limit, count - offset));
  if (everyDue || bad.length > 0 || refused.length > 0) {
    const failed = badIn(offset, limit, count);
    const charged = everyDue ? size - failed : 0;
    return { charged, failed, skipped: size - charged - failed, total: count };
  }
  const failed = failedCharge.includes(offset) ? Math.min(1, size) : 0;
  const charged = failed || nothingDue.includes(offset) ? 0 : Math.min(1, size);
  return { charged, failed, skipped: size - charged - failed, total: count };
}

// A simulation is never sent, so its errors have no txid; neither do a failed RPC request or a refused fee.
function fail(step, offset, attempt, simulated = false) {
  const [code, ...rest] = step.split(":");
  const detail = rest.length > 0 ? rest.join(":") : undefined;
  const sent = !simulated && !["rpc_error", "simulation_failed", "fee_too_high"].includes(code);
  throw new PiSubscriptionError(code, {
    detail,
    txid: sent ? `tx${offset}-${attempt}` : undefined,
    guardFallback: simulated ? undefined : GUARD_FALLBACK,
  });
}

const fake = {
  PiSubscriptionError,
  SmartContract: {
    Subscription: {
      async process(_secret, serviceId, offset, limit, options = {}) {
        if (options.mode === "simulate" && limit === 0) {
          const step = countSteps[counts++] ?? "ok";
          console.log(`FAKE count ${step} service ${serviceId}`);
          await delay();
          if (step !== "ok") fail(step, offset, counts, true);
          return batch(offset, limit, total());
        }
        if (options.mode === "simulate") {
          const at = (previewsAt[offset] = (previewsAt[offset] ?? 0) + 1);
          const step = previewSteps[previews++] ?? previewStepsAt[offset]?.[at - 1] ?? "ok";
          console.log(`FAKE simulate ${offset} ${step} service ${serviceId}`);
          await delay();
          if (step !== "ok") fail(step, offset, previews, true);
          return batch(offset, limit, total());
        }
        const attempt = (calls[offset] = (calls[offset] ?? 0) + 1);
        const count = total();
        let step = steps[offset] ? steps[offset][attempt - 1] : "ok";
        if (step === "ok" && within(refused, offset, limit, count) > 0) step = REFUSED_STEP;
        else if (step === "ok" && badIn(offset, limit, count) > 0) step = BAD_STEP;
        console.log(`FAKE submit ${offset} ${step} (limit ${limit}) service ${serviceId}`);
        console.log(`FAKE options ${JSON.stringify(options)}`);
        await delay();
        if (step === undefined) throw new Error(`no step scripted for offset ${offset}, attempt ${attempt}`);
        const result = { txid: `tx${offset}-${attempt}`, ledger: 1, result: batch(offset, limit, count) };
        if (GUARD_FALLBACK) result.guardFallback = GUARD_FALLBACK;
        if (step !== "ok") fail(step, offset, attempt);
        // Fill the pipe immediately before the job writes the transaction outcome.
        if (process.env.FAKE_OUTPUT_BYTES) console.log("X".repeat(Number(process.env.FAKE_OUTPUT_BYTES)));
        return result;
      },
    },
  },
};

const load = Module._load;
Module._load = function (request, ...rest) {
  return request === "pi-backend" ? fake : load.call(this, request, ...rest);
};
