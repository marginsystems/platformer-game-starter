import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(rootDir, "dist");
const coverPath = path.join(rootDir, "cover.png");
const requireNvidia = process.argv.includes("--require-nvidia");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findChromeBinary() {
  const envPath = process.env.CHROME_PATH || process.env.GOOGLE_CHROME_BIN;
  if (envPath && fs.existsSync(envPath)) return envPath;

  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe")
        ]
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser"
          ];

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("Could not find Chrome binary. Set CHROME_PATH if installed elsewhere.");
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      })
      .on("error", reject);
  });
}

/**
 * Minimal zero-dependency RFC6455 text WebSocket client for Chrome DevTools Protocol
 * (works on Node 18/20/22 without relying on external packages).
 */
class MinimalCdpSocket {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      const url = new URL(this.wsUrl);
      const key = crypto.randomBytes(16).toString("base64");
      const socket = net.createConnection({
        host: url.hostname,
        port: Number(url.port)
      });
      this.socket = socket;

      let upgraded = false;
      const req = [
        `GET ${url.pathname}${url.search} HTTP/1.1`,
        `Host: ${url.host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        "",
        ""
      ].join("\r\n");

      socket.on("connect", () => socket.write(req));
      socket.on("error", (err) => {
        if (!upgraded) reject(err);
      });
      socket.on("close", () => {
        for (const [, p] of this.pending) {
          p.reject(new Error("CDP socket closed"));
        }
        this.pending.clear();
      });

      socket.on("data", (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (!upgraded) {
          const headerEnd = this.buffer.indexOf("\r\n\r\n");
          if (headerEnd === -1) return;
          const header = this.buffer.slice(0, headerEnd).toString("utf8");
          if (!header.includes("101")) {
            reject(new Error(`WebSocket upgrade failed: ${header.split("\r\n")[0]}`));
            return;
          }
          this.buffer = this.buffer.slice(headerEnd + 4);
          upgraded = true;
          resolve();
        }
        this.drainFrames();
      });
    });
  }

  drainFrames() {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const hi = this.buffer.readUInt32BE(2);
        const lo = this.buffer.readUInt32BE(6);
        len = hi * 2 ** 32 + lo;
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + len) return;

      let payload = this.buffer.slice(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this.buffer.slice(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      }
      this.buffer = this.buffer.slice(offset + maskLen + len);

      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        this.sendFrame(0x0a, payload);
        continue;
      }
      if (opcode === 0x1) {
        const msg = JSON.parse(payload.toString("utf8"));
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) {
            reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          } else {
            resolve(msg.result);
          }
        } else if (msg.method) {
          const fns = this.listeners.get(msg.method) || [];
          for (const fn of fns) fn(msg.params);
        }
      }
    }
  }

  sendFrame(opcode, payloadBuf) {
    const len = payloadBuf.length;
    const mask = crypto.randomBytes(4);
    let header;
    if (len < 126) {
      header = Buffer.alloc(6);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
      mask.copy(header, 2);
    } else if (len < 65536) {
      header = Buffer.alloc(8);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
      mask.copy(header, 4);
    } else {
      header = Buffer.alloc(14);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeUInt32BE(Math.floor(len / 2 ** 32), 2);
      header.writeUInt32BE(len >>> 0, 6);
      mask.copy(header, 10);
    }
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
      masked[i] = payloadBuf[i] ^ mask[i & 3];
    }
    this.socket.write(Buffer.concat([header, masked]));
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const body = Buffer.from(JSON.stringify({ id, method, params }), "utf8");
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new Error("CDP socket closed"));
        return;
      }
      this.pending.set(id, { resolve, reject });
      this.sendFrame(0x1, body);
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  close() {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

async function run() {
  assert.ok(fs.existsSync(path.join(distDir, "index.html")), "dist/index.html must exist");

  const httpPort = await getFreePort();
  const cdpPort = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "skyhop-chrome-"));
  const chromeBin = findChromeBinary();

  // Start serve.mjs to test production static hosting directly
  const serverProc = spawn(process.execPath, [path.join(rootDir, "serve.mjs")], {
    cwd: rootDir,
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(httpPort) },
    stdio: ["ignore", "pipe", "pipe"]
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("serve.mjs failed to start in time")), 8000);
    serverProc.stdout.on("data", (chunk) => {
      if (String(chunk).includes("serving")) {
        clearTimeout(timer);
        resolve();
      }
    });
    serverProc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`serve.mjs exited prematurely with code ${code}`));
    });
  });

  // Launch real windowed Chrome (no --use-gl / --use-angle) and muted audio
  const chromeProc = spawn(
    chromeBin,
    [
      "--mute-audio",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      "--window-size=1320,820",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "about:blank"
    ],
    { stdio: "ignore" }
  );

  let cdp = null;

  try {
    let target = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        const list = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`);
        target = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (target) break;
      } catch {
        // Chrome still booting
      }
      await sleep(250);
    }
    assert.ok(target, "Connected to Chrome CDP page target");

    cdp = new MinimalCdpSocket(target.webSocketDebuggerUrl);
    await cdp.connect();

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Log.enable");

    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false
    });

    const consoleErrors = [];
    const pageExceptions = [];
    const failedRequests = [];

    cdp.on("Runtime.consoleAPICalled", (params) => {
      if (params.type === "error") {
        const msg = (params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
        consoleErrors.push(msg);
      }
    });
    cdp.on("Runtime.exceptionThrown", (params) => {
      pageExceptions.push(params.exceptionDetails?.text || "Uncaught exception");
    });
    cdp.on("Log.entryAdded", (params) => {
      if (params.entry?.level === "error") {
        consoleErrors.push(params.entry.text || "Log error");
      }
    });
    cdp.on("Network.loadingFailed", (params) => {
      if (!params.canceled) {
        failedRequests.push(`${params.errorText || "loadingFailed"} (${params.type || "unknown"})`);
      }
    });
    cdp.on("Network.responseReceived", (params) => {
      if (params.response && params.response.status >= 400) {
        failedRequests.push(`HTTP ${params.response.status} ${params.response.url}`);
      }
    });

    // Inject muted rainline.audio preference and OWA score hook BEFORE page load
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        localStorage.setItem('rainline.audio', JSON.stringify({ volume: 0.8, muted: true }));
        window.__OWA_SCORES__ = [];
        window.OWA = {
          score: (value, meta) => {
            window.__OWA_SCORES__.push({ value, meta });
          }
        };
      `
    });

    const url = `http://127.0.0.1:${httpPort}/?mute=1`;
    await cdp.send("Page.navigate", { url });
    await sleep(1600);

    const evalValue = async (expression) => {
      const res = await cdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true
      });
      if (res.exceptionDetails) {
        throw new Error(`Eval error: ${res.exceptionDetails.text}`);
      }
      return res.result?.value;
    };

    const initial = await evalValue(`(() => {
      const canvas = document.getElementById('game-canvas');
      const rect = canvas ? canvas.getBoundingClientRect() : null;
      return {
        hasCanvas: Boolean(canvas && rect && rect.width >= 1200 && rect.height >= 700),
        scrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        debug: window.__GAME_DEBUG__ || null
      };
    })()`);

    assert.equal(initial.hasCanvas, true, "Canvas renders full 1280x720 viewport");
    assert.ok(
      initial.scrollHeight <= initial.innerHeight + 2,
      `No vertical scrollbar (${initial.scrollHeight} <= ${initial.innerHeight + 2})`
    );
    assert.ok(
      initial.scrollWidth <= initial.innerWidth + 2,
      `No horizontal scrollbar (${initial.scrollWidth} <= ${initial.innerWidth + 2})`
    );
    assert.ok(initial.debug, "window.__GAME_DEBUG__ is exposed");
    assert.equal(initial.debug.mode, "title", "Starts on title overlay over live 3D scene");
    assert.equal(initial.debug.muted, true, "Starts muted");

    if (requireNvidia) {
      assert.ok(
        String(initial.debug.renderer || "").toLowerCase().includes("nvidia"),
        `Expected NVIDIA WebGL renderer, got: ${initial.debug.renderer}`
      );
    }

    // Click center of viewport to start active gameplay immediately
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: 640,
      y: 360,
      button: "left",
      clickCount: 1
    });
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: 640,
      y: 360,
      button: "left",
      clickCount: 1
    });
    await sleep(300);

    const afterStart = await evalValue("window.__GAME_DEBUG__");
    assert.equal(afterStart.mode, "playing", "Clicking viewport center starts gameplay");

    const beforeShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    const beforePng = Buffer.from(beforeShot.data, "base64");

    const keyDown = (key, code, keyCode) =>
      cdp.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key,
        code,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode
      });
    const keyUp = (key, code, keyCode) =>
      cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key,
        code,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode
      });

    // Move right ('d') to collect Shard #1 (+100 pts) on starting island
    await keyDown("d", "KeyD", 68);
    await sleep(460);
    await keyUp("d", "KeyD", 68);
    await sleep(120);

    // Move forward ('w') toward Shard #3 and leaping forward with Space!
    await keyDown("w", "KeyW", 87);
    await sleep(420);
    await keyDown(" ", "Space", 32);
    await sleep(160);

    // Capture crisp 1280x720 mid-gameplay cover screenshot while leaping across floating islands!
    const coverShot = await cdp.send("Page.captureScreenshot", { format: "png" });
    const coverPng = Buffer.from(coverShot.data, "base64");
    fs.writeFileSync(coverPath, coverPng);

    await keyUp(" ", "Space", 32);
    await keyUp("w", "KeyW", 87);
    await sleep(220);

    // Also verify ArrowRight moves player cleanly
    await keyDown("ArrowRight", "ArrowRight", 39);
    await sleep(180);
    await keyUp("ArrowRight", "ArrowRight", 39);
    await sleep(150);

    const afterPlay = await evalValue(`({
      debug: window.__GAME_DEBUG__,
      owaScores: window.__OWA_SCORES__
    })`);

    assert.notEqual(
      Buffer.compare(beforePng, coverPng),
      0,
      "Canvas pixels changed after movement and jump inputs"
    );

    const movedDist = Math.hypot(
      afterPlay.debug.player.x - afterStart.player.x,
      afterPlay.debug.player.z - afterStart.player.z
    );
    assert.ok(movedDist > 2.0, `Player visibly moved across island (dist=${movedDist.toFixed(2)})`);
    assert.ok(
      afterPlay.debug.score >= 100,
      `Player collected shard and scored >= 100 pts (score=${afterPlay.debug.score})`
    );
    assert.ok(
      afterPlay.owaScores.length > 0 && afterPlay.owaScores[0].value >= 100,
      "window.OWA.score called with earned points"
    );

    // Verify Pause (P) and Restart (R)
    await keyDown("p", "KeyP", 80);
    await keyUp("p", "KeyP", 80);
    await sleep(120);
    const pausedState = await evalValue("window.__GAME_DEBUG__");
    assert.equal(pausedState.mode, "paused", "P pauses gameplay");

    await keyDown("p", "KeyP", 80);
    await keyUp("p", "KeyP", 80);
    await sleep(120);
    const resumedState = await evalValue("window.__GAME_DEBUG__");
    assert.equal(resumedState.mode, "playing", "P resumes gameplay");

    await keyDown("r", "KeyR", 82);
    await keyUp("r", "KeyR", 82);
    await sleep(120);
    const restartedState = await evalValue("window.__GAME_DEBUG__");
    assert.equal(restartedState.mode, "playing", "R restarts stage into active play");
    assert.ok(restartedState.timer < 0.5, "Stage timer reset on restart");

    assert.deepEqual(consoleErrors, [], `Zero console errors (got: ${consoleErrors.join("; ")})`);
    assert.deepEqual(pageExceptions, [], `Zero uncaught exceptions (got: ${pageExceptions.join("; ")})`);
    assert.deepEqual(failedRequests, [], `Zero failed HTTP requests (got: ${failedRequests.join("; ")})`);

    console.log(
      JSON.stringify(
        {
          ok: true,
          renderer: afterPlay.debug.renderer,
          fps: afterPlay.debug.fps,
          score: afterPlay.debug.score,
          shardsCollected: afterPlay.debug.shardsCollected,
          movedDist: Number(movedDist.toFixed(2)),
          owaScoreCalls: afterPlay.owaScores.length,
          coverBytes: coverPng.length,
          consoleErrors: consoleErrors.length,
          pageExceptions: pageExceptions.length,
          failedRequests: failedRequests.length
        },
        null,
        2
      )
    );
  } finally {
    if (cdp) cdp.close();
    chromeProc.kill();
    serverProc.kill();
    await sleep(250);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Ignore Windows locked temp profile files
    }
  }
}

run().catch((err) => {
  console.error("Browser smoke test failed:", err);
  process.exit(1);
});
