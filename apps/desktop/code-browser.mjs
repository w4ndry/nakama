import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { session, WebContentsView } from "electron";

const MAX_LIFETIME_MS = 10 * 60 * 1000;

/**
 * Main-process browser for one Code session. Only the trusted runner selects
 * the preview URL and supplies agent actions. The renderer gets no guest handle.
 */
export async function createCodeBrowser(
  window,
  { url, bounds, lifetimeMs = MAX_LIFETIME_MS }
) {
  const preview = new URL(url);

  if (
    !(
      ["http:", "https:"].includes(preview.protocol) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(preview.hostname)
    ) ||
    preview.username ||
    preview.password ||
    preview.origin === new URL(window.webContents.getURL()).origin
  ) {
    throw new Error("Select a loopback project preview.");
  }

  if (
    !Number.isInteger(lifetimeMs) ||
    lifetimeMs <= 0 ||
    lifetimeMs > MAX_LIFETIME_MS
  ) {
    throw new RangeError("Invalid Code browser lifetime.");
  }

  const partition = session.fromPartition(`code-browser-${randomUUID()}`, {
    cache: false,
  });

  partition.setPermissionCheckHandler(() => false);
  partition.setPermissionRequestHandler((_contents, _permission, respond) =>
    respond(false)
  );
  partition.on("will-download", (event) => event.preventDefault());

  const socket = new URL(preview.origin);
  socket.protocol = preview.protocol === "https:" ? "wss:" : "ws:";
  partition.webRequest.onBeforeRequest((request, respond) => {
    const target = new URL(request.url);
    respond({
      cancel:
        target.origin !== preview.origin &&
        !(
          request.resourceType === "webSocket" &&
          target.origin === socket.origin
        ),
    });
  });

  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      session: partition,
    },
  });

  const contents = view.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));

  const guardNavigation = (details) => {
    if (new URL(details.url).origin !== preview.origin) {
      details.preventDefault();
    }
  };

  contents.on("will-frame-navigate", guardNavigation);
  contents.on("will-redirect", guardNavigation);

  // Keep the page visible while the agent works, but accept native input only
  // during manual control. The trusted runner uses its own command path.
  let owner = "agent";

  const guardInput = (event) => {
    if (owner !== "user") {
      event.preventDefault();
    }
  };

  contents.on("before-input-event", guardInput);
  contents.on("before-mouse-event", guardInput);
  let pendingAction;
  let closing;
  const deadline = setTimeout(onClose, lifetimeMs);

  function close() {
    if (closing) {
      return closing;
    }

    owner = "closed";
    clearTimeout(deadline);
    window.off("closed", onClose);

    closing = Promise.resolve().then(async () => {
      if (!window.isDestroyed()) {
        window.contentView.removeChildView(view);
      }

      if (!contents.isDestroyed()) {
        contents.close({ waitForBeforeUnload: false });
      }

      await partition.clearStorageData();
    });

    return closing;
  }

  function onClose() {
    close().catch((error) =>
      console.error("Code browser cleanup failed", error)
    );
  }

  window.once("closed", onClose);
  contents.once("destroyed", onClose);
  contents.once("render-process-gone", onClose);

  try {
    view.setBounds(bounds);
    window.contentView.addChildView(view);
    await contents.loadURL(preview.href);

    if (closing) {
      throw new Error("The Code browser closed while opening the preview.");
    }
  } catch (error) {
    await close();
    throw error;
  }

  return {
    captureFrame() {
      return contents.capturePage(undefined, { stayHidden: true });
    },
    close,
    setBounds(bounds) {
      view.setBounds(bounds);
    },
    async runAgentAction(action) {
      if (owner !== "agent" || pendingAction) {
        throw new Error("The agent cannot act on this browser now.");
      }

      const result = Promise.resolve().then(() => {
        if (owner === "closed") {
          throw new Error("The Code browser is closed.");
        }

        return action(contents);
      });

      // Takeover waits for the action to settle. Its caller receives its error.
      pendingAction = result;

      try {
        return await result;
      } finally {
        pendingAction = undefined;
      }
    },
    async takeControl() {
      if (owner !== "agent") {
        throw new Error("The browser is unavailable for takeover.");
      }

      owner = "transferring";

      if (pendingAction) {
        await Promise.allSettled([pendingAction]);
      }

      if (owner !== "transferring") {
        throw new Error("The browser closed during takeover.");
      }

      owner = "user";
      contents.focus();
    },
    handBack() {
      if (owner !== "user") {
        throw new Error("The user does not control this browser.");
      }

      owner = "agent";
      window.webContents.focus();
    },
  };
}

