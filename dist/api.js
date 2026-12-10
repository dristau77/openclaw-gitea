/** The only HTTP methods this plugin ever sends. There is deliberately no DELETE or PUT. */
const ALLOWED = new Set(["GET", "POST", "PATCH"]);
export class GiteaHttpError extends Error {
    status;
    constructor(status, method, apiPath, 
    /** The server's error text, as untrusted data. Empty or omitted for 5xx and
     *  when no body was read: it is kept short (120 characters) and always
     *  labelled, so it can't carry instructions into the agent's context. */
    serverSaid = "") {
        const hints = {
            401: "the token was rejected; rerun \"openclaw gitea setup\" with a valid token",
            403: "the token lacks permission for this (check its scopes, e.g. write:repository or write:user)",
            404: "check the owner/repo name, branch or path (gitea_list_repos lists repos)",
            409: "it conflicts with something that already exists",
            422: "Gitea rejected the request's contents",
        };
        const hint = hints[status] ? ` Hint: ${hints[status]}.` : "";
        const said = serverSaid && status < 500
            ? ` server said (untrusted): "${serverSaid.replace(/\s+/g, " ").trim().slice(0, 120)}"`
            : "";
        super(`Gitea returned HTTP ${status} for ${method} ${apiPath}.${said}${hint}`);
        this.status = status;
    }
}
/** Largest API reply (JSON) this plugin will read, in bytes. A Gitea reply is
 *  far smaller; the cap exists so a huge or endless reply can't fill memory. */
export const MAX_JSON_BYTES = 5_000_000;
/** Largest error body read, in bytes. Error texts are cut to 120 characters. */
export const MAX_ERROR_BYTES = 4_096;
/**
 * Read a response body with a hard cap, so the plugin never downloads more
 * than `maxBytes` — not even when the server sends a 5 MB file for a 200 KB
 * read, or lies about Content-Length. Counts bytes as fetch hands them back
 * (already decompressed). Stops at maxBytes + 1 byte to know whether there was
 * more, cancels the reader and releases it (also on timeout or abort).
 *
 * `rejectDeclaredOver` rejects a reply whose Content-Length is over the cap
 * without reading any of the body. It is used for JSON, where an oversized
 * reply is useless anyway. It is NOT used for text: a raw file over the cap
 * still yields its first maxBytes (cut, truncated: true), because Gitea's
 * raw endpoint always sends Content-Length and rejecting it would return an
 * empty file instead of the first maxBytes.
 */
export async function readCapped(res, maxBytes, opts = {}) {
    const declared = Number(res.headers.get("content-length") ?? "");
    if (opts.rejectDeclaredOver && Number.isFinite(declared) && declared > maxBytes) {
        await res.body?.cancel().catch(() => { });
        return { buf: Buffer.alloc(0), truncated: true, tooLarge: true };
    }
    const reader = res.body?.getReader();
    if (!reader) {
        const buf = Buffer.from(await res.arrayBuffer());
        return { buf, truncated: buf.length > maxBytes, tooLarge: false };
    }
    const chunks = [];
    let total = 0;
    let truncated = false;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            if (!value)
                continue;
            const buf = Buffer.from(value);
            if (total + buf.length > maxBytes) {
                // This chunk crosses the limit: keep only the part that fits, then stop.
                chunks.push(buf.subarray(0, Math.max(0, maxBytes - total)));
                truncated = true;
                break;
            }
            total += buf.length;
            chunks.push(buf);
        }
    }
    finally {
        await reader.cancel().catch(() => { });
        reader.releaseLock();
    }
    return { buf: Buffer.concat(chunks), truncated, tooLarge: false };
}
/**
 * A repo path, branch or ref as URL path segments. "." segments are dropped
 * and ".." is refused: encodeURIComponent leaves dots alone, and the URL parser would
 * collapse them, so "../../../../user" would turn a file read into a GET of
 * any API endpoint the token can reach.
 */
export function enc(p) {
    // Only "/" separates: a backslash is encoded (%5C), so it can't form a segment.
    const parts = String(p ?? "")
        .split("/")
        .filter((s) => s.length > 0 && s !== "."); // "./README.md" is just README.md
    if (parts.includes(".."))
        throw new Error(`Refused: "${String(p).slice(0, 80)}" contains a ".." path segment.`);
    return parts.map((s) => encodeURIComponent(s)).join("/");
}
/**
 * Last check on every request path: after the URL parser has resolved it, it
 * must still be the path that was built. Catches dot segments from any source,
 * including ones not built with enc().
 */
export function samePath(baseUrl, apiPath) {
    const raw = `${baseUrl}/api/v1${apiPath}`.split("?")[0].split("#")[0];
    let parsed;
    try {
        parsed = new URL(raw);
    }
    catch {
        return false;
    }
    const want = raw.replace(/^[a-z]+:\/\/[^/]+/i, "");
    return parsed.pathname === want;
}
/** A PR or issue number from tool parameters, as a positive integer, or an error. */
export function issueNumber(v) {
    const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
    if (!Number.isSafeInteger(n) || n < 1)
        throw new Error(`"${String(v).slice(0, 40)}" is not a PR or issue number.`);
    return n;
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
        if (!samePath(this.cfg.baseUrl, apiPath))
            throw new Error('Refused: the request path contains a "." or ".." segment.');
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
            let text = "";
            if (res.status < 500) {
                try {
                    const { buf } = await readCapped(res, MAX_ERROR_BYTES);
                    text = buf.toString("utf8");
                }
                catch {
                    /* keep whatever status text we have */
                }
            }
            else {
                // 5xx bodies are never read, but the connection is still released.
                await res.body?.cancel().catch(() => { });
            }
            // A whitespace-only body counts as no body: fall back to the status text.
            throw new GiteaHttpError(res.status, method, apiPath.split("?")[0], text.trim() ? text : res.statusText);
        }
        return res;
    }
    async get(apiPath) {
        const res = await this.send("GET", apiPath);
        return (await this.readJson(res));
    }
    async getText(apiPath, maxBytes = 200_000) {
        const res = await this.send("GET", apiPath, undefined, "*/*");
        const { buf, truncated } = await readCapped(res, maxBytes);
        return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated };
    }
    async post(apiPath, body) {
        const res = await this.send("POST", apiPath, body);
        return res.status === 204 ? null : (await this.readJson(res));
    }
    async patch(apiPath, body) {
        const res = await this.send("PATCH", apiPath, body);
        return res.status === 204 ? null : (await this.readJson(res));
    }
    /** Parse a JSON reply, refusing anything larger than MAX_JSON_BYTES before
     *  the rest of the body is downloaded. */
    async readJson(res) {
        const { buf, tooLarge, truncated } = await readCapped(res, MAX_JSON_BYTES, { rejectDeclaredOver: true });
        if (tooLarge || truncated) {
            await res.body?.cancel().catch(() => { });
            throw new Error(`Gitea's reply was larger than ${MAX_JSON_BYTES / 1_000_000} MB; nothing was read. Narrow the request (path, ref, limit).`);
        }
        return JSON.parse(buf.toString("utf8"));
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
