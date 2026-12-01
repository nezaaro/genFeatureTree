const fs = require("node:fs/promises");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "src");
const PROJECT_FILE = path.join(ROOT, "default.project.json");
const SOURCEMAP_FILE = path.join(ROOT, "sourcemap.json");

const PROJECT_NAME = "genfeaturetree";
const SERVER = "ServerScriptService";
const SHARED = "ReplicatedStorage";

const IGNORED_ROOT_DIRS = new Set(["startup"]);
const NON_SERVER_NAMES = ["servertime"];
const SUFFIXED_NAMES = new Set(["server", "client", "utils", "types"]);

const pascal = (s) => s.toLowerCase() === "ui" ? "UI" : s.charAt(0).toUpperCase() + s.slice(1);
const findKey = (obj, name) => Object.keys(obj).find((k) => k.toLowerCase() === name.toLowerCase());
const mountKey = (target, folder) => [target, ...folder].join("/").toLowerCase();

function describe(parts) {
  const filename = parts.at(-1).slice(0, -".luau".length);
  const lower = filename.toLowerCase();
  const folder = parts.slice(0, -1).map(pascal);
  const parent = folder.at(-1) ?? "";

  const isInit = lower === "init" || lower.startsWith("init.");
  const isServer =
    lower.includes("server") &&
    !NON_SERVER_NAMES.some((n) => lower.includes(n));

  let name = filename;
  let runContext;

  if (isInit) {
    name = parent || PROJECT_NAME;
    if (lower.endsWith(".server")) runContext = "Server";
    else if (lower.endsWith(".client")) runContext = "Client";
  } else if (SUFFIXED_NAMES.has(lower)) {
    name = parent + pascal(filename);
  }

  return {
    relative: parts.join("/"),
    isInit,
    folder,
    name,
    runContext,
    target: isServer ? SERVER : SHARED,
    file: ["src", ...(isInit ? parts.slice(0, -1) : parts)].join("/"),
  };
}

async function scan() {
  const entries = await fs.readdir(SRC, { recursive: true });

  return entries
    .map((entry) => entry.split(path.sep))
    .filter(
      (parts) =>
        parts.at(-1).endsWith(".luau") &&
        !(parts.length > 1 && IGNORED_ROOT_DIRS.has(parts[0]))
    )
    .map(describe)
    .sort((a, b) => a.relative.localeCompare(b.relative));
}

function createProject() {
  return {
    emitLegacyScripts: false,
    name: PROJECT_NAME,
    tree: {
      $className: "DataModel",
      ReplicatedStorage: {
        Source: {
          $className: "Folder",
          Features: { $className: "Folder" },
          Core: { $className: "Folder" },
          Game: { $className: "Folder" },
          Client: { $path: "src/startup/Client.client.luau" },
        },
        Packages: { $path: "Packages" },
      },
      ServerScriptService: {
        Features: { $className: "Folder" },
        Server: { $path: "src/startup/Server.server.luau" },
        Packages: { $path: "ServerPackages" },
      },
    },
  };
}

function insert(root, folders, name, entry, source) {
  let node = root;

  for (const part of folders) {
    let key = findKey(node, part);
    if (!key) {
      key = part;
      node[key] = { $className: "Folder" };
    }
    node = node[key];
  }

  const existing = findKey(node, name);
  if (existing) {
    throw new Error(
      `Project-tree name collision: "${name}"\n` +
        `  at ${source}\n` +
        `  conflicts with "${existing}"`
    );
  }

  node[name] = entry;
}

function buildProject(files) {
  const project = createProject();
  const roots = {
    [SHARED]: project.tree.ReplicatedStorage.Source,
    [SERVER]: project.tree.ServerScriptService,
  };

  const inits = files.filter((f) => f.isInit);
  const mounted = new Map();

  for (const f of inits) {
    const key = mountKey(f.target, f.folder);
    const previous = mounted.get(key);
    if (previous) {
      throw new Error(
        `Multiple init scripts mount the same folder:\n` +
          `  ${previous.relative}\n` +
          `  ${f.relative}`
      );
    }
    mounted.set(key, f);
  }

  const isMounted = (f) => {
    for (let i = f.folder.length; i >= 0; i--) {
      if (mounted.has(mountKey(f.target, f.folder.slice(0, i)))) return true;
    }
    return false;
  };

  const ordered = [
    ...inits,
    ...files.filter((f) => !f.isInit && !isMounted(f)),
  ];

  for (const f of ordered) {
    const entry = { $path: f.file };
    if (f.runContext) entry.$properties = { RunContext: f.runContext };

    insert(
      roots[f.target],
      f.isInit ? f.folder.slice(0, -1) : f.folder,
      f.name,
      entry,
      f.relative
    );
  }

  return project;
}

async function writeIfChanged(file, text) {
  const previous = await fs.readFile(file, "utf8").catch(() => null);
  if (previous === text) return false;

  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tmp, text);
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  return true;
}

const exists = (file) => fs.access(file).then(() => true, () => false);

async function generateSourcemap() {
  try {
    await execFileAsync(
      process.env.ROJO_BIN || "rojo",
      ["sourcemap", "default.project.json", "--output", "sourcemap.json"],
      { cwd: ROOT, windowsHide: true }
    );
  } catch (error) {
    throw new Error(
      `Rojo sourcemap generation failed.\n${error.stderr || error.message}`
    );
  }
}

async function main() {
  const startedAt = performance.now();

  const files = await scan();
  const projectChanged = await writeIfChanged(
    PROJECT_FILE,
    JSON.stringify(buildProject(files), null, 2) + "\n"
  );

  const regenerate = projectChanged || !(await exists(SOURCEMAP_FILE));
  if (regenerate) await generateSourcemap();

  console.log(
    `✅ Generated project tree in ${(performance.now() - startedAt).toFixed(1)} ms\n` +
      `  Luau files scanned: ${files.length}\n` +
      `  default.project.json: ${projectChanged ? "updated" : "unchanged"}\n` +
      `  sourcemap.json: ${regenerate ? "regenerated" : "unchanged"}`
  );
}

main().catch((error) => {
  console.error("❌ Project generation failed:\n", error);
  process.exitCode = 1;
});
