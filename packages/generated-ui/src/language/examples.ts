/**
 * Display blocks that show the Quiet primitives at their best. The prompt teaches with them, and
 * the kitchen sink and the tests render and validate them.
 */
const fence = "```";

/** A row of four listings: the text names the best deal, the cards show the evidence. */
const listingsRowExample = `Used kettles: a row of 4 listings with one problem fact, a Best deal badge and a caption. The reply text, not the block, names the winner.

**The white Stagg set at €115 is the best deal.**

${fence}openui-lang
root = Stack([kettles, caption])
kettles = List([k1, k2, k3, k4], false, "row")
k1 = Entity("Stagg EKG, white + V60 set", "€115", [{text: "Used · DE · 230V", tone: "muted"}], {label: "Kleinanzeigen", url: "https://www.kleinanzeigen.de/s-anzeige/stagg-ekg-v60/1", age: "2d"}, "https://www.kleinanzeigen.de/s-anzeige/stagg-ekg-v60/1", {valueNote: "delivered", badge: {text: "Best deal", tone: "normal"}, ask: "More like this"})
k2 = Entity("Stagg EKG, matte black", "€122", [{text: "Used · DE · 230V", tone: "muted"}], {label: "eBay.de", url: "https://www.ebay.de/itm/2", age: "5h"}, "https://www.ebay.de/itm/2", {valueNote: "delivered"})
k3 = Entity("Stagg EKG, matte white", "€139", [{text: "Used · UK plug", tone: "negative"}], {label: "eBay.co.uk", url: "https://www.ebay.co.uk/itm/3", age: "1d"}, "https://www.ebay.co.uk/itm/3", {valueNote: "delivered"})
k4 = Entity("Stagg EKG, copper", "€149", [{text: "Used · AT · 230V", tone: "muted"}], {label: "willhaben", url: "https://www.willhaben.at/iad/4", age: "3d"}, "https://www.willhaben.at/iad/4", {valueNote: "delivered"})
caption = Text("Prices checked live at 10:42, sorted by delivered price", "caption", "muted")
${fence}`;

/** A stacked list: when a line of text decides, rows read better than a carousel. */
const stackedClinicsExample = `Clinics: a stacked list, because the deciding detail is a line of text.

${fence}openui-lang
root = Stack([clinics])
clinics = List([c1, c2])
c1 = Entity("[Clinic] · Budapest XIII", "35,000 Ft", [{text: "Spine + both hips + full-body composition"}, {text: "No referral needed · per the clinic's price list", tone: "muted"}], {label: "Clinic price list", url: "https://clinic-one.example/prices"}, "https://clinic-one.example/dexa")
c2 = Entity("[Clinic] · Budapest II", "18,500 Ft", [{text: "Bone density only", tone: "negative"}], {label: "Clinic price list", url: "https://clinic-two.example/prices"}, "https://clinic-two.example/dexa")
${fence}`;

/** A compact row: the text has already decided, the cards are only there to click. */
const compactProductsExample = `Products: a compact row with a thumbnail, a name, one number and a source.

${fence}openui-lang
root = Stack([items])
items = List([p1, p2, p3], false, "compact")
p1 = Entity("BESTONZON 12.5 cm", "9,552 Ft", null, {label: "eMAG", url: "https://www.emag.hu/p/1"}, "https://www.emag.hu/p/1", {valueNote: "for 2"})
p2 = Entity("KitchenCraft 12 cm", "€28", null, {label: "KitchenLab", url: "https://kitchenlab.example/p/2"}, "https://kitchenlab.example/p/2", {valueNote: "+ shipping ?"})
p3 = Entity("TENTA 14 cm", "10,980 Ft", [{text: "Too big for 2", tone: "negative"}], {label: "Tenta", url: "https://tenta.example/p/3"}, "https://tenta.example/p/3", {valueNote: "for 2"})
${fence}`;

