import { createClient } from "@/lib/supabase/server";
import { analyzePayload, PayloadDecodeError } from "@/lib/payload-decoder";
import {
  applyDeviceUidFilter,
  NO_DEVICE_UID,
  parseDeviceUidFilter,
} from "@/lib/payload-filters";
import {
  ENVIRONMENT_PARAM,
  INGEST_DEFAULT_ENVIRONMENT,
} from "@/lib/environments";
import {
  environmentForDeviceUid,
  resolveEnvironment,
} from "@/lib/payload-repository";
import {
  PayloadInsertError,
  rowsForSchema,
  unsupportedFormat,
} from "@/lib/payload-insert";
import { learnDeviceToken, parseBearerToken } from "@/lib/device-auth";
import { cursorFilter, nextCursor, parseCursor } from "@/lib/payload-cursor";
import {
  forwardDeviceReport,
  forwardUrl,
  shouldForward,
  type ForwardOutcome,
} from "@/lib/payload-forward";
import {
  ingestDeviceReport,
  INLINE_STORE_BUDGET_MS,
  settleWithin,
  type IngestOutcome,
} from "@/lib/payload-ingest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createIngestClient } from "@/lib/supabase/ingest";
import type { PayloadAnalysis } from "@/lib/payload-decoder";
import { after, NextRequest, NextResponse } from "next/server";

