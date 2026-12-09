# Media hub: news, live channels, library, reports and counts

What was built for stories S-225, S-226, S-228, S-229, S-231, S-232, S-234, S-235 and S-236. Nothing here shows a member any outside content until an admin has recorded our permission and a *different* admin has switched the source on.

## How the three tabs work now (S-288 to S-300, 2026-12-08)
Where an older section below says something else about feeds, News, Watch or Live, this section is the current rule. Plan and measurements: [MEDIA_FEEDS_ROADMAP.md](MEDIA_FEEDS_ROADMAP.md). All new Telugu text is machine-drafted and not reviewed.

- **News** shows headlines only, with a choice of all, Telugu or English; no sign-in is needed. YouTube videos are not in it. `GET /media/news?videos=0` is that list; without `videos=0` the answer still holds videos, for other clients.
- **Watch** reads `GET /media/watch`: YouTube videos of the last 12 hours, newest first, 30 rows at a time.
- **Live** lists Telugu channels first. When YouTube refuses to play a channel in our page, the page says it is unavailable, links to YouTube and offers the next channel.
- **Addresses:** `#/media`, `#/media/watch` and `#/media/live` open the tab. A tab opened by address or restored on a reload starts no player.
- **Media admin** shows for each feed the last success, the last error, the number of failures and the next try.

### Schedule
A job reads the due feeds shortly after the server starts and then every 5 minutes; each feed is read at most every 15 minutes, whether or not anybody is visiting. Only one refresh runs at a time, with at most 4 feeds at once. A feed that fails is tried less and less often, up to 6 hours apart (a "try later" answer from the publisher is respected, up to 6 hours). An admin's "refresh now" ignores that wait.

### Fetch limits
https only; private, loopback and link-local addresses are refused when connecting, on every redirect (at most 3); 8 seconds in all; reading stops at 2 MB after decompression; audio and video answers are refused unread. An item without a real date is dropped. `CIVIC_FEED_ALLOW_LOCAL=1` permits local stand-in feeds for the automated tests and must never be set on a deployed server.

### What is kept, and for how long
- We keep a title, a link, the outlet and a time (and a short snippet of a headline where the source allows it). We never download, store, proxy or re-stream a video or a stream.
- **A video row is deleted when the video is 12 hours old**, and is not added again although the publisher's feed still lists it. This includes a video an admin pasted by link: it now lasts 12 hours, not 7 days.
- A headline is deleted after 7 days, even when every fetch is failing.
- Encrypted database backups can still hold a deleted title and link until they expire. Our own admin-approved broadcast videos are a different thing and are not affected.
- `tests/civic/media.nopersist.test.ts` fails if somebody adds a column for bytes, writes a file from the media hub, serves media through it, opens the browser policy to YouTube media or lets the service worker keep outside content.

### Preview on staging (owner's decision, 2026-12-08)
The public staging site (`NODE_ENV=staging`) runs with `CIVIC_PREVIEW_SOURCES=1`: every loaded candidate source is shown, with a banner saying that they have **not** given permission. No permission is recorded by this, and production ignores the setting. Showing outlets without permission on a public site carries legal risk even with the banner. How to switch it off and how to check the site: [DEPLOY_IONOS.md](DEPLOY_IONOS.md).

### Checked against the real feeds (2026-12-08, from a developer machine, preview on)
One refresh cycle: 104 requests and 3 MB (before this work: 921 and 141 MB), peak memory 187 MB with the staging heap limit (before: 365 MB). 85 of 90 news sources were read; refused or silent: The Hans India (two feeds, 403), Deccan Chronicle (403), Andhra Prabha (500) and All India Radio (no answer). News held 150 headlines (57 Telugu, 93 English) and the table 519 videos of the last 12 hours. In a browser 9 of 29 live channels played (ABN, V6, Akashvani, Al Jazeera, DW, Euronews, France 24, NHK World, TRT World); the others were refused by YouTube or did not start. This changes from day to day.

Known limits: YouTube's feeds also list streams that are only scheduled, so the newest Watch entry can be a countdown; the staging server's address may be refused by publishers that answered a home address.

## Sources (S-225)
One record per outlet or channel: name (English, Telugu), its own website, feed or official stream address, what we may show (headline only, or headline plus a short snippet), state (AP, TG or both), the permission note (where the written permission is kept), the date it was given, and a contact for takedowns. Addresses must be https. A new source is **off**. Switching on needs the permission note, a date that is not in the future, a contact, and a different admin than the one who added it. Every step is audited. Admin screen: `#/media-admin`.

