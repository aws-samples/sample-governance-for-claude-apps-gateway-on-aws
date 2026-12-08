// Builds: build the image for a saved gateway.yaml version and follow it (api/src/routes/builds.ts).
// The build's state lives in the runner (CodeBuild or the laptop script), so leaving the page loses nothing.
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { apiSend } from './drafts';

export type StepName = 'config' | 'exists' | 'check' | 'binary' | 'build' | 'push' | 'record';
export type StepStatus = 'waiting' | 'running' | 'done' | 'failed' | 'skipped';
export interface BuildStep { name: StepName; label: string; status: StepStatus; detail: string | null }
export interface Deploy { tag: string; commands: string[] }
export interface BuildJob {
  id: string; runner: 'codebuild' | 'local'; mode: 'build' | 'check'; status: 'running' | 'succeeded' | 'failed';
  versionId: string | null; startedBy: string | null; startedAt: string; endedAt: string | null;
  tag: string | null; outcome: 'built' | 'exists' | 'passed' | 'failed' | null; steps: BuildStep[]; failedStep: StepName | null; error: string | null;
  logUrl: string | null; log: string[]; deploy: Deploy | null;
}
export interface BuildSummary { id: string; runner: BuildJob['runner']; status: BuildJob['status']; versionId: string | null; startedBy: string | null; startedAt: string; endedAt: string | null; logUrl: string | null }
export interface BuildsResp { available: boolean; reason?: string | null; runner: BuildJob['runner'] | null; current: BuildJob | null; recent: BuildSummary[] }
/** historyStale: the build finished but History hasn't linked its image yet (the API dropped its cache; refetch). */
export interface VersionBuildResp { available: boolean; reason?: string | null; job: BuildJob | null; deploy: Deploy | null; historyStale?: boolean }

/** Polls fast while something is building, slowly otherwise. */
export const useBuilds = () => useQuery<BuildsResp>({ queryKey: ['builds'], queryFn: () => api<BuildsResp>('/builds'), refetchInterval: (q) => (q.state.data?.current ? 4_000 : 60_000) });
export const useVersionBuild = (versionId: string | null) => useQuery<VersionBuildResp>({
  queryKey: ['builds', 'version', versionId], queryFn: () => api<VersionBuildResp>(`/builds/version/${encodeURIComponent(versionId!)}`), enabled: !!versionId,
  refetchInterval: (q) => (q.state.data?.job?.status === 'running' ? 4_000 : false),
});
/** rebuild: build a version that already has an image again (today's Dockerfile, base images, binary) as <version>-r<N>-<sha12>. */
export const startBuild = (versionId: string, opts: { rebuild?: boolean } = {}) => apiSend<BuildJob>('POST', '/builds', { versionId, ...(opts.rebuild ? { rebuild: true } : {}) });
