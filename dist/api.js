/** The only HTTP methods this plugin ever sends. There is deliberately no DELETE or PUT. */
const ALLOWED = new Set(["GET", "POST", "PATCH"]);
export class GiteaHttpError extends Error {
    status;
    constructor(status, method, apiPath, detail) {
        const hints = {
            401: "the token was rejected; rerun \"openclaw gitea setup\" with a valid token",
            403: "the token lacks permission for this (check its scopes, e.g. write:repository or write:user)",
            404: "check the owner/repo name, branch or path (gitea_list_repos lists repos)",
            409: "it conflicts with something that already exists",
            422: "Gitea rejected the request's contents",
        };
        const hint = hints[status] ? ` Hint: ${hints[status]}.` : "";
        super(`Gitea returned HTTP ${status} for ${method} ${apiPath}: ${detail}${hint}`);
        this.status = status;
    }
}
export function enc(p) {
    return p
        .split("/")
        .filter((s) => s.length > 0)
        .map((s) => encodeURIComponent(s))
        .join("/");
}
export class GiteaApi {
    cfg;
    token;
    fetchImpl;
    timeoutMs;
    constructor(cfg, token, fetchImpl = fetch, timeoutMs = 30_000) {
        this.cfg = cfg;
        this.token = token;
        this.fetchImpl = fetchImpl;
        this.timeoutMs = timeoutMs;
    }
    async send(method, apiPath, body, accept = "application/json") {
        if (!ALLOWED.has(method))
            throw new Error(`Refused: ${method} requests are not allowed by this plugin.`);
        if (/\/merge(\/|\?|$)/.test(apiPath))
            throw new Error("Refused: this plugin never merges pull requests.");
        const url = `${this.cfg.baseUrl}/api/v1${apiPath}`;
        let res;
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
        }
        catch (e) {
            throw new Error(`Couldn't reach Gitea at ${this.cfg.baseUrl} (${e.message}). Check the URL and network.`);
        }
        if (!res.ok) {
            const text = (await res.text().catch(() => "")).slice(0, 300).replace(/\s+/g, " ");
            throw new GiteaHttpError(res.status, method, apiPath.split("?")[0], text || res.statusText);
        }
        return res;
    }
    async get(apiPath) {
        const res = await this.send("GET", apiPath);
        return (await res.json());
    }
    async getText(apiPath, maxBytes = 200_000) {
        const res = await this.send("GET", apiPath, undefined, "*/*");
        const buf = Buffer.from(await res.arrayBuffer());
        const truncated = buf.length > maxBytes;
        return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated };
    }
    async post(apiPath, body) {
        const res = await this.send("POST", apiPath, body);
        return res.status === 204 ? null : (await res.json());
    }
    async patch(apiPath, body) {
        const res = await this.send("PATCH", apiPath, body);
        return res.status === 204 ? null : (await res.json());
    }
    /** Server version; no token needed but harmless to send. */
    async version() {
        const v = await this.get("/version");
        return v.version;
    }
    async repo(full) {
        return this.get(`/repos/${full}`);
    }
    /** All repos the token can see (paged). */
    async allRepos(query = "") {
        const out = [];
        for (let page = 1; page <= 20; page++) {
            const q = query ? `&q=${encodeURIComponent(query)}` : "";
            const res = await this.get(`/repos/search?limit=50&page=${page}${q}`);
            out.push(...(res.data ?? []));
            if (!res.data || res.data.length < 50)
                break;
        }
        return out;
    }
}
