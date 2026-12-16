/* tools/diagnose.ps1 cannot be run here (no Windows), so it is checked as text: Windows PowerShell 5.1
 * syntax only, plain ASCII, balanced brackets and quotes, read-only commands. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const src = fs.readFileSync(path.join(__dirname, "..", "tools", "diagnose.ps1"), "utf8");

/** The script with comments and the contents of strings blanked, so structure can be examined. */
function skeleton(text) {
  let out = "", i = 0;
  const problems = [];
  while (i < text.length) {
    const c = text[i];
    if (c === "#") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === '"' || c === "'") {
      const start = i;
      i++;
      while (i < text.length) {
        if (c === '"' && text[i] === "`") { i += 2; continue; } // backtick escape, double-quoted only
        if (text[i] === c) { if (text[i + 1] === c) { i += 2; continue; } break; } // doubled quote = literal quote
        if (text[i] === "\n") { problems.push(`a string starting at line ${text.slice(0, start).split("\n").length} runs past the end of its line`); break; }
        i++;
      }
      out += c + c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return { out, problems };
}

test("diagnose.ps1: PowerShell 5.1 syntax, plain ASCII, brackets and quotes balanced", () => {
  assert.ok(!/[^\x09\x0A\x0D\x20-\x7E]/.test(src), "plain ASCII only (PowerShell 5.1 reads a file without a byte-order mark as ANSI)");
  const { out, problems } = skeleton(src);
  assert.deepEqual(problems, []);
  const stack = [];
  const pairs = { ")": "(", "]": "[", "}": "{" };
  out.split("\n").forEach((line, n) => {
    for (const ch of line) {
      if ("([{".includes(ch)) stack.push([ch, n + 1]);
      else if (pairs[ch]) {
        const top = stack.pop();
        assert.ok(top && top[0] === pairs[ch], `line ${n + 1}: "${ch}" closes ${top ? `"${top[0]}" from line ${top[1]}` : "nothing"}`);
      }
    }
  });
  assert.deepEqual(stack, [], "every bracket is closed");
  // Nothing from PowerShell 7 or other shells.
  const newer = [[/\?\?/, "the ?? operator"], [/\?\./, "the ?. operator"], [/&&|\|\|/, "&& or ||"], [/\bForEach-Object\s+-Parallel\b/, "-Parallel"]];
  for (const [re, what] of newer) assert.ok(!re.test(out), `no ${what} (not in Windows PowerShell 5.1)`);
  // Every helper is defined once, and the variables shared between checks are declared up front.
  const defined = [...out.matchAll(/^function ([\w-]+)/gm)].map((m) => m[1]);
  assert.deepEqual(defined.sort(), ["Check", "Head", "Process-Name", "Say", "Test-Port", "Verdict"]);
  for (const v of [...new Set([...out.matchAll(/\$script:(\w+)/g)].map((m) => m[1]))]) {
    assert.match(out, new RegExp(`^\\$${v} = `, "m"), `$${v} is declared at the top level before the checks use $script:${v}`);
  }
});

test("diagnose.ps1 only reads: no command that changes the computer", () => {
  const { out } = skeleton(src);
  const changing = ["Set", "New", "Remove", "Enable", "Disable", "Stop", "Restart", "Start", "Install", "Uninstall", "Add", "Clear", "Invoke", "Register", "Unregister"];
  const found = [...new Set([...out.matchAll(new RegExp(`\\b(${changing.join("|")})-[A-Za-z]+`, "g"))].map((m) => m[0]))].sort();
  // Building objects in memory, writing the report file, and opening it in Notepad are the only ones.
  assert.deepEqual(found, ["New-Object", "Set-Content", "Start-Process"]);
  assert.match(src, /Start-Process notepad\.exe \$target/);
  assert.ok(!/Invoke-WebRequest|Invoke-RestMethod|\bnetsh\b/i.test(out), "nothing is downloaded, uploaded or reconfigured");
});

test("the launcher runs the script that sits beside it", () => {
  const bat = fs.readFileSync(path.join(__dirname, "..", "tools", "diagnose.bat"), "utf8");
  assert.match(bat, /powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0diagnose\.ps1"/);
  for (const label of bat.match(/goto :(\w+)/g).map((g) => g.slice(6))) assert.ok(new RegExp(`^:${label}\\r?$`, "m").test(bat), `label :${label} exists`);
});
