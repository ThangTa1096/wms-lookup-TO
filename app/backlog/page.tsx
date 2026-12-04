'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';

type TOItem = {
  to_code: string;
  group_code: string;
  status: string;
  current_count: number;
  closed_at: string | null;
  total: number;
  done: number;
  missing: string[];
  state: 'READY' | 'BREAK' | 'FINISHED';
};

export default function BacklogPage() {
  const [items, setItems] = useState<TOItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'ALL' | 'BREAK' | 'READY' | 'FINISHED'>('BREAK');
  const [syncing, setSyncing] = useState(false);
  const [lastSync, setLastSync] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    try {
      // 1. Lấy tất cả TO (30 ngày gần nhất)
      const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
      const { data: tos, error: toErr } = await supabase
        .from('transfer_orders')
        .select('to_code, group_code, status, current_count, closed_at')
        .gte('created_at', since)
        .order('created_at', { ascending: false });
      if (toErr) throw toErr;

      // 2. Lấy tất cả scan_logs của các TO đó
      const toCodes = tos.map(t => t.to_code);
      if (!toCodes.length) { setItems([]); setLoading(false); return; }

      const { data: scans, error: scanErr } = await supabase
        .from('scan_logs')
        .select('tracking, to_code')
        .in('to_code', toCodes);
      if (scanErr) throw scanErr;

      // 3. Lấy tất cả done_orders
      const { data: doneList, error: doneErr } = await supabase
        .from('done_orders')
        .select('tracking');
      if (doneErr) throw doneErr;
      const doneSet = new Set(doneList.map(d => d.tracking));

      // 4. Tính trạng thái từng TO
      const scansByTO: Record<string, string[]> = {};
      for (const s of scans) {
        if (!s.to_code) continue;
        if (!scansByTO[s.to_code]) scansByTO[s.to_code] = [];
        scansByTO[s.to_code].push(s.tracking);
      }

      const result: TOItem[] = tos.map(to => {
        const trackings = scansByTO[to.to_code] || [];
        const unique = Array.from(new Set(trackings));
        const done = unique.filter(t => doneSet.has(t));
        const missing = unique.filter(t => !doneSet.has(t));
        let state: 'READY' | 'BREAK' | 'FINISHED';
        if (done.length === 0) state = 'READY';
        else if (missing.length === 0) state = 'FINISHED';
        else state = 'BREAK';
        return {
          ...to,
          total: unique.length,
          done: done.length,
          missing,
          state,
        };
      });

      setItems(result);
    } catch (e: any) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, []);

  async function handleSync() {
    setSyncing(true);
    try {
      const res = await fetch('/api/sync-done');
      const data = await res.json();
      if (data.ok) {
        setLastSync(`${data.count} đơn · ${new Date().toLocaleString('vi-VN')}`);
        await load();
      } else {
        alert('Sync lỗi: ' + data.error);
      }
    } catch (e: any) {
      alert('Sync lỗi: ' + e.message);
    } finally {
      setSyncing(false);
    }
  }

  const filtered = items.filter(i => filter === 'ALL' || i.state === filter);
  const breakCount = items.filter(i => i.state === 'BREAK').length;
  const readyCount = items.filter(i => i.state === 'READY').length;
  const finishedCount = items.filter(i => i.state === 'FINISHED').length;

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>Đối chiếu TO</h1>

      <div style={{ display: 'flex', gap: 12, marginBottom: 20, flexWrap: 'wrap', alignItems: 'center' }}>
        <button onClick={() => setFilter('BREAK')} style={{ padding: '8px 16px', fontWeight: 700, borderRadius: 8, border: 'none', cursor: 'pointer', background: filter === 'BREAK' ? '#ea580c' : '#f1f5f9', color: filter === 'BREAK' ? '#fff' : '#333' }}>
          Break ({breakCount})
        </button>
        <button onClick={() => setFilter('READY')} style={{ padding: '8px 16px', fontWeight: 700, borderRadius: 8, border: 'none', cursor: 'pointer', background: filter === 'READY' ? '#2563eb' : '#f1f5f9', color: filter === 'READY' ? '#fff' : '#333' }}>
          Ready ({readyCount})
        </button>
        <button onClick={() => setFilter('FINISHED')} style={{ padding: '8px 16px', fontWeight: 700, borderRadius: 8, border: 'none', cursor: 'pointer', background: filter === 'FINISHED' ? '#16a34a' : '#f1f5f9', color: filter === 'FINISHED' ? '#fff' : '#333' }}>
          Finished ({finishedCount})
        </button>
        <button onClick={() => setFilter('ALL')} style={{ padding: '8px 16px', fontWeight: 700, borderRadius: 8, border: 'none', cursor: 'pointer', background: filter === 'ALL' ? '#475569' : '#f1f5f9', color: filter === 'ALL' ? '#fff' : '#333' }}>
          Tất cả ({items.length})
        </button>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
          {lastSync && <span style={{ fontSize: 13, color: '#666' }}>Sync cuối: {lastSync}</span>}
          <button onClick={handleSync} disabled={syncing} style={{ padding: '8px 16px', fontWeight: 600, borderRadius: 8, border: 'none', cursor: syncing ? 'not-allowed' : 'pointer', background: syncing ? '#94a3b8' : '#7c3aed', color: '#fff' }}>
            {syncing ? 'Đang sync...' : '⟳ Sync AnalyzeRR'}
          </button>
          <button onClick={load} disabled={loading} style={{ padding: '8px 16px', fontWeight: 600, borderRadius: 8, border: 'none', cursor: 'pointer', background: '#f1f5f9', color: '#333' }}>
            ↻ Tải lại
          </button>
        </div>
      </div>

      {loading ? <p>Đang tải...</p> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {filtered.length === 0 && <p style={{ color: '#666' }}>Không có TO nào.</p>}
          {filtered.map(item => (
            <div key={item.to_code} style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', padding: 16 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <Link href={`/to/${encodeURIComponent(item.to_code)}`} style={{ fontFamily: 'monospace', fontWeight: 800, fontSize: 16, color: '#2563eb', textDecoration: 'none' }}>
                  {item.to_code}
                </Link>
                <span style={{ padding: '3px 10px', borderRadius: 6, fontSize: 12, fontWeight: 700, background: item.state === 'BREAK' ? '#fed7aa' : item.state === 'READY' ? '#dbeafe' : '#dcfce7', color: item.state === 'BREAK' ? '#9a3412' : item.state === 'READY' ? '#1e40af' : '#166534' }}>
                  {item.state}
                </span>
                <span style={{ fontSize: 14, color: '#666' }}>Group {item.group_code}</span>
                <span style={{ fontSize: 14, color: '#666' }}>{item.done}/{item.total} đơn đã làm</span>
                {item.closed_at && <span style={{ fontSize: 13, color: '#94a3b8' }}>Đóng: {new Date(item.closed_at).toLocaleString('vi-VN')}</span>}
              </div>
              {item.state === 'BREAK' && item.missing.length > 0 && (
                <div style={{ marginTop: 12, padding: 12, background: '#fef3c7', borderRadius: 8, borderLeft: '4px solid #f59e0b' }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: '#92400e', marginBottom: 6 }}>
                    ⚠️ Còn {item.missing.length} đơn chưa làm:
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {item.missing.map(t => (
                      <span key={t} style={{ fontFamily: 'monospace', fontSize: 12, padding: '3px 8px', background: '#fff', borderRadius: 4, border: '1px solid #fbbf24' }}>{t}</span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
