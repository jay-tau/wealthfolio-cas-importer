import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { NodeResult, Result, RunOptions } from "axe-core";
import type { Frame, Page } from "playwright-core";
import type { CasData } from "../../src/cas/types.ts";

declare global {
  interface Window {
    axe: typeof import("axe-core");
  }
}

const fixture = async (name: string): Promise<CasData> => JSON.parse(await readFile(`tests/fixtures/made-up-sequence-${name}.json`, "utf8"));
// ponytail: stubbed statements keep this under 20 s; add a fixture if a new screen diverges.
export const accessibilityStatements = { detailed: await fixture("detailed"), summary: await fixture("summary") };

// Classic, from Wealthfolio v3.13.0's themes/generated/themes.css. Checking rendered values, not
// just variables, stops a missing or differently themed harness from producing contrast results.
export const classicColors = {
  light: {
    background: "hsl(48 100% 97%)", foreground: "hsl(0 3% 6%)", muted: "hsl(50 3% 36%)",
    destructive: "hsl(3 62% 42%)", success: "hsl(73 84% 26%)", warning: "hsl(45 99% 28%)",
    warningSubtle: "#faeec6", warningSubtleForeground: "#664d01",
    warningAlertBackground: "color-mix(in oklab, #faeec6 60%, transparent)",
    inputBackground: "hsl(48 100% 97%)", inputRenderedBackground: "hsl(48 100% 97%)",
    buttonOutlineBackground: "hsl(48 100% 97%)",
  },
  dark: {
    background: "hsl(0 3% 6%)", foreground: "hsl(55 10% 79%)", muted: "hsl(43 3% 60.5%)",
    destructive: "hsl(5 61% 58.5%)", success: "hsl(72 46% 41%)", warning: "hsl(45 82% 45%)",
    warningSubtle: "#241e08", warningSubtleForeground: "#eccb60",
    warningAlertBackground: "color-mix(in oklab, #241e08 60%, transparent)",
    inputBackground: "hsl(0 3% 6%)", inputRenderedBackground: "color-mix(in oklab, hsl(40 3% 20%) 30%, transparent)",
    buttonOutlineBackground: "color-mix(in oklab, hsl(40 3% 20%) 30%, transparent)",
  },
};

// Exact rule and element, never an entire rule or a component's descendants. Reasons belong to
// Wealthfolio's markup; new nodes or rules still fail even if they use the same component.
type Violation = Pick<Result, "id" | "impact"> & {
  nodes: Pick<NodeResult, "target" | "html" | "failureSummary">[];
};
type HostFinding = { rule: string; target: string; reason: string };
type Finding = { rule: string; impact: "serious" | "critical"; target: string; html: string; reason?: string };
const hostFindings: HostFinding[] = [];

export function accessibilityFailures(violations: Violation[], allowed = hostFindings) {
  const failures: Finding[] = [], host: Finding[] = [];
  for (const violation of violations) {
    if (violation.impact !== "serious" && violation.impact !== "critical") continue;
    for (const node of violation.nodes) {
      const target = node.target.join(" > ");
      const exception = allowed.find((entry) => entry.rule === violation.id && entry.target === target);
      (exception ? host : failures).push({
        rule: violation.id, impact: violation.impact, target, html: node.html,
        reason: exception?.reason ?? node.failureSummary,
      });
    }
  }
  return { failures, host };
}

type Colors = Record<string, string | undefined>;
export const contrastAvailable = (light: Colors | undefined, dark: Colors | undefined, expected: Record<string, Colors> = classicColors) => Object.entries(expected).every(([theme, colors]) =>
  Object.entries(colors).every(([role, value]) => (theme === "light" ? light : dark)?.[role] === value));

