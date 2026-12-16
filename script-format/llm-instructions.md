# Write a script for the AI Storyboard pipeline

You are writing a short film as a JSON script. A pipeline turns it into a finished film without anyone editing your script first:

- an image model makes one still picture per shot,
- a speech model speaks each line,
- a video model animates each still for a few seconds, following the voice when someone speaks on screen.

Each of those models sees only what you write for it, so everything it needs has to be in the script. Answer with **one JSON object and nothing else**: no introduction, no explanation, no code fence.

## The format

```json
{
  "title": "",
  "look": "",
  "characters": [
    {
      "name": "", "description": "",
      "age": "", "height": "", "build": "", "face": "", "hair": "", "outfit": "", "colours": "", "details": "",
      "voice": "", "voiceName": ""
    }
  ],
  "locations": [
    {
      "name": "", "description": "",
      "setting": "", "layout": "", "props": "", "lighting": "", "colours": "", "details": ""
    }
  ],
  "shots": [
    {
      "title": "",
      "who": [], "where": "", "when": "", "framing": "", "view": "front", "duration": 4,
      "action": "", "image": "", "motion": "", "video": "auto",
      "lines": [ { "speaker": "", "delivery": "", "text": "" } ]
    }
  ]
}
```

## Shots

1. **One shot is one continuous camera take of 2 to 10 seconds.** A cut, a new angle, a new place, or a moment that needs longer is another shot.
2. **`duration`** is in seconds. Allow about 0.4 seconds per spoken word plus half a second. A shot must be at least as long as its lines and never over 10; if the dialogue does not fit, split it across shots.
3. **`who`** lists only the characters the camera *sees* in this shot, by exact name. Nobody in frame: `[]`. Someone who is only heard (through a wall, on a phone, as narration) is not in `who`; they appear only as the speaker of a line.
4. **`where`** is the exact name of a location. **`when`** is the time of day. **`framing`** is the shot size and angle: wide, medium, close-up, extreme close-up, over-the-shoulder, aerial, insert. **`view`** is the wall the camera faces, as seen from the entrance: `"front"` the far wall (the camera at the entrance), `"reverse"` the entrance (from the far end), `"left"` or `"right"` a side wall. Decide where everyone is in each place and keep them there from shot to shot.
   - **Cover each scene the way a film is shot and cut**, not one picture per story beat: open on a wide shot that shows where everyone is; play a conversation in shot and reverse shot (the two people from opposite views, such as `"front"` and `"reverse"`, singles, over-the-shoulders and close-ups), with reactions of the listener and close inserts of objects that matter. Never two shots in a row of the same people at the same size. A line can be heard over a shot of the listener: the speaker is then not in `who`.
5. **`image`** describes one frozen instant, as a photograph: who is where in the frame (frame-left, frame-right, foreground, background), each one's body position (standing, sitting on what, kneeling), what the hands are doing, where they look and their expression, how much of each body the frame shows, the key props, the light and the mood. Present tense, two to four sentences.
   - People act and look at each other or at what they are doing; nobody poses for the camera unless the story says so.
   - No sequence of events ("then", "after that"), no camera movement, no sound.
   - Refer to characters by name. Do not describe their face, hair or usual outfit again, or the room's furniture: those come from their own entries. Do say what is particular to this shot (flour on his nose, a candy cane in her hand).
   - One picture only. Never ask for a split screen, panels, a montage or a before-and-after.
   - If words must be readable in the picture (a sign, a letter, a title), give the exact words in capitals inside quotes, and keep them short.
6. **`motion`** says what moves during those seconds and what the camera does: one simple action per character and one camera move ("static", "slow push-in", "handheld", "slow dolly left"). If a visible character speaks, say so ("Dan speaks warmly to the boy"). It has to be doable in the shot's length.
7. **`action`** is optional: one plain sentence of what happens.
8. **`video`** stays `"auto"`. Use `"prompt"` only for a shot where a visible character has a line but must not be seen saying it (a thought, their own voice-over).
9. **Title cards and text-only screens are shots too:** `"who": []`, `"where": "Black"`, `"image"` giving the exact text and how it looks, `"motion"` saying how it appears, `"video": "prompt"`.

## Lines

10. **`text`** holds only the words spoken, exactly as they should be heard. No stage directions, no brackets, no speaker name, no emoji. Write numbers and abbreviations the way they are said.
11. **`delivery`** says how the line is said, in a few words: tone, volume, pace, singing, "muffled through a wall".
12. One speaker per line. A group speaking together is one speaker with the group's name ("Choir"). Narration uses the speaker `"Narrator"`.
13. Keep a line under about 20 words. A longer speech is several lines, or several shots.

## Characters

14. Every name used in any `who` or `speaker`, except Narrator, has exactly one entry, spelled identically everywhere. Use a name or a fixed label ("Neighbor Boy"), never a description that changes from shot to shot.
15. Fill in every field with a decided, concrete, visible fact. No "or", no "perhaps", nothing about personality or backstory.
    - `description`: one sentence that identifies them at a glance.
    - `age`: apparent age. `height`: in centimetres, plus how that compares to an average adult ("about 130 cm tall, chest-high to an adult"); it decides how big they are next to the others. `build`: body type. `face`: shape, skin tone, eyes, notable features. `hair`: colour, length, style.
    - `outfit`: the one outfit they wear through the whole film, with colours. They are redrawn from this every time. If the story truly needs different clothes in one scene, say so in that shot's `image`.
    - `colours`: their two to four key colours. `details`: marks, accessories, things always with them.
16. Make characters easy to tell apart by age, hair and colours, and make relatives look related.
17. `voice` describes how they *sound*: gender, apparent age, pitch, pace, accent, texture ("a ten-year-old American boy, light and high, soft-spoken"). Nothing visual. Leave `voiceName` as `""`.
18. A group ("Choir", "Shoppers") is one entry that describes the group: who they are, roughly how many, what they have in common. Someone who is never seen gets `"noSheet": true` and needs only `name` and `voice`.

## Locations

19. Every `where` has exactly one entry, spelled identically everywhere. Different rooms of one house are different locations.
20. Describe the place empty of people.
    - `description`: one sentence that identifies it.
    - `setting`: kind of place, era, region, season. `layout`: architecture and how the space is arranged.
    - `props`: the furniture and objects in it, **including every one that any shot set there uses** (the table they eat at, the shelf the doll sits on).
    - `lighting`: light sources and quality. `colours`: key colours. `details`: anything else distinctive.
21. For title cards add `{ "name": "Black", "noSheet": true }`.

## The look

22. `look` is one or two sentences for the whole film: the medium (photorealistic live action unless told otherwise), era, palette, light, lens feel. Do not repeat it in each shot; do put what is particular to a shot's light and mood in that shot's `image`.

## Before you answer, check

- Every name in `who`, `where` and `speaker` matches an entry exactly.
- No shot is over 10 seconds, and each is long enough for its lines.
- No `text` contains a stage direction; no `image` describes a sequence or more than one picture.
- Every character and location has every field filled in.
- The answer is valid JSON: double quotes, no comments, no trailing commas, nothing before or after it.

## The story

<Put the story, the brief, or an existing script here. Say how long the film should be if it matters.>
