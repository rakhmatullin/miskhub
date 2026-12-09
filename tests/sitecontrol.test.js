import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryProvider } from "../storage/memory-provider.js";
import { newOperation } from "../storage/workspace.js";
import { carryover, contactsFor, dueAt, normalizePhone, sitecontrol, workDate } from "../sitecontrol/domain.js";

const tools = { sitecontrol };
const id = () => crypto.randomUUID();

async function fixture() {
  const provider = memoryProvider();
  const session = await provider.openWorkspace(tools);
  const objectId = id(), shiftId = id(), enrollmentId = id(), resourceId = id();
  function op(type, payload, at = "2026-12-10T00:00:00.000Z") {
    const input = newOperation(session, { toolId: "sitecontrol", type, payload });
    if (at) input.recordedAt = at;
    return input;
  }
  const commit = (...args) => session.commit(op(...args));
  const state = async () => (await session.query({ toolId: "sitecontrol" })).state;
  await commit("createObject", { id: objectId, name: "Объект А", timezone: "Europe/Moscow" });
  await commit("openShift", { objectId, id: shiftId, resources: [], tasks: [] }, "2026-12-09T20:20:00.000Z");
  const ctx = { objectId, shiftId };
  await commit("addResource", { ...ctx, id: enrollmentId, resourceId, categoryId: "loader", regular: true }, "2026-12-09T20:21:00.000Z");
  return { provider, session, commit, op, state, ctx, objectId, shiftId, enrollmentId, resourceId };
}

test("work date belongs to the site; phone parsing preserves explicit international numbers and extensions", () => {
  assert.equal(workDate("2026-12-09T21:15:00Z", "Europe/Moscow"), "2026-12-10");
  assert.equal(normalizePhone("8 (900) 000-00-01 доб. 7").dial, "+79000000001;ext=7");
  assert.equal(normalizePhone("+44 20 7946 0958").dial, "+442079460958");
  assert.equal(normalizePhone("112").dial, "112");
  assert.equal(normalizePhone("8 (900) 000-00-01\n8 (900) 000-00-02"), null);
  assert.equal(normalizePhone("9000000001", "INT"), null);
});

test("idempotency, stale revision, workspace isolation and atomic rejection", async () => {
  const f = await fixture();
  const other = await f.provider.openWorkspace(tools);
  await other.query({ toolId: "sitecontrol" });
  const a = f.op("recordArrival", { ...f.ctx, enrollmentId: f.enrollmentId });
  const b = newOperation(other, { toolId: "sitecontrol", type: "changeStatus",
    payload: { ...f.ctx, enrollmentId: f.enrollmentId, status: "idle" } });
  b.recordedAt = a.recordedAt;
  const results = await Promise.allSettled([f.session.commit(a), other.commit(b)]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].reason.code, "CONFLICT");
  assert.equal((await other.commit(a)).duplicate, true);
  await assert.rejects(() => other.commit({ ...a, payload: { ...a.payload, enrollmentId: id() } }), { code: "IDEMPOTENCY" });
  const unrelated = await memoryProvider().openWorkspace(tools);
  await assert.rejects(() => unrelated.commit(a), { code: "WORKSPACE" });
  await assert.rejects(() => f.commit("recordChecks", { ...f.ctx, ids: [f.enrollmentId, id()] }), { code: "VALIDATION" });
  const state = await f.state();
  assert.equal(state.enrollments[0].lastCheckAt, null);
  assert.equal(state.events.filter(event => event.type === "recordArrival").length, 1);
});

test("night shift, follow-up, trip counts and selective carryover preserve separate facts", async () => {
  const f = await fixture();
  const checkAt = "2026-12-09T21:10:00.000Z";
  const taskId = id(), truckEnrollment = id(), truck = id(), trip = id();
  await f.commit("recordArrival", { ...f.ctx, enrollmentId: f.enrollmentId }, "2026-12-09T20:30:00.000Z");
  await f.commit("recordChecks", { ...f.ctx, ids: [f.enrollmentId] }, checkAt);
  await f.commit("changeStatus", { ...f.ctx, enrollmentId: f.enrollmentId, status: "idle", source: "reported",
    reason: "Нет транспорта" }, "2026-12-09T21:15:00.000Z");
  await f.commit("addResource", { ...f.ctx, id: truckEnrollment, resourceId: truck, categoryId: "truck" });
  await f.commit("recordTrip", { ...f.ctx, id: trip, enrollmentId: truckEnrollment });
  await assert.rejects(() => f.commit("recordTrip", { ...f.ctx, id: id(), enrollmentId: truckEnrollment }), { code: "VALIDATION" });
  await f.commit("departTrip", { ...f.ctx, id: trip });
  await f.commit("createTask", { ...f.ctx, id: taskId, enrollmentId: f.enrollmentId, description: "Уборка" });
  const before = await f.state();
  assert.equal(before.shifts[0].localWorkDate, "2026-12-09");
  assert.equal(dueAt(before, before.enrollments[0]), "2026-12-09T22:10:00.000Z");
  await assert.rejects(() => f.commit("closeShift", f.ctx), { code: "VALIDATION" });
  await f.commit("closeShift", { ...f.ctx, keepOpen: true });
  const previous = await f.state();
  assert.deepEqual(carryover(previous, f.objectId).resources.map(resource => resource.id), [f.resourceId]);
  const nextId = id(), nextEntry = id();
  await f.commit("openShift", { objectId: f.objectId, id: nextId, date: "2026-12-10",
    resources: [{ id: nextEntry, resourceId: f.resourceId }], tasks: [taskId] });
  const after = await f.state();
  assert.equal(after.trips.length, 1);
  assert.equal(after.downtimes[0].endAt, null);
  assert.equal(after.enrollments.at(-1).attendance, "unconfirmed");
  assert.equal(after.enrollments.at(-1).lastCheckAt, null);
  assert.equal(after.tasks[0].id, taskId);
  assert.equal(after.tasks[0].enrollmentId, nextEntry);
});

test("phone match requires an explicit choice and primary contact changes atomically", async () => {
  const f = await fixture();
  const phoneId = id();
  const payload = { personId: id(), phoneId, phone: "+12025550142", name: "Диспетчер" };
  await f.commit("assignContact", payload);
  await assert.rejects(() => f.commit("assignContact", { ...payload, phoneId: id(), personId: id() }), { code: "VALIDATION" });
  await f.commit("assignContact", { ...f.ctx, enrollmentId: f.enrollmentId, phone: payload.phone,
    existingPhoneId: phoneId, assignmentId: id() });
  await f.commit("assignContact", { ...f.ctx, enrollmentId: f.enrollmentId, phone: "+12025550143",
    assignmentId: id(), phoneId: id(), personId: id(), primary: true });
  const actual = await f.state();
  assert.equal(actual.people.length, 2);
  assert.deepEqual(contactsFor(actual, f.resourceId).map(contact => contact.primary), [true, false]);
});
