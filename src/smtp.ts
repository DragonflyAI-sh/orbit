// A small SMTP submission client for confirmed email sending (src/email-send.ts, docs/email-sending.md): just what one message
// needs, with no dependency. One connection per operation over implicit TLS to smtp.gmail.com:465 (Gmail's supported submission
// endpoint), authenticated with the same app password the IMAP integration already holds. Commands are sent one at a time (no
// pipelining) and every reply has a deadline, and so does the whole operation.
//
// Outcomes are reported exactly, never guessed:
//   accepted  the provider answered 2xx to the end of DATA: it took the message for delivery. That is NOT delivery.
//   rejected  the provider refused it (auth, MAIL, a RCPT, DATA or the message): it was not taken.
//   not_sent  the connection failed before the end of the message was written: the provider cannot have accepted it.
//   unknown   the end of the message was written but no reply arrived (timeout, reset): it may or may not have been accepted.
// Nothing here retries. The credential and the message bytes are never logged or put in an error.
import { connect as tlsConnect } from "node:tls";
import type { Duplex } from "node:stream";

export type SmtpConnect = () => Duplex;
export const gmailSmtpConnect: SmtpConnect = () => tlsConnect({ host: "smtp.gmail.com", port: 465, servername: "smtp.gmail.com", minVersion: "TLSv1.2" });

export type SmtpOutcome =
  | { outcome: "accepted"; code: number; reply: string }
  | { outcome: "rejected"; stage: SmtpStage; code: number; reply: string }
  | { outcome: "not_sent"; stage: SmtpStage; reason: string }
  | { outcome: "unknown"; stage: "end-of-data"; reason: string };
export type SmtpStage = "connect" | "greeting" | "ehlo" | "auth" | "mail" | "rcpt" | "data" | "end-of-data" | "quit";

export class SmtpError extends Error {
  readonly stage: SmtpStage;
  readonly code?: number;
  constructor(message: string, stage: SmtpStage, code?: number) {
    super(message);
    this.stage = stage;
    this.code = code;
  }
}

const DEFAULT_DEADLINE_MS = 30_000;
const STEP_MS = 20_000;
// Provider reply text can carry addresses and queue ids; keep a short, single-line, printable piece only.
const tidy = (s: string) => s.replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 200);

// Lines that begin with "." get another "." (RFC 5321 4.5.2), and the message ends with CRLF "." CRLF.
export function dotStuff(raw: Buffer): Buffer {
  let text = raw.toString("latin1").replace(/\r?\n/g, "\r\n");
  if (!text.endsWith("\r\n")) text += "\r\n";
  text = text.replace(/^\./gm, "..");
  return Buffer.from(`${text}.\r\n`, "latin1");
}

type Reply = { code: number; text: string };

// One connection: reads multi-line replies ("250-...", "250 ...") and writes commands. `closed` says why the socket went away.
function conversation(sock: Duplex) {
  let buf = "";
  let lines: string[] = [];
  let waiter: { resolve: (r: Reply) => void; reject: (e: Error) => void } | undefined;
  let closed: string | undefined;
  const queue: Reply[] = [];
  const deliver = () => {
    while (queue.length && waiter) {
      const w = waiter;
      waiter = undefined;
      w.resolve(queue.shift()!);
    }
  };
  sock.on("data", (chunk: Buffer) => {
    buf += chunk.toString("latin1");
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      const m = line.match(/^(\d{3})([ -])(.*)$/);
      if (!m) {
        lines = [];
        queue.push({ code: 0, text: tidy(line) });
        continue;
      }
      lines.push(m[3]!);
      if (m[2] === " ") {
        queue.push({ code: Number(m[1]), text: tidy(lines.join(" ")) });
        lines = [];
      }
    }
    deliver();
  });
  const fail = (why: string) => {
    if (closed) return;
    closed = why;
    if (waiter) {
      const w = waiter;
      waiter = undefined;
      w.reject(new Error(why));
    }
  };
  sock.on("error", (e: Error & { code?: string }) => fail(`connection error${e.code ? ` (${e.code})` : ""}`));
  sock.on("close", () => fail("the connection closed"));
  sock.on("end", () => fail("the server ended the connection"));
  return {
    read(ms: number): Promise<Reply> {
      if (queue.length) return Promise.resolve(queue.shift()!);
      if (closed) return Promise.reject(new Error(closed));
      return new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiter = undefined;
          reject(new Error(`no reply within ${Math.round(ms / 1000)} s`));
        }, ms);
        waiter = {
          resolve: (r) => (clearTimeout(timer), resolve(r)),
          reject: (e) => (clearTimeout(timer), reject(e)),
        };
      });
    },
    write(data: string | Buffer): Promise<void> {
      if (closed) return Promise.reject(new Error(closed));
      return new Promise<void>((resolve, reject) => sock.write(data, (err) => (err ? reject(err) : resolve())));
    },
    get closed() {
      return closed;
    },
  };
}

type Conv = ReturnType<typeof conversation>;

async function step(c: Conv, stage: SmtpStage, line: string | undefined, want: (code: number) => boolean, ms: number): Promise<Reply> {
  if (line !== undefined) await c.write(`${line}\r\n`);
  const r = await c.read(ms);
  if (!want(r.code)) throw new SmtpError(`${stage} refused: ${r.code} ${r.text}`, stage, r.code);
  return r;
}

