/**
 * Relay of device reports to the Dynagrid Logstash relay (Elastic).
 *
 * Elastic is where a device report must land first: the moment a report has
 * decoded as a stored format (V1 or V2, with a device UID) it is POSTed, byte
 * for byte, to the URL in `PAYLOAD_FORWARD_URL` — the same request this
 * endpoint receives: the raw binary frame as `application/octet-stream`.
 * Nothing is decoded or rebuilt. Logstash decodes the frame and sends it to
 * ThingsBoard DEV and PROD, per device (SW_DynagridCloud_Logstash,
 * glpi-inventory-iot.csv). Only once the relay has answered does the endpoint
 * store the report in Supabase, which is a complementary copy.
 *
 * When `PAYLOAD_FORWARD_URL` is not set (or is not an https URL), nothing is
 * forwarded. The URL lives in the environment, not in the code.
 *
 * The device does not retry, so a failed attempt is retried here (up to
 * `FORWARD_ATTEMPTS`, each bounded by `FORWARD_TIMEOUT_MS`). It never throws:
 * the outcome is a value, and a report the relay never accepted is logged on
 * one `FORWARD_FAILED` line with the frame in hex, so it can be replayed.
 */

export const FORWARD_URL_ENV = "PAYLOAD_FORWARD_URL";
/** Ceiling on one attempt. */
export const FORWARD_TIMEOUT_MS = 6_000;
/** Attempts before giving up on a report. */
export const FORWARD_ATTEMPTS = 3;
/** Wait before the 2nd and 3rd attempt. */
export const FORWARD_BACKOFF_MS = [500, 1_500] as const;

const OCTET_STREAM = "application/octet-stream";

/** Whether a Content-Type header names application/octet-stream. */
export function isOctetStream(contentType: string | null): boolean {
  return contentType?.split(";")[0].trim().toLowerCase() === OCTET_STREAM;
}

export type ForwardConfig =
  | { ok: true; url: string }
  | { ok: false; reason: "unset" | "not-a-url" | "not-https" };

/**
 * Reads the forward target. Surrounding quotes and spaces (a frequent paste
 * mistake in the Vercel dashboard) are removed; anything else that is not an
 * https URL is reported, never guessed.
 */
export function forwardConfig(
  env: Record<string, string | undefined> = process.env,
): ForwardConfig {
  const raw = env[FORWARD_URL_ENV]?.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  if (!raw) return { ok: false, reason: "unset" };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: "not-a-url" };
  }
  return parsed.protocol === "https:"
    ? { ok: true, url: raw }
    : { ok: false, reason: "not-https" };
}

let reported = false;

/**
 * The forward target, or null when forwarding is off. The first call of each
 * server instance logs whether forwarding is on (host only) or why it is off,
 * so a wrong value in the dashboard shows up in the runtime logs.
 */
export function forwardUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const config = forwardConfig(env);
  if (!reported) {
    reported = true;
    if (config.ok) {
      console.info(`Payload forward: on, to ${new URL(config.url).host}`);
    } else {
      console.warn(`Payload forward: off (${FORWARD_URL_ENV} ${config.reason})`);
    }
  }
  return config.ok ? config.url : null;
}

/**
 * Only a device report (no `environment` parameter) sent as octet-stream by a
 * device with a UID is forwarded — whatever environment stores it.
 */
export function shouldForward(
  deviceUid: string | null,
  contentType: string | null,
  explicitEnvironment: boolean,
): boolean {
  return !explicitEnvironment && isOctetStream(contentType) && !!deviceUid;
}

export type ForwardOutcome =
  | { ok: true; status: number; attempts: number }
  | { ok: false; reason: string; attempts: number };

/**
 * Whether an answer is worth another attempt: no answer at all, a server
 * error or a 429. Any other 4xx would be refused again the same way.
 */
function retryable(status: number | null): boolean {
  return status === null || status >= 500 || status === 429;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Hex of the frame, for the `FORWARD_FAILED` replay line. */
export function toHex(body: Uint8Array): string {
  return Array.from(body, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * POST the frame to the forward target until the relay answers 2xx, a
 * non-retryable status comes back, or `FORWARD_ATTEMPTS` run out. Never
 * rejects.
 *
 * A timed-out attempt may still have reached the relay, so a retry can
 * duplicate a report in Elastic; a lost report is the worse outcome.
 */
export async function forwardPayload(
  body: Uint8Array,
  url: string,
  fetchImpl: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = wait,
): Promise<ForwardOutcome> {
  let reason = "not attempted";
  for (let attempt = 1; attempt <= FORWARD_ATTEMPTS; attempt += 1) {
    let status: number | null = null;
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": OCTET_STREAM },
        body: body as BodyInit,
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
      status = response.status;
      // Free the connection: the relay's answer body is not used.
      await response.body?.cancel().catch(() => {});
      if (response.ok) return { ok: true, status, attempts: attempt };
      reason = `answered ${status}`;
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    console.error(
      `Payload forward attempt ${attempt}/${FORWARD_ATTEMPTS} failed: ${reason}`,
    );
    if (!retryable(status) || attempt === FORWARD_ATTEMPTS) {
      return { ok: false, reason, attempts: attempt };
    }
    await sleep(FORWARD_BACKOFF_MS[attempt - 1] ?? 0);
  }
  return { ok: false, reason, attempts: FORWARD_ATTEMPTS };
}

/**
 * Forward a device report and, if the relay never accepted it, log one
 * self-contained `FORWARD_FAILED` line with the frame, to replay by hand.
 */
export async function forwardDeviceReport(
  body: Uint8Array,
  url: string,
  deviceUid: string | null,
  receivedAt: Date,
  fetchImpl: typeof fetch = fetch,
  sleep?: (ms: number) => Promise<void>,
): Promise<ForwardOutcome> {
  const outcome = await forwardPayload(body, url, fetchImpl, sleep);
  if (!outcome.ok) {
    console.error(
      `FORWARD_FAILED ${JSON.stringify({
        device_uid: deviceUid,
        received_at: receivedAt.toISOString(),
        reason: outcome.reason,
        attempts: outcome.attempts,
        hex: toHex(body),
      })}`,
    );
  }
  return outcome;
}
