// A fake Gmail IMAP server for the mark-as-read tests (src/email-read-status.ts, docs/email-mark-read.md): a real socket speaking
// the parts of IMAP4rev1 that reading and the \Seen flag need. It keeps every message's full flag set, so a test can check that
// only \Seen was added and nothing else changed. Kept apart from fake-imap.ts so the label work and this one do not edit the same
// helper; both speak the same LIST/EXAMINE/FETCH dialect.
import { createServer } from "node:net";
import type { AddressInfo, Server, Socket } from "node:net";

export type FlagMessage = { uid: number; raw: string; flags: string[]; labels?: string[] };
export type FlagImapOptions = {
  user: string;
  pass: string;
  messages: FlagMessage[];
  validity?: number;
  // SELECT answers [READ-ONLY] (the account may not change this mailbox).
  selectReadOnly?: boolean;
  // A STORE answers NO / answers OK without changing these uids / drops the connection before answering (after changing nothing).
  storeRefuse?: boolean;
  storeIgnore?: number[];
  storeDrop?: boolean;
  // A STORE applies the change and then drops the connection (it did happen, but the client never hears so).
  storeApplyThenDrop?: boolean;
};
export type FlagImap = {
  port: number;
  // Every command as "<VERB>" or "UID <VERB>", and every STORE line in full.
  commands: string[];
  stores: string[];
  // Every APPEND (a saved draft): the mailbox, the flags and the raw message. A draft is only ever APPENDed; nothing is sent.
  appends: { mailbox: string; flags: string; raw: string }[];
  // Mutable: a test changes these between proposal and confirmation.
  state: { validity: number; messages: FlagMessage[]; storeDrop: boolean; storeApplyThenDrop: boolean };
  close(): Promise<void>;
};

