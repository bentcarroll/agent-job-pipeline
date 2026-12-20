import { expect, it, vi } from "vitest";
import { missingSecrets } from "../../src/config/secrets";
import { BLIPBIRD_RATES, Meter, requestCost } from "../../src/radar/budget";
import { createXClient } from "../../src/radar/x-client";

it("accepts a separate X key only for radar and keeps the other gates", () => {
  const keys = { SLACK_BOT_TOKEN: "slack", BLIPBIRD_API_KEY: "new" };
  expect(missingSecrets(keys, "radar")).toEqual(["ANTHROPIC_API_KEY"]);
  expect(missingSecrets({ ...keys, ANTHROPIC_API_KEY: "editor" }, "radar")).toEqual([]);
  expect(missingSecrets(keys, "discovery")).toEqual(["SERPER_API_KEY"]);
  expect(missingSecrets({ ...keys, BLIPBIRD_API_KEY: " " }, "radar")).toContain("TWITTERAPI_IO_KEY");
});

it("routes collection and expansion together, retaining raw counts and opaque cursors", async () => {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    expect(new URL(url).origin).toBe("https://api.blipbird.com");
    expect(new Headers(init?.headers).get("x-api-key")).toBe("new");
    expect(init?.redirect).toBe("error");
    return Response.json({ tweets: [{}], has_next_page: true, next_cursor: "x+y=" });
  });
  const client = createXClient({ BLIPBIRD_API_KEY: "new", TWITTERAPI_IO_KEY: "old" }, fetcher);
  expect(await client.searchPosts("AI", "Latest", "a+b=")).toMatchObject({ rawCount: 1, nextCursor: "x+y=" });
  await client.getThreadContext("123");
  await client.getTopReplies("123");
  expect(new URL(fetcher.mock.calls[0][0]).searchParams.get("cursor")).toBe("a+b=");
  expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/twitter/tweet/advanced_search", "/twitter/tweet/thread_context", "/twitter/tweet/replies/v2",
  ]);
});

it("never retries a discontinued endpoint with another host", async () => {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    expect(new URL(url).hostname).toBe("api.twitterapi.io");
    expect(new Headers(init?.headers).get("x-api-key")).toBe("old");
    return Response.json({ error: "service_discontinued" }, { status: 410 });
  });
  const client = createXClient({ TWITTERAPI_IO_KEY: "old", BLIPBIRD_API_KEY: " " }, fetcher);
  await expect(client.searchPosts("AI", "Top")).rejects.toMatchObject({ status: 410 });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(() => createXClient({})).toThrow(/BLIPBIRD_API_KEY/);
});

it("uses per-endpoint estimates for both full-page admission and returned records", () => {
  const meter = new Meter(0.005, BLIPBIRD_RATES);
  expect(meter.canAfford()).toBe(false);
  expect(meter.canAfford("thread")).toBe(true);
  meter.record(8, "thread");
  expect(meter.canAfford("replies")).toBe(true);
  meter.record(20, "replies");
  expect(meter.spent).toBeCloseTo(0.005, 8);
  expect(meter.canAfford("replies")).toBe(false);
  expect(requestCost(20, "search", BLIPBIRD_RATES)).toBeCloseTo(0.006, 8);
  expect(requestCost(0)).toBe(0.00015);
});

it("applies each successful page's minimum without inflating the post count", () => {
  expect(requestCost(0, "search", BLIPBIRD_RATES)).toBe(0.00030);
  expect(requestCost(0, "thread", BLIPBIRD_RATES)).toBe(0.00020);
  expect(requestCost(1, "thread", BLIPBIRD_RATES)).toBe(0.00025);
  expect(requestCost(0, "replies", BLIPBIRD_RATES)).toBe(0.00020);
  expect(requestCost(1, "replies", BLIPBIRD_RATES)).toBe(0.00020);
  expect(requestCost(2, "replies", BLIPBIRD_RATES)).toBeCloseTo(0.00030, 8);
  const meter = new Meter(0.0065, BLIPBIRD_RATES);
  meter.record(0, "search");
  expect(meter.canAfford("search")).toBe(true);
  meter.record(0, "search");
  expect(meter.canAfford("search")).toBe(false);
  expect(meter.spent).toBeCloseTo(0.00060, 8);
  expect(meter.posts).toBe(0);
  expect(meter.requests).toBe(2);
});
