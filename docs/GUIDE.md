# AI Storyboard: user guide

A Premiere Pro plugin that turns a story script into an edit. You plan with readable placeholders, record the voices, design the characters and locations, cut in Premiere, and fill your cut with image and video takes.

It ships in two forms from the same code:

| Your Premiere | Use | Appears under |
|---|---|---|
| **25.5 and older** (e.g. 25.2) | The **extension** (CEP): `release/AI-Storyboard-<version>-Premiere-25.5-and-older.zip` | Window → Extensions |
| **25.6 and newer** | The **UXP plugin**: `release/AI-Storyboard-<version>-Premiere-25.6-and-newer.zip` | Window → UXP Plugins |

Premiere only loads UXP plugins from 25.6 onward, which is why older versions need the extension. The extension also runs on newer versions. Check yours under Help → About Premiere Pro.

## The workflow

1. **Plan.** Paste the script and break it down (rules or an LLM). Every shot is labelled with **who**, **where**, **when**, **framing** and **action**. **Sync** builds a Premiere sequence of placeholder cards showing those labels, with a marker per shot.
2. **Voice.** Generate the TTS (default **Gemini 3.8 Flash TTS**). The next sync re-times every shot to the real dialogue, which sits on A2.
3. **Design.** In **Cast** and **Locations**, describe each character and place, generate a **reference picture** (a portrait of a character, one wide view of a place), and approve one. Approved pictures are sent as reference images with every shot they appear in.
4. **Edit.** Cut the animatic in Premiere: trim, reorder, delete, slide lines, add your own music and titles. Then press **Read cut**. The plugin adopts your shot lengths, order, deleted shots and line timing, and video is rendered to those lengths.
5. **Fill.** Generate image and video **takes**, pick the best of each, and press **Fill cut**. The chosen takes are dropped into your sequence in place. Clips the plugin didn't make are never touched.
6. **Score.** On the **Score** tab the text model spots the film (where music plays, the sound of each place, the effects each shot needs) and ComfyUI generates it. Sync or Fill cut puts it on the timeline, mixed under the dialogue. See [Score](#score-music-ambience-and-sound-effects).

### Make film: every step at one press

**Make film** (first button in the toolbar, also in the panel menu) runs the whole workflow on the whole film, one step after the other:

| Step | What it does |
|---|---|
| 1. Shots | Breaks the script down with the text model (the built-in rules stand in when it cannot be reached; a JSON script is read as written). Skipped when the story already has shots. |
| 2. Looks | Writes the look and the voice description of every character and location that has none. |
| 3. Voices | Generates every missing or outdated line. Shots that are then too long for one clip of the video model, and have no picture yet, are split. |
| 4. Reference pictures | Stages the shots (the text model's last turn before ComfyUI draws), then makes one reference picture for every character and location that appears in a shot and has none. |
| 5. Images | Draws every missing or outdated picture from its enhanced prompt (see below). |
| 6. Video | Animates every shot that has its picture (and, for voice-driven shots, its voice). |
| 7. Score | Spots the film if it has no score yet, then generates every missing cue. |
| 8. Timeline | Builds a new sequence in Premiere, or, in a locked cut, fills the cut in place. |

- Every step does only what is missing or out of date, so pressing **Make film** again never makes anything twice. After a stop or a failure it carries on from where it was.
- A step that fails does not hold up the ones after it: they work with what there is (a shot without a video goes on the timeline as its still). The last line of the Log sums up every step and says what is still owed and why.
- While it runs, **Abort** takes the button's place (see [Abort](#abort)). What is finished is kept.
- **Prompt enhancement is built in**, in two layers, both on by default. First the text model writes each shot's *staging*: camera, where everyone is, poses and sizes. Then, with ComfyUI's built-in FLUX workflows, the image model's own prompt upsampler expands that text before it draws. The Log says so when the Images step starts. To switch them off: `staging` and `promptUpsampler` under Settings → Image generation. A workflow you load yourself is run as it is.
- It makes one take of everything and uses the first reference picture of each character and place. To choose between versions, add takes afterwards with the buttons on each shot, cue or reference; Make film leaves your picks alone.

The steps can still be run one at a time, as described above.

### By scene, by shot

A **scene** is a run of shots in one place at one time: what a slugline (`INT. TOWER - NIGHT`) starts in the script. Scenes are read from the shots' *location* and *time*, so they always follow the shot list as it is now; a shot that names no place stays in the scene before it.

**How Make film works through the film** is the choice next to the button:

| Choice | What happens |
|---|---|
| **Whole film** (default) | One step at a time for every shot: all voices, then all pictures, then all video. Each model is loaded once, so this is the quickest overall. |
| **Scene by scene** | Each scene gets its voices, reference pictures, images and video before the next scene begins. |
| **Shot by shot** | The same, one shot at a time: shot 1 is finished before shot 2 is begun. |

By scene and by shot, finished shots turn up sooner and a run that is aborted leaves whole scenes done instead of every shot half done. ComfyUI swaps between the image and the video model at every scene or shot, which costs loading time. The shots, the looks, the score and the timeline are always done for the whole film.

**The Shots tab** lists the shots **By shot** (one list) or **By scene**. By scene, every scene has a heading with its place and time, its length, how much of it is voiced, drawn and animated, and a **Make scene** button; click the heading to fold the scene away.

- **Make scene** makes what that scene still needs and nothing else: voices, reference pictures, images and video for its shots.
- **Make this shot**, in a shot's ⋯ menu, does the same for one shot (the menu also offers the shot's scene).
- Both leave the score alone, and reach the timeline only in a locked cut, which they fill in place. Otherwise **Sync** or **Make film** puts the result on the timeline.

### Abort

**Abort** is the red button in the toolbar, in the place of Make film (next to it when something else is running). It is there whenever anything runs, also in the toolbar strip and as **Abort (Stop All Jobs)** in the panel menu.

- Everything stops at once: every running job, and a Make film run does not start its next step.
- A request in flight is dropped. In ComfyUI the render that is running is interrupted and the ones waiting in its queue are withdrawn, so the graphics card is free again.
- What is finished is kept, and nothing half made is saved as a take. Press Make film again and it carries on with what is missing.
- The Log says when nothing is running any more. A step inside Premiere (placing clips) cannot be broken off midway: it ends as soon as Premiere returns.

Before a cut is locked, each **Sync** creates a new sequence (`<title> – Animatic v3`), so earlier ones are never overwritten.

## One story per Premiere project

The panel shows the story of the Premiere project that is open. There is nothing to switch by hand:

- **A new Premiere project starts a new, empty story**, named after the project. It is kept in a folder beside the project file (`Film.prproj` → `Film Storyboard`). The folder is only made when the story has something in it, so opening other projects leaves nothing behind.
- **Going back to a project brings its story back**: script, shots, cast, takes, score and settings of the cut, as you left them. With several projects open, the panel follows the one that is in front.
- **Change folder** keeps the story of the project that is open somewhere else; that choice is remembered for that project.
- The header shows whose story it is (`Film · D:\Films\Film Storyboard`).
- A story is never swapped while work is running: when you switch projects during a render, the other story opens once the work is done.
- After updating from an earlier version, the story you had open stays with the project that is open then.

Plugin settings (models, workflows, voices of the providers, levels) are shared by all projects; everything else belongs to the story. `premiere.followProject: false` under Settings → Premiere timeline turns this off: the panel then keeps the folder you chose, whichever project is open. In the UXP plugin (Premiere 25.6 and newer) Premiere asks for the folder once per project, because a plugin there may only open folders you have picked.

### Several stories at once: story panels

The panel works on one story; **+ Story panel** (top of the panel) opens **AI Storyboard 2** (then 3 and 4; also under Window → Extensions), a panel of its own for another story at the same time. Dock them side by side or as tabs.

- Each story panel has its **own story, jobs, log and assistant**: make the pictures of one film while another renders. ComfyUI, the voice server and Ollama take the work of all of them in turn.
- **Where stories are kept**: each story is a folder (storyboard.json and its pictures, voices, videos). The first panel's is the Premiere project's (a folder beside the project file, `Film.prproj` → `Film Storyboard`, unless you chose another). A **new story** (from the switcher, the phone, an idea or a song) is a new folder **beside the story you are in** (the same parent folder: next to `the alley` if that is open).
- **The story switcher** at the top of every panel: a story this PC has had (one open in another panel says where), **+ New story…** (a name and, if you like, what it is about: it opens on the chat, where the assistant sets it up), or **Open a folder…**. No folder dialog needed for your own stories. It is hidden while work runs.
- **Choose folder** in a new panel to pick its story; it opens that story again next time. AI Storyboard 2 to 4 keep their story whichever Premiere project is in front; the first panel follows the Premiere project as before.
- **A story is open in one panel at a time**: opening it in a second one says where it is open instead, so two panels never write over each other.
- **Settings** are shared: a change made in one panel reaches the others within a few seconds. The toolbar strip belongs to the first panel.
- **Phone**: each story panel has its own phone remote, on the next port (8765, 8766, 8767…), and a phone paired once reaches all of them. When two or more stories are open, a **story picker** at the top of the phone page switches Chat, Story, Activity and Videos to that story. If its panel is closed, the phone goes back to the first story. With Windows' firewall, allow CEPHtmlEngine once, as for the first panel; over Tailscale nothing more is needed.
- **Start a story from the phone**: the story picker's **+ New story…** opens a sheet: a story this PC has had (not open now), **A new music video** (choose the song on the phone), or **A new story** by name (and, if you like, what it is about). It opens in the next free story panel on the PC (a new story's folder goes beside the current story's), and the phone switches to it once it is up. **A new story starts in the chat**: its panel opens on the Assistant (the phone on Chat), and the assistant sets it up with you: a few short questions (the idea, who is in it, how long, the look) unless you said enough already, then it writes the script (`write_script`), sets the look, breaks it down into shots and offers to make the film. The phone opens only stories the PC knows, or new ones by name: never a folder of its choosing.
- **An idea as a story of its own**: each suggested film (Script tab, Ideas) has **New story**: its folder is made, it opens in the next free story panel, and its script is written there as it opens. The story you are in stays as it is. From the phone's Story tab too; the phone follows it.
- **A song as a music video of its own**: the Music video card's **Your song, as a new story…** (or the phone's **A new music video**): the song goes into a new story named after it, which opens in the next free story panel and sets itself up: its vocals isolated, the song cut into shots, the pictures written (with a text model). Then Make film there.
- After an update installed from the first panel, the other story panels load the new version too.
- A story panel that cannot start shows why (or, after half a minute, that it did not draw itself) instead of staying blank; panels that Premiere runs in one Node each load their own copy of the plugin.
- **Memory**: pictures are shown in the panels as small copies (at most 640 wide, made once in the story's `.thumbs` folder), not at their full size: a story of fifty 4-megapixel shots shown full size could run a panel out of memory. The files themselves are untouched.
- **If a panel stops without closing** (a crash), its next start says in the log (on the phone too) when, with which story, while doing what, and how much memory it used; the record is kept in `%APPDATA%\AI Storyboard\crashes`. Send that line, and the cause can be found.
- Sequences of every story go into the Premiere project that is in front: keep each story's Premiere project in front when you Sync or render it.

## Ideas: what to make next

The **Ideas** card at the top of the **Script** tab proposes films before there is a script.

- Type what it should be about (a topic, a genre, a feeling, or nothing), choose a length, press **Find ideas**. The text model proposes **five premises** this plugin can make well (few characters, few places), each with its title, what happens in the **first seconds**, why it should find viewers, its thumbnail, the **Short** in it, and the phrases people would search for.
- **What it reads first.** With a channel connected (Publish tab), what is **most popular on YouTube right now** in your category and country; and what people **type into YouTube's search** about your topic. Both show what people want at the moment; neither is copied: the ideas are told to use no real person, brand or somebody else's video. Without a connection it works from your topic and the searches alone.
- **Write this script** writes the script of the idea you pick, in the plugin's own script format, and makes it the story's title and script. Read it, change it, press **Make film**. A story that already has a script asks before it is replaced.
- The idea stays with the story: the **Publish** text is written towards its search phrases, and **Pick with AI** for the Short knows the moment the film was written around.
- **Trends** shows what the ideas are made from, as it comes from YouTube:
  - **What people search for** about your topic: YouTube's search-box suggestions for the topic, and for the topic followed by each letter (“wizard comedy a”, “… b”), which brings out the longer phrases people type.
  - **Tags on the popular videos**, ranked by how many of them use each tag (hover for their views together), and the **words in their titles** that recur.
  - **Most popular now**: the chart's videos, with their channel, views, likes, date and tags; click a title to open it on YouTube.
  - Click any phrase, tag or word to make it the topic. Choose the **country** and the **chart** (the category uploads go in, all categories, or another) and press **Refresh**. **Copy all** gives it as text.
  - What was read is kept with the story; **Find ideas** uses it while it is fresh (half an hour) instead of reading it again.
- Settings (**Settings → Ideas**): `region` (the country of the chart, a two-letter code), `category`, `seconds`, and whether the chart and the searches are read.
- Google Trends itself is not used: its official interface is only open to testers Google has approved. YouTube's own chart and search box say more about what people watch there.

## Inside Premiere

Premiere does not let plugins add items to its own right-click menus or its own toolbar (Adobe's API only offers panels and menu commands). The plugin uses everything that is available:

| Where | What |
|---|---|
| **Window → UXP Plugins → AI Storyboard** | Menu commands: Make Film, Sync Animatic, Read Cut, Fill Locked Cut, Generate Voices / Images, Animate Shots, Generate Score, Abort (Stop All Jobs), Run Self-Test. Premiere doesn't support keyboard shortcuts for plugin commands yet. |
| **AI Storyboard Toolbar** panel | A thin strip with the pipeline buttons and live status. Dock it above or beside the timeline. Open it from Window → UXP Plugins. |
| Panel menu (☰ on the panel tab) | The same commands. |
| **Timeline selection** | Select a clip in the timeline and its shot appears at the top of the panel with quick actions. The toolbar buttons then act on the selected shots only. |
| Right-click in the panel | Right-click a shot or voice line (or press **⋯**) for takes, preview, go-to-in-timeline, split, duplicate, move, delete. |
| **▶** buttons | Play a voice or video take in Premiere's Source Monitor. |

## But / therefore: every beat causes or complicates the next

A story holds together when every beat happens **because of** the one before it (*therefore*) or goes **against** it (*but*, *however*: a reversal, an obstacle, a surprise). Beats that only follow one another (*and then… and then…*) make a list of events instead of a story. This is the rule Trey Parker and Matt Stone describe for writing their scripts.

- **Check the beats** (Script tab, under the script): the text model lists the story's beats in order with the honest link between each pair. The *and then* links are marked.
- **Replace the ands** rewrites the script so every *and then* becomes a *but*, a *however* or a *therefore*: it adds a cause, an obstacle or a reversal, cuts a beat that leads nowhere, and changes nothing else (same format, people, places, tone and length). The new chain is read at once so you can see what changed. **Undo rewrite** puts the old script back. Shots already broken down stay those of the old script until you break it down again.
- Scripts written from an idea (Ideas) are written to the rule from the start.

## Coverage: a scene shot and cut, not a row of slides

A scene plays as one scene when it is covered the way a film crew does it: a **wide master** that shows where everyone is, **shot and reverse shot** for the dialogue (singles, over-the-shoulders, close-ups), **reactions** of whoever listens and **inserts** of what matters. The editor then cuts between them.

- **New scripts are written that way.** Break down with AI, the scripts written from an idea, and the brief in `script-format/llm-instructions.md` all write coverage: every shot has a **framing** and the side of the place the camera faces (**view**).
- **An existing story:** **Add coverage** (Shots toolbar) has the text model cover every scene not covered yet; **Cover** on a scene's header (By scene) does one scene, or does it again. The scene's shots are replaced by its camera setups. **Every line is kept, in order, with its recorded voice**; an answer that drops, repeats or reorders a line is refused and nothing changes. A line can be heard over a reaction shot of the listener. Scenes with pictures or videos ask once more (the new shots are drawn again; the old files stay in the folder). A story locked to a cut is not covered.
- **The wall the camera faces** (walls named as seen from the entrance): `front` faces the far wall (the camera at the entrance), `reverse` faces the entrance (from the far end), `left` and `right` face the side walls. In a conversation the two people are filmed from opposite views, each on their own side of the frame. It is in the shot editor (**Camera faces**), the script (`[view: left]`) and JSON scripts (`"view"`). The blocking and the staging fill it in for a shot that does not say.

### Where everyone is: blocking

Before a scene is staged, the text model decides its **blocking** once for the whole scene: the layout of the place (where the entrance, the furniture and the windows are), where each character is (against which wall, at which piece of furniture, across from whom), which way each faces, and who moves where. It also picks the wall each shot faces. Every shot's staging follows it, so the same two people stay on the same sides of the room, and of the frame, from shot to shot.

- It is shown on each scene (Shots, **By scene**): change the words and the scene's shots are staged again; **Block again** has the text model decide it anew. Coverage decides the blocking together with the shots.
- Scenes with nobody in them (title cards, empty places) are not blocked. A text model that cannot be reached leaves the scene unblocked, and it is not asked again for ten minutes.
- `image.blocking: false` turns it off.

### Every place from every side

Each location has its **reference view** (from the entrance) and, under **Angles**, the place **from the far end**, **facing the left wall** and **facing the right wall**. Each angle is drawn from the pictures of the place made before it, so it is the same room. **Draw all angles** does the missing ones; **Make film** first blocks every scene still to come, then draws every side of every place that those shots face, before the first picture of a shot.

- A **wide** shot is drawn against the picture of the side it faces.
- A **medium** shot (medium, two-shot, over-the-shoulder) with a view is drawn against that side as the background, with the camera much closer.
- A **close-up** gets the place in words, so the wide view does not pull the frame back.
- `image.locationViews` (Settings) lists the angles to draw (`["reverse", "left", "right"]`); `image.locationAngles: false` keeps one view of each place.

## Issues: what is wrong, checked for after every picture

Tell the plugin once what is wrong and it looks for it from then on. Each shot has an **Issues** box under its image takes.

- **Log it**: write what is wrong (“Merlin's beard is brown, it should be white”, “the owl has two heads”, “text on the wall”) and choose which pictures it concerns: **this shot**, **the whole film**, or **every film** (kept in the settings, for problems the image model keeps making). An issue for the film that names a character or a place is looked for only in the shots where they are.
- **Log and fix now**: the same, and the shot's picture is corrected at once.
- **The check**: after a picture is made, a model that can see is shown it with the issues that concern it and says, for each, whether it is there and where. When one is, it writes an edit description of the change (“Make Merlin's beard long and pure white, reaching his chest”), and the picture is drawn again from itself: it goes with the request, to be kept the same except for that change (or drawn anew when the image model takes no reference pictures). The correction is checked again, up to two corrections (`qa.maxFixes`). One still not right is reported in the Log.
- **Make film** checks the pictures (and corrects them) after **images** and before **video**, so the clips are made from the corrected pictures. The step is there only while there are open issues. **Check pictures** (Shots toolbar) and **Check** (on a shot) do it by hand; a single **Take** is checked as soon as it is made.
- Each issue shows what the last check of the shot's picture saw: *seen in this picture*, *not in this picture*, or *not checked yet*. **Close** stops looking for it; **Reopen** starts again.
- The assistant can log one too: “shot 4: the owl has two heads, fix it”.
- **The model that sees**: the text model, unless `qa.provider` / `qa.model` (Settings) name another. Gemini and Claude see pictures; in Ollama choose a vision model (one with the “vision” badge). A model that cannot see says so in the Log.

## Takes for every shot at once

On the Shots tab, **Add takes to every shot** has four buttons: **+1 image**, **+3 images**, **+1 video**, **+3 videos**. Each makes that many new takes for every shot, whether or not the shot already has one (the toolbar's Images and Video buttons only fill in what is missing or outdated). With clips selected in Premiere's timeline, only those shots are done.

- New takes are added beside the existing ones; nothing is replaced or deleted. A shot's current pick stays selected if it is up to date, and a shot without one gets the newest take.
- Videos are made from each shot's selected image, so shots with no image are skipped, as are voice-driven shots whose voices have not been generated.
- The button asks once more before starting ("Make 102 images? Click again"); **Abort** ends the run.

## Takes

Every generation adds a take and selects it; nothing is overwritten.

- **+ Take** makes one more; **×3** makes three to choose from. Each take uses its own seed.
- Image takes show as thumbnails: click one to use it. Video and voice takes have **▶** and **Use**.
- Changing the image take marks the video as outdated; changing a voice take marks a voice-driven video as outdated.

### Your own pictures, recordings and sounds

Every shot, line and cue has a **Yours…** button: the file you choose becomes a take, kept as it is (it is never marked outdated or made again) and used like any other.

- **A shot's picture** (Image → **Yours…**): a photo, a drawing, a frame from elsewhere. It is not made smaller; **Animate** makes the video from it.
- **A line's voice** (on the line → **Yours…**): your own recording. Its length places the line on the timeline; a voice-driven video follows it.
- **A sound at a shot** (Voice clips → **Sound of yours…**): goes on the Score tab as an effect at the start of the shot; move it there (shot, seconds in, length, level).
- **On the phone** the same buttons open the phone's photos, files or recorder. A sound is turned into a WAV on the phone before it is sent (a voice in mono), so the PC can mix, trim and beat-match it; it is kept in the story folder under `uploads/`.
- MP3, M4A, AAC, OGG, Opus, FLAC and WebM are taken too. The panel makes them WAV when it can; one it cannot is placed as it is (no voice-driven video, no trimming).

### The JSON a shot is made from

Image → **JSON** and Video → **JSON** show exactly what is sent to make the shot's next picture (prompt, negative, seed, aspect, the reference pictures in the order the prompt names them, model) or video (mode, prompt with who speaks, negative, seed, frames, fps, size, the picture it starts from, the voice lines and where they fall).

- **Copy** puts it on the clipboard (on the phone too).
- Change it in the box and press **Make a take from this**: the prompt, negative and seed you wrote are used (for a picture, also the references: any picture of the story folder, in your order; for a video, also `mode` lipsync or motion and `frames`). **Back to the shot's** forgets your changes. The take is marked **JSON**.
- **ComfyUI workflow** fills in the ComfyUI workflow itself from that JSON, uploads its pictures (and voice track) to ComfyUI, shows it and keeps it as `json/S001_…_picture_workflow.json` (or `_video_`): open or drop that file in ComfyUI to run it there. Nothing is queued.

## Title cards

A shot that is nothing but lettering on a plain screen (in the script: nobody in it, a place like “Black”, or the words “title card”) is **drawn by the plugin itself**, not by the image model, so every letter is right.

- **What it says** is read from the shot's image description: every piece of text in quotation marks is a line of the card, in order. The words after a quote describe it: `"RISE TO THE OCCASION" in large bold gold capitals … with "COMING SOON" in small white capitals beneath` gives a large gold line and a small white one. Colours it knows: white, gold, yellow, red, orange, blue, green, pink, purple, grey. Without quotation marks the shot's title is the card.
- **On black**, centred, unless the description says “white screen” (then the letters are dark).
- **Not animated.** A title card is shown as it is for the length of its shot: a video model only bends lettering. Its line of narration plays over it as usual.
- Cards that an image model drew before count as out of date: the next **Images** or **Make film** draws them again, at once and without the image model. Change the words in the image description and the card is drawn again.
- It is drawn at the size of the sequence (larger when upscaling is on), and is the same in every version of the film.

## The last frames of a clip

Video models tend to end a clip on a bad frame: a flash at the end of every shot. The plugin leaves the **last two frames** of every clip off the timeline (`trimEndFrames` under Settings → Video; 0 uses every frame).

- A shot ends where its clip now ends and the next one follows at once, so nothing has to stand in for two frames. New clips are made two frames longer, so no shot loses length.
- This holds for every sequence the plugin builds (**Sync**, **Make film**, the Short). A **locked cut** keeps the lengths you gave it: a clip you cut to its full length keeps its last frame there. Press Sync for a new sequence, or trim those ends in Premiere.
- **No black frames between shots.** Every sequence is laid in whole frames: each shot is a whole number of frames long and starts on the frame the one before it ended on, so there is nothing to ripple delete. (Lengths in seconds, such as a line of 4.37 s, used to be rounded to a frame by Premiere clip by clip, which could leave a black frame between two shots.) The score is timed from the same frames, so it stays on the pictures. A sequence built before 0.33.5 keeps its gaps: press **Sync** (or Make film) for a new one.

## Video: the voice drives the animation

With the video provider set to `comfyui` (the default), a built-in **LTX 2.5** workflow is used unless you load your own. It is ComfyUI's LTX 2.5 audio-to-video graph: it takes the shot's still and an audio track, keeps the audio as it is, and generates the picture to fit it.

- A shot where a visible character speaks is rendered to its voice track, so the mouth and the performance follow the line. Generate the voices first.
- A shot where nobody speaks on screen (silent action, narration, an off-screen voice) is rendered through the same workflow with a silent track, from the motion prompt alone. Load a **motion-only workflow** in Settings → Video if you would rather use a separate one for those.
- The workflow renders at half the configured size and upscales x2 in a second pass, so the finished clip has the size under Settings → Video (1280×704 by default; 1920×1088 gives the template's own 960×544 first pass).
- **Load API JSON…** on a row replaces the built-in workflow; ✕ goes back to it. `builtinWorkflows: false` turns it off.

### Voice-driven or prompt only

Each shot's Video section has a mode, and a line under it saying what will drive that shot:

- **Auto** (the default): voice-driven when a visible character has a line in the shot, prompt only otherwise.
- **Voice-driven**: the plugin mixes the shot's on-screen lines into one WAV at their exact timeline positions, padded to the clip length, and the video is generated to fit it. Narration and off-screen voices are left out, so nobody mouths them. The prompt says who speaks: each speaker by where they are in the frame and what they look like (“Doug, frame-left (a tall man in a brown leather jacket) says: “I got the letter.” Then Linda, frame-right (…) answers: “And?””), in the order they are heard, and that everyone else keeps their mouth closed. Where people are comes from the shot's staging (the staging model says who is on which side of the frame). A shot where two people speak on screen is marked: the prompt helps, but one speaker per shot (Cover the scene: shot and reverse shot) is the sure way to have the right mouth move.
- **Prompt only**: animated from the motion prompt; with the built-in workflow the audio is a silent track, so nobody speaks.

The video's own audio lands on A1, which is muted, so you never hear a voice twice; your dialogue stays on A2. A motion-only workflow of your own, if loaded, takes the prompt-only shots.

## Upscale: the clips at twice their size

The video model draws at its own size (1280×704 by default). **Upscale the clips ×2 first** (Publish tab, Video card) has every clip rebuilt at 2560×1408 in ComfyUI, by the **upscaler** chosen beside it:

| Upscaler | What it does | Speed | Needs |
|---|---|---|---|
| **SeedVR2 3B** | A video restoration model: adds the detail that belongs there and keeps it steady from frame to frame. | Slow: about as long again as making the clip. | Nothing: its nodes are part of ComfyUI (0.28 or newer). Its two model files (about 3.7 GB) are downloaded the first time. |
| **NVIDIA RTX Video** | NVIDIA's video upscaler: sharpens and cleans what is in the picture, and invents nothing. | Seconds per clip. | The node pack **ComfyUI Nvidia VFX Nodes**, an NVIDIA RTX graphics card, and a PyTorch built for CUDA 13 (“cu130”) or newer in ComfyUI. |

- **Installing NVIDIA's nodes.** With RTX chosen, the card says when ComfyUI does not have them and offers **Install**: ComfyUI-Manager downloads the pack and ComfyUI restarts (it has to be idle). Where ComfyUI has no Manager, or the Manager's security setting does not allow it, the Log says how to do it in the Manager window or by hand.
- Each upscaler's copy of a clip is kept (`…_x2.mp4`, `…_x2_rtx.mp4`), so you can try one and go back to the other; the timeline uses the copy of the upscaler that is chosen.
- A ComfyUI too old for SeedVR2 says so, and the Log tells you to update it.
- **Make film** upscales every clip right after the video step (step “upscale”); the toolbar's **Upscale** button does the clips that are still owed. It takes time for every clip, so it is off by default.
- **The sequence.** With upscaling on, **Sync** builds the sequence at 2560×1408 with the upscaled clips; pictures and title cards are scaled to fit. A sequence built before keeps its size: press Sync for a new one, then render.
- An upscaled file lies beside its clip (`…_v2_x2.mp4`) and belongs to that take. A new take of the video is upscaled again; going back to an earlier take brings its upscaled copy with it. Switching upscaling off puts the plain clips back on the next sequence and deletes nothing.
- **Long clips** are cut into pieces that fit the graphics card's free memory and faded into each other, so a clip does not fail for its length.
- **How it fits with the render:** render at **4K**. YouTube then keeps the detail the upscale added; rendering a 2560×1408 sequence at 1080p throws it away.
- The graphs are those of ComfyUI's own templates (“Video Upscale: SeedVR2 3B Int8”, “RTX Video Enhance”). Settings (**Settings → Upscale**): `scale` (2), `rtxQuality` (`ULTRA`; `HIGHBITRATE_ULTRA` suits very clean clips), `timeoutSec` per clip.

## Score: music, ambience and sound effects

The **Score** tab holds the film's sound apart from the voices, as a list of **cues**:

| Kind | What it is | Where it plays |
|---|---|---|
| **Music** | Instrumental underscore, with an optional tempo and key | From its moment in its first shot to the end of its last, or until the next music cue takes over |
| **Ambience** | The continuous sound of a place | Under its shots; a short take is looped to fill them |
| **Effects** | Single sounds (a plate set down, a door) | At a time inside one shot |

1. **Spot the score.** The text model reads the shots, their lengths and where the lines fall, and writes the cues: where music plays (and where it does not), the sound of each place, and the effects each shot needs. Every cue can be read and changed, and cues can be added by hand. Spotting again rewrites the model's cues and keeps yours.
2. **Generate score** (also the **Score** button in the toolbar, which spots first when there is no score yet) makes every cue that is missing or out of date. **+ Take** adds another version beside the first; pick the one to use.
3. **Sync** puts the score on the timeline with everything else; in a locked cut, **Fill cut** does.

**Music follows the beats.** Two kinds of beat are meant, and the score knows both:

- **The story's beats.** When spotting, the text model first finds the moments where something changes (an arrival, a discovery, a decision, a joke landing) and starts a new music cue on each one where the mood changes, with a style written for the stretch that follows. A cue can begin anywhere inside a shot (**at** seconds in: on a line, on an action), not only on a cut, and says which beat it answers. A cue that begins while another plays takes over from it. Cues that follow each other are written as parts of one score: related key, related tempo, an instrument carried across. A cue can also name **hits**: moments inside it the music should land on (a cut, a look, an impact). **+ Hit** adds one by hand.
- **The music's beats.** Before a cue is generated, its tempo is moved (by a tenth at most) to the one at which its hits and the change to the next cue fall on beats; the Log says when it asked for 71 bpm instead of 72. Every finished take is then analysed for its real tempo and where its beats and downbeats fall (the cue's status shows the tempo found). On the timeline the take is started at the point that puts its beats on those moments, and may be played up to 1.5% faster or slower to get there. Where one cue takes over from another, the new one comes in on its downbeat and the old one is faded over its last beat. Sync and Fill cut list in the Log how close each beat landed.

When no steady beat is found in a take (music without a pulse), nothing is forced: the change is a 1.5 second crossfade and the take plays from its start. `fitTempo`, `beatSync` and `maxStretch` under Settings → Score turn each part off.

**Models.** With the score provider set to `comfyui` (the default), two built-in workflows are used unless you load your own:

| Job | Built-in workflow | Model files (downloaded by the plugin when ComfyUI does not have them) |
|---|---|---|
| Music | One of three models, chosen on the Score tab (below). Default: ComfyUI's **ACE-Step 1.5 XL Turbo** text-to-music graph, instrumental | `acestep_v1.5_xl_turbo_bf16.safetensors`, `qwen_0.6b_ace15.safetensors`, `qwen_4b_ace15.safetensors`, `ace_1.5_vae.safetensors` (about 20 GB together) |
| Ambience and effects | ComfyUI's **Stable Audio 3 Medium** text-to-audio graph | `stable_audio_3_medium.safetensors`, `t5gemma_b_b_ul2.safetensors` (about 10 GB together) |

**Three music models.** **Music model** on the Score tab (`musicModel` under Settings → Score) chooses which built-in model makes the music:

| Model | What it is | Files |
|---|---|---|
| **ACE-Step 1.5 XL Turbo** (default) | Quick: 8 steps. Takes tempo and key directly and renders exactly the length asked for. | about 20 GB |
| **ACE-Step 1.5 XL SFT** | The same family at its best quality: 50 steps with guidance, several times slower. Same text encoders and VAE. | one more file of 10 GB |
| **MiniMax Music 3** | A newer model (August 2026) built for whole songs; here it is told the piece is instrumental. Tempo and key go into its caption, which it follows less strictly. | about 14 GB |

- **Changing the model leaves your music alone.** **+ Take** on a music cue makes a take with the model chosen now, beside the takes already there. Each take is labelled with its model (`v2 · MiniMax 3`); play them and pick by ear.
- **MiniMax Music 3 decides itself how long a piece is.** A take can come back shorter than its shots; the Log says so, the music then stops early there, and **+ Take** makes another (a different seed often runs longer). Such a cue is not made again by itself at every run.
- The plugin measures the beat of every take whichever model made it, so music changes and hits land on the beat with all three.
- Licences differ: ACE-Step is MIT; MiniMax Music 3 has its own community licence (commercial use with attribution). Read the model card before you publish.

**Model files are fetched for you.** When ComfyUI turns a built-in workflow down because a model file is not in its models folder, the plugin downloads that file into the right folder and runs the workflow again (the extension for Premiere 25.5 and older, with ComfyUI on this computer):

- The links are the ones ComfyUI's own templates carry. Only files the workflow at hand names are fetched, and only the ones that are missing.
- The job shows the progress (`downloading … 2.5 GB of 10.0 GB (25%)`). **Abort** stops it; what has arrived stays as a `.part` file and is continued next time, as is a download whose connection dropped.
- The files of FLUX 3 Klein and LTX 2.5 sit behind a Hugging Face login, so those cannot be fetched this way: the Log says so, and ComfyUI's template (Templates → the template of that name) offers them.
- `autoDownloadModels: false` under Settings → ComfyUI turns it off. `modelsDir` names ComfyUI's `models` folder when the plugin cannot ask ComfyUI for it.

Without that (the UXP plugin, or ComfyUI on another computer): in ComfyUI, open **Templates → Audio** and load each of the two templates once; it offers to download whatever is missing. **Load API JSON…** under Settings → Score replaces either workflow with yours (it must end in a **Save Audio** node; placeholders `{{prompt}}`, `{{duration}}`, `{{seed}}`, `{{filename_prefix}}`, and for music models `{{lyrics}}`, `{{bpm}}`, `{{keyscale}}`, `{{timesignature}}`). A local text or voice model is unloaded before the audio model runs, as for pictures and video.

**On the timeline.** Premiere's scripting cannot set clip volume or fades reliably, so the plugin mixes each score clip itself and places it finished:

- Every cue is brought to the same level for its kind (Settings → Score: music −12 dB, ambience −24 dB, effects −8 dB at the loudest peak), plus the cue's own **dB** offset.
- Music fades in and out and drops by 9 dB while somebody speaks, coming back between lines. Ambience loops with a crossfade. Effects get a short fade so they never click.
- Music goes on **A3**, ambience and effects on **A4** (`premiere.musicTrack`, `premiere.soundTrack`). Cues that overlap on one track are mixed into one clip. The mixes are WAV files under `score/mix/` in the story folder and in the **Score** bin; the takes they are made from are under `score/`.
- A new sequence has three audio tracks. The extension asks Premiere for a fourth through an unofficial call that may not work in every version; when the sequence has only three, music and sound share A3 as one mixed clip and nothing is lost.

**In a locked cut.** The score follows the shots: when shots change length or order, Fill cut replaces the score clips that no longer fit. A score clip you move in Premiere is followed (its cue starts where you put it after the next **Read cut**); one you delete stays out. Your own audio is never written over: where your clips lie on a track the score would use, the score goes to a free track instead, and where there is none, those cues are left out and the Log says so.

### Songs: music with words

The score is instrumental unless you say otherwise. A music cue becomes a **song** when it has words:

- On a music cue press **Sing it…**. Type the words (one line of the song per line, `[Verse]` and `[Chorus]` on lines of their own), or press **Write the words**: the text model writes them for that stretch of the film, to the length of the cue, and says who sings.
- **Who sings** is a few words for the music model: “warm female alto, close and breathy”.
- The next take of that cue is sung (**Generate** or **+ Take**). All three music models sing; a description that says “instrumental” or “no vocals” has that taken out for a song.
- **A song keeps clear of the lines.** While somebody speaks, a song is turned right down (by 24 dB: `duckSong` under Settings → Score), a little before the line and until a little after it, so its words are never under spoken words; it is heard in the gaps. **Write the words** is told where those gaps are and writes the lines for them. A cue that people speak through most of the time says so: put the song over a montage, the opening, the last shot.
- Spotting the score writes instrumental music only, and leaves a song you made alone.

### Your own music

**Your music…** (Score tab, on the PC or the phone) adds a song or score of your own as a music cue: it plays from the shot selected in the timeline (or the first) until the song ends or the cue's last shot is over, whichever comes first. Then place it where you want it:

- **from / to** the shots it covers, **at** seconds into the first shot (0 is on the cut);
- **start the song** seconds in: begin part way through the song (on the nearest bar after, when its beat is found);
- **Sung**: a song with words is turned right down under dialogue, like the generated songs; without it, it drops as instrumental music does.
- Its tempo is measured when it is added (60–180 bpm): a change to the next cue and its hits fall on its beat, as with generated music. **Yours…** on any cue replaces its take with a file of yours.
- Or ask the assistant: “put my song over shots 12 to 20, starting 45 seconds in” (it uses `update_cue` with `songStart`). Your own music is never made again by **Generate score**.

### The mix: how loud, and when it moves

After spotting (and when you add music of your own) the text model mixes the score (**Mix with AI** does it again):

- **Level**: each cue louder or quieter than its kind's usual level: music that carries a montage or the ending comes up, music under a talky scene goes down, a storm that matters comes forward.
- **Volume moves** (on music and ambience): at a moment of a shot, over a few seconds, to some dB from the cue's level: a swell into a reveal, a drop to near silence for a look, a build through a chase, then back (0 dB). They are listed on the cue (**+ Volume** adds one by hand) and mixed in.
- **Songs**: whether the vocals play whole, only between the lines, or not at all (a song is split for that by itself, where this PC can).
- The music still drops under every line by itself. A level, a move or a vocals choice you change by hand is yours: mixing again leaves that cue alone. `score.autoMix: false` turns the automatic mix off.
- The assistant: “bring the music up when Dwyer pulls the gun” (`update_cue` rides), “mix the score again” (`mix_score`).

### Vocals out, or only between the lines

Any music cue's take (generated or yours) can be split into its **vocals** and the **instrumental**: **Separate vocals** on the cue. It runs Ultimate Vocal Remover's BS-Roformer model (through `audio-separator`) on this PC's graphics card. Then choose on the cue:

- **Between the lines only** (the choice once split): the instrumental plays throughout, at the song's own balance, and the vocals are taken out while somebody speaks (60 dB: `duckVocals` under Settings → Score) and come back in the gaps.
- **Out**: the instrumental alone.
- **As they are**: the whole song, as before.
- ▶ **Vocals** and ▶ **Instrumental** play each part.
- A new take of a cue set to "between the lines" or "out" is split as well (`stems.auto`).
- A part the separator turns out to need (“No module named …”) is installed by itself, and the song separated again; a separator set up by an earlier version is topped up the next time. **Try again** (Music video card) isolates the vocals again after a failure; the music video's shots are then marked again for singing from the vocals alone (the ones you ticked yourself stay).
- The first time sets the separator up in a Python of its own, beside the voice server but apart from it (`%LOCALAPPDATA%\AI Storyboard\stems`: Python, PyTorch, audio-separator, a few GB), and the first song downloads the model (about 600 MB). Its log is `stems.log` there. Another of UVR's models can be named in `stems.model` (e.g. `UVR-MDX-NET-Inst_HQ_3.onnx`, `htdemucs_ft.yaml`).
- The assistant does it too: “take the vocals out of the chase music” (`separate_vocals`).
- It needs the extension for Premiere 25.5 and older (it runs Python on this PC).

## Music video: your song, the singer's mouth on the vocals

**Script tab → Music video → Your song…** (on the PC, or from the phone's files) makes a music video of a song of your own:

1. **The vocals are isolated** (UVR's BS-Roformer, as under Score: Vocals out) so the mouths follow the singing alone, not the drums. ▶ **Vocals** plays them. Without the separator (the plugin for Premiere 25.6 and newer) the mouths follow the whole song.
2. **Who sings**: a character (the Cast tab gets them). **Use the song from … to …**: a part of it, or all. **Shots of about … s**.
3. **Cut the song into shots**: shots end to end over the song, cut on its bars (half bars) when its beat is found, where the singer is not singing when a gap is near, never longer than a video clip can be, on whole frames so the pictures stay in step with the song. Each shot shows its stretch of the song and **Sings** (ticked where there is singing; untick or tick it yourself), and optionally the words sung there.
4. **Write the pictures with AI** (optional; paste the **lyrics** and say how it should **look** first): performance where the singer sings (close enough to see the mouth), the story of the song where they do not, in a few recurring places. Or write each shot yourself on the Shots tab.
5. **Make film**: pictures, then the videos. A shot where the singer sings is **voice-driven from its stretch of the isolated vocals** (LTX 2.5's audio-driven workflow), the prompt says that they sing; the others are animated from their motion prompt. The song is laid under the whole film at full level, from where the first shot starts in it. Nothing is spoken: there are no voice lines.

Cuts work as for any film (a shorter edit, a teaser). **Leave music video mode** makes the shots ordinary shots again.

## Cuts: your own versions, each with its own score

The **Cuts** tab has a tab for each cut you make: your own versions and arrangements of the film (a teaser, a festival cut, a longer one), each with the name you give it.

- **New cut** starts with every shot of the film in order (**New cut of the selected shots** with the ones selected). Type its name at the top of its tab.
- **Arrangement**: the shots in the order the cut plays them, in any order you like. Type a shot's place in the box at its left to move it there, or use ↑ ↓; × takes it out (it stays in the film). **Add a shot…** puts a shot at the end; **Add the other shots** adds the rest. Or type the whole order by the shots' numbers in the film: `12, 3-5, 1, 20` (a range backwards plays backwards).
- The shots are the film's: change a shot (on the Shots tab) and every cut that plays it changes, a new take included. A shot added to the film later joins a cut after its neighbour, unless you untick **New shots of the film join it**.
- **In / out**: each shot of a cut has an **in** and an **out** (seconds of the shot): the cut plays only that part of it, without making anything again. Its clip is cut shorter in the sequence (and its lines with it; a line that crosses the in or out is cut there), and the next shot follows on. The row shows how much is kept (“2.00s of 4.92s”); ↶ plays the whole shot again. It is the cut's own: the film and the other cuts play the shot whole, and it works on a shared shot or a cut's own version alike. The cut's score is spotted and mixed on the shortened shots. Ask the assistant: “in the Teaser, play shot 7 from 1.5 to 3 seconds”.
- **Trim** on a shot's row opens its in/out editor under it, with a bar showing the part kept and a handle at each end. **Hold** a handle (or the bar near it) until it grows (the phone buzzes): it is in move mode; drag it, and the numbers (and, on the phone, the picture) follow; let go to set it. A quick swipe over the bar still scrolls the page. **On the phone** the shot's video plays right there: stop where it should start and press **Set in here**, where it should end and **Set out here** (**−1 frame / +1 frame** to be exact, **Play in → out** to watch what the cut keeps). **On the PC** (Premiere's panel cannot play these videos) press **Mark in Premiere**: the clip opens in the Source Monitor with the cut's in and out marked; move them there with **I** and **O**, then press **Use Premiere's in/out**.
- **Own version**: tick it on a shot of a cut and that cut gets a copy of the shot of its own (a red band version of a scene, a different line, another picture). **Edit** opens its editor right there: the same fields and buttons as on the Shots tab (action, prompts, staging, lines, voices, picture and video takes, JSON, your own files). What you change or make there stays in that cut; the film and the other cuts keep the shared shot. Untick it and the cut plays the shared shot again (the version is kept: tick again to have it back). The Shots tab says which cuts have a version of their own of a shot. **Duplicate** copies a cut's versions too. Ask the assistant: “give shots 5 and 6 their own version in the Red band cut”.
- **Its own score**: every cut is scored for itself, on its own tab, with the same tools as the Score tab: **Spot the score with AI** (the text model spots this arrangement, in its order), **Generate score**, **Mix with AI**, your own cues and music. **Start from the film's score** takes the film's cues over the shots the cut keeps (with their takes) as its start. The film's score is never changed by a cut.
- **Render a cut** from anywhere: on the phone's Activity tab pick **The film** or a cut next to **Render**; on the PC the Publish tab's Video card has the same picker. A cut is built (its shots, its own score) and then rendered; the film renders the sequence open in Premiere.
- **Make sequence** builds the cut as a sequence of its own (“The Alley – Festival cut v1”) with its own score; **Make and render** also renders it, and the render plays on the phone's Videos tab. **Duplicate** copies a cut (arrangement and score) to make another version.
- The assistant does what you tell it (“make a cut called Teaser with shots 12, 3-5, 1”, “spot the score of the Teaser”): `make_cut`, `update_cut`, `score_cut`, `build_cut`. It does not arrange cuts on its own. On the phone the Story tab has Cuts too.

## Two graphics cards: both at work at once

With two NVIDIA cards in the PC (say an RTX A6000 and an RTX 3060), the plugin shares the work out between them by itself the first time it sees them:

| Card | Does |
|---|---|
| **The larger** (the one your ComfyUI runs on) | Videos, upscaling, the score; the text model (Ollama) |
| **The other** (8 GB or more) | Pictures and character sheets, in a **second ComfyUI** the plugin starts by itself; voices (Qwen3-TTS); vocal separation |

- **The second ComfyUI** is started like yours (the same `main.py`, Python, models and custom nodes, as yours reports it was started), on port 8189, on the other card, with folders of its own for what it writes. It starts when the first picture is drawn and takes a minute or two; its log is under Settings, Graphics cards. If it cannot be started (say ComfyUI's folder is not known: set it there), the pictures go to your ComfyUI as before, and the Log says why once.
- **Memory** is only given back where it is needed: a video on the A6000 unloads the text model, but the voice server on the 3060 stays loaded; a picture on the 3060 asks the voice server to let go, and leaves the text model alone. Before voices load on the 3060, the second ComfyUI lets go of its picture model when it is idle.
- **Make film overlaps the scenes**: while one scene's videos render on the A6000, the next scene's voices, reference pictures and images are made on the 3060. Every shot is staged and every place blocked first, so the text model never waits for a render. The videos still come one scene after the other, in order.
- **Settings, Graphics cards** changes who does what (each kind of work has its own card), starts the second ComfyUI by hand, or goes back to **one card**. The voice server restarts on its new card by itself. An Ollama you started yourself stays on the card it is on; the plugin only chooses the card for an Ollama it starts.

## Activity: what is running, what waits, what was made

The **Activity** tab (the status line at the bottom opens it too) is the whole picture of the work on a story:

| Section | What it shows |
|---|---|
| **Running now** | Every job in hand, with its progress text and how long it has been running. **Stop** ends that one job; **Abort** ends everything. |
| **Waiting** | Work that was started in one go (Make film, a batch of voices, images or video, the score) and has not had its turn yet. Aborting withdraws it. |
| **Made** | Everything the plugin has made for this story, newest first: what it was, which take came out of it, with which model, how long it took and when. |
| **Latest messages** | The last few lines of the log. |

- **Two views.** **Activity / Log** at the top switches between this page and the plain log: every message in the order it came, as text, with **Clear**. A red dot on **Log** means it holds an error. The view you leave it on is remembered.
- **Preview.** Pictures show small in the list; click one to see it large. **Play** sends a video or a sound to Premiere's Source Monitor (sounds play in the panel where Premiere allows it). A video shows the picture it was made from.
- **Failures** stay in the list with their reason. **Retry** makes that one thing again; **Show** goes to the shot, cue, character or place it belongs to.
- **Make film** shows its steps at the top: the ones done, the one in hand, and how much the next ones still have to make.
- The filter above the list narrows it to images, video, voices, score, references or failures.
- With ComfyUI, the top line also says what ComfyUI itself is doing: rendering or idle, and how many jobs wait in its own queue.
- The record belongs to the story and is kept with it (the newest 300 entries), so it is there again after a restart. **Clear list** empties it; no file is deleted.
- The count beside the tab's name is what is running and waiting.

## Publish: the YouTube title, description, tags and thumbnail

The **Publish** tab makes what YouTube's upload page asks for, from the story itself.

- **Write with AI** has the text model read the story and write a **title** (five to choose from: click another to use it), a **description** whose first two sentences work on their own (they are what shows under the video and in search), **tags**, **hashtags**, and an idea for the **thumbnail**. Everything is a field you can change, and each has its counter against YouTube's limit: 100 characters for the title, 5,000 for the description, 500 for the tags (commas count, and so do the quotation marks YouTube puts around a tag of several words).
- **Draw thumbnail** has the image model draw it at 16:9 in the film's look, with the reference pictures of the characters named under *Who is in it*, so they are the people of the film. *Words on it* are the two to four words lettered on the picture; leave them empty for none. **+1 take / +3 takes** draw more and you pick one. Where the panel can, the chosen take is also saved as a JPG of exactly 1280×720 under 2 MB, which YouTube takes from any account; the path to upload is shown under the picture.
- **Copy** beside each field puts it on the clipboard; **Copy all** gives title, description with hashtags, and tags as one text; **Save as text file** writes `publish/youtube.txt` in the story folder.
- The assistant does the same on request ("write the YouTube text", "draw a thumbnail with Dave looking shocked").
- **Render the film** and **Upload** (below) do the rest from the same tab; or paste the text and choose the files on YouTube's upload page yourself.
- What decides whether a video is found and clicked is the title, the thumbnail and the first lines of the description. YouTube itself says tags count for little; they are filled in because the field is there and they help with names people misspell.
- YouTube asks on the upload page whether the video contains altered or synthetic content. For a film made with AI that looks real, the answer is yes.

### Render: the film as one file

**Render the film** has Premiere export the sequence that is open in the Timeline, into `publish/` in the story folder, with one of Premiere's own export presets. Premiere shows the progress and is busy until it is done.

| Size | Preset used | When |
|---|---|---|
| **4K (2160p)**, the default | “YouTube 2160p 4K Ultra HD” | Recommended, also for a film that was made smaller. From 1440p upwards YouTube compresses a video with its better codec (VP9/AV1) at a higher bitrate, so the same film looks clearly better there than a 1080p upload of it. |
| **Full HD (1080p)** | “YouTube 1080p Full HD” | A smaller file and a quicker upload. |
| **Same size as the sequence** | “Match Source - Adaptive High Bitrate” | No scaling. |

- The presets are found in Premiere's own folder (and Media Encoder's, when it is installed); nothing has to be set up. Where a Premiere has other names for them, the closest one is taken, and the Log says which.
- A preset of your own: save it on Premiere's Export page, then put the path of the `.epr` file under **Settings → Publish → preset**.
- **A clip before the film.** *Before the film* on the Video card takes one or more video files (a stinger, a channel intro). At render time they are put in front of the film, in that order. The film's own sequence is not changed: a copy of it gets the clips, is exported, and is removed again. The list is the same for every story until you take a clip off.
- **Choose a file…** takes a video you exported yourself instead.
- Every render is kept (`<title> v1.mp4`, `v2`…); the one marked is the one that is uploaded.

### Shorts

The **Shorts** card makes vertical cuts of the film for YouTube Shorts, which is how a new channel gets found. A film can have **several**: a tab for each (**Short 1**, **Short 2**…) and **Another Short** for a new one from a different moment.

- **Pick with AI** has the text model choose the strongest 15 to 45 seconds (usually one run of shots, starting on the shot with the strongest first second) and write the **caption** and the Short's **title**. Or type the shot numbers yourself (`3-5, 9`). A new Short is told which moments the others already use, and picks another.
- **Notes.** Write what you want changed in its **Notes** (“start on the beard”, “end before the explanation”, “under 30 seconds”, “a punchier caption”) and press **Revise with AI**: the text model changes the shots, the caption and the title to them and keeps the rest. Then **Make the Short again**.
- **Make the Short** builds a sequence of its own in Premiere, 1080×1920: the film's picture lies whole across the middle, the caption stands above it in large letters, and one line under it says the whole film is on the channel. The shots come with their voices and one piece of the film's music. Then it is rendered. Each Short has its own sequence (“– Short 2 v1”) and its own files.
- **Preview** plays the render in Premiere's Source Monitor. An upload of a render you have not previewed asks once more before it goes. (The Video card has a **Preview** for the rendered film too.)
- It is a sequence like any other: change it in Premiere, then **Render again**. Rendering checks that the sequence open in the Timeline is this Short's.
- **Upload** sends it to the connected channel with its own title (ending in `#Shorts`), the caption, and a link to the film in the description. Upload the film first, and make it public or unlisted: until then the link leads nowhere for viewers. A Short's tab is ticked once it is uploaded.
- **Remove** takes a Short off the list; its files stay in the story folder, and what was uploaded stays on YouTube.

### Upload to YouTube

The **YouTube** card uploads the film to your channel, **as private** unless you choose otherwise, with the title, the description (hashtags under it), the tags and the thumbnail from the tab. Nobody sees a private video but you: look at it in YouTube Studio and make it public there when you are happy.

**Once: a Google Cloud project of your own.** YouTube lets a program upload only through a Google Cloud project, and each user needs their own (it is free, and it is yours: nothing passes through anybody else). The card lists the steps with a button that opens each page:

1. Create a project (any name).
2. Switch on **YouTube Data API v3** for it.
3. **Google Auth Platform**: Get started, an app name and your e-mail, audience **External**. Then under **Audience** press **Publish app**: while the app stays in “Testing”, Google ends every sign-in after 7 days and you would connect again each week.
4. **Clients → Create client**, application type **TVs and Limited Input devices**. Copy its **client ID** and **client secret** into the card.

**Connect to YouTube** then shows a short code. Open `google.com/device` in any browser (the plugin opens it; a phone works too), sign in with the Google account of the channel, and type the code. Google warns that the app is not verified, because it is your own project and no company's: choose **Advanced** and continue. The panel sees the sign-in within seconds and shows the channel's name. The plugin never sees your password.

- **Who can see it**: Private (default), Unlisted or Public. Public asks once more before it uploads.
- **Tell YouTube it holds realistic content made with AI** sets YouTube's “altered or synthetic content” label, which its rules ask for when a film looks real. A cartoon does not need it.
- The upload goes in pieces straight from the file, shows its progress on the button and on the Activity page, and continues by itself after a dropped connection.
- The thumbnail is set after the video. YouTube allows custom thumbnails only on a channel with a verified phone number (`youtube.com/verify`); without it the video still goes up and the Log says why the thumbnail did not.
- Every upload is listed with **Open**, **YouTube Studio** and **Copy link**.
- The client secret and the sign-in are kept with the API keys, never in `storyboard.json`, the config or the story folder. **Disconnect** deletes the sign-in and withdraws it at Google.
- Google gives every project a daily allowance that is far more than a few uploads a day need.
- The assistant can do both: “render the film and upload it to YouTube as private”. It asks before each, and it cannot connect the channel for you.

## Phone remote: the assistant, the jobs and the videos on your phone

The extension for Premiere 25.5 and older can serve a page to your phone: talk to the assistant (type, or dictate with the phone keyboard's microphone), approve or decline what it asks, follow what is running and what was made, press **Make film**, **Abort all** or **Render the film**, and watch the videos.

1. **Settings → Phone remote**: tick **On**. The panel shows the address to open (for example `http://192.168.1.20:8765`) and a 6-digit **pairing code**.
2. On the phone, open that address in the browser and type the code. The phone is paired from then on (the page remembers it); add it to the home screen to use it like an app. A code is good for one phone and ten minutes; **New code** makes another.
3. Windows asks once whether Premiere's panel (CEPHtmlEngine) may be reached on the network: allow it for **private** networks.

- **Chat**: the same conversation as the Assistant tab, with Approve and Decline when it asks first. The camera button sends a photo (or one from the gallery) with your message: the assistant sees it.
- **Story**: the panel's own tabs (Script, Shots, Cast, Locations, Score, Publish), drawn as on the PC, with the pictures. Buttons and fields act on the PC's panel: make takes, pick one, edit a shot, break down the script, delete (it asks once more), the ⋯ menus (a long press on a shot opens its menu). Voices and videos play on the phone. What opens a file dialog on the PC, the API keys and the remote's own settings stay on the PC. Opening a shot on the phone opens it in the panel too: they share what is open.
- **Activity**: what runs now (with its progress), what waits, what was made (pictures and clips), the failures and the last lines of the log.
- **Updates of the plugin** (top of Activity): the version on the PC and a newer one when there is one; **Check for updates**, **Update now** (installs it on the PC; the panel reloads, and the page on the phone comes back by itself with the new version) and **Restart Premiere** (saves the project and starts Premiere again with it once the old one has closed, so there is never a second Premiere; pressed twice, it restarts once; needed when an update says so). The phone page shows when the PC is not answering, while it reloads or restarts.
- **Videos**: every rendered film and Short, newest first, and each shot's clip as it was made (not the upscaled copies, which are larger). **Play all** plays the clips one after the other, as a rough cut.
- **Away from home**: install **Tailscale** (free) on this PC and the phone; the panel then also shows the Tailscale address, which works over mobile data. Do not open the port on your router.
- **Safety**: nothing is served until a phone is paired, and each paired phone has its own key (only a hash of it is kept on the PC, with the API keys). Five wrong codes in a row and the code is withdrawn. Only pictures and videos of the story folder are served (and a rendered film you chose from elsewhere). **Forget** a phone under Settings and it has to pair again.
- The PC must be on with Premiere and the panel open. The UXP plugin (Premiere 25.6 and newer) cannot serve a page.

## Updates

**Settings → Updates** checks for a newer version of the plugin and installs it from inside Premiere: no zip, no installer.

- **Once: a GitHub key.** New versions are read from the release folder of the plugin's GitHub repository. The plugin reads it with a key of your own. On GitHub make a **fine-grained personal access token** (the section has a button to the page): repository access **Only select repositories** → the plugin's repository; permissions **Contents: Read-only** and nothing else. Paste it in and press **Save**. It is kept with the API keys, never in the config or a story.
- **Check for updates** looks at once; the plugin also looks by itself when Premiere starts (at most every six hours). A newer version shows a bar at the top of the panel.
- **Update now** downloads it, checks that it is this plugin and the version it says, keeps the version that was there, writes the new files over the plugin, and loads the panel again (and the toolbar, and the ExtendScript side). Premiere stays open; the story is saved first.
- **Restart Premiere** saves the project, closes Premiere and starts it again with the project. Only an update that changes how Premiere loads the plugin needs it, and then the section says so.
- **Go back to …** puts the version that was there before the last update back.
- The source is set under the same section (`repo`, `branch`, `folder`); `autoCheck` turns the look at start-up off.
- The UXP plugin (Premiere 25.6 and newer) is installed by Creative Cloud and cannot replace itself: there the check opens the release folder to download the new `.zip`.

## Jobs: stop, retry, resume

- Every running job's button becomes **■ Stop**, which stops that one job. **Abort** in the toolbar stops everything (see [Abort](#abort)). Stopping a ComfyUI render removes it from the queue or interrupts it.
- Rate limits, overloads and dropped connections are retried with backoff (`retry` in Settings).
- ComfyUI renders survive a restart. If Premiere or the panel closes mid-render, the job is collected the next time you open the project.
- Status shows queue position and elapsed time.

## Model limits

Each provider's settings include its limits, and every shot is checked against them:

| Limit | Default | Effect |
|---|---|---|
| `video…maxSeconds` / `minSeconds` | 10 / 2 (LTX-2.5) | Shots longer than one clip are flagged. **Fit to limits** splits them. |
| `video…sizeMultiple` + `frameRule` | 32, `8n+1` | Frame size is checked; frame counts are rounded to valid values. |
| `image…maxRefImages` / `maxRefMB` | 14 / 7 (Nano Banana 2) | References are sent in priority order; extras are listed as "not sent". |
| `tts…maxChars` | 4000 (Gemini 3.8 TTS) | Over-long lines are flagged and split by **Fit to limits**. |

## Assistant

Type plain instructions into the command bar at the top, or into the box at the bottom of the Assistant tab's chat (Enter sends, Shift+Enter starts a new line; both share what you have typed). It uses your text model with tool calling and the same actions as the buttons.

It reads and changes the score too: it lists the cues, assigns one to a run of shots, rewrites what it sounds like (tempo, key, volume, words for a song), removes cues, has the text model spot the whole score, and generates cues after you approve. “Make the rock cue more exciting and put it over the raid” is enough.

**It makes only what you ask.** Adding a character makes that character's portrait, not everyone's. Making something again (a new version of a portrait, new takes of shots) is only for what you name, never the whole cast or film by default. **Auto-approve** (Assistant tab) lets it make what is missing for the shots you talk about, and small redos, without asking; more than three things at once without the shots named (everything due in the film), or redoing more than three things that already exist, always waits for your yes. A new version of a portrait never replaces the one in use until you pick it.

**Pictures in the chat.** The assistant can see. Send it a picture with your message: in the panel, the picture button beside the box at the bottom, or paste one into the box, or drop it on the Assistant tab; on the phone, the camera button (take a photo or choose one; it is made smaller on the phone before it is sent). Pictures are kept in the story folder (`chat/`) and numbered in the conversation. Ask about them (“is his head through the roof?”), or have them used: “use picture 1 as Milo's reference photo”, “use picture 2 as the reference for shot 12, for the angle”. The assistant also looks at the story's own pictures when it needs to (`look_at`: a shot's picture or one of its takes, a character's portrait, a location from any side), and can log what it sees as an issue to fix. Pictures are sent at most 1568 pixels on their longest side, and only with the message they came with: later requests name them instead of sending them again. With Ollama, the assistant's model has to see pictures (the “vision” badge on ollama.com, with “tools” too); Gemini and Claude do.

A long conversation and a local text model: what earlier requests read with tools (the list of 48 shots, a shot's every field) is not sent again with every new request, only a line saying what it was; the assistant reads it again when it needs it. **The context grows by itself:** each request to Ollama is measured before it is sent (the conversation, the tools, pictures, room for the reply and the model's thinking) and given a context that holds it, from `contextLength` (16K) up to `maxContextLength` (128K). The model keeps the largest context it was given for the session (each change makes Ollama load it again). When Ollama reports that the model no longer fits on the graphics card at a size (part of it on the CPU, which is slow), the Log says so and that size is not used again: the next request gets half. A request still larger than `maxContextLength` goes again on its own, without the earlier conversation (the story itself is the memory), and the chat says so.

The text model (script breakdown and assistant) is chosen under **Settings → Script breakdown & assistant LLM**: `gemini` (default), `anthropic` (Claude; needs an `ANTHROPIC_API_KEY`, default model `claude-opus-5-5`, with `effort` and `maxTokens` settings), `ollama` (a model running on your own computer, no key) or `openai` (any OpenAI-compatible endpoint).

**Ollama notes.** The default model is **Qwen 4** (`qwen4:35b-a3b`: 37 GB, with tool calling and thinking). Any model with the "tools" badge on ollama.com works; type its name under `model`.

- **Download.** A model Ollama does not have yet is downloaded by itself, in its own window, the first time it is asked for (`autoDownload`; in the UXP plugin run `ollama pull qwen4:35b-a3b` yourself). Until it is there, `fallbackModel` answers if Ollama has that one. A story set up with an earlier version keeps its previous model (`qwen3.8:27b`) as the fallback, so nothing stops while the 37 GB arrive. Qwen 4 needs a recent Ollama: if the download says so, update Ollama first.
- **One graphics card for both.** Qwen 4 takes most of a 48 GB card, so it and ComfyUI take turns. Before every ComfyUI render (image, video, score) the plugin asks Ollama to unload its model (`unloadBeforeRender`). Before the text model is loaded, an idle ComfyUI is asked to unload its models (`freeComfyBeforeLoad`); a render that runs or waits keeps them. Each change of turn costs the loading time of a model, so Make film asks the text model for everything it needs in as few turns as it can.
- **If it is slow.** When part of the model ends up on the CPU, the Log says how much of it fits on the card. Close other programs that use the card, or lower `contextLength`.
- **Thinking.** `think` sets how hard the model thinks: Qwen 4 takes `off`, `low`, `high` (its default) and `xhigh`. `low` is quicker for staging and looks.
- **Context.** The plugin sets the context window itself (`contextLength`, default 16384), because Ollama's default of 4096 tokens can't hold the assistant's tool list. A reply that is cut off because request, thinking and answer did not fit is asked for once more with twice the context; the Log says so and names the value to set if it keeps happening.

- *"Make three image takes for the shot I have selected in the timeline."*
- *"Read my cut, animate what's missing, then fill the cut."*
- *"Use take 2 for shot 5's video."*
- *"Shots 4–7 should be at dawn, with warmer framing."*

Edits can be undone. Anything that costs money or changes Premiere asks first (or tick auto-approve). It cannot read or change API keys or workflows.

## Install

### Premiere 25.5 and older: the extension

No Creative Cloud app or developer tools needed.

1. Extract `AI-Storyboard-<version>-Premiere-25.5-and-older.zip` and close Premiere.
2. Windows: double-click **Install (Windows).bat**. macOS: right-click **Install (macOS).command** → Open.
3. Start Premiere, then **Window → Extensions → AI Storyboard**. The toolbar strip is **Window → Extensions → AI Storyboard Toolbar**.

The installer copies the extension into your user profile (`%APPDATA%\Adobe\CEP\extensions` on Windows) and turns on Adobe's `PlayerDebugMode` setting for your account. Premiere only loads extensions signed through Adobe unless that setting is on, and this one isn't signed; the setting applies to every unsigned extension. No administrator rights are needed. **Uninstall (Windows).bat** removes the extension.

Differences from the UXP plugin:
- Commands are in the panel's ☰ menu, not in Window → UXP Plugins.
- Voice clips play inside the panel; video takes play in the Source Monitor.
- API keys are kept in a file in your user profile that only your account can read, since older Premiere has no encrypted storage for plugins.
- The toolbar strip mirrors the main panel, so open the main panel first.

### Premiere 25.6 and newer: the UXP plugin

1. Open Premiere once, and make sure the Creative Cloud desktop app is running.
2. Extract `AI-Storyboard-<version>-Premiere-25.6-and-newer.zip` and double-click the `.ccx` file. Creative Cloud warns that the plugin isn't from its marketplace; click **Install** and accept the permissions.
3. Restart Premiere, then **Window → UXP Plugins → AI Storyboard**.

If double-clicking does nothing, run **Install (Windows).bat** or **Install (macOS).command** from the same zip. If you have no Creative Cloud app at all, **Install without Creative Cloud (Windows).bat** unpacks the plugin into `%APPDATA%\Adobe\UXP\Plugins\External` and registers it in Premiere's plugin list, which is what Adobe's installer does. Adobe doesn't document that layout, so it's an unsupported fallback.

Rebuild both installers after changing the code with `npm run package`.

**For development** on 25.6+: in the **UXP Developer Tool**, **Add Plugin** → `manifest.json` → **Load**.

## First run: check it against your Premiere

The plugin is type-checked against published definitions of Premiere's API, tested end to end against a simulated Premiere, and run in the real one. Versions of Premiere differ, so on a new computer do this first:

1. Open your Premiere project. The story that belongs to it shows by itself (see [One story per Premiere project](#one-story-per-premiere-project)); **Change folder** keeps it somewhere else.
2. **Settings → Run Premiere self-test.** It builds a scratch sequence and exercises every call the plugin uses: import, sequence size, placing clips, markers, read-back, selection, mute, Source Monitor, image previews. Each step is reported in the Log.
3. If any step fails, send `diagnostics.json` from the project folder. It names the step, the error and your Premiere version.

Things that depend on your Premiere version:

| Area | Note |
|---|---|
| Sequence frame rate | Set automatically on 26.2+. On older versions the size is set and you're told to set the rate by hand. |
| Menu commands, native right-click menus | If native popups don't respond, set `ui.nativeMenus` to off in Settings to use the built-in menu. |
| Image previews | Loaded from disk (`file:` URLs). If they don't display, the panel switches to embedded previews automatically. |
| ComfyUI on macOS | Premiere can block `http://127.0.0.1`. The plugin retries on `http://localhost` automatically. |
| In-panel video player | Off by default (`ui.inlinePlayer`), since Premiere's support for local video in panels is unconfirmed. **▶** uses the Source Monitor. |

## Watching Premiere on a phone over NDI: what Windows has to allow

`Diagnose (Windows).bat` (beside the installer) writes a report of what stands between Premiere and the phone. It only reads; nothing on the computer is changed. Three things in Windows have to be right, and the report names each one that is not:

| What | Why | Where |
|---|---|---|
| The home network is **Private** | On a Public network Windows hides the PC from other devices. | Settings → Network & Internet → your network → Private |
| An **inbound** rule allows Premiere | The phone connects to Premiere to get the picture. | Windows Security → Firewall & network protection → Allow an app through firewall → Adobe Premiere Pro: tick Private |
| No rule blocks what Premiere **sends** | NDI is sent by Premiere: the announcement the phone finds it by, and the video. | Windows Defender Firewall with Advanced Security → Outbound Rules |

**A rule that keeps Premiere off the Internet** (an outbound Block rule on `Adobe Premiere Pro.exe`) stops NDI as well, because it blocks everything Premiere sends, the home network included. It can stay and still let NDI through: limit it to Internet addresses. In the rule's **Scope** tab, under *Remote IP address*, choose *These IP addresses* and enter the ranges below; or run this in PowerShell as administrator (put the rule's name between the quotes, as the report prints it):

```powershell
Get-NetFirewallRule -DisplayName "Adobe-Block*Premiere Pro.exe" | Get-NetFirewallAddressFilter | Set-NetFirewallAddressFilter -RemoteAddress @("1.0.0.0-9.255.255.255", "11.0.0.0-100.63.255.255", "100.128.0.0-126.255.255.255", "128.0.0.0-169.253.255.255", "169.255.0.0-172.15.255.255", "172.32.0.0-192.167.255.255", "192.169.0.0-223.255.255.255", "2000::/3")
```

Those ranges are the public Internet: everything except home networks (10.x, 172.16-31.x, 192.168.x), Tailscale (100.64-127.x), this computer and the addresses used to announce NDI. Premiere then still cannot reach the Internet, and can reach your phone. `-RemoteAddress Any` in the same command puts the rule back as it was.

**Only NDI, nothing else.** Windows Firewall cannot recognise NDI as such, and a Block rule always wins over an Allow rule, so "everything blocked except NDI" is built from Block rules that leave NDI's ports out. NDI's documented ports are UDP 5353 (the announcement) and 5960 upwards, 6960 upwards and 7960 upwards (TCP and UDP) for the streams. After the command above, these add the rest (PowerShell as administrator; the path is Premiere's own):

```powershell
$pr = "C:\Program Files\Adobe\Adobe Premiere Pro 2025\Adobe Premiere Pro.exe"
New-NetFirewallRule -DisplayName "Premiere: only NDI out (TCP)" -Direction Outbound -Program $pr -Action Block -Protocol TCP -LocalPort @("1-5958", "8000-65535")
New-NetFirewallRule -DisplayName "Premiere: only NDI out (UDP)" -Direction Outbound -Program $pr -Action Block -Protocol UDP -LocalPort @("1-5352", "5354-5958", "8000-65535")
New-NetFirewallRule -DisplayName "Premiere: NDI in (TCP)" -Direction Inbound -Program $pr -Action Allow -Protocol TCP -LocalPort "5959-7999" -RemoteAddress LocalSubnet
New-NetFirewallRule -DisplayName "Premiere: NDI in (UDP)" -Direction Inbound -Program $pr -Action Allow -Protocol UDP -LocalPort @("5353", "5959-7999") -RemoteAddress LocalSubnet
```

Premiere can then send only from NDI's own ports, only to addresses that are not on the Internet, and be reached only on NDI's ports from your home network. `Get-NetFirewallRule -DisplayName "Premiere: *" | Remove-NetFirewallRule` takes the four rules away again.

## Setup

1. **Settings → API keys**: paste `GEMINI_API_KEY`. Keys live in UXP secure storage, never in project or config files.
2. **Settings → Video**: load your ComfyUI workflows. In ComfyUI, type placeholders into the node fields, then **Workflow → Export (API)**:

   | Node input | Placeholder |
   |---|---|
   | LoadImage → image | `{{image}}` |
   | LoadAudio → audio (audio-driven workflow) | `{{audio}}` |
   | positive / negative prompt | `{{prompt}}` / `{{negative_prompt}}` |
   | seed, length | `{{seed}}`, `{{frames}}` |
   | width / height / frame rate | `{{width}}` / `{{height}}` / `{{fps}}` |
   | output filename_prefix | `{{filename_prefix}}` |

   A workflow exported without placeholders is wired up for you when you load it. The text model chosen under **Script breakdown & assistant LLM** reads the workflow and decides which node input takes the prompt, negative prompt, seed, size, frames, image/audio file and save prefix. Its answer is checked against the graph before anything is written (the node and input must exist, hold the right kind of value, and, for prompts, actually reach the sampler's conditioning; the instructions of a prompt-rewriting LLM node are never used). Built-in rules fill whatever the model leaves out, and do the whole job when no text model is set up. The Log lists where each placeholder went and who placed it. **Check with AI** on a workflow row runs the same check on a workflow that is already loaded.

   **Images through ComfyUI: two workflows, chosen automatically.** With the image provider set to `comfyui`, the plugin keeps a text-to-image workflow and a reference-image workflow and picks one per image: the reference-image workflow when the shot sends reference images (character portraits, location views, or pictures added to the shot), the text-to-image workflow when there is nothing but the prompt (reference pictures made from a description, shots without references yet). The shot card says which one it will use.

   Both are built in, for FLUX 3 Image Klein (base): the text-to-image one is ComfyUI's stock template with its prompt upsampler; the reference one follows the "FLUX 3 Image Klein: Image Edit" template (one `ReferenceMultiLatent` node, six reference slots, picture size set by the plugin), including that template's prompt upsampler, which is shown the same reference pictures and writes the caption the image model receives. They are the default, with nothing to set up (a stock FLUX 3 Klein workflow loaded by hand in an earlier version is recognised and replaced by the built-in one). **Load API JSON…** on either row replaces the built-in workflow for that job with yours, and ✕ goes back to the built-in one. A single custom workflow that has reference slots of its own does both jobs. `builtinWorkflows: false` turns the defaults off. `promptUpsampler: false` keeps them but sends every request as written, skipping the upsampler. If ComfyUI turns the reference workflow's upsampler down (an older ComfyUI without its nodes), that picture is made without it and the log says so.

   In a custom workflow, references go into LoadImage nodes as `{{ref_image_1}}`, `{{ref_image_2}}`…. The number of slots is how many references a shot can send; slots a shot doesn't use are removed from the graph before the run (a reference node with no images left is bypassed).

   **Who looks like what.** After a breakdown, the text model reads the script and writes the look of every character and location into the empty fields on the Cast and Locations tabs (description, age, build, face, hair, outfit, colours; setting, layout, props, lighting). It uses what the script says and decides the rest, a few entries at a time so that later ones stay consistent with earlier ones. Nothing you wrote is replaced; **Fill in details with AI** on either tab runs it again for entries that are still empty, and Undo is on the Assistant tab. Names that are nothing to draw (a title card's "Black") are marked as needing no reference picture.

   **Two image models.** **Image model** on the Shots tab (`imageModel` under Settings → Image generation) chooses which built-in model draws:

   | Model | What it is | Files |
   |---|---|---|
   | **FLUX 3 Klein** (default) | Quick. Six reference pictures, with its prompt upsampler. | about 20 GB |
   | **MiniMax-H3-Image** | A much bigger model (November 2026): slower, pictures of about 4 MP in your frame's shape, eight reference pictures, very accurate lettering. No prompt upsampler: it gets the request as the plugin writes it. | about 49 GB |

   - **Changing the model leaves your pictures alone.** No shot becomes out of date. A new take (**+1 image**, or **New image take** on a shot) is made with the model chosen now, beside the takes already there; each take is labelled with its model (`v2 · MiniMax H3`), and you keep the better one.
   - MiniMax-H3-Image is sent the picture of the place first, then the characters, and names them `<Picture 1>`, `<Picture 2>`… in the request: its first picture sets the scene.
   - It is large for one graphics card: ComfyUI moves its parts in and out of memory, so a picture takes several times as long as with FLUX 3 Klein.
   - Its files are downloaded by themselves the first time it is used (see [model files](#score-music-ambience-and-sound-effects)).

   **The look of the film, and other looks.** A film has one look: a sentence or two on its visual style (**Look of this film** on the Script tab, the `look` of a JSON script, or, for a story without one, the style under Settings). Every picture, reference picture and video is made in it.

   - **Changing the look starts a new version.** Type another look (or tell the assistant "make another version as a raunchy cartoon"): nothing made so far is lost, and nothing is redrawn until you press **Make film**. Make film then gives every character and place a **reference picture in the new look** (a live-action portrait is no reference for a cartoon), draws and animates the shots, and builds a new sequence.
   - Reference pictures belong to their look. On the Cast and Locations tabs the ones of another look are shown dimmed; each look keeps its own chosen one.
   - The assistant sets the look with its `set_look` tool and runs the film with `make_film`. Rewriting character descriptions, or the style under Settings, does not restyle a story that has a look of its own.
   - A story from an earlier version: what it has counts as made in the look it has when you first open it.

   **Versions of the film.** The takes of each image model, and of each look, are a version of the film, and all of them are kept:

   - **New version with …** (Shots tab, under the image model) draws every shot again with the model chosen there, shows the new pictures, then runs Make film: the new pictures are animated and a **new sequence** is built. The earlier sequence stays in Premiere, so the two versions sit side by side as `… Animatic v2` and `… Animatic v3`. Voices and score are shared by both.
   - **Versions** (same row, once there are two) switches the whole panel at one click: in every shot, that version's picture and the video made from it become the shot's, and a version in another look brings its look and its reference pictures back with it. Nothing is made again, and **Sync** puts the version shown on the timeline as another sequence.
   - Inside a shot, each take is labelled with its model, so one shot can use the other version's picture.
   - In a locked cut the new version replaces the clips in that sequence: duplicate the sequence in Premiere first, or press **Unlock**, to keep both on the timeline.

   **Title cards.** A shot with nobody in it whose place is nothing to draw (the script's `"where": "Black"`) is lettering on a plain screen. It is asked for exactly as the script words it, without the film's look, a framing or a setting, and it bypasses the prompt upsampler, which would turn the card into a scene.

   **Prompts are captions.** FLUX 3 Klein's own templates ask for "a full caption of the result", so a shot's request is one flowing description: the look, the framing, what happens, then who and where with the references folded in ("Claire looks exactly as in `<ref_image_0>`: the same face, hair, build and outfit… The scene takes place in Kitchen, the place shown in `<ref_image_1>`…"). There are no headings, lists or "never do this" rules, and nothing is added to the negative prompt (`refNegativePrompt` is empty by default; the templates send none).

   **Staging: the frame is directed before it is drawn.** A script says what happens ("Claire sets a plate in front of Owen"); an image model also has to be told where the camera is, where everyone is in the frame, what each body is doing and how big people are next to each other. Without that it falls back on its reference pictures: someone standing straight, facing the camera, at whatever size the portrait had. So before a shot's picture is made, the text model writes its **staging**: one paragraph with the camera, each character's place in the frame, body position, hands, gaze and expression, their sizes next to each other and the furniture (from the characters' ages and heights), and the props in view. It runs by itself after a breakdown and before pictures, a few shots per request, each round continuous with the shot before. The staging is on the shot card under **Staging**: read it, change it (yours is then kept as written), empty it to have it written again, or press **Restage**. When a shot's who, where, framing or action changes, its staging is out of date and is written again before the next picture. If the text model cannot be reached, pictures are made from the script's own description. `staging: false` (Settings → Image generation) turns it off.

   **When the staging keeps getting it wrong.** Write a **Director's note for the staging** on the shot (“Dwyer stands outside the car at the driver's window; Milo sits in the driver's seat”): it is followed before everything else, the scene's blocking and the shot before included, and stays with the shot for every restage. The issues logged for the film's pictures (Issues, under the image takes) also go to the staging as things to keep clear of. After each round the staging is read again against its shots (`stagingReview`), and a staging that puts someone in the wrong place, drops a note or makes a logged problem possible is written again; the Log says which and why. A small local text model can get staging wrong where a larger one does not: `stagingProvider` / `stagingModel` (Settings → Image generation) use another model for the staging and the scene blocking only, for example a Gemini or Claude model while the rest stays on Ollama.

   **Sizes.** Every character has a **Height** field (filled in with the other details: "about 130 cm tall, chest-high to an adult"). Heights go to the staging and into each picture's request, which also says that only a character's look is taken from the portrait, while pose, expression, position and size are as described.

   **When a location's picture is sent.** A location's reference is one wide view from one spot. Sent with a closer shot, it pulls the frame back to that view and puts the people into it at the wrong size. So by default (`locationRefs: "auto"`) it goes only with shots whose framing shows the place (wide, establishing, full, aerial); medium shots and close-ups get the place in words (what it is, its props, its light), and the shot card lists it as "in words". `"always"` sends it with every shot set there, `"never"` with none.

   **One view per reference.** Image models that take references tend to copy the layout of what they are shown, so a sheet of several views comes back as panels, or as the same person or furniture twice. A character's reference is therefore one upright portrait (head to knees, plain backdrop; `characterSheetAspectRatio`, 3:4), and a location's is one wide view of the place. References made by earlier versions as sheets of several views still work (the caption says the subject appears once) and are flagged on the Cast and Locations tabs, with **Remake as single portraits** / **Remake as single views** to replace them.

   **The look.** `stylePrompt` (Settings → Image generation) opens every shot and sheet prompt and decides the look. The default asks for photorealistic live-action photography; write another look there for illustration or animation, e.g. "Cinematic storybook illustration, painterly, soft light." `negativePrompt` says what images should not look like; it is empty by default, which leaves the model's own default in place. Reference pictures made before a change of look keep their old look: make a new version of each, since the approved picture is the reference every shot copies.

   What a shot sends, in order: the references you add to the shot yourself (**References → Add reference image…**, each with a note saying what it is for, e.g. "pose only"), then the approved portrait of each character in the shot, then the location's view. Every reference is named in the prompt the way the model knows it, with its note: `<ref_image_0> is an extra reference for this picture: pose only…`. `refToken` in the provider's settings sets that name (`{i0}` counts from 0, `{i}` from 1). Your own pictures on a character or location (the input for its reference picture) take a note the same way. If a loaded workflow still lacks one it needs (`{{prompt}}` for images, `{{image}}` for video, `{{audio}}` for an audio-driven video workflow), Settings shows a warning with a **Place placeholders** button, and generation is refused rather than run with an empty prompt. The same applies to an image workflow under **Settings → Image generation** when its provider is `comfyui`.

3. **Cast**: set a voice per character (Gemini voices include Kore, Puck, Charon, Fenrir, Aoede, Leda, Orus, Zephyr, or a custom `voice_…` ID).

## Script format (JSON)

A script can also be written as JSON, which suits a story that is already broken into shots or that an AI assistant writes for you. Paste it into the Script tab and press **Break down (rules)**: it is read exactly as written, with no AI and no guessing. The `Script format` folder next to the installer (and `script-format/` here) holds the schema with a description of every field, an empty template, and a filled-in example.

```json
{
  "title": "",
  "characters": [{ "name": "", "description": "", "age": "", "build": "", "face": "", "hair": "", "outfit": "", "colours": "", "details": "", "voice": "", "voiceName": "" }],
  "locations": [{ "name": "", "description": "", "setting": "", "layout": "", "props": "", "lighting": "", "colours": "", "details": "" }],
  "shots": [{
    "title": "", "who": [], "where": "", "when": "", "framing": "", "view": "front", "duration": 4,
    "action": "", "image": "", "motion": "", "video": "auto",
    "lines": [{ "speaker": "", "delivery": "", "text": "" }]
  }]
}
```

`script-format/llm-instructions.md` is a brief for an AI assistant: paste it into a chat with your story at the end and it writes the whole script in this format, with every field the image, voice and video models need. Its answer can be pasted into the Script tab as it comes: a code fence, a sentence before or after it, curly quotes or a stray trailing comma are all tolerated. `look` sets the look of this one film (it overrides the look under Settings).

Only `shots` is required. `who` lists the characters visible in the shot (`[]` for nobody); someone only heard goes in `lines`. A line without a speaker is narration. `video` is `auto`, `voice` or `prompt`. What the script says about a character or location replaces what the plugin had; what it leaves out stays, and **Fill in details with AI** can write the rest. **Save as JSON** on the Script tab writes the current story out in this format (`script.json` in the story folder).

## Script format (rules mode)

```
INT. WIZARD TOWER - NIGHT            ← new shot; sets WHERE and WHEN
MERLIN hunches over a spellbook.     ← action (CAPS names = characters in frame)
[framing: medium shot, slow push-in]

MERLIN                               ← character cue
(tired)                              ← delivery direction
Another night, another spell.

OWL: Hoo.                            ← inline dialogue
> The tower had stood for a thousand years.   ← narration

SHOT: Close on the owl               ← new shot in the same location
[who: Owl]  [duration: 4]

SHOT: Merlin, over the owl's shoulder
[framing: over-the-shoulder] [view: reverse]   ← the camera looks back toward the entrance
```

## Voices (text to speech)

Pick the provider under **Settings → Text to speech**. Each character's voice is set on the Cast tab and is remembered per provider, so switching provider doesn't lose the others' voices.

| Provider | Needs | Voice | Delivery notes such as `(whispering)` |
|---|---|---|---|
| Google Gemini (default) | `GEMINI_API_KEY` | a name: Kore, Charon… | spoken as directed |
| OpenAI | `OPENAI_API_KEY` | a name: marin, cedar… | followed by `gpt-4o-mini-tts` |
| ElevenLabs | `ELEVENLABS_API_KEY` | a name from your library, or an ID | sent as an audio tag with Eleven v3/v4 |
| Cartesia Sonic | `CARTESIA_API_KEY` | a name from the library, or an ID | one emotion word is used |
| Deepgram Aura | `DEEPGRAM_API_KEY` | the model name: `aura-2-thalia-en` | not used |
| Azure AI Speech | `AZURE_SPEECH_KEY` and your region | `en-US-AvaMultilingualNeural`… | not used; `style` sets one style for all lines |
| Kokoro (local) | Kokoro-FastAPI running on this computer | `af_heart`, `am_michael`… | not used |
| Chatterbox (local) | Chatterbox TTS API running on this computer | a name in its voice library (your own samples) | not used; `exaggeration` sets the intensity |
| Qwen3-TTS (local) | installed from Settings (see below) | a preset speaker (Ryan, Aiden…) or a description of the voice | followed |
| Orpheus (local) | Orpheus-FastAPI running on this computer | `tara`, `leo`… | not used; type `<laugh>`, `<sigh>` into the line |
| ComfyUI workflow | a TTS workflow of your own | whatever the workflow takes | as `{{direction}}` |

**List voices** in the same section shows what the selected provider offers (searchable for ElevenLabs, Cartesia and Azure); click one to make it the default, or type its name into a character's Voice field. The local servers need no key and send nothing off the computer. Settings only asks for the keys of the providers that are selected.

### Qwen3-TTS: an open voice model on your own computer

Qwen3-TTS follows delivery notes and can make a voice from a written description, so every character can have their own voice with no service and no key. The plugin brings its own small server for it (`qwen-tts/server.py`, around the official `qwen-tts` package).

- **Install:** Settings → Text to speech → *Qwen3-TTS (local)* → **Install Qwen3-TTS…** opens the installer in its own window (or run `qwen-tts/install.bat` in the extension folder; `sh install.sh` on Linux/macOS). It needs an NVIDIA graphics card and about 25 GB of disk, downloads about 20 GB (a private Python, PyTorch for your card, three voice models), and installs to `%LOCALAPPDATA%\AI Storyboard\qwen-tts`. Running it again updates and skips what is there.
- **Serve:** nothing to do. The panel starts the server when a line needs it (**Start / check server** does it on demand), it listens on this computer only, frees its GPU memory after ten idle minutes and before a ComfyUI video render, and stops after half an hour without work. `start.bat` runs it by hand.
- **Voices:** a preset speaker, or a description. **Fill in details with AI** also writes how each speaking character sounds ("a ten-year-old American boy, light and high, soft-spoken") into the Cast tab; a character without a voice of their own is given one designed from that description. A described voice is designed once, saved, and reused, so the character sounds the same throughout.
- **Delivery notes and described voices:** a described voice is designed once and saved; every line is said in it, so the character keeps their voice. `designedVoices` decides what a delivery note does. `expressive` (the default): the line is acted out from description + note, up to `actedTries` (3) times, and each try is compared with the saved voice by its speaker fingerprint; the try most like them is kept, and when none comes up to `likeness` (0.7, from 0 to 1) the line is said in the saved voice instead, so sounding like them comes before the acting. `consistent`: every line in the saved voice, notes not used. The Activity page shows how each line came out (“acted, likeness 0.82”, or “saved voice: the acted takes were not like them”). Raise `likeness` if acted lines still drift; lower it if too many fall back to the saved voice. Preset speakers follow notes and always sound the same.
- **Two characters, one voice:** the Cast tab marks characters who would be given the same voice (“same voice as …”). Give each a description of their own, or their own preset speaker.

## Any TTS (`http` provider)

Set `tts.provider` to `http` and edit `tts.providers.http` in the JSON editor: `url`, `headers` (use `{{secret:NAME}}` for keys), `body` with `{{text}}` / `{{voice}}` / `{{direction}}`, `response` (`binary` or `json-base64` + `base64Path`), `format` (`wav`, `mp3`, `pcm16`).

## Development

```
npm install        # dev tools only: typescript, Adobe's API types, jsdom
npm test           # node --test: libraries, the Premiere bridge and the whole panel against simulated hosts
npm run typecheck  # lib/premiere.js against @adobe/premierepro; cep/host.jsx against Premiere's ExtendScript API (as ES3)
npm run package    # build release/: the .ccx and both installer zips
npm run ui-preview # render every panel view with sample data to ui-preview/*.png (needs Playwright + Chromium)
```

```
manifest.json      UXP plugin manifest: two panels + menu commands
CSXS/manifest.xml  CEP extension manifest: the same two panels for older Premiere
main.js            panel UI (shared)
lib/platform.js    picks the UXP or CEP modules at runtime
cep/host.jsx       CEP: the ExtendScript side that drives Premiere (ES3)
cep/premiere.js    CEP: Premiere bridge calling host.jsx; same interface as lib/premiere.js
cep/host.js, io.js, net-node.js, cep.js   CEP: panel menu, toolbar link, files and network through Node
cep/index.html, boot.js, toolbar.html, toolbar.js   CEP: the two pages
lib/premiere.js    UXP: Premiere bridge (type-checked): import, sequences, read-back, fill, selection, self-test
lib/host.js        UXP: entry points, native menus, file URLs
lib/pipeline.js    generation, takes, voice-driven video, limits, timeline plan
lib/cut.js         locked cut: read back and fill in place
lib/net.js         retry and cancel
lib/comfy.js       ComfyUI client (resumable jobs)
lib/providers.js   TTS / image / video / LLM providers
lib/design.js      characters, locations, design sheets, references
lib/breakdown.js   script → labelled shots
lib/agent.js, lib/assistant.js   assistant loop and tools
lib/card.js, lib/png.js, lib/font-data.js   placeholder cards (pure JS)
test/fake-hosts.js        simulated UXP and Premiere (UXP API)
test/fake-extendscript.js simulated Premiere scripting model + an ES3 engine for host.jsx
```