export async function fakeFlagImap(o: FlagImapOptions): Promise<FlagImap> {
  const commands: string[] = [];
  const stores: string[] = [];
  const appends: { mailbox: string; flags: string; raw: string }[] = [];
  const state = { validity: o.validity ?? 600001, messages: o.messages, storeDrop: Boolean(o.storeDrop), storeApplyThenDrop: Boolean(o.storeApplyThenDrop) };
  const sockets = new Set<Socket>();
  const server: Server = createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    let buf = Buffer.alloc(0);
    let parts: (string | Buffer)[] = [];
    let need = 0;
    let authed = false;
    let selected: "examine" | "select" | undefined;
    const send = (s: string | Buffer) => sock.write(s);
    sock.write("* OK [CAPABILITY IMAP4rev1 X-GM-EXT-1] Fake Gmail ready\r\n");
    const handle = (first: string, lits: Buffer[]) => {
      const [tag, cmdRaw, ...rest] = first.split(" ");
      const cmd = (cmdRaw ?? "").toUpperCase();
      commands.push(`${cmd}${cmd === "UID" ? ` ${(rest[0] ?? "").toUpperCase()}` : ""}`);
      const ok = (t = "done") => send(`${tag} OK ${t}\r\n`);
      if (cmd === "LOGIN") {
        if (lits[0]?.toString() === o.user && lits[1]?.toString() === o.pass) {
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
      if (cmd === "EXAMINE" || cmd === "SELECT") {
        selected = cmd === "EXAMINE" || o.selectReadOnly ? "examine" : "select";
        send(`* ${state.messages.length} EXISTS\r\n* OK [UIDVALIDITY ${state.validity}] UIDs valid\r\n`);
        return ok(selected === "examine" ? `[READ-ONLY] ${cmd} completed` : "[READ-WRITE] SELECT completed");
      }
      if (cmd === "UID" && rest[0]?.toUpperCase() === "SEARCH") {
        if (!selected) return send(`${tag} BAD no mailbox\r\n`);
        send(`* SEARCH ${state.messages.map((m) => m.uid).join(" ")}\r\n`);
        return ok("SEARCH completed");
      }
      if (cmd === "UID" && rest[0]?.toUpperCase() === "FETCH") {
        if (!selected) return send(`${tag} BAD no mailbox\r\n`);
        const uids = rest[1]!.split(",").map(Number);
        const want = first.slice(first.indexOf("(")).toUpperCase();
        // FETCH of BODY[] without PEEK would set \Seen on a real server; this fake does the same, so a test catches it.
        const marks = /BODY\[/.test(want) && !/BODY\.PEEK\[/.test(want);
        state.messages.filter((m) => uids.includes(m.uid)).forEach((m, i) => {
          if (marks && selected === "select" && !m.flags.includes("\\Seen")) m.flags.push("\\Seen");
          const raw = Buffer.from(m.raw.replace(/\r?\n/g, "\r\n"), "utf8");
          const head = raw.subarray(0, raw.indexOf("\r\n\r\n") + 4);
          const items: (string | Buffer)[] = [`* ${i + 1} FETCH (UID ${m.uid} FLAGS (${m.flags.join(" ")})`];
          if (want.includes("HEADER.FIELDS")) {
            const fields = head.toString("latin1").split(/\r\n(?![ \t])/).filter((l) => /^(from|to|subject|date|message-id):/i.test(l)).join("\r\n") + "\r\n\r\n";
            const b = Buffer.from(fields, "latin1");
            items.push(` BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {${b.length}}\r\n`, b);
          }
          if (want.includes("RFC822.SIZE")) items.push(` RFC822.SIZE ${raw.length}`);
          const part = want.match(/BODY(?:\.PEEK)?\[\]<0\.(\d+)>/);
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
        appends.push({ mailbox: (first.match(/^\S+ APPEND ("[^"]*"|\S+)/i)?.[1] ?? "").replace(/"/g, ""), flags: first.match(/\(([^)]*)\)/)?.[1] ?? "", raw: lits[0]?.toString("utf8") ?? "" });
        return ok("[APPENDUID 1 1] APPEND completed");
      }
      if (cmd === "UID" && rest[0]?.toUpperCase() === "STORE") {
        if (selected !== "select") return send(`${tag} NO [READ-ONLY] mailbox is read-only\r\n`);
        stores.push(first.slice(first.indexOf(" ") + 1));
        if (state.storeDrop) return void sock.destroy();
        if (o.storeRefuse) return send(`${tag} NO [CANNOT] Could not change flags\r\n`);
        const uids = rest[1]!.split(",").map(Number);
        const mode = (rest[2] ?? "").toUpperCase();
        const flags = (first.match(/\(([^)]*)\)\s*$/)?.[1] ?? "").split(/\s+/).filter(Boolean);
        for (const m of state.messages) {
          if (!uids.includes(m.uid) || o.storeIgnore?.includes(m.uid)) continue;
          if (mode.startsWith("+FLAGS")) {
            for (const f of flags) if (!m.flags.includes(f)) m.flags.push(f);
          } else if (mode.startsWith("-FLAGS")) m.flags = m.flags.filter((f) => !flags.includes(f));
          else if (mode.startsWith("FLAGS")) m.flags = [...flags];
        }
        if (state.storeApplyThenDrop) return void sock.destroy();
        if (!mode.endsWith(".SILENT")) state.messages.filter((m) => uids.includes(m.uid)).forEach((m, i) => send(`* ${i + 1} FETCH (UID ${m.uid} FLAGS (${m.flags.join(" ")}))\r\n`));
        return ok("STORE completed");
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
        parts.push(line);
        const lit = line.match(/\{(\d+)\}$/);
        if (lit) {
          need = Number(lit[1]);
          send("+ go ahead\r\n");
          continue;
        }
        const whole = parts;
        parts = [];
        handle(whole.filter((p): p is string => typeof p === "string").join(" "), whole.filter((p): p is Buffer => Buffer.isBuffer(p)));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    commands,
    stores,
    appends,
    state,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}
