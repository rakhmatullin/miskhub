import { newOperation } from "../storage/workspace.js";
import { TOOL_ID } from "./domain.js";

export async function populateDemo(session) {
  const id = () => crypto.randomUUID();
  const doCommand = (type, payload) => session.commit(newOperation(session, { toolId: TOOL_ID, type, payload }));
  const objectId = id(), shiftId = id();
  await doCommand("createObject", { id: objectId, name: "Демо · Строительная площадка", timezone: "Europe/Moscow" });
  await doCommand("settings", { objectMode: "single", engineer: "Дежурный инженер", phone: "+1 202 555 0123", country: "RU" });
  await doCommand("openShift", { objectId, id: shiftId, resources: [], tasks: [] });
  const context = { objectId, shiftId };
  const crew = id(), loader = id(), truck = id();
  await doCommand("addResource", { ...context, id: crew, resourceId: id(), name: "Бригада разнорабочих", categoryId: "crew", regular: true });
  await doCommand("recordArrival", { ...context, enrollmentId: crew });
  await doCommand("changeStatus", { ...context, enrollmentId: crew, status: "active" });
  await doCommand("createTask", { ...context, id: id(), enrollmentId: crew, description: "Уборка площадки у северного въезда" });
  await doCommand("assignContact", { ...context, enrollmentId: crew, personId: id(), phoneId: id(), assignmentId: id(),
    name: "Бригадир (демо)", phone: "+1 202 555 0142" });
  await doCommand("addResource", { ...context, id: loader, resourceId: id(), name: "Погрузчик №1", categoryId: "loader", regular: true });
  await doCommand("recordArrival", { ...context, enrollmentId: loader });
  await doCommand("changeStatus", { ...context, enrollmentId: loader, status: "idle", reason: "Ожидает подачи транспорта" });
  await doCommand("addResource", { ...context, id: truck, resourceId: id(), name: "Самосвал №1", categoryId: "truck" });
}
