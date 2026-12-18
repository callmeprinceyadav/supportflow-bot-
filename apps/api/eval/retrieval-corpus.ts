/**
 * A knowledge base built to separate the two kinds of search: lots of chunks that look alike to an embedding model (error codes, model
 * numbers, version notes) next to chunks only a paraphrase can find. Fictional company "Helios Home". `label` is how the benchmark names a chunk.
 */
export interface BenchChunk { label: string; title: string; text: string }

export const CHUNKS: BenchChunk[] = [
  // devices: similar shapes, different identifiers
  { label: "hub-h2", title: "Devices", text: "Helios Hub H2 (part number HX-4410) is the current smart home hub. It supports Wi-Fi 6, Zigbee 3.0 and Thread, controls up to 150 devices and has a built-in speaker. It replaced the Helios Hub H1 in March 2025." },
  { label: "hub-h1", title: "Devices", text: "Helios Hub H1 (part number HX-3302) is discontinued and no longer sold. It supports Wi-Fi 5 and Zigbee only, controls up to 60 devices and receives security updates until December 2027." },
  { label: "lumen", title: "Devices", text: "Lumen Strip LS-90 (part number LM-9001) is a 5 metre colour LED strip. It can be cut every 10 cm, draws 24 watts at full brightness and works with the Helios Hub H1 and H2." },
  { label: "zephyr", title: "Devices", text: "Zephyr Thermostat ZT-5 (part number ZP-5500) learns your schedule after one week. It works with forced air, heat pump and radiator systems and needs a common wire for installation." },
  { label: "aurora", title: "Devices", text: "Aurora Camera AC-3 (part number AU-3100) records 2K video with night vision up to 8 metres. Clips are stored for 30 days with a Helios Care+ subscription and for 3 days without one." },
  { label: "pebble", title: "Devices", text: "Pebble Sensor PS-12 (part number PB-1200) detects open doors, windows and water leaks. It runs for about 3 years on one CR2477 coin battery and reports to the hub every 20 minutes." },
  // error codes: eight near-identical chunks
  { label: "e2201", title: "Error codes", text: "Error E-2201 means the hub cannot reach the Helios cloud. Check that your router has internet access and restart the hub by unplugging it for 10 seconds." },
  { label: "e2202", title: "Error codes", text: "Error E-2202 means the hub's Wi-Fi password was rejected by the router. Open the app, choose Hub settings, then Wi-Fi, and enter the password again." },
  { label: "e2203", title: "Error codes", text: "Error E-2203 means the Zigbee radio in the hub failed its self test. Restart the hub; if the error returns, the hub needs to be replaced under warranty." },
  { label: "e2204", title: "Error codes", text: "Error E-2204 means a firmware update was interrupted. Leave the hub powered for 15 minutes; it will retry the update by itself." },
  { label: "e2205", title: "Error codes", text: "Error E-2205 means too many devices are paired. The hub allows at most 150 devices, remove devices you no longer use from the app." },
  { label: "e2206", title: "Error codes", text: "Error E-2206 means the hub's clock is wrong, which breaks schedules. Make sure the hub can reach the internet so it can set its time automatically." },
  { label: "e2207", title: "Error codes", text: "Error E-2207 means the camera lost its connection to the hub. Move the camera closer to the hub or add a Wi-Fi extender." },
  { label: "e2208", title: "Error codes", text: "Error E-2208 means the thermostat cannot detect a common wire. Turn off the power at the breaker and check the C terminal on the thermostat base." },
  // firmware notes
  { label: "fw-710", title: "Firmware release notes", text: "Firmware v7.1.0 added support for the Aurora Camera AC-3 and fixed a bug where schedules ran one hour late after the clocks changed." },
  { label: "fw-724", title: "Firmware release notes", text: "Firmware v7.2.4 improved Zigbee range by about 20 percent and added a night mode for the hub's status light." },
  { label: "fw-732", title: "Firmware release notes", text: "Firmware v7.3.2 introduced Thread support on the Helios Hub H2 and removed the old local web interface for security reasons." },
  // policies
  { label: "returns", title: "Returns and refunds", text: "You can return any Helios product within 45 days of delivery for a full refund, as long as it is in its original packaging. Refunds go back to the original payment method within 7 business days." },
  { label: "warranty", title: "Warranty", text: "Helios hardware has a 24 month limited warranty covering defects in materials and workmanship. Damage from water, drops or unauthorised repairs is not covered. Batteries are covered for 6 months." },
  { label: "shipping", title: "Shipping", text: "Standard shipping takes 3 to 5 business days and is free for orders above 75 dollars. Express shipping takes 1 to 2 business days and costs 14 dollars. We ship to the United States, Canada and the European Union." },
  { label: "care-plus", title: "Subscriptions", text: "Helios Care+ costs 4 dollars per month or 40 dollars per year. It includes 30 days of camera clip storage, priority support and one free hardware replacement per year." },
  { label: "cancel", title: "Subscriptions", text: "You can cancel Helios Care+ at any time in the app under Account, then Subscription. The plan stays active until the end of the period you already paid for and is not refunded for the unused part." },
  { label: "tradein", title: "Trade-in program", text: "Send in an old Helios Hub H1 and receive 40 dollars of credit toward a Helios Hub H2. The credit is applied automatically at checkout once we have received your device." },
  { label: "student", title: "Discounts", text: "Students get 15 percent off hardware with the promo code CAMPUS25 at checkout. The code can be used once per customer and cannot be combined with other offers." },
  { label: "privacy", title: "Privacy", text: "Camera video is encrypted in transit and at rest and is stored in data centres in the European Union. We never sell personal data. You can delete all recordings from the app at any time." },
  { label: "retention", title: "Privacy", text: "When you delete your account we remove your recordings and device data within 30 days. Billing records are kept for 7 years because tax law requires it." },
  // legal
  { label: "terms-14-3", title: "Terms of service", text: "Section 14.3: Any dispute arising from the use of Helios products will be settled by binding arbitration in Dublin, Ireland, and not in court. Consumers keep any rights they have under mandatory local law." },
  { label: "terms-9-1", title: "Terms of service", text: "Section 9.1: Our total liability for any claim is limited to the amount you paid for the product that caused the claim. This does not limit liability that cannot be limited by law." },
  // support
  { label: "hours", title: "Contact support", text: "Our support team is available Monday to Friday from 8:00 to 20:00 Eastern Time, and on Saturday from 9:00 to 15:00. Care+ members are answered first." },
  { label: "phone", title: "Contact support", text: "Call us on +1 555 0142 for urgent problems, or email support@helioshome.example. We answer emails within one business day." },
  { label: "escalate", title: "Contact support", text: "If a problem is not solved after two contacts you can ask for a case manager, who owns the case until it is resolved and gives you one direct email address." },
  // installation / how-to
  { label: "wifi", title: "Setup", text: "The Helios Hub connects to 2.4 GHz Wi-Fi networks only. If your router combines 2.4 and 5 GHz under one name, temporarily switch your phone to the 2.4 GHz band while pairing." },
  { label: "pairing", title: "Setup", text: "To pair a new device, open the app, tap Add device and hold the small button on the device for 8 seconds until the light blinks blue." },
  { label: "reset", title: "Setup", text: "To factory reset the hub, hold the reset pin for 15 seconds until the light turns red. This erases all pairings and schedules and cannot be undone." },
  { label: "battery", title: "Maintenance", text: "The Pebble Sensor sends a low battery alert 30 days before it stops working. Open the back cover with a coin and replace the CR2477 battery with the plus side facing up." },
  { label: "mount", title: "Maintenance", text: "Mount the Aurora Camera about 2.5 metres above the ground and angle it slightly down. Avoid pointing it at bright lights, which cause glare at night." },
  { label: "schedules", title: "Automations", text: "Schedules let lights and the thermostat follow your day. In the app choose Automations, then New schedule, pick the devices, the days and the time." },
  { label: "scenes", title: "Automations", text: "Scenes set several devices at once, for example movie night dims the Lumen Strip and lowers the thermostat by two degrees. Create them under Automations, then Scenes." },
  { label: "voice", title: "Integrations", text: "The hub works with Alexa and Google Assistant. Enable the Helios skill in the voice assistant's app and say discover devices to import your lights and thermostat." },
  { label: "matter", title: "Integrations", text: "The Helios Hub H2 supports Matter over Wi-Fi and Thread after firmware v7.3.2. Matter support is not available on the Helios Hub H1." },
  { label: "guests", title: "Accounts", text: "Add family members under Account, then Members. Each member gets their own login and sees the same devices. Only the owner can manage the subscription." },
  { label: "2fa", title: "Accounts", text: "Turn on two factor authentication under Account, then Security. We support authenticator apps; text message codes are not offered because they are less secure." },
  { label: "outage", title: "Service status", text: "During a cloud outage devices keep working locally: schedules, scenes and physical buttons continue. Remote control from the app and camera clip uploads pause until the service returns." },
  { label: "energy", title: "Energy", text: "The Energy tab in the app shows daily electricity use of devices that report power, such as the Lumen Strip, and estimates the monthly cost using the price per kilowatt hour you enter." },
  { label: "recycle", title: "Sustainability", text: "Old Helios devices can be recycled free of charge at any partner drop-off point. Do not throw batteries in household waste; take them to a battery collection point." },
  { label: "jobs", title: "Company", text: "Helios Home was founded in 2019 in Lisbon, Portugal, and has about 120 employees. Open jobs are listed on the careers page of the website." },
  { label: "ship-track", title: "Shipping", text: "You receive a tracking link by email when your order ships. If the package has not moved for 5 days, contact support and we will open an investigation with the carrier." },
  { label: "damaged", title: "Shipping", text: "If your order arrives damaged, take photos of the box and the product within 7 days and send them to support. We ship a replacement at no cost without waiting for the return." },
  { label: "pets", title: "Devices", text: "The Aurora Camera has a pet detection mode that ignores animals under 15 kilograms, which reduces false alerts at night." },
];

