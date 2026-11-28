// A small IMAP4rev1 client for the email integration (src/email.ts, docs/integrations.md): just what reading, searching and
// saving drafts need, with no dependency. One connection per operation: connect over TLS, LOGIN, do the work, LOGOUT. Every
// command has a deadline, and the whole operation has one too.
//
// The wire format it handles: tagged commands, untagged responses, continuation requests ("+") for literals it sends, and
// literals ({n}) in responses (header and body bytes arrive that way). Responses are tokenized into atoms, quoted strings,
// literals (Buffers) and nested lists; BODY[...]<n> section names are kept as one atom.
import { connect as tlsConnect } from "node:tls";
import type { Duplex } from "node:stream";

export type Token = string | Buffer | Token[] | null;
export type Untagged = Token[];
export type Done = { status: "OK" | "NO" | "BAD"; text: string; untagged: Untagged[] };

export type ImapErrorKind = "auth" | "network" | "protocol" | "refused" | "timeout";
export class ImapError extends Error {
  readonly kind: ImapErrorKind;
  constructor(message: string, kind: ImapErrorKind) {
    super(message);
    this.kind = kind;
  }
}

export type Connect = () => Duplex;
export const gmailConnect: Connect = () => tlsConnect({ host: "imap.gmail.com", port: 993, servername: "imap.gmail.com", minVersion: "TLSv1.2" });