// Raw binary bodies require the Node.js runtime (not the Edge runtime) so the
// full request buffer is available via request.arrayBuffer().
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Room for the forward to Elastic (lib/payload-forward, at most ~20 s with its
// retries) and then the write (lib/payload-ingest, at most ~30 s including the
// retry queue) to finish inside after(), once the device has its answer.
export const maxDuration = 60;

// Map a decode error code to an HTTP status.
function statusForDecodeError(code: string): number {
  return code === "MALFORMED_BODY" ? 415 : 400;
}

/**
 * The environment a read request names.
 *
 * A value that is present but unknown, or that the application has no data
 * source for, is always an error — never another environment's data. Absent is
 * different from invalid: it means the caller is not environment-aware at all
 * (a listing client written before environments existed), and resolves to the
 * environment those callers have always read.
 */
function requestedEnvironment(request: NextRequest) {
  const raw = new URL(request.url).searchParams.get(ENVIRONMENT_PARAM);
  return resolveEnvironment(raw ?? INGEST_DEFAULT_ENVIRONMENT);
}

/**
 * POST /api/payloads[?environment=<name>]
 *
 * Receives a raw binary Onehop payload (preferably
 * `Content-Type: application/octet-stream`), decodes it and stores it in the
 * selected environment's table. Only the current V1 format and V2 are
 * accepted: V0 and the earlier V1 revisions still decode, but are discarded
 * with a 400 (`unsupportedFormat` in lib/payload-insert), so every stored
 * payload carries a device UID.
 *
 * Devices send no `environment`, and the endpoint then picks the table from the
 * payload itself: a decoded device UID listed in the REE schema's
 * `writeDeviceUids` stores the payload in `payloads_REE`; any other device is
 * stored in `public.payloads`.
 *
 * A device report goes to Elastic first: it is forwarded, byte for byte, to the
 * Logstash relay in `PAYLOAD_FORWARD_URL` (lib/payload-forward) as soon as it
 * has decoded, and only once the relay has answered is it written to Supabase,
 * a complementary copy. A report the relay never accepted is still stored, so
 * a relay outage never costs the database copy too. The device gets its 204
 * once both have finished or `INLINE_STORE_BUDGET_MS` has passed, whichever
 * comes first; the rest finishes in after(). A write that fails is parked in
 * the retry queue, never redirected to the other table (lib/payload-ingest).
 *
 * A request that *names* an environment comes from the dashboard. That choice
 * is honoured as given — no UID-based rerouting — and a storage failure is then
 * the answer: it is reported with its database message rather than swallowed
 * behind a 204. That is what makes the REE device-UID constraint visible
 * instead of silent. A rejected write is never retried against another
 * environment. Dashboard writes are not forwarded.
 */
export async function POST(request: NextRequest) {
  const explicitEnvironment =
    new URL(request.url).searchParams.get(ENVIRONMENT_PARAM) !== null;

  try {
    const arrayBuffer = await request.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);

    let analysis;
    try {
      analysis = analyzePayload(bytes);
    } catch (error) {
      if (error instanceof PayloadDecodeError) {
        console.error("Payload decode error:", error.code, error.message);
        return explicitEnvironment
          ? NextResponse.json(
              { success: false, error: error.code, details: error.message },
              { status: statusForDecodeError(error.code) },
            )
          : new NextResponse(null, { status: statusForDecodeError(error.code) });
      }
      throw error;
    }

    // Only the current V1 format and V2 are stored. Anything else decoded but is
    // discarded with a 400, so the sender knows the frame was not kept.
    const rejection = unsupportedFormat(analysis);
    if (rejection) {
      console.error("Payload discarded:", rejection);
      return explicitEnvironment
        ? NextResponse.json(
            { success: false, error: "UNSUPPORTED_FORMAT", details: rejection },
            { status: 400 },
          )
        : new NextResponse(null, { status: 400 });
    }

    // A device is on the other end: Elastic first, then the database, and the
    // device's answer waits on neither for long.
    if (!explicitEnvironment) {
      return await acceptDeviceReport(request, analysis, bytes);
    }

    try {
      const supabase = await createClient();

      // Requests from the dashboard rarely carry a Bearer token, but one that
      // does is learned the same way a device's is.
      const token = parseBearerToken(request.headers.get("authorization"));
      if (token) {
        await learnDeviceToken(supabase, token, analysis.decoded.device_uid);
      }

      // Named explicitly -> honoured as given, no UID-based rerouting.
      const resolution = resolveEnvironment(
        new URL(request.url).searchParams.get(ENVIRONMENT_PARAM),
      );

      if (!resolution.ok) {
        return NextResponse.json(
          {
            success: false,
            error: resolution.error.error,
            details: resolution.error.details,
          },
          { status: resolution.error.status },
        );
      }

      const { environment, table, schema } = resolution.value;

      let rows;
      try {
        rows = rowsForSchema(schema, analysis, {
          ip:
            request.headers.get("x-forwarded-for") ||
            request.headers.get("x-real-ip"),
          userAgent: request.headers.get("user-agent"),
        });
      } catch (error) {
        if (error instanceof PayloadInsertError) {
          console.error(
            `Payload not storable in ${table}:`,
            error.message,
          );
          // The caller asked for this table and must hear why it could not
          // be used.
          return NextResponse.json(
            {
              success: false,
              environment,
              table,
              error: "Payload cannot be stored in this environment",
              details: error.message,
            },
            { status: 422 },
          );
        }
        throw error;
      }

      const { error } = await supabase.from(table).insert(rows);

      if (error) {
        console.error(
          `Database error storing payload in ${table}:`,
          error.message,
        );
        // The dashboard must see the rejection — the REE device-UID constraint
        // is enforced here and nowhere else.
        return NextResponse.json(
          {
            success: false,
            environment,
            table,
            error: "The database rejected the write",
            details: error.message,
            hint: schema.writeDeviceUids?.length
              ? `${table} only accepts payloads from: ${schema.writeDeviceUids.join(", ")}.`
              : undefined,
          },
          { status: 422 },
        );
      }
      return NextResponse.json(
        {
          success: true,
          environment,
          table,
          stored: rows.length,
        },
        { status: 201 },
      );
    } catch (error) {
      console.error(
        "Skipping payload storage:",
        error instanceof Error ? error.message : "Unknown error",
      );
      return NextResponse.json(
        {
          success: false,
          error: "Could not reach the database",
          details: error instanceof Error ? error.message : "Unknown error",
        },
        { status: 500 },
      );
    }
  } catch (error) {
    console.error("Error processing payload:", error);
    return explicitEnvironment
      ? NextResponse.json(
          {
            success: false,
            error: "Failed to process the payload",
            details: error instanceof Error ? error.message : "Unknown error",
          },
          { status: 500 },
        )
      : new NextResponse(null, { status: 500 });
  }
}