const settleTheme = (frame: Frame, dark: boolean) => frame.evaluate(async (dark) => {
  document.documentElement.classList.toggle("dark", dark);
  await new Promise<number>((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  for (const animation of document.getAnimations()) if (animation instanceof CSSTransition) animation.finish();
}, dark);

const colors = async (frame: Frame, dark: boolean) => {
  await settleTheme(frame, dark);
  return frame.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.visibility = "hidden";
    document.body.append(probe);
    const color = (element: Element, property: "color" | "backgroundColor") => getComputedStyle(element)[property];
    const background = (className: string) => {
      probe.className = className;
      return color(probe, "backgroundColor");
    };
    const values: Colors = {};
    try {
      values.background = color(document.body, "backgroundColor");
      values.foreground = color(document.body, "color");
      for (const role of ["muted", "destructive", "success", "warning"]) {
        probe.style.color = "";
        probe.className = `text-${role === "muted" ? "muted-foreground" : role}`;
        values[role] = color(probe, "color");
      }
      values.warningSubtle = background("bg-warning-subtle");
      values.warningSubtleForeground = color(document.querySelector('[data-slot="alert-title"]')!, "color");
      values.warningAlertBackground = color(document.querySelector('[data-slot="alert"]')!, "backgroundColor");
      values.inputBackground = background("bg-input-bg");
      values.inputRenderedBackground = color(document.querySelector("#cas-file")!, "backgroundColor");
      values.buttonOutlineBackground = background("bg-(--button-outline-bg)");
      return values;
    } finally {
      probe.remove();
    }
  });
};

type Report = { failures: (Finding & { screen: string; theme: string })[]; host: Map<string, Finding> };
const scan = async (frame: Frame, screen: string, contrast: boolean, reported: Report) => {
  const start = performance.now();
  for (const dark of [false, true]) {
    if (dark && !contrast) continue;
    const theme = dark ? "dark" : "light";
    await settleTheme(frame, dark);
    const result = await frame.evaluate(async ({ only, contrast }) => {
      const options: RunOptions = only ? { runOnly: { type: "rule", values: ["color-contrast"] } } : {};
      if (!contrast) options.rules = { "color-contrast": { enabled: false } };
      const result = await window.axe.run(document.querySelector("[data-cas-importer]")!, options);
      return result.violations;
    }, { only: dark, contrast });
    const { failures, host } = accessibilityFailures(result);
    for (const finding of failures) reported.failures.push({ screen, theme, ...finding });
    for (const finding of host) reported.host.set(`${finding.rule} ${finding.target}`, finding);
    if (dark) await settleTheme(frame, false);
  }
  console.log(`  Accessibility: ${screen} ${((performance.now() - start) / 1000).toFixed(1)} s`);
};

