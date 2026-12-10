import { execFile } from "node:child_process";
import { scanDiff, secretFileName } from "./guards.js";
/**
 * Secret checks on what git will actually store and send, not on how a repo
 * chooses to show its diffs. Binary files, `-diff` / `binary` attributes,
 * textconv and external diff drivers can't hide content from these checks:
 * - the staged (or pushed) blobs are read raw, byte for byte, and searched for
 *   known secrets such as the plugin's own token (UTF-8 and UTF-16);
 * - the credential patterns run over a diff made with --text and no diff
 *   drivers, so every added line is seen as text;
 * - compressed files (zip and its office formats, gzip, bzip2, xz, 7z, zstd,
 *   rar) are refused: their content can't be checked;
 * - limits on blob and total size fail closed: content too big to check is
 *   refused, never passed unchecked.
 */
/** Size limits for one check. Content past them is refused, not skipped. */
export const SCAN_LIMITS = { blobBytes: 10 * 1024 * 1024, totalBytes: 40 * 1024 * 1024, blobs: 5000 };
/** Magic bytes of compressed formats whose content can't be searched. */
const COMPRESSED = [
    ["zip archive (also docx/xlsx/pptx/jar)", [0x50, 0x4b, 0x03, 0x04]],
    ["empty zip archive", [0x50, 0x4b, 0x05, 0x06]],
    ["gzip file", [0x1f, 0x8b]],
    ["bzip2 file", [0x42, 0x5a, 0x68]],
    ["xz file", [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]],
    ["7z archive", [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]],
    ["zstd file", [0x28, 0xb5, 0x2f, 0xfd]],
    ["rar archive", [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]],
];
function compressedKind(buf) {
    for (const [name, magic] of COMPRESSED) {
        if (buf.length >= magic.length && magic.every((b, i) => buf[i] === b))
            return name;
    }
    return null;
}
/** Run git with optional stdin; stdout as raw bytes. No hooks, no pager, no colour. */
function gitRaw(args, cwd, input, maxBuffer = 4 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const child = execFile("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false", "--no-pager", ...args], { cwd, timeout: 120_000, maxBuffer, encoding: "buffer", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } }, (err, stdout, stderr) => {
            if (err) {
                const msg = (stderr?.toString() || err.message).trim().split("\n").slice(-4).join("\n");
                reject(new Error(`git ${args[0]} failed: ${msg}`));
            }
            else
                resolve(stdout);
        });
        if (input !== undefined)
            child.stdin?.end(input);
    });
}
/** Blobs added or changed in the index compared with HEAD (or with nothing, before the first commit). */
async function stagedBlobs(dir) {
    const raw = (await gitRaw(["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "--no-ext-diff", "--no-textconv", "--diff-filter=ACMT"], dir)).toString("utf8");
    const parts = raw.split("\0");
    const out = [];
    for (let i = 0; i + 1 < parts.length; i++) {
        const meta = parts[i];
        if (!meta.startsWith(":"))
            continue;
        const file = parts[++i];
        // ":<src mode> <dst mode> <src sha> <dst sha> <status>"
        const [, dstMode, , dstSha] = meta.slice(1).split(" ");
        if (dstMode === "160000")
            continue; // a submodule's commit id, not content
        if (dstSha && !/^0+$/.test(dstSha))
            out.push({ sha: dstSha, file });
    }
    return out;
}
/**
 * Blobs a push of HEAD would send: objects not reachable from any of origin's
 * branches. Blobs the server already has are left out, so content merged in
 * from the default branch isn't checked again.
 */
async function unpushedBlobs(dir) {
    // "<sha>" for commits, "<sha> <path>" for trees and blobs (path is where it
    // first appears in the unpushed commits; used in messages).
    const names = new Map();
    const listed = (await gitRaw(["rev-list", "--objects", "HEAD", "--not", "--remotes=origin"], dir, undefined, 64 * 1024 * 1024)).toString("utf8");
    for (const line of listed.split("\n")) {
        const sha = line.slice(0, 40);
        if (!/^[0-9a-f]{40}$/.test(sha) || names.has(sha))
            continue;
        names.set(sha, line.slice(41));
    }
    if (!names.size)
        return [];
    if (names.size > 200_000)
        throw new Error(`Refused: the push would send ${names.size} objects, too many to check for secrets.`);
    const types = (await gitRaw(["cat-file", "--batch-check=%(objectname) %(objecttype)"], dir, [...names.keys()].join("\n") + "\n", 64 * 1024 * 1024))
        .toString("utf8")
        .split("\n");
    return types
        .filter((l) => l.endsWith(" blob"))
        .map((l) => l.split(" ")[0])
        .map((sha) => ({ sha, file: names.get(sha) || sha.slice(0, 12) }));
}
/** Read blobs raw, enforcing the limits first. */
async function readBlobs(dir, blobs) {
    if (blobs.length > SCAN_LIMITS.blobs)
        throw new Error(`Refused: ${blobs.length} files are too many to check for secrets at once (limit ${SCAN_LIMITS.blobs}).`);
    const unique = [...new Set(blobs.map((b) => b.sha))];
    if (!unique.length)
        return new Map(); // e.g. a commit that only removes files
    const sizes = (await gitRaw(["cat-file", "--batch-check=%(objectname) %(objectsize)"], dir, unique.join("\n") + "\n")).toString("utf8").split("\n");
    let total = 0;
    for (const line of sizes) {
        const [sha, size] = line.split(" ");
        if (!sha)
            continue;
        const n = Number(size);
        if (!Number.isFinite(n))
            throw new Error(`Refused: couldn't read ${sha.slice(0, 12)} to check it for secrets.`);
        if (n > SCAN_LIMITS.blobBytes) {
            const name = blobs.find((b) => b.sha === sha)?.file ?? sha.slice(0, 12);
            throw new Error(`Refused: ${name} is ${(n / 1048576).toFixed(1)} MB, over the ${SCAN_LIMITS.blobBytes / 1048576} MB that can be checked for secrets.`);
        }
        total += n;
    }
    if (total > SCAN_LIMITS.totalBytes) {
        throw new Error(`Refused: ${(total / 1048576).toFixed(1)} MB of changes is over the ${SCAN_LIMITS.totalBytes / 1048576} MB that can be checked for secrets at once.`);
    }
    const out = await gitRaw(["cat-file", "--batch"], dir, unique.join("\n") + "\n", total + unique.length * 128 + 1024 * 1024);
    // Format: "<sha> <type> <size>\n<content>\n", repeated.
    const map = new Map();
    let pos = 0;
    while (pos < out.length) {
        const nl = out.indexOf(0x0a, pos);
        if (nl < 0)
            break;
        const [sha, type, size] = out.subarray(pos, nl).toString("utf8").split(" ");
        const n = Number(size);
        if (type !== "blob" || !Number.isFinite(n))
            throw new Error(`Refused: couldn't read ${String(sha).slice(0, 12)} to check it for secrets.`);
        map.set(sha, out.subarray(nl + 1, nl + 1 + n));
        pos = nl + 1 + n + 1;
    }
    for (const sha of unique)
        if (!map.has(sha))
            throw new Error(`Refused: couldn't read ${sha.slice(0, 12)} to check it for secrets.`);
    return map;
}
/** Exact known secrets and compressed content, in raw bytes. */
function scanBytes(blobs, content, knownSecrets) {
    const needles = knownSecrets
        .filter((s) => s && s.length >= 8)
        .flatMap((s) => [Buffer.from(s, "utf8"), Buffer.from(s, "utf16le")]);
    const out = [];
    for (const b of blobs) {
        const buf = content.get(b.sha);
        if (!buf)
            continue;
        if (needles.some((n) => buf.includes(n)))
            out.push({ file: b.file, reason: "contains the Gitea token" });
        const kind = compressedKind(buf);
        if (kind)
            out.push({ file: b.file, reason: `is a ${kind}, whose content can't be checked for secrets` });
    }
    return out;
}
function dedupe(findings) {
    const seen = new Set();
    return findings.filter((f) => {
        const k = `${f.file}\0${f.reason}`;
        if (seen.has(k))
            return false;
        seen.add(k);
        return true;
    });
}
/**
 * Check what is staged before a commit: file names, credential patterns on the
 * added lines (as text, whatever the repo's diff settings), and the raw
 * content of every staged blob. Throws when content can't be checked.
 */
export async function scanStaged(dir, files, knownSecrets) {
    const findings = [];
    for (const f of files) {
        const why = secretFileName(f);
        if (why)
            findings.push({ file: f, reason: why });
    }
    const blobs = await stagedBlobs(dir);
    const content = await readBlobs(dir, blobs);
    findings.push(...scanBytes(blobs, content, knownSecrets));
    const total = [...content.values()].reduce((n, b) => n + b.length, 0);
    const diff = (await gitRaw(["diff", "--cached", "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "-U0"], dir, undefined, total * 2 + 4 * 1024 * 1024)).toString("utf8");
    findings.push(...scanDiff(diff, knownSecrets));
    return dedupe(findings);
}
/**
 * Check what a push would send, including commits made outside the plugin:
 * file names and the raw bytes of every blob the server doesn't have yet
 * (known secrets, compressed content). Credential patterns run at commit
 * time, on added lines only, so a whole-file check here can't block edits to
 * files that already hold an example line.
 */
export async function scanUnpushed(dir, knownSecrets) {
    const blobs = await unpushedBlobs(dir);
    if (!blobs.length)
        return [];
    const findings = [];
    for (const b of blobs) {
        const why = secretFileName(b.file);
        if (why)
            findings.push({ file: b.file, reason: why });
    }
    const content = await readBlobs(dir, blobs);
    findings.push(...scanBytes(blobs, content, knownSecrets));
    return dedupe(findings);
}
