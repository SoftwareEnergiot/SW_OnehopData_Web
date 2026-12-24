import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What happened, in order: the forward to the relay and the database insert.
const events: string[] = [];
const pendingAfter: (() => unknown)[] = [];
let insertError: { message: string } | null = null;

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => {
    pendingAfter.push(task);
  },
}));

vi.mock("@/lib/supabase/ingest", () => ({
  createIngestClient: () => ({
    from: (table: string) => ({
      insert: () => ({
        abortSignal: async () => {
          events.push(`insert:${table}`);
          return { error: insertError };
        },
      }),
    }),
  }),
}));

import { POST } from "@/app/api/payloads/route";
import { NextRequest } from "next/server";

// The canonical V1 example (README): 93 bytes, one sample, a Development UID.
const V1_HEX =
  "0100124B001A2B3C4D012A000000A068AA6AEB00F100DC00DF00BC008C02D7009001E2040000C60016FD1002DC05C8057F01180000000057AC0FEFCDAB890C00000002000000A1FF08B7C0A80000020008200000941100000200050000";
const RELAY = "https://relay.example.test/";

function deviceReport(): NextRequest {
  const bytes = Uint8Array.from(Buffer.from(V1_HEX, "hex"));
  return new NextRequest("https://onehop.example.test/api/payloads", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: bytes,
  });
}

async function runAfter() {
  while (pendingAfter.length) await pendingAfter.shift()!();
}

beforeEach(() => {
  events.length = 0;
  pendingAfter.length = 0;
  insertError = null;
  vi.stubEnv("PAYLOAD_FORWARD_URL", RELAY);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://db.example.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /api/payloads from a device", () => {
  it("forwards to the relay first and stores only once it has answered", async () => {
    let answer!: (r: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        events.push(`forward:${url}`);
        expect(init.body).toEqual(Uint8Array.from(Buffer.from(V1_HEX, "hex")));
        return new Promise<Response>((resolve) => (answer = resolve));
      }),
    );

    const responding = POST(deviceReport());
    // The relay has not answered: nothing may be written yet.
    await vi.waitFor(() => expect(events).toEqual([`forward:${RELAY}`]));

    answer(new Response("ok", { status: 200 }));
    const response = await responding;
    await runAfter();

    expect(response.status).toBe(204);
    expect(events).toEqual([`forward:${RELAY}`, "insert:payloads"]);
  });

  it("still stores the report when the relay never accepts it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          events.push("forward");
          return new Response(null, { status: 503 });
        }),
      );

      const responding = POST(deviceReport());
      await vi.runAllTimersAsync();
      const response = await responding;
      const draining = runAfter();
      await vi.runAllTimersAsync();
      await draining;

      expect(response.status).toBe(204);
      expect(events).toEqual(["forward", "forward", "forward", "insert:payloads"]);
      expect(
        vi
          .mocked(console.error)
          .mock.calls.some((c) => String(c[0]).startsWith("FORWARD_FAILED ")),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stores without forwarding when no relay is configured", async () => {
    vi.stubEnv("PAYLOAD_FORWARD_URL", "");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const response = await POST(deviceReport());
    await runAfter();

    expect(response.status).toBe(204);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(events).toEqual(["insert:payloads"]);
  });
});
