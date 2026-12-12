import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formMarkerPath, markFormsOpen, withFormMarker } from "../src/form-marker";
import type { ExtensionUI } from "../src/types";

const markerIn = (name = String(process.pid)) =>
  join(mkdtempSync(join(tmpdir(), "form-marker-")), "omp-forms", name);

describe("form marker", () => {
  test("default path is per-PID under omp-forms", () => {
    expect(formMarkerPath(12345).endsWith("/omp-forms/12345")).toBe(true);
  });

  test("marker exists with PID and pane metadata only while a form is open", async () => {
    const path = markerIn();
    let seen = "";
    const ui: ExtensionUI = {
      confirm: async () => {
        seen = readFileSync(path, "utf8");
        return true;
      },
    };
    const env = { TERN_PANE: "2117418876929", TERM_PROGRAM: "tern" };
    expect(await markFormsOpen(ui, path, env).confirm("t", "m")).toBe(true);
    expect(seen).toBe(`pid=${process.pid}\ntern_pane=2117418876929\nterm_program=tern\n`);
    expect(existsSync(path)).toBe(false);
  });

  test("parallel markers do not clobber each other", async () => {
    const dir = mkdtempSync(join(tmpdir(), "form-marker-"));
    const pathA = join(dir, "omp-forms", "1001");
    const pathB = join(dir, "omp-forms", "1002");
    const gateA = Promise.withResolvers<boolean>();
    const gateB = Promise.withResolvers<boolean>();
    const uiA: ExtensionUI = { confirm: () => gateA.promise };
    const uiB: ExtensionUI = { confirm: () => gateB.promise };

    const pA = markFormsOpen(uiA, pathA, { TERN_PANE: "101" }).confirm("a", "a");
    const pB = markFormsOpen(uiB, pathB, { TERN_PANE: "202" }).confirm("b", "b");
    expect(existsSync(pathA)).toBe(true);
    expect(existsSync(pathB)).toBe(true);

    gateA.resolve(true);
    await pA;
    expect(existsSync(pathA)).toBe(false);
    expect(existsSync(pathB)).toBe(true);

    gateB.resolve(true);
    await pB;
    expect(existsSync(pathB)).toBe(false);
  });

  test("marker is removed when the form throws", async () => {
    const path = markerIn();
    const ui: ExtensionUI = { confirm: async () => { throw new Error("boom"); } };
    await expect(markFormsOpen(ui, path).confirm("t", "m")).rejects.toThrow("boom");
    expect(existsSync(path)).toBe(false);
  });

  test("notify does not touch the marker; context keeps other fields", async () => {
    const path = markerIn();
    let during = true;
    const ctx = withFormMarker({
      hasUI: true,
      ui: { confirm: async () => true, notify: () => { during = existsSync(path); } },
    }, path);
    ctx.ui.notify?.("x");
    expect(during).toBe(false);
    expect(ctx.hasUI).toBe(true);
  });
});
