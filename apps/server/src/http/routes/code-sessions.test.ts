import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import {
  type GenerateChatInput,
  getProfileSoulDir,
  type ToolCall,
} from "@nakama/core";
import { createInMemoryDatabaseAdapter } from "@nakama/db";
import { AgentService } from "../../services/agent-service";
import { setupTestConfigDir } from "../../test-config-dir";
import { createMinimalHonoApp } from "../test-app-helpers";
import { loginUserSession, seedOrgAdmin } from "../test-session-helpers";

setupTestConfigDir("nakama-code-sessions-test-");

const BASE = "http://localhost:4310";

const ORG_ID = "org_code";

const PASSWORD = "password123";

const CODE_TOOLS = [
  "bash",
  "delete_file",
  "edit_file",
  "read_file",
  "search_files",
  "write_file",
];

const saved = {
  codeMode: process.env.NAKAMA_DESKTOP_CODE_MODE,
  desktop: process.env.NAKAMA_DESKTOP,
};

const folders: string[] = [];

function restore(key: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function tempRepo(): string {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "code-repo-")));
  folders.push(folder);

  const run = (...args: string[]) =>
    execFileSync("git", args, { cwd: folder, stdio: "ignore" });

  run("init", "-q");
  writeFileSync(path.join(folder, "f.txt"), "a\nb\n");
  run("add", ".");
  run("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");

  return folder;
}

async function createScenario({
  onModelTurn,
}: {
  onModelTurn?: (signal: AbortSignal) => Promise<void>;
} = {}) {
  const databaseAdapter = createInMemoryDatabaseAdapter();

  const agent = new AgentService(
    {
      defaultProviderId: "provider-test",
      providers: [
        {
          apiKey: "test-key",
          createdAt: new Date().toISOString(),
          id: "provider-test",
          label: "Test provider",
          type: "openai",
        },
      ],
    },
    null,
    databaseAdapter
  );

  const seenTools: string[][] = [];

  const answer = {
    assistantMessage: { content: "ok", role: "assistant", toolCalls: [] },
    content: "ok",
    toolCalls: [],
  };

  let pendingToolCall: ToolCall | null = null;

  const reply = async (input: GenerateChatInput) => {
    if (onModelTurn) {
      if (!input.signal) {
        throw new Error("The Code turn did not provide a cancellation signal");
      }

      await onModelTurn(input.signal);
    }

    seenTools.push((input.tools ?? []).map((tool) => tool.name).sort());

    const toolCall = pendingToolCall;

    pendingToolCall = null;

    if (!toolCall) {
      return answer;
    }

    return {
      assistantMessage: {
        content: "",
        role: "assistant",
        toolCalls: [toolCall],
      },
      content: "",
      toolCalls: [toolCall],
    };
  };

  Object.assign(agent, {
    _providerConfigured: true,
    createHarnessForProfile: () => ({
      provider: { generateChat: reply, name: "openai", streamChat: reply },
    }),
  });

  const { app } = createMinimalHonoApp({ agent, databaseAdapter });

  await seedOrgAdmin(databaseAdapter, {
    email: "owner@example.com",
    orgId: ORG_ID,
    password: PASSWORD,
    profileId: "profile_owner",
    userId: "user_owner",
  });

  // Code mode chats use the default profile.
  const profile = await databaseAdapter.getProfile("profile_owner");

  if (!profile) {
    throw new Error("seedOrgAdmin did not create the profile.");
  }

  await databaseAdapter.upsertProfile({ ...profile, isDefault: true });

  // A real profile has its folder; the file tools' guards read it.
  mkdirSync(getProfileSoulDir(ORG_ID, "profile_owner"), { recursive: true });

  const session = await loginUserSession(
    app,
    "owner@example.com",
    PASSWORD,
    ORG_ID
  );

  const call = (route: string, method = "GET", body?: Record<string, string>) =>
    app.fetch(
      new Request(`${BASE}${route}`, {
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: session.headers({
          "Content-Type": "application/json",
          "X-CSRF-Token": session.csrfToken,
        }),
        method,
      })
    );

  const addProject = async (folder: string) => {
    expect(
      (await call("/v1/code/projects", "POST", { path: folder })).status
    ).toBe(200);
  };

  const createCodeSession = async (folder: string) => {
    const response = await call("/v1/code/sessions", "POST", {
      projectPath: folder,
    });

    expect(response.status).toBe(201);

    // SAFETY: the route returns CreateSessionResponse.
    return ((await response.json()) as { sessionId: string }).sessionId;
  };

  const callToolNext = (toolCall: ToolCall) => {
    pendingToolCall = toolCall;
  };

  return {
    addProject,
    app,
    call,
    callToolNext,
    createCodeSession,
    databaseAdapter,
    seenTools,
  };
}

