// Deploy the SecurCase app (Next.js) to Vercel Hobby via the
// connector CLI (project is NOT Git-linked).
// Uploads source files by sha, then creates a production deployment with
// create_deployment and framework "nextjs" so Vercel installs and builds
// the app. First run creates the project; later runs reuse the saved
// project id in .vercel-project.json (a SEPARATE project from the
// design-pack, prj_dQeE... — that one stays as the Phase 3 review site).
//
// The Vercel deploy has NO database attached: the build must succeed
// without DATABASE_URL (DB access is lazy/dynamic; DB-backed pages show
// "database not connected"). Do not set DATABASE_URL on this project
// without the user's go-ahead — the hosted-database decision is his.
//
// Usage: node scripts/deploy-vercel.mjs
//   TARGET=preview node scripts/deploy-vercel.mjs  — Preview deployment
//   (QA target; does not move the production alias). Default is
//   production. Deploy to production only after independent QA passes.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const TEAM_ID = "team_RioNrdga3Q1JDQxnbYBPW1HM";
const VERCEL_CLI = "/opt/hatch/bin/vercel";

// Source only — never node_modules, build output, git, env files, tests,
// or generated artifacts (tsconfig.tsbuildinfo, next-env.d.ts).
const EXCLUDE_DIRS = new Set(["node_modules", ".next", ".git", ".vercel", "tests"]);
const EXCLUDE_FILES = new Set([".vercel-project.json", ".env", ".env.local", "tsconfig.tsbuildinfo", "next-env.d.ts", "package-lock.json"]);
// package-lock.json (230 KB) is also excluded: the connector CLI takes
// arguments on the command line and a single argv is capped at 128 KB, so
// its base64 (~307 KB) cannot be passed to upload_file (spawn E2BIG).
// Vercel installs from package.json instead — next/react are pinned exact
// (16.4.6 / 19.3.0); the ^ ranges resolve to latest in range. If a
// deterministic lockfile is ever needed on Vercel, upload it through the
// Vercel dashboard or a direct API call instead of this script.

function listFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full);
    if (EXCLUDE_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      listFiles(full, out);
    } else if (!EXCLUDE_FILES.has(rel) && !EXCLUDE_FILES.has(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

function callTool(name, args) {
  return new Promise((resolve, reject) => {
    execFile(
      VERCEL_CLI,
      ["call-tool", "--name", name, "--arguments-json", JSON.stringify(args)],
      { maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`${name} failed: ${stderr || err.message}`));
        try {
          const outer = JSON.parse(stdout);
          const text = outer?.content?.[0]?.text;
          resolve(text ? JSON.parse(text) : outer);
        } catch (e) {
          reject(new Error(`${name} unparsable output: ${stdout.slice(0, 500)}`));
        }
      },
    );
  });
}

// upload_file is idempotent (same file + sha), but the connector grant
// fails intermittently ("query ... connector grant") — Dec 10 production
// deploy failed twice mid-upload on it. Retry grant errors so one flaky
// call does not kill a 160-file deploy. create_deployment is NOT retried
// here: a failed write may have completed, and a duplicate deployment
// would be confusing (see connector doc).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function callToolWithRetry(name, args, attempts = 5) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await callTool(name, args);
    } catch (e) {
      lastErr = e;
      if (!/grant/i.test(e.message) || i === attempts) throw e;
      const waitMs = 5000 * i;
      console.log(`  ${name} grant error (attempt ${i}/${attempts}), retrying in ${waitMs / 1000}s...`);
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

const saved = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, ".vercel-project.json"), "utf-8")); }
  catch { return null; }
})();

