import * as os from "node:os";
import * as path from "node:path";
const TEMP_ROOTS = ["/tmp", "/var/tmp", "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/shm", "/proc/self", "/run/user"];
function short(s, n = 120) {
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}
/** Split a shell command into segments of words. Quotes are removed; operators split segments. */
export function shellSegments(cmd) {
    const segs = [];
    let words = [];
    let cur = "";
    let has = false;
    let q = null;
    const pushWord = () => {
        if (has)
            words.push({ t: cur });
        cur = "";
        has = false;
    };
    const endSeg = () => {
        pushWord();
        if (words.length)
            segs.push(words.map((w) => w.t));
        words = [];
    };
    for (let i = 0; i < cmd.length; i++) {
        const c = cmd[i];
        if (q) {
            if (c === q)
                q = null;
            else if (c === "\\" && q === '"' && i + 1 < cmd.length && '"\\$`'.includes(cmd[i + 1]))
                cur += cmd[++i];
            else
                cur += c;
            continue;
        }
        if (c === "'" || c === '"') {
            q = c;
            has = true;
            continue;
        }
        if (c === "\\" && i + 1 < cmd.length) {
            if (cmd[i + 1] === "\n") {
                i++;
                continue;
            }
            cur += cmd[++i];
            has = true;
            continue;
        }
        if (c === "#" && !has) {
            while (i < cmd.length && cmd[i] !== "\n")
                i++;
            endSeg();
            continue;
        }
        if (c === "\n" || c === ";") {
            endSeg();
            continue;
        }
        if (c === "&" || c === "|") {
            if (c === "&" && cmd[i + 1] === ">") {
                pushWord();
                const two = cmd[i + 2] === ">";
                words.push({ t: two ? "&>>" : "&>", op: true });
                i += two ? 2 : 1;
                continue;
            }
            if (c === "|" && cmd[i + 1] === "&")
                i++;
            else if (cmd[i + 1] === c)
                i++;
            endSeg();
            continue;
        }
        if (c === ">" || c === "<") {
            // n> n>> > >> < <<
            let prefix = "";
            if (has && /^\d$/.test(cur)) {
                prefix = cur;
                cur = "";
                has = false;
            }
            else
                pushWord();
            let op = prefix + c;
            if (cmd[i + 1] === c) {
                op += c;
                i++;
            }
            if (cmd[i + 1] === "&") {
                // 2>&1: a descriptor, not a file
                op += "&";
                i++;
            }
            words.push({ t: op, op: true });
            continue;
        }
        if (c === " " || c === "\t" || c === "\r") {
            pushWord();
            continue;
        }
        cur += c;
        has = true;
    }
    endSeg();
    return segs;
}
/** Write targets of > and >> in a segment, and the segment without redirections. */
function splitRedirects(words) {
    const args = [];
    const writes = [];
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (/^(\d?>>?|&>>?|\d?>>?&|<<?)$/.test(w)) {
            const target = words[i + 1];
            i++;
            if (target === undefined)
                continue;
            if (w.endsWith("&"))
                continue; // 2>&1
            if (w.startsWith("<"))
                continue; // input
            if (/^2/.test(w))
                continue; // stderr to a log: not a change worth recording
            writes.push(target);
            continue;
        }
        args.push(w);
    }
    return { args, writes };
}
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Drop sudo, env, nohup, timeout... and report whether the command runs elevated. */
function unwrap(args) {
    let a = [...args];
    let elevated = false;
    for (let guard = 0; guard < 10 && a.length; guard++) {
        while (a.length && ENV_ASSIGN.test(a[0]))
            a.shift();
        const c = path.basename(a[0] ?? "");
        if (c === "sudo" || c === "doas") {
            elevated = true;
            a.shift();
            while (a.length && a[0].startsWith("-")) {
                const f = a.shift();
                if (/^-[ugpChrT]$/.test(f) || f === "--user" || f === "--group")
                    a.shift();
            }
            continue;
        }
        if (c === "env") {
            a.shift();
            while (a.length && (a[0].startsWith("-") || ENV_ASSIGN.test(a[0])))
                a.shift();
            continue;
        }
        if (c === "nohup" || c === "time" || c === "command" || c === "exec" || c === "builtin" || c === "stdbuf" || c === "unbuffer") {
            a.shift();
            while (a.length && a[0].startsWith("-"))
                a.shift();
            continue;
        }
        if (c === "nice" || c === "ionice" || c === "chrt" || c === "taskset") {
            a.shift();
            while (a.length && a[0].startsWith("-")) {
                const f = a.shift();
                if (/^-[ncpt]$/.test(f))
                    a.shift();
            }
            if (c === "taskset" && a.length)
                a.shift();
            continue;
        }
        if (c === "timeout") {
            a.shift();
            while (a.length && a[0].startsWith("-")) {
                const f = a.shift();
                if (f === "-s" || f === "-k" || f === "--signal" || f === "--kill-after")
                    a.shift();
            }
            a.shift(); // duration
            continue;
        }
        if (c === "xargs") {
            a.shift();
            while (a.length && a[0].startsWith("-")) {
                const f = a.shift();
                if (/^-[IdEaLnPs]$/.test(f))
                    a.shift();
            }
            continue;
        }
        break;
    }
    return { args: a, elevated };
}
function nonOptions(args) {
    return args.filter((x) => !x.startsWith("-"));
}
const DRY_RUN = /^(--dry-run(=.*)?|--dryrun|--simulate|--noop|--check|--what-if|--plan-only|--syntax-check|--list-hosts|--list-tasks|--list-tags)$/;
// ---------------------------------------------------------------- paths
function expandTilde(p, remote) {
    if (remote)
        return p;
    if (p === "~")
        return os.homedir();
    if (p.startsWith("~/"))
        return path.join(os.homedir(), p.slice(2));
    return p;
}
function under(root, p) {
    const r = path.posix.normalize(root.replace(/\\/g, "/")).replace(/\/+$/, "");
    const x = path.posix.normalize(p.replace(/\\/g, "/"));
    return x === r || x.startsWith(`${r}/`);
}
/** Is writing `p` a change to a managed system? Remote paths and absolute paths outside scratch are. */
function isSystemPath(p, ctx, remote) {
    if (!p || p.startsWith("&"))
        return false;
    const e = expandTilde(p, remote);
    if (TEMP_ROOTS.some((r) => under(r, e)))
        return false;
    if (remote)
        return true; // anything else on another machine
    if (!e.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(e))
        return false; // relative: the agent's working folder
    return !ctx.safeRoots.some((r) => r && under(expandTilde(r, false), e));
}
/** host:path (scp/rsync) → host, or "" */
function remoteHostOf(arg) {
    const m = arg.match(/^(?:[^@\s/:]+@)?([A-Za-z0-9._-]+):(?!\/\/)/);
    return m && !/^[A-Za-z]$/.test(m[1]) ? m[1] : "";
}
// ---------------------------------------------------------------- HTTP
const QUERY_PATH = /(\/_?search\b|\/query\b|\/query_range\b|\/api\/v1\/(query|series|labels)|\/api\/v2\/query|\/api\/ds\/query|\/graphql\b|\/_count\b|\/_msearch\b|\/loki\/api\/v1\/(query|query_range)|\/api\/v1\/read)/i;
/** The thing a URL changes: a Proxmox guest or node from its API path, else the host name. */
export function thingOfUrl(url, method) {
    let u;
    try {
        u = new URL(url);
    }
    catch {
        return "";
    }
    const m = u.pathname.match(/\/nodes\/([^/]+)(?:\/(qemu|lxc)(?:\/(\d+)(\/[^?]*)?)?)?/);
    if (m) {
        const [, node, kind, vmid, rest = ""] = m;
        if (!vmid)
            return node; // create a guest, or a node-level call
        const hostLevel = method === "DELETE" && !rest ? true : /^\/(resize|migrate|move_disk|move_volume|clone|template)\b/.test(rest);
        return hostLevel ? node : `${kind === "lxc" ? "ct" : "vm"}-${vmid}`;
    }
    const h = u.hostname.toLowerCase();
    return h.includes("$") ? "" : h; // an unexpanded $VARIABLE: the caller falls back
}
function classifyHttp(method, url, body, fallback) {
    const m = method.toUpperCase();
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(m))
        return null;
    let p = "";
    try {
        p = new URL(url).pathname;
    }
    catch {
        /* not a URL */
    }
    if (m === "POST" && QUERY_PATH.test(p) && !/\bmutation\b/.test(body))
        return null;
    return { verdict: "change", thing: thingOfUrl(url, m) || fallback, command: `${m} ${short(url, 100)}`, why: `HTTP ${m}` };
}
function curlLike(cmd, args, fallback) {
    let method = "";
    let url = "";
    let body = "";
    let hasData = false;
    let get = false;
    for (let i = 1; i < args.length; i++) {
        const a = args[i];
        const next = () => args[++i] ?? "";
        if (cmd === "curl") {
            if (a === "-X" || a === "--request")
                method = next();
            else if (/^-X[A-Za-z]+$/.test(a))
                method = a.slice(2);
            else if (/^--request=/.test(a))
                method = a.split("=")[1];
            else if (/^(-d|--data|--data-raw|--data-binary|--data-urlencode|--data-ascii|--json|-F|--form|--form-string)$/.test(a)) {
                hasData = true;
                body += ` ${next()}`;
            }
            else if (/^-d.|^--(data|data-raw|data-binary|data-urlencode|json)=/.test(a)) {
                hasData = true;
                body += ` ${a}`;
            }
            else if (/^(-T|--upload-file)$/.test(a)) {
                hasData = true;
                method = method || "PUT";
                next();
            }
            else if (a === "-G" || a === "--get")
                get = true;
            else if (a === "-I" || a === "--head")
                method = "HEAD";
            else if (a === "--url")
                url = next();
            else if (/^(-H|--header|-o|--output|-u|--user|-A|--user-agent|-e|--referer|-b|--cookie|-c|--cookie-jar|--cacert|--cert|--key|-w|--write-out|--connect-timeout|-m|--max-time|--retry|--resolve|-x|--proxy)$/.test(a))
                next();
            else if (!a.startsWith("-") && !url)
                url = a;
        }
        else if (cmd === "wget") {
            if (/^--post-(data|file)(=|$)/.test(a)) {
                hasData = true;
                if (!a.includes("="))
                    next();
            }
            else if (/^--method=/.test(a))
                method = a.split("=")[1];
            else if (a === "--method")
                method = next();
            else if (/^(-O|-o|-P|--header|--user|--password|-U)$/.test(a))
                next();
            else if (!a.startsWith("-") && !url)
                url = a;
        }
        else {
            // httpie: http [METHOD] URL [items]
            if (!a.startsWith("-") && !url && /^[A-Z]+$/.test(a))
                method = a;
            else if (!a.startsWith("-") && !url)
                url = /^https?:\/\//.test(a) ? a : `http://${a}`;
            else if (url && /[^=]=|:=/.test(a))
                hasData = true;
        }
    }
    if (!url)
        return null;
    if (!/^https?:\/\//i.test(url))
        url = `http://${url}`;
    if (!method)
        method = hasData && !get ? "POST" : "GET";
    return classifyHttp(method, url, body, fallback);
}
const SUB = (args) => nonOptions(args.slice(1));
function verb(args, re) {
    for (const a of args.slice(1)) {
        if (a.startsWith("-"))
            continue;
        return re.test(a) ? a : null;
    }
    return null;
}
const ACTION_SCRIPT = /(deploy|install|setup|provision|migrat|upgrade|update|apply|restart|rollout|release|bootstrap|configure|enable|disable|remove|delete|destroy|reset|restore|push)/i;
const INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "python", "python3", "node", "perl", "ruby", "php", "pwsh"]);
function rules(cmd, args, elevated, here) {
    const sub = SUB(args);
    const s0 = sub[0] ?? "";
    const has = (re) => args.slice(1).some((a) => re.test(a));
    const change = (why, thing) => ({ v: "change", why, thing });
    const look = { v: "look" };
    switch (cmd) {
        // remote and nested commands
        case "ssh": {
            let i = 1;
            for (; i < args.length; i++) {
                const a = args[i];
                if (!a.startsWith("-"))
                    break;
                if (/^-[iplJFEcmbLRDWOSQoBw]$/.test(a))
                    i++;
            }
            const host = (args[i] ?? "").replace(/^[^@]+@/, "");
            const rest = args.slice(i + 1).join(" ");
            if (!host || !rest.trim())
                return look; // an interactive login: nothing to classify
            return { v: "look", inner: { command: rest, thing: host, remote: true } };
        }
        case "bash":
        case "sh":
        case "zsh":
        case "dash": {
            const c = args.indexOf("-c");
            if (c > 0 && args[c + 1])
                return { v: "look", inner: { command: args[c + 1], thing: here, remote: false } };
            break;
        }
        case "pct":
        case "qm": {
            const isGuestExec = (cmd === "pct" && s0 === "exec") || (cmd === "qm" && s0 === "guest" && sub[1] === "exec");
            const id = cmd === "pct" ? sub[1] : sub[0] === "guest" ? sub[2] : sub[1];
            const guest = id && /^\d+$/.test(id) ? `${cmd === "pct" ? "ct" : "vm"}-${id}` : "";
            if (isGuestExec) {
                const dd = args.indexOf("--");
                const rest = dd > 0 ? args.slice(dd + 1).join(" ") : "";
                return rest ? { v: "look", inner: { command: rest, thing: guest || here, remote: true } } : look;
            }
            if (/^(create|destroy|migrate|resize|clone|restore|importdisk|importovf|move-disk|move_disk|move-volume|move_volume|template|remote-migrate)$/.test(s0)) {
                return change(`${cmd} ${s0}${guest ? ` ${id}` : ""}`, here);
            }
            if (/^(set|start|stop|shutdown|reboot|reset|suspend|resume|snapshot|rollback|delsnapshot|unlock|mount|unmount|push|cloudinit|disk|rescan|enter)$/.test(s0)) {
                if (s0 === "cloudinit" && sub[1] === "dump")
                    return look;
                if (s0 === "disk" && sub[1] === "import")
                    return change(`${cmd} disk import`, here);
                return change(`${cmd} ${s0}${guest ? ` ${id}` : ""}`, guest || here);
            }
            return look;
        }
        case "pvesh": {
            if (/^(create|set|delete)$/.test(s0)) {
                const method = s0 === "create" ? "POST" : s0 === "set" ? "PUT" : "DELETE";
                return change(`pvesh ${s0} ${sub[1] ?? ""}`.trim(), thingOfUrl(`http://x/api2/json${sub[1] ?? ""}`, method) || here);
            }
            return look;
        }
        case "pvesm":
            return /^(add|remove|set|alloc|free|import|prune-backups)$/.test(s0) ? change(`pvesm ${s0}`) : look;
        case "pveum":
            return sub.some((x) => /^(add|modify|delete|set|change|passwd)$/.test(x)) ? change(`pveum ${sub.slice(0, 2).join(" ")}`) : look;
        case "pvecm":
            return /^(add|delnode|expected|updatecerts|create)$/.test(s0) ? change(`pvecm ${s0}`) : look;
        case "vzdump":
            return has(DRY_RUN) ? look : change("vzdump (backup written)");
        case "docker":
        case "podman":
        case "nerdctl": {
            if (s0 === "exec") {
                let i = args.indexOf("exec") + 1;
                for (; i < args.length && args[i].startsWith("-"); i++)
                    if (/^-(u|w|e|-user|-workdir|-env)$/.test(args[i]))
                        i++;
                const ctr = args[i];
                const rest = args.slice(i + 1).join(" ");
                return ctr && rest ? { v: "look", inner: { command: rest, thing: ctr, remote: true } } : look;
            }
            if (s0 === "compose")
                return compose(sub.slice(1), `${cmd} compose`);
            if (/^(run|create|start|stop|restart|kill|rm|rmi|pull|push|build|tag|commit|update|rename|pause|unpause|load|import|cp)$/.test(s0))
                return change(`${cmd} ${s0}`);
            if (/^(network|volume|image|container|system|builder|plugin|swarm|service|stack|secret|config|node|context)$/.test(s0)) {
                return /^(create|rm|remove|prune|connect|disconnect|update|scale|deploy|push|pull|build|load|import|install|enable|disable|upgrade|init|join|leave|promote|demote|use|kill|start|stop|restart)$/.test(sub[1] ?? "")
                    ? change(`${cmd} ${s0} ${sub[1]}`)
                    : look;
            }
            return look;
        }
        case "docker-compose":
        case "podman-compose":
            return compose(sub, cmd);
        case "kubectl":
        case "oc":
        case "k3s":
        case "microk8s": {
            let a = args;
            if ((cmd === "k3s" || cmd === "microk8s") && sub[0] === "kubectl")
                a = args.slice(args.indexOf("kubectl"));
            else if (cmd === "k3s" || cmd === "microk8s")
                return /^(server|agent|etcd-snapshot|certificate|token|secrets-encrypt|enable|disable|start|stop|refresh-certs)$/.test(s0) ? change(`${cmd} ${s0}`) : look;
            const ctxIdx = a.findIndex((x) => x === "--context" || x.startsWith("--context="));
            const kctx = ctxIdx >= 0 ? (a[ctxIdx].includes("=") ? a[ctxIdx].split("=")[1] : a[ctxIdx + 1]) : "";
            const k = nonOptionsSkippingValues(a.slice(1), /^(-n|--namespace|--context|--kubeconfig|-l|--selector|-o|--output|-f|--filename|-c|--container|--type|-p|--patch)$/);
            const v0 = k[0] ?? "";
            if (has(DRY_RUN) || /^--dry-run=(client|server)$/.test(a.find((x) => x.startsWith("--dry-run")) ?? ""))
                return look;
            const thing = kctx || "kubernetes";
            if (/^(apply|create|delete|patch|edit|replace|scale|drain|cordon|uncordon|label|annotate|taint|set|expose|run|autoscale|cp)$/.test(v0))
                return change(`kubectl ${v0}`, thing);
            if (v0 === "rollout" && /^(restart|undo|pause|resume)$/.test(k[1] ?? ""))
                return change(`kubectl rollout ${k[1]}`, thing);
            if (v0 === "exec")
                return { v: "unsure", why: "kubectl exec", thing };
            return look;
        }
        case "helm":
            if (has(DRY_RUN))
                return look;
            return /^(install|upgrade|uninstall|delete|rollback)$/.test(s0) ? change(`helm ${s0}`, "kubernetes") : look;
        case "terraform":
        case "tofu":
            if (/^(apply|destroy|import|taint|untaint)$/.test(s0))
                return change(`${cmd} ${s0}`, cmd);
            if (s0 === "state" && /^(rm|mv|push|replace-provider)$/.test(sub[1] ?? ""))
                return change(`${cmd} state ${sub[1]}`, cmd);
            if (s0 === "workspace" && /^(new|delete)$/.test(sub[1] ?? ""))
                return change(`${cmd} workspace ${sub[1]}`, cmd);
            return look;
        case "ansible-playbook": {
            if (has(DRY_RUN) || has(/^-C$/))
                return look;
            const li = args.findIndex((x) => x === "-l" || x === "--limit" || x.startsWith("--limit="));
            const limit = li >= 0 ? (args[li].includes("=") ? args[li].split("=")[1] : args[li + 1]) : "";
            const book = nonOptionsSkippingValues(args.slice(1), /^(-i|--inventory|-l|--limit|-e|--extra-vars|-t|--tags|--skip-tags|-u|--user|-f|--forks|--vault-password-file|-k|-K)$/)[0] ?? "";
            return change(`ansible-playbook ${path.basename(book)}`, limit || `hosts in ${path.basename(book) || "the playbook"}`);
        }
        case "ansible": {
            if (has(DRY_RUN) || has(/^-C$/))
                return look;
            const hosts = nonOptionsSkippingValues(args.slice(1), /^(-i|--inventory|-m|--module-name|-a|--args|-e|--extra-vars|-u|--user|-f|--forks|-l|--limit)$/)[0] ?? "";
            const mi = args.findIndex((x) => x === "-m" || x === "--module-name");
            const mod = mi >= 0 ? (args[mi + 1] ?? "") : "command";
            if (/(^|\.)(ping|setup|gather_facts|stat|slurp|debug|fetch|find|package_facts|service_facts)$/.test(mod))
                return look;
            if (/(^|\.)(command|shell|raw|script)$/.test(mod))
                return { v: "unsure", why: `ansible -m ${mod}`, thing: hosts };
            return change(`ansible -m ${mod}`, hosts);
        }
        // packages
        case "apt":
        case "apt-get":
        case "aptitude":
            if (has(/^(-s|--simulate|--just-print|--dry-run|--no-act|--recon)$/))
                return look;
            return /^(install|remove|purge|upgrade|full-upgrade|dist-upgrade|autoremove|autopurge|reinstall|build-dep|markauto|hold|unhold)$/.test(s0) ? change(`${cmd} ${s0}`) : look;
        case "apt-mark":
            return /^(hold|unhold|auto|manual)$/.test(s0) ? change(`apt-mark ${s0}`) : look;
        case "add-apt-repository":
            return change("add-apt-repository");
        case "dpkg":
            return has(/^(-i|--install|-r|--remove|-P|--purge|--configure|--unpack|--set-selections)$/) ? change("dpkg") : look;
        case "dpkg-reconfigure":
            return change("dpkg-reconfigure");
        case "dnf":
        case "yum":
        case "microdnf":
            if (has(/^(--assumeno)$/))
                return look;
            return /^(install|remove|erase|upgrade|update|downgrade|reinstall|autoremove|groupinstall|groupremove|swap|distro-sync|module)$/.test(s0) ? change(`${cmd} ${s0}`) : look;
        case "apk":
            return has(/^(-s|--simulate)$/) ? look : /^(add|del|upgrade|fix)$/.test(s0) ? change(`apk ${s0}`) : look;
        case "pacman":
            return has(/^-(S[^si]*|R\w*|U\w*|Syu|Su)$/) && !has(/^-(Ss|Si|Sl|Sg|Q\w*)$/) ? change("pacman") : look;
        case "zypper":
            return /^(in|install|rm|remove|up|update|dup|dist-upgrade|patch|ar|addrepo|rr|removerepo)$/.test(s0) ? change(`zypper ${s0}`) : look;
        case "snap":
            return /^(install|remove|refresh|revert|set|unset|connect|disconnect|enable|disable|start|stop|restart)$/.test(s0) ? change(`snap ${s0}`) : look;
        case "flatpak":
            return /^(install|uninstall|update|remote-add|remote-delete)$/.test(s0) ? change(`flatpak ${s0}`) : look;
        case "pip":
        case "pip3":
        case "pipx":
        case "gem":
            if (!/^(install|uninstall)$/.test(s0))
                return look;
            return elevated || has(/^(--system|--break-system-packages|--global)$/) || cmd === "pipx" ? change(`${cmd} ${s0}`) : look;
        case "npm":
        case "pnpm":
        case "yarn":
            return /^(install|i|add|uninstall|remove|rm|un|update|up)$/.test(s0) && has(/^(-g|--global)$/) ? change(`${cmd} ${s0} -g`) : s0 === "global" ? change(`${cmd} global`) : look;
        // services and power
        case "systemctl": {
            const v = verb(args, /^(start|stop|restart|reload|try-restart|reload-or-restart|try-reload-or-restart|enable|disable|reenable|mask|unmask|daemon-reload|daemon-reexec|edit|set-property|isolate|kill|set-default|link|preset|revert|reboot|poweroff|halt|suspend|hibernate|rescue|emergency|default)$/);
            return v ? change(`systemctl ${v}${sub[1] ? ` ${sub[1]}` : ""}`) : look;
        }
        case "service":
            return /^(start|stop|restart|reload|force-reload|try-restart)$/.test(sub[1] ?? "") ? change(`service ${sub[0]} ${sub[1]}`) : look;
        case "rc-service":
            return /^(start|stop|restart|reload|zap)$/.test(sub[1] ?? "") ? change(`rc-service ${sub[0]} ${sub[1]}`) : look;
        case "rc-update":
            return /^(add|del|delete)$/.test(s0) ? change(`rc-update ${s0}`) : look;
        case "reboot":
        case "poweroff":
        case "halt":
            return change(cmd);
        case "shutdown":
            return has(/^-c$/) ? look : change("shutdown");
        case "init":
        case "telinit":
            return /^[0-6sS]$/.test(s0) ? change(`${cmd} ${s0}`) : look;
        // storage
        case "zfs":
            return /^(create|destroy|snapshot|snap|rollback|rename|clone|promote|set|inherit|receive|recv|mount|unmount|umount|load-key|unload-key|change-key|allow|unallow|share|unshare|hold|release|bookmark)$/.test(s0) ? change(`zfs ${s0}`) : look;
        case "zpool":
            return /^(create|destroy|add|remove|attach|detach|replace|set|import|export|scrub|trim|clear|online|offline|split|upgrade|labelclear|resilver|reopen|reguid)$/.test(s0) ? change(`zpool ${s0}`) : look;
        case "mount":
            return sub.length ? change("mount") : look;
        case "umount":
        case "swapon":
        case "swapoff":
        case "mkswap":
        case "resize2fs":
        case "xfs_growfs":
        case "growpart":
        case "wipefs":
        case "e2label":
        case "tune2fs":
            return cmd === "wipefs" && !has(/^(-a|--all|-o|--offset)$/) ? look : cmd === "swapon" && (has(/^(-s|--show|--summary)$/) || !sub.length) ? look : change(cmd);
        case "fdisk":
        case "sfdisk":
        case "gdisk":
            return has(/^(-l|--list|-d|--dump)$/) ? look : change(cmd);
        case "parted":
            return sub.length && !sub.every((x) => /^(print|unit|list|\/dev\/\S+|-l)$/.test(x)) ? change("parted") : look;
        case "sgdisk":
            return has(/^(-p|--print|-v|--verify|-i|--info)$/) && !has(/^(-n|-d|-Z|-z|-o|-t|-c|--new|--delete|--zap|--zap-all|--clear|--typecode|--change-name)$/) ? look : change("sgdisk");
        case "cryptsetup":
            return /^(status|isLuks|luksDump|benchmark)$/.test(s0) ? look : change(`cryptsetup ${s0}`);
        case "dd": {
            const of = args.find((x) => x.startsWith("of="));
            return of ? { v: "look", targets: [of.slice(3)] } : look;
        }
        // accounts and permissions
        case "useradd":
        case "userdel":
        case "usermod":
        case "groupadd":
        case "groupdel":
        case "groupmod":
        case "adduser":
        case "deluser":
        case "addgroup":
        case "delgroup":
        case "chpasswd":
        case "chage":
        case "gpasswd":
        case "visudo":
        case "passwd":
            return (cmd === "chage" && has(/^(-l|--list)$/)) || (cmd === "passwd" && has(/^(-S|--status)$/)) || (cmd === "visudo" && has(/^(-c|--check)$/)) ? look : change(cmd);
        case "chmod":
        case "chgrp":
        case "chown": {
            const ops = nonOptions(args.slice(1)).slice(1);
            return { v: "look", targets: ops, why: cmd };
        }
        case "setfacl":
        case "chattr":
            return { v: "look", targets: nonOptions(args.slice(1)).slice(cmd === "chattr" ? 1 : 0), why: cmd };
        case "crontab":
            return has(/^-l$/) ? look : change("crontab");
        // network and firewall
        case "ufw":
            return !s0 || /^(status|show|version|app)$/.test(s0) ? look : change(`ufw ${sub.join(" ")}`.slice(0, 60));
        case "iptables":
        case "ip6tables":
        case "iptables-legacy":
        case "iptables-nft":
        case "ip6tables-legacy":
        case "ip6tables-nft":
            return has(/^(-A|-I|-D|-R|-F|-X|-N|-P|-Z|-E|--append|--insert|--delete|--replace|--flush|--delete-chain|--new-chain|--policy|--zero|--rename-chain)$/) ? change(cmd) : look;
        case "iptables-restore":
        case "ip6tables-restore":
            return has(/^(-t|--test)$/) ? look : change(cmd);
        case "nft":
            return has(/^(-c|--check)$/) ? look : has(/^-f$/) || /^(add|delete|flush|insert|replace|create|rename|reset|destroy)$/.test(s0) ? change(`nft ${s0}`) : look;
        case "firewall-cmd":
            return has(/^--(add|remove|new|delete|set|reload|complete-reload|runtime-to-permanent|change|lockdown-on|lockdown-off|panic-on|panic-off)/) ? change("firewall-cmd") : look;
        case "ip": {
            const words = sub;
            return words.some((x) => /^(add|del|delete|change|replace|set|flush|append|prepend|up|down|attach|detach)$/.test(x)) && words[0] !== "monitor" ? change(`ip ${words.slice(0, 2).join(" ")}`) : look;
        }
        case "ifup":
        case "ifdown":
            return change(cmd);
        case "netplan":
            return /^(apply|try|set)$/.test(s0) ? change(`netplan ${s0}`) : look;
        case "nmcli": {
            const w = sub.join(" ");
            return /\b(up|down|add|modify|mod|delete|del|reload|connect|disconnect|set|on|off|import|clone|edit)\b/.test(w) && !/^(\S+ )?(show|status|list)\b/.test(w) ? change(`nmcli ${sub.slice(0, 2).join(" ")}`) : look;
        }
        case "hostnamectl":
        case "timedatectl":
        case "localectl":
            return /^set-/.test(s0) || (cmd === "hostnamectl" && s0 === "hostname" && sub[1]) ? change(`${cmd} ${s0}`) : look;
        case "hostname":
            return sub.length && !has(/^-/) ? change("hostname") : look;
        case "sysctl":
            return has(/^(-w|--write|-p|--load|--system)$/) || sub.some((x) => x.includes("=")) ? change("sysctl") : look;
        case "modprobe":
            return has(/^(-n|--dry-run|--show-depends|-c|--showconfig)$/) ? look : change("modprobe");
        case "insmod":
        case "rmmod":
        case "update-grub":
        case "grub-install":
        case "update-initramfs":
        case "mkinitcpio":
        case "dracut":
            return change(cmd);
        case "proxmox-boot-tool":
            return /^(init|format|refresh|clean|reinit)$/.test(s0) || (s0 === "kernel" && /^(add|remove|pin|unpin)$/.test(sub[1] ?? "")) ? change(`proxmox-boot-tool ${sub.slice(0, 2).join(" ")}`) : look;
        case "update-alternatives":
            return has(/^--(set|install|remove|auto|config)$/) ? change(cmd) : look;
        case "certbot":
            return /^(certonly|run|renew|delete|revoke|install|register|update_account|reconfigure)$/.test(s0) || !s0 ? (has(DRY_RUN) ? look : change(`certbot ${s0 || "run"}`)) : look;
        case "wg":
            return /^(set|setconf|addconf|syncconf)$/.test(s0) ? change(`wg ${s0}`) : look;
        case "wg-quick":
            return /^(up|down|save)$/.test(s0) ? change(`wg-quick ${s0}`) : look;
        case "tailscale":
            return /^(up|down|set|logout|login|serve|funnel|cert|switch|lock|update)$/.test(s0) ? change(`tailscale ${s0}`) : look;
        // HTTP
        case "curl":
        case "wget":
        case "http":
        case "https":
        case "xh": {
            const f = curlLike(cmd === "xh" || cmd === "https" ? "http" : cmd, args, here);
            if (!f) {
                if (cmd === "curl" || cmd === "wget") {
                    const oi = args.findIndex((x) => x === "-o" || x === "--output" || x === "-O" || x === "--output-document");
                    if (oi >= 0 && args[oi + 1])
                        return { v: "look", targets: [args[oi + 1]] };
                }
                return look;
            }
            return { v: "change", why: f.why, thing: f.thing };
        }
        // files
        case "tee":
            return { v: "look", targets: nonOptions(args.slice(1)) };
        case "sed":
        case "perl": {
            if (!has(/^(-[a-zA-Z]*i.*|--in-place.*)$/))
                return look;
            const files = nonOptionsSkippingValues(args.slice(1), /^(-e|--expression|-f|--file)$/).slice(has(/^(-e|--expression|-f|--file)$/) ? 0 : 1);
            return { v: "look", targets: files };
        }
        case "cp":
        case "mv":
        case "install":
        case "ln":
        case "rsync":
        case "scp": {
            if ((cmd === "rsync" && has(/^(-[a-zA-Z]*n[a-zA-Z]*|--dry-run)$/)) || (cmd === "install" && has(/^-d$/))) {
                return cmd === "install" ? { v: "look", targets: nonOptions(args.slice(1)) } : look;
            }
            const ops = nonOptionsSkippingValues(args.slice(1), /^(-t|--target-directory|-S|--suffix|-m|--mode|-o|--owner|-g|--group|-e|--rsh|-P|-i|-F|-o|--exclude|--include|--filter|--chmod|--chown)$/);
            const dest = ops[ops.length - 1];
            if (!dest || ops.length < 2)
                return look;
            const host = remoteHostOf(dest);
            if (host) {
                const p = dest.slice(dest.indexOf(":") + 1);
                return TEMP_ROOTS.some((r) => under(r, p)) ? look : change(`${cmd} to ${host}`, host);
            }
            return { v: "look", targets: [dest, ...(cmd === "mv" ? ops.slice(0, -1).filter((x) => !remoteHostOf(x)) : [])] };
        }
        case "rm":
        case "rmdir":
        case "mkdir":
        case "touch":
        case "truncate":
        case "shred":
        case "unlink":
        case "vi":
        case "vim":
        case "nvim":
        case "nano":
        case "emacs":
        case "ed":
            return { v: "look", targets: nonOptionsSkippingValues(args.slice(1), /^(-m|--mode|-s|--size|-r|--reference|-n|--iterations|-t|-d|--date)$/) };
        case "git":
        case "gitea":
        case "tea":
            return look; // repo work is the PR offers' business, and the shell guard's
    }
    // Scripts and wrappers: don't guess, but mention them when their names suggest action.
    const isPath = /[\\/]/.test(args[0] ?? "");
    if (INTERPRETERS.has(cmd)) {
        const script = args.slice(1).find((x) => !x.startsWith("-"));
        if (script && !args.includes("-c") && !args.includes("-e") && !args.includes("-m") && ACTION_SCRIPT.test(path.basename(script))) {
            return { v: "unsure", why: `runs ${path.basename(script)}` };
        }
        return look;
    }
    if (isPath && ACTION_SCRIPT.test(path.basename(args[0])))
        return { v: "unsure", why: `runs ${path.basename(args[0])}` };
    if (/^(make|just|task|invoke|fab|mage)$/.test(cmd) && ACTION_SCRIPT.test(sub.join(" ")))
        return { v: "unsure", why: `${cmd} ${sub.join(" ")}`.slice(0, 60) };
    return look;
}
function compose(sub, label) {
    const v = sub[0] ?? "";
    return /^(up|down|start|stop|restart|rm|create|pull|build|run|kill|pause|unpause|push|scale|cp)$/.test(v) ? { v: "change", why: `${label} ${v}` } : { v: "look" };
}
function nonOptionsSkippingValues(args, valued) {
    const out = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "--") {
            out.push(...args.slice(i + 1));
            break;
        }
        if (a.startsWith("-")) {
            if (valued.test(a))
                i++;
            continue;
        }
        out.push(a);
    }
    return out;
}
function ownerSignal(text, list) {
    for (const p of list ?? []) {
        try {
            if (new RegExp(p, "i").test(text))
                return true;
        }
        catch {
            if (text.toLowerCase().includes(p.toLowerCase()))
                return true;
        }
    }
    return false;
}
/**
 * Classify a shell command. Returns the changes and unsure calls in it; an empty list
 * means it only looked.
 */