beforeEach(() => {
  process.env.NAKAMA_DESKTOP = "1";
  process.env.NAKAMA_DESKTOP_CODE_MODE = "1";
});

afterEach(() => {
  restore("NAKAMA_DESKTOP", saved.desktop);
  restore("NAKAMA_DESKTOP_CODE_MODE", saved.codeMode);

  for (const folder of folders.splice(0)) {
    rmSync(folder, { force: true, recursive: true });
  }
});

describe("code sessions", () => {
  test("is not served outside desktop Code mode", async () => {
    const { call } = await createScenario();
    process.env.NAKAMA_DESKTOP_CODE_MODE = "0";

    const response = await call("/v1/code/sessions", "POST", {
      projectPath: tmpdir(),
    });

    expect(response.status).toBe(404);
  });

  test("starts a chat only in a saved project", async () => {
    const { addProject, call, createCodeSession } = await createScenario();
    const folder = tempRepo();

    const unsaved = await call("/v1/code/sessions", "POST", {
      projectPath: folder,
    });

    expect(unsaved.status).toBe(400);

    await addProject(folder);
    expect(await createCodeSession(folder)).toBeString();
  });

  test("the sessions route refuses the code channel", async () => {
    const { call } = await createScenario();

    const response = await call("/v1/sessions", "POST", {
      channel: "code",
      profileId: "profile_owner",
    });

    expect(response.status).toBe(400);
  });

  test("a code chat sends from the browser and gets the coding tools", async () => {
    const { addProject, call, createCodeSession, seenTools } =
      await createScenario();

    const folder = tempRepo();
    await addProject(folder);
    const sessionId = await createCodeSession(folder);

    const response = await call(`/v1/sessions/${sessionId}/messages`, "POST", {
      message: "hello",
    });

    expect(response.status).toBe(200);
    expect(
      seenTools.at(-1)?.filter((name) => CODE_TOOLS.includes(name))
    ).toEqual(CODE_TOOLS);
  });

  test("a web chat keeps its profile tools", async () => {
    const { call, seenTools } = await createScenario();

    const created = await call("/v1/sessions", "POST", {
      channel: "web",
      profileId: "profile_owner",
    });

    // SAFETY: the route returns CreateSessionResponse.
    const { sessionId } = (await created.json()) as { sessionId: string };

    await call(`/v1/sessions/${sessionId}/messages`, "POST", {
      message: "hello",
    });

    expect(seenTools.at(-1)).not.toContain("bash");
  });

  test("lists only the code chats of one project", async () => {
    const { addProject, call, createCodeSession } = await createScenario();
    const first = tempRepo();
    const second = tempRepo();
    await addProject(first);
    await addProject(second);
    const mine = await createCodeSession(first);
    const other = await createCodeSession(second);

    // The list leaves out chats with no messages.
    for (const id of [mine, other]) {
      await call(`/v1/sessions/${id}/messages`, "POST", { message: "hi" });
    }

    const response = await call(
      `/v1/code/sessions?projectPath=${encodeURIComponent(first)}`
    );

    // SAFETY: the route returns ListSessionsResponse.
    const body = (await response.json()) as { sessions: { id: string }[] };

    expect(response.status).toBe(200);
    expect(body.sessions.map((session) => session.id)).toEqual([mine]);
  });

  test("reports changed and new files, and a file's diff", async () => {
    const { addProject, call, createCodeSession } = await createScenario();
    const folder = tempRepo();
    await addProject(folder);
    const sessionId = await createCodeSession(folder);
    writeFileSync(path.join(folder, "f.txt"), "a\nc\nd\n");
    writeFileSync(path.join(folder, "new.txt"), "hi\n");

    const changes = await call(`/v1/code/sessions/${sessionId}/changes`);

    expect(changes.status).toBe(200);
    expect(await changes.json()).toMatchObject({
      added: 2,
      files: [
        { added: 2, path: "f.txt", removed: 1, untracked: false },
        { added: null, path: "new.txt", removed: null, untracked: true },
      ],
      removed: 1,
    });

    const diff = await call(
      `/v1/code/sessions/${sessionId}/changes/diff?path=f.txt`
    );

    expect(diff.status).toBe(200);
    // SAFETY: the route returns CodeSessionDiffResponse.
    expect(((await diff.json()) as { diff: string }).diff).toContain("+c");
  });

  test("refuses a diff path outside the project", async () => {
    const { addProject, call, createCodeSession } = await createScenario();
    const folder = tempRepo();
    await addProject(folder);
    const sessionId = await createCodeSession(folder);

    const response = await call(
      `/v1/code/sessions/${sessionId}/changes/diff?path=${encodeURIComponent("../secret")}`
    );

    expect(response.status).toBe(400);
  });
  test("a code chat's file tools write in the project folder", async () => {
    const { addProject, call, callToolNext, createCodeSession } =
      await createScenario();

    const folder = tempRepo();

    await addProject(folder);

    const sessionId = await createCodeSession(folder);

    callToolNext({
      arguments: { content: "hi\n", path: "hello.txt" },
      id: "call-1",
      name: "write_file",
    });

    const response = await call(`/v1/sessions/${sessionId}/messages`, "POST", {
      message: "write hello.txt",
    });

    expect(response.status).toBe(200);
    expect(readFileSync(path.join(folder, "hello.txt"), "utf8")).toBe("hi\n");
  });
  test("only an org admin starts a code chat", async () => {
    const { addProject, app, databaseAdapter } = await createScenario();

    const folder = tempRepo();

    await addProject(folder);

    await seedOrgAdmin(databaseAdapter, {
      email: "member@example.com",
      orgId: ORG_ID,
      password: PASSWORD,
      role: "member",
      userId: "user_member",
    });

    const member = await loginUserSession(
      app,
      "member@example.com",
      PASSWORD,
      ORG_ID
    );

    const response = await app.fetch(
      new Request(`${BASE}/v1/code/sessions`, {
        body: JSON.stringify({ projectPath: folder }),
        headers: member.headers({
          "Content-Type": "application/json",
          "X-CSRF-Token": member.csrfToken,
        }),
        method: "POST",
      })
    );

    expect(response.status).toBe(403);
  });
  test("a removed or deleted project stops its chats", async () => {
    const { addProject, call, createCodeSession } = await createScenario();

    const removed = tempRepo();

    const deleted = tempRepo();

    await addProject(removed);
    await addProject(deleted);

    const removedChat = await createCodeSession(removed);

    const deletedChat = await createCodeSession(deleted);

    await call(
      `/v1/code/projects?path=${encodeURIComponent(removed)}`,
      "DELETE"
    );
    rmSync(deleted, { force: true, recursive: true });

    for (const sessionId of [removedChat, deletedChat]) {
      const response = await call(
        `/v1/sessions/${sessionId}/messages`,
        "POST",
        {
          message: "hello",
        }
      );

      expect(response.status).toBe(409);
    }
  });
  test("changes stay inside a subfolder project and keep odd file names", async () => {
    const { addProject, call, createCodeSession } = await createScenario();

    const repo = tempRepo();

    const project = path.join(repo, "app");

    mkdirSync(project);
    writeFileSync(path.join(project, "x.txt"), "x\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "app"],
      { cwd: repo }
    );

    // A change outside the project must not show up.
    writeFileSync(path.join(repo, "f.txt"), "outside\n");
    writeFileSync(path.join(project, "x.txt"), "y\n");
    writeFileSync(path.join(project, "café.txt"), "c\n");

    await addProject(project);

    const sessionId = await createCodeSession(project);

    const changes = await call(`/v1/code/sessions/${sessionId}/changes`);

    // SAFETY: the route returns CodeSessionChangesResponse.
    const body = (await changes.json()) as {
      files: { path: string; untracked: boolean }[];
    };

    expect(body.files).toEqual([
      expect.objectContaining({ path: "x.txt", untracked: false }),
      expect.objectContaining({ path: "café.txt", untracked: true }),
    ]);

    for (const file of ["x.txt", "café.txt"]) {
      const diff = await call(
        `/v1/code/sessions/${sessionId}/changes/diff?path=${encodeURIComponent(file)}`
      );

      // SAFETY: the route returns CodeSessionDiffResponse.
      expect(((await diff.json()) as { diff: string }).diff).not.toBe("");
    }
  });
});

