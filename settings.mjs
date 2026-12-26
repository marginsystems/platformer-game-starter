import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.join(rootDir, "game.json");

const NUMERIC_KEYS = new Set([
  "gravity",
  "moveSpeed",
  "jumpSpeed",
  "doubleJumpSpeed",
  "coyoteMs",
  "jumpBufferMs"
]);

function readConfig() {
  const raw = fs.readFileSync(configPath, "utf8");
  return JSON.parse(raw);
}

function setNested(obj, dottedKey, rawValue) {
  const parts = dottedKey.split(".");
  let target = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (typeof target[part] !== "object" || target[part] === null) {
      throw new Error(`Unknown nested setting group: ${part}`);
    }
    target = target[part];
  }
  const leaf = parts[parts.length - 1];
  if (!(leaf in target)) {
    throw new Error(`Unknown setting key: ${dottedKey}`);
  }
  if (typeof target[leaf] === "object" && target[leaf] !== null) {
    throw new Error(`${dottedKey} is a group; set one of its leaf keys instead`);
  }
  if (NUMERIC_KEYS.has(dottedKey) || typeof target[leaf] === "number") {
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Expected a finite number for ${dottedKey}, got "${rawValue}"`);
    }
    target[leaf] = parsed;
  } else {
    target[leaf] = rawValue;
  }
}

function main() {
  const args = process.argv.slice(2);
  const config = readConfig();
  let modified = false;
  let asJson = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") {
      asJson = true;
    } else if (arg === "--set" && i + 1 < args.length) {
      const pair = args[++i];
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        throw new Error(`Invalid --set argument "${pair}". Expected key=value.`);
      }
      const key = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      setNested(config, key, value);
      modified = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: npm run settings [-- --json] [-- --set key=value]");
      console.log("Example: npm run settings -- --set moveSpeed=9.2 --set sky.top=#0ea5e9");
      return;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (modified) {
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  }

  if (asJson) {
    console.log(JSON.stringify(config, null, 2));
    return;
  }

  console.log(`${config.name} Settings (game.json)`);
  console.log(`  Tagline:      ${config.tagline}`);
  console.log(`  Accent:       ${config.accentColor}`);
  console.log(`  Sky Palette:  top=${config.sky.top} horizon=${config.sky.horizon} glow=${config.sky.glow} fog=${config.sky.fog}`);
  console.log(`  Physics:      gravity=${config.gravity} moveSpeed=${config.moveSpeed} jumpSpeed=${config.jumpSpeed} doubleJumpSpeed=${config.doubleJumpSpeed}`);
  console.log(`  Input Feel:   coyoteMs=${config.coyoteMs} jumpBufferMs=${config.jumpBufferMs}`);
}

main();
