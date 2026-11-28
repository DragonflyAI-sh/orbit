// A fake Gmail IMAP server for the email tests (src/imap.ts, src/email.ts): a real socket speaking the parts of IMAP4rev1 and
// Gmail's extensions the client uses. Literals in commands are acknowledged with "+" before their bytes are read, as a real
// server does; responses carry header and body bytes as literals. Messages live in "[Gmail]/All Mail"; APPEND adds to Drafts.
import { createServer } from "node:net";
import type { AddressInfo, Server, Socket } from "node:net";

export type FakeMessage = { uid: number; raw: string; seen?: boolean; labels?: string[] };
export type FakeImap = {
  port: number;
  logins: { user: string; pass: string }[];
  commands: string[];
  appended: { mailbox: string; flags: string; raw: string }[];
  close(): Promise<void>;
};

// `match` decides which messages a Gmail search returns (the real thing is Gmail's own search).
export async function fakeImap(o: { user: string; pass: string; messages: FakeMessage[]; validity?: number; match?: (q: string, m: FakeMessage) => boolean; hangOn?: string }): Promise<FakeImap> {
  const logins: { user: string; pass: string }[] = [];
  const commands: string[] = [];
  const appended: { mailbox: string; flags: string; raw: string }[] = [];
  const validity = o.validity ?? 600001;
  const match = o.match ?? ((q, m) => q.split(/\s+/).every((w) => (w === "in:inbox" ? true : w === "is:unread" ? !m.seen : m.raw.toLowerCase().includes(w.toLowerCase()))));
  const sockets = new Set<Socket>();
  const server: Server = createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    let buf = Buffer.alloc(0);
    let parts: (string | Buffer)[] = [];
    let need = 0;
    let authed = false;
    let selected = false;
    const send = (s: string | Buffer) => sock.write(s);
    sock.write("* OK [CAPABILITY IMAP4rev1 X-GM-EXT-1] Fake Gmail ready\r\n");
    const handle = (whole: (string | Buffer)[]) => {
      const first = whole[0] as string;
      const lits = whole.filter((p): p is Buffer => Buffer.isBuffer(p));
      const text = whole.map((p) => (Buffer.isBuffer(p) ? "<lit>" : p)).join("");
      const [tag, cmdRaw, ...rest] = first.split(" ");
      const cmd = (cmdRaw ?? "").toUpperCase();
      commands.push(`${cmd}${cmd === "UID" ? ` ${(rest[0] ?? "").toUpperCase()}` : ""}`);
      if (o.hangOn && cmd === o.hangOn) return;
      const ok = (t = "done") => send(`${tag} OK ${t}\r\n`);
      if (cmd === "LOGIN") {
        const user = lits[0]?.toString() ?? "";
        const pass = lits[1]?.toString() ?? "";
        logins.push({ user, pass });
        if (user === o.user && pass === o.pass) {
          authed = true;
          return ok("LOGIN completed");
        }
        return send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`);
      }
      if (cmd === "LOGOUT") {
        send("* BYE bye\r\n");
        ok();
        sock.end();
        return;
      }
      if (!authed) return send(`${tag} BAD not authenticated\r\n`);
      if (cmd === "LIST") {
        send('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
        send('* LIST (\\All \\HasNoChildren) "/" "[Gmail]/All Mail"\r\n');
        send('* LIST (\\Drafts \\HasNoChildren) "/" "[Gmail]/Drafts"\r\n');
        return ok();
      }
      if (cmd === "STATUS") {
        send(`* STATUS "INBOX" (MESSAGES ${o.messages.length} UNSEEN ${o.messages.filter((m) => !m.seen).length})\r\n`);
        return ok();
      }
      if (cmd === "EXAMINE") {
        selected = true;
        send(`* ${o.messages.length} EXISTS\r\n* OK [UIDVALIDITY ${validity}] UIDs valid\r\n`);
        return ok("[READ-ONLY] EXAMINE completed");
      }
      if (cmd === "UID" && rest[0]?.toUpperCase() === "SEARCH") {
        if (!selected) return send(`${tag} BAD no mailbox\r\n`);
        const q = lits[0]?.toString("utf8") ?? "";
        send(`* SEARCH ${o.messages.filter((m) => match(q, m)).map((m) => m.uid).join(" ")}\r\n`);
        return ok("SEARCH completed");
      }
      if (cmd === "UID" && rest[0]?.toUpperCase() === "FETCH") {
        const uids = rest[1]!.split(",").map(Number);
        const want = text.slice(text.indexOf("(")).toUpperCase();
        o.messages.filter((m) => uids.includes(m.uid)).forEach((m, i) => {
          const raw = Buffer.from(m.raw.replace(/\r?\n/g, "\r\n"), "utf8");
          const head = raw.subarray(0, raw.indexOf("\r\n\r\n") + 4);
          const items: (string | Buffer)[] = [`* ${i + 1} FETCH (UID ${m.uid} FLAGS (${m.seen ? "\\Seen" : ""})`];
          if (want.includes("RFC822.SIZE")) items.push(` RFC822.SIZE ${raw.length}`);
          if (want.includes("HEADER.FIELDS")) {
            const fields = head.toString("latin1").split(/\r\n(?![ \t])/).filter((l) => /^(from|to|subject|date):/i.test(l)).join("\r\n") + "\r\n\r\n";
            const b = Buffer.from(fields, "latin1");
            items.push(` BODY[HEADER.FIELDS (FROM TO SUBJECT DATE)] {${b.length}}\r\n`, b);
          }
          const part = want.match(/BODY\.PEEK\[\]<0\.(\d+)>/);
          if (part) {
            const b = raw.subarray(0, Number(part[1]));
            items.push(` BODY[]<0> {${b.length}}\r\n`, b);
          }
          items.push(")\r\n");
          for (const x of items) send(x);
        });
        return ok("FETCH completed");
      }
      if (cmd === "APPEND") {
        const m = first.match(/^\S+ APPEND "([^"]+)" (\([^)]*\))/i);
        appended.push({ mailbox: m?.[1] ?? "", flags: m?.[2] ?? "", raw: lits[0]?.toString("utf8") ?? "" });
        return ok(`[APPENDUID ${validity} ${900 + appended.length}] APPEND completed`);
      }
      send(`${tag} BAD unknown command\r\n`);
    };
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (need > 0) {
          if (buf.length < need) return;
          parts.push(buf.subarray(0, need));
          buf = buf.subarray(need);
          need = 0;
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString("utf8");
        buf = buf.subarray(nl + 2);
        const lit = line.match(/\{(\d+)\}$/);
        parts.push(parts.length ? line : line);
        if (lit) {
          need = Number(lit[1]);
          send("+ go ahead\r\n");
          continue;
        }
        const whole = parts;
        parts = [];
        // Join the text pieces of a command that was split around literals, keeping the literals in order.
        const firstText = whole.filter((p) => typeof p === "string").join(" ");
        handle([firstText, ...whole.filter((p) => Buffer.isBuffer(p))]);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    logins,
    commands,
    appended,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}
