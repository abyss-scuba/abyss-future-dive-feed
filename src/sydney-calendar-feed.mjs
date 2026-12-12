// The public calendar holds a limited window. Retain the full DS360 schedule
// for later dates and only join on the same validated departure.
import { DateTime } from "luxon";
import { parseWidgetRow, ZONE } from "./helpscout-calendar.mjs";

export const CALENDAR_URL = "https://abyss-sydney-calendar-test.peter-536.workers.dev/calendar.json";
const HOST = "https://www.abyss.com.au";
const MAX_AGE = 30 * 60_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function fresh(value, now, age) {
  const delta = now.toMillis() - Date.parse(value);
  return Number.isFinite(delta) && delta >= -60_000 && delta <= age;
}

export function calendarDepartures(feed, now) {
  const s = feed?.sources?.["3856"];
  const ttl = Math.min(feed?.maxAgeMs || 0, MAX_AGE);
  if (feed?.schemaVersion !== 1 || feed.mode !== "scheduled" || feed.timezone !== ZONE ||
      feed.currency !== "AUD" || !["ok","partial"].includes(feed.status) || !Array.isArray(feed.events) ||
      s?.kind !== "charter" || String(s.widgetId) !== "3856" || s.status !== "ok" ||
      s.complete !== true || s.coverage?.complete !== true || !(ttl > 0) ||
      !fresh(feed.checkedAt, now, ttl) || !fresh(s.checkedAt, now, ttl)) {
    throw new Error("Incomplete or outdated Sydney calendar feed");
  }
  const index = new Map();
  const duplicate = new Set();
  for (const item of feed.events) {
    if (String(item?.sourceWidgetId) !== "3856" || item.category !== "charter" ||
        item.dateStatus !== "consistent" || item.detailStartDateISO !== item.dateISO ||
        !fresh(item.checkedAt, now, ttl) || !/^\d+$/.test(item.id) ||
        !/^\d{4}-\d\d-\d\d$/.test(item.dateISO) || !/^\d{4}-\d\d-\d\d$/.test(item.endDateISO) ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(item.time) || !item.name || !item.dest) continue;
    const id = String(item.id);
    if (index.has(id)) { duplicate.add(id); continue; }
    let url;
    try { url = new URL(item.link); } catch { continue; }
    if (url.origin !== HOST || url.username || url.password || url.hash ||
        !url.pathname.startsWith("/charters/") || [...url.searchParams.keys()].join() !== "q") continue;
    const start = DateTime.fromISO(item.dateISO + "T" + item.time, {zone: ZONE, locale:"en-US"});
    const end = DateTime.fromISO(item.endDateISO, {zone: ZONE, locale:"en-US"});
    if (!start.isValid || !end.isValid || start.toFormat("HH:mm") !== item.time) continue;
    const { event } = parseWidgetRow({
      startDate:start.toFormat("dd LLL yyyy"), endDate:end.toFormat("dd LLL yyyy"),
      detailStart:start.toFormat("dd LLL yyyy h:mm a"), label:item.name,
      detailText:item.descFull || "", bookingUrl:url.href
    }, {kind:"charter"});
    if (!event || event.id !== id) continue;
    index.set(id, {event, item});
  }
  for (const id of duplicate) index.delete(id);
  if (!index.size) throw new Error("No usable charter dates in the calendar");
  return index;
}

// Follow the calendar's public boat link in HTML-only mode. No form submission,
// browser session, third-party redirect, checkout or availability publication.
export function fareLink(event, item) {
  if (event.category !== "boat dive" || item.type !== "boat" || item.clubOnly ||
      item.availablePlaces <= 0 || !Number.isInteger(item.availablePlaces) ||
      event.title !== item.dest || event.startDate !== event.endDate) return null;
  const u = new URL(event.bookingUrl);
  const price = String(item.price || "").replace(/^\$/, "");
  if (u.origin !== HOST || u.username || u.password || u.hash ||
      u.pathname !== "/charters/boat-dives" || [...u.searchParams.keys()].join() !== "q" ||
      !/^\d{1,6}\.\d{2}$/.test(price) || Number(price) <= 0) return null;
  return u.href + "&boat_date=" + encodeURIComponent(event.startDate) +
    "&boat_time=" + encodeURIComponent(event.startTime) + "&boat_price=" + price +
    "&boat_site=" + encodeURIComponent(event.title);
}