/** A read-only chart that answers "did you really check everything?", with three labelled fares. */
const flightsChartExample = `Flights: a read-only chart with one highlighted bar and three labelled fares, one of them gone on recheck.

${fence}openui-lang
root = Stack([chart, fares])
chart = Chart(["Jan", "Feb", "Mar", "Apr"], [{name: "Cheapest fare", values: [812, 767, 905, 880]}], "bar", "Cheapest fare by month", {category: "Feb", series: "Cheapest fare"}, "EUR")
fares = List([cheapest, shortest, gone], false, "row")
cheapest = Entity("2 → 16 Feb · Turkish", "€767", null, {label: "Google Flights", url: "https://www.google.com/travel/flights"}, null, {eyebrow: "Cheapest"})
shortest = Entity("27 Jan → 3 Feb · Turkish", "€795", null, {label: "Google Flights", url: "https://www.google.com/travel/flights"}, null, {eyebrow: "Shortest trip"})
gone = Entity("28 Jan → 11 Feb · OTA", "€682", [{text: "Not bookable", tone: "muted"}], {label: "Google Flights"}, null, {eyebrow: "Gone on recheck", unavailable: true})
${fence}`;

/** A receipt after booking and rescheduling: date tiles, then a change log. */
const calendarReceiptExample = `Receipt: two booked appointments as date tiles, then a change log with struck old values.

${fence}openui-lang
root = Stack([booked, log, footer])
booked = List([a1, a2], false, "row")
a1 = Entity("Tue 13:20-13:30", null, [{text: "[Physio] · Eiffel Klinika"}, {text: "Booked, in calendar"}], null, null, {date: "2026-09-29"})
a2 = Entity("Thu 09:40-09:50", null, [{text: "[Physio] · Eiffel Klinika"}, {text: "Booked, in calendar"}], null, null, {date: "2026-10-01"})
log = List([cancelled, added, moved])
cancelled = Stack([Tag("Cancelled", "negative"), Text("Tue 6 Oct 16:00 · Physio", "body", "muted", true)], "row", "small")
added = Stack([Tag("Added", "positive"), Text("Wed 7 Oct 08:00 · Physio")], "row", "small")
moved = Stack([Tag("Moved", "normal"), Text("Thu 8 Oct 09:20", "body", "muted", true), Text("13:40 · Physio")], "row", "small")
footer = Text("Medicare emails, 5 Oct", "caption", "muted")
${fence}`;

/** Four candidate days for a DEXA scan against the calendar, with a link to book. */
const dexaTimelineExample = `DEXA slots: a Timeline of four afternoons, with busy time, the best slot per day, other start times and a booking link. The reply text gives the overall answer and each day's note gives the reason for its pick.

${fence}openui-lang
root = Stack([slots, book])
slots = Timeline([d1, d2, d3, d4], "DEXA slots against your calendar")
d1 = {date: "2026-10-13", note: "55 min after your 16:30 finish", items: [{start: "10:00", end: "10:30", kind: "busy"}, {start: "14:30", end: "15:00", kind: "busy"}, {start: "16:00", end: "16:30", kind: "busy"}, {start: "16:30", end: "17:00", kind: "option", label: "16:30"}, {start: "17:25", end: "17:55", kind: "pick", label: "17:25 DEXA"}, {start: "18:15", end: "18:45", kind: "option", label: "18:15"}]}
d2 = {date: "2026-10-15", note: "done 25 min before your 17:00", items: [{start: "10:00", end: "10:30", kind: "busy"}, {start: "13:00", end: "14:00", kind: "busy"}, {start: "14:30", end: "15:30", kind: "busy"}, {start: "16:05", end: "16:35", kind: "pick", label: "16:05 DEXA"}, {start: "16:25", end: "16:55", kind: "option", label: "16:25"}, {start: "17:00", end: "18:30", kind: "busy"}]}
d3 = {date: "2026-10-27", note: "free afternoon, 35 min after your 15:00 finish", items: [{start: "10:00", end: "10:30", kind: "busy"}, {start: "14:30", end: "15:00", kind: "busy"}, {start: "15:15", end: "15:45", kind: "option", label: "15:15"}, {start: "15:35", end: "16:05", kind: "pick", label: "15:35 DEXA"}, {start: "16:15", end: "16:45", kind: "option", label: "16:15"}]}
d4 = {date: "2026-10-29", note: "only slot, between your 15:30 and 18:00", items: [{start: "10:00", end: "12:00", kind: "busy"}, {start: "14:30", end: "15:30", kind: "busy"}, {start: "15:40", end: "16:10", kind: "pick", label: "15:40 DEXA"}, {start: "18:00", end: "20:00", kind: "busy"}]}
book = Link("Book at Újbuda", "https://clinic-one.example/dexa/book")
${fence}`;