async function open(connect: SmtpConnect, address: string, password: string, ms: number): Promise<{ c: Conv; sock: Duplex }> {
  const sock = connect();
  const c = conversation(sock);
  try {
    await step(c, "greeting", undefined, (n) => n === 220, ms);
    const domain = address.split("@")[1]?.replace(/[^A-Za-z0-9.-]/g, "") || "localhost";
    await step(c, "ehlo", `EHLO ${domain}`, (n) => n === 250, ms);
    const plain = Buffer.from(`\0${address}\0${password}`, "utf8").toString("base64");
    await step(c, "auth", `AUTH PLAIN ${plain}`, (n) => n === 235, ms);
    return { c, sock };
  } catch (e) {
    sock.destroy();
    throw e;
  }
}

const bye = async (c: Conv, sock: Duplex) => {
  try {
    if (!c.closed) await step(c, "quit", "QUIT", () => true, 3000);
  } catch {
    /* the outcome is already known */
  } finally {
    sock.destroy();
  }
};

function withDeadline<T>(ms: number, work: Promise<T>, onTimeout: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        resolve(onTimeout());
      } catch (e) {
        reject(e);
      }
    }, ms);
    work.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
}

// Signs in and signs out: the check that sending can work, without a MAIL command (nothing can be sent by it).
export async function smtpCheck(connect: SmtpConnect, address: string, password: string, deadlineMs = DEFAULT_DEADLINE_MS): Promise<void> {
  let sock: Duplex | undefined;
  const work = (async () => {
    const o = await open(connect, address, password, Math.min(STEP_MS, deadlineMs));
    sock = o.sock;
    await bye(o.c, o.sock);
  })();
  await withDeadline(deadlineMs, work.then(() => undefined), () => {
    sock?.destroy();
    throw new SmtpError("the sending check timed out", "connect");
  });
}

// Submits one message to exactly `rcpt` (the envelope recipients) from `from`. Every recipient must be accepted before DATA: if the
// provider refuses any one of them, the transaction is reset and nothing is sent, so the message never reaches a subset.
export async function smtpSend(connect: SmtpConnect, account: { address: string; password: string }, envelope: { from: string; rcpt: string[] }, raw: Buffer, deadlineMs = DEFAULT_DEADLINE_MS): Promise<SmtpOutcome> {
  let stage: SmtpStage = "connect";
  let endWritten = false;
  let sock: Duplex | undefined;
  const ms = Math.min(STEP_MS, deadlineMs);
  const work = (async (): Promise<SmtpOutcome> => {
    let c: Conv;
    try {
      const o = await open(connect, account.address, account.password, ms);
      c = o.c;
      sock = o.sock;
    } catch (e) {
      if (e instanceof SmtpError && e.code) return { outcome: "rejected", stage: e.stage, code: e.code, reply: e.message };
      return { outcome: "not_sent", stage: e instanceof SmtpError ? e.stage : "connect", reason: e instanceof Error ? e.message : "connection failed" };
    }
    try {
      stage = "mail";
      await step(c, "mail", `MAIL FROM:<${envelope.from}>`, (n) => n === 250, ms);
      stage = "rcpt";
      for (const r of envelope.rcpt) await step(c, "rcpt", `RCPT TO:<${r}>`, (n) => n === 250 || n === 251, ms);
      stage = "data";
      await step(c, "data", "DATA", (n) => n === 354, ms);
      stage = "end-of-data";
      const payload = dotStuff(raw);
      // The last bytes (".\r\n") are what complete the message: until they are written the provider cannot accept it.
      await c.write(payload.subarray(0, payload.length - 3));
      endWritten = true;
      await c.write(payload.subarray(payload.length - 3));
      const done = await c.read(ms);
      if (done.code >= 200 && done.code < 300) {
        await bye(c, sock!);
        return { outcome: "accepted", code: done.code, reply: done.text };
      }
      await bye(c, sock!);
      return done.code ? { outcome: "rejected", stage: "end-of-data", code: done.code, reply: done.text } : { outcome: "unknown", stage: "end-of-data", reason: "the reply could not be read" };
    } catch (e) {
      const why = e instanceof Error ? e.message : "failed";
      if (e instanceof SmtpError && e.code) {
        if (!c.closed) {
          try {
            await step(c, stage, "RSET", () => true, 3000);
          } catch {
            /* nothing was sent either way */
          }
        }
        await bye(c, sock!);
        return { outcome: "rejected", stage: e.stage, code: e.code, reply: e.message };
      }
      sock?.destroy();
      return endWritten ? { outcome: "unknown", stage: "end-of-data", reason: why } : { outcome: "not_sent", stage, reason: why };
    }
  })();
  return withDeadline(deadlineMs, work, () => {
    sock?.destroy();
    return endWritten ? { outcome: "unknown", stage: "end-of-data", reason: `no reply within ${Math.round(deadlineMs / 1000)} s` } : { outcome: "not_sent", stage, reason: `timed out after ${Math.round(deadlineMs / 1000)} s` };
  });
}
