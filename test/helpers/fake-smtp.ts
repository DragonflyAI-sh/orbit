// A fake Gmail SMTP submission server for the sending tests (src/smtp.ts, src/email-send.ts): a real socket speaking the parts of SMTP
// the client uses (greeting, EHLO, AUTH PLAIN, MAIL, RCPT, DATA, RSET, QUIT). It records every connection and transaction so a test can
// prove what was (and was not) handed over. Plain TCP: the TLS layer is the real client's only difference.
import { connect, createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";

export type FakeSmtpTransaction = { from: string; rcpt: string[]; data?: string; accepted?: boolean };
export type FakeSmtpOptions = {
  user: string;
  pass: string;
  // Recipients the server refuses at RCPT (550).
  rejectRcpt?: string[];
  // The refusal line for a refused recipient (default: a 550 that does not repeat the address). Gmail's 553 5.1.3 repeats it.
  rejectRcptReply?: (address: string) => string;
  // The answer to the end of DATA: a code, or "hang" (no answer at all), or "drop" (close the connection without answering).
  endOfData?: number | "hang" | "drop";
  // Close the connection when this command arrives (before answering it).
  dropOn?: string;
};

export async function fakeSmtp(o: FakeSmtpOptions) {
  const state = {
    connections: 0,
    auths: [] as { user: string; ok: boolean }[],
    commands: [] as string[],
    transactions: [] as FakeSmtpTransaction[],
  };
  const sockets = new Set<Socket>();
  const server = createServer((sock) => {
    state.connections++;
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    let buf = "";
    let inData = false;
    let data = "";
    let authed = false;
    let tx: FakeSmtpTransaction | undefined;
    const say = (s: string) => sock.write(`${s}\r\n`);
    say("220 smtp.fake.example ESMTP ready");
    const line = (l: string) => {
      const verb = l.split(/[ :]/)[0]!.toUpperCase();
      state.commands.push(verb === "AUTH" ? "AUTH" : l.slice(0, 200));
      if (o.dropOn && verb === o.dropOn) return void sock.destroy();
      if (verb === "EHLO") return (sock.write("250-smtp.fake.example\r\n250-AUTH PLAIN LOGIN\r\n"), say("250 SMTPUTF8"));
      if (verb === "AUTH") {
        const [, mech, b64] = l.split(" ");
        const [, user, pass] = Buffer.from(b64 ?? "", "base64").toString("utf8").split("\0");
        const ok = mech === "PLAIN" && user === o.user && pass === o.pass;
        state.auths.push({ user: user ?? "", ok });
        authed = ok;
        return say(ok ? "235 2.7.0 Accepted" : "535-5.7.8 Username and Password not accepted.\r\n535 5.7.8 BadCredentials");
      }
      if (verb === "QUIT") return (say("221 2.0.0 closing"), sock.end());
      if (verb === "RSET") return ((tx = undefined), say("250 2.1.5 Flushed"));
      if (!authed) return say("530 5.7.0 Authentication Required");
      if (verb === "MAIL") {
        tx = { from: l.match(/<([^>]*)>/)?.[1] ?? "", rcpt: [] };
        return say("250 2.1.0 OK");
      }
      if (verb === "RCPT") {
        const r = l.match(/<([^>]*)>/)?.[1] ?? "";
        if (o.rejectRcpt?.includes(r)) return say(o.rejectRcptReply ? o.rejectRcptReply(r) : "550 5.1.1 The email account that you tried to reach does not exist.");
        tx?.rcpt.push(r);
        return say("250 2.1.5 OK");
      }
      if (verb === "DATA") {
        inData = true;
        data = "";
        return say("354 Go ahead");
      }
      say("502 5.5.1 Unrecognized command");
    };
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      for (;;) {
        if (inData) {
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          data += buf.slice(0, end + 2);
          buf = buf.slice(end + 5);
          inData = false;
          const done = { ...(tx ?? { from: "", rcpt: [] }), data: data.replace(/^\.\./gm, ".") };
          state.transactions.push(done);
          tx = undefined;
          if (o.endOfData === "hang") return;
          if (o.endOfData === "drop") return void sock.destroy();
          const code = o.endOfData ?? 250;
          done.accepted = code >= 200 && code < 300;
          say(code === 250 ? "250 2.0.0 OK 1700000000 fake-queue-id" : `${code} 5.7.1 Message rejected`);
          continue;
        }
        const i = buf.indexOf("\r\n");
        if (i < 0) return;
        const l = buf.slice(0, i);
        buf = buf.slice(i + 2);
        line(l);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    ...state,
    get connections() {
      return state.connections;
    },
    port,
    connect: () => connect(port, "127.0.0.1"),
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
