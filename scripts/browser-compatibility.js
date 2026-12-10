const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { pathToFileURL } = require("node:url");
const { chromium, firefox, webkit } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const REGISTRY = path.join(ROOT, "data", "projects.json");
const REPORT_DIR = path.join(ROOT, "reports");
const PORT = Number(process.env.COMPAT_PORT || 4179);
const BROWSERS = { chromium, firefox, webkit };

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

function loadProjects() {
  const registry = JSON.parse(fs.readFileSync(REGISTRY, "utf8"));
  if (!Array.isArray(registry))
    throw new Error("data/projects.json must contain an array.");

  return registry.map(project => ({
    title: project.title,
    path: project.path.replace(/\\/g, "/").replace(/^\/+/, ""),
    id: project.path.replace(/\/+$/, "").split("/").pop(),
  }));
}

function mime(file) {
  return (
    {
      ".html": "text/html",
      ".js": "text/javascript",
      ".css": "text/css",
      ".json": "application/json",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".ico": "image/x-icon",
      ".woff": "font/woff",
      ".woff2": "font/woff2",
    }[path.extname(file).toLowerCase()] || "application/octet-stream"
  );
}

function startServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      let pathname;
      try {
        pathname = decodeURIComponent(
          new URL(req.url, "http://localhost").pathname
        );
      } catch {
        res.writeHead(400).end("Bad request");
        return;
      }

      const file = path.resolve(ROOT, "." + pathname);
      if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
        res.writeHead(403).end("Forbidden");
        return;
      }

      let target = file;
      try {
        if (fs.statSync(target).isDirectory())
          target = path.join(target, "index.html");
        if (!fs.statSync(target).isFile()) throw new Error("Not a file");
        res.writeHead(200, {
          "Content-Type": mime(target),
          "Access-Control-Allow-Origin": "*",
        });
        fs.createReadStream(target).pipe(res);
      } catch {
        res.writeHead(404).end("Not found");
      }
    });

    server.listen(PORT, "127.0.0.1", () => resolve(server));
  });
}

async function run() {
  const selected = argument("--project");
  const requestedBrowser = argument("--browser");
  const projects = loadProjects().filter(
    project =>
      !selected ||
      project.id.toLowerCase() === selected.toLowerCase() ||
      project.title.toLowerCase() === selected.toLowerCase()
  );

  if (!projects.length) {
    throw new Error(`No registered project matched: ${selected}`);
  }

  const browserNames = requestedBrowser
    ? [requestedBrowser]
    : Object.keys(BROWSERS);
  for (const name of browserNames) {
    if (!BROWSERS[name]) throw new Error(`Unknown browser: ${name}`);
  }

  const server = await startServer();
  const results = [];

  try {
    for (const browserName of browserNames) {
      let browser;

      try {
        browser = await BROWSERS[browserName].launch({ headless: true });
      } catch (error) {
        results.push({
          browser: browserName,
          project: "*",
          status: "ERROR",
          errors: [`Browser launch failed: ${error.message}`],
        });
        continue;
      }

      for (const project of projects) {
        const page = await browser.newPage();
        const errors = [];
        const failedRequests = [];
        const consoleErrors = [];

        page.on("pageerror", error => errors.push(error.message));
        page.on("console", message => {
          if (message.type() === "error") consoleErrors.push(message.text());
        });
        page.on("requestfailed", request => {
          failedRequests.push({
            url: request.url(),
            error: request.failure()?.errorText || "Request failed",
          });
        });
        page.on("response", response => {
          if (response.status() >= 400) {
            failedRequests.push({
              url: response.url(),
              status: response.status(),
            });
          }
        });

        const apiSupport = {};
        let loaded = false;
        let interaction = "No interactive element found";
        let pageUrl = "";

        try {
          pageUrl = `http://127.0.0.1:${PORT}/${project.path}`;
          const response = await page.goto(pageUrl, {
            waitUntil: "domcontentloaded",
            timeout: 20000,
          });

          loaded = Boolean(response && response.ok());
          if (!loaded)
            errors.push(`Page load failed: HTTP ${response?.status()}`);

          await page.waitForTimeout(1000);

          Object.assign(
            apiSupport,
            await page.evaluate(() => ({
              canvas: typeof CanvasRenderingContext2D !== "undefined",
              webWorkers: typeof Worker !== "undefined",
              indexedDB: typeof indexedDB !== "undefined",
              webAudio:
                typeof AudioContext !== "undefined" ||
                typeof webkitAudioContext !== "undefined",
              mediaDevices: Boolean(
                navigator.mediaDevices && navigator.mediaDevices.getUserMedia
              ),
            }))
          );

          const target = page
            .locator(
              'button:not([type="submit"]):not([disabled]), a[href], input:not([disabled]), select:not([disabled])'
            )
            .first();

          if (await target.count()) {
            await target.focus({ timeout: 3000 });
            interaction = "Focused first available interactive element";
          }

          await page.waitForTimeout(300);
        } catch (error) {
          errors.push(error.message);
        }

        const result = {
          browser: browserName,
          project: project.id,
          title: project.title,
          url: pageUrl,
          loaded,
          interaction,
          apiSupport,
          consoleErrors,
          uncaughtExceptions: errors,
          failedRequests,
          status:
            loaded && errors.length === 0 && failedRequests.length === 0
              ? "PASS"
              : "FAIL",
        };

        results.push(result);
        console.log(
          `[${result.status}] ${browserName.padEnd(8)} ${project.id} | ` +
            `exceptions: ${errors.length}, failed requests: ${failedRequests.length}`
        );

        await page.close();
      }

      await browser.close();
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const reportPath = path.join(
    REPORT_DIR,
    `browser-compatibility-${timestamp}.json`
  );

  const report = {
    generatedAt: new Date().toISOString(),
    browsers: browserNames,
    total: results.length,
    passed: results.filter(item => item.status === "PASS").length,
    failed: results.filter(item => item.status === "FAIL").length,
    errors: results.filter(item => item.status === "ERROR").length,
    results,
  };

  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log("\n=== BROWSER COMPATIBILITY SUMMARY ===");
  console.log(`Projects: ${projects.length}`);
  console.log(`Browsers: ${browserNames.join(", ")}`);
  console.log(`Passed: ${report.passed}`);
  console.log(`Failed: ${report.failed}`);
  console.log(`Errors: ${report.errors}`);
  console.log(`JSON report: ${path.relative(ROOT, reportPath)}`);

  if (report.failed || report.errors) process.exitCode = 1;
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
