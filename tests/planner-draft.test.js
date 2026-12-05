import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import {
  createDraftSaver, isPristinePlanner, restorePlannerDraft, serializePlannerDraft,
} from "../src/utils/plannerDraft.ts";

// Everything below is invented. No real patient data.
const patient = (over = {}) => ({
  id: 1, extracted: { extracted: { name: "TESTER, ONE", currentDiagnosis: "Test diagnosis" }, emrClinicalText: "invented record text" }, fileName: "test.pdf",
  nurseQueries: "", plan: { summary: "s", plan: [], escalationTriggers: [], endOfShiftNote: "" }, flags: null,
  checkedItems: new Set([0, 2]), isExtracting: false, isGeneratingPlan: false, isGeneratingFlags: false,
  isUpdatingPlan: false, extractError: "", planError: "", updateError: "", expanded: true, continuityNote: null,
  updateHistory: [{ time: "10:00", text: "SpO2 92%" }], ...over,
});
const state = (over = {}) => ({ shiftStart: "07:00", shiftEnd: "14:00", nurseCount: "3", totalPatients: "12", patients: [patient()], handoverBrief: null, ...over });
const empty = () => state({ nurseCount: "", totalPatients: "", patients: [patient({ extracted: null, plan: null, fileName: "", updateHistory: [], checkedItems: new Set() })] });

describe("saving and restoring the planner", () => {
  it("round-trips patients, plans, ticks and updates", () => {
    const back = restorePlannerDraft(serializePlannerDraft(state()));
    expect(back.patients[0].extracted.extracted.name).toBe("TESTER, ONE");
    expect(back.patients[0].plan.summary).toBe("s");
    expect(back.patients[0].checkedItems).toBeInstanceOf(Set);
    expect([...back.patients[0].checkedItems]).toEqual([0, 2]);
    expect(back.patients[0].updateHistory).toEqual([{ time: "10:00", text: "SpO2 92%" }]);
    expect(back.shiftStart).toBe("07:00");
    expect(back.nurseCount).toBe("3");
  });

  const busy = () => patient({ isExtracting: true, isGeneratingPlan: true, isGeneratingFlags: true, isUpdatingPlan: true, planError: "old", extractError: "old", updateError: "old" });
  const flagsOf = (p) => [p.isExtracting, p.isGeneratingPlan, p.isGeneratingFlags, p.isUpdatingPlan, p.planError, p.extractError, p.updateError];

  it("does not write a spinner or an error to the device", () => {
    const written = JSON.parse(serializePlannerDraft(state({ patients: [busy()] }))).patients[0];
    expect(flagsOf(written)).toEqual([false, false, false, false, "", "", ""]);
  });

  it("never restores a spinner or an error, even from a draft that holds them", () => {
    const raw = JSON.stringify({ version: 1, savedAt: "x", patients: [{ ...busy(), checkedItems: [] }] });
    expect(flagsOf(restorePlannerDraft(raw).patients[0])).toEqual([false, false, false, false, "", "", ""]);
  });

  it("reports the highest patient number so new patients cannot reuse it", () => {
    const back = restorePlannerDraft(serializePlannerDraft(state({ patients: [patient({ id: 4 }), patient({ id: 9 })] })));
    expect(back.maxPatientId).toBe(9);
  });

  it("drops repeated or numberless patients", () => {
    const raw = JSON.stringify({ version: 1, savedAt: "x", patients: [patient({ id: 3, checkedItems: [] }), patient({ id: 3, checkedItems: [] }), { nope: true }] });
    expect(restorePlannerDraft(raw).patients).toHaveLength(1);
  });

  it("ignores damaged, empty, or other-version drafts", () => {
    expect(restorePlannerDraft(null)).toBeNull();
    expect(restorePlannerDraft("{not json")).toBeNull();
    expect(restorePlannerDraft(JSON.stringify({ version: 99, patients: [patient({ checkedItems: [] })] }))).toBeNull();
    expect(restorePlannerDraft(JSON.stringify({ version: 1, patients: [] }))).toBeNull();
  });

  it("knows an untouched planner from a used one", () => {
    expect(isPristinePlanner(empty())).toBe(true);
    expect(isPristinePlanner(state())).toBe(false);
    expect(isPristinePlanner(empty().patients && { ...empty(), nurseCount: "3" })).toBe(false);
    expect(isPristinePlanner({ ...empty(), patients: [patient({ extracted: null, plan: null, fileName: "", updateHistory: [], nurseQueries: "typed note" })] })).toBe(false);
  });
});

