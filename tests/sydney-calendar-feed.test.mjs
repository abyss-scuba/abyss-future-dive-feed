import test from "node:test";
import assert from "node:assert/strict";
import { DateTime } from "luxon";
import { renderArticle, ZONE } from "../src/helpscout-calendar.mjs";
import { CALENDAR_URL, addPublicCalendar, calendarDepartures, fareLink, fareCount } from "../src/sydney-calendar-feed.mjs";

const checkedAt="2026-12-12T04:30:46Z";
const now=DateTime.fromISO(checkedAt,{zone:ZONE});
const noWait=async()=>{};
function feed() {
  const part="Magic Point Shark Dive 27/12/26";
  const q=Buffer.from("part_number="+encodeURIComponent(part)+"&date=&open_cart_id=12345").toString("base64");
  return {schemaVersion:1, mode:"scheduled", timezone:ZONE, currency:"AUD", status:"ok",
    checkedAt, maxAgeMs:1800000, sources:{"3856":{widgetId:"3856",kind:"charter",checkedAt,
      status:"ok",complete:true,coverage:{complete:true}}},
    events:[{sourceWidgetId:"3856",id:"12345",category:"charter",name:"Boat Dives",dest:"Magic Point Shark Dive",
      checkedAt, dateISO:"2026-12-27",endDateISO:"2026-12-27",time:"12:00",dateStatus:"consistent",
      detailStartDateISO:"2026-12-27",link:"https://www.abyss.com.au/charters/boat-dives?q="+q,
      descFull:part+": Shark dive",availablePlaces:3,type:"boat",price:"$130.00"}]};
}
const markup='<main id="boat-main"><section><h1>Magic Point Shark Dive</h1><p class="boat-date">Sun, 27 Dec 2026 · 12 pm Sydney time</p><p><span class="boat-fare">$130</span> per diver · Double Boat Dive</p><a id="cart_btn_12345">Open diver details</a></section></main>';
const {event,item}=calendarDepartures(feed(),now).get("12345");
const snapshot={events:[event],checkedAt:now,excluded:[]};
test("rejects expired, incomplete, wrong-zone, conflicting and foreign feed rows",()=>{
  for(const fn of [x=>x.checkedAt="2026-12-11T05:00:00Z", x=>x.sources[3856].complete=false,
    x=>x.sources[3856].coverage.complete=false,x=>x.timezone="UTC",x=>x.events[0].id="777",
    x=>x.events[0].dateStatus="confirmation-required",x=>x.events[0].link="https://invalid.example/charters/x?q=a",
    x=>x.events[0].time="28:10",x=>x.events[0].checkedAt="2026-12-12T01:00:00Z",
    x=>x.events.push({...x.events[0],time:"11:00"})]){
      const f=feed();fn(f);assert.throws(()=>calendarDepartures(f,now));
    }
  assert.equal(calendarDepartures({...feed(),status:"partial"},now).size,1);
});
test("only the matching fare, departure, time, date and site supply a count",()=>{
  assert.equal(fareCount(markup,event),2);
  assert.equal(fareCount(markup.replace("Double","Single"),event),1);
  for(const [from,to] of [["Double","Other"],["12345","99999"],["Magic Point","Elsewhere"],
      ["27 Dec","28 Dec"],["12 pm","8 am"],["boat-main","other"]])assert.equal(fareCount(markup.replace(from,to),event),null);
  assert.equal(fareCount(markup,{...event,description:"Single dive only"}),null);
  const june={...event,startDate:"2027-06-06",startTime:"08:30"};
  const day=new Intl.DateTimeFormat("en-AU",{timeZone:"UTC",weekday:"short",day:"numeric",month:"short",year:"numeric"}).format(new Date("2027-06-06T12:00:00Z"));
  assert.equal(fareCount(markup.replace("Sun, 27 Dec 2026 · 12 pm",day+" · 8:30 am"),june),2);
});
test("preserves the full window and exact booking links, with count beside the matching date only",async()=>{
  const later={...event,id:"999",title:"Later dive",startDate:"2027-02-01",endDate:"2027-02-01",bookingUrl:"https://www.abyss.com.au/charters/boat-dives?q=abc"};
  const seen=[];
  const r=await addPublicCalendar({...snapshot,events:[event,later]},async(url,opts)=>{
    assert.equal(opts.redirect,"error");assert.ok(!opts.method||opts.method==="GET");seen.push(url);
    return url===CALENDAR_URL?Response.json(feed()):new Response(markup);
  },noWait);
  assert.deepEqual(seen,[CALENDAR_URL,item.link+"&boat_date=2026-12-27&boat_time=12%3A00&boat_price=130.00&boat_site=Magic%20Point%20Shark%20Dive"]);
  assert.equal(r.events.length,2);assert.equal(r.calendar.matched,1);
  assert.equal(r.events[0].diveCount,2);assert.equal(r.events[1].diveCount,undefined);
  const html=renderArticle(r);
  assert.ok(html.includes(item.link));
  assert.match(html,/Magic Point Shark Dive.*Sunday 27 December 2026 at 12 pm.*Double Boat Dive \(two dives on this departure\)/);
  assert.equal(html.match(/Double Boat Dive/g).length,1);
  assert.doesNotMatch(html,/\$130|availablePlaces|boat_price|per diver/);
});
test("no fare for no places, unknown host, club bookings, alternate products or missing data",()=>{
  for(const attrs of [{availablePlaces:0},{clubOnly:true},{dest:"Other"},{price:""},{type:"tech"}])
    assert.equal(fareLink(event,{...item,...attrs}),null);
  assert.equal(fareLink({...event,bookingUrl:"https://another.example/charters/boat-dives?q=abc"},item),null);
});
test("widget fallback preserves dates on feed failure, mismatches and missing fare",async()=>{
  const failed=await addPublicCalendar(snapshot,async()=>{throw Error("offline")},noWait);
  assert.deepEqual(failed.events,snapshot.events);assert.equal(failed.calendar.source,"widgets-only");
  const wrong=feed();wrong.events[0].time="08:00";
  const conflict=await addPublicCalendar(snapshot,async()=>Response.json(wrong),noWait);
  assert.equal(conflict.calendar.conflicts,1);assert.deepEqual(conflict.events,snapshot.events);
  const missing=await addPublicCalendar(snapshot,async url=>url===CALENDAR_URL?Response.json(feed()):new Response("unavailable",{status:404}),noWait);
  assert.equal(missing.events[0].diveCount,undefined);assert.equal(missing.events.length,1);
});
