// Deploy: roll the gateway onto a built version's image and follow the rollout (api/src/routes/deploys.ts).
// The state lives in CloudFormation and ECS, so leaving the page loses nothing.
import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { apiSend } from './drafts';

export type DeployState = 'in_progress' | 'succeeded' | 'failed';
export type DeployStepStatus = 'waiting' | 'running' | 'done' | 'failed' | 'skipped';
export interface DeployStep { name: 'request' | 'taskdef' | 'tasks' | 'finish'; label: string; status: DeployStepStatus; detail: string | null }
export interface DeployRecord { token: string; versionId: string; title: string | null; from: string | null; to: string; by: string; at: string }
export interface DeployRun {
  token: string | null; byConsole: boolean; state: DeployState; from: string | null; to: string | null; versionId: string | null; by: string | null;
  startedAt: string; endedAt: string | null; message: string | null; rollingBack: boolean; steps: DeployStep[];
  tasks: { running: number; desired: number; pending: number; rollout: string | null; taskDefinition: string | null } | null;
}
export interface DeployStatus {
  available: boolean; reason: string | null;
  stack: { name: string; status: string | null; imageTag: string | null; parameterized: boolean; updatedAt: string | null } | null;
  latest: DeployRun | null; recent: DeployRecord[]; manual: string[];
}

/** Polls every 4 s while a deploy runs, every minute otherwise. When one finishes, what it changed is read again. */
export function useDeploys() {
  const qc = useQueryClient();
  const q = useQuery<DeployStatus>({ queryKey: ['deploys'], queryFn: () => api<DeployStatus>('/deploys'), refetchInterval: (x) => (x.state.data?.latest?.state === 'in_progress' ? 4_000 : 60_000) });
  const was = useRef<DeployState | null>(null);
  const now = q.data?.latest?.state ?? null;
  useEffect(() => {
    if (was.current === 'in_progress' && now && now !== 'in_progress') {
      void qc.invalidateQueries({ predicate: (k) => { const s = String(k.queryKey[0]); return s.startsWith('/config') || s.startsWith('/monitoring/infra') || s.startsWith('/security/posture') || s === 'builds' || s === '/meta'; } });
    }
    was.current = now;
  }, [now, qc]);
  return q;
}
/** imageTag: one of the version's images (default: its newest on the pinned gateway version). */
export const startDeploy = (versionId: string, imageTag?: string) => apiSend<{ status: DeployStatus; record: DeployRecord }>('POST', '/deploys', imageTag ? { versionId, imageTag } : { versionId });
/** The roll as aws CLI commands for one tag (the API sends them with a <tag> placeholder). */
export const manualFor = (d: DeployStatus, tag: string) => d.manual.map((l) => l.replace(/<tag>/g, tag));