describe("when the planner writes", () => {
  let saved, cleared, timers;
  const make = () => createDraftSaver({
    save: (s) => saved.push(s), clear: () => cleared.push(1), delayMs: 500,
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimer: (t) => { t.dead = true; },
  });
  const fire = () => timers.filter((t) => !t.dead && !t.done).forEach((t) => { t.done = true; t.fn(); });
  beforeEach(() => { saved = []; cleared = []; timers = []; });

  it("waits for a pause, then saves only the newest state", () => {
    const s = make();
    s.schedule(state({ nurseCount: "1" }));
    s.schedule(state({ nurseCount: "2" }));
    s.schedule(state({ nurseCount: "3" }));
    expect(saved).toHaveLength(0);
    fire();
    expect(saved).toHaveLength(1);
    expect(saved[0].nurseCount).toBe("3");
  });

  it("saves the newest state at once when the planner closes, before the pause ends", () => {
    const s = make();
    s.schedule(state({ nurseCount: "5" }));
    s.flush();
    expect(saved.map((x) => x.nurseCount)).toEqual(["5"]);
    fire();
    expect(saved).toHaveLength(1);
  });

  it("removes the saved copy instead of saving an empty planner", () => {
    const s = make();
    s.schedule(empty());
    s.flush();
    expect(saved).toHaveLength(0);
    expect(cleared).toHaveLength(1);
  });

  it("writes nothing after patient data is wiped, even if the planner closes afterwards", () => {
    const s = make();
    s.schedule(state());
    s.suppress();
    s.flush();
    s.schedule(state());
    s.flush();
    fire();
    expect(saved).toHaveLength(0);
    expect(cleared).toHaveLength(0);
  });
});

describe("on the device", () => {
  function fakeDevice() {
    const data = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k) => (data.has(k) ? data.get(k) : null),
      setItem: (k, v) => data.set(k, String(v)),
      removeItem: (k) => data.delete(k),
    });
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    return { data, target };
  }

  it("saves, loads and clears the planner draft", async () => {
    vi.resetModules();
    fakeDevice();
    const st = await import("../src/utils/storage.ts");
    expect(st.loadPlannerDraft()).toBeNull();
    expect(st.savePlannerDraft(state())).toBe(true);
    expect(st.loadPlannerDraft().patients[0].extracted.extracted.name).toBe("TESTER, ONE");
    st.clearPlannerDraft();
    expect(st.loadPlannerDraft()).toBeNull();
  });

  it("is removed by sign-out, and tells an open planner to stop saving", async () => {
    vi.resetModules();
    const { target } = fakeDevice();
    const st = await import("../src/utils/storage.ts");
    st.savePlannerDraft(state());
    let told = 0;
    target.addEventListener(st.PATIENT_DATA_CLEARED_EVENT, () => told++);
    st.clearPatientData();
    expect(st.loadPlannerDraft()).toBeNull();
    expect(told).toBe(1);
  });

  it("warns when the device is full and the planner cannot be saved", async () => {
    vi.resetModules();
    const { data } = fakeDevice();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new DOMException("q", "QuotaExceededError"); }, removeItem: () => data.clear() });
    const st = await import("../src/utils/storage.ts");
    expect(st.savePlannerDraft(state())).toBe(false);
    expect(st.isStorageFailing()).toBe(true);
  });
});

describe("the planner screen", () => {
  it("opens with the saved patients and says they were restored", async () => {
    vi.resetModules();
    const data = new Map([["handova_planner_draft", serializePlannerDraft(state({ patients: [patient({ fileName: "RESTORED-FILE.pdf" })] }))]]);
    vi.stubGlobal("localStorage", { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) });
    vi.stubGlobal("window", new EventTarget());
    const { default: ShiftPlanner } = await import("../src/components/ShiftPlanner.tsx");
    const html = renderToStaticMarkup(createElement(ShiftPlanner, { settings: {} }));
    expect(html).toContain("restored from this device");
    expect(html).toContain("Start fresh");
    expect(html).toContain("TESTER, ONE");
  });

  it("shows no restored notice when nothing was saved", async () => {
    vi.resetModules();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
    vi.stubGlobal("window", new EventTarget());
    const { default: ShiftPlanner } = await import("../src/components/ShiftPlanner.tsx");
    const html = renderToStaticMarkup(createElement(ShiftPlanner, { settings: {} }));
    expect(html).not.toContain("restored from this device");
  });

  it("is wired to flush on close, on hide, and to stop after a wipe", () => {
    const src = readFileSync("src/components/ShiftPlanner.tsx", "utf8");
    expect(src).toContain('saver.flush(); // the planner is closing');
    expect(src).toContain('addEventListener("pagehide", saver.flush)');
    expect(src).toContain("window.addEventListener(PATIENT_DATA_CLEARED_EVENT, onWiped)");
    expect(src).toContain("saver.suppress()");
    expect(src).toContain("keepPatientCounterAbove(d.maxPatientId)");
  });
});