// Quotes a string for a command; anything that is not plain printable ASCII must be sent as a literal instead (see `literal`).
export function quote(s: string): string {
  if (!/^[\x20-\x7e]*$/.test(s)) throw new ImapError("a non-ASCII argument must be sent as a literal", "protocol");
  return `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

// The tokenizer: one complete response (the line plus the literals it announced) into tokens.
export function tokenize(parts: (string | Buffer)[]): Token[] {
  const top: Token[] = [];
  const stack: Token[][] = [top];
  const cur = () => stack[stack.length - 1]!;
  for (const part of parts) {
    if (Buffer.isBuffer(part)) {
      cur().push(part);
      continue;
    }
    let i = 0;
    const s = part;
    while (i < s.length) {
      const c = s[i]!;
      if (c === " ") {
        i++;
      } else if (c === "(") {
        const list: Token[] = [];
        cur().push(list);
        stack.push(list);
        i++;
      } else if (c === ")") {
        if (stack.length > 1) stack.pop();
        i++;
      } else if (c === '"') {
        let out = "";
        i++;
        while (i < s.length && s[i] !== '"') {
          if (s[i] === "\\" && i + 1 < s.length) i++;
          out += s[i];
          i++;
        }
        i++;
        cur().push(out);
      } else if (c === "{" && /^\{\d+\+?\}$/.test(s.slice(i))) {
        i = s.length; // the literal itself is the next part
      } else {
        let j = i;
        let depth = 0;
        while (j < s.length) {
          const d = s[j]!;
          if (d === "[") depth++;
          else if (d === "]") depth--;
          else if (depth === 0 && (d === " " || d === "(" || d === ")")) break;
          j++;
        }
        const atom = s.slice(i, j);
        cur().push(atom.toUpperCase() === "NIL" ? null : atom);
        i = j;
      }
    }
  }
  return top;
}

type Pending = { tag: string; untagged: Untagged[]; resolve: (d: Done) => void; reject: (e: Error) => void; onContinue?: () => void };

export type ImapSession = {
  run(command: string, literals?: Buffer[]): Promise<Done>;
  greeting: string;
  close(): void;
};

// Opens a connection and returns a session. `deadlineMs` bounds every command; the caller closes the session.
export async function openSession(connect: Connect, deadlineMs = 20_000): Promise<ImapSession> {
  const sock = connect();
  let buf: Buffer = Buffer.alloc(0);
  let parts: (string | Buffer)[] = [];
  let need = 0; // bytes of literal still to read
  let pending: Pending | undefined;
  let greeted: ((line: string) => void) | undefined;
  let failed: Error | undefined;
  let n = 0;
  const fail = (e: Error) => {
    if (failed) return;
    failed = e;
    pending?.reject(e);
    pending = undefined;
  };
  const line = (l: string) => {
    parts.push(l);
    const m = l.match(/\{(\d+)\+?\}$/);
    if (m) {
      need = Number(m[1]);
      return;
    }
    const whole = parts;
    parts = [];
    const first = typeof whole[0] === "string" ? (whole[0] as string) : "";
    if (greeted) {
      const g = greeted;
      greeted = undefined;
      g(first);
      return;
    }
    if (first.startsWith("+")) {
      pending?.onContinue?.();
      return;
    }
    if (first.startsWith("* ")) {
      if (/^\* BYE/i.test(first) && !pending) return;
      pending?.untagged.push(tokenize([first.slice(2), ...whole.slice(1)]));
      return;
    }
    if (pending && first.startsWith(`${pending.tag} `)) {
      const rest = first.slice(pending.tag.length + 1);
      const status = rest.slice(0, 3).toUpperCase().startsWith("OK") ? "OK" : rest.toUpperCase().startsWith("NO") ? "NO" : "BAD";
      const p = pending;
      pending = undefined;
      p.resolve({ status, text: rest.replace(/^(OK|NO|BAD)\s*/i, ""), untagged: p.untagged });
    }
  };
  sock.on("data", (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (need > 0) {
        if (buf.length < need) return;
        parts.push(buf.subarray(0, need));
        buf = buf.subarray(need);
        need = 0;
        continue;
      }
      const nl = buf.indexOf("\r\n");
      if (nl < 0) {
        if (buf.length > 1_000_000) fail(new ImapError("the server sent an overlong line", "protocol"));
        return;
      }
      const l = buf.subarray(0, nl).toString("utf8");
      buf = buf.subarray(nl + 2);
      line(l);
    }
  });
  sock.on("error", (e: Error) => fail(new ImapError(`connection failed: ${e.message.slice(0, 120)}`, "network")));
  sock.on("close", () => fail(new ImapError("the connection closed", "network")));

  const timed = <T>(p: Promise<T>, what: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => {
        const e = new ImapError(`${what} timed out`, "timeout");
        fail(e);
        reject(e);
        sock.destroy();
      }, deadlineMs);
      p.then(
        (v) => (clearTimeout(t), resolve(v)),
        (e) => (clearTimeout(t), reject(e)),
      );
    });

  const greeting = await timed(
    new Promise<string>((resolve, reject) => {
      greeted = resolve;
      pending = { tag: "", untagged: [], resolve: () => undefined, reject };
    }).finally(() => {
      pending = undefined;
    }),
    "connecting",
  );
  if (!/^\* (OK|PREAUTH)/i.test(greeting)) {
    sock.destroy();
    throw new ImapError("the server refused the connection", "refused");
  }

  return {
    greeting,
    run(command: string, literals: Buffer[] = []) {
      if (failed) return Promise.reject(failed);
      if (pending) return Promise.reject(new ImapError("one command at a time", "protocol"));
      const tag = `A${String(++n).padStart(3, "0")}`;
      // A command with literals is written in pieces: each "{n}" waits for the server's "+" before its bytes are sent.
      const pieces = command.split(/(?<=\{\d+\})/);
      return timed(
        new Promise<Done>((resolve, reject) => {
          // pieces[0] ends with the first {n} (or is the whole command); after each "+" from the server, the next literal's bytes
          // go out followed by the next piece, until the last piece (the rest of the command, maybe empty) ends the line.
          let next = 0;
          pending = {
            tag,
            untagged: [],
            resolve,
            reject,
            onContinue: () => {
              const lit = literals[next];
              if (!lit) return;
              next++;
              sock.write(Buffer.concat([lit, Buffer.from(`${pieces[next] ?? ""}\r\n`)]));
            },
          };
          sock.write(`${tag} ${pieces[0]}\r\n`);
        }),
        /^UID /i.test(command) ? `UID ${command.split(" ")[1]}` : command.split(" ")[0]!,
      );
    },
    close() {
      sock.destroy();
    },
  };
}

// Runs `work` in a logged-in session and always logs out and closes. Login failures are "auth" errors with the server's words
// (Gmail says why: a wrong app password, IMAP disabled, ...), never the password.
export async function withImap<T>(connect: Connect, user: string, pass: string, work: (s: ImapSession) => Promise<T>, deadlineMs = 20_000): Promise<T> {
  let s: ImapSession;
  try {
    s = await openSession(connect, deadlineMs);
  } catch (e) {
    throw e instanceof ImapError ? e : new ImapError("could not connect", "network");
  }
  try {
    const login = await s.run(`LOGIN {${Buffer.byteLength(user)}} {${Buffer.byteLength(pass)}}`, [Buffer.from(user), Buffer.from(pass)]);
    if (login.status !== "OK") throw new ImapError(`sign-in refused: ${login.text.replace(/\[[^\]]*\]\s*/, "").slice(0, 160) || "wrong address or app password"}`, "auth");
    const out = await work(s);
    await s.run("LOGOUT").catch(() => undefined);
    return out;
  } finally {
    s.close();
  }
}
