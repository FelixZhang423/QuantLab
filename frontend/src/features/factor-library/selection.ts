import { api } from "../../api/client";

export type LibrarySelection = { poolId: string; runIds: string[]; factorIds: string[] };

export async function runsWithSelection(poolId?: string, selection?: LibrarySelection) {
  const response = await api.factorRuns(poolId);
  if (!selection || (poolId && selection.poolId !== poolId)) return response;
  const known = new Set(response.runs.map(run => run.run_id));
  const missing = selection.runIds.filter(id => !known.has(id));
  const extra = await Promise.all(missing.map(id => api.factorRun(id)));
  return { ...response, runs: [...response.runs, ...extra] };
}
