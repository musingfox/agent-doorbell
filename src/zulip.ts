export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Zulip = ReturnType<typeof createZulip>;

export class ZulipError extends Error {
  constructor(readonly status: number, readonly code: string, request: string) {
    super(`Zulip ${request} failed: ${status} ${code}`);
  }
}

export function createZulip({ site, email, key, fetch }: { site: string; email: string; key: string; fetch: Fetch }) {
  return async (method: "GET" | "POST", path: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<any> => {
    const form = new URLSearchParams(
      Object.entries(params).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]),
    );
    const url = `${site}/api/v1${path}`;
    const res = await fetch(method === "GET" ? `${url}?${form}` : url, {
      method,
      headers: { authorization: `Basic ${btoa(`${email}:${key}`)}` },
      ...(method === "POST" ? { body: form } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (body.result !== "success") throw new ZulipError(res.status, body.code ?? "", `${method} ${path}`);
    return body;
  };
}