/** One day of start times without an end, with the busy blocks that make two of them unusable. */
const dexaSingleDayTimelineExample = `DEXA slots on one day: start times without an end draw as chips, and the busy blocks keep their time range. The note carries the reason, so the text does not repeat the times.

${fence}openui-lang
root = Stack([slots, book])
slots = Timeline([day], "Bookable DEXA slots vs your calendar")
day = {date: "2026-10-12", note: "All six starts are free; conflicts at 10:00-10:30 and 14:30-15:00", items: [{start: "08:00", kind: "option"}, {start: "08:20", kind: "option"}, {start: "08:40", kind: "option"}, {start: "10:00", end: "10:30", kind: "busy", label: "Busy"}, {start: "12:00", kind: "option"}, {start: "12:20", kind: "option"}, {start: "12:40", kind: "option"}, {start: "14:30", end: "15:00", kind: "busy", label: "Busy"}]}
book = Link("Pesti booking portal", "https://clinic-two.example/dexa/book")
${fence}`;

/** A parcel just posted: only the current stage has facts, so the stages fit on one line. */
const parcelAcceptedProgressExample = `Parcel just posted: a Progress at its first stage. Only the current stage has facts; the later stages are names only, with no Pending and no predicted dates.

${fence}openui-lang
root = Stack([parcel])
parcel = Progress("Package PN7F253154675", [accepted, transit, out, delivered], "Checked 19:17", {label: "Magyar Posta", url: "https://posta.hu/nyomkovetes/nyitooldal?ids=PN7F253154675"})
accepted = {label: "Accepted", state: "current", detail: "Budapest 112 post office", time: "Today, 15:10", note: "Not out for delivery yet."}
transit = {label: "In transit"}
out = {label: "Out for delivery"}
delivered = {label: "Delivered"}
${fence}`;

/** A parcel a day after posting: scans sit under their stage as events, future stages are names only. */
const parcelProgressExample = `Parcel tracking: a Progress with every stage the parcel goes through. The scans are events of the current stage, the future stages have no detail, and nothing is predicted.

${fence}openui-lang
root = Stack([parcel])
parcel = Progress("Package PN7F253154675", [accepted, transit, out, delivered], "Checked 09:12", {label: "Magyar Posta", url: "https://posta.hu/nyomkovetes/nyitooldal?ids=PN7F253154675"})
accepted = {label: "Accepted", state: "done", detail: "Budapest 112 post office", time: "20 Oct, 15:10"}
transit = {label: "In transit", state: "current", detail: "Budapest sorting centre", time: "Today, 06:42", events: [{time: "21 Oct 06:42", text: "Sorted, Budapest sorting centre"}, {time: "20 Oct 21:05", text: "Left Budapest 112"}]}
out = {label: "Out for delivery"}
delivered = {label: "Delivered"}
${fence}`;

