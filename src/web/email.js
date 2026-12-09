// Typed email results on the page (docs/email-results.md). The server sends each reply's email results as data (src/email-results.ts:
// a single message, or a group from a search), with the actions the provider supports for each. This file draws them and carries out
// the actions through the owner-only /email/* routes. It never parses the assistant's prose, never sends mail, and writes every
// sender, subject and message text with textContent: other people's writing is data, and nothing in it is loaded or run.
//
// window.orbitEmail.parts(message, mk, conv) returns keyed parts for the page's message renderer (index.html rawMessageParts).
// `conv`: { id: "thread:<uuid>" | "assistant", refresh() } — where the message is, and how to redraw it after an action.
(function () {
  "use strict";
  const GMAIL = "https://mail.google.com/";
  // Only a link the server built on Gmail's own origin is drawn as a link; anything else is not a link at all.
  const safeUrl = (u) => (typeof u === "string" && u.startsWith(GMAIL) && !/[\s"'<>]/.test(u) ? u : null);

  async function post(path, body) {
    try {
      const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      let data = {};
      try { data = await res.json(); } catch { /* not JSON */ }
      return { ok: res.ok, status: res.status, data };
    } catch {
      return { ok: false, status: 0, data: { error: "ORBIT could not be reached. Nothing was changed." } };
    }
  }

  function copyButton(mk, label, text, status) {
    return mk("button", { type: "button", className: "embtn", textContent: label, onclick: async () => {
      try { await navigator.clipboard.writeText(text); status(`Copied: ${text}`); } catch { status(`Copy this into Gmail's search box: ${text}`); }
    } });
  }
  // A Gmail control (docs/email-results.md, "Gmail links"). Every Gmail navigation link is labelled "Open in Gmail". Which URL it
  // opens is the server's choice and is not changed here: a validated route to that exact message (`kind: "message"`), or else the
  // account-bound Gmail search, whose fallback says so in its supporting text (tooltip and accessible description), never in the
  // label. With no trusted link, the exact search to copy.
  const GMAIL_LABEL = "Open in Gmail";
  function gmailControl(mk, g, status) {
    if (!g) return null;
    const url = safeUrl(g.url);
    if (!url) return g.search ? copyButton(mk, "Copy Gmail search", g.search, status) : null;
    const direct = g.kind === "message" && g.verified === true;
    const title = direct ? "Opens this message in Gmail, in the account it was read from" : `Opens Gmail's search ${g.search} in the account this was read from. It does not open the message directly.`;
    return mk("a", { className: "embtn emlink", href: url, target: "_blank", rel: "noopener noreferrer", textContent: GMAIL_LABEL, title });
  }

  // "Labels added" (docs/email-results.md): after Gmail labels were added (by a click or automatically), a short summary in the
  // reply's normal flow, never inside Details: one line per label with its "Open in Gmail" link (Gmail opened at that label, in the
  // account it was added in), and a plain note when some of it did not happen. Label names are the owner's own: textContent only.
  // `s.grouped` (16 or more distinct emails): each label also says how many of the emails it is on (an email with two labels counts
  // under each), and the title counts each email once.
  // `s.labels[].markRead`: each label also has a "Mark as Read" link (Gmail's search for that label, in Gmail; display only).
  const MARK_READ_LABEL = "Mark as Read";
  const emails = (n) => `${n} email${n === 1 ? "" : "s"}`;
  function labelsNode(s, mk) {
    const n = s.labels.length;
    const box = mk("section", { className: "emailres emlabels", ariaLabel: "Labels added in Gmail" });
    if (n) {
      const head = n === 1 ? `Added the label "${s.labels[0].name}"` : `Added ${n} labels`;
      // "of M": every message the organization collected (all pages), when it is more than were labelled.
      const of = typeof s.processed === "number" && s.processed > s.messages ? ` of ${s.processed}` : "";
      const count = s.messages > 0 ? (of ? ` to ${s.messages}${of} emails.` : ` to ${emails(s.messages)}.`) : ".";
      box.append(mk("div", { className: "emhead" }, mk("span", { className: "emtitle", textContent: `${head}${count}` })));
      const list = mk("ul", { className: "emlist" });
      for (const l of s.labels) {
        const url = l.gmail ? safeUrl(l.gmail.url) : null;
        const row = mk("li", { className: "emrow emlabel" }, mk("span", { className: "emlabelname", textContent: l.name }));
        if (s.grouped && typeof l.count === "number") row.append(mk("span", { className: "emcount", textContent: ` · ${emails(l.count)}` }));
        if (url) {
          row.append(mk("span", { className: "emsep", textContent: " — ", ariaHidden: "true" }));
          const a = mk("a", { className: "embtn emlink", href: url, target: "_blank", rel: "noopener noreferrer", textContent: GMAIL_LABEL, title: `Opens Gmail showing the emails labelled "${l.name}"` });
          a.setAttribute("aria-label", `${l.name} — ${GMAIL_LABEL}`);
          row.append(a);
        }
        // "Mark as Read": Gmail's search for exactly this label (server-built, gmailMarkReadLink), to review these emails and mark
        // them read in Gmail. It only opens Gmail; nothing is marked read from here.
        const review = safeUrl(l.markRead);
        if (review) {
          row.append(mk("span", { className: "emsep", textContent: " · ", ariaHidden: "true" }));
          const a = mk("a", { className: "embtn emlink emmarkread", href: review, target: "_blank", rel: "noopener noreferrer", textContent: MARK_READ_LABEL, title: `Opens Gmail's search for the emails labelled "${l.name}", to review them and mark them read in Gmail. Nothing is marked read from here.` });
          a.setAttribute("aria-label", `${l.name} — ${MARK_READ_LABEL}`);
          row.append(a);
        }
        list.append(row);
      }
      box.append(list);
    }
    if (s.note) box.append(mk("div", { className: "emnote", role: "note", textContent: s.note }));
    return box;
  }

  // A large result (docs/email-results.md, "Large results"): the server sent label groups instead of messages. One row per Gmail
  // label with how many of the emails carry it and its "Open in Gmail" label link, then "Untagged" (labels read, none of the owner's)
  // and a plain note for emails whose labels were not checked. No email rows, senders or subjects.
  function groupedNode(r, mk, ref, status, markIds) {
    const g = r.grouped;
    const box = mk("section", { className: "emailres emgrouped", ariaLabel: "Email search results, grouped by label" });
    const head = mk("div", { className: "emhead" }, mk("span", { className: "emtitle", textContent: `${r.query ? `"${r.query}"` : "Email"}: ${emails(g.messages)}, grouped by label${r.unreadIds && r.unreadIds.length ? ` · ${r.unreadIds.length} unread` : ""}` }));
    const search = gmailControl(mk, r.search, status);
    if (search) head.append(search);
    box.append(head);
    if (r.stale === "account") box.append(mk("div", { className: "emnote", textContent: "Read from a different Gmail account than the one connected now: its actions and links are off. Ask again to list this account's mail." }));
    const list = mk("ul", { className: "emlist emgroups" });
    for (const x of g.groups || []) {
      const row = mk("li", { className: "emrow emlabelgroup" }, mk("span", { className: "emlabelname", textContent: x.name }), mk("span", { className: "emcount", textContent: ` · ${emails(x.count)}` }));
      const url = x.gmail ? safeUrl(x.gmail.url) : null;
      if (url) {
        row.append(mk("span", { className: "emsep", textContent: " — ", ariaHidden: "true" }));
        const a = mk("a", { className: "embtn emlink", href: url, target: "_blank", rel: "noopener noreferrer", textContent: GMAIL_LABEL, title: `Opens Gmail showing the emails labelled "${x.name}"` });
        a.setAttribute("aria-label", `${x.name} — ${GMAIL_LABEL}`);
        row.append(a);
      }
      list.append(row);
    }
    if (g.untagged) list.append(mk("li", { className: "emrow emlabelgroup emuntagged" }, mk("span", { className: "emlabelname", textContent: "Untagged" }), mk("span", { className: "emcount", textContent: ` · ${emails(g.untagged)}` })));
    if (list.childElementCount) box.append(list);
    if (g.unknown) box.append(mk("div", { className: "emnote", textContent: `${g.groups && g.groups.length || g.untagged ? "Labels not checked for" : "Labels were not checked for these"} ${emails(g.unknown)}. Ask me to sort them by label to see where they go.` }));
    const caps = r.capabilities || {};
    if (caps.markRead && r.unreadIds && r.unreadIds.length) {
      const n = r.unreadIds.length;
      const btn = mk("button", { type: "button", className: "embtn", textContent: `Mark ${n} unread as read` });
      btn.onclick = async () => { btn.disabled = true; await markIds(r.unreadIds.slice(), "unread", `Marking the ${n} unread message${n === 1 ? "" : "s"} in this result as read`); btn.disabled = false; };
      box.append(mk("div", { className: "emactions emgroup" }, btn, mk("span", { className: "emnote", textContent: "Only the unread emails in this result; nothing else in the mailbox." })));
    }
    return box;
  }

  function resultNode(r, m, mk, conv) {
    const ref = { conversation: conv.id, message: m.id, result: r.key, account: r.account };
    const live = mk("div", { className: "emstatus", role: "status", ariaLive: "polite" });
    const status = (t, bad) => { live.textContent = t; live.classList.toggle("bad", Boolean(bad)); };
    const caps = r.capabilities || {};
    const box = mk("section", { className: "emailres", ariaLabel: r.kind === "group" ? "Email search results" : "Email message" });
    const rows = new Map();

    const head = mk("div", { className: "emhead" });
    if (r.kind === "group") {
      const shown = r.items.length;
      head.append(mk("span", { className: "emtitle", textContent: `${r.query ? `"${r.query}"` : "Email"}: ${shown} shown${typeof r.total === "number" && r.total > shown ? ` of ${r.total}` : ""}${r.unreadIds && r.unreadIds.length ? ` · ${r.unreadIds.length} unread` : ""}` }));
      const g = gmailControl(mk, r.search, status);
      if (g) head.append(g);
    } else head.append(mk("span", { className: "emtitle", textContent: "Email" }));
    box.append(head);
    if (r.stale === "account") box.append(mk("div", { className: "emnote", textContent: "Read from a different Gmail account than the one connected now: its actions and links are off. Ask again to list this account's mail." }));

    const markIds = async (ids, scope, label) => {
      status(`${label}…`);
      const out = await post("/email/mark-read", { ...ref, ids, scope });
      const d = out.data || {};
      if (out.status === 202 && d.status === "pending-confirmation") { status("Nothing has been marked yet: a confirmation card is waiting in this conversation."); conv.refresh(); return; }
      if (d.status === "already-read") { for (const id of ids) setRead(id); status(d.note || "Already read. Nothing was changed."); return; }
      if (d.status === "done" || d.status === "failed") {
        const per = (d.outcome && Array.isArray(d.outcome.messages)) ? d.outcome.messages : [];
        for (const x of per) if (x && (x.outcome === "marked" || x.outcome === "already-read")) setRead(x.id);
        status((d.outcome && (d.outcome.note || d.outcome.error)) || (out.ok ? "Done." : "It did not complete."), !out.ok);
        conv.refresh();
        return;
      }
      status(d.error || `It did not complete (HTTP ${out.status}). Nothing was changed.`, true);
    };
    const setRead = (id) => {
      const row = rows.get(id);
      if (!row) return;
      row.badge.textContent = "read";
      row.badge.className = "embadge";
      if (row.mark) row.mark.remove();
    };

    if (r.kind === "group" && r.grouped) {
      const box = groupedNode(r, mk, ref, status, markIds);
      box.append(live);
      return box;
    }

    const list = mk("ul", { className: "emlist" });
    for (const it of r.items) {
      const badge = mk("span", { className: it.unread ? "embadge unread" : "embadge", textContent: it.unread ? "unread" : "read" });
      const panel = mk("div", { className: "empanel", hidden: true });
      const actions = mk("div", { className: "emactions" });
      const li = mk("li", { className: "emrow" },
        mk("div", { className: "emmeta" }, mk("span", { className: "emfrom", textContent: it.from || "(no sender)" }), badge, mk("span", { className: "emwhen", textContent: it.when || "" })),
        mk("div", { className: "emsubj", textContent: it.subject }),
        actions, panel);
      const row = { badge, mark: null };
      rows.set(it.id, row);
      const openPanel = (...kids) => { panel.replaceChildren(...kids); panel.hidden = false; };
      if (caps.show) {
        const btn = mk("button", { type: "button", className: "embtn", textContent: "Show", ariaExpanded: "false" });
        btn.onclick = async () => {
          if (!panel.hidden && panel.dataset.kind === "show") { panel.hidden = true; btn.ariaExpanded = "false"; btn.textContent = "Show"; return; }
          btn.disabled = true;
          status("Reading the message (it stays unread)…");
          const out = await post("/email/show", { ...ref, id: it.id });
          btn.disabled = false;
          if (!out.ok) { status(out.data.error || "It could not be read.", true); return; }
          const x = out.data.message || {};
          const meta = [["From", x.from], ["To", x.to], ["Cc", x.cc], ["Date", x.date], ["Subject", x.subject]].filter(([, v]) => v);
          panel.dataset.kind = "show";
          openPanel(
            mk("div", { className: "emnote", textContent: `${x.unread ? "Still unread: showing it did not mark it read. " : ""}Plain text only; nothing from the message is loaded. It is other people's writing.` }),
            ...meta.map(([k, v]) => mk("div", { className: "emhdr" }, mk("span", { className: "emkey", textContent: `${k}: ` }), mk("span", { textContent: String(v) }))),
            mk("pre", { className: "emtext", tabIndex: 0, textContent: x.text || "(no readable text)" }),
            ...(Array.isArray(x.attachments) && x.attachments.length ? [mk("div", { className: "emhdr", textContent: `Attachments (not opened): ${x.attachments.map((a) => (a && a.name) || String(a)).join(", ")}` })] : []),
            ...(x.truncated ? [mk("div", { className: "emnote", textContent: String(x.truncated) })] : []),
          );
          btn.ariaExpanded = "true";
          btn.textContent = "Hide";
          status("");
        };
        actions.append(btn);
      }
      if (caps.draftReply) {
        const btn = mk("button", { type: "button", className: "embtn", textContent: "Draft reply" });
        btn.onclick = () => {
          const ta = mk("textarea", { className: "emreply", rows: 5, maxLength: 50000, ariaLabel: `Reply to ${it.from || "the sender"}` });
          const save = mk("button", { type: "button", className: "embtn primary", textContent: "Save draft" });
          const cancel = mk("button", { type: "button", className: "embtn", textContent: "Cancel" });
          const close = () => { panel.hidden = true; panel.replaceChildren(); btn.focus(); };
          cancel.onclick = close;
          ta.onkeydown = (e) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
          save.onclick = async () => {
            if (!ta.value.trim()) { status("Write the reply first. Nothing was saved.", true); ta.focus(); return; }
            save.disabled = true;
            status("Saving the draft (it is never sent)…");
            const out = await post("/email/draft", { ...ref, id: it.id, body: ta.value });
            save.disabled = false;
            if (!out.ok) { status(out.data.error || "The draft was not saved.", true); return; }
            const dr = out.data.draft || {};
            panel.replaceChildren(mk("div", { className: "emnote", textContent: `Saved in Gmail Drafts as a reply in the same thread, to ${dr.to || "the sender"}, subject "${dr.subject || ""}". Not sent: send it from Gmail.` }));
            status("Draft saved. Not sent.");
          };
          panel.dataset.kind = "draft";
          openPanel(mk("label", { className: "emnote", textContent: `Reply to ${it.from || "the sender"} · "${it.subject}". Saved as a Gmail draft only; ORBIT never sends it.` }), ta, mk("div", { className: "emactions" }, save, cancel));
          ta.focus();
        };
        actions.append(btn);
      }
      if (caps.markRead && it.unread) {
        const btn = mk("button", { type: "button", className: "embtn", textContent: "Mark as read" });
        btn.onclick = async () => { btn.disabled = true; await markIds([it.id], "one", "Marking this message as read"); btn.disabled = false; };
        row.mark = btn;
        actions.append(btn);
      }
      const g = caps.openInGmail || (it.gmail && it.gmail.search) ? gmailControl(mk, it.gmail, status) : null;
      if (g) actions.append(g);
      list.append(li);
    }
    box.append(list);
    if (r.kind === "group" && caps.markRead && r.unreadIds && r.unreadIds.length) {
      const n = r.unreadIds.length;
      const btn = mk("button", { type: "button", className: "embtn", textContent: `Mark ${n} shown unread as read` });
      btn.onclick = async () => { btn.disabled = true; await markIds(r.unreadIds.slice(), "unread", `Marking the ${n} shown unread message${n === 1 ? "" : "s"} as read`); btn.disabled = false; };
      box.append(mk("div", { className: "emactions emgroup" }, btn, mk("span", { className: "emnote", textContent: "Only the messages shown above as unread; nothing else in the mailbox." })));
    }
    box.append(live);
    return box;
  }

  function parts(m, mk, conv) {
    if (!m || !conv || !conv.id) return [];
    const out = Array.isArray(m.email) ? m.email.filter((r) => r && typeof r.key === "string" && Array.isArray(r.items)).map((r) => ({ key: `email:${r.key}`, sig: JSON.stringify(r), build: () => resultNode(r, m, mk, conv) })) : [];
    const s = m.labelsAdded;
    if (s && Array.isArray(s.labels) && (s.labels.length || s.note)) out.push({ key: "email:labels", sig: JSON.stringify(s), build: () => labelsNode(s, mk) });
    return out;
  }

  globalThis.orbitEmail = { parts, safeUrl };
})();
