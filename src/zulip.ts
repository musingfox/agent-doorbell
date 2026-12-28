export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Zulip = ReturnType<typeof createZulip>;

/**
 * Fetches and reads the answer within `ms` of the start. Unlike AbortSignal.timeout, its timer ends with the request instead of outliving it.
 * A body that `read` leaves unread is cancelled, so that it does not hold the connection.
 */
export async function request<T>(fetch: Fetch, url: string, init: RequestInit, ms: number, read: (res: Response) => T | Promise<T>): Promise<T> {
  const controller = new AbortController();
  // The text workerd gives AbortSignal.timeout, so that logs read as before.
  const timer = setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    try {
      return await read(res);
    } finally {
      if (!res.bodyUsed) Promise.resolve().then(() => res.body?.cancel()).catch(() => {});
    }
  } finally {
    clearTimeout(timer);
  }
}

export class ZulipError extends Error {
  constructor(readonly status: number, code: string, request: string) {
    super(`Zulip ${request} failed: ${status} ${code}`);
  }
}

export function createZulip({ site, email, key, fetch }: { site: string; email: string; key: string; fetch: Fetch }) {
  return async (method: "GET" | "POST", path: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<any> => {
    const form = new URLSearchParams(
      Object.entries(params).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]),
    );
    const url = `${site}/api/v1${path}`;
    const init = {
      method,
      headers: { authorization: `Basic ${btoa(`${email}:${key}`)}` },
      ...(method === "POST" ? { body: form } : {}),
    };
    return request(fetch, method === "GET" ? `${url}?${form}` : url, init, timeoutMs, async (res) => {
      const body = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (body.result !== "success") throw new ZulipError(res.status, body.code ?? "", `${method} ${path}`);
      return body;
    });
  };
}
