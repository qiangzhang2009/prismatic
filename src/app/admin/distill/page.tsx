'use client';

import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import Link from 'next/link';

type DistillStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

interface DistillSession {
  id: string;
  personaName: string;
  personaId: string;
  status: DistillStatus;
  createdAt: string;
  completedAt: string | null;
  finalScore: number | null;
  grade: string | null;
  version: string;
  error: string | null;
  options: Record<string, unknown>;
}

interface VersionStatus {
  active: 'v4' | 'v5';
  default: 'v4' | 'v5';
  env: string;
  source: string;
  description: string;
}

export default function AdminDistillPage() {
  const queryClient = useQueryClient();
  const [personaId, setPersonaId] = useState('zhang-xuefeng');
  const [version, setVersion] = useState<'v4' | 'v5'>('v5');
  const [personaName, setPersonaName] = useState('');

  // Version status
  const versionQuery = useQuery({
    queryKey: ['distill-version'],
    queryFn: async (): Promise<VersionStatus> => {
      const res = await fetch('/api/admin/distill/version');
      if (!res.ok) throw new Error('Failed to load version');
      return res.json();
    },
    staleTime: 30_000,
  });

  // Sessions list
  const sessionsQuery = useQuery({
    queryKey: ['distill-sessions'],
    queryFn: async (): Promise<{ items: DistillSession[]; total: number }> => {
      const res = await fetch('/api/admin/distill');
      if (!res.ok) throw new Error('Failed to load sessions');
      return res.json();
    },
    refetchInterval: (q) => {
      const data = q.state.data as { items?: DistillSession[] } | undefined;
      const hasRunning = data?.items?.some((s) => s.status === 'running' || s.status === 'pending');
      return hasRunning ? 3000 : false;
    },
  });

  // Start distill
  const startMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/admin/distill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          personaId: personaId.trim() || undefined,
          personaName: personaName.trim() || undefined,
          options: { version },
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['distill-sessions'] });
    },
  });

  const isV5 = versionQuery.data?.active === 'v5';
  const sessions = sessionsQuery.data?.items ?? [];

  return (
    <div className="min-h-screen bg-gray-950 text-white">
      {/* Header */}
      <div className="border-b border-gray-800 bg-gray-900/50">
        <div className="max-w-screen-xl mx-auto px-6 py-6">
          <div className="flex items-center gap-4">
            <Link
              href="/admin"
              className="text-gray-400 hover:text-white text-sm transition-colors"
            >
              ← 返回管理后台
            </Link>
          </div>
          <h1 className="text-2xl font-bold text-white mt-2">蒸馏工具</h1>
          <p className="text-gray-400 text-sm mt-1">
            选择 persona，启动 v4 或 v5 distillation pipeline
          </p>
        </div>
      </div>

      <div className="max-w-screen-xl mx-auto p-6 space-y-6">
        {/* Version status banner */}
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          className={`rounded-xl border p-4 ${
            isV5
              ? 'bg-emerald-950/20 border-emerald-800/50'
              : 'bg-gray-900/50 border-gray-800'
          }`}
        >
          <div className="flex items-start gap-3">
            <div
              className={`w-2 h-2 rounded-full mt-2 ${isV5 ? 'bg-emerald-400' : 'bg-gray-400'}`}
            />
            <div className="flex-1">
              <div className="flex items-center gap-2">
                <h3 className="font-semibold text-white">
                  当前版本: {versionQuery.data?.active ?? '...'} {isV5 ? '(focus + critique)' : '(legacy)'}
                </h3>
              </div>
              <p className="text-sm text-gray-400 mt-1">
                {versionQuery.data?.description}
              </p>
              <p className="text-xs text-gray-500 mt-1 font-mono">
                来源: {versionQuery.data?.source} | env: {versionQuery.data?.env ?? 'unset'}
              </p>
            </div>
          </div>
        </motion.div>

        {/* Start distill form */}
        <div className="rounded-xl border border-gray-800 bg-gray-900/30 p-6">
          <h2 className="text-lg font-semibold text-white mb-4">启动蒸馏任务</h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm text-gray-300 mb-1.5">
                Persona ID (slug)
              </label>
              <input
                value={personaId}
                onChange={(e) => setPersonaId(e.target.value)}
                placeholder="例如: zhang-xuefeng"
                className="w-full px-3 py-2 rounded-lg bg-gray-800 border border-gray-700 text-white text-sm focus:border-violet-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-sm text-gray-300 mb-1.5">
                Persona 名称 (可选, 用于创建新 persona)
              </label>
              <input
                value={personaName}
                onChange={(e) => setPersonaName(e.target.value)}
                placeholder="例如: 张雪峰"
                className="w-full px-3 py-2 rounded-lg bg-gray-800 border border-gray-700 text-white text-sm focus:border-violet-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="mt-4">
            <label className="block text-sm text-gray-300 mb-1.5">版本</label>
            <div className="flex gap-2">
              <button
                onClick={() => setVersion('v4')}
                className={`flex-1 px-4 py-2.5 rounded-lg text-sm font-medium border transition-colors ${
                  version === 'v4'
                    ? 'bg-gray-800 border-gray-600 text-white'
                    : 'bg-gray-900/30 border-gray-800 text-gray-400 hover:bg-gray-800/50'
                }`}
              >
                <div>v4 (legacy)</div>
                <div className="text-xs text-gray-500 mt-0.5">6-layer 蒸馏，~60s</div>
              </button>
              <button
                onClick={() => setVersion('v5')}
                className={`flex-1 px-4 py-2.5 rounded-lg text-sm font-medium border transition-colors ${
                  version === 'v5'
                    ? 'bg-emerald-900/30 border-emerald-700 text-emerald-200'
                    : 'bg-gray-900/30 border-gray-800 text-gray-400 hover:bg-gray-800/50'
                }`}
              >
                <div>v5 (focus + critique)</div>
                <div className="text-xs text-gray-500 mt-0.5">Reverse-KL + on-policy，~140s</div>
              </button>
            </div>
          </div>

          <button
            onClick={() => startMutation.mutate()}
            disabled={!personaId.trim() && !personaName.trim() || startMutation.isPending}
            className="mt-5 w-full px-4 py-3 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:bg-gray-800 disabled:text-gray-500 text-white font-medium transition-colors"
          >
            {startMutation.isPending
              ? '启动中...'
              : `启动 ${version.toUpperCase()} 蒸馏`}
          </button>

          {startMutation.isError && (
            <div className="mt-3 px-3 py-2 rounded-lg bg-rose-900/30 border border-rose-800 text-rose-200 text-sm">
              {(startMutation.error as Error).message}
            </div>
          )}
          {startMutation.isSuccess && (
            <div className="mt-3 px-3 py-2 rounded-lg bg-emerald-900/30 border border-emerald-800 text-emerald-200 text-sm">
              任务已启动 — sessionId: {(startMutation.data as { sessionId: string }).sessionId}
              ，版本: {(startMutation.data as { versionLabel: string }).versionLabel}
            </div>
          )}
        </div>

        {/* Sessions list */}
        <div className="rounded-xl border border-gray-800 bg-gray-900/30 overflow-hidden">
          <div className="px-6 py-4 border-b border-gray-800 flex items-center justify-between">
            <h2 className="text-lg font-semibold text-white">历史会话</h2>
            <button
              onClick={() => sessionsQuery.refetch()}
              className="text-xs text-gray-400 hover:text-white transition-colors"
            >
              刷新
            </button>
          </div>
          {sessionsQuery.isLoading && (
            <div className="p-6 text-gray-400 text-sm">加载中...</div>
          )}
          {sessionsQuery.isError && (
            <div className="p-6 text-rose-300 text-sm">加载失败</div>
          )}
          {sessions.length === 0 && !sessionsQuery.isLoading && (
            <div className="p-6 text-gray-500 text-sm text-center">暂无蒸馏会话</div>
          )}
          {sessions.length > 0 && (
            <table className="w-full text-sm">
              <thead className="bg-gray-900/50 text-gray-400 text-xs uppercase">
                <tr>
                  <th className="px-4 py-2 text-left">Persona</th>
                  <th className="px-4 py-2 text-left">版本</th>
                  <th className="px-4 py-2 text-left">状态</th>
                  <th className="px-4 py-2 text-right">Score</th>
                  <th className="px-4 py-2 text-left">Grade</th>
                  <th className="px-4 py-2 text-left">时间</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800">
                {sessions.slice(0, 30).map((s) => (
                  <tr key={s.id} className="hover:bg-gray-800/30">
                    <td className="px-4 py-2.5">
                      <div className="text-white">{s.personaName}</div>
                      <div className="text-xs text-gray-500">{s.personaId}</div>
                    </td>
                    <td className="px-4 py-2.5">
                      <span
                        className={`px-2 py-0.5 rounded text-xs ${
                          s.version === 'v5'
                            ? 'bg-emerald-900/40 text-emerald-300'
                            : 'bg-gray-800 text-gray-400'
                        }`}
                      >
                        {s.version}
                      </span>
                    </td>
                    <td className="px-4 py-2.5">
                      <StatusBadge status={s.status} />
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-white">
                      {s.finalScore ?? '—'}
                    </td>
                    <td className="px-4 py-2.5">
                      <span
                        className={`font-medium ${
                          s.grade === 'A' ? 'text-emerald-300'
                            : s.grade === 'B' ? 'text-blue-300'
                            : s.grade === 'C' ? 'text-amber-300'
                            : s.grade === 'D' ? 'text-orange-300'
                            : s.grade === 'F' ? 'text-rose-300'
                            : 'text-gray-500'
                        }`}
                      >
                        {s.grade ?? '—'}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-gray-400 text-xs">
                      {new Date(s.createdAt).toLocaleString('zh-CN', { hour12: false })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: DistillStatus }) {
  const colorMap: Record<DistillStatus, string> = {
    pending: 'bg-gray-800 text-gray-300',
    running: 'bg-blue-900/40 text-blue-300 animate-pulse',
    completed: 'bg-emerald-900/30 text-emerald-300',
    failed: 'bg-rose-900/30 text-rose-300',
    cancelled: 'bg-amber-900/30 text-amber-300',
  };
  return (
    <span className={`px-2 py-0.5 rounded text-xs ${colorMap[status]}`}>
      {status}
    </span>
  );
}