// One live browser per local Code window. Chrome and agent-browser use pipes.
export function installCodeBrowserPanel(window, child, origin, executable) {
  let browser;

  const dispose = async () => {
    const closing = browser;
    browser = undefined;
    await closing?.close();
  };

  window.on("closed", () => void dispose().catch(console.error));
  window.webContents.on(
    "render-process-gone",
    () => void dispose().catch(console.error)
  );
  window.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      void dispose().catch(console.error);
    }
  });
  child.once("exit", () => void dispose().catch(console.error));

  function click(target, x, y) {
    if (
      ![x, y].every(
        (value) => Number.isFinite(value) && value >= 0 && value <= 4096
      )
    ) {
      throw new Error("Select a point in the browser.");
    }

    return target.run(async (command) => {
      for (const eventType of ["mousePressed", "mouseReleased"]) {
        await command("mouse", {
          button: "left",
          clickCount: 1,
          eventType,
          x,
          y,
        });
      }
    });
  }

  function type(target, text) {
    if (
      Object.prototype.toString.call(text) !== "[object String]" ||
      !text ||
      text.length > 1024
    ) {
      throw new Error("Enter up to 1024 characters.");
    }

    return target.run((command) => command("inserttext", { text }));
  }

  const onAgentRequest = async (message) => {
    if (message?.type !== "code-browser-command") {
      return;
    }

    const reply = { id: message.id, type: "code-browser-result" };

    try {
      const target = browser;

      if (
        !target ||
        target.id !== message.sessionId ||
        target.owner !== "agent"
      ) {
        throw new Error("The browser is unavailable or under manual control.");
      }

      switch (message.action) {
        case "snapshot": {
          const data = await target.run((command) => command("snapshot"));

          reply.result = String(data.snapshot ?? "").slice(0, 16_000);
          break;
        }

        case "click":
          await click(target, message.x, message.y);
          reply.result = "Clicked";
          break;
        case "type":
          await type(target, message.text);
          reply.result = "Text entered";
          break;
        default:
          throw new Error("Unknown browser action.");
      }
    } catch (error) {
      reply.error = error.message;
    }

    if (child.connected) {
      child.send(reply, (error) => {
        if (error && child.connected) {
          console.error(error);
        }
      });
    }
  };

  child.on("message", onAgentRequest);
  window.on("closed", () => child.off("message", onAgentRequest));

  window.webContents.ipc.handle(
    "nakama:code-browser",
    async (event, action, id, value) => {
      if (
        event.senderFrame !== window.webContents.mainFrame ||
        new URL(event.senderFrame.url).origin !== origin ||
        Object.prototype.toString.call(id) !== "[object String]" ||
        !/^[a-zA-Z0-9_-]{1,100}$/.test(id)
      ) {
        throw new Error("The Code session does not own this browser.");
      }

      if (action === "open") {
        if (
          browser ||
          Object.prototype.toString.call(value) !== "[object String]" ||
          value.length > 2048
        ) {
          throw new Error("Close the current browser before opening another.");
        }

        const url = new URL(value);

        if (
          url.protocol !== "http:" ||
          url.hostname !== "127.0.0.1" ||
          !url.port ||
          url.port === new URL(origin).port ||
          url.username ||
          url.password
        ) {
          throw new Error(
            "Enter an HTTP preview URL on 127.0.0.1 with a port."
          );
        }

        const opening = startPrivateBrowser(executable, url, id);
        browser = opening;

        try {
          await opening.run((command) =>
            command("navigate", { url: url.href })
          );
        } catch (error) {
          if (browser === opening) {
            await dispose();
          }

          throw error;
        }

        return;
      }

      const target = browser;

      if (!target || target.id !== id) {
        if (action === "close") {
          return;
        }

        throw new Error("The Code session does not own this browser.");
      }

      switch (action) {
        case "close":
          return dispose();
        case "frame":
          return target.frame();
        case "take":
          return target.transfer("agent", "user");
        case "hand-back":
          return target.transfer("user", "agent");
        case "input":
          if (target.owner !== "user") {
            throw new Error("Take control before using the browser.");
          }

          return Object.prototype.toString.call(value) === "[object String]"
            ? type(target, value)
            : click(target, value?.x, value?.y);
        default:
          throw new Error("Unknown browser panel action.");
      }
    }
  );
}

const PACKAGED_BROWSER_LIFETIME = 10 * 60 * 1000;