/** A request that only the clinic can confirm: waiting, not current, so it never reads as booked. */
const bookingRequestProgressExample = `Booking request: the confirmation belongs to the clinic, so that stage is waiting and its note says what happens next.

${fence}openui-lang
root = Stack([booking])
booking = Progress("DEXA scan · Újbuda", [requested, confirm, reminder, scan], "Request sent 10:04", {label: "Clinic booking", url: "https://clinic-one.example/dexa/requests/2771"})
requested = {label: "Requested", state: "done", time: "Mon 26 Oct, 10:04"}
confirm = {label: "Clinic confirms", state: "waiting", detail: "Tue 27 Oct, 16:30 · Újbuda", note: "Usually within one working day. Your calendar has a tentative hold."}
reminder = {label: "Reminder", detail: "Day before, 18:00"}
scan = {label: "Scan"}
${fence}`;

/** Two round trips compared leg by leg: the risks sit on the stop they belong to, unknowns stay blank. */
const flightOptionsExample = `Flight options: one Flight per option with one currency for every price, a row per leg with its stops, only the extras that change the decision, and an undescribed return left blank.

${fence}openui-lang
root = Stack([budapest, vienna])
budapest = Flight("Budapest ⇄ Calgary", "Wizz Air · WestJet", "€1,140", "€570 pp", [budOut, budBack], [{text: "No bags", kind: "excluded", warning: true}], null, {label: "View fare", url: "https://www.skyscanner.com/transport/flights/bud/yyc/270516/270530/?adultsv2=2"}, ["W6", "WS"])
budOut = {label: "Out", from: "BUD", to: "YYC", when: "16 May", duration: "26h 30m", durationTone: "warning", via: [{airport: "KEF", selfTransfer: true}]}
budBack = {label: "Back", from: "YYC", to: "BUD", when: "30 May", duration: "18h 55m", via: [{airport: "LHR", changeTo: "LTN"}]}
vienna = Flight("Vienna ⇄ Calgary", "Condor · Alaska", "€1,900", "€950 pp", [vieOut, vieBack], null, null, {label: "View fare", url: "https://www.google.com/travel/flights"}, ["DE", "AS"])
vieOut = {label: "Out", from: "VIE", to: "YYC", when: "10 May", duration: "16h 42m", durationTone: "positive", via: [{airport: "FRA"}, {airport: "SEA"}]}
vieBack = {label: "Back", from: "YYC", to: "VIE", when: "24 May"}
${fence}`;

/** A ranked shortlist of products: show, don't caveat. Unknowns are left out, not explained. */
const shortlistExample = `Coffee leads: a ranked row of three. Tasting notes are a colour strip, the roast the owner cares about is a gauge (give at only where a source states the roast; a gauge without at on every card is left off), and the one decisive fact is a status. An unknown price, size or delivery is left out: no card says not confirmed, not listed or not verified. The text before the block is one short bold pick, and one caption after it names the dead ends.

**Nubra first, Soma second.**

${fence}openui-lang
root = Stack([leads, deadEnds])
leads = List([l1, l2, l3], true, "row", "Prices exclude delivery")
l1 = Entity("Nubra UBA", "€20", null, {label: "Nubra"}, "https://nubra.example/uba", {image: "https://nubra.example/cdn/uba-bag.jpg", valueNote: "200 g", eyebrow: "Bioreactor, 72 h", mark: "NU", markColor: "#1d1d1f", swatchStyle: "strip", swatches: [{text: "Raspberry", color: "#d94a6a"}, {text: "Coconut", color: "#efe7d6"}, {text: "Pomegranate", color: "#a4243b"}, {text: "Pineapple", color: "#f2c94c"}], gauge: {label: "Roast"}})
l2 = Entity("Soma Kenya Orange", null, null, {label: "Soma"}, "https://soma.example/kenya", {image: "https://soma.example/cdn/kenya-orange.png", eyebrow: "Koji + orange, 96 h", mark: "SO", markColor: "#c2410c", swatchStyle: "strip", swatches: [{text: "Orange", color: "#f08a24"}, {text: "Pecan", color: "#9b6b43"}, {text: "Caramel", color: "#c98a3e"}], gauge: {label: "Roast"}, status: {icon: "delivery", text: "HU €18", tone: "positive"}})
l3 = Entity("Monteblanco Watermelon", "€18", null, {label: "BrewFusion"}, "https://brewfusion.example/watermelon", {valueNote: "150 g", eyebrow: "Fruit co-ferment", mark: "BF", markColor: "#0f766e", swatchStyle: "strip", swatches: [{text: "Watermelon", color: "#f06b7a"}, {text: "Melon", color: "#b9d98a"}, {text: "Raspberry", color: "#d94a6a"}], gauge: {label: "Roast", at: 24}})
deadEnds = Text("Ruled out: two sold-out koji lots", "caption", "muted")
${fence}`;