export interface BenchQuestion { q: string; gold: string[]; group: "identifier" | "paraphrase" | "mixed" | "unanswerable" }

export const QUESTIONS: BenchQuestion[] = [
  // identifiers: exact tokens that an embedding model blurs together
  { q: "What does E-2205 mean?", gold: ["e2205"], group: "identifier" },
  { q: "I get error E-2207", gold: ["e2207"], group: "identifier" },
  { q: "E-2204 keeps showing on my hub", gold: ["e2204"], group: "identifier" },
  { q: "what is error E-2206", gold: ["e2206"], group: "identifier" },
  { q: "Is HX-3302 still sold?", gold: ["hub-h1"], group: "identifier" },
  { q: "What does part ZP-5500 do?", gold: ["zephyr"], group: "identifier" },
  { q: "what's new in v7.2.4", gold: ["fw-724"], group: "identifier" },
  { q: "v7.1.0 changes", gold: ["fw-710"], group: "identifier" },
  { q: "How do I use the code CAMPUS25?", gold: ["student"], group: "identifier" },
  { q: "What does section 14.3 say?", gold: ["terms-14-3"], group: "identifier" },
  { q: "Which battery is CR2477 used for?", gold: ["pebble", "battery"], group: "identifier" },
  { q: "Is +1 555 0142 your number?", gold: ["phone"], group: "identifier" },
  { q: "LM-9001", gold: ["lumen"], group: "identifier" },
  { q: "Tell me about the Aurora AU-3100", gold: ["aurora"], group: "identifier" },
  // paraphrases: no shared rare words
  { q: "How long do I have to send a product back?", gold: ["returns"], group: "paraphrase" },
  { q: "My lights won't connect to the internet at home", gold: ["wifi", "e2202", "e2201"], group: "paraphrase" },
  { q: "Can I get my money back after cancelling the monthly plan?", gold: ["cancel"], group: "paraphrase" },
  { q: "Who looks at my camera footage and where is it kept?", gold: ["privacy"], group: "paraphrase" },
  { q: "What happens to my devices when your servers are down?", gold: ["outage"], group: "paraphrase" },
  { q: "How do I start over with the hub and wipe everything?", gold: ["reset"], group: "paraphrase" },
  { q: "When can I talk to someone on the phone?", gold: ["hours", "phone"], group: "paraphrase" },
  { q: "Is there a cheaper way to buy for people still in school?", gold: ["student"], group: "paraphrase" },
  { q: "Can my husband also use the app with his own login?", gold: ["guests"], group: "paraphrase" },
  { q: "The package I ordered got crushed on the way", gold: ["damaged"], group: "paraphrase" },
  { q: "What do I get for turning in my old hub?", gold: ["tradein"], group: "paraphrase" },
  { q: "How can I see what my gadgets cost me in electricity?", gold: ["energy"], group: "paraphrase" },
  // paraphrases that contain ordinary numbers: a number in a question must not hijack the ranking
  { q: "Can I still return something after 45 days?", gold: ["returns"], group: "paraphrase" },
  { q: "does the hub work on 5 GHz wifi", gold: ["wifi"], group: "paraphrase" },
  { q: "I paired 150 devices and now it complains", gold: ["e2205", "hub-h2"], group: "paraphrase" },
  { q: "what do I get for 4 dollars a month", gold: ["care-plus"], group: "paraphrase" },
  { q: "my order has not moved for 5 days", gold: ["ship-track"], group: "paraphrase" },
  { q: "can the camera keep 30 days of clips", gold: ["aurora", "care-plus"], group: "paraphrase" },
  // mixed: a rare word plus meaning
  { q: "Does the Thermostat ZT-5 work with a heat pump?", gold: ["zephyr"], group: "mixed" },
  { q: "Can the Hub H1 do Matter?", gold: ["matter"], group: "mixed" },
  { q: "How many devices can the H2 handle before E-2205?", gold: ["hub-h2", "e2205"], group: "mixed" },
  { q: "After v7.3.2 can I still open the local web interface?", gold: ["fw-732"], group: "mixed" },
  { q: "How long are Aurora clips stored without Care+?", gold: ["aurora", "care-plus"], group: "mixed" },
  { q: "Where would an arbitration over a Helios hub take place?", gold: ["terms-14-3"], group: "mixed" },
  // unanswerable: nothing in the knowledge base. Some share product words, some look like identifiers.
  { q: "What does E-9999 mean?", gold: [], group: "unanswerable" },
  { q: "Does Helios sell a robot vacuum?", gold: [], group: "unanswerable" },
  { q: "Who is the CEO of Helios Home?", gold: [], group: "unanswerable" },
  { q: "What is the weather in Lisbon today?", gold: [], group: "unanswerable" },
  { q: "Can I pay for the Helios Hub with bitcoin?", gold: [], group: "unanswerable" },
  { q: "Does the Helios Hub work with Apple HomeKit?", gold: [], group: "unanswerable" },
  { q: "How much does the Helios Hub H3 cost?", gold: [], group: "unanswerable" },
  { q: "Is the Aurora Camera waterproof?", gold: [], group: "unanswerable" },
  { q: "What is the recipe for chocolate cake?", gold: [], group: "unanswerable" },
  { q: "Tell me about part number XX-9999", gold: [], group: "unanswerable" },
  { q: "What does section 22.7 of the terms say?", gold: [], group: "unanswerable" },
  { q: "Which firmware added support for the thermostat?", gold: [], group: "unanswerable" },
  { q: "How do I reset my Helios Home bank account password?", gold: [], group: "unanswerable" },
  { q: "Can the hub control a swimming pool pump?", gold: [], group: "unanswerable" },
];