/**
 * Relay an unaddressed device report to Elastic, then store it, and answer the
 * device with 204.
 *
 * Order matters: the forward to the Logstash relay starts the moment the
 * report has decoded, and the database write starts only once the relay has
 * answered (or every attempt has failed — the report is then still stored).
 * The table follows the device UID and the write goes through the
 * per-environment queue of lib/payload-ingest. The answer waits for the whole
 * chain at most `INLINE_STORE_BUDGET_MS`; whatever is left finishes in after().
 * The device's token is learned only once the report is stored, so the
 * remote-config bookkeeping never delays a report.
 */
async function acceptDeviceReport(
  request: NextRequest,
  analysis: PayloadAnalysis,
  bytes: Uint8Array,
): Promise<NextResponse> {
  const deviceUid = analysis.decoded.device_uid;
  const receivedAt = new Date();

  // 1. Elastic, first and immediately.
  const forwardTarget = forwardUrl();
  const forwarding: Promise<ForwardOutcome | null> =
    forwardTarget &&
    shouldForward(deviceUid, request.headers.get("content-type"), false)
      ? forwardDeviceReport(bytes, forwardTarget, deviceUid, receivedAt)
      : Promise.resolve(null);

  // Everything the write needs from the request is read now: the request is
  // gone by the time a background write runs.
  const meta = {
    ip:
      request.headers.get("x-forwarded-for") ||
      request.headers.get("x-real-ip"),
    userAgent: request.headers.get("user-agent"),
  };
  const token = parseBearerToken(request.headers.get("authorization"));

  // 2. Supabase, once the relay has answered.
  const pipeline = forwarding.then(async (forward) => ({
    forward,
    store: await storeDeviceReport(analysis, meta, receivedAt),
  }));

  after(async () => {
    const { forward, store } = await pipeline;
    if (forward && !forward.ok) {
      console.warn(
        `Device report not accepted by the forward relay (${deviceUid}): ${forward.reason}`,
      );
    }
    if (!store) return;
    const { outcome, table, supabase } = store;
    if (outcome.status !== "stored") {
      console.warn(`Device report ${outcome.status} (${table}): ${outcome.reason}`);
    }
    // A device's report carries both its Bearer token and its UID: remember
    // the pairing, so GET /api/config can tell which device is polling. Only
    // the token's hash is stored, and this never throws.
    if (token) await learnDeviceToken(supabase, token, deviceUid);
  });

  await settleWithin(pipeline, INLINE_STORE_BUDGET_MS);
  return new NextResponse(null, { status: 204 });
}

/**
 * Store a device report in the table its UID routes to. Never rejects: a
 * report that cannot be routed, built or sent to the database is logged and
 * answers null — the device still gets its 204, as it always has.
 */
async function storeDeviceReport(
  analysis: PayloadAnalysis,
  meta: { ip: string | null; userAgent: string | null },
  receivedAt: Date,
): Promise<{
  outcome: IngestOutcome;
  table: string;
  supabase: SupabaseClient;
} | null> {
  const deviceUid = analysis.decoded.device_uid;

  // The mapping lives in code, so this only fails if the code itself is wrong.
  const resolution = resolveEnvironment(environmentForDeviceUid(deviceUid));
  if (!resolution.ok) {
    console.error("Device report not routable:", resolution.error.details);
    return null;
  }
  const { environment, table, schema } = resolution.value;

  let rows;
  let supabase;
  try {
    rows = rowsForSchema(schema, analysis, meta);
    supabase = createIngestClient();
  } catch (error) {
    console.error(
      error instanceof PayloadInsertError
        ? `Payload not storable in ${table}:`
        : "Skipping payload storage:",
      error instanceof Error ? error.message : "Unknown error",
    );
    return null;
  }

  const outcome = await ingestDeviceReport(supabase, {
    environment,
    table,
    rows,
    deviceUid,
    receivedAt,
  });
  return { outcome, table, supabase };
}

