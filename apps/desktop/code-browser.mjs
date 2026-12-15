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
