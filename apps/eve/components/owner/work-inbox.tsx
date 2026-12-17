"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import type { WorkInboxView } from "@/lib/product/work-inbox";
import type { WorkLane } from "@/lib/product/work-state";
import { Empty } from "./primitives";
import { INBOX_REFRESH_TIMEOUT_MS, initialInboxRefresh, nextInboxRefresh } from "@/lib/product/work-inbox-refresh";
import { duplicateTitleIds, inboxFreshnessText, inboxViewState, uniqueWorkReferences, workRowContext, WORK_LANE_SCOPE } from "./work-inbox-model";
const lanes: WorkLane[] = ["Needs You", "Working", "Monitoring", "Completed", "Waiting", "Stopped", "Ready"];

/** One Work row per item. When several rows share a title, each shows a Work
 * ID reference that is unique among the shown rows and the Work's version, and
 * its link gets an accessible name that includes them. Unique titles keep the
 * title as the accessible name. No result text is shown: the inbox does not say
 * whether a retained result belongs to the current Work version. */
export function WorkList({ items, page = items }: { items: WorkInboxView["works"]; page?: WorkInboxView["works"] }) {
  const duplicates = duplicateTitleIds(page);
  const references = uniqueWorkReferences(page.filter(work => duplicates.has(work.id)).map(work => work.id));
  return <ul className="owner-list">{items.map(work => {
    const duplicate = duplicates.has(work.id);
    const context = duplicate ? workRowContext(work, references.get(work.id) ?? work.id) : null;
    return <li key={work.id} data-work-id={work.id} data-work-state={work.lane} data-work-ref={context?.reference} data-title-shared={duplicate ? "true" : undefined}>
      <div className="owner-row"><h3><Link href={`/work?kind=work&id=${encodeURIComponent(work.id)}`} aria-label={context?.accessibleName}>{work.title}</Link></h3><span className="owner-muted" data-work-status>{work.display.status}</span></div>
      {context && <p className="owner-muted" data-work-context>{context.text}</p>}
      {work.agentName && <p className="owner-muted">{work.agentName}</p>}
      <p>{work.display.summary}</p>
    </li>;
  })}</ul>;
}

/** States what a Work filter contains; shown for filters whose name is shared
 * with another page. */
export function WorkLaneScope({ lane }: { lane: WorkLane | "Active" }) {
  const scope = WORK_LANE_SCOPE[lane];
  if (!scope) return null;
  return <p className="owner-muted" data-work-lane-scope={lane}>{scope} <Link href="/needs-you">Open the Needs You page →</Link></p>;
}

/** Freshness of the shown Work. The time is when this browser received it. */
export function InboxFreshness({ viewState, receivedAt, formatTime = value => new Date(value).toLocaleString() }: { viewState: ReturnType<typeof inboxViewState>; receivedAt: number | null; formatTime?: (value: number) => string }) {
  const text = inboxFreshnessText(viewState, receivedAt === null ? null : formatTime(receivedAt));
  if (!text) return null;
  return viewState === "stale"
    ? <p role="status" className="owner-muted" data-work-inbox-stale data-received-at={receivedAt === null ? undefined : new Date(receivedAt).toISOString()}>{text}</p>
    : <p className="owner-muted" data-work-inbox-updated data-received-at={receivedAt === null ? undefined : new Date(receivedAt).toISOString()}>{text}</p>;
}

