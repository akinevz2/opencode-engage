import type { TaskRecord } from "./operations"
import type { JsonStorage } from "../infra/state"

export const TASK_PREFIX = "tasks/"

export interface TaskMeta {
  id: string
  ts: string
  task: string
  workdir: string
  status: TaskRecord["status"]
  implementer: string
}

export async function saveTask(storage: JsonStorage, task: TaskRecord): Promise<void> {
  await storage.set(TASK_PREFIX + task.id, task)
}

export async function getTask(storage: JsonStorage, id: string): Promise<TaskRecord | undefined> {
  const raw = await storage.get(TASK_PREFIX + id)
  return raw && typeof raw === "object" ? (raw as TaskRecord) : undefined
}

export async function markTask(
  storage: JsonStorage,
  tasks: TaskMeta[],
  id: string,
  status: TaskRecord["status"],
): Promise<boolean> {
  const task = await getTask(storage, id)
  if (!task) return false
  task.status = status
  await saveTask(storage, task)
  const meta = tasks.find((t) => t.id === id)
  if (meta) meta.status = status
  return true
}
