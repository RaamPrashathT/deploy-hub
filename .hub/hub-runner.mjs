// managed-by: deployment-platform v3 sha256=3d501508b759fe91
#!/usr/bin/env node

// src/cli.ts
import { parseArgs } from "node:util";

// src/hub-folder.ts
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// ../packages/hub-model/dist/hub-files.js
var roleArn = (credential) => `arn:aws:iam::${credential.accountId}:role/${credential.roleName}`;
var appSubmodulePath = (appName) => `apps/${appName}`;
function parseHubConfig(text) {
  const value = JSON.parse(text);
  if (value.pipelineMode !== "Native" && value.pipelineMode !== "Nx") {
    throw new Error("hub.json has no valid pipelineMode");
  }
  return value;
}
function parseEnvironment(text) {
  const file = JSON.parse(text);
  if (file.source.kind === "branches")
    file.source.mappings ??= {};
  return file;
}
function parseApps(text) {
  return JSON.parse(text).apps;
}
var DEFAULT_SIZING = { replicas: 1, cpu: "100m", memory: "128Mi" };
function defaultChartValues(app, environment) {
  const own = environment.apps?.[app.name];
  const sizing = { ...DEFAULT_SIZING, ...environment.sizing, ...own?.sizing };
  const address = app.address ?? { style: "subdomain" };
  const ingress = environment.ingress ? {
    enabled: true,
    className: environment.ingress.class,
    host: address.style === "subdomain" ? `${app.name}.${environment.ingress.domain}` : environment.ingress.domain,
    path: address.style === "path" ? address.path : "/"
  } : { enabled: false };
  return {
    replicaCount: sizing.replicas,
    resources: { requests: { cpu: sizing.cpu, memory: sizing.memory }, limits: { cpu: sizing.cpu, memory: sizing.memory } },
    ingress,
    config: { ...own?.config }
  };
}

// ../packages/hub-model/dist/runs.js
function releaseImage(registry, appName, commit) {
  const repository = `${registry.address}/${appName}`.toLowerCase();
  return { repository, tag: commit, ref: `${repository}:${commit}` };
}

// src/hub-folder.ts
var RunnerError = class extends Error {
};
async function readHubFolder(folder) {
  let hubJson;
  try {
    hubJson = await readFile(join(folder, "hub.json"), "utf8");
  } catch {
    throw new RunnerError(`${folder} is not a Hub: no hub.json found`);
  }
  const appsJson = await readFile(join(folder, "apps.json"), "utf8").catch(() => '{"apps":[]}');
  const files = await readdir(join(folder, "environments")).catch(() => []);
  const environments = await Promise.all(
    files.filter((f) => f.endsWith(".json")).map(async (f) => parseEnvironment(await readFile(join(folder, "environments", f), "utf8")))
  );
  return { config: parseHubConfig(hubJson), apps: parseApps(appsJson), environments };
}
function describeApp(hub, appName, commit) {
  const app = hub.apps.find((a) => a.name === appName);
  if (!app) throw new RunnerError(`The Hub has no App called ${appName}`);
  const submodule = appSubmodulePath(app.name);
  return {
    app,
    submodule,
    dockerfile: `${submodule}/${app.dockerfile}`,
    image: releaseImage(hub.config.registry, app.name, commit)
  };
}
function findEnvironment(hub, name) {
  const environment = hub.environments.find((e) => e.name === name);
  if (!environment) throw new RunnerError(`The Hub has no Environment called ${name}`);
  return environment;
}

