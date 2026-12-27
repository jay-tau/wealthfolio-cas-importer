import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { buildSandbox, exploreUrl } from "./page.mjs";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const fixture = fileURLToPath(new URL("../fixtures/made-up-cas.pdf", import.meta.url));
const reading = "Reading the statement…";
const question = "Go to the next question";
const sendState = (state, notApplied) => send({ type: "state", state, ...(notApplied && { not_applied: notApplied }) });

const snapshot = async (frame, errors) => {
  const state = await frame.evaluate(({ errors, question }) => {
    const file = document.querySelector("#cas-file");
    const read = [...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Read statement");
    const status = document.querySelector("[role=status][id$='-reading']");
    const heading = document.querySelector("h2")?.textContent.trim() ?? "";
    const buttons = [...document.querySelectorAll("button")]
      .filter((button) => !button.matches(":disabled") && button.getClientRects().length);
    return {
      file: file?.files[0]?.name ?? null,
      password: Boolean(document.querySelector("#cas-password")?.value),
      fileDisabled: file?.matches(":disabled") ?? null,
      readDisabled: read?.matches(":disabled") ?? null,
      reading: status?.textContent ?? "",
      held: window.host.pause === "storage" && typeof window.host.resume === "function",
      review: heading.startsWith("Transactions,"),
      question: buttons.some((button) => button.textContent.trim() === question),
      questionFocused: document.activeElement?.getAttribute("role") === "combobox",
      failure: file?.closest("fieldset")?.querySelector("[role=alert]")?.textContent.trim() ?? null,
      writeFailures: window.host.writeFailures,
      writes: window.host.writes.length,
      errors,
    };
  }, { errors, question });
  if (state.failure) console.error(state.failure);
  return state;
};

const run = async () => {
  send({ type: "initialized", protocol: 0, name: "cas-playwright", stall_timeout_ms: 45_000 });
  let browser;
  let lines;
  try {
    const { routeSandbox } = await buildSandbox();
    browser = await chromium.launch();
    const tab = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    tab.setDefaultTimeout(15_000);
    const errors = [];
    tab.on("pageerror", (error) => { errors.push(String(error)); });
    tab.on("console", (message) => {
      if (message.type() === "error" && /Content.Security.Policy|Refused/i.test(message.text())) errors.push(message.text());
    });
    await routeSandbox(tab);
    await tab.goto(exploreUrl);
    await tab.locator("iframe").evaluate((element) => { Object.assign(element.style, { width: "1000px", height: "800px" }); });
    if (await tab.locator("iframe").getAttribute("sandbox") !== "allow-scripts") throw new Error("The add-on frame lost its sandbox");
    const frame = await (await tab.locator("iframe").elementHandle()).contentFrame();
    if (!frame) throw new Error("The add-on frame did not open");
    await frame.waitForFunction(() => typeof window.host?.resume === "function");
    if (!(await frame.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content"))?.includes("connect-src 'none'")) {
      throw new Error("The add-on frame lost its content security policy");
    }
    await frame.evaluate(() => window.host.resume());
    await frame.locator("#cas-file:enabled").waitFor();
    sendState(await snapshot(frame, errors));

    const apply = async (action) => {
      if (action === "choose") {
        await frame.locator("#cas-file").setInputFiles(fixture);
      } else if (action === "password") {
        await frame.locator("#cas-password").fill("ABCDE1234F");
      } else if (action === "read") {
        // ponytail: the existing storage gate holds the real read after parsing, so Bombadil sees it.
        await frame.evaluate(() => { window.host.pause = "storage"; });
        await frame.getByRole("button", { name: "Read statement", exact: true }).click();
        await frame.waitForFunction((reading) =>
          (window.host.pause === "storage" && typeof window.host.resume === "function" &&
            document.querySelector("[role=status][id$='-reading']")?.textContent === reading) ||
          document.querySelector("#cas-file")?.closest("fieldset")?.querySelector("[role=alert]"),
        reading, { timeout: 35_000 });
      } else if (action === "release") {
        const held = await frame.evaluate(() => {
          if (window.host.pause !== "storage" || !window.host.resume) return false;
          window.host.resume();
          return true;
        });
        if (!held) return "The read was not held";
        await frame.waitForFunction((question) => {
          const heading = [...document.querySelectorAll("h2")].some((heading) => heading.textContent.startsWith("Transactions,"));
          const button = [...document.querySelectorAll("button")].some((button) =>
            button.textContent.trim() === question && !button.matches(":disabled") && button.getClientRects().length);
          return (heading && button) || document.querySelector("#cas-file")?.closest("fieldset")?.querySelector("[role=alert]");
        }, question, { timeout: 10_000 });
      } else if (action === "question") {
        const button = frame.getByRole("button", { name: question, exact: true });
        if (!await button.count() || !await button.isEnabled()) return "Question button unavailable";
        await button.click({ timeout: 5_000 });
        await frame.waitForFunction(() => document.activeElement?.getAttribute("role") === "combobox", null, { timeout: 5_000 });
      } else {
        throw new Error(`Unknown action: ${JSON.stringify(action)}`);
      }
    };

    await new Promise((resolve, reject) => {
      lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
      let pending = Promise.resolve();
      lines.on("line", (line) => {
        pending = pending.then(async () => {
          const message = JSON.parse(line);
          if (message.type === "terminate") return resolve();
          if (message.type !== "apply_action") throw new Error(`Unknown Bombadil message: ${line}`);
          const notApplied = await apply(message.action);
          sendState(await snapshot(frame, errors), notApplied);
        }).catch(reject);
      });
      lines.on("close", () => reject(new Error("Bombadil closed stdin without terminate")));
    });
  } finally {
    lines?.close();
    process.stdin.pause();
    await browser?.close();
  }
};

run().catch((error) => {
  send({ type: "error", message: String(error.stack ?? error) });
  process.exitCode = 1;
});
