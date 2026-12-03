import { beforeEach, describe, expect, it, vi } from "vitest";

// Everything below is invented.
const HEADER = { ward: "Test Ward", shift: "Day", date: "2026-12-03" };
const PATIENTS = [{ id: 1, name: "TESTER, ONE" }];

function fakeDevice({ full = false } = {}) {
  const data = new Map();
  const state = { full };
  vi.stubGlobal("localStorage", {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => {
      if (state.full) throw new DOMException("quota", "QuotaExceededError");
      data.set(k, String(v));
    },
    removeItem: (k) => data.delete(k),
  });
  const events = [];
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  target.addEventListener("handova:storage-status", (e) => events.push(e.detail.failing));
  return { data, state, events };
}

let storage;
beforeEach(async () => {
  vi.resetModules();
  storage = await import("../src/utils/storage.ts");
});

describe("saving to the device", () => {
  it("returns true and stores the draft when there is room", () => {
    const { data } = fakeDevice();
    expect(storage.saveDraft(HEADER, PATIENTS)).toBe(true);
    expect(JSON.parse(data.get("handova_draft")).patients[0].name).toBe("TESTER, ONE");
    expect(storage.isStorageFailing()).toBe(false);
  });

  it("returns false and says so when the device is full, for every kind of save", () => {
    fakeDevice({ full: true });
    expect(storage.saveDraft(HEADER, PATIENTS)).toBe(false);
    expect(storage.saveToHistory(HEADER, PATIENTS, "report")).toBe(false);
    expect(storage.savePlannerEntry({ patientName: "T", diagnosis: "", shiftStart: "", shiftEnd: "", ward: "", plan: { summary: "", plan: [], escalationTriggers: [], endOfShiftNote: "" } })).toBe(false);
    expect(storage.saveCustomWard("Ward Z")).toBe(false);
    expect(storage.isStorageFailing()).toBe(true);
  });

  it("announces a failure once, not on every failed save", () => {
    const { events } = fakeDevice({ full: true });
    storage.saveDraft(HEADER, PATIENTS);
    storage.saveDraft(HEADER, PATIENTS);
    storage.saveDraft(HEADER, PATIENTS);
    expect(events).toEqual([true]);
  });

  it("announces recovery when saving works again", () => {
    const { state, events } = fakeDevice({ full: true });
    storage.saveDraft(HEADER, PATIENTS);
    state.full = false;
    expect(storage.saveDraft(HEADER, PATIENTS)).toBe(true);
    expect(events).toEqual([true, false]);
    expect(storage.isStorageFailing()).toBe(false);
  });

  it("keeps the 20 newest reports", () => {
    fakeDevice();
    for (let i = 0; i < 25; i++) storage.saveToHistory(HEADER, PATIENTS, `r${i}`);
    expect(storage.loadHistory()).toHaveLength(20);
    expect(storage.loadHistory()[0].report).toBe("r24");
  });

  it("leaves the large record out of saved history", () => {
    fakeDevice();
    storage.saveToHistory(HEADER, [{ id: 1, name: "T", record: { big: "x" } }], "r");
    expect(storage.loadHistory()[0].patients[0].record).toBeUndefined();
  });

  it("does not add the same ward twice", () => {
    fakeDevice();
    storage.saveCustomWard("Ward A");
    expect(storage.saveCustomWard("ward a")).toBe(true);
    expect(storage.loadCustomWards()).toEqual(["Ward A"]);
  });

  it("clears patient data but keeps the ward names", () => {
    fakeDevice();
    storage.saveDraft(HEADER, PATIENTS);
    storage.saveToHistory(HEADER, PATIENTS, "r");
    storage.savePlannerEntry({ patientName: "TESTER, ONE", diagnosis: "", shiftStart: "", shiftEnd: "", ward: "", plan: { summary: "", plan: [], escalationTriggers: [], endOfShiftNote: "" } });
    storage.saveCustomWard("Ward A");
    expect(storage.loadPlannerHistory()).toHaveLength(1);
    storage.clearPatientData();
    expect(storage.loadDraft()).toBeNull();
    expect(storage.loadHistory()).toEqual([]);
    expect(storage.loadPlannerHistory()).toEqual([]);
    expect(storage.loadCustomWards()).toEqual(["Ward A"]);
  });
});

describe("the warning banner", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync("src/App.tsx", "utf8");

  it("is wired into the app and shows the shared message", () => {
    expect(app).toContain("STORAGE_EVENT");
    expect(app).toContain("storageFailing &&");
    expect(app).toContain("STORAGE_FAILED_MESSAGE");
  });

  it("says the work was not saved", () => {
    return import("../src/utils/storage.ts").then((m) => expect(m.STORAGE_FAILED_MESSAGE).toMatch(/could not save/));
  });
});
