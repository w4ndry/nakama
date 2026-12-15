const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { createServer } = require("node:http");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const readline = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const { promisify } = require("node:util");
const { app, BrowserWindow, ipcMain } = require("electron");

const exec = promisify(execFile);
const executable = process.env.KB28_AGENT_BROWSER;
assert.ok(["win32:x64", "darwin:arm64"].includes(process.platform + ":" + process.arch));
assert.ok(executable && process.env.KB28_CHROME);
const sessionId = process.env.KB28_CODE_SESSION_ID;
const stopMarker = process.env.KB28_CODE_STOP_MARKER;
assert.ok(sessionId && stopMarker);
const origin = join(__dirname, "panel.html");
let userData;
app.on("window-all-closed", () => {});
const limit = setTimeout(() => {
  console.error("Fixture deadline");
  app.exit(1);
}, 100000);

async function inspectListeners(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  if (process.platform === "darwin") {
    const { stdout } = await exec("/bin/ps", ["-axo", "pid=,ppid=,comm="]);
    const rows = stdout.trim().split("\n").map((line) => {
      const [pid, ppid, ...command] = line.trim().split(/\s+/);
      return { pid: Number(pid), ppid: Number(ppid), command: command.join(" ") };
    });
    const descendants = new Set([pid]);
    for (let count = 0; count < rows.length; count++) {
      const size = descendants.size;
      for (const row of rows) if (descendants.has(row.ppid)) descendants.add(row.pid);
      if (size === descendants.size) break;
    }
    const chromeProcesses = rows.filter((row) => row.ppid === pid && row.command.endsWith("Google Chrome")).map((row) => row.pid);
    let listeners = [];
    try {
      const result = await exec("/usr/sbin/lsof", ["-nP", "-a", "-p", [...descendants].join(","), "-iTCP", "-sTCP:LISTEN", "-Fp"]);
      listeners = [...new Set(result.stdout.split("\n").filter((line) => /^p\d+$/.test(line)).map((line) => Number(line.slice(1))))];
    } catch (error) {
      if (error.code !== 1 || error.stdout.trim() || error.stderr.trim()) throw error;
    }
    return { daemonListeners: Number(listeners.includes(pid)), browserListeners: listeners.filter((id) => id !== pid).length, chromeProcesses };
  }
  const script = `
    $probe = ${pid}
    $all = Get-CimInstance Win32_Process
    $processIds = @($probe)
    do {
      $children = @($all | Where-Object {
        $_.ParentProcessId -in $processIds -and $_.ProcessId -notin $processIds
      } | ForEach-Object { $_.ProcessId })
      $processIds += $children
    } while ($children.Count -gt 0)
    $connections = netstat.exe -ano -p tcp
    if ($LASTEXITCODE -ne 0) { throw 'netstat failed' }
    $listeners = @($connections | ForEach-Object {
      if ($_ -match '^\\s*TCP\\s+\\S+\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$') {
        [int]$Matches[1]
      }
    } | Where-Object { $_ -in $processIds })
    [pscustomobject]@{
      daemonListeners = @($listeners | Where-Object { $_ -eq $probe }).Count
      browserListeners = @($listeners | Where-Object { $_ -ne $probe }).Count
      chromeProcesses = @($all | Where-Object {
        $_.ParentProcessId -eq $probe -and $_.Name -eq 'chrome.exe'
      } | ForEach-Object { $_.ProcessId })
    } | ConvertTo-Json -Compress
  `;
  const result = await exec("powershell.exe", ["-NoProfile", "-Command", script], { timeout: 30000 });
  return JSON.parse(result.stdout.trim());
}

