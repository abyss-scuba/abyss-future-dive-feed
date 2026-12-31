import {load} from 'cheerio';
import {DateTime} from 'luxon';
import {createHash} from 'node:crypto';
import {makeDocsClient} from './helpscout-boat-bootstrap.mjs';
const SYDNEY_SITE='5d0ed4d02c7d3a6ebd2268ed',JUNIOR='padi-junior-open-water-sydney';
export const SOURCE_URL='https://www.abyss.com.au/course-beacon',ZONE='Australia/Sydney',COLLECTION='6ab8b33984f08c58bb03f7e6',TITLE='Upcoming Sydney Course Dates — Updated Daily',SLUG='upcoming-sydney-course-dates-updated-daily';
export const check=(ok,msg)=>{if(!ok)throw new Error(msg)};
export const escape=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const comparable=s=>String(s??'').replace(/<!--[\s\S]*?-->/g,'').replace(/>\s+</g,'><').trim();
export const hash=s=>createHash('sha256').update(s).digest('hex');
const clean=s=>String(s??'').replace(/\s+/g,' ').trim();
export function parseDate(s){const d=DateTime.fromFormat(s,'dd LLL yyyy',{zone:ZONE,locale:'en'});check(d.isValid&&d.toFormat('dd LLL yyyy')===s,`Malformed calendar date: ${s}`);return d.toISODate()}
export function parseRows(html){const $=load(`<table><tbody>${html}</tbody></table>`);return $('tr.main-row').toArray().map(r=>{const t=$(r).children('td').toArray().map(c=>clean($(c).text()));check(t.length===8,'Course row columns changed');const e=$(r).next('tr.expand-row');return {startDate:t[1],endDate:t[2],name:t[3],maxPlaces:t[4],available:t[5],price:t[6],bookingUrl:$(r).find('a[href]').attr('href'),description:clean(e.find('p[style]').text()),sessionDetails:e.find('p').toArray().map(p=>clean($(p).text())).filter(p=>!/^Our Price:/.test(p))}})}
export function parseCalendar(html){const $=load(html),s=$('script').text();const total=Number(s.match(/var count = ["'](\d+)["']/)?.[1]),totalPages=Number(s.match(/var totalPages = parseInt\(["'](\d+)["']\)/)?.[1]);const colIds=s.match(/var col_ids = ["']([\d,]+)["']/)?.[1],groupId=s.match(/'group_id':\s*["'](\d+)["']/)?.[1];check(total>0&&totalPages===Math.ceil(total/50)&&colIds&&groupId,'Calendar pagination metadata missing or inconsistent');const headings=$('thead th').toArray().map(e=>clean($(e).text())).filter(Boolean);check(JSON.stringify(headings)===JSON.stringify(['Start date','End date','Course','Max. Places','Places Available','Price']),'Calendar headings changed');return {total,totalPages,colIds,groupId,rows:parseRows($('tbody').html())}}
export async function scrapeCourses(fetchImpl=fetch){
 const get=async(url,data)=>{const r=await fetchImpl(url,{...(data?{method:'POST',body:new URLSearchParams(data)}:{}),headers:{'X-Requested-With':'XMLHttpRequest',Referer:SOURCE_URL},signal:AbortSignal.timeout(45000),redirect:'error'});check(r.ok,`Course source HTTP ${r.status}`);const t=await r.text();check(!/verify you are human|access denied|forbidden access|checking your browser/i.test(t),'Course source blocked the request');return t};
 const shell=load(await get(SOURCE_URL));check(shell('#widget4866 widget[data-id="4866"]').length===1,'Course widget identity changed');
 const widget=load(await get('https://www.abyss.com.au/ajax/getwidget',{sw_id:'4866'})),w=widget('course_group_calendar');check(w.length===1,'Course widget configuration missing');
 const first=await get('https://www.abyss.com.au/ajax/course_group_calendar',{title:w.attr('data-title'),parent_id:w.parent().attr('id'),group_id:w.attr('data-id'),offset:'50'}),meta=parseCalendar(first);
 check(meta.totalPages<=100,'Calendar page limit exceeded');const rows=[...meta.rows],pageSizes=[rows.length];check(rows.length===Math.min(50,meta.total),'Incomplete first course page');
 for(let page=2;page<=meta.totalPages;page++){const html=await get('https://www.abyss.com.au/ajax/ajax_course_group_calendar',{page:String(page),group_id:meta.groupId,col_ids:meta.colIds,offset:'50'}),batch=parseRows(html);check(batch.length===Math.min(50,meta.total-(page-1)*50),`Incomplete course page ${page}`);rows.push(...batch);pageSizes.push(batch.length)}
 check(rows.length===meta.total,'Extracted count differs from source total');return {rows,extraction:{sourceTotal:meta.total,pageSizes,pages:meta.totalPages,method:'DS360 course-beacon widget and its own paginated AJAX endpoint; explicit offset 50'}};
}
export function buildCourseSnapshot(raw,mapping,{now=DateTime.now(),previous=null}={}){
 const checked=now.setZone(ZONE),seen=new Set(),sessions=raw.rows.map(r=>{
 const startDate=parseDate(r.startDate),endDate=parseDate(r.endDate);check(startDate<=endDate,'Course ends before it starts');check(DateTime.fromISO(endDate).diff(DateTime.fromISO(startDate),'days').days<=370,'Suspicious course duration');
 let u;try{u=new URL(r.bookingUrl)}catch{throw Error('Malformed booking link')};check(u.origin==='https://www.abyss.com.au'&&u.pathname.startsWith('/courses/')&&u.searchParams.has('q'),'Unexpected booking URL');
 const code=new URLSearchParams(Buffer.from(u.searchParams.get('q'),'base64').toString('utf8')),id=code.get('open_cart_id');check(/^\d+$/.test(id??'')&&code.get('part_number'),'Missing selected booking identifiers');check(!seen.has(id),`Duplicate course booking ${id}`);seen.add(id);
 const match=mapping[u.pathname];check(match,`Unmapped course: ${u.pathname}`);check(match.names.includes(r.name),`Unmapped course name: ${r.name}`);
 const price=Number(r.price.replace(/[$,]/g,''));check(/^\$[\d,]+\.\d{2}$/.test(r.price)&&price>=5&&price<=20000,`Suspicious course price for ${r.name}`);
 check(/^\d+$/.test(r.maxPlaces)&&/^\d+$/.test(r.available),'Malformed capacity');const capacity=Number(r.maxPlaces),available=Number(r.available);check(capacity>0&&capacity<=100&&available<=capacity,'Invalid course capacity');
 const prev=previous?.sessions?.find(s=>s.id===id);check(!prev||price/prev.price<=2&&price/prev.price>=.5,`Course price changed by more than 2x: ${r.name}`);
 const firstSessionRaw=r.sessionDetails.find(x=>x.startsWith('Start date:'));let firstSessionDate=null,firstSessionTime=null,warnings=[];
 if(firstSessionRaw){const m=firstSessionRaw.match(/^Start date: (\d{2} [A-Za-z]{3} \d{4}) (\d{1,2}):(\d{2}) (AM|PM)$/);check(m,`Malformed source session: ${firstSessionRaw}`);firstSessionDate=parseDate(m[1]);let h=Number(m[2]),mi=Number(m[3]);check(h<=23&&mi<60&&!(h>12&&m[4]==='AM'),'Malformed session time');if(h<12&&m[4]==='PM')h+=12;if(h===12&&m[4]==='AM')h=0;firstSessionTime=`${String(h).padStart(2,'0')}:${String(mi).padStart(2,'0')}`;if(firstSessionDate>endDate)warnings.push('The source first-session date falls after the listed course end date. Ask Abyss to confirm before booking.');if(firstSessionDate<startDate)warnings.push('The source lists an earlier session/preparation date; confirm the full timetable before booking.');}
 if(match.key===JUNIOR&&/\bno date\b/i.test(r.description))warnings.push('Junior listing marked No Date. Ask Abyss to confirm the schedule. Do not offer this as an available date.');
 return {id,courseKey:match.key,articleSlug:match.articleSlug,course:match.title,listingName:r.name,variant:r.description,language:/\bChinese\b/i.test(r.description)?'Chinese':'Not specified by source',startDate,endDate,firstSessionDate,firstSessionTime,sessionDetails:r.sessionDetails,price,currency:'AUD',available,capacity,bookingStatus:available===0?'sold out at check':warnings.length?'date confirmation required':'listed with places at check',bookingUrl:r.bookingUrl,warnings};
 }).filter(r=>r.startDate>=checked.toISODate()).sort((a,b)=>a.startDate.localeCompare(b.startDate)||a.course.localeCompare(b.course)||a.id.localeCompare(b.id));
 check(sessions.length>0,'No future courses extracted');if(previous?.sessions){const remaining=previous.sessions.filter(s=>s.startDate>=checked.toISODate());check(sessions.length>=remaining.length*.75,'Course count fell by more than 25%; review before publishing');}
 return {version:1,checkedAt:checked.toISO(),localDate:checked.toISODate(),staleAfter:checked.plus({hours:48}).toISO(),source:SOURCE_URL,extraction:raw.extraction,sessions};
}
// DS360 may remove a full event from the booking form or select another date.
// Preserve the calendar entry as evidence, without a booking link in any article.
const soldOut=r=>r.available===0&&r.bookingStatus==='sold out at check';
const hasBookingLink=r=>!soldOut(r)&&(r.courseKey!==JUNIOR||(r.bookingStatus==='listed with places at check'&&!r.warnings.length));
export async function validateBookingLinks(snapshot,fetchImpl=fetch){
 const pending=snapshot.sessions.filter(hasBookingLink),failures=[];
 await Promise.all(Array.from({length:4},async()=>{while(pending.length){const s=pending.shift();try{const r=await fetchImpl(s.bookingUrl,{signal:AbortSignal.timeout(45000),redirect:'follow'});check(r.ok,`HTTP ${r.status}`);const u=new URL(r.url),body=await r.text();check(u.origin==='https://www.abyss.com.au'&&u.pathname.startsWith('/courses/'),'Unexpected redirect');check(!/access denied|forbidden access|verify you are human/i.test(body),'Blocked course link');check(body.includes(s.id),'Selected booking ID absent from course page');check(body.includes('Add to Cart')||body.includes('Book Now')||body.includes('Contact us')||body.includes('contact_us'),'Booking controls missing');s.linkCheckedAt=snapshot.checkedAt;}catch(e){failures.push(`${s.id}: ${e.message}`)}}}));check(!failures.length,`Broken or unverified booking links: ${failures.join('; ')}`);
}
// Goal terms help the Agent retrieve dates when a diver describes an outcome rather than a course name.
const COURSE_GOALS={
 'padi-peak-performance-buoyancy-sydney':'steadier buoyancy, hovering and trim for underwater photos; avoid touching the bottom; efficient movement',
 'padi-underwater-navigator-sydney':'find the way back, compass navigation and natural navigation on Sydney shore dives',
 'padi-nitrox-sydney':'enriched air Nitrox and longer no-decompression time within existing depth limits',
 'padi-advanced-open-water-sydney':'broader supervised experience, navigation and a recreational depth progression when relevant to the goal',
 'padi-reactivate-sydney':'return after a diving break, rusty skills, rebuild confidence and practise before a holiday',
 'padi-rescue-diver-sydney':'become a more capable buddy, recognise problems and practise assisting another diver',
 'emergency-first-response-sydney':'first aid and CPR preparation for rescue training',
 'padi-deep-diver-sydney':'deeper recreational sites within training limits',
 'padi-dry-suit-diver-sydney':'learn dry suit skills for colder-water diving',
 'padi-equipment-specialist-sydney':'understand and care for dive equipment',
 'padi-sidemount-diver-sydney':'learn sidemount equipment configuration and diving skills'
};
export function renderCourseSnapshot(s){
 const e=escape,fmt=d=>d?DateTime.fromISO(d,{zone:ZONE}).toFormat('cccc d LLLL yyyy'):'none in this section',groups=Map.groupBy(s.sessions,r=>r.course);
 let html=`<!-- ABYSS_COURSE_SNAPSHOT_V1 --><!-- ABYSS_COURSE_BOOKING_FLOW_V2 --><h2>${TITLE}</h2><p><strong>Last successful check: ${e(s.checkedAt)} (Australia/Sydney).</strong> Scheduled daily at 2:30 am Sydney time. This is a snapshot, not real-time availability.</p><p><strong>Stale after: ${e(s.staleAfter)}.</strong> After this time, or if the check time cannot be verified, do not assert dates, prices or availability from this article. Use <a href="${SOURCE_URL}">live course listings</a> instead.</p><p>Coverage: ${s.sessions.length} future course listings; source total ${s.extraction.sourceTotal} across ${s.extraction.pages} pages. First start ${e(fmt(s.sessions[0]?.startDate))}; latest listed end ${e(fmt(s.sessions.reduce((d,r)=>r.endDate>d?r.endDate:d,'')))}. Courses absent from this snapshot may be arranged by enquiry.</p><h2>How to recommend a date</h2><p>For a named-course date request, provide the next suitable listed date and exact booking link promptly, or up to three options when useful. Do not withhold dates pending a full goal or eligibility interview; showing dates does not confirm eligibility. For someone choosing a course, first match the goal and relevant prerequisites using the definitive course article, then present suitable dates in the same answer when enough information is known. Preserve the exact package and language. If the suitable course has no verified date, link its live page and offer instructor help rather than substituting an unrelated course. Do not infer English delivery when the source is unspecified. Do not recommend sold-out or date-conflicted entries as available. Confirm preparation and every session, especially when an earlier session is listed. Never claim “only two places left” from this snapshot. Current price, places and inclusions are confirmed on the selected live booking page. For Nitrox, optional ocean dives cost extra under the course description; the session label alone does not establish that they are included.</p>`;
 for(const [course,rows] of groups){html+=`<h2>${e(course)}</h2>${COURSE_GOALS[rows[0].courseKey]?'<p>Dates for the diving goal: '+e(COURSE_GOALS[rows[0].courseKey])+'. Match suitability, prerequisites and preparation using the definitive course article before recommending training.</p>':''}<p><strong>${e(course)} scheduled start dates:</strong> ${rows.map(r=>e(fmt(r.startDate))).join("; ")}. These are listed start dates at the check time above; inspect each status and timetable warning below.</p>`;for(const r of rows){html+=`<h3>Course date: ${e(r.course)} — ${e(fmt(r.startDate))}${r.endDate!==r.startDate?' – '+e(fmt(r.endDate)):''}</h3><p><strong>Course:</strong> ${e(r.course)}. <strong>Variant:</strong> ${e(r.variant)}. <strong>Language:</strong> ${e(r.language)}. <strong>Listed price:</strong> AUD $${r.price.toFixed(2)}. <strong>Status:</strong> ${e(r.bookingStatus)}.</p><p><strong>Source session information:</strong> ${e(r.sessionDetails.join(' | '))}. Confirm the full timetable on the live page.</p>${r.warnings.length?'<p><strong>Timetable check:</strong> '+e(r.warnings.join(' '))+'</p>':''}${soldOut(r)?'<p>Do not offer this full session. Choose a different listed date with places.</p>':`<p><a href="${e(r.bookingUrl)}">${r.warnings.length?'Review the source timetable and ask Abyss to confirm':'Check this '+e(r.course)+' date and book'}</a></p>`}`}}
 return html;
}
export async function listArticles(request){const all=[];for(let page=1;page<=50;page++){const x=(await request('GET',`/collections/${COLLECTION}/articles?pageSize=100&status=all&page=${page}`)).articles;check(Array.isArray(x?.items)&&x.page===page&&Number.isInteger(x.pages),'Invalid Docs pagination');all.push(...x.items);if(page>=x.pages)return all;}throw Error('Docs pagination overflow')}
export async function validateCollection(request){const c=(await request('GET',`/collections/${COLLECTION}`)).collection;check(c?.id===COLLECTION&&c.name==='Sydney Dive Courses'&&c.visibility==='private'&&c.siteId===SYDNEY_SITE,'Course collection identity mismatch');const site=(await request('GET',`/sites/${c.siteId}`)).site;check(site?.id===SYDNEY_SITE,'Course Docs site mismatch');return c}
export const FAMILIES=[
 {slug:'advanced-and-refresher',name:'Advanced Open Water and Refresher',keys:['padi-advanced-open-water-sydney','padi-reactivate-sydney']},
 {slug:'specialty',name:'Specialty Courses',keys:['padi-nitrox-sydney','padi-peak-performance-buoyancy-sydney','padi-deep-diver-sydney','padi-dry-suit-diver-sydney','padi-underwater-navigator-sydney','padi-equipment-specialist-sydney','padi-sidemount-diver-sydney','padi-wreck-diver-sydney','padi-shark-conservation-sydney','padi-full-face-mask-sydney']},
 {slug:'rescue-and-first-aid',name:'Rescue and First Aid',keys:['padi-rescue-diver-sydney','emergency-first-response-sydney','emergency-oxygen-provider-sydney']},
 {slug:'freediving-mermaid-and-avelo',name:'Freediving, Mermaid and Avelo',keys:['padi-freediver-sydney','padi-advanced-freediver-sydney','padi-mermaid-sydney','avelo-essentials-sydney']},
 {slug:'professional-and-technical',name:'Professional and Technical Courses',keys:['padi-divemaster-course-sydney','padi-idc-sydney','padi-tec-40-sydney','padi-tec-45-sydney','padi-tec-50-sydney','padi-tec-40-ccr-sydney','ahclpw307-scientific-diving']}
];
export function schedulePlans(snapshot){
 const plans=FAMILIES.map(f=>{const sessions=snapshot.sessions.filter(r=>f.keys.includes(r.courseKey));return {slug:'upcoming-sydney-'+f.slug+'-course-dates',name:'Upcoming Sydney '+f.name+' Dates — Updated Daily',sessions}}).filter(f=>f.sessions.length);
 // Keep occasional junior listings in the refreshed overview. A standalone
 // family article would become stale as soon as the last booking disappeared.
 const junior=snapshot.sessions.filter(r=>r.courseKey===JUNIOR);
 check(plans.reduce((n,p)=>n+p.sessions.length,0)+junior.length===snapshot.sessions.length,'A course has no schedule family');
 const familyPlans=plans.map(p=>({...p,text:renderCourseSnapshot({...snapshot,sessions:p.sessions}).replace('ABYSS_COURSE_SNAPSHOT_V1','ABYSS_COURSE_SNAPSHOT_V2').replace('<h2>'+TITLE+'</h2>','<h2>'+escape(p.name)+'</h2>').replace('future course listings; source total','future listings in this course family; source total')}));
 const next=[];for(const [name,rows] of Map.groupBy(snapshot.sessions,r=>r.course)){next.push(...rows.filter(r=>r.courseKey!==JUNIOR&&r.bookingStatus==='listed with places at check').slice(0,2));}
 next.sort((a,b)=>a.startDate.localeCompare(b.startDate)||a.course.localeCompare(b.course));
 let overview=renderCourseSnapshot({...snapshot,sessions:next}).replace('ABYSS_COURSE_SNAPSHOT_V1','ABYSS_COURSE_SNAPSHOT_V2');
 overview=overview.replace('<h2>How to recommend a date</h2>',`<h2>Complete date range by course family</h2><p>The full validated snapshot contains ${snapshot.sessions.length} future listings. This overview shows up to two next entries per course that have no source timetable conflict and were listed with places. For later dates, sold-out entries or timetable queries, retrieve the matching daily family article:</p><ul>${familyPlans.map(p=>'<li>'+escape(p.name)+'</li>').join('')}</ul><h2>How to recommend a date</h2>`);
 if(junior.length){
  overview+='<h2>Kids Scuba Diving Lessons (Junior Open Water)</h2><p>Use the children’s programme only. Check junior requirements with Abyss. These listings are separate from standard group Open Water.</p>';
  for(const r of junior){
   const eligible=hasBookingLink(r);
   overview+=eligible
    ?'<p><a href="'+escape(r.bookingUrl)+'">Check Junior Open Water from '+escape(r.startDate)+' to '+escape(r.endDate)+'</a> at AUD $'+r.price.toFixed(2)+'. Confirm the full timetable and current availability.</p>'
    :'<p>Junior listing '+escape(r.startDate)+' to '+escape(r.endDate)+': '+escape(r.bookingStatus)+'. Do not offer this date. Ask Abyss for a confirmed alternative.</p>';
  }
 }
 const buoyancySessions=snapshot.sessions.filter(r=>r.courseKey==='padi-peak-performance-buoyancy-sydney');
 const focused=[];
 if(buoyancySessions.length){
  const name='Steadier buoyancy for underwater photos — Peak Performance Buoyancy dates';
  const intro='<h2>Choose and book steadier buoyancy for underwater photography</h2><p>For an active certified diver whose main goal is steady hovering, trim and controlled movement for photos, Peak Performance Buoyancy is a focused next step. Open Water certification does not automatically mean Advanced is the right course. If basic skills are rusty, address the refresher need first. Use the definitive PADI Peak Performance Buoyancy in Sydney article for entry prerequisites, preparation, equipment, inclusions and certification requirements. This daily article supplies the matching course dates and booking links.</p>';
  const text=renderCourseSnapshot({...snapshot,sessions:buoyancySessions}).replace('ABYSS_COURSE_SNAPSHOT_V1','ABYSS_COURSE_SNAPSHOT_V2').replace('<h2>'+TITLE+'</h2>','<h2>'+escape(name)+'</h2>'+intro).replace('future course listings; source total','future listings for Peak Performance Buoyancy; source total');
  focused.push({slug:'steadier-buoyancy-photography-course-dates',name,text,sessions:buoyancySessions});
 }
 return [...familyPlans,...focused,{slug:SLUG,name:TITLE,text:overview,sessions:snapshot.sessions}];
}
export const FREEDIVER_ARTICLE={id:'6ab8bba6171ef8b866f2c208',name:'PADI Freediver in Sydney',slug:'padi-freediver-and-mermaid'};
const FREEDIVER_START='<!-- ABYSS_FREEDIVER_DATES_START_V1 -->',FREEDIVER_END='<!-- ABYSS_FREEDIVER_DATES_END -->';
// Owner-confirmed offer, deadline corrected by the owner on 1 Oct 2026.
// This is an enrolment deadline, not a restriction on the course start date.
function freediverFinsOffer(snapshot){
 const checked=DateTime.fromISO(snapshot.checkedAt,{setZone:true}).setZone(ZONE);
 check(checked.isValid,'Freediver offer needs a valid snapshot check time');
 const active=checked.toISODate()<='2027-03-31';
 return '<h3>Does the PADI Freediver course include free freediving fins?</h3><p>'+(active
  ?'Yes. For beginner PADI Freediver enrolments made by 31 March 2027, the advertised offer includes a FREE pair of premium long-blade freediving fins valued at AUD $129, yours to keep. Eligible students do not need to buy a separate pair of fins. This is the enrolment deadline, not a published course-completion deadline.'
  :'The previously advertised free-fins offer had an enrolment deadline of 31 March 2027. Do not promise free fins for a new enrolment after that date unless Abyss confirms a current extension or replacement offer. Do not deny an earlier eligible booking its promised inclusion; ask the team to check that booking.')
  +' Confirm sizing, availability, collection and any other unstated conditions with Abyss. Do not invent a brand, model, material, cash alternative or retrospective eligibility. This dated offer must not be treated as a permanent inclusion or extended from the course date. The owner confirmed this deadline on 1 October 2026; it supersedes older October or undated March wording. See <a href="https://www.abyss.com.au/courses/padi-freediver-course">course dates and booking</a>.</p>';
}
// Keep dates beside the course facts already retrieved by the Agent. The two
// markers bound the only content this updater owns in the evergreen article.
export function withFreediverDates(original,snapshot){
 const starts=original.split(FREEDIVER_START).length-1,ends=original.split(FREEDIVER_END).length-1;
 check(starts===ends&&starts<=1,'Freediver managed date markers conflict');
 let body=original;
 if(starts){const start=body.indexOf(FREEDIVER_START),end=body.indexOf(FREEDIVER_END);check(end>start,'Freediver managed date markers reversed');body=body.slice(0,start)+body.slice(end+FREEDIVER_END.length);}
 check(body.trim().length>0,'Freediver course information is empty');
 const rows=snapshot.sessions.filter(r=>r.courseKey==='padi-freediver-sydney').sort((a,b)=>a.startDate.localeCompare(b.startDate)||a.id.localeCompare(b.id));
 const suitable=rows.filter(r=>r.bookingStatus==='listed with places at check'&&!r.warnings.length).slice(0,3);
 const fmt=d=>DateTime.fromISO(d,{zone:ZONE}).toFormat('d LLLL yyyy');
 const dates=r=>escape(fmt(r.startDate)+(r.endDate!==r.startDate?' – '+fmt(r.endDate):''));
 let block=FREEDIVER_START+'<h2>Beginner freediving: price, inclusions, next PADI Freediver course dates and booking links</h2>';
 block+='<p>For learning to freedive, beginner freediving lessons or a PADI Freediver booking, answer course questions and offer the suitable listed dates below in the same reply. These are beginner Freediver intakes, not Advanced Freediver, Mermaid or scuba courses. Use the course information below for entry requirements and preparation.</p>';
 block+=`<p><strong>Last successful check: ${escape(snapshot.checkedAt)} (Australia/Sydney).</strong> Updated by the existing daily 2:30 am Sydney course feed. This is a snapshot, not real-time availability.</p><p><strong>Stale after: ${escape(snapshot.staleAfter)}.</strong> After this time, or if the check cannot be verified, do not assert these dates, prices or availability. Use the <a href="https://www.abyss.com.au/courses/padi-freediver-course">live PADI Freediver course page</a>.</p>`;
 block+=freediverFinsOffer(snapshot);
 if(suitable.length){
  block+=`<p><strong>Next beginner freediving course dates: ${suitable.map(r=>dates(r)).join('; ')}.</strong> This complete beginner snapshot contains ${rows.filter(r=>r.bookingStatus==='listed with places at check'&&!r.warnings.length).length} suitable future intakes; ${suitable.length} are shown below.${suitable.length<3?' If asked for the next three, provide these '+suitable.length+' verified option'+(suitable.length===1?'':'s')+' and explain that there is no third suitable intake verified in this snapshot. Do not reject the clear date question or offer an excluded sold-out entry.':''}</p>`;
  const prices=[...new Set(suitable.map(r=>r.price))].sort((a,b)=>a-b);
  const priceLabel=prices.length===1?`AUD $${prices[0].toFixed(2)}`:`AUD $${prices[0].toFixed(2)}–$${prices.at(-1).toFixed(2)}`;
  block+=`<h3>How much does a beginner freediving course cost, and what is included?</h3><p>The suitable beginner PADI Freediver intakes below are listed at ${priceLabel} per person at the check above. Included: eLearning, instructor tuition, confined-water training, two ocean sessions (conditions permitting), certification on successful completion, weights and a weight belt. The free-fins offer and its enrolment deadline are explained immediately above; include it when describing inclusions for an eligible enrolment. Bring or arrange a suitable mask, snorkel and wetsuit; personal-equipment hire availability and charges need confirmation before payment. Suitable fins are needed, but an eligible enrolment receives the promotional pair to keep. Any additional training and its cost must be agreed with Abyss; free repeats are not promised. These are course fees, not a verified all-in total for a visitor who needs hire or further training. Check the selected date link for current price and places.</p>`;
  block+='<h3>Next listed beginner freediving intakes</h3><ul>';
  for(const r of suitable)block+=`<li><strong>${dates(r)}</strong> — listed AUD $${r.price.toFixed(2)}; ${escape(r.bookingStatus)}. <a href="${escape(r.bookingUrl)}">Check this PADI Freediver date and book</a>. ${escape(r.sessionDetails.join(' | '))}. Confirm the complete timetable, current price and places on the selected live page.</li>`;
  block+='</ul>';
 }else block+='<p>No beginner PADI Freediver intake was listed with places and a confirmed source timetable in this snapshot. This does not mean the course is unavailable. Check the live course page or ask Abyss about a suitable intake.</p>';
 const excluded=rows.filter(r=>r.bookingStatus!=='listed with places at check'||r.warnings.length).slice(0,3);
 if(excluded.length)block+='<p>Other upcoming entries that must not be offered as ready to book: '+excluded.map(r=>`${dates(r)} — ${escape(r.bookingStatus)}${r.warnings.length?'; '+escape(r.warnings.join(' ')):''}`).join('; ')+'.</p>';
 block+=`<p>The complete snapshot has ${rows.length} future beginner PADI Freediver listings. This section shows up to three suitable intakes. For a later month, a full timetable or other freediving levels, consult Upcoming Sydney Freediving, Mermaid and Avelo Dates — Updated Daily and the matching definitive course article. Do not infer that a later date does not exist from this short list. Never invent a booking URL, substitute a different course or make scarcity claims.</p>`;
 return block+FREEDIVER_END+body;
}
export async function publishCourseSnapshot(snapshot,{request}={}){
 await validateCollection(request);const listed=await listArticles(request),plans=schedulePlans(snapshot),results=[];
 const matches=listed.filter(a=>a.id===FREEDIVER_ARTICLE.id||a.name===FREEDIVER_ARTICLE.name);
 check(matches.length===1&&matches[0].id===FREEDIVER_ARTICLE.id,'Freediver course article identity conflict');
 const current=(await request('GET',`/articles/${FREEDIVER_ARTICLE.id}`)).article;
 check(current?.id===FREEDIVER_ARTICLE.id&&current.collectionId===COLLECTION&&current.name===FREEDIVER_ARTICLE.name&&current.slug===FREEDIVER_ARTICLE.slug&&current.status==='published'&&!current.hasDraft,'Freediver course article identity/status/draft conflict');
 const embedded={...FREEDIVER_ARTICLE,current,type:'embedded-freediver',sessions:snapshot.sessions.filter(r=>r.courseKey==='padi-freediver-sydney'),text:withFreediverDates(current.text,snapshot)};
 plans.splice(plans.length-1,0,embedded);
 // Preflight every existing destination before writing the family articles, then publish the overview last.
 for(const p of plans){if(p.type==='embedded-freediver')continue;const matches=listed.filter(a=>a.slug===p.slug||a.name===p.name);check(matches.length<=1,'Duplicate course schedule articles');p.id=matches[0]?.id;p.current=p.id?(await request('GET',`/articles/${p.id}`)).article:null;if(p.current){const c=p.current;check(c.collectionId===COLLECTION&&c.status==='published'&&!c.hasDraft,'Schedule identity/status/draft conflict');check(c.name===p.name&&(c.text.includes('ABYSS_COURSE_SNAPSHOT_V')||c.text.includes('Last successful check:')),'Unmanaged schedule body');}}
 for(const p of plans){let id=p.id;const last=p.current?.text.match(/Last successful check:\s*(\d{4}-\d{2}-\d{2}T[^\s<]+)/)?.[1];
 if(p.type==='embedded-freediver'){
  if(p.current.text===p.text){results.push({id,name:p.name,status:'already-published-today'});continue;}
  const latest=(await request('GET',`/articles/${id}`)).article;
  check(latest?.text===p.current.text&&!latest.hasDraft&&latest.status==='published','Freediver article changed during publication');
  await request('PUT',`/articles/${id}`,{text:p.text});
  const read=(await request('GET',`/articles/${id}`)).article;
  check(read.status==='published'&&read.collectionId===COLLECTION&&comparable(read.text)===comparable(p.text)&&read.text.includes(FREEDIVER_START)&&read.text.includes(FREEDIVER_END),'Published Freediver date section readback mismatch');
  results.push({id,name:p.name,status:'published-and-verified'});continue;
 }
 if(last&&DateTime.fromISO(last).setZone(ZONE).toISODate()===snapshot.localDate&&p.current.text.includes('ABYSS_COURSE_BOOKING_FLOW_V2')&&p.current.text.includes('<h3>Course date: ')&&p.current.text.includes('Complete date range by course family')=== (p.slug===SLUG)&& (p.slug!==SLUG||p.current.text.includes('This overview shows'))){results.push({id,name:p.name,status:'already-published-today'});continue;}
 const keywords=['Sydney course dates','upcoming dive courses','course bookings','updated daily',...new Set(p.sessions.map(r=>r.course)),...new Set(p.sessions.map(r=>COURSE_GOALS[r.courseKey]).filter(Boolean))];
 if(!id)id=await request('POST','/articles',{collectionId:COLLECTION,status:'published',slug:p.slug,name:p.name,text:p.text,categories:['6ab8b3eb7b6962906797d354'],keywords});else await request('PUT',`/articles/${id}`,{text:p.text,keywords});
 const read=(await request('GET',`/articles/${id}`)).article;check(read.status==='published'&&read.collectionId===COLLECTION&&comparable(read.text)===comparable(p.text),'Published course snapshot readback mismatch');results.push({id,name:p.name,status:'published-and-verified'});
 }
 // Daily health compares publication.count with unique event links read back
 // from Docs. Keep the complete number of listings separately for audit.
 const linkCount=snapshot.sessions.filter(hasBookingLink).length;
 return {status:results.every(r=>r.status==='already-published-today')?'already-published-today':'published-and-verified',id:results.at(-1).id,count:linkCount,listingCount:snapshot.sessions.length,articles:results};
}
export {makeDocsClient};