export function classifyCommand(command, ctx, thing = ctx.localHost, remote = false, depth = 0) {
    const out = [];
    if (depth > 4)
        return out;
    for (const words of shellSegments(command)) {
        const { args: raw, writes } = splitRedirects(words);
        const { args, elevated } = unwrap(raw);
        if (!args.length && !writes.length)
            continue;
        const text = [...raw, ...writes.map((w) => `> ${w}`)].join(" ");
        const shown = short(text);
        if (ownerSignal(text, ctx.signals?.change)) {
            out.push({ verdict: "change", thing, command: shown, why: "matches an owner change rule" });
            continue;
        }
        if (ownerSignal(text, ctx.signals?.look))
            continue;
        if (args.some((a) => DRY_RUN.test(a)))
            continue;
        const cmd = path.basename(args[0] ?? "");
        const r = args.length ? rules(cmd, args, elevated, thing) : { v: "look" };
        if (r.inner) {
            out.push(...classifyCommand(r.inner.command, ctx, r.inner.thing, r.inner.remote, depth + 1));
            continue;
        }
        const targets = [...writes, ...(r.targets ?? [])].filter((p) => isSystemPath(p, ctx, remote));
        if (r.v === "change")
            out.push({ verdict: "change", thing: r.thing || thing, command: shown, why: r.why ?? cmd });
        else if (targets.length)
            out.push({ verdict: "change", thing, command: shown, why: `writes ${targets.slice(0, 3).join(", ")}` });
        else if (r.v === "unsure")
            out.push({ verdict: "unsure", thing: r.thing || thing, command: shown, why: r.why ?? cmd });
    }
    return out;
}
/** The overall verdict for a command: change if any part changes, else unsure, else look. */
export function verdictOf(command, ctx) {
    const f = classifyCommand(command, ctx);
    return f.some((x) => x.verdict === "change") ? "change" : f.length ? "unsure" : "look";
}
/** Did the call fail? Failed calls aren't changes. */
export function callFailed(event) {
    if (!event)
        return false;
    if (event.error)
        return true;
    const d = event.result?.details ?? event.result ?? {};
    const code = d.exitCode ?? d.exit_code ?? d.code ?? d.status;
    if (typeof code === "number" && code !== 0)
        return true;
    if (typeof d.status === "string" && /^(failed|error)$/i.test(d.status))
        return true;
    return false;
}
/**
 * Classify any tool call: shell commands (exec and friends), HTTP calls with a method,
 * and file writes outside the agent's scratch folders. gitea_* calls are never system changes.
 */