async function run(reason) {
  const output = await mkdtemp(join(userData, reason + "-"));
  const screenshot = join(output, "frame.jpg");
  const child = spawn(executable, ["private-stdio"], {
    env: {
      ...process.env,
      AGENT_BROWSER_SESSION: "private-" + process.pid + "-" + reason,
      AGENT_BROWSER_SOCKET_DIR: output,
      AGENT_BROWSER_EXECUTABLE_PATH: process.env.KB28_CHROME,
    },
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const replies = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  child.on("error", (error) => console.error("Prototype process failed", error));
  let sequence = 0;
  let tail = Promise.resolve();
  const command = (action, fields = {}, succeeds = true) => {
    const result = tail.then(async () => {
      const id = String(++sequence);
      child.stdin.write(JSON.stringify({ ...fields, id, action }) + "\n");
      const reply = await replies.next();
      assert.equal(reply.done, false);
      const response = JSON.parse(reply.value);
      assert.equal(response.id, id);
      assert.equal(response.success, succeeds, JSON.stringify(response));
      return succeeds ? response.data : response.error;
    });
    tail = result.then(() => {}, () => {});
    return result;
  };
  const verifyNoStream = async () => {
    const status = await command("stream_status");
    assert.equal(status.enabled, false);
    assert.equal(status.port, null);
  };
  const page = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<!doctype html><title>Private test preview</title><input id="field" value="agent:">');
  });
  const webPreferences = {
    preload: join(__dirname, "preload.cjs"),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
  };
  const allowed = new BrowserWindow({ width: 620, height: 500, webPreferences });
  const unrelated = new BrowserWindow({ show: false, webPreferences });
  let owner = "agent";
  let pending;
  let frameInFlight = false;
  let stopped;
  let timeout;
  const install = (name, handler) => ipcMain.handle("fixture:" + name, (event, id, key) => {
    if (
      event.sender !== allowed.webContents ||
      event.senderFrame !== allowed.webContents.mainFrame ||
      id !== sessionId ||
      owner === "closed"
    ) {
      throw new Error("This viewer does not own the session.");
    }
    return handler(key);
  });
  const agent = async (action) => {
    assert.equal(owner, "agent", "Agent input rejected");
    assert.equal(pending, undefined);
    pending = Promise.resolve().then(action);
    try {
      return await pending;
    } finally {
      pending = undefined;
    }
  };
  const stop = () => {
    if (!stopped) {
      owner = "closed";
      stopped = (async () => {
        if (reason === "stop") await command("close");
        await tail;
        child.stdin.end();
        assert.equal(await exited, 0);
        await rm(output, { recursive: true, force: true });
      })();
    }
    return stopped;
  };
  try {
    await verifyNoStream();
    await assert.match(await command("stream_enable", {}, false), /unavailable/);
    await new Promise((resolve) => page.listen(0, "127.0.0.1", resolve));
    await command("navigate", { url: "http://127.0.0.1:" + page.address().port });
    await verifyNoStream();
    const listeners = await inspectListeners(child.pid);
    console.log(JSON.stringify({ reason, platform: process.platform, arch: process.arch, ...listeners }));
    assert.equal(listeners.daemonListeners, 0);
    assert.equal(listeners.browserListeners, 0);
    assert.ok(listeners.chromeProcesses.length > 0, JSON.stringify(listeners));
    install("frame", async () => {
      if (frameInFlight) throw new Error("Only one frame can be outstanding.");
      frameInFlight = true;
      try {
        await command("screenshot", { path: screenshot, format: "jpeg" });
        return "data:image/jpeg;base64," + (await readFile(screenshot)).toString("base64");
      } finally {
        frameInFlight = false;
      }
    });
    install("take", async () => {
      assert.equal(owner, "agent");
      owner = "transferring";
      if (pending) await Promise.allSettled([pending]);
      assert.equal(owner, "transferring");
      owner = "user";
    });
    install("type", async (key) => {
      if (owner !== "user") throw new Error("Manual input blocked.");
      assert.match(key, /^[a-z]$/);
      return command("inserttext", { text: key });
    });
    install("hand-back", () => {
      assert.equal(owner, "user");
      owner = "agent";
    });

    await Promise.all([allowed.loadFile(origin, { query: { session: sessionId } }), unrelated.loadFile(origin, { query: { session: sessionId } })]);
    assert.ok(await allowed.webContents.executeJavaScript("window.refresh()") > 0);
    const staticFrame = await allowed.webContents.executeJavaScript('document.querySelector("#preview").src');
    await allowed.webContents.executeJavaScript("window.startWatching()");
    await agent(async () => {
      const preview = await command("evaluate", { script: 'document.body.style.background = "rgb(80, 124, 255)"; typeof window.fixture' });
      assert.equal(preview.result, "undefined");
    });
    let autoUpdated = false;
    for (let i = 0; i < 12; i++) {
      await delay(150);
      const rendered = await allowed.webContents.executeJavaScript('document.querySelector("#preview").complete && document.querySelector("#preview").src');
      if (rendered && rendered !== staticFrame) {
        autoUpdated = true;
        break;
      }
    }
    assert.equal(autoUpdated, true);
    await allowed.webContents.executeJavaScript("window.stopWatching()");
    await delay(250);
    const initialFrame = await allowed.webContents.executeJavaScript('document.querySelector("#preview").src');
    await assert.rejects(unrelated.webContents.executeJavaScript(`fixture.frame(${JSON.stringify(sessionId)})`), /does not own/);
    await assert.rejects(allowed.webContents.executeJavaScript('fixture.frame("another-session")'), /does not own/);
    await assert.rejects(allowed.webContents.executeJavaScript(`fixture.type(${JSON.stringify(sessionId)}, "x")`), /blocked/);

    const action = agent(async () => {
      await delay(200);
      return command("evaluate", { script: 'window.__kb28 = "same-tab"; const field = document.querySelector("#field"); field.focus(); field.setSelectionRange(6, 6); field.value' });
    });
    const transfer = allowed.webContents.executeJavaScript('document.querySelector("#take").click(); window.transfer');
    await action;
    await transfer;
    await assert.rejects(agent(() => assert.fail()), /Agent input rejected/);
    await allowed.webContents.executeJavaScript('document.querySelector("#preview").dispatchEvent(new KeyboardEvent("keydown", { key: "u" })); window.typed');
    const changedFrame = await allowed.webContents.executeJavaScript('document.querySelector("#preview").src');
    assert.notEqual(changedFrame, initialFrame);
    await verifyNoStream();

    await allowed.webContents.executeJavaScript('document.querySelector("#back").click(); window.transfer');
    await assert.rejects(allowed.webContents.executeJavaScript(`fixture.type(${JSON.stringify(sessionId)}, "x")`), /blocked/);
    const state = await agent(() => command("evaluate", { script: 'JSON.stringify([window.__kb28, document.querySelector("#field").value])' }));
    assert.deepEqual(JSON.parse(state.result), ["same-tab", "agent:u"]);
    await verifyNoStream();

    if (reason === "parent-eof") {
      await new Promise((resolve, reject) => { timeout = setTimeout(() => stop().then(resolve, reject), 50); });
    } else {
      console.log("KB28_HANDOFF_COMPLETE");
      let confirmed = false;
      for (let i = 0; i < 100; i++) {
        try {
          confirmed = (await readFile(stopMarker, "utf8")) === sessionId;
          if (confirmed) break;
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        await delay(100);
      }
      assert.ok(confirmed, "The Code turn must abort before the fixture closes the browser");
      await stop();
    }
    await assert.rejects(allowed.webContents.executeJavaScript(`fixture.frame(${JSON.stringify(sessionId)})`), /does not own/);
    await assert.rejects(readFile(screenshot), { code: "ENOENT" });
    for (const pid of listeners.chromeProcesses) {
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    console.log(JSON.stringify({
      reason, electron: process.versions.electron, liveFrame: true, autoUpdated, agentBrowserListeningPorts: listeners.daemonListeners, chromeListeningPorts: listeners.browserListeners, sameTab: true, changedFrame: true,
      ancillaryWindowRejected: true, wrongSessionRejected: true, wrongOwnerRejected: true,
      rawListenerDisabled: true, postStopFrameRejected: true, screenshotRemoved: true,
    }));
  } finally {
    clearTimeout(timeout);
    for (const name of ["frame", "take", "type", "hand-back"]) ipcMain.removeHandler("fixture:" + name);
    allowed.destroy();
    unrelated.destroy();
    try {
      await stop();
    } finally {
      if (child.exitCode === null) child.kill();
      page.close();
    }
  }
}

mkdtemp(join(tmpdir(), "kb28-electron-")).then(async (folder) => {
  userData = folder;
  app.setPath("userData", folder);
  await app.whenReady();
  await run("stop");
  await run("parent-eof");
  clearTimeout(limit);
  await rm(userData, { recursive: true, force: true }).catch((error) => console.warn("Could not remove Electron test profile", error.code));
  app.exit(0);
}).catch((error) => {
  console.error(error);
  clearTimeout(limit);
  app.exit(1);
});
