// Every setting of the subscription processing job, in one place.
//
// Only two are required: PI_MERCHANT_SECRET and PI_SUBSCRIPTION_SERVICE_ID (put them in
// backend/.subscriptions/settings.env, see backend/subscription-settings.env.example). Everything else has a default
// that works as is.
//
//   Setting                               Default        What it does
//   PI_MERCHANT_SECRET                    (required)     secret seed (S...) of the wallet that owns the service
//   PI_SUBSCRIPTION_SERVICE_ID            (required)     the service's id on the Subscription contract, or several
//                                                        separated by commas (all owned by that wallet)
//   SUBSCRIPTION_PROCESS_EVERY_MINUTES    60             minutes between runs (`yarn subscriptions:start`, and Docker)
//   SUBSCRIPTION_PROCESS_BATCH_SIZE       20             subscriptions per transaction
//   SUBSCRIPTION_PROCESS_MODE             submit         "submit" sends transactions, "simulate" only previews
//                                                        (docker-compose.yml defaults it to "simulate")

import dotenv from "dotenv";
import fs from "fs";
import path from "path";

const BACKEND = path.resolve(__dirname, "../..");

// The folder and file that hold PI_MERCHANT_SECRET and PI_SUBSCRIPTION_SERVICE_ID, created by the operator (the guide
// says to make the folder mode 700 and the file 600 before entering values; the job neither sets nor checks modes).
// docker-compose.yml mounts the folder read-only at /usr/src/app/.subscriptions, the same place relative to the
// built code, so local runs and the container find the file the same way.
export const SETUP_DIRECTORY = path.join(BACKEND, ".subscriptions");
export const SETUP_FILE = path.join(SETUP_DIRECTORY, "settings.env");

// Opens without blocking and checks the open file, so a named pipe is refused instead of waiting for a writer, and
// an atomic replacement can't change what is checked and read.
export function readRegularSettingsFile(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throw Object.assign(new Error("Expected a regular settings file"), { code: "not a regular file" });
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Every raw setting, each from the first place that has it: the environment (even when blank there), then
// backend/.subscriptions/settings.env, then backend/.env. Both files are optional. Used by the job and by the Docker PM2 config. It never changes
// process.env, so the PM2 config can pass the secret to the job alone. onUnreadable hears about a file that exists
// but can't be read, by its path and error code only.
export function readSettingSources(onUnreadable?: (file: string, code: string) => void): Record<string, string> {
  const fromFile = (file: string) => {
    try {
      return dotenv.parse(readRegularSettingsFile(file));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") onUnreadable?.(file, code || "unreadable");
      return {};
    }
  };
  const environment = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return { ...fromFile(path.join(BACKEND, ".env")), ...fromFile(SETUP_FILE), ...environment };
}

// What the job accepts.
export const SEED_PATTERN = /^S[A-Z2-7]{55}$/;
export const SERVICE_ID_PATTERN = /^\d+$/;

export const DEFAULTS = {
  everyMinutes: 60,
  batchSize: 20,
  mode: "submit" as Mode,
};

// The longest wait Node's timers support (2^31 - 1 ms, about 24.8 days). A longer one would fire right away and
// run the job back to back, paying a fee for every batch each time. (The shortest is 1 minute.)
export const MAX_EVERY_MINUTES = 35791;

export type Mode = "submit" | "simulate";

// What processing one service needs.
export type Settings = {
  merchantSecret: string;
  serviceId: string;
  batchSize: number;
  mode: Mode;
};

// One setting, trimmed, or "" when it isn't set anywhere.
const setting = (sources: Record<string, string>, name: string) => (sources[name] || "").trim();

// The settings every run needs, one entry per service in the order given. `simulate` (the --simulate flag) wins over
// SUBSCRIPTION_PROCESS_MODE.
export function readSettings(sources: Record<string, string>, simulate = false): Settings[] {
  const env = (name: string) => setting(sources, name);
  const merchantSecret = env("PI_MERCHANT_SECRET");
  const serviceIds = env("PI_SUBSCRIPTION_SERVICE_ID");

  const missing: string[] = [];
  if (!merchantSecret) missing.push("PI_MERCHANT_SECRET");
  if (!serviceIds) missing.push("PI_SUBSCRIPTION_SERVICE_ID");
  if (missing.length > 0) {
    throw new Error(
      `Missing ${missing.join(" and ")}. Set them in backend/.subscriptions/settings.env ` +
        "(see doc/subscription-processing.md).",
    );
  }
  // Checked here so that a typo stops the job right away, even when it's meant to keep running.
  if (!SEED_PATTERN.test(merchantSecret)) {
    throw new Error("PI_MERCHANT_SECRET must be a secret seed: 56 characters starting with S.");
  }
  const ids = serviceIds.split(",").map((id) => id.trim());
  if (!ids.every((id) => SERVICE_ID_PATTERN.test(id))) {
    throw new Error("PI_SUBSCRIPTION_SERVICE_ID must be a whole number, or several separated by commas.");
  }
  // The SDK reads 7 and 007 as the same service, and each entry gets its own recovery calls.
  if (new Set(ids.map((id) => BigInt(id))).size < ids.length) {
    throw new Error("PI_SUBSCRIPTION_SERVICE_ID lists the same service more than once.");
  }

  // pi-backend takes a limit up to 2^32 - 1 (much smaller batches already hit a transaction's resource limits).
  const batchSize = wholeNumber(
    "SUBSCRIPTION_PROCESS_BATCH_SIZE",
    env("SUBSCRIPTION_PROCESS_BATCH_SIZE"),
    DEFAULTS.batchSize,
    0xffffffff,
  );

  const mode = simulate ? "simulate" : env("SUBSCRIPTION_PROCESS_MODE") || DEFAULTS.mode;
  if (mode !== "submit" && mode !== "simulate") {
    throw new Error('SUBSCRIPTION_PROCESS_MODE must be "submit" or "simulate".');
  }

  return ids.map((serviceId) => ({ merchantSecret, serviceId, batchSize, mode }));
}

// The interval for a job that keeps running (--start), in minutes: SUBSCRIPTION_PROCESS_EVERY_MINUTES. Only read
// when the job keeps running, so a one-off run never fails over it.
export function readEveryMinutes(sources: Record<string, string>): number {
  return wholeNumber(
    "SUBSCRIPTION_PROCESS_EVERY_MINUTES",
    setting(sources, "SUBSCRIPTION_PROCESS_EVERY_MINUTES"),
    DEFAULTS.everyMinutes,
    MAX_EVERY_MINUTES,
    " (For more than about 24 days, schedule `yarn subscriptions:run` with cron instead.)",
  );
}

// A whole number from 1 to max, written in plain digits, or the fallback when the setting is empty.
function wholeNumber(name: string, text: string, fallback: number | undefined, max: number, hint = ""): number {
  if (!text && fallback !== undefined) return fallback;
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < 1 || value > max) {
    throw new Error(`${name} must be a whole number from 1 to ${max}.${hint}`);
  }
  return value;
}