// Slice 3: prisma/schema.prisma crossed 100 KB, so its base64 exceeds
// the 128 KB single-argv cap of the connector CLI (spawn E2BIG, same
// limit that excludes package-lock.json). With STRIP_SCHEMA_COMMENTS=1
// the UPLOADED copy has // comments and blank lines stripped (models
// unchanged; the committed schema keeps its comments). Quote-aware so
// string defaults are never touched.
function stripSchemaComments(text) {
  return text.split("\n").map((line) => {
    let inStr = false;
    for (let i = 0; i < line.length - 1; i++) {
      if (line[i] === '"' && line[i - 1] !== "\\") inStr = !inStr;
      if (!inStr && line[i] === "/" && line[i + 1] === "/") return line.slice(0, i).trimEnd();
    }
    return line.trimEnd();
  }).filter((l) => l.trim()).join("\n") + "\n";
}

const files = listFiles(ROOT).sort();
console.log(`Uploading ${files.length} files (package-lock.json excluded — see note above)...`);
const deploymentFiles = [];
for (const rel of files) {
  let buf = fs.readFileSync(path.join(ROOT, rel));
  if (rel === "prisma/schema.prisma" && process.env.STRIP_SCHEMA_COMMENTS === "1") {
    buf = Buffer.from(stripSchemaComments(buf.toString("utf-8")));
    console.log(`  (schema comments stripped for upload: ${buf.length} bytes)`);
  }
  // Large TS sources (conflict-engine-core.ts crossed 99 KB) also
  // exceed the argv cap as base64. Strip comments from the UPLOADED
  // copy only via the TypeScript compiler (committed file unchanged).
  if (buf.length > 90000 && /\.tsx?$/.test(rel) && process.env.STRIP_SCHEMA_COMMENTS === "1") {
    try {
      const ts = (await import("typescript")).default;
      // Printer (not transpileModule): preserves type annotations,
      // removes comments only. Transpiling stripped types and broke
      // the Vercel type-check (2026-12-20 build ERROR).
      const sf = ts.createSourceFile(rel, buf.toString("utf-8"), ts.ScriptTarget.Latest, true);
      const out = ts.createPrinter({ removeComments: true }).printFile(sf);
      buf = Buffer.from(out);
      console.log(`  (TS comments stripped for upload: ${buf.length} bytes)`);
    } catch (e) {
      console.log(`  (TS comment strip unavailable: ${e.message})`);
    }
  }
  const sha = createHash("sha1").update(buf).digest("hex");
  console.log(`  ${rel} (${buf.length} bytes)`);
  const res = await callToolWithRetry("upload_file", {
    teamId: TEAM_ID,
    xVercelDigest: sha,
    contentLength: buf.length,
    requestBody: buf.toString("base64"),
  });
  if (res?.error) throw new Error(`upload_file failed for ${rel}: ${JSON.stringify(res).slice(0, 300)}`);
  deploymentFiles.push({ file: rel, sha, size: buf.length });
}
console.log(`Uploaded ${deploymentFiles.length} files.`);

const TARGET = process.env.TARGET === "preview" ? "preview" : "production";
console.log(`Creating ${TARGET} deployment...`);
// NOTE: the Vercel API rejects target:"preview" (400: target should be
// 'production', 'staging', or a custom environment identifier). A Preview
// deployment is what you get when `target` is OMITTED from the body.
const body = {
  name: "onedocket",
  ...(TARGET === "production" ? { target: "production" } : {}),
  files: deploymentFiles,
  projectSettings: { framework: "nextjs" },
};
if (saved?.projectId) body.project = saved.projectId;
const dep = await callTool("create_deployment", { teamId: TEAM_ID, requestBody: body });
console.log(JSON.stringify(dep, null, 2).slice(0, 3000));
const inner = dep?.result?.deployment || dep?.deployment || dep;
const depId = inner?.id;
const projectId = inner?.projectId || inner?.project?.id;
const url = inner?.url;
if (projectId && !saved) {
  fs.writeFileSync(path.join(ROOT, ".vercel-project.json"), JSON.stringify({ projectId }, null, 2) + "\n");
  console.log("Saved project id to .vercel-project.json");
}
console.log("deployment:", depId);
console.log("url:", url ? `https://${url}` : "(see above)");
