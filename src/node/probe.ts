export interface NodeProbe {
  address: string
  port: number
  base: string
  /** true when the node answered its model list (the connection signal) */
  reachable: boolean
  /** true when the openapi surface identifies an Unsloth UI Backend */
  unsloth: boolean
  unslothVersion?: string
  gpuName?: string
  /** total VRAM in GB, detected through the Unsloth API (no SSH) */
  vramGb?: number
  models: string[]
  error?: string
}

import { resolveToken } from "./machines"

async function getJson(url: string, token?: string, timeoutMs = 8000): Promise<unknown | null> {
  try {
    const headers: Record<string, string> = {}
    const resolved = resolveToken(token)
    if (resolved) headers.Authorization = `Bearer ${resolved}`
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return (await res.json()) as unknown
  } catch {
    return null
  }
}

/** Inspects one node over its OpenAI-compatible/Unsloth HTTP surface —
 * never SSH (a stub for later: probeNode stays the only entry point). */
export async function probeNode(address: string, port: number, token?: string): Promise<NodeProbe> {
  const base = `http://${address}:${port}`
  const probe: NodeProbe = { address, port, base, unsloth: false, reachable: false, models: [] }

  const openapi = (await getJson(`${base}/openapi.json`, token)) as
    | { info?: { title?: string; version?: string } }
    | null
  if (openapi?.info?.title === "Unsloth UI Backend") {
    probe.unsloth = true
    probe.unslothVersion = openapi.info?.version
  }

  const hardware = (await getJson(`${base}/api/system/hardware`, token)) as
    | { gpu?: { gpu_name?: string; vram_total_gb?: number } }
    | null
  if (hardware?.gpu?.vram_total_gb != null) {
    probe.gpuName = hardware.gpu.gpu_name
    probe.vramGb = hardware.gpu.vram_total_gb
  }

  // multi-GPU nodes: the visibility endpoint lists every device — sum them
  // (the hardware endpoint only reports the primary GPU)
  const visibility = (await getJson(`${base}/api/system/gpu-visibility`, token)) as
    | { devices?: { name?: string; memory_total_gb?: number }[] }
    | null
  if (visibility?.devices?.length) {
    const total = visibility.devices.reduce((n, d) => n + (d.memory_total_gb ?? 0), 0)
    if (total > 0) {
      probe.vramGb = Math.round(total * 100) / 100
      const names = visibility.devices.map((d) => d.name ?? "").filter(Boolean)
      const counts = new Map<string, number>()
      for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
      probe.gpuName = [...counts.entries()]
        .map(([name, count]) => (count > 1 ? `${count}x ${name}` : name))
        .join(", ")
    }
  }

  const models = (await getJson(`${base}/v1/models`, token)) as
    | { data?: { id: string }[] }
    | null
  probe.models = (models?.data ?? []).map((m) => m.id)
  probe.reachable = !!models

  if (!probe.unsloth && probe.models.length === 0) {
    probe.error = "no Unsloth backend and no OpenAI-compatible models detected"
  }
  return probe
}
