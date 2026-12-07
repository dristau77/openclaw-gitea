import type { GiteaConfig } from "./config.js";

export type FetchLike = typeof fetch;

/** The only HTTP methods this plugin ever sends. There is deliberately no DELETE or PUT. */
const ALLOWED = new Set(["GET", "POST", "PATCH"]);

export class GiteaHttpError extends Error {
  constructor(
    public status: number,
    method: string,
    apiPath: string,
    detail: string,
  ) {
    const hints: Record<number, string> = {
      401: "the token was rejected; rerun \"openclaw gitea setup\" with a valid token",
      403: "the token lacks permission for this (check its scopes, e.g. write:repository or write:user)",
      404: "check the owner/repo name, branch or path (gitea_list_repos lists repos)",
      409: "it conflicts with something that already exists",
      422: "Gitea rejected the request's contents",
    };
    const hint = hints[status] ? ` Hint: ${hints[status]}.` : "";
    super(`Gitea returned HTTP ${status} for ${method} ${apiPath}: ${detail}${hint}`);
  }
}

export function enc(p: string): string {
  return p
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => encodeURIComponent(s))
    .join("/");
}

export class GiteaApi {
  constructor(
    private cfg: Pick<GiteaConfig, "baseUrl">,
    private token: string,
    private fetchImpl: FetchLike = fetch,
    private timeoutMs = 30_000,
  ) {}

  private async send(method: string, apiPath: string, body?: unknown, accept = "application/json"): Promise<Response> {
    if (!ALLOWED.has(method)) throw new Error(`Refused: ${method} requests are not allowed by this plugin.`);
    if (/\/merge(\/|\?|$)/.test(apiPath)) throw new Error("Refused: this plugin never merges pull requests.");
    const url = `${this.cfg.baseUrl}/api/v1${apiPath}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `token ${this.token}`,
          Accept: accept,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new Error(`Couldn't reach Gitea at ${this.cfg.baseUrl} (${(e as Error).message}). Check the URL and network.`);
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 300).replace(/\s+/g, " ");
      throw new GiteaHttpError(res.status, method, apiPath.split("?")[0], text || res.statusText);
    }
    return res;
  }

  async get<T = any>(apiPath: string): Promise<T> {
    const res = await this.send("GET", apiPath);
    return (await res.json()) as T;
  }

  async getText(apiPath: string, maxBytes = 200_000): Promise<{ text: string; truncated: boolean }> {
    const res = await this.send("GET", apiPath, undefined, "*/*");
    const buf = Buffer.from(await res.arrayBuffer());
    const truncated = buf.length > maxBytes;
    return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated };
  }

  async post<T = any>(apiPath: string, body: unknown): Promise<T> {
    const res = await this.send("POST", apiPath, body);
    return res.status === 204 ? (null as T) : ((await res.json()) as T);
  }

  async patch<T = any>(apiPath: string, body: unknown): Promise<T> {
    const res = await this.send("PATCH", apiPath, body);
    return res.status === 204 ? (null as T) : ((await res.json()) as T);
  }

  /** Server version; no token needed but harmless to send. */
  async version(): Promise<string> {
    const v = await this.get<{ version: string }>("/version");
    return v.version;
  }

  async repo(full: string): Promise<{ default_branch: string; html_url: string; private: boolean; full_name: string }> {
    return this.get(`/repos/${full}`);
  }

  /** All repos the token can see (paged). */
  async allRepos(query = ""): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; page <= 20; page++) {
      const q = query ? `&q=${encodeURIComponent(query)}` : "";
      const res = await this.get<{ data: any[] }>(`/repos/search?limit=50&page=${page}${q}`);
      out.push(...(res.data ?? []));
      if (!res.data || res.data.length < 50) break;
    }
    return out;
  }
}
