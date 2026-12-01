export type FileAction = "create" | "edit" | "delete"

export interface FileOperation {
  action: FileAction | string
  path: string
  content?: string
  search?: string
  replace?: string
  why?: string
}

export interface OperationPreview {
  op: FileOperation
  ok: boolean
  error?: string
  before?: string
  after?: string
}

export type TaskStatus = "implemented" | "applied" | "rejected"

export interface TaskRecord {
  id: string
  ts: string
  task: string
  workdir: string
  status: TaskStatus
  implementer: string
  operations: FileOperation[]
  summary: string
  questions: string[]
  answers: { ts: string; text: string }[]
  preview: OperationPreview[]
  review?: { verdict: string; comments: string } | null
  meta: { injected: string[]; deferred: string[]; coreTokens: number | null; finalTokens: number | null }
}