export function WorkInbox({ overview = false }: { overview?: boolean }) {
  const [refresh, setRefresh] = useState(initialInboxRefresh<WorkInboxView>);
  const { data, error, stale } = refresh;
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const setData = (_: null) => { setRefresh(initialInboxRefresh<WorkInboxView>()); setUpdatedAt(null); };
  const [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [lane, setLane] = useState<WorkLane | "Active">("Active");
  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("state");
    if (lanes.includes(requested as WorkLane)) setLane(requested as WorkLane);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    async function load() {
      if (busy) return;
      busy = true;
      try {
        const response = await fetch(`/api/work-inbox?offset=${offset}`, { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(INBOX_REFRESH_TIMEOUT_MS)]) });
        if (!response.ok) { if (!controller.signal.aborted) setRefresh(previous => nextInboxRefresh(previous, { ok: false, status: response.status })); return; }
        const next: WorkInboxView = await response.json();
        if (!Array.isArray(next?.works) || next.offset !== offset ||
            !Number.isSafeInteger(next.unavailableWorks) || next.unavailableWorks < 0 ||
            !(next.nextOffset === null || (Number.isSafeInteger(next.nextOffset) && next.nextOffset > offset)) ||
            !lanes.every(key => Number.isSafeInteger(next.counts?.[key]) && next.counts[key] >= 0) ||
            !next.works.every(work => typeof work?.id === "string" && work.id.trim() &&
              typeof work.title === "string" && lanes.includes(work.lane) &&
              typeof work.display?.status === "string" && typeof work.display.summary === "string" &&
              (work.agentName == null || typeof work.agentName === "string"))) {
          throw new Error("Invalid Work page");
        }
        if (!controller.signal.aborted) { setRefresh(previous => nextInboxRefresh(previous, { ok: true, data: next })); setUpdatedAt(Date.now()); }
      } catch { if (!controller.signal.aborted) setRefresh(previous => nextInboxRefresh(previous, { ok: false })); }
      finally { busy = false; }
    }
    const refresh = () => { if (document.visibilityState === "visible") void load(); };
    void load();
    const timer = setInterval(refresh, 10000);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { controller.abort(); clearInterval(timer); window.removeEventListener("online", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [offset, revision]);
  const workList = (items: WorkInboxView["works"]) => <WorkList items={items} page={data?.works}/>;
  const viewState = inboxViewState(refresh);
  const sections = [
    { title: "Work needs your attention", works: data?.works.filter(w => w.lane === "Needs You") ?? [] },
    { title: "In progress", works: data?.works.filter(w => ["Working", "Monitoring", "Waiting"].includes(w.lane)) ?? [] },
    { title: "Ready to review", works: data?.works.filter(w => w.lane === "Ready") ?? [] },
    { title: "Recently completed", works: data?.works.filter(w => w.lane === "Completed") ?? [] },
  ];
  return <section id="work-inbox" aria-label="Work" data-work-inbox data-state={viewState} aria-busy={viewState === "loading"}>
    {error === "signed-out" ? <div role="alert"><p>Your session ended.</p><Link href="/login">Sign in again →</Link></div>
      : error ? <div role="alert"><p>Work could not be refreshed.</p><button onClick={() => setRevision(v => v + 1)}>Try again</button></div> : !data ? <p role="status">Loading your Work…</p> : <>
      <InboxFreshness viewState={viewState} receivedAt={updatedAt}/>
      {data.unavailableWorks > 0 && <p role="status" className="owner-muted" data-work-inbox-unavailable>{data.unavailableWorks === 1 ? "1 Work item could not be shown." : `${data.unavailableWorks} Work items could not be shown.`}</p>}
      {overview ? sections.map(section => section.works.length > 0 && <section className="owner-today-section" key={section.title}><div className="owner-row"><h2>{section.title}</h2><Link href="/work">View all Work →</Link></div>{workList(section.works.slice(0, 3))}</section>) : <>
        <div className="owner-actions" role="group" aria-label="Filter Work by state">{(["Active", "Needs You", "Ready", "Completed", "Stopped"] as const).map(value => <button key={value} type="button" aria-pressed={lane === value} onClick={() => setLane(value)}>{value === "Ready" ? "Results" : value} ({value === "Active" ? data.counts.Working + data.counts.Monitoring + data.counts.Waiting : data.counts[value]})</button>)}</div>
        <WorkLaneScope lane={lane}/>
        {workList(data.works.filter(w => lane === "Active" ? ["Working", "Monitoring", "Waiting"].includes(w.lane) : w.lane === lane))}
        {!data.works.some(w => lane === "Active" ? ["Working", "Monitoring", "Waiting"].includes(w.lane) : w.lane === lane) && <Empty title="No matching Work on this page">Try another filter or check another page.</Empty>}
      </>}
      {!overview && <nav className="owner-actions" aria-label="Work pages">{offset > 0 && <button onClick={() => { setData(null); setOffset(Math.max(0, offset - 20)); }}>Newer Work</button>}{data.nextOffset !== null && <button onClick={() => { setData(null); setOffset(data.nextOffset!); }}>Older Work</button>}</nav>}
    </>}
  </section>;
}
