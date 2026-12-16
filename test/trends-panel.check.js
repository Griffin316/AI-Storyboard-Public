/* The Trends view of the Ideas card, in the panel as the CEP extension runs it. */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { REGISTRY } = require("../lib/providers.js");
const Ideas = require("../lib/ideas.js");
const { response } = require("./helpers.js");
const { fakeGoogle } = require("./fake-google.js");
const { boot, JSDOM } = require("./panel-boot.js");

test("Trends: the popular videos with their tags, the tags and words ranked, what people search for; a click makes one the topic; Find ideas uses them", { skip: !JSDOM && "jsdom not installed" }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aisb-trend-"));
  const story = path.join(tmp, "Wand");
  fs.mkdirSync(story);
  fs.mkdirSync(path.join(tmp, "config"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "config", "secrets.json"), JSON.stringify({ YOUTUBE_CLIENT_SECRET: "secret-1", YOUTUBE_REFRESH_TOKEN: "1//refresh-abc" }));
  const asked = [];
  REGISTRY.llm.fake = async (req) => { asked.push(req); return JSON.stringify({ ideas: [{ title: "Owl Court", logline: "An owl judges a mouse. The mouse wins." }] }); };
  const b = await boot(tmp, story, { config: {
    llm: { provider: "fake" }, tts: { provider: "fake" }, image: { provider: "fake" }, video: { provider: "fake" }, score: { provider: "fake" }, premiere: { followProject: false },
    publish: { youtube: { clientId: "client-1.apps.googleusercontent.com", categoryId: "23", channel: { id: "UC1", title: "Example Films" } } },
  } });
  const { S, doc, click, type, card } = b;
  const google = fakeGoogle();
  const calls = [];
  b.host.fetch = async (url, init) => {
    if (/googleapis\.com\/youtube\/v3\/videos\?/.test(url)) {
      calls.push(url);
      return response({ items: [
        { id: "v1", snippet: { title: "Wizard Prank Gone Wrong", channelTitle: "Prank Lab", tags: ["prank", "wizard", "comedy"], publishedAt: "2026-12-07T10:00:00Z" }, statistics: { viewCount: "3100000", likeCount: "90000" } },
        { id: "v2", snippet: { title: "The wizard who lost everything", channelTitle: "Tiny Films", tags: ["wizard", "short film"] }, statistics: { viewCount: "480000" } },
      ] });
    }
    if (/suggestqueries/.test(url)) { calls.push(url); const q = decodeURIComponent(/q=([^&]+)$/.exec(url)[1]); return response(JSON.stringify([q, q === "owls" ? ["owls funny", "owls hooting"] : q === "owls c" ? ["owls court"] : []])); }
    return google.fetch(url, init);
  };
  try {
    await click('[data-action="chooseFolder"]');
    await click('[data-tab="script"]');
    type('[data-bind="ui.ideaBrief"]', "owls");
    await click('[data-action="showTrends"]');
    assert.equal(S.errors.get("trends"), undefined);
    const view = () => card("Ideas").querySelector(".trends");
    assert.ok(view(), "the view opens and reads the trends");
    assert.match(calls[0], /chart=mostPopular&maxResults=50&regionCode=US&videoCategoryId=23/, "the chart of the category uploads go in");
    assert.equal(calls.length, 28);
    const t = view().textContent;
    assert.match(t, /What people search for about “owls” 3/);
    assert.deepEqual([...view().querySelectorAll(".chips")[0].querySelectorAll(".chip")].map((c) => c.textContent.trim()), ["owls funny", "owls hooting", "owls court"]);
    assert.match(t, /Tags on the popular videos 4[^]*wizard\s*2[^]*prank\s*1/);
    assert.match(t, /Words in their titles\s*wizard\s*2/);
    assert.match(t, /Most popular now 2\s*1\. Wizard Prank Gone Wrong\s*Prank Lab · 3\.1M views · 90K likes · 2026-12-07\s*prank · wizard · comedy/);
    assert.equal(view().querySelector('.trendrow [data-action="openLink"]').dataset.url, "https://www.youtube.com/watch?v=v1");
    assert.equal(S.project.trends.query, "owls", "kept with the story");

    // A tag becomes the topic; the view says the trends are for another topic now.
    view().querySelector('.chip[data-text="short film"]').click();
    await b.idle();
    assert.equal(doc.querySelector('[data-bind="ui.ideaBrief"]').value, "short film");
    assert.match(view().textContent, /the topic, country or chart changed: press Refresh/);
    type('[data-bind="ui.ideaBrief"]', "owls");

    // Find ideas uses the trends that were read (no second round of looking), and the copy has them all.
    const before = calls.length;
    await click('[data-action="findIdeas"]');
    assert.equal(S.errors.get("ideas"), undefined);
    assert.equal(calls.length, before, "fresh trends are not read again");
    assert.match(asked.at(-1).prompt, /- Wizard Prank Gone Wrong \| Prank Lab \| 3\.1M[^]*- owls funny\n- owls hooting\n- owls court$/);
    assert.match(Ideas.trendsText(S.project.trends), /SEARCHED FOR “owls” \(3\)[^]*TAGS ON THE POPULAR VIDEOS\nwizard\t2 videos/);

    // Another country and the chart of everything: Refresh reads that.
    const region = view().querySelector('[data-bind="cfg.ideas.region"]');
    region.value = "gb"; region.dispatchEvent(new b.win.Event("change", { bubbles: true }));
    const chart = view().querySelector('[data-bind="cfg.ideas.category"]');
    chart.value = "0"; chart.dispatchEvent(new b.win.Event("change", { bubbles: true }));
    await click('[data-action="refreshTrends"]');
    assert.match(calls.filter((u) => /mostPopular/.test(u)).at(-1), /regionCode=GB$/, "no category: the chart of everything");
    assert.match(view().textContent, /· GB · all categories · topic “owls”/);
    // Hidden again.
    await click('[data-action="showTrends"]');
    assert.equal(view(), null);
  } finally {
    b.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