export function classifyCall(toolName, params, ctx) {
    const name = String(toolName || "");
    if (name.startsWith("gitea_"))
        return [];
    const p = params ?? {};
    const command = ["command", "cmd", "script"].map((k) => p[k]).find((v) => typeof v === "string");
    if (command && /^(exec|bash|shell|run|process|terminal|ssh|sh)/i.test(name)) {
        const host = typeof p.host === "string" && p.host && !/^(sandbox|gateway|local|node)$/i.test(p.host) ? p.host : "";
        return host ? classifyCommand(command, ctx, host, true) : classifyCommand(command, ctx);
    }
    const url = typeof p.url === "string" ? p.url : typeof p.uri === "string" ? p.uri : "";
    const method = typeof p.method === "string" ? p.method : "";
    if (url && method) {
        const body = typeof p.body === "string" ? p.body : JSON.stringify(p.body ?? p.data ?? "");
        const f = classifyHttp(method, url, body, ctx.localHost);
        return f ? [f] : [];
    }
    if (name === "write" || name === "edit" || name === "apply_patch") {
        const paths = [];
        for (const k of ["path", "file_path", "filePath", "file"])
            if (typeof p[k] === "string")
                paths.push(p[k]);
        if (name === "apply_patch") {
            const text = Object.values(p).filter((v) => typeof v === "string").join("\n");
            for (const m of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm))
                paths.push(m[1].trim());
        }
        const hits = paths.filter((x) => isSystemPath(x, ctx, false));
        return hits.length ? [{ verdict: "change", thing: ctx.localHost, command: `${name} ${short(hits.join(", "), 100)}`, why: `writes ${hits.slice(0, 3).join(", ")}` }] : [];
    }
    return [];
}
/** A name safe to use in a branch and a folder: lowercase letters, digits, . _ - */
export function thingSlug(thing) {
    return (thing
        .toLowerCase()
        .replace(/^[a-z]+:\/\//, "")
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^[-.]+|[-.]+$/g, "")
        .replace(/\.\.+/g, ".")
        .slice(0, 60) || "unnamed");
}