const MAX_REPLY_BYTES = 2 * 1024 * 1024;

function startPrivateBrowser(executable, url, id) {
  const directory = mkdtempSync(join(tmpdir(), "nakama-code-browser-"));
  const screenshot = join(directory, "frame.jpg");

  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("AGENT_BROWSER_")
    )
  );

  const child = spawn(executable, ["private-stdio"], {
    cwd: directory,
    env: {
      ...env,
      AGENT_BROWSER_ARGS:
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp,--host-resolver-rules=MAP blocked.invalid ~NOTFOUND",
      AGENT_BROWSER_NO_WEBMCP: "1",
      AGENT_BROWSER_PROXY: "http://blocked.invalid:80",
      AGENT_BROWSER_PROXY_BYPASS: `<-loopback>;${url.host}`,
      AGENT_BROWSER_SOCKET_DIR: directory,
    },
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });

  let sequence = 0;
  let pending;
  let buffer = "";
  let active;
  let capturing;
  let stopping;
  let closing;
  let owner = "agent";
  const exited = new Promise((resolve) => child.once("close", resolve));

  const lifetime = setTimeout(
    () => void close().catch(console.error),
    PACKAGED_BROWSER_LIFETIME
  );

  lifetime.unref();

  const rejectPending = (error) => pending?.reject(error);
  child.on("error", rejectPending);
  child.stdin.on("error", rejectPending);
  child.once("close", () =>
    rejectPending(new Error("The private browser stopped."))
  );
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;

    if (Buffer.byteLength(buffer) > MAX_REPLY_BYTES) {
      buffer = "";
      rejectPending(new Error("The browser response was too large."));

      return;
    }

    const end = buffer.indexOf("\n");

    if (end < 0) {
      return;
    }

    try {
      const response = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);

      if (!pending || response.id !== pending.id) {
        throw new Error("Unexpected browser response.");
      }

      if (response.success) {
        pending.resolve(response.data);
      } else {
        pending.reject(new Error("The browser command failed."));
      }
    } catch (error) {
      rejectPending(error);
    }
  });

  async function command(action, fields = {}) {
    const requestId = String(++sequence);

    const timeout = setTimeout(() => {
      rejectPending(new Error("The browser did not respond in time."));
      void close().catch(console.error);
    }, 12_000);

    try {
      return await new Promise((resolve, reject) => {
        pending = { id: requestId, reject, resolve };
        child.stdin.write(
          JSON.stringify({ ...fields, action, id: requestId }) + "\n"
        );
      });
    } finally {
      clearTimeout(timeout);
      pending = undefined;
    }
  }

  function run(action) {
    if (closing || stopping || active) {
      throw new Error("The browser is busy or closed.");
    }

    const current = Promise.resolve(capturing)
      .catch(console.error)
      .then(() => {
        if (closing || stopping) {
          throw new Error("The browser is closed.");
        }

        return action(command);
      });

    active = current;

    return current.finally(() => {
      active = undefined;
    });
  }

  function frame() {
    if (closing || stopping || active) {
      return null;
    }

    if (capturing) {
      return capturing;
    }

    capturing = (async () => {
      await command("screenshot", {
        format: "jpeg",
        path: screenshot,
        quality: 65,
      });

      if ((await stat(screenshot)).size > MAX_REPLY_BYTES) {
        throw new Error("The browser frame is too large.");
      }

      return `data:image/jpeg;base64,${(await readFile(screenshot)).toString("base64")}`;
    })().finally(() => {
      capturing = undefined;
    });

    return capturing;
  }

  async function transfer(from, to) {
    if (owner !== from || closing || stopping) {
      throw new Error("The browser control changed.");
    }

    owner = "transferring";
    await Promise.allSettled([active, capturing]);

    if (closing || stopping) {
      throw new Error("The browser is closed.");
    }

    owner = to;
  }

  function close() {
    if (closing) {
      return closing;
    }

    stopping = true;
    owner = "closed";
    clearTimeout(lifetime);
    closing = (async () => {
      const kill = setTimeout(() => child.kill(), 3500);

      try {
        await Promise.allSettled([active, capturing]);
        child.stdin.end();
        await exited;
      } finally {
        clearTimeout(kill);
        await rm(directory, {
          force: true,
          recursive: true,
          maxRetries: 4,
          retryDelay: 150,
        });
      }
    })();

    return closing;
  }

  return {
    close,
    frame,
    id,
    get owner() {
      return owner;
    },
    run,
    transfer,
  };
}