export async function checkAccessibility({ open, url, css }: { open: () => Promise<Page>; url: string; css: string }) {
  const tab = await open();
  tab.setDefaultTimeout(10_000);
  const reported: Report = { failures: [], host: new Map() };
  const started = performance.now();
  const { default: axe } = await import("axe-core");
  let frame!: Frame;
  const settle = async () => {
    await frame.waitForFunction(() => window.host.diagnostics.inflight.size === 0);
    await frame.evaluate(() => new Promise<number>((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await frame.waitForFunction(() => window.host.diagnostics.inflight.size === 0);
  };
  const start = async () => {
    await tab.goto(url);
    await tab.waitForFunction(() => window.result?.stubbed === true);
    frame = tab.frames()[1];
    assert.match((await frame.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content"))!,
      /script-src 'sha256-[^']+' 'wasm-unsafe-eval' blob:/);
    await tab.evaluate(() => Object.assign(document.querySelector("iframe")!.style, { width: "1000px", height: "900px" }));
    const fixtureIsin = accessibilityStatements.detailed.folios[0].schemes[0].isin;
    assert.ok(fixtureIsin, "the accessibility fixture prints the fund's ISIN");
    await frame.evaluate((isin) => {
      window.host.answers[isin] = [
        window.host.make.listing(isin),
        { ...window.host.make.listing("0P0001SMB1"), longName: "Samplefolk Bluechip Fund - Direct Plan - Growth" },
      ];
    }, fixtureIsin);
    await frame.getByRole("button", { name: "Read statement", exact: true }).waitFor();
    await frame.getByText("Add Indian mutual fund data (recommended)", { exact: true }).waitFor();
    await settle();
    await frame.evaluate((css) => {
      document.documentElement.setAttribute("data-cas-a11y", "");
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
    }, css);
    await frame.evaluate(axe.source);
    assert.equal(await frame.evaluate(() => window.axe?.version), axe.version, "axe runs in the CSP frame");
  };
  const read = async (which: keyof typeof accessibilityStatements) => {
    await frame.locator("#cas-file").setInputFiles({ name: `made-up-sequence-${which}.pdf`, mimeType: "application/pdf", buffer: Buffer.from(which) });
    await frame.getByRole("button", { name: "Read statement", exact: true }).click();
    await frame.getByRole("heading", { name: which === "detailed" ? /^Transactions, / : /^Holdings on / }).waitFor();
    await frame.getByRole("region", { name: "Which fund is this?", exact: true }).waitFor();
    await frame.getByText("Searching…", { exact: true }).waitFor({ state: "detached" });
    await settle();
  };
  const pick = async (name: string, option: string) => {
    await frame.getByRole("combobox", { name, exact: true }).click();
    await frame.getByRole("option", { name: option, exact: true }).click();
    await settle();
  };
  try {
    await start();
    const palette: Record<string, Colors> = {};
    for (const [theme, dark] of [["light", false], ["dark", true]] as const) {
      palette[theme] = await colors(frame, dark);
    }
    await settleTheme(frame, false);
    const expected = await frame.evaluate((palette) => {
      const probe = document.createElement("span");
      document.body.append(probe);
      const canonical = Object.fromEntries(Object.entries(palette).map(([theme, colors]) => [theme, Object.fromEntries(
        Object.entries(colors).map(([role, value]) => {
          probe.style.color = value;
          probe.style.backgroundColor = value;
          const property = /Background$|^background$|^warningSubtle$/.test(role) ? "backgroundColor" : "color";
          return [role, getComputedStyle(probe)[property]];
        }),
      )]));
      probe.remove();
      return canonical;
    }, classicColors);
    const contrast = contrastAvailable(palette.light, palette.dark, expected);
    console.log(`  Accessibility: ${contrast ? "contrast enabled (Wealthfolio Classic colours in light and dark)" : "contrast skipped: Wealthfolio Classic colours missing in light or dark"}`);
    if (!contrast) console.log("  Accessibility colours:", JSON.stringify({ actual: palette, expected }));
    await scan(frame, "file form", contrast, reported);

    await read("detailed");
    await scan(frame, "detailed review (questions open)", contrast, reported);
    const detailed = accessibilityStatements.detailed;
    const scheme = detailed.folios[0].schemes[0];
    const question = frame.getByRole("region", { name: "Which fund is this?", exact: true });
    assert.equal(await question.getByRole("radio").count(), 2);
    await question.getByRole("radio").first().dispatchEvent("click");
    await question.getByRole("button", { name: `Use this fund for ${scheme.scheme}`, exact: true }).click();
    await question.waitFor({ state: "detached" });
    await pick(`${detailed.investor_info.name}'s funds`, "Mutual funds (INR)");
    await frame.getByRole("button", { name: "Import 1 transaction", exact: true }).click();
    await frame.locator("[id$='-result-title']").getByText("1 transaction imported", { exact: true }).waitFor();
    await settle();
    await scan(frame, "detailed result", contrast, reported);

    await start();
    await read("summary");
    await scan(frame, "holdings review (questions open)", contrast, reported);
    const summary = accessibilityStatements.summary;
    await pick(`${summary.investor_info.name}'s holdings`, "Fund folios (INR)");
    await frame.getByRole("region", { name: "Which fund is this?", exact: true })
      .getByRole("button", { name: /use the price on the statement for /i }).click();
    await frame.getByRole("button", { name: "Save holdings", exact: true }).click();
    await frame.getByText("Saved 1 holding in Fund folios on 30 Jun.", { exact: true }).waitFor();
    await settle();
    await scan(frame, "holdings result", contrast, reported);
    for (const finding of reported.host.values()) console.log(`  Accessibility: ${finding.rule} ${finding.target}: ${finding.reason}`);
    for (const finding of reported.failures) console.log(`  FAILED accessibility (${finding.screen}, ${finding.theme}): ${finding.impact} ${finding.rule} ${finding.target}: ${finding.reason}\n${finding.html}`);
    const elapsed = (performance.now() - started) / 1000;
    console.log(`  Accessibility: ${elapsed.toFixed(1)} s added`);
    if (elapsed >= 20) console.warn(`Accessibility scans exceeded 20 s (${elapsed.toFixed(1)} s)`);
    return reported.failures.length === 0;
  } finally {
    await tab.close();
  }
}