// src/steps.ts
import { existsSync } from "node:fs";
import { mkdir, readFile as readFile2, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join as join2 } from "node:path";
async function mustRun(runner, step, command, args) {
  const result = await runner.run(command, args);
  if (result.exitCode !== 0) throw new RunnerError(`${step} failed (${command} exited with ${result.exitCode})`);
}
async function plan(hub, runner, request) {
  const builds = [];
  const deploys = [];
  for (const requested of request.apps) {
    const { app, image } = describeApp(hub, requested.name, requested.commit);
    if (request.build !== false) {
      const inspect = await runner.run("docker", ["manifest", "inspect", image.ref]);
      builds.push({ app: app.name, commit: requested.commit, image: image.ref, exists: inspect.exitCode === 0 });
    }
    for (const environmentName of request.environments) {
      const environment = findEnvironment(hub, environmentName);
      const credential = environment.credential;
      deploys.push({
        app: app.name,
        commit: requested.commit,
        environment: environmentName,
        ...credential.type === "kubeconfig" ? { credential: credential.secretName } : { roleArn: roleArn(credential), region: credential.region, cluster: environment.cluster },
        ownChart: app.chart.kind === "own"
      });
    }
  }
  const uninstalls = request.uninstall ?? [];
  const appBuilds = hub.config.pipelineMode === "Nx" ? builds.filter((b) => !b.exists).map((b) => ({ app: b.app, commit: b.commit })) : [];
  return {
    hasBuilds: builds.length > 0,
    hasAppBuilds: appBuilds.length > 0,
    hasDeploys: deploys.length > 0,
    hasUninstalls: uninstalls.length > 0,
    builds: { include: builds },
    appBuilds: { include: appBuilds },
    deploys: { include: deploys },
    uninstalls: { include: uninstalls }
  };
}
async function fetchApp(hub, runner, env, appName, commit) {
  const token = env.HUB_READER_TOKEN;
  if (!token) throw new RunnerError("HUB_READER_TOKEN is not set: the Hub reader GitHub App's token is needed to fetch the App");
  const { submodule } = describeApp(hub, appName, commit);
  const header = `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  await mustRun(runner, "Fetching the App", "git", ["-c", header, "submodule", "update", "--init", "--", submodule]);
  await mustRun(runner, "Fetching the App", "git", ["-C", submodule, "-c", header, "fetch", "origin", commit]);
  await mustRun(runner, "Fetching the App", "git", ["-C", submodule, "checkout", "--detach", commit]);
}
async function imageBuild(hub, runner, appName, commit, hubFolder) {
  const { submodule, dockerfile, image } = describeApp(hub, appName, commit);
  if (hub.config.pipelineMode === "Nx") await requireAppBuild(hubFolder, appName, commit);
  await mustRun(runner, "Image build", "docker", ["build", "-f", dockerfile, "-t", image.ref, submodule]);
}
async function push(hub, runner, appName, commit) {
  const { image } = describeApp(hub, appName, commit);
  const registry = hub.config.registry;
  if (registry.type === "ecr") {
    const region = registry.credential?.region;
    if (!region) throw new RunnerError("The Hub's ECR registry has no region: hub.json is missing registry.credential");
    const name = image.repository.slice(image.repository.indexOf("/") + 1);
    const exists = await runner.run("aws", ["ecr", "describe-repositories", "--repository-names", name, "--region", region]);
    if (exists.exitCode !== 0) {
      await mustRun(runner, "Creating the ECR repository", "aws", ["ecr", "create-repository", "--repository-name", name, "--region", region]);
    }
  }
  await mustRun(runner, "Pushing the image", "docker", ["push", image.ref]);
}
async function deploy(hub, runner, env, appName, commit, environmentName, hubFolder) {
  const environment = findEnvironment(hub, environmentName);
  if (!env.KUBECONFIG) throw new RunnerError("KUBECONFIG is not set: the Environment's cluster credential is needed to deploy");
  const { app, submodule, image } = describeApp(hub, appName, commit);
  const inspect = await runner.run("docker", ["manifest", "inspect", image.ref]);
  if (inspect.exitCode !== 0) throw new RunnerError(`There is no image ${image.ref} in the registry: the Image build did not succeed`);
  const chart = app.chart.kind === "own" ? `${submodule}/${app.chart.path}` : "charts/default";
  const valuesFile = `${chart}/values-${environmentName}.yaml`;
  let values = [];
  if (app.chart.kind === "own") {
    if (existsSync(join2(hubFolder, valuesFile))) values = ["-f", valuesFile];
  } else {
    const directory = join2(env.RUNNER_TEMP ?? tmpdir(), "hub-values");
    await mkdir(directory, { recursive: true });
    const file = join2(directory, `${app.name}.${environmentName}.json`);
    await writeFile(file, JSON.stringify(defaultChartValues(app, environment), null, 2));
    values = ["-f", file];
  }
  await mustRun(runner, "Deploy", "helm", [
    "upgrade",
    "--install",
    app.name,
    chart,
    "--namespace",
    environment.namespace,
    ...values,
    "--set-string",
    `${app.imageKeys.repository}=${image.repository}`,
    "--set-string",
    `${app.imageKeys.tag}=${image.tag}`,
    "--wait",
    "--timeout",
    "5m"
  ]);
}
async function uninstall(runner, env, appName, namespace) {
  if (!env.KUBECONFIG) throw new RunnerError("KUBECONFIG is not set: the Environment's cluster credential is needed to uninstall");
  await mustRun(runner, "Uninstall", "helm", ["uninstall", appName, "--namespace", namespace, "--ignore-not-found"]);
}
var NX = "nx@20";
var resultsPath = (hubFolder, appName) => join2(hubFolder, ".hub", "results", `${appName}.json`);
async function requireAppBuild(hubFolder, appName, commit) {
  const text = await readFile2(resultsPath(hubFolder, appName), "utf8").catch(() => null);
  const result = text === null ? null : JSON.parse(text);
  if (!result || result.commit !== commit || result.appBuild !== "succeeded") {
    throw new RunnerError(`The App build of ${appName} at ${commit} did not succeed, so there is nothing to put in its image`);
  }
}
var INSTALL = { npm: "npm ci", pnpm: "pnpm install --frozen-lockfile" };
async function appBuild(hub, runner, env, hubFolder, apps) {
  if (hub.config.pipelineMode !== "Nx") throw new RunnerError("App builds with Nx are only for Hubs in Nx Pipeline mode");
  await writeFile(
    join2(hubFolder, "nx.json"),
    JSON.stringify({ cacheDirectory: ".nx/cache", targetDefaults: { build: { cache: true }, install: { cache: false } } }, null, 2)
  );
  for (const { app: appName, commit } of apps) {
    const { app, submodule } = describeApp(hub, appName, commit);
    let outcome = "failed";
    try {
      await fetchApp(hub, runner, env, appName, commit);
      await mkdir(join2(hubFolder, submodule), { recursive: true });
      await writeFile(
        join2(hubFolder, submodule, "project.json"),
        JSON.stringify(
          {
            name: app.name,
            targets: {
              install: { executor: "nx:run-commands", options: { command: INSTALL[app.packageManager], cwd: submodule } },
              build: {
                executor: "nx:run-commands",
                dependsOn: ["install"],
                outputs: [`{projectRoot}/dist`],
                options: { command: `${app.packageManager} run build`, cwd: submodule }
              }
            }
          },
          null,
          2
        )
      );
      const result = await runner.run("npx", ["--yes", NX, "run", `${app.name}:build`]);
      if (result.exitCode === 0) outcome = "succeeded";
    } catch (error) {
      if (!(error instanceof RunnerError)) throw error;
    }
    const file = resultsPath(hubFolder, appName);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ app: appName, commit, appBuild: outcome }));
  }
}
async function connect(hub, runner, environmentName, kubeconfigPath) {
  const environment = findEnvironment(hub, environmentName);
  if (environment.credential.type !== "aws-role") {
    throw new RunnerError(`Environment ${environmentName} uses a kubeconfig secret: there is nothing to connect`);
  }
  await mustRun(runner, "Connecting to the cluster", "aws", [
    "eks",
    "update-kubeconfig",
    "--name",
    environment.cluster,
    "--region",
    environment.credential.region,
    "--kubeconfig",
    kubeconfigPath
  ]);
}

// src/cli.ts
var COMMANDS = ["plan", "fetch", "image-build", "push", "deploy", "uninstall", "app-build", "connect"];
async function runCli(argv, { runner, print, env }) {
  const [command, ...rest] = argv;
  if (!command || !COMMANDS.includes(command)) {
    print(`Unknown command "${command ?? ""}". Available: ${COMMANDS.join(", ")}`);
    return 1;
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      hub: { type: "string" },
      request: { type: "string" },
      app: { type: "string" },
      commit: { type: "string" },
      environment: { type: "string" },
      namespace: { type: "string" },
      apps: { type: "string" },
      kubeconfig: { type: "string" }
    }
  });
  try {
    if (!values.hub) throw new RunnerError("--hub <folder> is required");
    const hub = await readHubFolder(values.hub);
    if (command === "plan") {
      if (!values.request) throw new RunnerError("--request <json> is required");
      print(JSON.stringify(await plan(hub, runner, JSON.parse(values.request)), null, 2));
      return 0;
    }
    if (command === "connect") {
      if (!values.environment || !values.kubeconfig) throw new RunnerError("--environment and --kubeconfig are required");
      await connect(hub, runner, values.environment, values.kubeconfig);
      return 0;
    }
    if (command === "app-build") {
      if (!values.apps) throw new RunnerError("--apps <json> is required");
      await appBuild(hub, runner, env, values.hub, JSON.parse(values.apps));
      return 0;
    }
    if (command === "uninstall") {
      if (!values.app || !values.namespace) throw new RunnerError("--app and --namespace are required");
      await uninstall(runner, env, values.app, values.namespace);
      return 0;
    }
    if (!values.app || !values.commit) throw new RunnerError("--app and --commit are required");
    if (command === "fetch") await fetchApp(hub, runner, env, values.app, values.commit);
    if (command === "image-build") await imageBuild(hub, runner, values.app, values.commit, values.hub);
    if (command === "push") await push(hub, runner, values.app, values.commit);
    if (command === "deploy") {
      if (!values.environment) throw new RunnerError("--environment is required");
      await deploy(hub, runner, env, values.app, values.commit, values.environment, values.hub);
    }
    return 0;
  } catch (error) {
    if (error instanceof RunnerError) {
      print(error.message);
      return 1;
    }
    throw error;
  }
}

// src/command-runner.ts
import { spawn } from "node:child_process";
var NodeCommandRunner = class {
  run(command, args) {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
      let stdout = "";
      child.stdout.on("data", (chunk) => stdout += chunk);
      child.on("error", reject);
      child.on("close", (exitCode) => resolve({ exitCode: exitCode ?? 1, stdout }));
    });
  }
};

// src/bin.ts
process.exitCode = await runCli(process.argv.slice(2), {
  runner: new NodeCommandRunner(),
  print: (line) => console.log(line),
  env: process.env
});