/** Boxes compared as bundles: the total beside the name, a gauge, and a fact on each side of the footer. */
const bundlesExample = `Coffee calendars: variant "bundle" puts the total beside the name. The gauge is the roast, the footer holds when it arrives on the left and the deadline as a warning on the right. A cheaper option says so in a positive badge. The lead text is one short bold pick and the valueNote stays a word or two.

**KaffeBox Advent wins on variety.**

${fence}openui-lang
root = Stack([boxes])
boxes = List([kaffe, barn], false, "row")
kaffe = Entity("KaffeBox Advent", "≈ €216", null, {label: "KaffeBox"}, "https://kaffebox.example/advent", {image: "https://kaffebox.example/uploads/advent-2026.jpg", variant: "bundle", valueNote: "delivered", eyebrow: "12 roasters", mark: "KB", markColor: "#9a3412", gauge: {label: "Roast", at: 22}, status: [{icon: "date", text: "Arrives by 1 Dec"}, {text: "Order by 20 Nov", tone: "warning"}]})
barn = Entity("The Barn Advent", "€155", null, {label: "The Barn"}, "https://thebarn.example/advent", {image: "https://thebarn.example/cdn/advent-calendar.jpg", variant: "bundle", valueNote: "delivered", eyebrow: "1 roaster", badge: {text: "cheaper", tone: "positive"}, mark: "TB", markColor: "#365314", gauge: {label: "Roast", at: 50}, status: {icon: "date", text: "Ships in October"}})
${fence}`;

/** Places on a map: coordinates copied from the tool result, the recommended place a pick. */
const placesMapExample = `Where places are: a Map of the owner's hotel and the restaurants whose coordinates a search result gave, each labelled with its walking time. lat and lon are copied from the tool result; a restaurant the result gave no coordinates for stays off the map.

**Kiosk is closest; Rosenstein is worth the walk.**

${fence}openui-lang
root = Stack([near])
near = Map([hotel, kiosk, rosenstein, mazel], "Dinner near Hotel Clark")
hotel = {name: "Hotel Clark", lat: 47.4983, lon: 19.0405, label: "Your hotel"}
kiosk = {name: "Kiosk", lat: 47.4934, lon: 19.0517, label: "12 min walk", tone: "pick", url: "https://kiosk.example/menu"}
rosenstein = {name: "Rosenstein", lat: 47.5004, lon: 19.0786, label: "35 min walk", url: "https://rosenstein.example"}
mazel = {name: "Mazel Tov", lat: 47.5005, lon: 19.0639, label: "Closed Monday", tone: "warning"}
${fence}`;

/** The display examples, in prompt order. */
export const displayExamples: readonly string[] = [
  listingsRowExample,
  stackedClinicsExample,
  compactProductsExample,
  flightsChartExample,
  calendarReceiptExample,
  dexaTimelineExample,
  dexaSingleDayTimelineExample,
  parcelAcceptedProgressExample,
  parcelProgressExample,
  bookingRequestProgressExample,
  flightOptionsExample,
  shortlistExample,
  bundlesExample,
  placesMapExample,
];
