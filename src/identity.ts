import { request } from "node:http";
import type { IncomingMessage } from "node:http";

export type Identify = (req: IncomingMessage) => Promise<string | undefined>;

const SOCKET = "/run/tailscale/tailscaled.sock";

// Asks tailscaled who owns the node a request came from. Unknown means undefined, never a guess.
export function tailscaleIdentify(socketPath = SOCKET): Identify {
  return (req) =>
    new Promise((resolve) => {
      const addr = `${req.socket.remoteAddress}:${req.socket.remotePort}`;
      const lookup = request(
        { socketPath, path: `/localapi/v0/whois?addr=${encodeURIComponent(addr)}`, headers: { host: "local-tailscaled.sock" }, timeout: 2000 },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => {
            try {
              resolve(res.statusCode === 200 ? JSON.parse(body).UserProfile?.LoginName : undefined);
            } catch {
              resolve(undefined);
            }
          });
        },
      );
      lookup.on("error", () => resolve(undefined));
      lookup.on("timeout", () => lookup.destroy());
      lookup.end();
    });
}

// ---- The chain (docs/app-access.md): the single seam for "who is this request from".
// Every owner check in src/server.ts asks one Identify. The chain is that Identify, built from named methods tried in order: the first
// method that names a login answers. It can only ever say less than its methods: a method that throws, never settles within its
// deadline, or returns anything but a non-empty string counts as "unknown" for that method, and when no method answers the chain's
// answer is undefined, which every caller treats as "not the owner". Today the list has exactly one method, the tailnet lookup above.
// A later method (a paired device's token, a passkey session, an identity provider) is one more entry here and nothing else changes.
export type IdentityMethod = { name: string; identify: Identify };
export type IdentifyChain = Identify & { readonly methods: readonly string[] };

const METHOD_NAME = /^[a-z][a-z0-9-]{0,30}$/;
export const METHOD_DEADLINE_MS = 3000;

export function identifyChain(methods: readonly IdentityMethod[], deadlineMs = METHOD_DEADLINE_MS): IdentifyChain {
  const names = methods.map((m) => m.name);
  // Trusted startup configuration: a bad or repeated name is a programming error, so it stops startup rather than being skipped.
  for (const n of names) if (!METHOD_NAME.test(n)) throw new Error(`identity method name ${JSON.stringify(n)} is not a lowercase slug`);
  if (new Set(names).size !== names.length) throw new Error("identity method names must be unique");
  const one = (m: IdentityMethod, req: IncomingMessage): Promise<string | undefined> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), deadlineMs);
      const done = (v: unknown) => {
        clearTimeout(timer);
        resolve(typeof v === "string" && v !== "" ? v : undefined);
      };
      try {
        Promise.resolve(m.identify(req)).then(done, () => done(undefined));
      } catch {
        done(undefined);
      }
    });
  const chain = async (req: IncomingMessage): Promise<string | undefined> => {
    for (const m of methods) {
      const login = await one(m, req);
      if (login !== undefined) return login;
    }
    return undefined;
  };
  return Object.assign(chain, { methods: Object.freeze([...names]) });
}

// The method names an Identify offers: a chain's own list, and nothing for a bare function (tests, or a caller that built no chain).
export const identityMethods = (identify: Identify): readonly string[] => (identify as Partial<IdentifyChain>).methods ?? [];