export function fareCount(markup, event) {
  const summary = markup.match(/<main\b[^>]*\bid="boat-main"[^>]*>\s*<section>([\s\S]*?)<\/section>/i)?.[1];
  if (!summary || !summary.includes('id="cart_btn_' + event.id + '"')) return null;
  const heading = summary.match(/<h1>([^<]+)<\/h1>/)?.[1]?.replace(/&amp;/g,"&").replace(/&#39;/g,"'");
  if (heading !== event.title) return null;
  const dt = DateTime.fromISO(event.startDate+"T"+event.startTime,{zone:ZONE,locale:"en-AU"});
  const day = new Intl.DateTimeFormat("en-AU", {timeZone:"UTC", weekday:"short",
    day:"numeric", month:"short", year:"numeric"}).format(new Date(event.startDate+"T12:00:00Z"));
  const local = day + " · " +
    dt.toFormat(dt.minute ? "h:mm a" : "h a").toLowerCase() + " Sydney time";
  const when = summary.match(/<p class="boat-date">([^<]+)<\/p>/)?.[1];
  if (when !== local) return null;
  const fare = summary.match(/<span class="boat-fare">[^<]+<\/span>\s*per diver\s*·\s*(Double|Single) Boat Dive\s*<\/p>/i);
  if (!fare) return null;
  const count = fare[1].toLowerCase() === "double" ? 2 : 1;
  const contrary = count === 2 ? /\b(?:single|one|1) (?:boat )?dive\b/i : /\b(?:double|two|2) (?:boat )?dives?\b/i;
  return contrary.test(event.description) ? null : count;
}

async function readFeed(fetchImpl, now) {
  const res = await fetchImpl(CALENDAR_URL, {redirect:"error",signal:AbortSignal.timeout(15000)});
  if (!res.ok) throw new Error("Calendar HTTP " + res.status);
  return calendarDepartures(await res.json(), now);
}

export async function addPublicCalendar(snapshot, fetchImpl = fetch, pause = sleep) {
  const stats = { matched:0, conflicts:0, faresChecked:0, diveCounts:0 };
  let index;
  for (let attempt=0; attempt<2; attempt++) {
    try { index=await readFeed(fetchImpl, snapshot.checkedAt); break; }
    catch { if (!attempt) await pause(1500); }
  }
  // An unusable feed must never replace good widget dates with old or incomplete rows.
  if (!index) return {...snapshot, calendar:{...stats, source:"widgets-only"}};
  const events = [];
  for (const original of snapshot.events) {
    const pair = original.kind === "charter" && index.get(original.id);
    if (!pair) { events.push(original); continue; }
    const {event, item} = pair;
    const calendarUrl = new URL(event.bookingUrl);
    const widgetUrl = new URL(original.bookingUrl);
    if (calendarUrl.pathname !== widgetUrl.pathname ||
        calendarUrl.searchParams.get("q") !== widgetUrl.searchParams.get("q") ||
        event.startDate !== original.startDate ||
        event.startTime !== original.startTime || event.endDate !== original.endDate ||
        event.category !== original.category || event.title !== original.title) {
      stats.conflicts++;
      events.push(original);
      continue;
    }
    stats.matched++;
    const merged = {...original, startDate:event.startDate, startTime:event.startTime,
      endDate:event.endDate, bookingUrl:original.bookingUrl, fromCalendar:true};
    events.push(merged);
    const url = fareLink(event,item);
    if (!url || stats.faresChecked >= 30) continue;
    if (stats.faresChecked) await pause(800);
    stats.faresChecked++;
    try {
      const res = await fetchImpl(url,{redirect:"error",headers:{Accept:"text/html"},signal:AbortSignal.timeout(10000)});
      if (res.status !== 200) continue;
      const count = fareCount(await res.text(), merged);
      if (count) { merged.diveCount=count; stats.diveCounts++; }
    } catch { /* Missing fare evidence leaves the departure count unspecified. */ }
  }
  return {...snapshot, events, calendar:{...stats,source:stats.matched?"calendar.json + widgets":"widgets-only"}};
}