const electron = process.env.KB28_ELECTRON;

test.skipIf(!electron)(
  "a real Code turn owns a private Electron preview and Stop closes it",
  async () => {
    if (!electron) {
      throw new Error("Set KB28_ELECTRON to run the integration test");
    }

    const enteredModel = Promise.withResolvers<void>();
    const modelAborted = Promise.withResolvers<void>();

    const scenario = await createScenario({
      onModelTurn(signal) {
        enteredModel.resolve();

        return new Promise((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              modelAborted.resolve();
              reject(signal.reason);
            },
            { once: true }
          );
        });
      },
    });

    const folder = tempRepo();
    await scenario.addProject(folder);
    const sessionId = await scenario.createCodeSession(folder);
    const turnRoute = `/v1/sessions/${sessionId}`;

    const turn = await scenario.call(
      `${turnRoute}/messages?stream=true`,
      "POST",
      {
        message: "Review the local preview",
      }
    );

    expect(turn.status).toBe(200);
    const stream = turn.text();
    await enteredModel.promise;

    const isActive = async () => {
      const response = await scenario.call(`${turnRoute}/status`);

      expect(response.status).toBe(200);

      // SAFETY: the session status route returns SessionStatusResponse.
      return ((await response.json()) as { active: boolean }).active;
    };

    expect(await isActive()).toBe(true);

    const fixture = path.resolve(
      import.meta.dir,
      "../../../../desktop/tests/fixtures/code-browser-pipes/test.cjs"
    );

    const stopMarker = path.join(folder, ".test-turn-aborted");

    const child = spawn(electron, [fixture], {
      env: {
        ...process.env,
        KB28_CODE_SESSION_ID: sessionId,
        KB28_CODE_STOP_MARKER: stopMarker,
      },
      stdio: ["ignore", "pipe", "inherit"],
    });

    const lines = createInterface({ input: child.stdout });
    const handoff = Promise.withResolvers<void>();
    lines.on("line", (line) => {
      console.log(line);

      if (line === "KB28_HANDOFF_COMPLETE") {
        handoff.resolve();
      }
    });

    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });

    try {
      await Promise.race([
        handoff.promise,
        exited.then((code) => {
          throw new Error(`Electron exited before handoff (${code})`);
        }),
      ]);
      expect(await isActive()).toBe(true);
      expect((await scenario.call(`${turnRoute}/stop`, "POST")).status).toBe(
        204
      );
      await modelAborted.promise;
      await stream;
      expect(await isActive()).toBe(false);
      writeFileSync(stopMarker, sessionId);
      expect(await exited).toBe(0);
    } finally {
      await scenario.call(`${turnRoute}/stop`, "POST");
      lines.close();

      if (child.exitCode === null) {
        child.kill();
      }
    }
  },
  110_000
);
