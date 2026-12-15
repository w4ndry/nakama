import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, session } from "electron";
import { signWindowInToThisComputer } from "../../../first-run.mjs";
import { createWindow, startLocalServer } from "../../../main.mjs";

async function run() {
  const root = await mkdtemp(join(tmpdir(), "kb28-packaged-"));

  app.setPath("userData", root);

  app.on("window-all-closed", () => {});

  const deadline = setTimeout(() => app.exit(1), 100_000);

  const runtime = join(process.resourcesPath, "runtime");

  async function listen(handler) {
    const server = createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    return { server, url: `http://127.0.0.1:${server.address().port}` };
  }

  async function waitFor(check, timeoutMs = 24_000) {
    const until = Date.now() + timeoutMs;

    while (Date.now() < until) {
      const result = await check();

      if (result) {
        return result;
      }

      await delay(200);
    }

    throw new Error("Timed out waiting for the packaged Code panel.");
  }

  function toolEvent(response, index) {
    const chunk = (delta, finish_reason = null) => {
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta, finish_reason, index: 0 }],
          created: 1,
          id: "fixture-tool-chat",
          model: "kb28-fixture",
          object: "chat.completion.chunk",
        })}\n\n`
      );
    };

    response.setHeader("content-type", "text/event-stream");
    chunk({ role: "assistant" });
    chunk({
      tool_calls: [
        {
          index: 0,
          id: `call_${index}`,
          type: "function",
          function: {
            name: "code_browser",
            arguments: '{"action":"snapshot"}',
          },
        },
      ],
    });
    chunk({}, "tool_calls");
    response.end("data: [DONE]\n\n");
  }

  let requests = 0;

  let snapshot;

  let firstSnapshot;

  let finalSnapshot;

  let blockedResult;

  const toolResponses = new Map();

  const model = await listen(async (request, response) => {
    try {
      if (request.method === "GET") {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({ data: [{ id: "kb28-fixture", object: "model" }] })
        );

        return;
      }

      let body = "";

      for await (const chunk of request) {
        body += chunk;
      }

      const input = JSON.parse(body);
      const index = ++requests;
      assert.ok(
        input.tools?.some((tool) => tool.function.name === "code_browser")
      );
      snapshot = input.messages
        .filter((item) => item.role === "tool")
        .at(-1)?.content;

      if (index === 2) {
        firstSnapshot = snapshot;
      }

      if (index === 3) {
        blockedResult = snapshot;
      }

      if (index === 4) {
        finalSnapshot = snapshot;
      }

      toolResponses.set(index, () => toolEvent(response, index));
    } catch (error) {
      console.error(error);
      response.writeHead(500).end();
    }
  });

  let forbiddenRequests = 0;

  const forbidden = await listen((_request, response) => {
    forbiddenRequests++;
    response.end("Other local service");
  });

  let visits = 0;

  const preview = await listen((request, response) => {
    if (request.url !== "/") {
      response.writeHead(404).end();

      return;
    }

    visits++;
    response.setHeader("content-type", "text/html");
    response.end(`<!doctype html><body style="margin:0">
    <input id="entry" type="text" aria-label="Same tab field" value="agent:" style="height:48px;width:300px">
    <strong id="state">agent:</strong><output id="blocked">Checking origin</output>
    <script>
      const entry = document.getElementById("entry");
      entry.addEventListener("click", () => entry.setSelectionRange(entry.value.length, entry.value.length));
      entry.addEventListener("input", () => document.getElementById("state").textContent = entry.value);
      fetch(${JSON.stringify(forbidden.url)}, {mode:"no-cors"}).then(
        () => document.querySelector("#blocked").textContent = "Origin reached",
        () => document.querySelector("#blocked").textContent = "Other origin blocked"
      );
    </script>`);
  });

  let local;

  let window;

  try {
    await app.whenReady();
    assert.equal(app.isPackaged, true);
    const dataDir = join(root, "data");

    const osVariables = new Set([
      "APPDATA",
      "COMSPEC",
      "HOME",
      "LOCALAPPDATA",
      "LOGNAME",
      "PATH",
      "PATHEXT",
      "PROGRAMDATA",
      "PROGRAMFILES",
      "PROGRAMFILES(X86)",
      "SYSTEMDRIVE",
      "SYSTEMROOT",
      "TEMP",
      "TMP",
      "TMPDIR",
      "USER",
      "USERNAME",
      "USERPROFILE",
      "WINDIR",
    ]);

    const environment = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        osVariables.has(key.toUpperCase())
      )
    );

    local = await startLocalServer(runtime, dataDir, {
      environment: { ...environment, HOME: await realpath(root) },
      loadSecretsKey: () => randomBytes(32).toString("base64"),
    });
    await signWindowInToThisComputer({
      dataDir,
      serverUrl: local.url,
      session: session.defaultSession,
    });
    const jar = await session.defaultSession.cookies.get({ url: local.url });
    const cookie = jar.map(({ name, value }) => `${name}=${value}`).join("; ");
    const csrf = jar.find(({ name }) => name === "nakama_csrf").value;

    async function post(path, body) {
      const response = await fetch(local.url + path, {
        body: JSON.stringify(body),
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: local.url,
          "X-CSRF-Token": csrf,
        },
        method: "POST",
      });

      const result = await response.json();
      assert.ok(
        response.ok,
        `${path} ${response.status}: ${JSON.stringify(result)}`
      );

      return result;
    }

    const { provider } = await post("/v1/providers", {
      baseUrl: model.url + "/v1",
      customModels: [
        { default: true, id: "kb28-fixture", name: "KB28 fixture" },
      ],
      label: "Local test model",
      type: "openai_compatible",
      wireApi: "chat",
    });

    await post(`/v1/providers/${provider.id}/default`, {});

    const project = join(root, "project");
    await mkdir(project);
    execFileSync("git", ["init", "-q", project]);
    await writeFile(join(project, "README.md"), "KB-28 packaged smoke");
    const saved = await post("/v1/code/projects", { path: project });
    assert.equal(saved.project.path, "~/project");
    assert.ok(local.codeBrowser);
    window = await createWindow(local.url + "/chat", {
      codeBrowser: local.codeBrowser,
      show: false,
    });
    const page = (script) => window.webContents.executeJavaScript(script);

    const text = (label) =>
      `[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === ${JSON.stringify(label)})`;

    const click = (label) => page(`${text(label)}.click()`);

    const picture = () =>
      page("document.querySelector(\"img[alt='Live project preview']\")?.src");

    await waitFor(() =>
      page(
        'document.querySelector("textarea[aria-label=Task]")?.placeholder.includes("project")'
      )
    );
    await page(`(() => {
    const input = document.querySelector("input[placeholder='http://127.0.0.1:3000']");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(preview.url)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
    await page(`(() => {
      const task = document.querySelector("textarea[aria-label='Task']");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(task, "Review the local preview");
      task.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await page(
      "document.querySelector(\"button[aria-label='Start session']\").click()"
    );
    await waitFor(picture, 45_000);
    assert.match(await page("location.pathname"), /^\/chat\//);
    await waitFor(() => toolResponses.has(1));
    toolResponses.get(1)();
    await waitFor(() => firstSnapshot);
    assert.match(firstSnapshot, /Same tab field/);
    assert.match(firstSnapshot, /Other origin blocked/);
    assert.equal(forbiddenRequests, 0);

    await click("Take control");
    await waitFor(() => page(`Boolean(${text("Hand back to agent")})`));
    toolResponses.get(2)();
    await waitFor(() => blockedResult);
    assert.match(blockedResult, /manual control/);
    const before = await picture();
    await page(`(() => {
    const button = document.querySelector("button[aria-label='Project preview']");
    const image = button.querySelector("img");
    const rect = image.getBoundingClientRect();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1,
      clientX: rect.left + 135 * rect.width / image.naturalWidth,
      clientY: rect.top + 20 * rect.height / image.naturalHeight }));
  })()`);
    await delay(600);
    await page(`document.querySelector("button[aria-label='Project preview']")
    .dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "u" }))`);
    await waitFor(async () => (await picture()) !== before);

    await click("Hand back to agent");
    await waitFor(() => page(`Boolean(${text("Take control")})`));
    toolResponses.get(3)();
    await waitFor(() => finalSnapshot);
    assert.match(finalSnapshot, /agent:u/);
    assert.equal(visits, 1);
    await page(
      "document.querySelector(\"button[aria-label='Stop response']\").click()"
    );
    await waitFor(async () => !(await picture()));
    assert.equal(forbiddenRequests, 0);
    console.log(
      `PACKAGED_PASS ${process.platform} ${process.arch} live frame, same-tab manual handoff, agent ownership, origin isolation, and Stop`
    );
  } catch (error) {
    console.error(error);

    if (window && !window.isDestroyed()) {
      console.error(
        await window.webContents.executeJavaScript("document.body.innerText")
      );
    }

    if (local) {
      console.error(
        (await readFile(join(root, "data", "server.log"), "utf8")).slice(-4500)
      );
    }

    process.exitCode = 1;
  } finally {
    window?.destroy();

    for (const { server } of [model, forbidden, preview]) {
      server.closeAllConnections();
      server.close();
    }

    await local?.stop();
    clearTimeout(deadline);
    app.exit(process.exitCode ?? 0);
  }
}

void run().catch((error) => {
  console.error(error);
  app.exit(1);
});