/**
 * GET /api/payloads[?environment=<name>]
 *
 * Lists stored payloads for the selected environment, most recent first.
 * Supports `limit`, `offset`, an optional `error_mask` filter (only where the
 * environment's schema has that column), an optional received-timestamp range
 * (`from` / `to`) filter on `created_at`, and an optional `device_uid` filter
 * (any separator or case; `none` selects the payloads without a UID).
 *
 * Large ranges (exports) page with a cursor instead of `offset`: pass the
 * `next_cursor` of the previous answer as `before` / `before_id`, and
 * `count=none` to skip the exact count (lib/payload-cursor). `offset` keeps
 * working for the table's own pages.
 *
 * Omitting `environment` lists `public.payloads`, which is what this endpoint
 * has always returned. Naming one that does not exist, or that this application
 * has no data source for, is an error — never another environment's rows.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const limit = parseInt(searchParams.get("limit") || "50");
    const offset = parseInt(searchParams.get("offset") || "0");
    const errorMask = searchParams.get("error_mask");
    const withCount = searchParams.get("count") !== "none";
    const cursor = parseCursor(
      searchParams.get("before"),
      searchParams.get("before_id"),
    );
    if (cursor === "invalid") {
      return NextResponse.json(
        {
          success: false,
          error: "Invalid cursor",
          details:
            "`before` must be a received timestamp and `before_id` a row id, both from a previous next_cursor.",
        },
        { status: 400 },
      );
    }
    const from = searchParams.get("from");
    const to = searchParams.get("to");

    const resolution = requestedEnvironment(request);
    if (!resolution.ok) {
      return NextResponse.json(
        {
          success: false,
          error: resolution.error.error,
          details: resolution.error.details,
        },
        { status: resolution.error.status },
      );
    }
    const { environment, table, schema } = resolution.value;
    const supabase = await createClient();

    const deviceFilter = parseDeviceUidFilter(
      searchParams.get("device_uid"),
      schema.deviceUidFormat,
    );

    // A malformed UID is an error, not "no filter": silently returning every
    // device's payloads would look like a filter that matched.
    if (deviceFilter.kind === "invalid") {
      return NextResponse.json(
        {
          success: false,
          error: "Invalid device_uid",
          details: `"${deviceFilter.raw}" is not 8 bytes of hex (e.g. 00:12:4B:00:1A:2B:3C:4D), nor "${NO_DEVICE_UID}".`,
        },
        { status: 400 },
      );
    }

    // (received desc, id desc): a total order, so a cursor never skips or
    // repeats a row that shares its received timestamp with another.
    let query = supabase
      .from(table)
      .select("*", withCount ? { count: "exact" } : undefined)
      .order(schema.receivedKey, { ascending: false })
      .order(schema.primaryKey, { ascending: false });

    query = cursor
      ? query
          .or(cursorFilter(cursor, schema.receivedKey, schema.primaryKey))
          .limit(limit)
      : query.range(offset, offset + limit - 1);

    // Only a dataset that stores an error mask is filtered on one, rather than
    // the filter being applied to a column that is not there.
    if (
      schema.capabilities.errorMask &&
      errorMask !== null &&
      errorMask !== ""
    ) {
      query = query.eq("error_mask", Number(errorMask));
    }

    if (schema.deviceKey) {
      query = applyDeviceUidFilter(query, deviceFilter, schema.deviceKey);
    }

    // Received-timestamp range filter. Accepts any value Date can parse (e.g.
    // an ISO 8601 string); invalid values are ignored rather than erroring.
    const fromDate = from ? new Date(from) : null;
    if (fromDate && !Number.isNaN(fromDate.getTime())) {
      query = query.gte(schema.receivedKey, fromDate.toISOString());
    }

    const toDate = to ? new Date(to) : null;
    if (toDate && !Number.isNaN(toDate.getTime())) {
      query = query.lte(schema.receivedKey, toDate.toISOString());
    }

    const { data, error, count } = await query;

    if (error) {
      console.error("Database error:", error);
      return NextResponse.json(
        {
          success: false,
          error: "Failed to fetch payloads",
          details: error.message,
        },
        { status: 500 },
      );
    }

    return NextResponse.json({
      success: true,
      environment,
      table,
      data,
      total: withCount ? (count ?? 0) : null,
      limit,
      offset: cursor ? null : offset,
      next_cursor: nextCursor(
        (data ?? []) as Record<string, unknown>[],
        limit,
        schema.receivedKey,
        schema.primaryKey,
      ),
    });
  } catch (error) {
    console.error("Error fetching payloads:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to fetch data",
        details: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 },
    );
  }
}
