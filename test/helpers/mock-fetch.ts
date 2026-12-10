import { vi } from "vitest";

export type Route = string | Buffer | (() => Response) | { status: number };

/**
 * Replace global fetch with a router over exact URLs. Any request to an
 * unknown URL fails the test, so nothing can reach the real network.
 */
export function mockFetch(routes: Record<string, Route>) {
  const calls: string[] = [];
  const fn = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    const route = routes[url];
    if (route === undefined) throw new Error(`Unexpected network request in test: ${url}`);
    if (typeof route === "function") return route();
    if (typeof route === "string") return new Response(route, { status: 200 });
    if (Buffer.isBuffer(route)) {
      return new Response(new Uint8Array(route), {
        status: 200,
        headers: { "content-length": String(route.length) },
      });
    }
    return new Response("error", { status: route.status });
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls };
}
