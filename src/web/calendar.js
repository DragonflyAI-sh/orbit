// Typed calendar results on the page (docs/calendar-results.md). The server sends each reply's calendar results as data
// (src/calendar-results.ts: an agenda or search grouped by day, suggested open times, or a proposed event), with links it built from
// trusted parts. This file draws them. It never parses the assistant's prose, never writes to a calendar, and writes every title,
// place and description with textContent: other people's writing is data, and nothing in it is loaded or run.
//
// window.orbitCalendar.parts(message, mk) returns keyed parts for the page's message renderer (index.html rawMessageParts).
(function () {
  "use strict";
  const GCAL = "https://calendar.google.com/calendar/";
  // Only a link on Google Calendar's own origin is drawn as a link; anything else is not a link at all.
  const safeUrl = (u) => (typeof u === "string" && u.startsWith(GCAL) && !/[\s"'<>]/.test(u) ? u : null);

  function linkNode(mk, l, extraClass) {
    const url = l && safeUrl(l.url);
    if (!url) return null;
    return mk("a", { className: `calbtn callink${extraClass ? ` ${extraClass}` : ""}`, href: url, target: "_blank", rel: "noopener noreferrer", textContent: String(l.label || "Open in Google Calendar"), title: String(l.hint || "") });
  }

  // Google Calendar's new-event form for an edited preview: the same fixed origin and the same four fields the server uses
  // (src/calendar-results.ts gcalHandoffLink). Nothing else from the plan goes into the link.
  function handoffUrl(p) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date) || !/^\d{2}:\d{2}$/.test(p.startTime) || !/^\d{2}:\d{2}$/.test(p.endTime)) return null;
    const title = String(p.title || "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (!title || p.endTime <= p.startTime) return null;
    const d = p.date.replace(/-/g, "");
    const u = new URL("https://calendar.google.com/calendar/render");
    u.searchParams.set("action", "TEMPLATE");
    u.searchParams.set("text", title);
    u.searchParams.set("dates", `${d}T${p.startTime.replace(":", "")}00/${d}T${p.endTime.replace(":", "")}00`);
    u.searchParams.set("ctz", p.zone);
    return u.toString();
  }

  // The same friendly format the server uses for a plan's When line (src/calendar-results.ts dayLabel/timeOf), from the edited
  // wall-clock values: "Thu, Dec 10, 11:30 AM – 12:30 PM". The time is formatted as a wall-clock time, so no zone math is needed.
  function friendlyWhen(date, startTime, endTime) {
    const day = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${date}T00:00:00Z`));
    const t = (hm) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" }).format(new Date(`1970-01-01T${hm}:00Z`));
    return `${day}, ${t(startTime)} – ${t(endTime)}`;
  }

  function notices(mk, r) {
    const out = [];
    if (r.summary) out.push(mk("div", { className: `calnote${r.availability === "apparent" ? " warnish" : ""}`, textContent: r.summary }));
    for (const n of r.notices || []) out.push(mk("div", { className: "calnote warnish", textContent: String(n) }));
    return out;
  }

  function eventRow(mk, it, multi) {
    const panel = mk("div", { className: "calpanel", hidden: true });
    const badges = [];
    if (it.allDay) badges.push("all day");
    if (it.recurring) badges.push("repeats");
    if (it.busy === "free") badges.push("free");
    if (it.busy === "tentative") badges.push("tentative");
    if (it.overlaps) badges.push("overlaps");
    const actions = mk("div", { className: "calactions" });
    const li = mk("li", { className: "calrow" },
      mk("div", { className: "calmeta" },
        mk("span", { className: "caltime", textContent: it.time || "" }),
        ...(multi && it.calendar ? [mk("span", { className: "calcal", textContent: it.calendar })] : []),
        ...badges.map((b) => mk("span", { className: `calbadge${b === "overlaps" ? " warnish" : ""}`, textContent: b }))),
      mk("div", { className: "caltitle", textContent: it.title || "(no title)" }),
      actions, panel);
    const show = mk("button", { type: "button", className: "calbtn", textContent: "Show details", ariaExpanded: "false" });
    show.onclick = () => {
      if (!panel.hidden) { panel.hidden = true; show.ariaExpanded = "false"; show.textContent = "Show details"; return; }
      const rows = [["When", `${it.heading || it.day || ""}${it.time ? `, ${it.time}` : ""}`], ["Calendar", it.calendar], ["Place", it.location], ["Repeats", it.recurring ? "Yes, this is one occurrence of a repeating event" : ""], ["Status", it.busy === "free" ? "Shown as free" : it.busy === "tentative" ? "Tentative" : ""]].filter(([, v]) => v);
      panel.replaceChildren(
        ...rows.map(([k, v]) => mk("div", { className: "calhdr" }, mk("span", { className: "calkey", textContent: `${k}: ` }), mk("span", { textContent: String(v) }))),
        ...(it.description ? [mk("pre", { className: "caltext", tabIndex: 0, textContent: it.description })] : []),
        mk("div", { className: "calnote", textContent: it.disconnected ? "This calendar is no longer connected, so there is no link." : "Event text is what people typed into the calendar; nothing from it is loaded." }));
      panel.hidden = false;
      show.ariaExpanded = "true";
      show.textContent = "Hide details";
    };
    actions.append(show);
    const l = linkNode(mk, it.link);
    if (l) actions.append(l);
    return li;
  }

  function agendaNode(mk, r) {
    const multi = (r.calendars || []).length > 1;
    const box = mk("section", { className: "calres", ariaLabel: r.kind === "search" ? "Calendar search results" : "Calendar agenda" });
    const head = mk("div", { className: "calhead" }, mk("h3", { className: "calheading", textContent: r.heading || "Calendar" }));
    const top = linkNode(mk, r.link);
    if (top) head.append(top);
    box.append(head);
    if (typeof r.count === "number" && r.count > 0) box.append(mk("div", { className: "calnote", textContent: `${r.count} event${r.count === 1 ? "" : "s"}${multi ? ` across ${r.calendars.map((c) => c.label).join(", ")}` : ""} · times in ${r.zone}` }));
    box.append(...notices(mk, r));
    if (r.empty) box.append(mk("div", { className: "calempty", textContent: r.empty }));
    for (const d of r.days || []) {
      const group = mk("div", { className: "calday" });
      const dh = mk("div", { className: "caldayhead" }, mk("h4", { className: "caldaytitle", textContent: d.heading || d.day }));
      const dl = (r.days.length > 1 || !top) ? linkNode(mk, d.link, "quiet") : null;
      if (dl) dh.append(dl);
      group.append(dh);
      const list = mk("ul", { className: "callist" });
      for (const it of d.items || []) list.append(eventRow(mk, { ...it, heading: d.heading }, multi));
      group.append(list);
      box.append(group);
    }
    return box;
  }

  function freeNode(mk, r) {
    const box = mk("section", { className: `calres${r.availability === "apparent" ? " partial" : ""}`, ariaLabel: "Suggested open times" });
    box.append(mk("div", { className: "calhead" }, mk("h3", { className: "calheading", textContent: r.heading || "Open times" })));
    if (r.window) box.append(mk("div", { className: "calnote", textContent: `${r.window} · times in ${r.zone}` }));
    box.append(...notices(mk, r));
    if (r.empty) box.append(mk("div", { className: "calempty", textContent: r.empty }));
    const list = mk("ul", { className: "callist" });
    for (const s of r.slots || []) {
      const actions = mk("div", { className: "calactions" });
      const l = linkNode(mk, s.link, "quiet");
      if (l) actions.append(l);
      list.append(mk("li", { className: "calrow" }, mk("div", { className: "calmeta" }, mk("span", { className: "caltime", textContent: `${s.heading} · ${s.time}` }), mk("span", { className: "calbadge", textContent: r.availability === "confirmed" ? "open" : "looks open" })), actions));
    }
    box.append(list);
    box.append(mk("div", { className: "calnote", textContent: "Suggestions only: nothing is booked. Ask ORBIT to plan one to review it." }));
    return box;
  }

  function planNode(mk, r) {
    const p = r.plan;
    const box = mk("section", { className: `calres plan${r.partial ? " partial" : ""}`, ariaLabel: "Proposed event, not saved" });
    box.append(mk("div", { className: "calhead" }, mk("h3", { className: "calheading", textContent: r.heading || "Proposed event (not saved)" })));
    const field = (k, v) => mk("div", { className: "calhdr" }, mk("span", { className: "calkey", textContent: `${k}: ` }), mk("span", { textContent: String(v) }));
    const view = mk("div", { className: "calplan" });
    const draw = () => view.replaceChildren(
      field("Title", p.title),
      field("Calendar", p.calendar),
      field("When", p.when),
      field("Time zone", p.zone),
      ...(p.location ? [field("Place", p.location)] : []),
      field("Guests", p.guests && p.guests.length ? p.guests.join(", ") : "None"),
      field("Invitations", p.invitations || "None sent."),
    );
    draw();
    box.append(view);
    for (const c of p.conflicts || []) box.append(mk("div", { className: "calnote warnish", textContent: `Overlaps: ${c}` }));
    box.append(...notices(mk, r));
    const actions = mk("div", { className: "calactions" });
    const live = mk("div", { className: "calstatus", role: "status", ariaLive: "polite" });
    let link = linkNode(mk, p.handoff);
    if (link) actions.append(link);
    if (p.handoff && safeUrl(p.handoff.url)) {
      // An editable preview: the owner can change the title and times before the handoff. Nothing is saved by ORBIT either way.
      const edit = mk("button", { type: "button", className: "calbtn", textContent: "Edit before review", ariaExpanded: "false" });
      const form = mk("div", { className: "calpanel calform", hidden: true });
      const title = mk("input", { type: "text", value: p.title, maxLength: 200, ariaLabel: "Title" });
      const date = mk("input", { type: "date", value: p.date, ariaLabel: "Date" });
      const start = mk("input", { type: "time", value: p.startTime, ariaLabel: "Start time" });
      const end = mk("input", { type: "time", value: p.endTime, ariaLabel: "End time" });
      const apply = mk("button", { type: "button", className: "calbtn primary", textContent: "Update preview" });
      const close = () => { form.hidden = true; edit.ariaExpanded = "false"; edit.focus(); };
      form.onkeydown = (e) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
      apply.onclick = () => {
        const next = { ...p, title: title.value, date: date.value, startTime: start.value, endTime: end.value };
        const url = handoffUrl(next);
        if (!url) { live.textContent = "Check the title and times: ORBIT plans same-day events only, so the end must be after the start and before midnight."; live.classList.add("bad"); return; }
        Object.assign(p, next, { when: friendlyWhen(date.value, start.value, end.value), conflicts: [] });
        draw();
        link.href = url;
        live.classList.remove("bad");
        live.textContent = "Preview updated. Overlaps were checked for the original time only; ask ORBIT to plan again to re-check.";
        close();
      };
      const lbl = (t, el) => mk("label", { className: "calfield" }, mk("span", { textContent: t }), el);
      form.append(lbl("Title", title), lbl("Date", date), lbl("Start", start), lbl("End", end), mk("div", { className: "calactions" }, apply));
      edit.onclick = () => { if (form.hidden) { form.hidden = false; edit.ariaExpanded = "true"; title.focus(); } else close(); };
      actions.append(edit);
      box.append(actions, form);
    } else box.append(actions);
    box.append(mk("div", { className: "calnote", textContent: "Not saved. ORBIT can read your calendars but cannot add, change or cancel events, and sends no invitations." }));
    box.append(live);
    return box;
  }

  function resultNode(r, mk) {
    if (r.kind === "free") return freeNode(mk, r);
    if (r.kind === "plan" && r.plan) return planNode(mk, r);
    return agendaNode(mk, r);
  }

  function parts(m, mk) {
    if (!m || !Array.isArray(m.calendar)) return [];
    return m.calendar.filter((r) => r && typeof r.key === "string" && typeof r.kind === "string").map((r) => ({ key: `calendar:${r.key}`, sig: JSON.stringify(r), build: () => resultNode(r, mk) }));
  }

  globalThis.orbitCalendar = { parts, safeUrl, handoffUrl, friendlyWhen };
})();