// ---- scale: hundreds of look-alike chunks (a real support knowledge base has pages and pages of error codes and part numbers) ----
function rng(seed: number) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rand = rng(14);
const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
const SUBJECT = ["the hub", "the camera", "the thermostat", "a sensor", "the LED strip", "the app", "the router link", "the power adapter", "the Zigbee radio", "the cloud account"];
const PROBLEM = ["lost its connection", "reported a low voltage", "failed to finish pairing", "timed out while waiting for an answer", "received corrupt data", "could not sync its clock", "ran out of memory", "overheated", "rejected the saved password", "found no free channel"];
const FIX = ["Restart the device and try again.", "Move it closer to the hub.", "Unplug it for 10 seconds, then plug it back in.", "Update the firmware from the app.", "Remove the device in the app and add it again.", "Check that the power adapter is firmly connected.", "Make sure the router is online.", "Contact support if the error returns.", "Wait 15 minutes; it will recover by itself.", "Replace the battery."];
const codes = new Set<number>();
while (codes.size < 120) codes.add(3000 + Math.floor(rand() * 900));
export const CODE_LIST = [...codes];
for (const n of CODE_LIST) CHUNKS.push({ label: `gen-E-${n}`, title: "Error code reference", text: `Error E-${n} means ${pick(SUBJECT)} ${pick(PROBLEM)}. ${pick(FIX)}` });
const parts = new Set<number>();
while (parts.size < 60) parts.add(2000 + Math.floor(rand() * 7000));
export const PART_LIST = [...parts];
const KIND = ["wall mount", "power adapter", "replacement battery cover", "antenna", "ceiling bracket", "USB-C cable", "mounting screws", "outdoor housing", "extension cable", "spare remote"];
const PART_PREFIX = ["HX", "LM", "ZP", "AU", "PB"];
const partName = (n: number) => `${PART_PREFIX[n % 5]}-${n}`;
for (const n of PART_LIST) CHUNKS.push({ label: `gen-P-${n}`, title: "Accessories catalogue", text: `Part ${partName(n)} is a ${pick(KIND)} for Helios devices. It costs ${5 + (n % 40)} dollars and ships within 2 business days.` });
// questions on a sample of them: the identifier is the only thing that tells the chunks apart
for (const n of CODE_LIST.slice(0, 24)) QUESTIONS.push({ q: pick([`What does E-${n} mean?`, `error E-${n}`, `I see E-${n} on my screen, what now?`]), gold: [`gen-E-${n}`], group: "identifier" });
for (const n of PART_LIST.slice(0, 12)) QUESTIONS.push({ q: pick([`What is ${partName(n)}?`, `how much is ${partName(n)}`, `Tell me about part number ${partName(n)}`]), gold: [`gen-P-${n}`], group: "identifier" });
for (const n of [3999, 3000, 3998, 3001]) if (!codes.has(n)) QUESTIONS.push({ q: `What does E-${n} mean?`, gold: [], group: "unanswerable" });
for (const n of [1111, 9998]) QUESTIONS.push({ q: `What is part ${partName(n)}?`, gold: [], group: "unanswerable" });