## News (S-226)
Reads the outlet's official RSS or Atom feed only (no page scraping, no article bodies). Shows headline, outlet name, time and a link to the publisher in a new tab. Items older than 7 days are not shown. Feeds are read on a schedule (see above); a source not read successfully for 6 hours is flagged "may be out of date". A short "top stories" digest is the newest few items. Every item is labelled as the publisher's, not ours.
**No source is switched on in this build.** The News section stays empty until the owner obtains permissions and an admin records them.

## Live channels (S-228)
A channel always shows a link to its own site. If it gave an official stream address on an approved host (`MEDIA_VIDEO_HOSTS`), a Play button appears (a stream file never starts by itself; for YouTube channels see the auto-start rule below) and the stream is health-checked; if it is down, members see "stream unavailable" and the link. We never record or re-stream. **No channel is switched on in this build.** HLS (.m3u8) needs a player library; it is not added until the owner approves that download.

## Candidate AP and Telangana feeds (S-242)
Two sources are loaded **switched off, with no permission record**: The Hindu, Andhra Pradesh (`https://www.thehindu.com/news/national/andhra-pradesh/feeder/default.rss`) and The Hindu, Telangana (`.../telangana/feeder/default.rss`). Both addresses answered with a valid RSS feed on 2026-11-26. Having a public feed is not permission to republish: the owner must obtain written permission (and check The Hindu's terms), then an admin records it on the source (admin screen, "Record permission") and a *different* admin switches it on. The admin who records the permission cannot also switch the source on. Telugu-language outlets and the two governments' own press feeds are not loaded; their feed addresses and permissions have not been checked.

## Candidate Telugu news channels on YouTube (S-279)
Ten channels' YouTube video feeds are loaded **switched off, with no permission record**: NTV Telugu, TV9 Telugu, 10TV News Telugu, Sakshi TV, ABN Telugu, TV5 News, V6 News Telugu, T News Telugu, Mahaa News and ETV Andhra Pradesh. Each channel id was read from the channel's own YouTube page and its video feed answered with 15 recent videos on 2026-11-27 (ids are in the `mhub_005` migration; recheck an id if a feed ever returns nothing, since channels can have several YouTube channels). Once an admin records the channel's written permission and a *different* admin switches it on, its latest videos appear in the Watch tab list and play in YouTube's no-cookie embed after a tap (nothing loads from YouTube before). We keep only title, link and time, never the video. Not loaded: live streams (need a live video link or the channel's own permission), Eenadu/ETV news channel variants and TV5's other channels, which are separate YouTube channels.

## Harvested candidates (S-280 to S-282)
2026-11-27: 21 more news feeds, 8 more YouTube video channels and 15 live news channels (by YouTube channel live address) are loaded switched off with no permission record. The research, what answered, what failed and the terms found (PIB's own copyright policy allows free reproduction) are in [MEDIA_SOURCES_RESEARCH.md](MEDIA_SOURCES_RESEARCH.md). A live channel may now be given as `https://www.youtube.com/channel/UC.../live`; it plays in YouTube's no-cookie live embed after a tap.

## News layout: tiles and a swipe feed (S-287)
On a wide screen the News tab is a grid of tiles (one to three columns): outlet, time and headline, a button that opens the summary and the Report control (signed-in members), and the link to the publisher, which is always shown. On a phone (under 768 px) it opens on a swipe feed: one story fills the screen and a swipe up moves to the next (native scroll snapping, so it feels like the phone; the arrow buttons and the arrow keys do the same; "Swipe up for the next story" and a count show where you are). A phone can switch to tiles and back, and the choice is remembered for the browser session. Only the first 40 stories of the feed (30 earlier stories in tiles) are drawn; more are added as the reader nears the end or taps "show more", because the feed holds hundreds. News holds no videos and loads nothing from YouTube (videos are in Watch). The Telugu text of the new buttons is machine-drafted and not reviewed by a native speaker.

## Preview mode and the second harvest (S-283 to S-286)
`CIVIC_PREVIEW_SOURCES=1` (development and staging only, ignored in production, off in the automated tests) switches on every loaded candidate news feed, video channel and live channel so the three tabs can be tried with real content. Each switched-on source carries the note "PREVIEW ONLY (development setting): no permission has been recorded for this source", and a banner on the Media tab says so. This is not permission and not a way to publish: production never reads the setting, and turning it off puts the candidates back off (a source an admin switched on, or one with a real permission record, is never touched). The News API now reads headlines (150) and YouTube videos (400) separately so a long video list does not crowd out headlines.

The second harvest (2026-11-27) added 25 news feeds (national and international: Hindustan Times, Firstpost, Vaartha, The Hindu national and Telangana, Indian Express, Times of India, BBC, Sky, Euronews, ABC Australia, NPR, CNA, UN News, NASA, GreatAndhra and others), 16 video channels and 14 live channels (Prime9, ETV Telangana, CVR News, Akashvani AIR, NDTV, India Today, Times Now, CNN-News18, Euronews, FRANCE 24, Sky News, ABC Australia, NHK World, TRT World). With preview on, a 90-second check showed about 500 items, 365 of them videos, 90 sources and 30 live channels, from 52 outlets.

## Candidate Google News feeds (S-278)
Four Google News topic feeds are loaded **switched off, with no permission record**: Andhra Pradesh and Telangana, each in English and in Telugu (`https://news.google.com/rss/search?q=...&hl=en-IN|te&gl=IN&ceid=IN:en|te`). All four answered with a valid RSS feed on 2026-11-26 (about 110 headlines each). A Google News feed is an index of many publishers: each headline names its publisher and links to Google's redirect to the publisher's page, so the publishers' rights and Google's own terms for the feed are for the owner to read before an admin records permission and a different admin switches a feed on. Headlines only, no story text, like every other source.

## Candidate Telugu channel feeds (S-244)
Loaded switched off with no permission record, like the Hindu feeds: NTV Telugu (`https://ntvtelugu.com/feed`), TV9 Telugu (`https://tv9telugu.com/feed`), 10TV (`https://10tv.in/feed`) and Sakshi (`https://www.sakshi.com/rss.xml`). All four answered with a valid RSS feed on 2026-11-26. A public feed is not permission to republish: obtain written permission, record it on the source, and let a different admin switch it on. Not loaded: Eenadu and Andhra Jyothy (no working feed address found), and TV5, ABN and others (not checked). Also found working but not loaded, because they are not channels or not checked for terms: Visala Andhra, Mana Telangana, Oneindia Telugu, Prabha, Telangana Today.

## Demo news preview (S-245)
For looking at the News tab before any outlet is cleared: set `CIVIC_DEMO_NEWS=1` (development only, refused in production). One source labelled "DEMO outlet (sample headlines, not real news)" appears with five headlines we wrote, each marked as a sample, linking to example.com. The same setting adds one labelled sample live channel that plays a short clip from `public/demo/sample-1.webm`. The Watch tab has no sample clips (removed 2026-12-03). It is not a real outlet and is not in the real source list for production. The automated tests leave it off.

## Watch list age and Live auto-start (2026-12-02)
- The Watch list shows YouTube news videos posted in the **last 12 hours** only (`WATCH_RECENT_HOURS` in `playerLogic.ts`). Our own approved videos and the library are not filtered by age. The server enforces the same 12 hours and deletes older video rows. News headlines are kept 7 days.
- Choosing the **Live** tab starts a default Telugu channel at once (`DEFAULT_LIVE_IDS`, ABN Telugu first (it carries the live video link chosen on 2026-12-03, `youtube.com/watch?v=HoYsWagMFfE`, set by migration `mhub_012` without recording any permission), then TV9, NTV, Sakshi, 10TV, TV5, Mahaa; only channels an admin switched on). **This changes the earlier rule that nothing loads from YouTube until Play is tapped**: choosing the tab now loads the YouTube player, and the screen says so with a Hide player button. A tab restored after a reload does not auto-start. The privacy wording for this needs counsel review.
- Limit: YouTube's per-channel live embed can answer "This video is unavailable" for a channel even while it broadcasts. The player reports that error to our page, which then shows its own "unavailable" state; we cannot make such a channel playable by its channel address.
- **Pinned stream links (2026-12-09, `mhub_014_live_video_links`):** many such channels do play by the video link of their all-day stream, so 15 were pinned (TV9, NTV, Sakshi, 10TV, TV5, V6, T News, Mahaa, Prime9, CVR, CNN-News18, India Today, NDTV, Sansad TV, Sky News), each checked playing inside teluguvoter.com. ABC News Australia was refused later the same day and was pinned too (`mhub_015_abc_live_video`). Addresses only; no permission is recorded. A link stops working when the channel restarts its stream. ETV Andhra Pradesh and ETV Telangana refuse embedding by video link too; Times Now's all-day stream is refused (only its short topic streams embed); DD Saptagiri had no live stream.
- **Live video link (admin):** in Media admin, a live channel that has a permission record has a "Link of the video that is live now" box (`POST /admin/sources/:id/stream`; watch, youtu.be or /live/ link, or the channel's own live address to go back). Saving switches the channel off; a **different** admin switches it on. A channel with a specific video link is preferred as the Live tab's default. The link must be renewed when the channel starts a new stream.

## Watch starts the latest video (2026-12-03)
Choosing the **Watch** tab starts the most recently posted video in the list once, with a line saying so (for a YouTube video: its player has loaded and YouTube can see the visitor’s address). A tab restored after a reload starts nothing.
- **Play through:** when a video finishes (or YouTube reports it cannot be played) the following row of the list starts; it stops at the end of the list, and a checkbox under the player turns this off. The YouTube end signal is read from messages the embed sends; no YouTube script is loaded into the page.
- **Thumbnails:** rows for YouTube videos show YouTube's own thumbnail from `i.ytimg.com` (lazy-loaded, no referrer; added to the Content-Security-Policy `img-src`). So opening Watch lets Google see the visitor's address even before a video plays; the list says so. Privacy wording needs counsel review. This replaces the earlier rule that nothing loads from YouTube until a row is chosen; the wording needs counsel review. A browser may block autoplay with sound, leaving the player ready to press play.

## Watch player with a video list (S-243)
The top of the Watch tab is a stage with a list beside it (below it on a phone). The list holds our own approved videos (signed-in members) and the YouTube videos from news sources an admin switched on, in a fixed order with each video listed once. Choosing a row shows it in the stage: our own video plays from its file with the browser's controls; a YouTube video loads only YouTube's no-cookie embed. What starts by itself is described above. Next and Previous step through the list. There are no recommendations and no watch history. The file and link players below stay as they were.

## YouTube channels (S-238)
A news source can be a YouTube channel: the admin enters the channel id (About tab, Share channel, Copy channel ID; it starts with UC). We build YouTube's official public feed address ourselves and read only title, link and date. Each video appears in the Watch list (not in News). The Watch tab loads YouTube's thumbnails and starts the latest video when a person chooses the tab (see above); only YouTube's no-cookie embed player loads (the CSP allows only `www.youtube-nocookie.com` for frames). YouTube can see the visitor's address then, and the page says so. We never download, copy or re-host a video. The source needs the same permission record and a different admin to switch on. **No channel is switched on in this build**, and channel ids must come from the owner. Counsel should confirm that embedding a channel's videos is covered by its permission and by YouTube's terms.

### Paste a single YouTube video (S-239)
In the media admin screen, "Add one YouTube video by link" takes the link, a headline typed by the admin (nothing is copied from YouTube), the channel name, and the permission record. It becomes its own switched-off source with no feed; a different admin switches it on; it shows in Watch for 12 hours and plays in the same no-cookie player. Reports and takedown work as for any source.

## Play a YouTube link (S-240)
In the Watch section a member can paste any YouTube video link and play it in YouTube's own no-cookie player. It is the member's own choice, so it needs no admin approval and shows nothing to anyone else. The link is read in the browser only: it is not sent to our server, not stored (no cookie, no local storage) and not counted. Only `www.youtube-nocookie.com` may be framed (CSP). YouTube sees the member's address once the player loads; the page says so. Links that are not YouTube video links are refused.

## Library and transcripts (S-229)
A broadcast video can be flagged "also keep in the Watch library" and carry a transcript (20 to 4000 characters, no links). Only our own or licensed items; same approval rule as any broadcast.

## Silence windows and corrections (S-231)
An admin enters a window (label, start, end, at most 14 days). While it runs, nothing new goes live: approving a video inside a window sets its start to the window's end, and videos already waiting are held. Ending a running window early needs a different admin, and releases what it was holding. A video withdrawn in the last 7 days appears as a correction with its note. **Not done:** the real election dates and counsel's reading of the Model Code; the neutrality checklist is still counsel's to approve. The system knows no dates by itself; an admin must enter them.

## Member mute (S-232)
A "mute new-video alerts on this device" tick on the Media tab hides the Media badge and the automatic jump to From us. It is stored only in the browser. Not done: email choices or unsubscribe (no video email is sent).

## Reports and takedown (S-234)
Every news item, live channel and video has a Report button (reason plus an optional note, no links). One report per person per item, stored with a keyed hash and **no person id**. An admin dismisses or takes down: news is hidden, a video is recalled (a correction shows), a channel is switched off.

## Counts without tracking (S-236)
A click on a news or channel link and a play are counted per item per day as plain numbers. A YouTube video counts when a reader chooses it in Watch (a row, Previous or Next), once per page view; a video that starts by itself is not counted. No cookie, no person, no watch list. A count outlives its video row (12 hours), and the Numbers list then names it "an item no longer kept". The admin Numbers list shows nothing under 10.

## Not done / needs the owner
- Which outlets and channels, and their written permissions (S-226, S-228).
- Hosting and cost (S-233): see `docs/decisions/S-233-media-hosting.md`.
- District filter for news; HLS player; Telugu review of all Media text; counsel on silence-period dates and the Model Code.

Tests: E2E-223, E2E-224 (unit), E2E-225, E2E-226 (e2e, recorded with `npm run e2e:media-videos`), E2E-475 to E2E-477 (guards, `tests/civic/media.nopersist.test.ts`), E2E-478 to E2E-482 (the three tabs signed out, `e2e/media-feeds.spec.ts`).
